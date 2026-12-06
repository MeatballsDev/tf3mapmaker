import { SIZES, RATIOS, getDims, METERS_PER_PIXEL } from './sizes.js';
import { makeFrame, corners, outline, bboxOf, metersPerTilePixel } from './geo.js';
import { chooseZoom, loadTiles, makeSampler, boxBlur } from './terrain.js';
import { PLACE_TYPES, fetchPlaces, fetchPlacesFromTiles, selectTowns, sizeFactorFromPop, townsToLua } from './towns.js';
import { encodePNG16, encodePNG8, buildZip } from './encode.js';
import { fetchLandcover, rasterizeLandcover, buildBiomeMasks } from './biomes.js';
import { openPreview } from './preview.js';
const CLIMATE_NAMES = { temperate: 'Temperate', dry: 'Dry', tropical: 'Tropical', subarctic: 'Subarctic' };
import { fetchWater, waterZoom, rasterizeWater, carveWater, removeSpecks } from './water.js';

const $ = id => document.getElementById(id);
// Let the page repaint between chunks. MessageChannel instead of setTimeout(0): timers are clamped to
// ≥4 ms when nested, and to ~1 s in a background tab, which made generation crawl when not in front.
const yieldCh = new MessageChannel(), yieldQ = [];
yieldCh.port1.onmessage = () => yieldQ.shift()?.();
const yieldUI = () => new Promise(r => { yieldQ.push(r); yieldCh.port2.postMessage(0); });

const DETAIL = {
  fast: { maxZoom: 12, maxTiles: 150 },
  normal: { maxZoom: 14, maxTiles: 600 },
  high: { maxZoom: 15, maxTiles: 2500 },
};

// ---------- state ----------
const STORE_KEY = 'tf3mapmaker.v1';
const APP_VERSION = (document.querySelector('footer .ver')?.textContent.match(/v[\d.]+/) || [''])[0];
const defaults = {
  center: [59.3293, 18.0686], zoom: 10, sizeId: 'small', ratio: '1:1', landscape: false, rotation: 0, scale: 1,
  projection: 'mercator', autoHeight: true, maxSlope: 12, mountain: 0, slopeCap: 35,
  detail: 'normal', exag: 1, blur: 2, sea: 40, water: 0, fixed: false, fixedMin: -50, fixedMax: 1500,
  osmWater: true, lakeMax: 5, protectLand: true, bigLakes: true, bigLakeKm2: 0.02, bigLakeLift: 200, rivers: true, townRoom: 1, townNeeds: 2, climate: 'subarctic', autoMountain: true,
  biomes: true, treeline: 0, defaultLand: 'mixed',
  types: ['city', 'town', 'village'], overpassPop: false, maxTowns: 40, spacing: 1500, name: 'my_map',
};
let S = { ...defaults };
try { Object.assign(S, JSON.parse(localStorage.getItem(STORE_KEY) || '{}')); } catch { /* storage unavailable */ }
// v0.5 water: old defaults (0.1 km², 120 m) left many lakes dry; move stored defaults to the new ones
if (!(S.waterV >= 2)) {
  if (S.bigLakeKm2 === 0.1) S.bigLakeKm2 = defaults.bigLakeKm2;
  if (S.bigLakeLift === 120) S.bigLakeLift = defaults.bigLakeLift;
  S.waterV = 2;
}
const save = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(S)); } catch { /* ignore */ } };

let places = [];          // raw OSM places for placesKey area
let placesKey = null;     // area signature the places were fetched for
let townsNote = '';       // e.g. Overpass fallback notice
const townEdits = new Map(); // osmId -> { enabled, name, sizeFactor }
let towns = [];           // currently selected towns (with x,y)
let result = null;        // last generated output
let abort = null;

// ---------- map ----------
const map = L.map('map', { zoomControl: true }).setView(S.center, S.zoom);
const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19, attribution: '&copy; OpenStreetMap contributors',
}).addTo(map);
const topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
  maxZoom: 17, attribution: '&copy; OpenStreetMap contributors, SRTM | &copy; OpenTopoMap (CC-BY-SA)',
});
L.control.layers({ 'OpenStreetMap': osm, 'OpenTopoMap (relief)': topo }).addTo(map);

const areaPoly = L.polygon([], { color: '#2d5d8c', weight: 2, fillColor: '#3c6a97', fillOpacity: 0.14 }).addTo(map);
const topEdge = L.polyline([], { color: '#2d5d8c', weight: 5 }).addTo(map);
topEdge.bindTooltip('Top edge of heightmap', { sticky: true });
const centerPin = L.marker(S.center, { draggable: true, title: 'Drag to move the map area' }).addTo(map);
const townLayer = L.layerGroup().addTo(map);

centerPin.on('drag', e => { const ll = e.target.getLatLng(); S.center = [ll.lat, ll.lng]; updateArea(false); });
centerPin.on('dragend', () => updateArea(true));

// drag the polygon itself
let dragStart = null;
areaPoly.on('mousedown', e => {
  dragStart = { ll: e.latlng, center: [...S.center] };
  map.dragging.disable();
  L.DomEvent.stop(e);
});
map.on('mousemove', e => {
  if (!dragStart) return;
  S.center = [dragStart.center[0] + e.latlng.lat - dragStart.ll.lat, dragStart.center[1] + e.latlng.lng - dragStart.ll.lng];
  centerPin.setLatLng(S.center);
  updateArea(false);
});
map.on('mouseup', () => { if (dragStart) { dragStart = null; map.dragging.enable(); updateArea(true); } });
map.on('moveend', () => { S.zoom = map.getZoom(); save(); });

// ---------- controls ----------
for (const s of SIZES) $('sizeSel').add(new Option(s.name + (s.experimental ? ' (experimental)' : ''), s.id));
for (const r of RATIOS) $('ratioSel').add(new Option(r, r));
for (const t of PLACE_TYPES) {
  const lab = document.createElement('label');
  lab.className = 'check';
  lab.innerHTML = `<input type="checkbox" value="${t}"> ${t}`;
  $('typeChecks').append(lab);
}

function bindControls() {
  $('sizeSel').value = S.sizeId;
  $('ratioSel').value = S.ratio;
  $('landscapeChk').checked = S.landscape;
  $('rotRange').value = S.rotation;
  $('rotInp').value = S.rotation;
  $('scaleInp').value = S.scale;
  $('scaleRange').value = Math.log10(S.scale);
  $('detailSel').value = S.detail;
  $('exagInp').value = S.exag;
  $('blurInp').value = S.blur;
  $('projSel').value = S.projection;
  $('autoHeightChk').checked = S.autoHeight;
  $('maxSlopeInp').value = S.maxSlope;
  $('slopeCapInp').value = S.slopeCap ?? 35;
  $('mountainRange').value = S.mountain;
  $('mountainOut').textContent = S.mountain.toFixed(1);
  $('mountainAutoChk').checked = S.autoMountain;
  $('seaInp').value = S.sea;
  $('waterInp').value = S.water;
  $('fixedChk').checked = S.fixed;
  $('fixedMin').value = S.fixedMin;
  $('fixedMax').value = S.fixedMax;
  $('fixedBox').hidden = !S.fixed;
  $('waterChk').checked = S.osmWater;
  $('waterBox').hidden = !S.osmWater;
  $('lakeInp').value = S.lakeMax;
  $('protectChk').checked = S.protectLand;
  $('riversChk').checked = S.rivers;
  $('bigLakesChk').checked = S.bigLakes;
  $('bigLakesBox').hidden = !S.bigLakes;
  $('bigLakeKm2Inp').value = S.bigLakeKm2;
  $('bigLakeLiftInp').value = S.bigLakeLift;
  $('biomesChk').checked = S.biomes;
  $('biomesBox').hidden = !S.biomes;
  $('treelineInp').value = S.treeline;
  if (S.defaultLand === 'plains') S.defaultLand = 'open';
  $('defaultLandSel').value = S.defaultLand || 'mixed';
  $('maxTownsInp').value = S.maxTowns;
  if (!(S.townNeeds >= 0 && S.townNeeds <= 2)) S.townNeeds = 2;
  $('needsSel').value = String(S.townNeeds);
  $('climateSel').value = S.climate;
  $('overpassChk').checked = S.overpassPop;
  $('spacingInp').value = S.spacing;
  $('townRoomSel').value = String(S.townRoom);
  $('nameInp').value = S.name;
  for (const cb of $('typeChecks').querySelectorAll('input')) cb.checked = S.types.includes(cb.value);
}
bindControls();

const num = (id, fallback) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : fallback; };
const fitIfNeeded = () => { if (!map.getBounds().contains(areaPoly.getBounds())) map.fitBounds(areaPoly.getBounds(), { padding: [30, 30] }); };
$('sizeSel').onchange = () => { S.sizeId = $('sizeSel').value; updateArea(true); fitIfNeeded(); };
$('ratioSel').onchange = () => { S.ratio = $('ratioSel').value; updateArea(true); fitIfNeeded(); };
$('landscapeChk').onchange = () => { S.landscape = $('landscapeChk').checked; updateArea(true); fitIfNeeded(); };
// slider snaps to 0 / ±90 / 180 within 3° (hard to hit exactly with the mouse); number box + reset for exact values
const setRotation = (v, commit) => {
  v = Math.round(Math.max(-180, Math.min(180, v)));
  S.rotation = v;
  $('rotRange').value = v;
  $('rotInp').value = v;
  updateArea(commit);
};
const snapRot = v => { for (const s of [-180, -90, 0, 90, 180]) if (Math.abs(v - s) <= 3) return s; return v; };
$('rotRange').oninput = () => setRotation(snapRot(+$('rotRange').value), false);
$('rotRange').onchange = () => setRotation(snapRot(+$('rotRange').value), true);
$('rotInp').onchange = () => setRotation(num('rotInp', 0), true);
$('rotZeroBtn').onclick = () => setRotation(0, true);
const setScale = (v, fromRange) => {
  S.scale = Math.round(Math.min(200, Math.max(1, v)) * 10) / 10;
  if (!fromRange) $('scaleRange').value = Math.log10(S.scale);
  $('scaleInp').value = S.scale;
};
$('scaleRange').oninput = () => { setScale(10 ** +$('scaleRange').value, true); updateArea(false); };
$('scaleRange').onchange = () => { updateArea(true); fitIfNeeded(); };
$('scaleInp').onchange = () => { setScale(num('scaleInp', 1)); updateArea(true); fitIfNeeded(); };
$('fitViewBtn').onclick = () => {
  const b = map.getBounds(), c = map.getCenter();
  const R = 6378137, D2R = Math.PI / 180;
  const merc = lat => Math.log(Math.tan(Math.PI / 4 + lat * D2R / 2));
  const k = Math.cos(c.lat * D2R);
  const viewH = (merc(b.getNorth()) - merc(b.getSouth())) * R * k;
  const viewW = (b.getEast() - b.getWest()) * D2R * R * k;
  const d = getDims(S.sizeId, S.ratio, S.landscape);
  // bounding box of the rotated game rectangle
  const t = S.rotation * D2R, cs = Math.abs(Math.cos(t)), sn = Math.abs(Math.sin(t));
  const bw = d.Wm * cs + d.Hm * sn, bh = d.Wm * sn + d.Hm * cs;
  S.center = [c.lat, c.lng];
  centerPin.setLatLng(S.center);
  setScale(Math.min(viewW / bw, viewH / bh) * 0.92);
  updateArea(true);
};
$('heightTip').onclick = e => {
  if (e.target.tagName !== 'BUTTON') return;
  S.blur = +e.target.dataset.blur;
  $('blurInp').value = S.blur;
  save();
};
$('projSel').onchange = () => { S.projection = $('projSel').value; updateArea(true); fitIfNeeded(); };
$('autoHeightChk').onchange = () => { S.autoHeight = $('autoHeightChk').checked; syncHeightUI(); save(); };
$('mountainRange').oninput = () => { S.mountain = +$('mountainRange').value; $('mountainOut').textContent = S.mountain.toFixed(1); };
$('mountainRange').onchange = () => save();
$('mountainAutoChk').onchange = () => { S.autoMountain = $('mountainAutoChk').checked; syncHeightUI(); save(); };
$('maxSlopeInp').onchange =() => { S.maxSlope = Math.min(60, Math.max(1, num('maxSlopeInp', 12))); save(); };
$('slopeCapInp').onchange = () => { S.slopeCap = Math.min(89, Math.max(0, num('slopeCapInp', 35))); save(); };
function syncHeightUI() {
  $('exagInp').disabled = S.autoHeight;
  $('mountainAutoChk').disabled = !S.autoHeight;
  $('mountainRange').disabled = S.autoHeight && S.autoMountain;
  $('slopeBox').hidden = !S.autoHeight;
}
syncHeightUI();
$('detailSel').onchange = () => { S.detail = $('detailSel').value; updateArea(true); };
for (const [id, key, fb] of [['exagInp', 'exag', 1], ['blurInp', 'blur', 0], ['seaInp', 'sea', 40], ['waterInp', 'water', 0], ['fixedMin', 'fixedMin', -50], ['fixedMax', 'fixedMax', 1500]]) {
  $(id).onchange = () => { S[key] = num(id, fb); save(); };
}
$('waterChk').onchange = () => { S.osmWater = $('waterChk').checked; $('waterBox').hidden = !S.osmWater; save(); };
$('lakeInp').onchange = () => { S.lakeMax = Math.max(0, num('lakeInp', 5)); save(); };
$('protectChk').onchange = () => { S.protectLand = $('protectChk').checked; save(); };
$('bigLakesChk').onchange = () => { S.bigLakes = $('bigLakesChk').checked; $('bigLakesBox').hidden = !S.bigLakes; save(); };
$('riversChk').onchange = () => { S.rivers = $('riversChk').checked; save(); };
$('bigLakeKm2Inp').onchange = () => { S.bigLakeKm2 = Math.max(0.001, num('bigLakeKm2Inp', 0.02)); save(); };
$('bigLakeLiftInp').onchange = () => { S.bigLakeLift = Math.max(0, num('bigLakeLiftInp', 200)); save(); };
$('biomesChk').onchange = () => { S.biomes = $('biomesChk').checked; $('biomesBox').hidden = !S.biomes; save(); };
$('treelineInp').onchange = () => { S.treeline = Math.max(0, num('treelineInp', 0)); save(); };
$('defaultLandSel').onchange = () => { S.defaultLand = $('defaultLandSel').value; save(); };
$('fixedChk').onchange =() => { S.fixed = $('fixedChk').checked; $('fixedBox').hidden = !S.fixed; save(); };
$('maxTownsInp').onchange = () => { S.maxTowns = Math.max(0, Math.round(num('maxTownsInp', 40))); refreshTowns(); save(); };
$('climateSel').onchange = () => { S.climate = $('climateSel').value; save(); };
$('needsSel').onchange = () => { S.townNeeds = +$('needsSel').value; save(); };
$('townRoomSel').onchange = () => { S.townRoom = +$('townRoomSel').value; save(); };
$('spacingInp').onchange =() => { S.spacing = Math.max(0, num('spacingInp', 1500)); refreshTowns(); save(); };
$('nameInp').onchange = () => { S.name = $('nameInp').value; save(); };
$('overpassChk').onchange = () => { S.overpassPop = $('overpassChk').checked; placesKey = null; save(); };
$('typeChecks').onchange = () => {
  S.types = [...$('typeChecks').querySelectorAll('input:checked')].map(c => c.value);
  placesKey = null; // needs refetch
  save();
};

// ---------- area ----------
function currentGeometry() {
  const d = getDims(S.sizeId, S.ratio, S.landscape);
  const sc = S.scale;
  const frame = makeFrame(S.center[0], S.center[1], S.rotation, S.projection); // works in REAL metres
  const realWm = d.Wm * sc, realHm = d.Hm * sc;
  const cs = corners(frame, realWm, realHm);
  const ring = outline(frame, realWm, realHm);
  return { ...d, sc, realWm, realHm, frame, corners: cs, ring, bbox: bboxOf(ring) };
}

function areaKey() { return [S.center[0].toFixed(5), S.center[1].toFixed(5), S.sizeId, S.ratio, S.landscape, S.rotation, S.scale, S.types.join(), S.overpassPop].join('|'); }

/** Don't download tiles finer than what one heightmap pixel covers in the real world. */
function pickZoom(g) {
  const det = DETAIL[S.detail];
  const pxReal = METERS_PER_PIXEL * g.sc;
  let zFine = det.maxZoom;
  while (zFine > 6 && metersPerTilePixel(S.center[0], zFine - 1) <= pxReal * 0.75) zFine--;
  return chooseZoom(g.bbox, Math.min(det.maxZoom, zFine), det.maxTiles);
}

function updateArea(commit) {
  const g = currentGeometry();
  areaPoly.setLatLngs(g.ring);
  topEdge.setLatLngs(g.ring.slice(0, 25));
  $('rotOut').textContent = `${S.rotation}°`;
  $('scaleOut').textContent = `1 : ${S.scale}`;
  $('centerOut').textContent = `${S.center[0].toFixed(5)}, ${S.center[1].toFixed(5)}`;
  $('dimsOut').textContent = `${(g.Wm / 1000).toFixed(3)} × ${(g.Hm / 1000).toFixed(3)} km`;
  $('realOut').textContent = `${(g.realWm / 1000).toFixed(g.sc >= 10 ? 0 : 1)} × ${(g.realHm / 1000).toFixed(g.sc >= 10 ? 0 : 1)} km (${(METERS_PER_PIXEL * g.sc).toFixed(0)} m/px${S.projection === 'mercator' && g.realHm > 100000 ? ' at centre' : ''})`;
  $('pxOut').textContent = `${g.W} × ${g.H} px (16-bit)`;
  $('expWarn').hidden = !g.size.experimental;
  const zc = pickZoom(g);
  $('tilesOut').textContent = `${zc.count} tiles · z${zc.z} · ~${metersPerTilePixel(S.center[0], zc.z).toFixed(1)} m/px`;
  const recBlur = Math.min(10, Math.max(2, Math.round(1 + 1.5 * Math.log2(g.sc))));
  $('heightTip').hidden = g.sc < 3 || S.blur >= recBlur;
  $('heightTip').innerHTML = `Scaled map: small real hills become tiny steep lumps. Smoothing ≈ ${recBlur} px recommended <button type="button" class="link" data-blur="${recBlur}">use</button>`;
  if (placesKey) refreshTowns();
  if (commit) save();
}

// ---------- search ----------
$('searchForm').onsubmit = async e => {
  e.preventDefault();
  const q = $('searchInput').value.trim();
  if (!q) return;
  const ul = $('searchResults');
  ul.innerHTML = '<li>Searching…</li>';
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=6&q=${encodeURIComponent(q)}`, { headers: { 'Accept-Language': 'en' } });
    const list = await res.json();
    ul.innerHTML = '';
    if (!list.length) ul.innerHTML = '<li>No results</li>';
    for (const r of list) {
      const li = document.createElement('li');
      li.textContent = r.display_name;
      li.onclick = () => {
        S.center = [+r.lat, +r.lon];
        centerPin.setLatLng(S.center);
        updateArea(true);
        map.fitBounds(areaPoly.getBounds(), { padding: [30, 30] });
        ul.innerHTML = '';
      };
      ul.append(li);
    }
  } catch (err) {
    ul.innerHTML = `<li>Search failed: ${err.message}</li>`;
  }
};

// ---------- towns ----------
async function ensurePlaces(signal) {
  const key = areaKey();
  if (placesKey === key) return;
  if (!S.types.length) { places = []; placesKey = key; return; }
  const g = currentGeometry();
  status('Fetching towns…');
  townsNote = '';
  if (S.overpassPop) {
    try {
      places = await fetchPlaces(g.bbox, S.types, signal, msg => status(msg));
      placesKey = key;
      return;
    } catch (err) {
      if (signal?.aborted) throw err;
      console.warn(err);
      townsNote = 'Overpass unavailable — used map tiles with estimated populations.';
    }
  }
  places = await fetchPlacesFromTiles(g.bbox, S.types, signal, msg => status(msg));
  placesKey = key;
}

function refreshTowns() {
  const g = currentGeometry();
  for (const p of places) { const [rx, ry] = g.frame.toLocal(p.lat, p.lon); p.x = rx / g.sc; p.y = ry / g.sc; }
  const sel = selectTowns(places, { Wm: g.Wm, Hm: g.Hm, minSpacing: S.spacing, maxCount: S.maxTowns });
  towns = sel.map(p => {
    const ed = townEdits.get(p.osmId) || { enabled: true, name: p.name, sizeFactor: sizeFactorFromPop(p.effectivePop) };
    townEdits.set(p.osmId, ed);
    return { ...p, ed };
  });
  renderTowns();
}

function renderTowns() {
  const tb = $('townsTable').tBodies[0];
  tb.innerHTML = '';
  townLayer.clearLayers();
  for (const t of towns) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td><input type="checkbox"></td><td><input type="text"></td><td>${t.type}</td><td>${t.population ? t.population.toLocaleString() : '<span title="no population tag; estimated">~</span>'}</td><td><input type="number" min="0.5" max="3" step="0.05"></td>`;
    const [cb, nm, sf] = tr.querySelectorAll('input');
    cb.checked = t.ed.enabled;
    nm.value = t.ed.name;
    sf.value = t.ed.sizeFactor;
    cb.onchange = () => { t.ed.enabled = cb.checked; drawTownMarkers(); updateTownCount(); };
    nm.onchange = () => { t.ed.name = nm.value; drawTownMarkers(); };
    sf.onchange = () => { const v = parseFloat(sf.value); if (Number.isFinite(v)) t.ed.sizeFactor = v; };
    tb.append(tr);
  }
  $('townsBox').hidden = !placesKey;
  drawTownMarkers();
  updateTownCount();
}

function updateTownCount() {
  const n = towns.filter(t => t.ed.enabled).length;
  const stale = placesKey && placesKey !== areaKey();
  $('townsCount').textContent = `${n} of ${towns.length} towns selected (${places.length} found)${stale ? ' · area changed, will refetch on generate' : ''}${townsNote ? ' · ' + townsNote : ''}`;
}

function drawTownMarkers() {
  townLayer.clearLayers();
  for (const t of towns) {
    const m = L.circleMarker([t.lat, t.lon], {
      radius: 3 + t.ed.sizeFactor * 2.5, color: '#1b1305', weight: 1,
      fillColor: t.ed.enabled ? '#e8483c' : '#777', fillOpacity: t.ed.enabled ? 0.9 : 0.5,
    });
    if (t.ed.enabled) m.bindTooltip(t.ed.name, { permanent: towns.length <= 60, direction: 'right', className: 'town-label', offset: [6, 0] });
    townLayer.addLayer(m);
  }
}

$('townsAllBtn').onclick = () => {
  const allOn = towns.every(t => t.ed.enabled);
  for (const t of towns) t.ed.enabled = !allOn;
  renderTowns();
};

$('townsBtn').onclick = async () => {
  $('townsBtn').disabled = true;
  try {
    placesKey = null;
    await ensurePlaces();
    refreshTowns();
    status(`Found ${places.length} places.`);
  } catch (err) {
    status(err.message, true);
  } finally {
    $('townsBtn').disabled = false;
  }
};

// ---------- generation ----------
// step timing (window.__steps after a run): time spent under each status message, grouped by its first words
let stepT = 0, stepKey = '';
window.__steps = {};
function status(msg, isErr = false) {
  const now = performance.now(), key = msg.replace(/[\d/]+.*$/s, '').trim().slice(0, 40);
  if (stepKey) window.__steps[stepKey] = Math.round((window.__steps[stepKey] || 0) + now - stepT);
  stepT = now; stepKey = key;
  $('status').textContent = msg; $('status').classList.toggle('err', isErr);
}
function progress(f) { $('progress').hidden = f == null; $('progressBar').style.width = `${Math.round((f || 0) * 100)}%`; }

function safeName() { return (S.name || 'my_map').trim().replace(/[^\w\-]+/g, '_').replace(/^_+|_+$/g, '') || 'my_map'; }

$('cancelBtn').onclick = () => abort?.abort();

$('genBtn').onclick = async () => {
  abort = new AbortController();
  const signal = abort.signal;
  $('genBtn').disabled = true;
  $('cancelBtn').hidden = false;
  const t0 = performance.now();
  try {
    const g = currentGeometry();
    const { W, H, Wm, Hm, frame, sc } = g;
    const zc = pickZoom(g);

    // 1. tiles
    status(`Downloading ${zc.count} elevation tiles (zoom ${zc.z})…`);
    progress(0);
    const tiles = await loadTiles(zc.z, zc.range, { signal, onProgress: (f, d, n) => { progress(f * 0.5); status(`Downloading elevation tiles ${d}/${n}…`); } });

    // 2. sample
    status(`Sampling ${W}×${H} heightmap…`);
    const sample = makeSampler(tiles, zc.z);
    const hm = new Float32Array(W * H);
    const hw = Wm / 2, hh = Hm / 2;
    // Mercator frame: tile pixels are an affine function of map metres, so skip the per-pixel trig
    const aff = frame.tilePxAffine ? frame.tilePxAffine(zc.z) : null;
    for (let row = 0; row < H; row++) {
      const y = (hh - row * METERS_PER_PIXEL) * sc;
      const o = row * W;
      if (aff) {
        const [ax, bx, cx, ay, by, cy] = aff;
        for (let col = 0; col < W; col++) {
          const x = (col * METERS_PER_PIXEL - hw) * sc;
          hm[o + col] = sample.atPx(ax * x + bx * y + cx, ay * x + by * y + cy);
        }
      } else {
        for (let col = 0; col < W; col++) {
          const [lat, lon] = frame.toLatLon((col * METERS_PER_PIXEL - hw) * sc, y);
          hm[o + col] = sample(lat, lon);
        }
      }
      if (row % 64 === 0) { progress(0.5 + 0.25 * row / H); await yieldUI(); if (signal.aborted) throw new DOMException('Cancelled', 'AbortError'); }
    }
    tiles.clear();

    // 3. smooth + scale
    if (S.blur > 0) { status('Smoothing…'); await boxBlur(hm, W, H, Math.round(S.blur), 2, yieldUI); }
    const rawElev = S.biomes ? hm.slice() : null; // real-world metres, for treeline / snowline
    const water = S.water, floor = water - Math.abs(S.sea);

    // water bodies from OSM — rasterised first, so the base level can be chosen before heights are scaled
    let waterWarn = '', waterInfo = null, lakeAt = () => false, waterZoomInfo = null, W8 = null, baseInfo = null;
    if (S.osmWater) {
      try {
        const wz = waterZoom(g.bbox, zc.z + 1);
        const wd = await fetchWater(g.bbox, wz, signal, (d, n) => status(`Downloading water tiles ${d}/${n} (zoom ${wz.z})…`), { rivers: S.rivers });
        if (wd.missing.length) waterWarn = `⚠ ${wd.missing.length} water tile(s) could not be downloaded (${wd.missing.slice(0, 3).join(', ')}) — sea/lakes there may show as land. Generate again.`;
        status(`Rasterising ${wd.polygons.length} water polygons…`);
        await yieldUI();
        const scale = W * H > 20e6 ? 2 : 1;
        const mw = Math.ceil(W / scale), mh = Math.ceil(H / scale);
        const toPx = (lat, lon) => { const [rx, ry] = frame.toLocal(lat, lon); return [(rx / sc + hw) / METERS_PER_PIXEL / scale + 0.5, (hh - ry / sc) / METERS_PER_PIXEL / scale + 0.5]; };
        const rawAt = (mx, my) => hm[Math.min(H - 1, my * scale) * W + Math.min(W - 1, mx * scale)];
        // rivers ~18 game m wide: narrower ones don't read as water in TF3
        const { mask, cover, sea, seaRef } = rasterizeWater(wd, mw, mh, toPx, rawAt, S.rivers ? 18 / (METERS_PER_PIXEL * scale) : 0);
        // Coast cleanup grows with world scale (1:1–1:5 keep full detail).
        const speckPx = Math.round(Math.max(0, (sc - 5) * 0.6) / (scale * scale));
        const specks = removeSpecks(mask, cover, sea, mw, mh, speckPx);
        waterZoomInfo = wz;
        lakeAt = (x, y) => { const mi = Math.min(mh - 1, Math.floor(y / scale)) * mw + Math.min(mw - 1, Math.floor(x / scale)); return mask[mi] === 1 && !sea[mi]; };
        W8 = { wz, wd, scale, mw, mh, mask, cover, sea, seaRef, speckPx, specks };
      } catch (err) {
        if (signal.aborted) throw err;
        console.warn(err);
        waterWarn = `Water skipped: ${err.message}`;
      }
    }
    // Base level: TF3 has ONE water level. Choose which real height becomes it (before scaling):
    //  coast → the sea surface · inland → the lowest real lake/river · no water at all → just below the lowest land
    {
      let base = 0, why = 'sea level';
      let seaPx = 0;
      if (W8) for (let i = 0; i < W8.sea.length; i++) seaPx += W8.sea[i];
      if (W8 && seaPx > 0.002 * W8.sea.length) {
        // elevation data often has the sea surface a few m above 0 (never shift by negative bathymetry)
        if (W8.seaRef != null && W8.seaRef > 0 && W8.seaRef < 40) base = W8.seaRef;
        why = 'sea';
      } else {
        // the lowest water BODY (median surface of each connected lake/river ≥ ~0.05 game km²), so lower
        // basins around it are not filled flat
        let best = null;
        if (W8) {
          const { mask, mw, mh, scale } = W8, seen = new Uint8Array(mask.length), stack = [];
          const minPx = Math.max(30, Math.round(50000 / (16 * scale * scale)));
          const elev = p => hm[Math.min(H - 1, Math.floor(p / mw) * scale) * W + Math.min(W - 1, (p % mw) * scale)];
          for (let s = 0; s < mask.length; s++) {
            if (!mask[s] || seen[s]) continue;
            const reg = []; stack.push(s); seen[s] = 1;
            while (stack.length) {
              const p = stack.pop(); reg.push(p);
              const x = p % mw;
              for (const q of [x > 0 ? p - 1 : -1, x < mw - 1 ? p + 1 : -1, p - mw, p + mw]) if (q >= 0 && q < mask.length && mask[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
            }
            if (reg.length < minPx) continue;
            const smp = []; for (let k = 0; k < reg.length; k += Math.max(1, Math.floor(reg.length / 2000))) smp.push(elev(reg[k]));
            smp.sort((a, b) => a - b);
            // a lake is flat (any percentile works); a river network climbs, so take its low end
            const low = smp[Math.floor(smp.length * 0.1)];
            if (best == null || low < best) best = low;
          }
        }
        if (best != null) {
          base = best;
          why = 'lowest lake/river';
        } else {
          const s = []; for (let i = 0; i < hm.length; i += 97) s.push(hm[i]);
          s.sort((a, b) => a - b);
          base = s[Math.floor(s.length * 0.002)] - 3;
          why = 'no water on the map: lowest land';
        }
      }
      if (Math.abs(base) > 0.01) for (let i = 0; i < hm.length; i++) hm[i] -= base;
      baseInfo = { realM: +base.toFixed(1), why };
    }
    let exag = S.exag;
    // Auto mountains: the lowland slope rule alone squashes big-scale maps flat (1:70 → ×0.15, peaks ~230 m).
    // Pick the emphasis so the mountains reach a target height that grows with world scale.
    let autoMtn = null;
    if (S.autoHeight && S.autoMountain) {
      const e0 = autoExaggeration(hm, W, H, water, S.maxSlope);
      autoMtn = { target: targetRelief(g.sc), exagEstimate: e0 };
    }
    // curve first (shape), then scale so the LOWLANDS hit the slope target
    const curveInfo = await applyMountainCurve(hm, W, H, water, S.mountain, autoMtn);
    if (autoMtn) {
      S.mountain = curveInfo ? curveInfo.emphasis : 0;
      $('mountainRange').value = S.mountain;
      $('mountainOut').textContent = S.mountain.toFixed(1);
    }
    if (S.autoHeight) {
      exag = autoExaggeration(hm, W, H, water, S.maxSlope);
      S.exag = exag;
      $('exagInp').value = exag;
      save();
    }
    if (exag !== 1) for (let i = 0; i < hm.length; i++) hm[i] = water + (hm[i] - water) * exag;
    // no needles: nothing may be steeper than the cap (peaks are clipped to cones of that slope)
    const capped = S.slopeCap > 0 ? capSlopes(hm, W, H, S.slopeCap) : 0;

    // carve the water (after scaling, in game metres)
    if (W8) {
      try {
        const { wz, wd, scale, mw, mh, mask, cover, sea, speckPx, specks } = W8;
        const floorBlur = sc <= 5 ? 0 : Math.min(20, Math.round(sc / 5));
        const shoreR = Math.max(2, Math.min(6, Math.round(1 + Math.log2(sc))));
        status('Carving water…');
        await yieldUI();
        const inland = baseInfo.why !== 'sea';
        const { frac, lowered, state } = carveWater(hm, W, H, mask, mw, mh, scale, { waterLevel: water, maxDepth: Math.abs(S.sea), lakeMax: S.lakeMax, protectLand: S.protectLand, cover, smooth: shoreR, sea, bigLakeKm2: S.bigLakes ? S.bigLakeKm2 : 0, bigLakeLift: S.bigLakeLift, floorBlur, fillBelow: inland });
        window.__w8 = { ...W8, state, base: baseInfo, exag }; // debugging
        // Lowering rivers/lakes by up to 200 m can leave new cliffs (slot canyons where streams enter the
        // mountains). Apply the slope cap again, to land only. Water counts as sitting just under the level,
        // so a deep sea/lake floor doesn't drag the coast under water.
        if (S.slopeCap > 0) {
          const t = hm.slice();
          for (let i = 0; i < t.length; i++) if (t[i] < water) t[i] = water - 0.5;
          capSlopes(t, W, H, S.slopeCap);
          for (let i = 0; i < t.length; i++) if (hm[i] >= water) hm[i] = Math.max(water + 0.2, t[i]);
        }
        waterInfo = { source: 'OpenFreeMap vector tiles (OpenMapTiles water layer)', zoom: wz.z, polygons: wd.polygons.length, riverLines: wd.lines.length, baseLevel: baseInfo, carvedPercent: +(frac * 100).toFixed(2), bigLakesLowered: lowered, coastCleanup: { minSpeckPx: speckPx, islandsFilled: specks.islands, lakeSpecksRemoved: specks.lakes, seaFloorBlurPx: floorBlur, shoreRadiusPx: shoreR } };
      } catch (err) {
        if (signal.aborted) throw err;
        console.warn(err);
        waterWarn = `Water skipped: ${err.message}`;
      }
    }

    let min = Infinity, max = -Infinity, belowWater = 0;
    for (let i = 0; i < hm.length; i++) {
      let h = hm[i];
      if (h < floor) h = floor;
      if (h < water) belowWater++;
      hm[i] = h;
      if (h < min) min = h;
      if (h > max) max = h;
    }
    if (S.fixed) { min = Math.min(S.fixedMin, S.fixedMax - 1); max = S.fixedMax; }
    min = Math.floor(min); max = Math.ceil(max);
    if (max - min < 1) max = min + 1;
    const slopes = slopeStats(hm, W, H, water);
    window.__tf3 = { hm, W, H, water }; // for debugging in the console
    const u16 = new Uint16Array(W * H);
    const k = 65535 / (max - min);
    for (let i = 0; i < hm.length; i++) {
      const v = Math.round((hm[i] - min) * k);
      u16[i] = v < 0 ? 0 : v > 65535 ? 65535 : v;
    }

    // 4. towns
    let townList = [];
    let townsWarn = '';
    let moved = [];
    if (S.maxTowns > 0 && S.types.length) {
      try {
        await ensurePlaces(signal);
        refreshTowns();
      } catch (err) {
        if (signal.aborted) throw err;
        console.warn(err);
        townsWarn = `Towns skipped: ${err.message}`;
      }
      townList = towns.filter(t => t.ed.enabled).map(t => ({ name: t.ed.name, x: t.x, y: t.y, sizeFactor: t.ed.sizeFactor }));
      moved = snapTownsToLand(townList, hm, W, H, water, S.townRoom);
      if (moved.length) console.info('[towns] moved onto land:', moved.join(', '));
      townList = townList.filter(t => !t.drop);
    }

    // 4b. biome masks (TF3 map editor → Biomes tab)
    let biomeFiles = [], biomeInfo = null, biomeWarn = '', biomeGray = null;
    if (S.biomes) {
      try {
        let lc = null;
        try {
          const lz = waterZoomInfo || waterZoom(g.bbox, zc.z + 1);
          const polys = await fetchLandcover(lz, signal, (d, n) => status(`Downloading land cover ${d}/${n}…`));
          status(`Rasterising ${polys.length} land cover polygons…`);
          await yieldUI();
          const toPxFull = (lat, lon) => { const [rx, ry] = frame.toLocal(lat, lon); return [(rx / sc + hw) / METERS_PER_PIXEL + 0.5, (hh - ry / sc) / METERS_PER_PIXEL + 0.5]; };
          lc = rasterizeLandcover(polys, W, H, toPxFull);
        } catch (err) {
          if (signal.aborted) throw err;
          console.warn(err);
          biomeWarn = `Land cover skipped (biomes from elevation only): ${err.message}`;
        }
        status('Building biome masks…');
        await yieldUI();
        const latAt = (col, row) => frame.toLatLon((col * METERS_PER_PIXEL - hw) * sc, (hh - row * METERS_PER_PIXEL) * sc)[0];
        const { masks, stats } = buildBiomeMasks({ hm, raw: rawElev, W, H, water, lc, lake: lakeAt, latAt, treeline: S.treeline, defaultLand: S.defaultLand, climate: S.climate });
        biomeGray = masks.biomes;
        for (const [layer, data] of Object.entries(masks)) {
          status(`Encoding ${layer} mask…`);
          biomeFiles.push({ layer, blob: await encodePNG8(W, H, data) });
        }
        const layerPct = {};
        for (const k of Object.keys(masks).filter(k => k !== 'biomes')) { let c = 0; const d = masks[k]; for (let i = 0; i < d.length; i++) if (d[i]) c++; layerPct[k] = +(c / d.length * 100).toFixed(2); }
        biomeInfo = { percent: { water: stats[0], open: stats[1], trees: stats[2], bareHills: stats[3], snowSteep: stats[4] }, layerPercent: layerPct, landcover: !!lc, treeline: S.treeline || 'auto', defaultLand: S.defaultLand, climate: S.climate };
      } catch (err) {
        if (signal.aborted) throw err;
        console.warn(err);
        biomeWarn = `Biomes skipped: ${err.message}`;
      }
    }

    // 5. encode
    status('Encoding 16-bit PNG…');
    const pngBlob = await encodePNG16(W, H, u16, f => progress(0.8 + 0.18 * f));
    // Industries are left to TF3 (map editor → generate industries AFTER importing the towns, so the game
    // builds its own chains around them). The file's industries table stays empty.
    const lua = townsToLua(townList, S.townNeeds, S.climate);
    const preview = renderPreview(hm, W, H, water, min, max, townList, Wm, Hm);
    const previewBlob = await new Promise(r => preview.toBlob(r, 'image/png'));
    const name = safeName();
    const meta = {
      generator: 'tf3mapmaker',
      created: new Date().toISOString(),
      name,
      mapSize: g.size.name, aspectRatio: S.ratio, landscape: S.landscape,
      heightmapPx: [W, H], extentMeters: [Wm, Hm], metersPerPixel: METERS_PER_PIXEL,
      center: { lat: S.center[0], lon: S.center[1] }, rotationDeg: S.rotation,
      worldScale: sc, realExtentMeters: [g.realWm, g.realHm],
      corners: g.corners.map(([lat, lon]) => ({ lat, lon })),
      heights: { min, max, waterLevel: water, exaggeration: exag, maxSeaDepth: Math.abs(S.sea), smoothingPx: S.blur },
      elevationSource: { tiles: 'AWS Terrain Tiles (terrarium)', zoom: zc.z, tileCount: zc.count },
      water: waterInfo,
      landSlopeDeg: slopes,
      mountainCurve: curveInfo,
      slopeCapDeg: S.slopeCap, slopeCappedPercent: +(capped * 100).toFixed(2),
      townsMovedOntoLand: moved,
      biomes: biomeInfo,
      towns: townList.length,
      underWaterPercent: +(100 * belowWater / hm.length).toFixed(2),
    };
    const settingsTxt = [
      `TF3 Map Maker — ${name}`,
      ``,
      `Map size:      ${g.size.name}${g.size.experimental ? ' (experimental)' : ''}`,
      `Aspect ratio:  ${S.ratio}${S.landscape ? ' (landscape)' : ''}`,
      `Heightmap:     heightmaps/${name}.png  (${W} x ${H} px, 16-bit grayscale)`,
      `Extent:        ${(Wm / 1000).toFixed(3)} x ${(Hm / 1000).toFixed(3)} km in game`,
      `World scale:   1:${sc}  (real area ${(g.realWm / 1000).toFixed(1)} x ${(g.realHm / 1000).toFixed(1)} km, height scale x${exag})`,
      ``,
      `Enter in the TF3 map editor:`,
      `  Min height:   ${min} m`,
      `  Max height:   ${max} m`,
      `  Water level:  ${water} m`,
      ``,
      `Towns:         towns_industries/${name}.lua  (${townList.length} towns; generate industries in the map editor after importing it)`,
      ...(biomeFiles.length ? [`Biomes:        biomes/${name}_biomes.png (+ ${biomeFiles.filter(f => f.layer !== 'biomes').map(f => '_' + f.layer).join(', ')}) — climate "${CLIMATE_NAMES[S.climate]}"; import AFTER the heightmap, then save + reload to clear gridlines`] : []),
      `Centre:        ${S.center[0].toFixed(6)}, ${S.center[1].toFixed(6)}   rotation ${S.rotation} deg`,
    ].join('\r\n');

    const previewData = { name, hm, W, H, water, min, max, biomeGray, towns: townList, Wm, Hm, mpp: METERS_PER_PIXEL };
    result = { name, pngBlob, lua, previewBlob, meta, settingsTxt, biomeFiles, biomeInfo, previewData, settings: { ...S } };
    showResult(preview, min, max, water, townList.length, belowWater / hm.length, slopes, { exag, curveInfo });
    openPreview(previewData);
    progress(1);
    const warns = [waterWarn, townsWarn, townsNote, biomeWarn].filter(Boolean);
    status(`Done in ${((performance.now() - t0) / 1000).toFixed(1)} s.${moved.length ? `\nMoved onto land: ${moved.join(', ')}` : ''}${warns.length ? '\n' + warns.join('\n') : ''}`, warns.length > 0);
  } catch (err) {
    progress(null);
    status(err.name === 'AbortError' ? 'Cancelled.' : `Error: ${err.message}`, err.name !== 'AbortError');
    console.error(err);
  } finally {
    $('genBtn').disabled = false;
    $('cancelBtn').hidden = true;
    abort = null;
  }
};

/**
 * Height scale so that 90% of land is flatter than maxSlopeDeg in game. Slopes scale linearly
 * with height (in tan space), so one pass over the gradients is enough.
 */
function autoExaggeration(hm, W, H, water, maxSlopeDeg) {
  const step = Math.max(1, Math.floor(Math.sqrt((W * H) / 300000)));
  // lowland = land below the median land height; mountains are allowed to be steeper
  const hs = [];
  for (let y = 1; y < H - 1; y += step) for (let x = 1; x < W - 1; x += step) {
    const v = hm[y * W + x];
    if (v > water + 1) hs.push(v);
  }
  if (hs.length < 100) return 1;
  hs.sort((a, b) => a - b);
  const lowCut = hs[Math.floor(hs.length * 0.8)]; // everything but the highest 20% (mountains)
  const g = [];
  for (let y = 1; y < H - 1; y += step) for (let x = 1; x < W - 1; x += step) {
    const i = y * W + x;
    if (hm[i] <= water + 1 || hm[i] > lowCut) continue;
    g.push(Math.hypot((hm[i + 1] - hm[i - 1]) / 8, (hm[i + W] - hm[i - W]) / 8));
  }
  if (g.length < 100) return 1;
  g.sort((a, b) => a - b);
  const p90 = g[Math.floor(g.length * 0.9)];
  if (p90 <= 0) return 1;
  const e = Math.tan(maxSlopeDeg * Math.PI / 180) / p90;
  return Math.round(Math.min(1, Math.max(0.005, e)) * 1000) / 1000;
}

/**
 * Mountain emphasis: lift whole mountain REGIONS, not individual peaks. The lift is computed from a
 * heavily blurred copy (≈1/40 of the map), so it is a broad swell: ranges rise by up to e × their
 * regional height while their local slopes stay almost unchanged (multiplying peaks directly
 * turned them into needles).
 */
/**
 * Target height (game m above water) for the highest mountains, by world scale. Calibrated on the
 * user's maps: 1:30 Norrland looked right at ~550 m; 1:70 Sweden was too flat at ~230 m.
 * 1:1 → ~120 m (real terrain is usually higher anyway, then no lift is added), 1:10 → ~335 m,
 * 1:30 → 550 m, 1:70 → ~800 m, capped at 1500 m.
 */
function targetRelief(sc) {
  return Math.min(1500, 550 * Math.pow(Math.max(1, sc) / 30, 0.45));
}

/** auto = { target, exagEstimate }: choose e so peaks end near `target` after scaling (e only lifts, never lowers). */
async function applyMountainCurve(hm, W, H, water, e, auto = null) {
  if (!auto && !(e > 0)) return null;
  const base = hm.slice();
  const radius = Math.max(8, Math.round(Math.min(W, H) / 40));
  await boxBlur(base, W, H, radius, 3, yieldUI);
  const sample = [];
  const step = Math.max(1, Math.floor(base.length / 400000));
  for (let i = 0; i < base.length; i += step) if (base[i] > water) sample.push(base[i] - water);
  if (sample.length < 100) return null;
  sample.sort((a, b) => a - b);
  const Hr = sample[Math.floor(sample.length * 0.995)];
  if (Hr <= 0) return null;
  if (auto) {
    // peaks (99.9th pct of the unblurred land) gain ≈ Hr·e; solve exag·(peak + Hr·e) = target
    const pk = [];
    for (let i = 0; i < hm.length; i += step) if (hm[i] > water) pk.push(hm[i] - water);
    pk.sort((a, b) => a - b);
    const peak = pk[Math.floor(pk.length * 0.999)];
    e = Math.round(Math.min(4, Math.max(0, (auto.target / auto.exagEstimate - peak) / Hr)) * 10) / 10;
    if (!(e > 0)) return { emphasis: 0, auto: true, targetM: Math.round(auto.target) };
  }
  for (let i = 0; i < hm.length; i++) {
    if (hm[i] <= water) continue;
    const t = Math.min(1, Math.max(0, (base[i] - water) / Hr));
    hm[i] += Hr * e * t * t; // t²: lowlands barely move, high plateaus/ranges get the full lift
  }
  return { emphasis: e, referenceHeight: +Hr.toFixed(1), blurRadiusPx: radius, ...(auto ? { auto: true, targetM: Math.round(auto.target) } : {}) };
}

/**
 * Clip terrain so no slope is steeper than maxDeg: h = min(h, h(neighbour) + tan·distance), done as a
 * two-sweep chamfer pass (exact lower envelope). Peaks become cones/ridges of the cap slope.
 * Returns the fraction of pixels lowered.
 */
function capSlopes(hm, W, H, maxDeg) {
  const a = Math.tan(maxDeg * Math.PI / 180) * METERS_PER_PIXEL, b = a * Math.SQRT2;
  const before = hm.slice();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    let h = hm[i];
    if (x > 0) h = Math.min(h, hm[i - 1] + a);
    if (y > 0) {
      h = Math.min(h, hm[i - W] + a);
      if (x > 0) h = Math.min(h, hm[i - W - 1] + b);
      if (x < W - 1) h = Math.min(h, hm[i - W + 1] + b);
    }
    hm[i] = h;
  }
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
    const i = y * W + x;
    let h = hm[i];
    if (x < W - 1) h = Math.min(h, hm[i + 1] + a);
    if (y < H - 1) {
      h = Math.min(h, hm[i + W] + a);
      if (x < W - 1) h = Math.min(h, hm[i + W + 1] + b);
      if (x > 0) h = Math.min(h, hm[i + W - 1] + b);
    }
    hm[i] = h;
  }
  let n = 0;
  for (let i = 0; i < hm.length; i++) if (hm[i] < before[i] - 0.01) n++;
  return n / hm.length;
}

/**
 * TF3 won't build a town in water. Generalised coastlines at large scales can put a coastal town's
 * point offshore, so move it to the nearest spot where a small block (~±40 m) is all dry land.
 * Towns with no land within ~3 km (game) are dropped.
 */
function snapTownsToLand(townList, hm, W, H, water, room = 1) {
  const hw = (W - 1) * METERS_PER_PIXEL / 2, hh = (H - 1) * METERS_PER_PIXEL / 2;
  // distance (px, chamfer 3/4 ÷ 3) from every pixel to the nearest water / map edge — exact, so thin
  // rivers count too (TF3 rejects a town whose starting streets cross water: "proposal error")
  const INF = 1e9;
  const dist = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    dist[i] = (x === 0 || y === 0 || x === W - 1 || y === H - 1 || hm[i] < water + 2) ? 0 : INF;
  }
  for (let y = 1; y < H; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x;
    if (dist[i]) dist[i] = Math.min(dist[i], dist[i - 1] + 3, dist[i - W] + 3, dist[i - W - 1] + 4, dist[i - W + 1] + 4);
  }
  for (let y = H - 2; y >= 0; y--) for (let x = W - 2; x > 0; x--) {
    const i = y * W + x;
    if (dist[i]) dist[i] = Math.min(dist[i], dist[i + 1] + 3, dist[i + W] + 3, dist[i + W + 1] + 4, dist[i + W - 1] + 4);
  }
  let R = 10;
  const dry = (c, r) => c >= 0 && r >= 0 && c < W && r < H && dist[r * W + c] / 3 >= R;
  const moved = [];
  for (const t of townList) {
    // room for the game's starting street grid: ~250 m radius for a village, ~370 m for a big city
    // (room < 1 = user's choice to stay closer to the real spot; the game may then refuse some by water)
    R = Math.max(5, Math.round(room * (100 + 160 * t.sizeFactor) / METERS_PER_PIXEL));
    const c0 = Math.round((t.x + hw) / METERS_PER_PIXEL), r0 = Math.round((hh - t.y) / METERS_PER_PIXEL);
    if (dry(c0, r0)) continue;
    let found = null;
    for (let rad = 2; rad <= 1250 && !found; rad += 2) {
      // walk the square ring at distance rad, pick the closest dry pixel on it
      let best = null, bestD = Infinity;
      for (let k = -rad; k <= rad; k += 2) {
        for (const [c, r] of [[c0 + k, r0 - rad], [c0 + k, r0 + rad], [c0 - rad, r0 + k], [c0 + rad, r0 + k]]) {
          const d = (c - c0) ** 2 + (r - r0) ** 2;
          if (d < bestD && dry(c, r)) { best = [c, r]; bestD = d; }
        }
      }
      found = best;
    }
    if (found) {
      t.x = found[0] * METERS_PER_PIXEL - hw;
      t.y = hh - found[1] * METERS_PER_PIXEL;
      moved.push(`${t.name} (${Math.round(Math.hypot(found[0] - c0, found[1] - r0) * METERS_PER_PIXEL)} m)`);
    } else {
      t.drop = true;
      moved.push(`${t.name} (dropped, no land nearby)`);
    }
  }
  return moved;
}

/** Slope (in degrees, game scale, 4 m pixels) percentiles over land. */
function slopeStats(hm, W, H, water) {
  const vals = [];
  const step = Math.max(1, Math.floor(Math.sqrt((W * H) / 200000)));
  for (let y = 1; y < H - 1; y += step) for (let x = 1; x < W - 1; x += step) {
    const i = y * W + x;
    if (hm[i] <= water) continue;
    const gx = (hm[i + 1] - hm[i - 1]) / 8, gy = (hm[i + W] - hm[i - W]) / 8;
    vals.push(Math.atan(Math.hypot(gx, gy)) * 180 / Math.PI);
  }
  if (!vals.length) return { p50: 0, p90: 0, p99: 0 };
  vals.sort((a, b) => a - b);
  const q = f => +vals[Math.min(vals.length - 1, Math.floor(f * vals.length))].toFixed(1);
  return { p50: q(0.5), p90: q(0.9), p99: q(0.99) };
}

function renderPreview(hm, W, H, water, min, max, townList, Wm, Hm) {
  const step = Math.max(1, Math.ceil(Math.max(W, H) / 900));
  const pw = Math.floor((W - 1) / step) + 1, ph = Math.floor((H - 1) / step) + 1;
  const cv = document.createElement('canvas');
  cv.width = pw; cv.height = ph;
  const ctx = cv.getContext('2d');
  const img = ctx.createImageData(pw, ph);
  const d = img.data;
  const cell = step * METERS_PER_PIXEL;
  const at = (x, y) => hm[Math.min(H - 1, y * step) * W + Math.min(W - 1, x * step)];
  const landSpan = Math.max(1, max - Math.max(min, water));
  const lx = -0.6, ly = -0.6, lz = 0.53; // light from NW
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const h = at(x, y);
      const dzdx = (at(Math.min(pw - 1, x + 1), y) - at(Math.max(0, x - 1), y)) / (2 * cell);
      const dzdy = (at(x, Math.min(ph - 1, y + 1)) - at(x, Math.max(0, y - 1))) / (2 * cell);
      const nl = Math.hypot(dzdx * 2, dzdy * 2, 1);
      const shade = Math.max(0.25, (-(dzdx * 2) * lx + -(dzdy * 2) * ly + lz) / nl / 0.85);
      let r, g, b;
      if (h < water) {
        const t = Math.min(1, (water - h) / 40);
        r = 70 - 35 * t; g = 130 - 45 * t; b = 185 - 35 * t;
      } else {
        const t = Math.min(1, (h - Math.max(min, water)) / landSpan);
        // green → tan → grey/white
        if (t < 0.35) { const u = t / 0.35; r = 92 + 80 * u; g = 140 + 20 * u; b = 72 + 30 * u; }
        else if (t < 0.75) { const u = (t - 0.35) / 0.4; r = 172 - 20 * u; g = 160 - 30 * u; b = 102 + 10 * u; }
        else { const u = (t - 0.75) / 0.25; r = 152 + 100 * u; g = 130 + 120 * u; b = 112 + 140 * u; }
        r *= shade; g *= shade; b *= shade;
      }
      const i = (y * pw + x) * 4;
      d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  ctx.font = `${Math.max(10, Math.round(pw / 70))}px system-ui, sans-serif`;
  ctx.textBaseline = 'middle';
  for (const t of townList) {
    const px = (t.x + Wm / 2) / Wm * (pw - 1), py = (Hm / 2 - t.y) / Hm * (ph - 1);
    ctx.fillStyle = '#e8483c';
    ctx.strokeStyle = '#1b1305';
    ctx.beginPath(); ctx.arc(px, py, 2 + t.sizeFactor * 2, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.strokeText(t.name, px + 6, py);
    ctx.fillStyle = '#fff'; ctx.fillText(t.name, px + 6, py); ctx.lineWidth = 1;
  }
  return cv;
}

function showResult(preview, min, max, water, nTowns, wetFrac, slopes, { exag, curveInfo } = {}) {
  const cv = $('previewCv');
  cv.width = preview.width; cv.height = preview.height;
  cv.getContext('2d').drawImage(preview, 0, 0);
  const m = result.meta, n = result.name, hasBiomes = result.biomeFiles?.length > 0;
  const ratio = `${m.aspectRatio}${m.aspectRatio !== '1:1' ? (m.landscape ? ' landscape' : ' portrait') : ''}`;
  const climate = CLIMATE_NAMES[S.climate];
  $('importOut').innerHTML = `
    <div class="imp">
      <div class="impHead"><b>TF3 import values</b><button type="button" class="link" id="copyImport">Copy all</button></div>
      <div class="impGrid">
        <div><small>Map size</small><b>${m.mapSize}</b></div>
        <div><small>Ratio</small><b>${ratio}</b></div>
        <div><small>Climate</small><b>${climate}</b></div>
        <div><small>Min height</small><b class="num" title="Click to copy">${min}</b></div>
        <div><small>Max height</small><b class="num" title="Click to copy">${max}</b></div>
        <div><small>Water level</small><b class="num" title="Click to copy">${water}</b></div>
      </div>
      <div class="impFile"><small>Map name</small><code>${n}</code></div>
    </div>
    <details class="help">
    <summary>Need help importing into TF3? Show the steps</summary>
    <ol class="steps">
      <li><label><input type="checkbox"> <b>Download for TF3</b> below and extract the zip into your TF3 userdata folder (the one with the <b>heightmaps</b> and <b>towns_industries</b> folders).</label></li>
      <li><label><input type="checkbox"> TF3 → Map editor → new map: <b>${m.mapSize}</b>, <b>${ratio}</b>, climate <b>${climate}</b>.</label></li>
      <li><label><input type="checkbox"> Terrain → heightmap <b>${n}</b>: min <b>${min}</b>, max <b>${max}</b>, water level <b>${water}</b> → Import.</label></li>
      <li><label><input type="checkbox"> Towns / Industries → import <b>${n}</b> (towns only), then let the editor generate industries.</label></li>
      ${hasBiomes ? `<li><label><input type="checkbox"> Biomes tab: pick the <b>${n}_…</b> masks and apply.</label></li>` : ''}
      <li><label><input type="checkbox"> Save the map${hasBiomes ? ' and load it again (clears the biome gridlines)' : ''}.</label></li>
    </ol>
    </details>`;
  const copy = async (txt, el) => {
    if (el.classList.contains('copied')) return;
    try { await navigator.clipboard.writeText(txt); } catch { return; }
    const old = el.textContent; el.textContent = 'Copied'; el.classList.add('copied');
    setTimeout(() => { el.textContent = old; el.classList.remove('copied'); }, 1200);
  };
  $('copyImport').onclick = e => copy(
    `TF3 map: ${n}\nMap size: ${m.mapSize}\nRatio: ${ratio}\nClimate: ${climate}\nMin height: ${min}\nMax height: ${max}\nWater level: ${water}`, e.target);
  for (const b of $('importOut').querySelectorAll('.num')) b.onclick = () => copy(b.textContent, b);
  $('settingsOut').innerHTML = `
    <div class="kv"><span>Towns</span><code>${nTowns}</code></div>
    <div class="kv"><span>Under water</span><code>${(wetFrac * 100).toFixed(1)} %</code></div>
    ${result.meta.water?.baseLevel ? `<div class="kv"><span>Water level is at</span><code>${result.meta.water.baseLevel.why === 'sea' ? 'the sea' : `real ${Math.round(result.meta.water.baseLevel.realM)} m (${result.meta.water.baseLevel.why})`}</code></div>` : ''}
    ${result.meta.water?.bigLakesLowered?.length ? `<div class="kv"><span>Lakes/rivers lowered to water</span><code>${result.meta.water.bigLakesLowered.length}</code></div>` : ''}
    <div class="kv"><span>Height scale / mountains</span><code>×${exag} / ${(curveInfo?.emphasis ?? 0).toFixed(1)}${curveInfo?.auto ? ' (auto)' : ''}</code></div>
    <div class="kv"><span>Land slope median / 90%</span><code style="color:${slopes.p90 > 15 ? 'var(--warn)' : 'inherit'}">${slopes.p50}° / ${slopes.p90}°</code></div>
    <div class="kv"><span>Heightmap file</span><code>${(result.pngBlob.size / 1048576).toFixed(1)} MB</code></div>`;
  $('resultSec').hidden = false;
  $('resultSec').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
$('previewBtn').onclick = $('previewCv').onclick = $('showPreviewBtn').onclick = () => { if (result?.previewData) openPreview(result.previewData); };

function download(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

const bytes = async b => new Uint8Array(await b.arrayBuffer());
const text = s => new TextEncoder().encode(s);

$('dlPng').onclick = () => result && download(result.pngBlob, `${result.name}.png`);
$('dlLua').onclick = () => result && download(new Blob([result.lua], { type: 'text/plain' }), `${result.name}.lua`);
$('dlPrev').onclick = () => result && download(result.previewBlob, `${result.name}_preview.png`);
$('dlZip').onclick = async () => {
  if (!result) return;
  const n = result.name;
  const zip = buildZip([
    { name: `heightmaps/${n}.png`, data: await bytes(result.pngBlob) },
    { name: `towns_industries/${n}.lua`, data: text(result.lua) },
    { name: `tf3mapmaker/${n}/settings.txt`, data: text(result.settingsTxt) },
    { name: `tf3mapmaker/${n}/metadata.json`, data: text(JSON.stringify(result.meta, null, 2)) },
    { name: `tf3mapmaker/${n}/${n}_settings.json`, data: text(settingsJSON(result.settings)) },
    { name: `tf3mapmaker/${n}/preview.png`, data: await bytes(result.previewBlob) },
    ...await Promise.all((result.biomeFiles || []).map(async f => ({ name: `biomes/${n}_${f.layer}.png`, data: await bytes(f.blob) }))),
  ]);
  download(zip, `${n}_tf3.zip`);
};

// ---------- settings file (save / load) ----------
function settingsJSON(settings = S) {
  const out = {};
  for (const k of Object.keys(defaults)) if (k in settings) out[k] = settings[k];
  return JSON.stringify({ generator: 'tf3mapmaker', kind: 'settings', version: APP_VERSION, saved: new Date().toISOString(), settings: out }, null, 2);
}

/** Keep only known keys whose value has the same type as the default; returns { clean, skipped }. */
function cleanSettings(obj) {
  const clean = {}, skipped = [];
  for (const [k, v] of Object.entries(obj || {})) {
    if (!(k in defaults)) continue;
    const d = defaults[k];
    const ok = Array.isArray(d)
      ? Array.isArray(v) && v.every(x => typeof x === typeof (d[0] ?? x)) && (k !== 'center' || (v.length === 2 && v.every(Number.isFinite)))
      : typeof v === typeof d && (typeof v !== 'number' || Number.isFinite(v));
    if (ok) clean[k] = v; else skipped.push(k);
  }
  return { clean, skipped };
}

$('exportBtn').onclick = () => {
  save();
  download(new Blob([settingsJSON()], { type: 'application/json' }), `${safeName()}_settings.json`);
};
$('importBtn').onclick = () => $('importFile').click();
$('importFile').onchange = async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    if (file.size > 1e6) throw new Error('that file is too big to be a settings file');
    const data = JSON.parse(await file.text());
    const raw = data && data.generator === 'tf3mapmaker' && data.settings ? data.settings : null;
    if (!raw) throw new Error('not a TF3 Map Maker settings file');
    const { clean, skipped } = cleanSettings(raw);
    if (!Object.keys(clean).length) throw new Error('no usable settings in the file');
    if (result && !confirm('Load these settings? The map you generated will be cleared (download it first if you want to keep it).')) return;
    localStorage.setItem(STORE_KEY, JSON.stringify({ ...defaults, ...clean, waterV: 2 }));
    if (skipped.length) sessionStorage.setItem('tf3mm.importNote', `Some settings were not understood and kept their defaults: ${skipped.join(', ')}`);
    location.reload();
  } catch (err) {
    status(`Could not load settings: ${err.message}`, true);
  }
};
{
  const note = sessionStorage.getItem('tf3mm.importNote');
  if (note) { sessionStorage.removeItem('tf3mm.importNote'); status(note); }
}

updateArea(false);
map.fitBounds(areaPoly.getBounds(), { padding: [30, 30] });
