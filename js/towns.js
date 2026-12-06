// Towns from OpenStreetMap — via OpenFreeMap vector tiles (fast, default) or the Overpass API
// (real population numbers, but public servers are often overloaded) — and the TF3 .lua writer.
import { forEachVectorTile, tileToLatLon } from './mvt.js';
import { tileRange, tileCount } from './geo.js';

/** Population guess from OpenMapTiles class + rank (lower rank = more important). */
function estimatePop(cls, rank, capital) {
  if (cls === 'city') {
    if (capital === 2 || rank <= 2) return 800000;
    if (rank <= 4) return 250000;
    if (rank <= 6) return 80000;
    return 40000;
  }
  if (cls === 'town') return rank <= 7 ? 25000 : rank <= 10 ? 12000 : 6000;
  if (cls === 'village') return 800;
  return 120;
}

export async function fetchPlacesFromTiles(bbox, types, signal, onStatus) {
  let z = 14, r;
  for (; z > 4; z--) { r = tileRange(bbox, z); if (tileCount(r) <= 150) break; }
  r = tileRange(bbox, z);
  const seen = new Map();
  await forEachVectorTile(z, r, ['place'], (layers, z, tx, ty) => {
    const layer = layers.place;
    if (!layer) return;
    for (const f of layer.features) {
      const p = f.props;
      if (f.type !== 1 || !p.name || !types.includes(p.class)) continue;
      const [x, y] = f.parts[0][0];
      if (x < 0 || y < 0 || x >= layer.extent || y >= layer.extent) continue; // tile buffer duplicate
      const [lat, lon] = tileToLatLon(z, tx, ty, x, y, layer.extent);
      const key = `${p.name}|${lat.toFixed(3)}|${lon.toFixed(3)}`;
      if (seen.has(key)) continue;
      seen.set(key, {
        osmId: key, name: p.name, type: p.class, lat, lon,
        population: null, effectivePop: estimatePop(p.class, p.rank ?? 99, p.capital),
      });
    }
  }, { signal, onProgress: (d, n) => onStatus?.(`Fetching towns (map tiles ${d}/${n})…`) });
  return [...seen.values()];
}

const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];
export const PLACE_TYPES = ['city', 'town', 'village', 'hamlet'];
const DEFAULT_POP = { city: 90000, town: 12000, village: 1200, hamlet: 150 };

const queryCache = new Map(); // same query in this session -> reuse (Overpass is slow and rate limited)

export async function overpassQuery(q, signal, onStatus, timeoutMs = 25000, rounds = 1) {
  if (queryCache.has(q)) return queryCache.get(q);
  const json = await overpassQueryUncached(q, signal, onStatus, timeoutMs, rounds);
  queryCache.set(q, json);
  if (queryCache.size > 8) queryCache.delete(queryCache.keys().next().value);
  return json;
}

async function overpassQueryUncached(q, signal, onStatus, timeoutMs, rounds) {
  const errors = [];
  for (let round = 0; round < rounds; round++) {
    for (const url of OVERPASS) {
      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      onStatus?.(`Querying OpenStreetMap (${new URL(url).host}${round ? `, retry ${round}` : ''})…`);
      const timeout = AbortSignal.timeout(timeoutMs);
      const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
      try {
        const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: q }), signal: sig });
        const ct = res.headers.get('content-type') || '';
        if (res.ok && ct.includes('json')) return await res.json();
        errors.push(`${new URL(url).host}: HTTP ${res.status}${ct.includes('json') ? '' : ' (not JSON)'}`);
      } catch (err) {
        if (signal?.aborted) throw err;
        errors.push(`${new URL(url).host}: ${err.name === 'TimeoutError' ? 'timeout' : err.message}`);
      }
    }
    if (round < rounds - 1) await new Promise(r => setTimeout(r, 4000 * (round + 1)));
  }
  throw new Error(`All Overpass servers failed — they are probably busy, try again in a few minutes.\n${errors.slice(-OVERPASS.length).join('\n')}`);
}

export async function fetchPlaces(bbox, types, signal, onStatus) {
  const re = `^(${types.join('|')})$`;
  const q = `[out:json][timeout:60];node["place"~"${re}"]["name"](${bbox.s},${bbox.w},${bbox.n},${bbox.e});out body;`;
  const json = await overpassQuery(q, signal, onStatus);
  return json.elements.map(el => {
    const t = el.tags || {};
    const popRaw = parseInt(String(t.population || '').replace(/[^\d]/g, ''), 10);
    const pop = Number.isFinite(popRaw) && popRaw > 0 ? popRaw : null;
    return {
      osmId: el.id,
      name: t.name,
      type: t.place,
      lat: el.lat,
      lon: el.lon,
      population: pop,
      effectivePop: pop ?? DEFAULT_POP[t.place] ?? 250,
    };
  });
}

export function sizeFactorFromPop(pop) {
  return Math.round(Math.min(2.4, Math.max(0.8, 0.6 + 0.22 * Math.log10(Math.max(pop, 1)))) * 100) / 100;
}

/**
 * Keep places inside the map (with margin), largest first, enforcing minimum spacing.
 * places must already have x,y in map metres.
 */
export function selectTowns(places, { Wm, Hm, margin = 150, minSpacing = 300, maxCount = 60 }) {
  const inside = places.filter(p => Math.abs(p.x) <= Wm / 2 - margin && Math.abs(p.y) <= Hm / 2 - margin);
  inside.sort((a, b) => b.effectivePop - a.effectivePop);
  const kept = [];
  const min2 = minSpacing * minSpacing;
  for (const p of inside) {
    if (kept.length >= maxCount) break;
    if (kept.every(k => (k.x - p.x) ** 2 + (k.y - p.y) ** 2 >= min2)) kept.push(p);
  }
  return kept;
}

function luaString(s) {
  return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '').replace(/\n/g, '\\n') + '"';
}

/** Format follows the TF3 towns_industries file layout used by the community tf3-mapgen tool. */
// Town cargo needs per climate (tier 0–1, what a starting town may ask for):
// base/content/economy placementparamsutil.getCargoCategories minus each <climate>.eco.lua's removals.
// A new town in TF3 starts with 1 commercial + 1 industrial need, so the default is 2.
export const TOWN_NEEDS = {
  temperate: { com: ['fish', 'meat', 'vegetables', 'beverages', 'clothes', 'tinned_food'], ind: ['bricks', 'fuel', 'planks', 'furniture', 'machines', 'tools'] },
  dry:       { com: ['meat', 'vegetables', 'beverages', 'clothes', 'tinned_food'],         ind: ['bricks', 'fuel', 'planks', 'furniture', 'machines', 'tools'] },
  tropical:  { com: ['fish', 'meat', 'vegetables', 'clothes', 'tinned_food'],              ind: ['fuel', 'planks', 'furniture', 'machines', 'tools'] },
  subarctic: { com: ['fish', 'meat', 'beverages', 'books', 'clothes', 'tinned_food'],      ind: ['cement', 'fuel', 'planks', 'furniture', 'machines', 'tools'] },
};
function fnv1a(s) {
  let h = 2166136261;
  for (const ch of String(s)) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
  return h >>> 0;
}
// Tier 0 = simple raw goods (one production step); tier 1 = processed goods (game tiers in getCargoCategories).
const TIER0 = new Set(['fish', 'meat', 'vegetables', 'bricks', 'cement', 'fuel', 'planks']);

/**
 * Pick `n` distinct needs for a town, alternating commercial / industrial, stable per town name.
 * The first two (the starting needs) are simple tier-0 goods; any further needs are tier-1 goods.
 */
export function pickNeeds(name, n, climate = 'subarctic') {
  const out = { com: [], ind: [] };
  const pools = TOWN_NEEDS[climate] || TOWN_NEEDS.temperate;
  let h = fnv1a(name);
  for (let k = 0; k < n; k++) {
    const kind = k % 2 === 0 ? 'com' : 'ind';
    const simple = k < 2;
    let pool = pools[kind].filter(c => !out[kind].includes(c) && TIER0.has(c) === simple);
    if (!pool.length) pool = pools[kind].filter(c => !out[kind].includes(c));
    if (!pool.length) continue;
    out[kind].push(pool[h % pool.length]);
    h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0;
  }
  return out;
}
function needsLua({ com, ind }) {
  if (!com.length && !ind.length) return '{ }';
  const list = a => `{ ${a.map(c => `{ "${c}", 1, }, `).join('')}}`;
  return `{ ${com.length ? `com = ${list(com)}, ` : ''}${ind.length ? `ind = ${list(ind)}, ` : ''}}`;
}

/** needsPerTown 0 = leave empty, the game generates them. */
export function townsToLua(towns, needsPerTown = 2, climate = 'subarctic', industriesText = '') {
  const lines = towns.map(t => {
    const s = t.sizeFactor.toFixed(2);
    return `\t\t{ landUse2CargoNeedsCategories = ${needsLua(pickNeeds(t.name, needsPerTown, climate))}, name = ${luaString(t.name)}, position = { x = ${t.x.toFixed(2)}, y = ${t.y.toFixed(2)} }, sizeFactors = { ${s}, ${s}, ${s} }, },`;
  });
  return `function data()\nreturn { \n\tindustries = { \n${industriesText ? industriesText + '\n' : ''}\t},\n\ttowns = { \n${lines.join('\n')}\n\t}\n}\nend\n`;
}
