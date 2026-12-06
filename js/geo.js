// Geometry helpers. The map frame: x to the right (east when rotation = 0), y up (north),
// origin at the map centre, in metres. Rotation is clockwise in degrees.

const R = 6378137;
const D2R = Math.PI / 180;

export function makeFrame(lat0, lon0, rotationDeg, projection = 'mercator') {
  const t = rotationDeg * D2R;
  const c = Math.cos(t), s = Math.sin(t);
  if (projection === 'mercator') {
    // Web Mercator, scaled so distances are true at the centre: the area is an exact rectangle
    // on the web map, but real-world scale grows/shrinks with latitude across large areas.
    const k = Math.cos(lat0 * D2R);
    const mx0 = R * lon0 * D2R;
    const my0 = R * Math.log(Math.tan(Math.PI / 4 + lat0 * D2R / 2));
    return {
      lat0, lon0,
      toLatLon(x, y) {
        const e = x * c + y * s;
        const n = -x * s + y * c;
        const mx = mx0 + e / k, my = my0 + n / k;
        return [(2 * Math.atan(Math.exp(my / R)) - Math.PI / 2) / D2R, mx / R / D2R];
      },
      /** Web Mercator tile-pixel coordinates at zoom z are affine in map metres: no trig per point.
       *  Returns [ax, bx, cx, ay, by, cy] with px = ax*x + bx*y + cx, py = ay*x + by*y + cy. */
      tilePxAffine(z) {
        const N = 256 * 2 ** z, f = N / (2 * Math.PI * R);
        return [c / k * f, s / k * f, N / 2 + mx0 * f, s / k * f, -c / k * f, N / 2 - my0 * f];
      },
      toLocal(lat, lon) {
        const e = (R * lon * D2R - mx0) * k;
        const n = (R * Math.log(Math.tan(Math.PI / 4 + lat * D2R / 2)) - my0) * k;
        return [e * c - n * s, e * s + n * c];
      },
    };
  }
  return {
    lat0, lon0,
    /** map-frame metres -> [lat, lon] */
    toLatLon(x, y) {
      const e = x * c + y * s;
      const n = -x * s + y * c;
      const lat = lat0 + (n / R) / D2R;
      const lon = lon0 + (e / (R * Math.cos(lat * D2R))) / D2R;
      return [lat, lon];
    },
    /** [lat, lon] -> map-frame metres */
    toLocal(lat, lon) {
      const n = (lat - lat0) * D2R * R;
      const e = (lon - lon0) * D2R * R * Math.cos(lat * D2R);
      return [e * c - n * s, e * s + n * c];
    },
  };
}

export function corners(frame, Wm, Hm) {
  const hw = Wm / 2, hh = Hm / 2;
  return [[-hw, hh], [hw, hh], [hw, -hh], [-hw, -hh]].map(([x, y]) => frame.toLatLon(x, y));
}

/** Densified outline (edges are curved on a Mercator map for large areas). First n+1 points = top edge. */
export function outline(frame, Wm, Hm, n = 24) {
  const hw = Wm / 2, hh = Hm / 2;
  const pts = [];
  const edge = (x0, y0, x1, y1) => { for (let i = 0; i < n; i++) pts.push(frame.toLatLon(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n)); };
  edge(-hw, hh, hw, hh); edge(hw, hh, hw, -hh); edge(hw, -hh, -hw, -hh); edge(-hw, -hh, -hw, hh);
  return pts;
}

/** Global Web Mercator pixel coordinates (256 px tiles) at zoom z. */
export function lonToPx(lon, z) { return (lon + 180) / 360 * 256 * 2 ** z; }
export function latToPx(lat, z) {
  const p = lat * D2R;
  return (1 - Math.log(Math.tan(p) + 1 / Math.cos(p)) / Math.PI) / 2 * 256 * 2 ** z;
}

export function metersPerTilePixel(lat, z) { return 156543.03392 * Math.cos(lat * D2R) / 2 ** z; }

export function bboxOf(latlons) {
  let s = 90, n = -90, w = 180, e = -180;
  for (const [la, lo] of latlons) {
    s = Math.min(s, la); n = Math.max(n, la);
    w = Math.min(w, lo); e = Math.max(e, lo);
  }
  return { s, n, w, e };
}

export function tileRange(bbox, z) {
  return {
    x0: Math.floor(lonToPx(bbox.w, z) / 256), x1: Math.floor(lonToPx(bbox.e, z) / 256),
    y0: Math.floor(latToPx(bbox.n, z) / 256), y1: Math.floor(latToPx(bbox.s, z) / 256),
  };
}

export function tileCount(r) { return (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1); }
