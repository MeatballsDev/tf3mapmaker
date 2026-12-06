// Minimal Mapbox Vector Tile (protobuf) decoder + OpenFreeMap tile fetcher.

const TILEJSON = 'https://tiles.openfreemap.org/planet';
let tileUrlTemplate = null;

/**
 * Download OpenFreeMap vector tiles for a tile range and decode the requested layers.
 * onTile(layers, z, tx, ty) is called per tile; onProgress(done, total).
 */
export async function forEachVectorTile(z, range, layers, onTile, { signal, onProgress, concurrency = 6 } = {}) {
  if (!tileUrlTemplate) {
    const tj = await (await fetch(TILEJSON, { signal })).json();
    tileUrlTemplate = tj.tiles[0];
  }
  const jobs = [];
  for (let ty = range.y0; ty <= range.y1; ty++) for (let tx = range.x0; tx <= range.x1; tx++) jobs.push([tx, ty]);
  let next = 0, done = 0;
  const missing = [];
  // A planet tileset has data for every tile (ocean tiles hold the sea polygon), so an empty answer
  // (204/404/0 bytes) is usually a hiccup: retry it, and report tiles that stay empty instead of
  // silently leaving a hole (once a missing z7 tile turned the whole Bay of Bothnia into land).
  async function worker() {
    while (next < jobs.length) {
      const [tx, ty] = jobs[next++];
      const url = tileUrlTemplate.replace('{z}', z).replace('{x}', tx).replace('{y}', ty);
      let buf = null, lastErr = 'empty tile';
      for (let attempt = 0; attempt < 4 && !buf; attempt++) {
        if (attempt) await new Promise(r => setTimeout(r, 600 * attempt));
        try {
          const res = await fetch(url, { signal, cache: attempt ? 'reload' : 'default' });
          if (res.status === 404 || res.status === 204) { lastErr = `HTTP ${res.status}`; continue; }
          if (!res.ok) { lastErr = `HTTP ${res.status}`; continue; }
          const b = await res.arrayBuffer();
          if (b.byteLength) buf = b; else lastErr = 'empty tile';
        } catch (err) {
          if (signal?.aborted) throw err;
          lastErr = err.message;
        }
      }
      if (buf) onTile(decodeTile(buf, layers), z, tx, ty);
      else missing.push(`${z}/${tx}/${ty} (${lastErr})`);
      onProgress?.(++done, jobs.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  if (missing.length) console.warn('[tiles] missing after retries:', missing);
  return { missing };
}

export function tileToLatLon(z, tx, ty, x, y, extent) {
  const n = 2 ** z;
  const gx = (tx + x / extent) / n, gy = (ty + y / extent) / n;
  return [Math.atan(Math.sinh(Math.PI * (1 - 2 * gy))) * 180 / Math.PI, gx * 360 - 180];
}

class Pbf {
  constructor(buf) { this.buf = buf; this.pos = 0; this.end = buf.length; }
  varint() {
    let val = 0, shift = 0, b;
    do {
      b = this.buf[this.pos++];
      val += (b & 0x7f) * 2 ** shift;
      shift += 7;
    } while (b & 0x80);
    return val;
  }
  bytes() { const len = this.varint(); const s = this.pos; this.pos += len; return this.buf.subarray(s, s + len); }
  string() { return new TextDecoder().decode(this.bytes()); }
  skip(wire) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) this.pos += this.varint();
    else if (wire === 5) this.pos += 4;
    else throw new Error('Unsupported wire type ' + wire);
  }
  /** iterate fields: cb(fieldNumber, wireType) must consume or the loop skips */
  each(cb) {
    while (this.pos < this.end) {
      const tag = this.varint();
      const field = tag >> 3, wire = tag & 7;
      const before = this.pos;
      if (cb(field, wire) === false && this.pos === before) this.skip(wire);
    }
  }
}

function readValue(buf) {
  const p = new Pbf(buf);
  let v = null;
  p.each((f, w) => {
    if (f === 1) v = p.string();
    else if (f === 2) { v = new DataView(buf.buffer, buf.byteOffset + p.pos, 4).getFloat32(0, true); p.pos += 4; }
    else if (f === 3) { v = new DataView(buf.buffer, buf.byteOffset + p.pos, 8).getFloat64(0, true); p.pos += 8; }
    else if (f === 4 || f === 5) v = p.varint();
    else if (f === 6) { const n = p.varint(); v = n % 2 ? -(n + 1) / 2 : n / 2; }
    else if (f === 7) v = !!p.varint();
    else return false;
  });
  return v;
}

function packed(p) {
  const b = p.bytes();
  const q = new Pbf(b);
  const out = [];
  while (q.pos < q.end) out.push(q.varint());
  return out;
}

/** Decode geometry commands into rings/lines of [x, y] in tile extent units. */
function decodeGeometry(cmds) {
  const parts = [];
  let x = 0, y = 0, cur = null;
  for (let i = 0; i < cmds.length;) {
    const c = cmds[i++];
    const id = c & 7, count = c >> 3;
    if (id === 1 || id === 2) {
      for (let k = 0; k < count; k++) {
        const dx = cmds[i++], dy = cmds[i++];
        x += (dx >> 1) ^ -(dx & 1);
        y += (dy >> 1) ^ -(dy & 1);
        if (id === 1) { cur = [[x, y]]; parts.push(cur); } else cur.push([x, y]);
      }
    } else if (id === 7 && cur) {
      cur.push(cur[0]);
    }
  }
  return parts;
}

/** Returns { layerName: { extent, features: [{ type, props, parts }] } } for the requested layers. */
export function decodeTile(arrayBuffer, wantLayers) {
  const buf = new Uint8Array(arrayBuffer);
  const tile = new Pbf(buf);
  const out = {};
  tile.each((f, w) => {
    if (f !== 3) return false;
    const lb = tile.bytes();
    const l = new Pbf(lb);
    let name = '', extent = 4096;
    const keys = [], values = [], rawFeatures = [];
    l.each(lf => {
      if (lf === 1) name = l.string();
      else if (lf === 2) rawFeatures.push(l.bytes());
      else if (lf === 3) keys.push(l.string());
      else if (lf === 4) values.push(readValue(l.bytes()));
      else if (lf === 5) extent = l.varint();
      else return false;
    });
    if (!wantLayers.includes(name)) return;
    const features = rawFeatures.map(fb => {
      const fp = new Pbf(fb);
      let tags = [], type = 0, geom = [];
      fp.each(ff => {
        if (ff === 2) tags = packed(fp);
        else if (ff === 3) type = fp.varint();
        else if (ff === 4) geom = packed(fp);
        else return false;
      });
      const props = {};
      for (let i = 0; i < tags.length; i += 2) props[keys[tags[i]]] = values[tags[i + 1]];
      return { type, props, parts: decodeGeometry(geom) };
    });
    out[name] = { extent, features };
  });
  return out;
}
