// Transport Fever 3 map sizes (heightmap pixel dimensions, 4 m per pixel).
// Source: community tables (tf3wiki.com/map-sizes, transportfever3tools.com/guides/map-sizes),
// which mirror the official manual. Metres per side = (px - 1) * 4.
// Note: the manual lists Tiny 1:4 identical to Tiny 1:3; kept as published.
export const METERS_PER_PIXEL = 4;

export const RATIOS = ['1:1', '1:2', '1:3', '1:4', '1:5'];

export const SIZES = [
  { id: 'tiny',   name: 'Tiny',          experimental: true,  px: { '1:1': [1025, 1025], '1:2': [641, 1281],  '1:3': [513, 1537],  '1:4': [513, 1537],   '1:5': [385, 1921] } },
  { id: 'small',  name: 'Small',         experimental: false, px: { '1:1': [2049, 2049], '1:2': [1409, 2817], '1:3': [1153, 3457], '1:4': [1025, 4097],  '1:5': [897, 4481] } },
  { id: 'medium', name: 'Medium',        experimental: false, px: { '1:1': [2817, 2817], '1:2': [2049, 4097], '1:3': [1665, 4993], '1:4': [1537, 6145],  '1:5': [1281, 6401] } },
  { id: 'large',  name: 'Large',         experimental: false, px: { '1:1': [3585, 3585], '1:2': [2561, 5121], '1:3': [2049, 6145], '1:4': [1793, 7169],  '1:5': [1537, 8065] } },
  { id: 'vlarge', name: 'Very Large',    experimental: false, px: { '1:1': [4097, 4097], '1:2': [2817, 5633], '1:3': [2305, 6913], '1:4': [2049, 8193],  '1:5': [1793, 8961] } },
  { id: 'huge',   name: 'Huge',          experimental: true,  px: { '1:1': [5121, 5121], '1:2': [3585, 7169], '1:3': [2945, 8833], '1:4': [2561, 10241], '1:5': [2177, 10881] } },
  { id: 'mega',   name: 'Megalomaniac',  experimental: true,  px: { '1:1': [6145, 6145], '1:2': [4225, 8449], '1:3': [3457, 10369], '1:4': [3073, 12289], '1:5': [2689, 13441] } },
  { id: 'giga',   name: 'Gigantomaniac', experimental: true,  px: { '1:1': [7169, 7169], '1:2': [5121, 10241], '1:3': [4097, 12289], '1:4': [3585, 14337], '1:5': [3201, 16001] } },
];

export function getDims(sizeId, ratio, landscape) {
  const s = SIZES.find(x => x.id === sizeId) || SIZES[1];
  let [w, h] = s.px[ratio] || s.px['1:1'];
  if (landscape) [w, h] = [h, w];
  return { W: w, H: h, Wm: (w - 1) * METERS_PER_PIXEL, Hm: (h - 1) * METERS_PER_PIXEL, size: s };
}
