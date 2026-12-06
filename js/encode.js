// Minimal encoders: 16-bit grayscale PNG and an uncompressed (stored) ZIP. No dependencies.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes, crc = 0) {
  crc = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

function u32be(v) { return new Uint8Array([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]); }

function pngChunk(type, data) {
  const typeBytes = new TextEncoder().encode(type);
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(typeBytes, 0);
  crcInput.set(data, 4);
  return [u32be(data.length), crcInput, u32be(crc32(crcInput))];
}

/** Encode a Uint16Array (row-major, W*H) as a 16-bit grayscale PNG. Returns a Blob. */
export function encodePNG16(W, H, data, onProgress) { return encodeGray(W, H, data, 16, onProgress); }

/** Encode a Uint8Array (row-major, W*H) as an 8-bit grayscale PNG (biome masks). Returns a Blob. */
export function encodePNG8(W, H, data, onProgress) { return encodeGray(W, H, data, 8, onProgress); }

async function encodeGray(W, H, data, depth, onProgress) {
  const bpp = depth / 8;
  const rowLen = 1 + W * bpp;
  const rowsPerChunk = Math.max(1, Math.floor((1 << 20) / rowLen));
  let y = 0;
  let prev = new Uint8Array(W * bpp);
  const cur = new Uint8Array(W * bpp);
  const stream = new ReadableStream({
    pull(controller) {
      if (y >= H) { controller.close(); return; }
      const n = Math.min(rowsPerChunk, H - y);
      const buf = new Uint8Array(n * rowLen);
      for (let r = 0; r < n; r++, y++) {
        const base = y * W;
        if (depth === 8) cur.set(data.subarray(base, base + W));
        else for (let x = 0; x < W; x++) {
          const v = data[base + x];
          cur[2 * x] = v >>> 8;
          cur[2 * x + 1] = v & 255;
        }
        const o = r * rowLen;
        buf[o] = 2; // filter: Up
        for (let i = 0; i < cur.length; i++) buf[o + 1 + i] = (cur[i] - prev[i]) & 255;
        prev.set(cur);
      }
      if (onProgress) onProgress(y / H);
      controller.enqueue(buf);
    },
  });
  const zlib = new Uint8Array(await new Response(stream.pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const ihdr = new Uint8Array(13);
  ihdr.set(u32be(W), 0);
  ihdr.set(u32be(H), 4);
  ihdr[8] = depth; // bit depth
  ihdr[9] = 0;  // grayscale
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    ...pngChunk('IHDR', ihdr),
    ...pngChunk('IDAT', zlib),
    ...pngChunk('IEND', new Uint8Array(0)),
  ];
  return new Blob(parts, { type: 'image/png' });
}

/** Build a stored (no compression) ZIP. entries: [{ name, data: Uint8Array }] */
export function buildZip(entries) {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const crc = crc32(e.data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true); // UTF-8 names
    lh.setUint16(8, 0, true);
    lh.setUint16(10, dosTime, true);
    lh.setUint16(12, dosDate, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, e.data.length, true);
    lh.setUint32(22, e.data.length, true);
    lh.setUint16(26, name.length, true);
    parts.push(new Uint8Array(lh.buffer), name, e.data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(12, dosTime, true);
    ch.setUint16(14, dosDate, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, e.data.length, true);
    ch.setUint32(24, e.data.length, true);
    ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + e.data.length;
  }
  const cdSize = central.reduce((a, b) => a + b.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
}
