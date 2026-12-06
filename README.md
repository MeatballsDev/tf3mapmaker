# TF3 Map Maker

Browser tool that turns a real-world area into a **Transport Fever 3** map:
16-bit heightmap, water carved from OpenStreetMap, and a towns file — sized exactly to TF3's map sizes.

**Use it online:** https://meatballsdev.github.io/tf3mapmaker/ (nothing to install).

## Run locally

```powershell
powershell -ExecutionPolicy Bypass -File serve.ps1
```

Or double-click `start.ps1`'s desktop shortcut ("TF3 Map Maker"): it starts the server and opens the browser;
close its window to stop. Then open http://localhost:8765/ (ES modules need http://, opening `index.html` directly won't work).
No install needed — only PowerShell and a modern browser (Chrome/Edge/Firefox).

## Use

1. Search a place or pan the map. Drag the orange rectangle (or the pin) to position it.
2. Pick **size**, **aspect ratio**, landscape/portrait and **rotation**. The thick edge is the top of the heightmap.
   Use **World scale** (1 game m = N real m, up to 1:200) or **Fit to view** to cover larger regions —
   e.g. Västernorrland→Norrbotten fits a Very Large 1:2 map at ~1:36.
   **Projection:** *As drawn* (default) uses the exact rectangle you see on the web map (real scale varies
   a little with latitude on huge areas); *True scale* keeps km identical everywhere but looks skewed far north.
3. **Auto height scale** (default on) picks the height factor so 90% of the *non-mountain* land (below the
   80th height percentile) stays flatter than a target slope (12°). **Mountain emphasis** (0–4) lifts whole mountain
   regions as a broad swell (computed from a heavily blurred copy, so local slopes don't change), so plains stay
   buildable and ranges stand out. **Steepest allowed slope** (default 35°) clips anything steeper into
   cones/ridges of that slope — no needle peaks. On scaled maps also raise smoothing (the tool suggests a value). The result panel shows
   the measured slope percentiles.
3. Tune terrain: height scale, smoothing, max sea depth, water options.
4. Optionally fetch towns and edit names / size factors / which ones to include.
5. **Generate**, then **Download for TF3 (.zip)** and extract it into your TF3 userdata folder, the one that
   contains `heightmaps` and `towns_industries`.
6. In the TF3 map editor choose the same size + ratio, select the heightmap, and enter the
   **min height / max height / water level** shown in the result panel (also in `tf3mapmaker/<name>/settings.txt`).
7. Import the towns file, then let the map editor **generate industries**: the game places its supply chains
   around the towns and names them after them. The tool doesn't place industries itself.

## Output (zip layout)

| File | Purpose |
|---|---|
| `heightmaps/<name>.png` | 16-bit grayscale, 4 m/pixel, min→0, max→65535 |
| `towns_industries/<name>.lua` | Towns (centred metres, y = north); industries left empty |
| `tf3mapmaker/<name>/settings.txt` | Values to enter in the editor |
| `tf3mapmaker/<name>/metadata.json` | Area corners, source, parameters |
| `tf3mapmaker/<name>/preview.png` | Shaded preview with towns |

## Biomes

With **Biome masks** on, the tool also writes `biomes/<name>_biomes.png` plus `_lakes`, `_swamps`, `_mountains`
and `_rivers` (8-bit grayscale, same size as the heightmap — the format TF3 itself exports). Import the
heightmap first, then select these in the **Biomes** tab and apply; save + reload the map to clear gridlines.
Biome indices follow [heightmapper-tf](https://github.com/Skyl3lazer/heightmapper-tf).

| Biome value | Meaning | Source |
|---|---|---|
| 0 | water | below water level, and all OSM lakes/rivers |
| 63 | open land | OSM grass/farmland/wetland/towns, clearings on untagged land |
| 127 | trees | OSM `wood`, most untagged land |
| 191 | bare ground / hills | above the treeline (auto ≈ 960 m at 63°N → 690 m at 68°N), OSM heath/rock, slope > 22° |
| 255 | snow / steep mountains | OSM glacier, 600 m above the treeline, slope > 30° |

Layers: lakes/rivers = OSM inland water, swamps = OSM wetland (minus a thin rim), mountains = bare rock or
slope > 25° (shore and river banks ignored), islands = land not touching the map edge.

**Climate** (section 1, pick the same in TF3) decides the layer files and which cargo towns may ask for:

| Climate | Layers | Commercial needs | Industrial needs |
|---|---|---|---|
| Temperate | mountains, rivers | fish, meat, vegetables, beverages, clothes, tinned food | bricks, fuel, planks, furniture, machines, tools |
| Dry | mountains, rivers | meat, vegetables, beverages, clothes, tinned food | bricks, fuel, planks, furniture, machines, tools |
| Tropical | mountains, islands | fish, meat, vegetables, clothes, tinned food | fuel, planks, furniture, machines, tools |
| Subarctic | lakes, mountains, swamps | fish, meat, beverages, books, clothes, tinned food | cement, fuel, planks, furniture, machines, tools |

**Cargo needs per town** (section 4, default 2 = one commercial + one industrial, like a new town in TF3):
picked per town from the climate's list (stable per name). The two starting needs are always simple raw goods
(fish, meat, vegetables / bricks, cement, fuel, planks — whichever the climate has). Towns get further needs by
themselves as they level up (levels 5, 7, 9, 11). 0 leaves them empty so the game decides.

## Map sizes (heightmap px, 4 m per pixel)

| Size | 1:1 | 1:2 | 1:3 | 1:4 | 1:5 |
|---|---|---|---|---|---|
| Tiny* | 1025² | 641×1281 | 513×1537 | 513×1537 | 385×1921 |
| Small | 2049² | 1409×2817 | 1153×3457 | 1025×4097 | 897×4481 |
| Medium | 2817² | 2049×4097 | 1665×4993 | 1537×6145 | 1281×6401 |
| Large | 3585² | 2561×5121 | 2049×6145 | 1793×7169 | 1537×8065 |
| Very Large | 4097² | 2817×5633 | 2305×6913 | 2049×8193 | 1793×8961 |
| Huge* | 5121² | 3585×7169 | 2945×8833 | 2561×10241 | 2177×10881 |
| Megalomaniac* | 6145² | 4225×8449 | 3457×10369 | 3073×12289 | 2689×13441 |
| Gigantomaniac* | 7169² | 5121×10241 | 4097×12289 | 3585×14337 | 3201×16001 |

\* experimental — set `experimentalMapFeatures = true` in TF3's `settings.lua`.
Values from community tables of the official manual; edit `js/sizes.js` if a patch changes them.

## Data sources

- Elevation: [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (Terrarium; SRTM/GMTED/ETOPO, ~10–30 m native).
- Water: OpenStreetMap data via [OpenFreeMap](https://openfreemap.org) vector tiles (OpenMapTiles `water` layer, generalised per zoom — fast for any area size).
- Towns: OpenStreetMap places from the same OpenFreeMap tiles (sizes estimated from place type + rank).
  Optional: real `population` tags via the Overpass API — public servers are often busy, so it gives up
  after ~25 s per server and falls back to the tiles.
- Geocoding: Nominatim.

## Notes on water

TF3 has a single water level. The tool rasterises the water polygons (sea = `class=ocean`, plus lakes,
rivers, reservoirs). The sea surface measured in the elevation data is
shifted to the chosen water level, water is carved with depth increasing away from shore, and lakes higher
than *Carve lakes up to* stay as flat land.

**Lower lakes & rivers** (default on): inland lakes of at least *Min lake size* (game km², default 0.02) and
rivers, up to *Max lowering* (default 200 m) above the water level, are lowered to it. The land around them
sinks with them (relief kept, fading out at ~6 m per 100 m), so they sit in a natural valley instead of a pit.
Steep river stretches (over ~6 %) stay dry, so rivers fade out before the mountains instead of cutting canyons.

## Files

- `js/app.js` – UI, pipeline · `js/sizes.js` – map sizes · `js/geo.js` – projection/rotation
- `js/terrain.js` – tiles, sampling, blur · `js/water.js` – water mask + carving · `js/mvt.js` – vector tile decoder
- `js/towns.js` – Overpass, town selection, cargo needs, `.lua` writer · `js/encode.js` – 8/16-bit PNG + zip writer
- `js/biomes.js` – land cover, biome masks, climate layers · `serve.ps1` – local web server

Version: **0.8** (see [CHANGELOG.md](CHANGELOG.md)).
