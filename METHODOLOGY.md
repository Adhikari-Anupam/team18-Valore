# KTM CoolMap — methodology note (prototype, updated 2026-12-13)

KTM CoolMap is a prototype planning screen. It helps decide **where to look first** for shade and greening in central Kathmandu and Lalitpur. It does not measure heat exposure and has not been validated.

## Run
```
python -m http.server 8000
```
Open http://localhost:8000 and use **Plan a site** for plot guidance. Test switches:
- `?osm=off` simulates OSM being unavailable.
- `?osm=live` fetches from Overpass instead of using the saved snapshot.

To refresh the OSM snapshot, run `python scripts/fetch_osm.py`. It writes `data/osm_snapshot.json` (one Overpass request, with retries across mirrors).

## Area and grid
- Detail area: lat 27.665–27.746, lon 85.285–85.364 (about 8.9 × 7.8 km: central KMC plus northern Lalitpur). It is drawn as a dashed box on the map.
- Grid: **300 m display cells** (30 rows × 26 columns, 780 cells). Cell ids are `row_col`, with row 0 at the southern edge and col 0 at the western edge.
- Why 300 m: it matches the intended inputs. Landsat TIRS is 100 m native and delivered at 30 m, so a cell holds about 9 native thermal pixels. Sentinel-2 and WorldCover are 10 m. Splitting cells finer would not add real thermal detail.
- **The current heat, vegetation and built-up values are SAMPLE data.** They are synthetic and smooth, and show no real local differences. The map banner, legend, status chip, popups and the selected-area card all say so.

## Data and status
| Layer | Type | Source | Date | Resolution | Status |
|---|---|---|---|---|---|
| Land-surface temperature | sample (intended: satellite) | Synthetic stand-in for Landsat 8/9 C2 L2 `ST_B10` | generated 2026-12-13 | none (Landsat TIRS 100 m) | Sample |
| Vegetation (NDVI) | sample (intended: satellite) | Synthetic stand-in for Sentinel-2 L2A | generated 2026-12-13 | none (S2 10 m) | Sample |
| Built-up fraction | sample (intended: land cover) | Synthetic stand-in for ESA WorldCover | generated 2026-12-13 | none (10 m) | Sample |
| Localities, wards, municipalities, green spaces, schools/colleges/universities/hospitals/kindergartens | community-mapped | OpenStreetMap via Overpass; © OpenStreetMap contributors, ODbL | snapshot 2026-12-13 | vector | Loaded |
| Weather: current, 48 h, past 7 days, CAPE, weather code | forecast model | Open-Meteo forecast API at one point (27.7172, 85.3240); CC BY 4.0 | live | one model point | Live |
| Station observations | observed | DHM / KMC | — | — | **Not connected** |
| Terrain, regional land cover | — | Copernicus DEM GLO-30, ICIMOD | — | — | Not used (follow-up) |

Two kinds of missing data are simulated in the sample, so the unavailable path can be seen:
- 9 cells near Banasthali have no LST (a stand-in for cloud-masked pixels).
- Cell `5_20` has no NDVI.

These cells are hatched on the map, have no score, and are never ranked.

## Locality names (OSM only; nothing invented)
Each cell takes its name in this order:
1. The OSM place polygon (suburb, neighbourhood, quarter) that contains the cell centre.
2. Otherwise, the nearest OSM place point, if it is within 400 m and clearly nearest (the next different name is more than 1.3× as far away).
3. Otherwise, "Unnamed area near X", when a place lies within 1.2 km.
4. Otherwise, "Area row_col".

Ward and municipality come from the OSM admin boundaries (levels 9 and 7) that contain the cell centre. No reverse-geocoding service is called.

In the 2026-12-13 snapshot, 420 cells got a clear nearest-place name and 360 got "Unnamed area near …". No cell centre fell inside a place polygon. Every cell got a ward. If OSM is unavailable, all cells fall back to "Area row_col".

## Scores
LST and NDVI are min–max normalised over **valid cells only**, using the 2nd–98th percentile and clamping to that range. Built-up fraction is already 0–1.

```
risk        = 0.5·LST_norm + 0.3·built_frac + 0.2·(1 − NDVI_norm)
opportunity = 0.5·risk + 0.3·(1 − NDVI_norm) + 0.2·open_space
institution = 0.6·risk + 0.4·(1 − NDVI_norm)          (Schools & institutions view)
open_space  = null  if OSM is unavailable (unknown, never 0)
            = 0     if OSM is loaded and no public green polygon touches the cell
            = 0.5   if mapped green area touching the cell is under 0.5 ha in total
            = 1     if it is 0.5 ha or more
```
- If `open_space` is null, opportunity becomes `(0.5·risk + 0.3·(1 − NDVI_norm)) / 0.8`. The UI marks it **partial** with `*` and a note.
- If any of LST, NDVI or built-up is missing, risk, opportunity and institution priority are all `null`. The cell is hatched and excluded from every ranking.
- The Municipality list shows the best complete cell per locality.
- Public green space here means OSM `leisure=park|garden|playground` or `landuse=grass|forest|recreation_ground|village_green`, excluding `access=private`.
- The weights are prototype choices and have not been calibrated. Inputs differ in resolution, so the combined score is an approximate planning screen, not a validated heat map or a health-risk measure.
- `selfcheck()` runs on every load and logs `console.assert` failures. It checks:
  - weights sum to 1;
  - scores fall in [0,1];
  - a null input gives a null score;
  - an unknown open space is null, not 0;
  - the partial re-weighting;
  - rankings are sorted and contain only complete cells;
  - gap cells get no score.

## Audience views
Every recommendation shows the locality, why it was selected, a general idea, a practical next step, the data used (chips with type and date), and caveats. It always carries the label *"Preliminary planning suggestion — not an engineering, architectural, or policy decision; requires site survey and local expertise."*
- **Municipality & community:** localities ranked by opportunity, with the reasons (heat estimate, NDVI, open-space status).
- **Residents:** the largest named public green spaces, and the nearest mapped green spaces to any selected area. Cooler-route guidance is **not** available: street-level shade and tree data are missing.
- **Home planning:** general shade, roof, ventilation and planting considerations, with the area's context and the modelled wind. Nothing site-specific.
- **Schools & institutions:** named OSM schools, colleges and kindergartens, ranked by institution priority. Ideas cover shaded waiting and play areas, paved courtyards and breezes.

## Limitations
- Surface temperature (LST) is not air temperature or human heat exposure.
- Satellite layers are affected by clouds, acquisition time (Landsat passes around 10:30 local), resolution and missing pixels.
- Weather comes from a forecast model at one point. It is not a measurement, and CAPE or a thunderstorm weather code is a forecast signal, not lightning detection.
- OSM is incomplete, so unmapped does not mean absent. Feature centres are bounding-box centres, and `leisure=garden` may include semi-private spaces.
- Area calculation uses an equirectangular approximation.

## Real-data swap: `data/grid.json`
```json
{
  "layers": {
    "lst":        {"source": "Landsat 8/9 C2 L2 ST_B10, QA_PIXEL cloud mask", "date": "2026-04-12", "resolution": "100 m native (30 m product) → 300 m mean"},
    "ndvi":       {"source": "Sentinel-2 L2A, SCL cloud mask", "date": "2026-04-10", "resolution": "10 m → 300 m mean"},
    "built_frac": {"source": "ESA WorldCover 2021 v200, class 50", "date": "2021", "resolution": "10 m → 300 m fraction"}
  },
  "cells": [{"id": "0_0", "lst": 31.2, "built_frac": 0.42, "ndvi": 0.31, "coverage": {"lst_valid_pct": 88}}]
}
```
Values that are missing or not numbers are treated as unavailable, never as 0. Landsat ST scaling: `K = DN × 0.00341802 + 149.0`, then `°C = K − 273.15`. Mask clouds with `QA_PIXEL`.

## Site Planner (`planner.js`)
You open it with **Plan a site** (top of the side panel). It also opens from "Open the Site Planner" in the Home view and from "Plan a site at …" on a selected area or institution in the Home and Schools views. It gives **preliminary planning guidance**. It is not an architectural, structural, engineering, code-compliance or safety assessment.

**Choosing a site**
- Click the map: pick mode shows a crosshair; Esc cancels. You can drag the pin afterwards.
- Or search. Search only covers names in the loaded OSM data: ~2,700 named places, schools and institutions, and green spaces in the 2026-12-13 snapshot.
  - No geocoder is called, so results are never invented.
  - Street addresses and house numbers are not in the data, and the UI says so.
  - A search result is the centre of the mapped feature, so you are asked to drag the pin to the exact plot.
  - Without OSM, search is disabled with an explanation, and you can still click the map.

**Inputs** (all user-entered and all optional)
- Intended use.
- Width and depth in metres or feet. Switching units converts values you have already entered.
- Which edge faces the road (width or depth edge).
- Bearing from the plot toward the road, 0–359°. Set it with the draggable or keyboard-controlled compass, the 8 direction buttons, or the number field.
- North confirmation (map north or a phone compass).
- Road width.
- Floors or height.
- What is on the plot now.
- What is beyond each edge (open, wall, trees, building of 1–2 floors, building of 3+ floors, not sure).
- Priorities: summer shade, winter sun, cross-ventilation, outdoor comfort. None ticked means balanced.
- Notes: kept in the page only; the form asks for no personal details.

**Validation:** plot 1–500 m, road 1–60 m, height 2–150 m, floors a whole number 1–40, bearing a whole number 0–359. Anything out of range shows a message and is **ignored (treated as missing), never set to 0**. Floors take precedence. A height alone is converted at about 3 m per floor, and the report flags this.

**Geometry:** edges face road = bearing, right = bearing + 90°, back = bearing + 180°, left = bearing − 90°. Left and right are as seen standing on the plot facing the road. The sketch is drawn north-up, to the scale of the entered dimensions. It shows the road band, the neighbour shapes and the facing of each edge.

**How detail is reduced when inputs are missing**
- Edge-specific sun advice is given **only when the bearing is set and north is confirmed**. Otherwise the report gives general rules ("whichever side faces south…").
- Long-wall advice needs the dimensions and the road edge.
- Plot-size planting advice needs the dimensions.
- When edges face roughly NE, SE, SW or NW, the report says that pairs of edges share the southern and the western sun, instead of forcing one edge to be "south".
- A "Guidance detail: Detailed / Partial / General" badge lists the missing inputs that would sharpen the guidance.

**Report sections:** Site, Local context, Guidance (building placement, shading, planting, openings and airflow, outdoor areas), Trade-offs, Verify on site. Every line has a source badge: `YOUR ENTRY`, `OSM`, `FORECAST MODEL`, `SATELLITE`, `SAMPLE` or `GENERAL RULE`, and every suggestion has a "Why".

**Local context**
- The 300 m cell that contains the pin: locality, ward and municipality from OSM, with the name-matching note.
- Heat estimate, surface temperature, NDVI and built-up for that cell, labelled SAMPLE with a red notice at the top of the report while the grid is synthetic. Missing raster values are named, not filled in.
- Mapped green space within 500 m, or "none mapped nearby — OSM may be incomplete; this does not mean none exist". If OSM is not loaded, it says so.
- The current Open-Meteo wind, as one forecast moment at one city point, **explicitly not a prevailing-wind study**.
- A note that no DHM or KMC station data is connected.

**General rules used** (Kathmandu ≈ 27.7° N)
- The winter sun is low in the southern sky, the summer sun is high, and summer afternoon sun from the west is low and hot.
- Horizontal overhangs suit south-facing windows; vertical shading and trees suit west-facing ones.
- Deciduous trees on the south side balance summer shade against winter sun.
- Cross-ventilation needs openings on two walls; neighbouring buildings reduce light and air at a wall.
- Deep or narrow plots benefit from light wells or courtyards; the roof is the most sun-exposed surface.
- Schools: shade waiting, assembly and play areas and paved courtyards.

No single orientation is presented as best for Kathmandu.

**Not calculated:** sun-path or shadow geometry, airflow or ventilation rates, indoor temperature, energy use or savings, building performance, structural or seismic matters, or compliance with bylaws or the National Building Code. The report says so and recommends checking local rules and consulting a qualified local architect or engineer.

**Future data hooks:** the report's "data not yet connected" list is computed from what is actually loaded.
- Landsat, Sentinel-2 and WorldCover arrive through `data/grid.json`; the planner then reads the same cell values, labelled SATELLITE.
- DHM/KMC observations, verified building footprints and heights, tree canopy, street widths, official boundaries and local planning rules are listed as **not connected**.

`plannerSelfcheck()` asserts:
- edge facings and compass sectors;
- the long-wall logic, including null when inputs are unknown;
- that an unconfirmed north produces general rules only.

## What still depends on real data access
1. Landsat LST, Sentinel-2 NDVI and WorldCover built-up processed onto the 300 m grid (Google Earth Engine or Copernicus account). Until then every heat, vegetation and opportunity value is sample data.
2. DHM station observations (by request: https://dhm.gov.np/request-data) for validation, plus KMC rainfall/weather readings if they can be accessed in a machine-readable form.
3. Street-level shade and tree data for cooler-route guidance.
4. Field measurements (air and globe temperature, shade transects) and review with KMC and Lalitpur ward offices, schools, planners and foresters.
5. Optional: Copernicus DEM for broad terrain context only (a 30 m DEM cannot model building shade or ventilation), and ICIMOD land cover.
