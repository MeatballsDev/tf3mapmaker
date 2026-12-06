// Elevation from AWS Terrain Tiles (Terrarium encoding, free, no API key, CORS enabled).
// https://registry.opendata.aws/terrain-tiles/  elevation = R*256 + G + B/256 - 32768
import { lonToPx, latToPx, tileRange, tileCount } from './geo.js';

const TILE_URL = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;

async function fetchTile(z, x, y, signal) {
  const n = 2 ** z;
  const xx = ((x % n) + n) % n;
  if (y < 0 || y >= n) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(TILE_URL(z, xx, y), { signal });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bmp = await createImageBitmap(await res.blob());
      const cv = new OffscreenCanvas(256, 256);
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0);
      const d = ctx.getImageData(0, 0, 256, 256).data;
      const out = new Float32Array(256 * 256);
      for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = d[j] * 256 + d[j + 1] + d[j + 2] / 256 - 32768;
      return out;
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt === 2) throw new Error(`Tile ${z}/${x}/${y} failed: ${err.message}`);
      await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
    }
  }
}

/** Pick the most detailed zoom whose tile count stays under maxTiles. */
export function chooseZoom(bbox, maxZoom, maxTiles) {
  for (let z = maxZoom; z >= 6; z--) {
    const r = tileRange(bbox, z);
    if (tileCount(r) <= maxTiles) return { z, range: r, count: tileCount(r) };
  }
  const r = tileRange(bbox, 6);
  return { z: 6, range: r, count: tileCount(r) };
}

export async function loadTiles(z, range, { onProgress, signal, concurrency = 8 } = {}) {
  const jobs = [];
  for (let ty = range.y0; ty <= range.y1; ty++) for (let tx = range.x0; tx <= range.x1; tx++) jobs.push([tx, ty]);
  const tiles = new Map();
  let done = 0, next = 0;
  async function worker() {
    while (next < jobs.length) {
      const [tx, ty] = jobs[next++];
      tiles.set(`${tx},${ty}`, await fetchTile(z, tx, ty, signal));
      done++;
      onProgress?.(done / jobs.length, done, jobs.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  return tiles;
}

/** Returns a bilinear sampler (lat, lon) -> metres. Missing tiles read as 0. */
export function makeSampler(tiles, z) {
  let lastKey = null, lastTile = null;
  function px(ix, iy) {
    const tx = Math.floor(ix / 256), ty = Math.floor(iy / 256);
    const key = tx * 1e6 + ty;
    if (key !== lastKey) { lastKey = key; lastTile = tiles.get(`${tx},${ty}`) || null; }
    if (!lastTile) return 0;
    return lastTile[(iy - ty * 256) * 256 + (ix - tx * 256)];
  }
  return (lat, lon) => {
    const X = lonToPx(lon, z) - 0.5, Y = latToPx(lat, z) - 0.5;
    const x0 = Math.floor(X), y0 = Math.floor(Y);
    const fx = X - x0, fy = Y - y0;
    const a = px(x0, y0), b = px(x0 + 1, y0), c = px(x0, y0 + 1), d = px(x0 + 1, y0 + 1);
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
  };
}

/** In-place separable box blur, repeated `passes` times (approximates a Gaussian). */
export async function boxBlur(data, W, H, radius, passes = 2, yieldFn) {
  if (radius < 1) return;
  const tmp = new Float32Array(Math.max(W, H));
  const win = 2 * radius + 1;
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < H; y++) {
      const o = y * W;
      let sum = 0;
      for (let i = -radius; i <= radius; i++) sum += data[o + Math.min(W - 1, Math.max(0, i))];
      for (let x = 0; x < W; x++) {
        tmp[x] = sum / win;
        sum += data[o + Math.min(W - 1, x + radius + 1)] - data[o + Math.max(0, x - radius)];
      }
      data.set(tmp.subarray(0, W), o);
      if (yieldFn && y % 512 === 0) await yieldFn();
    }
    for (let x = 0; x < W; x++) {
      let sum = 0;
      for (let i = -radius; i <= radius; i++) sum += data[Math.min(H - 1, Math.max(0, i)) * W + x];
      for (let y = 0; y < H; y++) {
        tmp[y] = sum / win;
        sum += data[Math.min(H - 1, y + radius + 1) * W + x] - data[Math.max(0, y - radius) * W + x];
      }
      for (let y = 0; y < H; y++) data[y * W + x] = tmp[y];
      if (yieldFn && x % 512 === 0) await yieldFn();
    }
  }
}
