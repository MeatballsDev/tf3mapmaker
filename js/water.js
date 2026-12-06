// Water from OpenStreetMap via OpenFreeMap vector tiles (OpenMapTiles schema, free, no key).
// The "water" layer has sea (class=ocean) and lakes/rivers/reservoirs as polygons, already
// generalised per zoom level — so it works both for a city and for a 800 km region.
// Rasterised into a mask aligned with the heightmap, then carved.
import { forEachVectorTile, tileToLatLon } from './mvt.js';
import { tileRange, tileCount } from './geo.js';

/** Median of f(p) over a region (sampled for large regions) — robust against shore/bridge pixels. */
function regionMedian(region, f) {
  const n = Math.min(region.length, 4001);
  const step = region.length / n;
  const vals = new Float32Array(n);
  for (let i = 0; i < n; i++) vals[i] = f(region[Math.floor(i * step)]);
  vals.sort();
  return vals[n >> 1];
}

/** Pick the most detailed vector zoom (<= 14) that stays within maxTiles. */
export function waterZoom(bbox, maxZoom, maxTiles = 250) {
  for (let z = Math.min(14, maxZoom); z >= 3; z--) {
    const r = tileRange(bbox, z);
    if (tileCount(r) <= maxTiles) return { z, range: r, count: tileCount(r) };
  }
  const r = tileRange(bbox, 3);
  return { z: 3, range: r, count: tileCount(r) };
}

/** Returns { polygons: [{ sea: bool, rings: [[ [lat, lon], ... ], ...] }] } */
export async function fetchWater(bbox, zoomInfo, signal, onProgress, { rivers = true } = {}) {
  const polygons = [], lines = [];
  const { missing } = await forEachVectorTile(zoomInfo.z, zoomInfo.range, rivers ? ['water', 'waterway'] : ['water'], (layers, z, tx, ty) => {
    // Most rivers are only lines in OSM (no riverbank polygon): take rivers and canals, not streams/ditches
    const ww = layers.waterway;
    if (ww) for (const f of ww.features) {
      if (f.type !== 2 || !(f.props.class === 'river' || f.props.class === 'canal')) continue;
      if (f.props.intermittent == 1 || f.props.brunnel === 'tunnel') continue;
      for (const part of f.parts) lines.push(part.map(([x, y]) => tileToLatLon(z, tx, ty, x, y, ww.extent)));
    }
    const layer = layers.water;
    if (!layer) return;
    for (const f of layer.features) {
      if (f.type !== 3) continue; // polygons only
      polygons.push({
        sea: f.props.class === 'ocean',
        rings: f.parts.map(ring => ring.map(([x, y]) => tileToLatLon(z, tx, ty, x, y, layer.extent))),
      });
    }
  }, { signal, onProgress });
  return { polygons, lines, missing };
}
/**
 * Rasterise water into a Uint8Array mask (1 = water) of size mw x mh.
 * toPx(lat, lon) -> [mx, my] in mask pixel space.
 * rawAt(mx, my) -> elevation, used to measure where the sea surface sits in the elevation data.
 */
export function rasterizeWater({ polygons, lines = [] }, mw, mh, toPx, rawAt, riverPx = 0) {
  const cv = new OffscreenCanvas(mw, mh);
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  // river lines first (red only, never sea), as round-capped strokes
  if (riverPx > 0 && lines.length) {
    ctx.strokeStyle = '#ff0000'; ctx.lineWidth = riverPx; ctx.lineCap = ctx.lineJoin = 'round';
    const path = new Path2D();
    for (const l of lines) l.forEach((pt, i) => { const [x, y] = toPx(pt[0], pt[1]); i ? path.lineTo(x, y) : path.moveTo(x, y); });
    ctx.stroke(path);
  }
  // red channel = any water, green channel = sea
  for (const pass of [false, true]) {
    ctx.fillStyle = pass ? '#00ff00' : '#ff0000';
    ctx.globalCompositeOperation = 'lighter';
    for (const p of polygons) {
      if (pass && !p.sea) continue;
      const path = new Path2D();
      for (const ring of p.rings) {
        ring.forEach((pt, i) => { const [x, y] = toPx(pt[0], pt[1]); i ? path.lineTo(x, y) : path.moveTo(x, y); });
        path.closePath();
      }
      ctx.fill(path, 'evenodd');
    }
  }
  const px = ctx.getImageData(0, 0, mw, mh).data;
  const mask = new Uint8Array(mw * mh);
  const cover = new Uint8Array(mw * mh); // antialiased water coverage 0..255, used for a smooth shoreline
  const sea = new Uint8Array(mw * mh);
  const seaIdx = [];
  for (let i = 0; i < mask.length; i++) {
    cover[i] = px[i * 4];
    if (px[i * 4 + 1] > 127) sea[i] = 1;
    if (px[i * 4] > 127) mask[i] = 1;
    if (px[i * 4 + 1] > 127 && i % 7 === 0) seaIdx.push(i);
  }
  // Sea surface as it appears in the elevation data (often not exactly 0 m).
  let seaRef = null;
  if (seaIdx.length > 50) seaRef = regionMedian(seaIdx, p => rawAt(p % mw, Math.floor(p / mw)));
  return { mask, cover, sea, seaRef };
}

/**
 * Carve water into the heightmap (in place).
 * mask is at heightmap resolution / scale. Water bodies whose mean surface is more than
 * lakeMax metres above waterLevel are left as flat terrain (TF3 has a single water level).
 */
/**
 * Big lakes: TF3 has one water level, so a lake above it can only show as water if it is lowered to it.
 * Inland water bodies of at least `bigLakeKm2` (game km²) whose surface is at most `bigLakeLift` m above the
 * water level are carved like sea, and the land around them is lowered into a gentle basin
 * (rises `grade` m per m from the shore, like heightmapper-tf's water normalisation). Smaller or higher
 * lakes stay as flat land. Returns { frac, lowered: [{ km2, liftM }] }.
 */
export function carveWater(hm, W, H, mask, mw, mh, scale, { waterLevel, maxDepth, lakeMax, protectLand, cover = null, smooth = 2, sea = null, bigLakeKm2 = 0, bigLakeLift = 0, grade = 0.06, floorBlur = 0, fillBelow = false, maxGrade = 0.06 }) {
  const pxKm2 = (4 * scale) ** 2 / 1e6;
  const lowered = [];
  const lakeLift = new Float32Array(mw * mh); // > 0 on lowered lakes: how far to lower them
  // 1. decide per connected water body
  const state = new Uint8Array(mw * mh); // 0 land, 1 water-unvisited, 2 carve, 3 skip
  for (let i = 0; i < mask.length; i++) state[i] = mask[i];
  const at = (mx, my) => hm[Math.min(H - 1, my * scale) * W + Math.min(W - 1, mx * scale)];
  // Stream steepness: how much the water surface climbs within ~100 m (game) along the water. Lowering a
  // steep mountain stream to the one water level cuts a deep trench, so steep stretches stay dry and
  // rivers fade out at the mountain foot. Lakes and gentle canyons (flat water surface) pass.
  let steep = null;
  if (bigLakeKm2 > 0) {
    const rw = Math.max(3, Math.round(100 / (4 * scale)));
    const lo = new Float32Array(mw * mh), hiNeg = new Float32Array(mw * mh);
    for (let my = 0; my < mh; my++) for (let mx = 0; mx < mw; mx++) {
      const i = my * mw + mx, h = mask[i] ? at(mx, my) : 0;
      lo[i] = mask[i] ? h : 1e9; hiNeg[i] = mask[i] ? -h : 1e9;
    }
    // water surface = lowest water within ~16 m: an 18 m river line also covers some of its banks
    const surf = minFilter(lo, mw, mh, Math.max(1, Math.round(16 / (4 * scale))));
    for (let i = 0; i < surf.length; i++) if (mask[i]) { lo[i] = surf[i]; hiNeg[i] = -surf[i]; }
    const mn = minFilter(lo, mw, mh, rw), mxNeg = minFilter(hiNeg, mw, mh, rw);
    const limit = maxGrade * 2 * rw * 4 * scale + 3; // metres of climb allowed across the window (+3 m noise)
    steep = new Uint8Array(mw * mh);
    for (let i = 0; i < steep.length; i++) if (mask[i] && -mxNeg[i] - mn[i] > limit) steep[i] = 1;
  }
  const stack = [];
  const seen = new Uint8Array(mw * mh); // for splitting regions into pieces after steep stretches are removed
  for (let s = 0; s < state.length; s++) {
    if (state[s] !== 1) continue;
    const region = [];
    stack.push(s); state[s] = 2;
    while (stack.length) {
      const p = stack.pop();
      region.push(p);
      const px = p % mw, py = (p - px) / mw;
      if (px > 0 && state[p - 1] === 1) { state[p - 1] = 2; stack.push(p - 1); }
      if (px < mw - 1 && state[p + 1] === 1) { state[p + 1] = 2; stack.push(p + 1); }
      if (py > 0 && state[p - mw] === 1) { state[p - mw] = 2; stack.push(p - mw); }
      if (py < mh - 1 && state[p + mw] === 1) { state[p + mw] = 2; stack.push(p + mw); }
    }
    const km2 = region.length * pxKm2;
    const hasSea = !!sea && region.some(p => sea[p]);
    if (bigLakeKm2 > 0 && (hasSea || km2 >= bigLakeKm2)) {
      // Per pixel: a river network climbs along its length, so one decision per body doesn't work.
      // Water at the level is carved as is; water up to bigLakeLift above it is lowered (with a gentle
      // valley around it, see lowerBasins); anything higher stays dry land (no canyons).
      for (const p of region) {
        const h = at(p % mw, Math.floor(p / mw)) - waterLevel;
        if (h <= lakeMax) continue;
        if (h > bigLakeLift || steep[p]) { state[p] = 3; continue; }
        lakeLift[p] = h + 2;
      }
      // Pieces left after removing steep stretches: keep those that reach water at the level, and lakes
      // (big enough and flat). Gentle bits of stream stranded up in the mountains would be lowered into holes.
      const minLakePx = bigLakeKm2 / pxKm2;
      let n = 0, sum = 0;
      for (const s0 of region) {
        if (state[s0] !== 2 || seen[s0]) continue;
        const comp = [s0]; let level = false, lo = Infinity;
        seen[s0] = 1;
        for (let k = 0; k < comp.length; k++) {
          const p = comp[k], lift = lakeLift[p];
          if (lift === 0) level = true; else lo = Math.min(lo, lift);
          const x = p % mw;
          for (const q of [x > 0 ? p - 1 : -1, x < mw - 1 ? p + 1 : -1, p - mw, p + mw]) {
            if (q < 0 || q >= state.length || state[q] !== 2 || seen[q]) continue;
            seen[q] = 1; comp.push(q);
          }
        }
        // a lake = enough of the piece within 3 m of its lowest water (arms and inflows may climb)
        let flat = 0;
        if (!level) for (const p of comp) if (lakeLift[p] <= lo + 3) flat++;
        const keep = level || flat >= minLakePx;
        for (const p of comp) {
          if (keep) { if (lakeLift[p] > 0) { n++; sum += lakeLift[p] - 2; } }
          else { lakeLift[p] = 0; state[p] = 3; }
        }
      }
      if (n) lowered.push({ km2: +(n * pxKm2).toFixed(3), liftM: +(sum / n).toFixed(1) });
    } else {
      const med = regionMedian(region, p => at(p % mw, Math.floor(p / mw)));
      if (med > waterLevel + lakeMax) for (const p of region) state[p] = 3;
    }
  }
  // Dry-land floor next to carved water: a gentle ramp (0.3 m at the shore, +5 cm per m inland, max 2 m)
  // instead of a flat floor, which left a 1.5–2 m bank along every shore.
  const pxMeters = 4 * scale;
  const ld = chamfer(state, mw, mh, 2);
  const shoreFloor = new Float32Array(mw * mh);
  for (let i = 0; i < ld.length; i++) shoreFloor[i] = waterLevel + Math.min(2, 0.3 + (ld[i] / 3) * pxMeters * 0.05);
  // 1b. sink the land around lowered lakes (relief is kept, the whole area just sits lower)
  if (lowered.length) lowerBasins(hm, W, H, lakeLift, mw, mh, scale, grade, shoreFloor, waterLevel);
  // 2. distance (in mask px) from shore for carve pixels — chamfer 3/4
  const INF = 1e9;
  const dist = new Float32Array(mw * mh);
  for (let i = 0; i < dist.length; i++) dist[i] = state[i] === 2 ? INF : 0;
  for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) {
    const i = y * mw + x;
    if (!dist[i]) continue;
    let d = dist[i];
    if (x > 0) d = Math.min(d, dist[i - 1] + 3);
    if (y > 0) {
      d = Math.min(d, dist[i - mw] + 3);
      if (x > 0) d = Math.min(d, dist[i - mw - 1] + 4);
      if (x < mw - 1) d = Math.min(d, dist[i - mw + 1] + 4);
    }
    dist[i] = d;
  }
  for (let y = mh - 1; y >= 0; y--) for (let x = mw - 1; x >= 0; x--) {
    const i = y * mw + x;
    if (!dist[i]) continue;
    let d = dist[i];
    if (x < mw - 1) d = Math.min(d, dist[i + 1] + 3);
    if (y < mh - 1) {
      d = Math.min(d, dist[i + mw] + 3);
      if (x < mw - 1) d = Math.min(d, dist[i + mw + 1] + 4);
      if (x > 0) d = Math.min(d, dist[i + mw - 1] + 4);
    }
    dist[i] = d;
  }
  // 3. apply: carve water, keep land above the waterline
  let carved = 0;
  for (let row = 0; row < H; row++) {
    const my = Math.min(mh - 1, Math.floor(row / scale));
    for (let col = 0; col < W; col++) {
      const mi = my * mw + Math.min(mw - 1, Math.floor(col / scale));
      const i = row * W + col;
      if (state[mi] === 2) {
        const dm = (dist[mi] / 3) * pxMeters; // metres from shore
        const depth = Math.min(maxDepth, 1.5 + dm * 0.08);
        const target = waterLevel - depth;
        if (hm[i] > target) hm[i] = target;
        carved++;
      } else if (protectLand && state[mi] !== 2 && hm[i] < shoreFloor[mi] && (fillBelow || (state[mi] === 0 && hm[i] > waterLevel - 1.5))) {
        // coast: only nudge terrain right at the waterline (real bathymetry is left alone);
        // inland (fillBelow): all dry land below the water level is lifted, or TF3 would flood it
        hm[i] = shoreFloor[mi];
      }
    }
  }
  // 3b. big-scale maps: smooth the sea floor away from the shore (no terraces or chamfer facets)
  if (floorBlur > 0) {
    const r = floorBlur, bl = boxBlur2(hm, W, H, r);
    const ceil = waterLevel - 1.5;
    for (let row = 0; row < H; row++) {
      const my = Math.min(mh - 1, Math.floor(row / scale));
      for (let col = 0; col < W; col++) {
        const mi = my * mw + Math.min(mw - 1, Math.floor(col / scale));
        if (state[mi] !== 2) continue;
        const dPx = (dist[mi] / 3) * scale; // heightmap px from shore
        if (dPx <= r) continue;
        const t = Math.min(1, (dPx - r) / r); // fade in between r and 2r
        const i = row * W + col;
        const v = Math.min(ceil, bl[i]);
        hm[i] = Math.min(ceil, hm[i] + (v - hm[i]) * t);
      }
    }
  }
  if (smooth > 0) smoothShore(hm, W, H, state, mw, mh, scale, cover, waterLevel, smooth);
  return { frac: carved / (W * H), lowered, state };
}

/** Chamfer 3/4 distance (in units of 3 per mask px) from every pixel to the nearest pixel with state === src. */
function chamfer(state, mw, mh, src) {
  const d = new Float32Array(mw * mh);
  for (let i = 0; i < d.length; i++) d[i] = state[i] === src ? 0 : 1e9;
  for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) {
    const i = y * mw + x; let v = d[i];
    if (!v) continue;
    if (x > 0) v = Math.min(v, d[i - 1] + 3);
    if (y > 0) {
      v = Math.min(v, d[i - mw] + 3);
      if (x > 0) v = Math.min(v, d[i - mw - 1] + 4);
      if (x < mw - 1) v = Math.min(v, d[i - mw + 1] + 4);
    }
    d[i] = v;
  }
  for (let y = mh - 1; y >= 0; y--) for (let x = mw - 1; x >= 0; x--) {
    const i = y * mw + x; let v = d[i];
    if (!v) continue;
    if (x < mw - 1) v = Math.min(v, d[i + 1] + 3);
    if (y < mh - 1) {
      v = Math.min(v, d[i + mw] + 3);
      if (x < mw - 1) v = Math.min(v, d[i + mw + 1] + 4);
      if (x > 0) v = Math.min(v, d[i + mw - 1] + 4);
    }
    d[i] = v;
  }
  return d;
}

/**
 * Remove specks the game can't use, so big-scale maps don't get speckled archipelagos:
 * non-sea water bodies and enclosed land islands smaller than minPx mask pixels.
 * Filled islands take the type (sea / lake) of the water around them. Edits mask/cover/sea in place.
 * Returns { lakes, islands } removed.
 */
export function removeSpecks(mask, cover, sea, mw, mh, minPx) {
  const out = { lakes: 0, islands: 0 };
  if (!(minPx > 1)) return out;
  const seen = new Uint8Array(mw * mh);
  const stack = [], region = [];
  for (let s = 0; s < seen.length; s++) {
    if (seen[s]) continue;
    const want = mask[s];
    region.length = 0; stack.push(s); seen[s] = 1;
    let edge = false, hasSea = false, nearSea = false;
    while (stack.length) {
      const p = stack.pop();
      region.push(p);
      if (sea[p]) hasSea = true;
      const x = p % mw, y = (p - x) / mw;
      if (x === 0 || y === 0 || x === mw - 1 || y === mh - 1) edge = true;
      for (const q of [x > 0 ? p - 1 : -1, x < mw - 1 ? p + 1 : -1, y > 0 ? p - mw : -1, y < mh - 1 ? p + mw : -1]) {
        if (q < 0) continue;
        if (mask[q] !== want) { if (sea[q]) nearSea = true; continue; }
        if (!seen[q]) { seen[q] = 1; stack.push(q); }
      }
      if (region.length >= minPx || edge) break; // big enough or touches the edge: keep, stop early
    }
    if (stack.length) { // stopped early: mark the rest of the component as seen
      while (stack.length) {
        const p = stack.pop(); const x = p % mw, y = (p - x) / mw;
        for (const q of [x > 0 ? p - 1 : -1, x < mw - 1 ? p + 1 : -1, y > 0 ? p - mw : -1, y < mh - 1 ? p + mw : -1])
          if (q >= 0 && mask[q] === want && !seen[q]) { seen[q] = 1; stack.push(q); }
      }
      continue;
    }
    if (region.length >= minPx || edge) continue;
    if (want === 1) {
      if (hasSea) continue; // sea fragments stay
      for (const p of region) { mask[p] = 0; cover[p] = 0; }
      out.lakes++;
    } else {
      for (const p of region) { mask[p] = 1; cover[p] = 255; if (nearSea) sea[p] = 1; }
      out.islands++;
    }
  }
  return out;
}

/**
 * Sink the terrain around lowered lakes. The amount is a cone field P = max over lakes of
 * (lift − grade·distance), so nearby lakes merge smoothly; its creases are rounded with a blur
 * (taking max(P, blurred P) keeps the full drop at the shoreline). Subtracting it keeps the relief:
 * hills stay hills, they just sit lower and tilt slightly toward the lake.
 */
/** Separable square min filter (radius r) with a monotonic deque, O(n). */
function minFilter(src, w, h, r) {
  // Min over a (2r+1)² window, clipped at the edges. Van Herk / Gil-Werman: per block of 2r+1 samples a
  // running min forwards (g) and backwards (b), so each window is min(b[start], g[end]) — exact, O(1) per
  // pixel. The vertical pass works on whole rows at a time (no column walks through memory).
  const k = 2 * r + 1;
  // horizontal, one row at a time, padded with +∞ so windows clip at the edges
  const n = w + 2 * r, g = new Float32Array(n), b = new Float32Array(n), tmp = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let i = 0; i < n; i++) {
      const x = i - r, v = x >= 0 && x < w ? src[o + x] : Infinity;
      g[i] = i % k === 0 ? v : Math.min(g[i - 1], v);
    }
    for (let i = n - 1; i >= 0; i--) {
      const x = i - r, v = x >= 0 && x < w ? src[o + x] : Infinity;
      b[i] = (i + 1) % k === 0 || i === n - 1 ? v : Math.min(b[i + 1], v);
    }
    for (let x = 0; x < w; x++) tmp[o + x] = Math.min(b[x], g[x + 2 * r]); // window [x-r, x+r] → padded [x, x+2r]
  }
  // vertical: the same on rows (index i = padded row number). G (forward) is stored; the backward min
  // is rolled in one row buffer while the result is written in place over tmp (rows read later are
  // always above the rows already written).
  const m = h + 2 * r, G = new Float32Array(m * w), Bn = new Float32Array(w);
  for (let i = 0; i < m; i++) {
    const y = i - r, d = i * w, start = i % k === 0;
    if (y < 0 || y >= h) { if (start) G.fill(Infinity, d, d + w); else G.copyWithin(d, d - w, d); continue; }
    const o = y * w;
    if (start) for (let x = 0; x < w; x++) G[d + x] = tmp[o + x];
    else for (let x = 0; x < w; x++) { const a = G[d - w + x], v = tmp[o + x]; G[d + x] = a < v ? a : v; }
  }
  for (let i = m - 1; i >= 0; i--) {
    const y = i - r, fresh = (i + 1) % k === 0 || i === m - 1;
    if (y < 0 || y >= h) { if (fresh) Bn.fill(Infinity); }
    else {
      const o = y * w;
      if (fresh) for (let x = 0; x < w; x++) Bn[x] = tmp[o + x];
      else for (let x = 0; x < w; x++) { const a = Bn[x], v = tmp[o + x]; Bn[x] = a < v ? a : v; }
    }
    if (i < h) { // output row i: window = padded rows [i, i+2r]
      const go = (i + 2 * r) * w, o = i * w;
      for (let x = 0; x < w; x++) { const a = Bn[x], c = G[go + x]; tmp[o + x] = a < c ? a : c; }
    }
  }
  return tmp;
}

function lowerBasins(hm, W, H, lift, mw, mh, scale, grade, floorH, waterLevel) {
  const pxM = 4 * scale, s3 = grade * pxM, s4 = s3 * Math.SQRT2;
  // P = cone value, propagated unclamped (land starts at −∞), so L — the lift of the water pixel that wins —
  // is known everywhere, also past the cone's edge (needed for a seamless fade/cap field below)
  const P = new Float32Array(lift.length);
  for (let i = 0; i < P.length; i++) P[i] = lift[i] > 0 ? lift[i] : -1e9;
  const L = Float32Array.from(lift);
  let v, l;
  const take = (j, s) => { const c = P[j] - s; if (c > v) { v = c; l = L[j]; } };
  for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) {
    const i = y * mw + x;
    v = P[i]; l = L[i];
    if (x > 0) take(i - 1, s3);
    if (y > 0) {
      take(i - mw, s3);
      if (x > 0) take(i - mw - 1, s4);
      if (x < mw - 1) take(i - mw + 1, s4);
    }
    P[i] = v; L[i] = l;
  }
  for (let y = mh - 1; y >= 0; y--) for (let x = mw - 1; x >= 0; x--) {
    const i = y * mw + x;
    v = P[i]; l = L[i];
    if (x < mw - 1) take(i + 1, s3);
    if (y < mh - 1) {
      take(i + mw, s3);
      if (x < mw - 1) take(i + mw + 1, s4);
      if (x > 0) take(i + mw - 1, s4);
    }
    P[i] = v; L[i] = l;
  }
  for (let i = 0; i < P.length; i++) if (P[i] < 0) P[i] = 0;
  // round the creases: separable box blur, 2 passes. The radius grows with how deep things were lowered
  // (a river lowered 100 m makes a ~1.7 km cone whose edge shows as a long straight fold if barely blurred)
  let maxLift = 0;
  for (let i = 0; i < lift.length; i++) if (lift[i] > maxLift) maxLift = lift[i];
  const r = Math.max(2, Math.round(Math.max(150, Math.min(800, 0.25 * maxLift / grade)) / pxM));
  const B = boxBlur2(P, mw, mh, r);
  // Never lower land below its own neighbourhood: a river high up a valley would otherwise pull its cone
  // down over land that lies LOWER than the river (down-valley, a basin floor), pushing it under the water
  // level, where it got pinned flat. Cap = (terrain min-filtered over ~250 m, smoothed) − water level, so the
  // land keeps its height above the local low point.
  const T = new Float32Array(mw * mh);
  for (let my = 0; my < mh; my++) for (let mx = 0; mx < mw; mx++) T[my * mw + mx] = hm[Math.min(H - 1, my * scale) * W + Math.min(W - 1, mx * scale)];
  const rm = Math.max(2, Math.round(250 / pxM));
  const C = boxBlur2(minFilter(T, mw, mh, rm), mw, mh, Math.max(1, rm >> 1));
  // L jumps where two lakes' areas meet: smooth it a little so there are no seams
  const Lb = boxBlur2(L, mw, mh, Math.max(2, r >> 2));
  for (let i = 0; i < C.length; i++) {
    C[i] = Math.max(0, Math.min(C[i], T[i]) - waterLevel - 0.5);
    const D0 = Math.max(P[i], B[i]), Li = Lb[i];
    // Keep the mountains: lowering fades out with height above the lake/river that causes it (gone at
    // 3× its lift above it), so valley floors and lower slopes sink but peaks keep their height.
    // Monotonic in height (no inversions); slopes near lowered water get at most ~1.33× steeper.
    // (A2 Norrland: peaks 420 m without this, 541 m at 2.5×, 500 m at 4×; 568 m with no rivers lowered.)
    // The neighbourhood cap is only for land lying BELOW the water that lowers it. For land at or above
    // it, the cap made trenches along steep streams (the min-filter picks the stream further downhill,
    // so the banks sank ~20 m less than the water). Blend over 5 m.
    // (the fade uses the smoothed lowering D0 = max(P, blurred P), not the raw cone P: using P inside the
    // cone and the blur outside left a sharp octagonal rim at the cone's edge)
    if (Li > 0) {
      const above = T[i] - (waterLevel + Li - 2);
      const fade = Math.max(0, D0 * (1 - Math.max(0, above) / (3 * Li)));
      const t = Math.min(1, Math.max(0, (above + 5) / 5)); // 0 at 5 m below the water, 1 at its level
      C[i] = Math.max(C[i] * (1 - t) + fade * t, Math.min(C[i], fade));
    }
  }
  // (no blur of the finished cap: it mixed in far-away land that needs little lowering, so river banks sank
  //  ~10 m less than the water — trenches with rock walls. All inputs above are smooth already.)
  for (let row = 0; row < H; row++) {
    const my = Math.min(mh - 1, Math.floor(row / scale));
    for (let col = 0; col < W; col++) {
      const mi = my * mw + Math.min(mw - 1, Math.floor(col / scale));
      let dlt = Math.max(P[mi], B[mi]);
      if (lift[mi] <= 0) dlt = Math.min(dlt, C[mi]);
      if (dlt <= 0) continue;
      const i = row * W + col;
      // never push land that was above the floor below it (no accidental flooding near the coast)
      hm[i] = lift[mi] > 0 ? hm[i] - dlt : Math.max(hm[i] - dlt, Math.min(hm[i], floorH[mi]));
    }
  }
}

function boxBlur2(src, w, h, r) {
  // Two passes of a separable box blur. The vertical pass keeps one running sum per column and walks the
  // rows in order (same arithmetic as walking each column, much kinder to the CPU cache).
  let a = Float32Array.from(src), b = new Float32Array(src.length);
  const n = 2 * r + 1, S = new Float64Array(w);
  const row = y => (y < 0 ? 0 : y > h - 1 ? h - 1 : y) * w;
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < h; y++) { // horizontal
      const o = y * w; let s = 0;
      for (let x = -r; x <= r; x++) s += a[o + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        b[o + x] = s / n;
        s += a[o + Math.min(w - 1, x + r + 1)] - a[o + Math.max(0, x - r)];
      }
    }
    S.fill(0); // vertical
    for (let y = -r; y <= r; y++) { const o = row(y); for (let x = 0; x < w; x++) S[x] += b[o + x]; }
    for (let y = 0; y < h; y++) {
      const o = y * w, add = row(y + r + 1), sub = row(y - r);
      for (let x = 0; x < w; x++) { a[o + x] = S[x] / n; S[x] += b[add + x] - b[sub + x]; }
    }
  }
  return a;
}

/**
 * The mask is pixel-sharp, so the waterline follows pixel stair-steps. Blend partially covered
 * edge pixels toward the water surface, then blur a narrow band along carved shores: the waterline
 * is where that smooth ramp crosses the water level, so it becomes a smooth curve.
 */
function smoothShore(hm, W, H, state, mw, mh, scale, cover, waterLevel, radius) {
  const isW = new Uint8Array(W * H);
  for (let row = 0; row < H; row++) {
    const my = Math.min(mh - 1, Math.floor(row / scale));
    for (let col = 0; col < W; col++) {
      const mi = my * mw + Math.min(mw - 1, Math.floor(col / scale));
      if (state[mi] === 2) isW[row * W + col] = 1;
      else if (cover && cover[mi] > 0 && state[mi] === 0) isW[row * W + col] = 2; // partly covered land
    }
  }
  // band: pixels within `radius + 1` of a carved-water / land boundary
  const band = new Uint8Array(W * H);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    const w = isW[i] === 1;
    if (w !== (isW[i - 1] === 1) || w !== (isW[i + 1] === 1) || w !== (isW[i - W] === 1) || w !== (isW[i + W] === 1)) band[i] = 1;
  }
  // grow the band by R = radius + 1 steps: exact 4-neighbour (L1) distance transform over the interior
  const R = radius + 1, BIG = 65535;
  const dist = new Uint16Array(W * H).fill(BIG);
  for (let i = 0; i < W * H; i++) if (band[i]) dist[i] = 0;
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    let d = dist[i];
    if (x > 1 && dist[i - 1] + 1 < d) d = dist[i - 1] + 1;
    if (y > 1 && dist[i - W] + 1 < d) d = dist[i - W] + 1;
    dist[i] = d;
  }
  for (let y = H - 2; y >= 1; y--) for (let x = W - 2; x >= 1; x--) {
    const i = y * W + x;
    let d = dist[i];
    if (x < W - 2 && dist[i + 1] + 1 < d) d = dist[i + 1] + 1;
    if (y < H - 2 && dist[i + W] + 1 < d) d = dist[i + W] + 1;
    dist[i] = d;
    if (d <= R) band[i] = 1;
  }
  // sub-pixel coastline: land pixels partly covered by water lean toward the water surface
  if (cover) {
    const wet = waterLevel - 1.5;
    for (let row = 0; row < H; row++) {
      const my = Math.min(mh - 1, Math.floor(row / scale));
      for (let col = 0; col < W; col++) {
        const i = row * W + col;
        if (isW[i] !== 2 || !band[i]) continue;
        const f = cover[my * mw + Math.min(mw - 1, Math.floor(col / scale))] / 255;
        if (hm[i] > wet) hm[i] = hm[i] * (1 - f) + wet * f;
      }
    }
  }
  // box blur (separable) of a copy, written back only inside the band
  const src = hm.slice();
  const tmp = new Float32Array(W * H);
  const win = 2 * radius + 1;
  for (let y = 0; y < H; y++) {
    const o = y * W;
    let s = 0;
    for (let k = -radius; k <= radius; k++) s += src[o + Math.min(W - 1, Math.max(0, k))];
    for (let x = 0; x < W; x++) {
      tmp[o + x] = s / win;
      s += src[o + Math.min(W - 1, x + radius + 1)] - src[o + Math.max(0, x - radius)];
    }
  }
  // vertical pass row by row (cache-friendly), one running sum per column
  const S = new Float64Array(W);
  const rowOf = y => (y < 0 ? 0 : y > H - 1 ? H - 1 : y) * W;
  for (let k = -radius; k <= radius; k++) { const o = rowOf(k); for (let x = 0; x < W; x++) S[x] += tmp[o + x]; }
  for (let y = 0; y < H; y++) {
    const o = y * W, add = rowOf(y + radius + 1), sub = rowOf(y - radius);
    for (let x = 0; x < W; x++) {
      const i = o + x;
      // carved water stays wet: narrow rivers (a few px wide) would otherwise be blurred up with their banks
      if (band[i]) hm[i] = isW[i] === 1 ? Math.min(S[x] / win, waterLevel - 1) : S[x] / win;
      S[x] += tmp[add + x] - tmp[sub + x];
    }
  }
}
