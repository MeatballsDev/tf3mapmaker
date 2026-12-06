// Full-screen interactive preview of a generated map: layers (terrain, heightmap, biomes, steepness),
// overlay (towns), wheel zoom + drag pan, and a readout under the cursor.

const BIOME_COL = [[64, 112, 168], [168, 190, 104], [52, 108, 60], [150, 128, 102], [236, 238, 242]];
const BIOME_NAME = ['water', 'open land', 'trees', 'bare / hills', 'snow / steep'];

let state = null; // the open preview

export function closePreview() {
  if (!state) return;
  state.root.hidden = true;
  window.removeEventListener('keydown', state.onKey);
  state = null;
  const b = document.getElementById('showPreviewBtn'); if (b) b.hidden = false; // way back to the preview
}

/**
 * data: { hm, W, H, water, min, max, biomeGray, towns:[{name,x,y,sizeFactor}], Wm, Hm, mpp, name }
 */
export function openPreview(data) {
  closePreview();
  const root = document.getElementById('previewOverlay');
  const cv = document.getElementById('pvCanvas');
  const readout = document.getElementById('pvReadout');
  const legend = document.getElementById('pvLegend');
  root.hidden = false;
  document.getElementById('showPreviewBtn').hidden = true;
  document.getElementById('pvTitle').textContent = data.name;
  const { hm, W, H, water, min, max, biomeGray, Wm, Hm, mpp } = data;
  // layer resolution: at most ~2000 px on the long side
  const step = Math.max(1, Math.ceil(Math.max(W, H) / 2000));
  const pw = Math.floor((W - 1) / step) + 1, ph = Math.floor((H - 1) / step) + 1;
  const at = (x, y) => hm[Math.min(H - 1, y * step) * W + Math.min(W - 1, x * step)];
  const cell = step * mpp;
  // per-pixel shade + slope (shared by layers)
  const shade = new Float32Array(pw * ph), slope = new Float32Array(pw * ph);
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    const dzdx = (at(Math.min(pw - 1, x + 1), y) - at(Math.max(0, x - 1), y)) / (2 * cell);
    const dzdy = (at(x, Math.min(ph - 1, y + 1)) - at(x, Math.max(0, y - 1))) / (2 * cell);
    const nl = Math.hypot(dzdx * 2, dzdy * 2, 1);
    shade[y * pw + x] = Math.max(0.25, (dzdx * 2 * 0.6 + dzdy * 2 * 0.6 + 0.53) / nl / 0.85);
    slope[y * pw + x] = Math.atan(Math.hypot(dzdx, dzdy)) * 180 / Math.PI;
  }
  const landSpan = Math.max(1, max - Math.max(min, water));
  const LAYERS = {
    terrain: (x, y, i, h) => {
      if (h < water) { const t = Math.min(1, (water - h) / 40); return [70 - 35 * t, 130 - 45 * t, 185 - 35 * t]; }
      const t = Math.min(1, (h - Math.max(min, water)) / landSpan); let r, g, b;
      if (t < 0.35) { const u = t / 0.35; r = 92 + 80 * u; g = 140 + 20 * u; b = 72 + 30 * u; }
      else if (t < 0.75) { const u = (t - 0.35) / 0.4; r = 172 - 20 * u; g = 160 - 30 * u; b = 102 + 10 * u; }
      else { const u = (t - 0.75) / 0.25; r = 152 + 100 * u; g = 130 + 120 * u; b = 112 + 140 * u; }
      const s = shade[i]; return [r * s, g * s, b * s];
    },
    height: (x, y, i, h) => { const v = 255 * (h - min) / Math.max(1, max - min); return [v, v, v]; },
    biomes: (x, y, i, h) => {
      const b = biomeGray ? Math.round(biomeGray[Math.min(H - 1, y * step) * W + Math.min(W - 1, x * step)] / 63.75) : (h <= water ? 0 : 1);
      const c = BIOME_COL[b], s = b === 0 ? 1 : 0.55 + 0.45 * shade[i]; return [c[0] * s, c[1] * s, c[2] * s];
    },
    slope: (x, y, i, h) => {
      if (h <= water) return [40, 70, 110];
      const d = slope[i];
      const c = d < 5 ? [70, 150, 80] : d < 12 ? [170, 190, 80] : d < 22 ? [230, 180, 60] : d < 35 ? [225, 110, 50] : [190, 40, 50];
      const s = 0.7 + 0.3 * shade[i]; return [c[0] * s, c[1] * s, c[2] * s];
    },
  };
  const cache = {};
  const layerCanvas = name => {
    if (cache[name]) return cache[name];
    const c = document.createElement('canvas'); c.width = pw; c.height = ph;
    const ctx = c.getContext('2d'); const img = ctx.createImageData(pw, ph); const d = img.data; const f = LAYERS[name];
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
      const i = y * pw + x, [r, g, b] = f(x, y, i, at(x, y)), o = i * 4;
      d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    return (cache[name] = c);
  };
  const st = state = { root, layer: 'terrain', show: { towns: true }, k: 1, ox: 0, oy: 0 };
  // game metres → layer px
  const gx = x => (x + Wm / 2) / Wm * pw, gy = y => (Hm / 2 - y) / Hm * ph;
  const fit = () => {
    const r = cv.getBoundingClientRect();
    st.k = Math.min(r.width / pw, r.height / ph) * 0.96;
    st.ox = (r.width - pw * st.k) / 2; st.oy = (r.height - ph * st.k) / 2;
  };
  const draw = () => {
    const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(r.width * dpr) || cv.height !== Math.round(r.height * dpr)) { cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr); }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0e1014'; ctx.fillRect(0, 0, r.width, r.height);
    ctx.imageSmoothingEnabled = st.k < 2;
    ctx.drawImage(layerCanvas(st.layer), st.ox, st.oy, pw * st.k, ph * st.k);
    const sx = x => st.ox + gx(x) * st.k, sy = y => st.oy + gy(y) * st.k;
    if (st.show.towns) {
      ctx.font = '12px system-ui, sans-serif'; ctx.textBaseline = 'middle';
      for (const t of data.towns || []) {
        const x = sx(t.x), y = sy(t.y);
        ctx.fillStyle = '#e8483c'; ctx.strokeStyle = '#111'; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(x, y, 3 + t.sizeFactor * 2.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,.75)'; ctx.strokeText(t.name, x + 9, y);
        ctx.fillStyle = '#fff'; ctx.fillText(t.name, x + 9, y);
      }
    }
  };
  st.redraw = () => requestAnimationFrame(draw);

  // legend per layer
  const sw = c => `<i style="background:${c}"></i>`;
  const legends = {
    terrain: `${sw('#4682b9')}water ${sw('#5c8c48')}low ${sw('#ac9f66')}mid ${sw('#f8f8fc')}high`,
    height: `<span>black = ${min} m</span><span>white = ${max} m</span><span>(what TF3 imports)</span>`,
    biomes: BIOME_COL.map((c, i) => `${sw(`rgb(${c})`)}${BIOME_NAME[i]}`).join(' ') + (biomeGray ? '' : ' <em>(biomes were off)</em>'),
    slope: `${sw('#469650')}&lt;5° ${sw('#aabe50')}5–12° ${sw('#e6b43c')}12–22° ${sw('#e16e32')}22–35° ${sw('#be2832')}&gt;35°`,
  };
  const setLegend = () => { legend.innerHTML = legends[st.layer]; };

  // controls
  for (const b of root.querySelectorAll('[data-layer]')) {
    b.classList.toggle('on', b.dataset.layer === st.layer);
    b.onclick = () => { st.layer = b.dataset.layer; for (const o of root.querySelectorAll('[data-layer]')) o.classList.toggle('on', o === b); setLegend(); st.redraw(); };
  }
  for (const c of root.querySelectorAll('[data-show]')) {
    c.checked = st.show[c.dataset.show];
    c.onchange = () => { st.show[c.dataset.show] = c.checked; setLegend(); st.redraw(); };
  }
  document.getElementById('pvFit').onclick = () => { fit(); st.redraw(); };
  document.getElementById('pvClose').onclick = closePreview;
  st.onKey = e => { if (e.key === 'Escape') closePreview(); };
  window.addEventListener('keydown', st.onKey);

  // zoom / pan / hover
  cv.onwheel = e => {
    e.preventDefault();
    const r = cv.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
    const f = Math.exp(-e.deltaY * 0.0015), k = Math.min(40, Math.max(0.05, st.k * f));
    st.ox = mx - (mx - st.ox) * k / st.k; st.oy = my - (my - st.oy) * k / st.k; st.k = k;
    st.redraw();
  };
  let drag = null;
  cv.onpointerdown = e => { drag = { x: e.clientX, y: e.clientY, ox: st.ox, oy: st.oy }; cv.setPointerCapture(e.pointerId); cv.classList.add('grab'); };
  cv.onpointerup = () => { drag = null; cv.classList.remove('grab'); };
  cv.onpointermove = e => {
    const r = cv.getBoundingClientRect();
    if (drag) { st.ox = drag.ox + e.clientX - drag.x; st.oy = drag.oy + e.clientY - drag.y; st.redraw(); return; }
    const lx = (e.clientX - r.left - st.ox) / st.k, ly = (e.clientY - r.top - st.oy) / st.k;
    if (lx < 0 || ly < 0 || lx >= pw || ly >= ph) { readout.textContent = ''; return; }
    const col = Math.min(W - 1, Math.floor(lx * step)), row = Math.min(H - 1, Math.floor(ly * step));
    const h = hm[row * W + col], i = Math.floor(ly) * pw + Math.floor(lx);
    const b = biomeGray ? Math.round(biomeGray[row * W + col] / 63.75) : (h <= water ? 0 : 1);
    const mxm = lx / pw * Wm - Wm / 2, mym = Hm / 2 - ly / ph * Hm;
    readout.textContent = `${h < water ? 'water, depth ' + (water - h).toFixed(1) + ' m' : 'height ' + h.toFixed(1) + ' m'} · slope ${slope[i].toFixed(0)}° · ${BIOME_NAME[b]}`
      + ` · x ${Math.round(mxm)} m, y ${Math.round(mym)} m`;
  };
  cv.onpointerleave = () => { readout.textContent = ''; };
  new ResizeObserver(() => state === st && st.redraw()).observe(cv);
  setLegend();
  fit();
  st.redraw();
}
