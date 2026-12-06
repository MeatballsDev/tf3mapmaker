// Biome masks for TF3's import generator (map editor → Biomes tab).
//
// Format (from the game's climates/*.clima.lua + *_import_gen.tree.lua and its own exports):
//   biomes/<name>_biomes.png    8-bit gray, same size as the heightmap. Biome index i is stored as
//                               round(i * 255 / 4) → 0, 64, 128, 191, 255 (game reads value*4 in [i-0.5, i+0.5)).
//   biomes/<name>_<layer>.png   8-bit black/white layers. Subarctic: lakes, mountains, swamps.
//                               Temperate/dry: mountains, rivers.
// Biome meaning as used by heightmapper-tf (whose maps import well):
//   0 water · 1 open land · 2 trees · 3 bare ground / hills · 4 snow / steep mountains
import { forEachVectorTile, tileToLatLon } from './mvt.js';

export const BIOME_VALUES = [0, 63, 127, 191, 255]; // same gray values as the game's own exports

// land-cover codes in the raster (spaced 40 apart so antialiased edges snap to the nearest code)
const LC = { none: 0, wood: 1, open: 2, wetland: 3, fell: 4, rock: 5, ice: 6 };

function lcCode(layer, cls, sub) {
  if (layer === 'landuse') {
    return ['residential', 'commercial', 'industrial', 'retail', 'railway', 'quarry', 'farmland'].includes(cls) ? LC.open : LC.none;
  }
  switch (cls) {
    case 'wood': return LC.wood;
    case 'wetland': return LC.wetland;
    case 'ice': return LC.ice;
    case 'rock': return LC.rock;
    case 'grass': return sub === 'fell' || sub === 'heath' ? LC.fell : LC.open;
    case 'farmland': return LC.open;
    case 'sand': return LC.open;
    default: return LC.none;
  }
}

/** Download OSM land cover polygons (OpenFreeMap / OpenMapTiles `landcover` + `landuse`). */
export async function fetchLandcover(zoomInfo, signal, onProgress) {
  const polygons = [];
  await forEachVectorTile(zoomInfo.z, zoomInfo.range, ['landcover', 'landuse'], (layers, z, tx, ty) => {
    for (const ln of ['landcover', 'landuse']) {
      const layer = layers[ln];
      if (!layer) continue;
      for (const f of layer.features) {
        if (f.type !== 3) continue;
        const code = lcCode(ln, f.props.class, f.props.subclass);
        if (!code) continue;
        const rings = f.parts.map(ring => ring.map(([x, y]) => tileToLatLon(z, tx, ty, x, y, layer.extent)));
        polygons.push({ code, rings });
      }
    }
  }, { signal, onProgress });
  return polygons;
}

/** Rasterise land cover to a Uint8Array of LC codes at W x H. Later codes win (wood < open < wetland < fell < rock < ice). */
export function rasterizeLandcover(polygons, W, H, toPx) {
  const cv = new OffscreenCanvas(W, H);
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const order = [...polygons].sort((a, b) => a.code - b.code);
  for (const p of order) {
    const v = p.code * 40;
    ctx.fillStyle = `rgb(${v},${v},${v})`;
    const path = new Path2D();
    for (const ring of p.rings) {
      ring.forEach((pt, i) => { const [x, y] = toPx(pt[0], pt[1]); i ? path.lineTo(x, y) : path.moveTo(x, y); });
      path.closePath();
    }
    ctx.fill(path, 'evenodd');
  }
  const px = ctx.getImageData(0, 0, W, H).data;
  const out = new Uint8Array(W * H);
  for (let i = 0; i < out.length; i++) out[i] = Math.min(6, Math.round(px[i * 4] / 40));
  return out;
}

/** Treeline (m, real) for a latitude — Scandinavian mountains: ~960 m at 63°N, ~690 m at 68°N. */
export function autoTreeline(lat) {
  const a = Math.abs(lat);
  if (a >= 50) return Math.max(300, 960 - 55 * (a - 63)); // Scandinavia/Alps-like: 960 m at 63°, ~1700 m at 50°
  return Math.min(3800, 1675 + (50 - a) * 85);            // rising to ~3800 m in the tropics
}

/** Smooth 2-octave value noise in [0,1] (deterministic), for a natural forest/plains mix. */
function makeNoise(seed = 1) {
  const hash = (x, y) => {
    let h = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  };
  const sm = t => t * t * (3 - 2 * t);
  const v = (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y), fx = sm(x - xi), fy = sm(y - yi);
    const a = hash(xi, yi), b = hash(xi + 1, yi), c = hash(xi, yi + 1), d = hash(xi + 1, yi + 1);
    return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
  };
  // rotated domains so the lattice of the two octaves doesn't line up into visible squares
  return (x, y) => {
    const u1 = 0.866 * x - 0.5 * y, v1 = 0.5 * x + 0.866 * y;
    const u2 = 0.643 * x + 0.766 * y, v2 = -0.766 * x + 0.643 * y;
    return 0.65 * v(u1 / 90, v1 / 90) + 0.35 * v(u2 / 25 + 100, v2 / 25 + 100);
  };
}

/** 255 on land areas (at/above the water level) that don't touch the map edge. */
function islandMask(hm, W, H, water) {
  const out = new Uint8Array(W * H);
  const seen = new Uint8Array(W * H);
  const stack = [];
  for (let s = 0; s < W * H; s++) {
    if (seen[s] || hm[s] < water) continue;
    const region = [];
    let edge = false;
    seen[s] = 1; stack.push(s);
    while (stack.length) {
      const p = stack.pop();
      region.push(p);
      const x = p % W, y = (p - x) / W;
      if (x === 0 || y === 0 || x === W - 1 || y === H - 1) edge = true;
      for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1]) {
        if (q >= 0 && !seen[q] && hm[q] >= water) { seen[q] = 1; stack.push(q); }
      }
    }
    if (!edge) for (const p of region) out[p] = 255;
  }
  return out;
}

/** 1 where every pixel in the (2r+1)² box around i has code `c` (erosion via integral image). */
function erodeCode(lc, W, H, c, r) {
  const S = new Uint32Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) {
      row += lc[y * W + x] === c ? 1 : 0;
      S[(y + 1) * (W + 1) + x + 1] = S[y * (W + 1) + x + 1] + row;
    }
  }
  const out = new Uint8Array(W * H), full = (2 * r + 1) * (2 * r + 1);
  for (let y = r; y < H - r; y++) for (let x = r; x < W - r; x++) {
    const a = S[(y - r) * (W + 1) + x - r], b = S[(y - r) * (W + 1) + x + r + 1];
    const cc = S[(y + r + 1) * (W + 1) + x - r], d = S[(y + r + 1) * (W + 1) + x + r + 1];
    if (d - b - cc + a === full) out[y * W + x] = 1;
  }
  return out;
}

// Biome indices follow heightmapper-tf (github.com/Skyl3lazer/heightmapper-tf), whose maps import
// well in TF3: 0 water (incl. lakes above the water level) · 1 open land (crops, grass, built, default)
// · 2 trees · 3 bare ground / hills · 4 snow / steep mountains.
// Layers: lakes = inland water, swamps = wetland, mountains = steep ground.
//  hm      final heightmap (game metres), W x H     raw  real-world elevation (m) before scaling
//  latAt(col,row) -> latitude (coarse grid)         lc   land-cover codes (or null)
//  lake(col,row)  -> true for inland (non-sea) water
export function buildBiomeMasks({ hm, raw, W, H, water, lc, lake, latAt, treeline = 0, snowAbove = 600, defaultLand = 'mixed', forestShare = 0.75, climate = 'subarctic' }) {
  const biomes = new Uint8Array(W * H);
  const lakes = new Uint8Array(W * H);
  const swamps = new Uint8Array(W * H);
  const mountains = new Uint8Array(W * H);
  // treeline per 64-px block (latitude changes slowly)
  const B = 64, bw = Math.ceil(W / B), bh = Math.ceil(H / B);
  const tl = new Float32Array(bw * bh);
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    tl[by * bw + bx] = treeline > 0 ? treeline : autoTreeline(latAt(Math.min(W - 1, bx * B + B / 2), Math.min(H - 1, by * B + B / 2)));
  }
  const counts = [0, 0, 0, 0, 0];
  // in-game slope thresholds (central difference over 2 px = 8 m)
  const tanD = d => Math.tan(d * Math.PI / 180) * 8;
  const hillTan = tanD(22), steepTan = tanD(30), maskTan = tanD(25);
  const noise = makeNoise(7);
  // noise threshold so that ~forestShare of untagged land becomes forest (value noise is ~bell shaped)
  const nThr = 0.5 + (0.5 - forestShare) * 0.55;
  // swamps: wetland minus a thin rim, so tiny bog slivers don't become swamp
  const swampCore = lc ? erodeCode(lc, W, H, LC.wetland, 2) : null;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const isLake = lake(x, y); // all OSM inland water — also lakes left as flat land above the water level
      if (isLake) lakes[i] = 255;
      if (hm[i] < water) {
        biomes[i] = 0; counts[0]++;
        continue;
      }
      if (isLake) { biomes[i] = 0; counts[0]++; continue; } // raised lake: water biome, like the demo map
      const t = tl[((y / B) | 0) * bw + ((x / B) | 0)];
      const r = raw[i];
      const c = lc ? lc[i] : LC.none;
      // slope, ignoring carved shore/river banks (any neighbour within 2 px under water)
      let g = 0;
      if (x > 1 && y > 1 && x < W - 2 && y < H - 2 &&
          hm[i + 2] >= water && hm[i - 2] >= water && hm[i + 2 * W] >= water && hm[i - 2 * W] >= water &&
          hm[i + 1] >= water && hm[i - 1] >= water && hm[i + W] >= water && hm[i - W] >= water &&
          !lake(x + 2, y) && !lake(x - 2, y) && !lake(x, y + 2) && !lake(x, y - 2)) {
        g = Math.hypot(hm[i + 1] - hm[i - 1], hm[i + W] - hm[i - W]);
      }
      let b;
      if (c === LC.ice || r > t + snowAbove || g > steepTan) b = 4;
      else if (r > t || c === LC.rock || c === LC.fell || g > hillTan) b = 3;
      else if (c === LC.wood) b = 2;
      else if (c === LC.open || c === LC.wetland) b = 1;
      else if (defaultLand === 'forest') b = 2;
      else if (defaultLand === 'open' || defaultLand === 'plains') b = 1;
      else b = noise(x, y) > nThr ? 2 : 1;
      biomes[i] = BIOME_VALUES[b]; counts[b]++;
      if (swampCore && swampCore[i]) swamps[i] = 255;
      if (c === LC.rock || g > maskTan) mountains[i] = 255;
    }
  }
  const n = W * H;
  // layer files per climate (same set as heightmapper-tf; the Dry-only coast_hills / mesas /
  // monument_valley and Tropical volcano layers are not generated — the game treats a missing layer as empty)
  let masks;
  if (climate === 'subarctic') masks = { biomes, lakes, mountains, swamps };
  else if (climate === 'tropical') masks = { biomes, mountains, islands: islandMask(hm, W, H, water) };
  else masks = { biomes, mountains, rivers: lakes }; // temperate, dry
  return {
    masks,
    stats: counts.map(v => +(v / n * 100).toFixed(1)),
  };
}
