/* KTM CoolMap — prototype.
   Rules: every value carries its data type, source and date; missing data stays null (never 0);
   incomplete cells are never ranked; recommendations are preliminary and general. */
'use strict';

// ---------- Config ----------
// 300 m display cells over central Kathmandu/Lalitpur. Intended inputs support this: Landsat TIRS 100 m native
// (~9 px per cell), Sentinel-2 / WorldCover 10 m. Finer cells would over-state Landsat detail.
const GRID = { s: 27.665, w: 85.285, dlat: 0.0027, dlon: 0.003044, rows: 30, cols: 26, cell_m: 300 };
GRID.n = GRID.s + GRID.rows * GRID.dlat;
GRID.e = GRID.w + GRID.cols * GRID.dlon;
const SAMPLE_DATE = '2026-12-13';
const W_RISK = { lst: 0.5, built: 0.3, veg: 0.2 };
const W_OPP = { risk: 0.5, veg: 0.3, open: 0.2 };
const W_INST = { risk: 0.6, veg: 0.4 };
const COS = Math.cos(27.7 * Math.PI / 180);
const params = new URLSearchParams(location.search);

const SAMPLE_META = {
  lst: { label: 'Land-surface temperature', units: '°C', type: 'sample', source: 'Synthetic sample (stand-in for Landsat 8/9 C2 L2 ST_B10)', date: `generated ${SAMPLE_DATE}`, resolution: 'none — synthetic values; real Landsat TIRS is 100 m native' },
  built_frac: { label: 'Built-up fraction', units: '0–1', type: 'sample', source: 'Synthetic sample (stand-in for ESA WorldCover built-up class)', date: `generated ${SAMPLE_DATE}`, resolution: 'none — synthetic values; WorldCover is 10 m' },
  ndvi: { label: 'Vegetation (NDVI)', units: 'index', type: 'sample', source: 'Synthetic sample (stand-in for Sentinel-2 L2A NDVI)', date: `generated ${SAMPLE_DATE}`, resolution: 'none — synthetic values; Sentinel-2 is 10 m' },
};
const TYPE_TAG = {
  sample: '<span class="tag sample">SAMPLE</span>',
  satellite: '<span class="tag sat">SATELLITE</span>',
  model: '<span class="tag mod">FORECAST MODEL</span>',
  osm: '<span class="tag osm">OSM</span>',
  observed: '<span class="tag obs">OBSERVED</span>',
};

const S = { cells: [], meta: null, gridMode: 'sample', osm: { status: 'loading' }, wx: { status: 'loading' },
  spaces: [], insts: [], places: [], layer: 'heat', audience: 'municipality', selected: null };

// ---------- Small geo helpers ----------
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const fin = Number.isFinite;
const distM = (la1, lo1, la2, lo2) => Math.hypot((la2 - la1) * 111320, (lo2 - lo1) * 111320 * COS);
const esc = s => String(s ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

function geoBBox(g) {
  let s = 90, w = 180, n = -90, e = -180;
  const walk = a => { if (typeof a[0] === 'number') { w = Math.min(w, a[0]); e = Math.max(e, a[0]); s = Math.min(s, a[1]); n = Math.max(n, a[1]); } else a.forEach(walk); };
  walk(g.coordinates);
  return { s, w, n, e };
}
function inRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function inPoly(lat, lon, g, bb) {
  if (bb && (lat < bb.s || lat > bb.n || lon < bb.w || lon > bb.e)) return false;
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  return polys.some(p => inRing(lon, lat, p[0]) && !p.slice(1).some(h => inRing(lon, lat, h)));
}
function ringArea(ring) { // m²; shortcut: equirectangular, fine for small polygons, use turf.area if precision matters
  const k = 111320; let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++)
    a += ring[j][0] * COS * k * ring[i][1] * k - ring[i][0] * COS * k * ring[j][1] * k;
  return Math.abs(a / 2);
}
const featArea = g => g.type === 'Polygon' ? ringArea(g.coordinates[0]) : g.type === 'MultiPolygon' ? g.coordinates.reduce((s, p) => s + ringArea(p[0]), 0) : 0;

// ---------- Grid ----------
function makeCells() {
  const cells = [];
  for (let r = 0; r < GRID.rows; r++) for (let c = 0; c < GRID.cols; c++) {
    const s = GRID.s + r * GRID.dlat, w = GRID.w + c * GRID.dlon;
    cells.push({ id: `${r}_${c}`, r, c, bounds: [[s, w], [s + GRID.dlat, w + GRID.dlon]], lat: s + GRID.dlat / 2, lon: w + GRID.dlon / 2,
      lst: null, built_frac: null, ndvi: null, cov: null, gap: false,
      loc: { name: `Area ${r}_${c}`, kind: 'fallback', ward: null, muni: null },
      open: null, insts: [] });
  }
  return cells;
}

// Deterministic, smooth synthetic fields. Clearly fake; shaped only so the demo has spatial structure.
function mulberry32(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function valueNoise(seed, scale) {
  const rnd = mulberry32(seed), N = 64, tbl = Array.from({ length: N * N }, rnd);
  const at = (i, j) => tbl[((i % N + N) % N) * N + ((j % N + N) % N)];
  const sm = t => t * t * (3 - 2 * t);
  return (x, y) => {
    x /= scale; y /= scale; const i = Math.floor(x), j = Math.floor(y), fx = sm(x - i), fy = sm(y - j);
    const a = at(i, j) + (at(i + 1, j) - at(i, j)) * fx, b = at(i, j + 1) + (at(i + 1, j + 1) - at(i, j + 1)) * fx;
    return a + (b - a) * fy;
  };
}
function fillSample(cells) {
  const n1 = valueNoise(7, 4), n2 = valueNoise(11, 1.6), rnd = mulberry32(42);
  const cores = [[27.705, 85.312, 1], [27.676, 85.322, 0.8], [27.717, 85.33, 0.7]]; // generic dense-core shape, not measured
  for (const c of cells) {
    const urban = Math.max(...cores.map(([la, lo, k]) => k * Math.exp(-distM(c.lat, c.lon, la, lo) / 2600)));
    const n = 0.65 * n1(c.c, c.r) + 0.35 * n2(c.c, c.r);
    c.built_frac = +clamp(0.15 + 0.75 * urban + 0.35 * (n - 0.5)).toFixed(2);
    c.ndvi = +clamp(0.55 - 0.45 * c.built_frac + 0.12 * (0.5 - n) + (rnd() - 0.5) * 0.04, -0.05, 0.85).toFixed(2);
    c.lst = +(27 + 9 * c.built_frac - 6 * c.ndvi + 2 * (n - 0.5) + (rnd() - 0.5) * 0.6).toFixed(1);
  }
  // Simulated cloud-masked gap (LST only) and one missing NDVI cell, so the "unavailable" path is visible.
  for (const c of cells) if (Math.hypot(c.r - 22, c.c - 4) < 1.8) { c.lst = null; c.gap = true; }
  const k = cells.find(c => c.id === '5_20'); k.ndvi = null; k.gap = true;
}

// Real data: data/grid.json with the same grid ids. See METHODOLOGY.md for schema.
async function loadGrid(cells) {
  try {
    const res = await fetch('data/grid.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(res.status);
    const g = await res.json();
    const byId = new Map(g.cells.map(x => [x.id, x]));
    for (const c of cells) {
      const v = byId.get(c.id) || {};
      for (const k of ['lst', 'built_frac', 'ndvi']) c[k] = fin(v[k]) ? v[k] : null;
      c.cov = v.coverage ?? null;
    }
    S.gridMode = 'real';
    S.meta = Object.fromEntries(Object.entries(SAMPLE_META).map(([k, m]) => [k, { label: m.label, units: m.units, type: 'satellite', ...(g.layers?.[k] || { source: 'metadata missing' }) }]));
  } catch {
    fillSample(cells);
    S.gridMode = 'sample';
    S.meta = SAMPLE_META;
  }
  for (const k of Object.keys(S.meta)) S.meta[k].coverage = `${Math.round(100 * cells.filter(c => fin(c[k])).length / cells.length)}% of cells have a value`;
}

// ---------- Scoring (null-safe) ----------
function pctNorm(cells, key) { // min–max over 2nd–98th percentile of valid cells, clamped
  const v = cells.map(c => c[key]).filter(fin).sort((a, b) => a - b);
  if (v.length < 2) return () => null;
  const lo = v[Math.floor(0.02 * (v.length - 1))], hi = v[Math.ceil(0.98 * (v.length - 1))];
  return x => (fin(x) && hi > lo) ? clamp((x - lo) / (hi - lo)) : null;
}
function openFactor(open) {
  if (open === null) return null; // OSM unavailable: unknown, NOT zero
  if (!open.length) return 0;     // OSM loaded, nothing mapped here (OSM may be incomplete)
  return open.reduce((a, s) => a + s.area, 0) >= 5000 ? 1 : 0.5; // ≥0.5 ha mapped green area touching the cell
}
function scoreCell(c, nL, nV) {
  const lstN = nL(c.lst), vegN = nV(c.ndvi), b = c.built_frac, of = openFactor(c.open);
  if (![lstN, vegN, b].every(fin)) return { lstN, vegN, risk: null, opp: null, of, partial: false, instP: null };
  const risk = W_RISK.lst * lstN + W_RISK.built * b + W_RISK.veg * (1 - vegN);
  const partial = of === null;
  const opp = partial
    ? (W_OPP.risk * risk + W_OPP.veg * (1 - vegN)) / (W_OPP.risk + W_OPP.veg) // re-weighted over available inputs only
    : W_OPP.risk * risk + W_OPP.veg * (1 - vegN) + W_OPP.open * of;
  const instP = W_INST.risk * risk + W_INST.veg * (1 - vegN);
  return { lstN, vegN, risk, opp, of, partial, instP };
}
function scoreAll() {
  const nL = pctNorm(S.cells, 'lst'), nV = pctNorm(S.cells, 'ndvi');
  for (const c of S.cells) Object.assign(c, scoreCell(c, nL, nV));
}
const complete = c => fin(c.risk);
function rankLocalities(n = 12) { // best complete cell per locality
  const seen = new Set(), out = [];
  for (const c of S.cells.filter(complete).sort((a, b) => b.opp - a.opp)) {
    if (seen.has(c.loc.name)) continue;
    seen.add(c.loc.name); out.push(c);
    if (out.length === n) break;
  }
  return out;
}

function selfcheck() {
  const ok = (cond, msg) => console.assert(cond, 'selfcheck: ' + msg);
  const sum = o => Object.values(o).reduce((a, b) => a + b, 0);
  ok(Math.abs(sum(W_RISK) - 1) < 1e-9 && Math.abs(sum(W_OPP) - 1) < 1e-9 && Math.abs(sum(W_INST) - 1) < 1e-9, 'weights sum to 1');
  ok(S.cells.every(c => c.risk === null || (c.risk >= 0 && c.risk <= 1)), 'risk in [0,1]');
  ok(S.cells.every(c => c.opp === null || (c.opp >= 0 && c.opp <= 1)), 'opportunity in [0,1]');
  const id = v => v;
  ok(scoreCell({ lst: null, built_frac: 0.5, ndvi: 0.3, open: [] }, id, id).risk === null, 'null LST -> null risk');
  ok(scoreCell({ lst: 0.5, built_frac: undefined, ndvi: 0.3, open: [] }, id, id).opp === null, 'missing built -> null opp');
  ok(openFactor(null) === null && openFactor([]) === 0, 'unknown open space is null, mapped-none is 0');
  const p = scoreCell({ lst: 1, built_frac: 1, ndvi: 0, open: null }, id, id);
  ok(p.partial && Math.abs(p.opp - 1) < 1e-9, 'partial opportunity re-weights without open-space term');
  const t = rankLocalities();
  ok(t.every((c, i) => complete(c) && (i === 0 || t[i - 1].opp >= c.opp)), 'ranking sorted, complete cells only');
  ok(!S.cells.some(c => c.gap && complete(c)), 'gap cells are not scored');
  console.log('KTM CoolMap selfcheck done (assert failures, if any, are listed above)');
}

// ---------- OSM: snapshot → live → unavailable ----------
// Keep in sync with scripts/fetch_osm.py
const OSM_BBOX = '27.655,85.275,27.756,85.374';
const OSM_QUERY = `[out:json][timeout:120];
(
  rel["boundary"="administrative"]["admin_level"~"^(7|9)$"](${OSM_BBOX});
  nwr["leisure"~"^(park|playground|garden)$"](${OSM_BBOX});
  nwr["landuse"~"^(grass|forest|recreation_ground|village_green)$"](${OSM_BBOX});
  nwr["amenity"~"^(school|college|university|hospital|kindergarten)$"](${OSM_BBOX});
  node["place"~"^(suburb|neighbourhood|quarter|locality|square)$"](${OSM_BBOX});
);
out geom;`;
const MIRRORS = ['https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass-api.de/api/interpreter'];

async function fetchLive() {
  for (const url of MIRRORS) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 60000);
    try {
      const res = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(OSM_QUERY), signal: ctl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json(); // HTML error pages throw here
      if (j.error || (j.remark && /error/i.test(j.remark)) || !Array.isArray(j.elements)) throw new Error(j.error || j.remark || 'bad response');
      return j;
    } catch (e) { console.warn('Overpass failed at', url, e.message); } finally { clearTimeout(t); }
  }
  return null;
}
async function loadOsm() {
  const mode = params.get('osm');
  if (mode === 'off') return { status: 'unavailable', why: 'disabled for testing (?osm=off)' };
  if (mode !== 'live') {
    try {
      const res = await fetch('data/osm_snapshot.json');
      if (res.ok) { const j = await res.json(); return { status: 'snapshot', date: j.fetched || 'date unknown', data: j }; }
    } catch { /* try live */ }
  }
  const j = await fetchLive();
  return j ? { status: 'live', date: new Date().toISOString().slice(0, 10), data: j } : { status: 'unavailable', why: 'no snapshot and all Overpass mirrors failed' };
}

const GREEN_KIND = { park: 'park', garden: 'garden', playground: 'playground', grass: 'grass area', forest: 'forest/trees', recreation_ground: 'recreation ground', village_green: 'green' };
const INST_KIND = { school: 'school', college: 'college', university: 'university', hospital: 'hospital', kindergarten: 'kindergarten' };
const nameOf = p => p['name:en'] || p.name || null;

function attachOsm(gj) {
  const feats = gj.features.filter(f => f.geometry);
  const admin = [], placeAreas = [];
  for (const f of feats) {
    const p = f.properties, g = f.geometry, isArea = /Polygon/.test(g.type);
    if (p.boundary === 'administrative' && isArea) { admin.push({ lvl: p.admin_level, name: p.name, en: nameOf(p), g, bb: geoBBox(g) }); continue; }
    if (p.place) {
      const nm = nameOf(p); if (!nm) continue;
      if (isArea) placeAreas.push({ name: nm, place: p.place, g, bb: geoBBox(g) });
      else if (g.type === 'Point') S.places.push({ name: nm, place: p.place, lat: g.coordinates[1], lon: g.coordinates[0] });
      continue;
    }
    const bb = geoBBox(g), lat = (bb.s + bb.n) / 2, lon = (bb.w + bb.e) / 2;
    if (p.amenity && INST_KIND[p.amenity]) S.insts.push({ f, name: nameOf(p), kind: INST_KIND[p.amenity], bb, lat, lon });
    else if ((GREEN_KIND[p.leisure] || GREEN_KIND[p.landuse]) && p.access !== 'private')
      S.spaces.push({ f, name: nameOf(p), kind: GREEN_KIND[p.leisure] || GREEN_KIND[p.landuse], bb, lat, lon, area: featArea(g) });
  }
  const wards = admin.filter(a => a.lvl === '9'), munis = admin.filter(a => a.lvl === '7');
  const hits = (c, b) => !(b.n < c.bounds[0][0] || b.s > c.bounds[1][0] || b.e < c.bounds[0][1] || b.w > c.bounds[1][1]);

  for (const c of S.cells) {
    const ward = wards.find(a => inPoly(c.lat, c.lon, a.g, a.bb));
    const muni = munis.find(a => inPoly(c.lat, c.lon, a.g, a.bb));
    const m = ward?.name.match(/^(.*)-0*(\d+)$/);
    c.loc = { ...localityFor(c, placeAreas), ward: m ? `Ward ${m[2]}` : null, wardRaw: ward?.name || null, muni: muni?.en || null };
    c.open = S.spaces.filter(s => hits(c, s.bb));
    c.insts = S.insts.filter(s => hits(c, s.bb));
  }
  for (const x of [...S.spaces, ...S.insts]) x.cell = cellAt(x.lat, x.lon);
}

// Locality: containing place polygon → clear nearest place node (≤400 m) → "Unnamed area near X" (≤1.2 km) → "Area r_c"
function localityFor(c, placeAreas) {
  const area = placeAreas.find(a => inPoly(c.lat, c.lon, a.g, a.bb));
  if (area) return { name: area.name, kind: 'boundary', note: `inside mapped ${area.place} boundary (OSM)` };
  const near = S.places.map(p => ({ p, d: distM(c.lat, c.lon, p.lat, p.lon) })).sort((a, b) => a.d - b.d);
  const [a, b] = near;
  if (a && a.d <= 400 && (!b || b.p.name === a.p.name || b.d > 1.3 * a.d))
    return { name: a.p.name, kind: 'nearest', note: `nearest mapped ${a.p.place} point, ${Math.round(a.d)} m from cell centre (OSM)` };
  if (a && a.d <= 1200) return { name: `Unnamed area near ${a.p.name}`, kind: 'near', note: `no clear match; nearest mapped place ${Math.round(a.d)} m away` };
  return { name: `Area ${c.id}`, kind: 'fallback', note: 'no mapped place nearby' };
}
function cellAt(lat, lon) {
  const r = Math.floor((lat - GRID.s) / GRID.dlat), c = Math.floor((lon - GRID.w) / GRID.dlon);
  return (r >= 0 && r < GRID.rows && c >= 0 && c < GRID.cols) ? S.cells[r * GRID.cols + c] : null;
}
const locLine = c => [c.loc.ward, c.loc.muni].filter(Boolean).join(', ');

// ---------- Map ----------
const map = L.map('map', { zoomControl: true, minZoom: 11 });
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19, className: 'base-tiles', // desaturated via CSS so heat colours stay readable over streets
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);
map.fitBounds([[GRID.s, GRID.w], [GRID.n, GRID.e]]);

const PAL = {
  heat: { title: 'Heat-risk estimate', colors: ['#fef0d9', '#fdcc8a', '#fc8d59', '#e34a33', '#b30000'], labels: ['Lowest', 'Low', 'Middle', 'High', 'Highest'], val: c => c.risk, bin: v => Math.min(4, Math.floor(v * 5)) },
  veg: { title: 'Vegetation (NDVI)', colors: ['#f7fcf5', '#c7e9c0', '#74c476', '#31a354', '#006d2c'], labels: ['< 0.10', '0.10–0.20', '0.20–0.30', '0.30–0.45', '≥ 0.45'], val: c => c.ndvi, bin: v => v < 0.1 ? 0 : v < 0.2 ? 1 : v < 0.3 ? 2 : v < 0.45 ? 3 : 4 },
  opp: { title: 'Greening/shade opportunity', colors: ['#f2f0f7', '#cbc9e2', '#9e9ac8', '#756bb1', '#54278f'], labels: ['Lowest', 'Low', 'Middle', 'High', 'Highest'], val: c => c.opp, bin: v => Math.min(4, Math.floor(v * 5)) },
};

let gridLayer, selLayer, overlays = {}, legendCtl;
const cellRects = new Map();
function drawGrid() {
  if (gridLayer) gridLayer.remove();
  gridLayer = L.layerGroup().addTo(map);
  for (const c of S.cells) {
    const rect = L.rectangle(c.bounds, { weight: 0.3, color: '#ffffff', opacity: 0.7, fillOpacity: 0.55 });
    rect.on('click', e => { if (!window.Planner?.picking) select(c, true, { lat: e.latlng.lat, lon: e.latlng.lng, label: c.loc.name }); }); // in pick mode the map click places the plot pin
    rect.addTo(gridLayer);
    cellRects.set(c.id, rect);
  }
  restyle();
  L.rectangle([[GRID.s, GRID.w], [GRID.n, GRID.e]], { fill: false, color: '#334155', weight: 1.2, dashArray: '5 5', interactive: false }).addTo(gridLayer);
}
function restyle() {
  const P = PAL[S.layer];
  for (const c of S.cells) {
    const v = P.val(c), rect = cellRects.get(c.id);
    rect.setStyle({ fillColor: fin(v) ? P.colors[P.bin(v)] : '#bbb' });
    rect.getElement()?.classList.toggle('nodata', !fin(v));
    rect.unbindTooltip().bindTooltip(c.loc.name, { sticky: true, direction: 'top', className: 'cell-tip' });
  }
  renderLegend();
}

function renderLegend() {
  if (legendCtl) legendCtl.remove();
  const P = PAL[S.layer], m = S.meta;
  legendCtl = L.control({ position: 'bottomleft' });
  legendCtl.onAdd = () => {
    const d = L.DomUtil.create('div', 'legend');
    const tag = S.gridMode === 'sample' ? TYPE_TAG.sample : TYPE_TAG.satellite;
    let extra = '';
    if (S.layer === 'opp') extra = S.osm.status === 'unavailable'
      ? '<div class="lg-note warn">Partial score: open-space term excluded (OSM unavailable).</div>'
      : `<div class="lg-note">Includes mapped open space ${TYPE_TAG.osm}</div>`;
    d.innerHTML = `<div class="lg-title">${P.title} ${tag}</div>
      ${P.colors.map((c, i) => `<div class="lg-row"><i style="background:${c}"></i>${P.labels[i]}</div>`).join('')}
      <div class="lg-row"><i class="lg-hatch"></i>Data unavailable</div>${extra}
      <div class="lg-note">${GRID.cell_m} m display cells. ${S.gridMode === 'sample' ? '<b>Synthetic values</b> — cells do not show real local differences.' : `Source resolution: LST ${esc(m.lst.resolution)}.`}</div>
      ${S.layer !== 'veg' ? '<div class="lg-note">Surface temperature ≠ air temperature or human heat exposure.</div>' : ''}`;
    L.DomEvent.disableClickPropagation(d);
    return d;
  };
  legendCtl.addTo(map);
}

const LayerSwitch = L.Control.extend({
  options: { position: 'topright' },
  onAdd() {
    const d = L.DomUtil.create('div', 'layer-switch');
    d.setAttribute('role', 'radiogroup'); d.setAttribute('aria-label', 'Map layer');
    d.innerHTML = [['heat', 'Heat estimate'], ['veg', 'Vegetation'], ['opp', 'Opportunity']]
      .map(([k, l]) => `<button type="button" role="radio" data-layer="${k}" aria-checked="${k === S.layer}">${l}</button>`).join('');
    L.DomEvent.disableClickPropagation(d);
    d.querySelectorAll('button').forEach(btn => L.DomEvent.on(btn, 'click', () => {
      S.layer = btn.dataset.layer;
      d.querySelectorAll('button').forEach(b => b.setAttribute('aria-checked', b === btn));
      restyle();
    }));
    return d;
  },
});
new LayerSwitch().addTo(map);

function drawOsmOverlays() {
  overlays['Green spaces (OSM)'] = L.geoJSON({ type: 'FeatureCollection', features: S.spaces.map(s => s.f) }, {
    style: { color: '#0f766e', weight: 1.2, fillColor: '#14b8a6', fillOpacity: 0.12 },
    pointToLayer: (f, ll) => L.circleMarker(ll, { radius: 3, color: '#0f766e', weight: 1, fillOpacity: 0.8 }),
    onEachFeature: (f, l) => l.bindTooltip(`${esc(nameOf(f.properties) || 'Unnamed')} — ${GREEN_KIND[f.properties.leisure] || GREEN_KIND[f.properties.landuse]} (OSM)`),
  });
  overlays['Schools & institutions (OSM)'] = L.layerGroup(S.insts.map(s => L.circleMarker([s.lat, s.lon], { radius: 3.5, color: '#1e3a8a', weight: 1, fillColor: '#3b82f6', fillOpacity: 0.9 })
    .bindTooltip(`${esc(s.name || 'Unnamed')} — ${s.kind} (OSM)`)));
  overlays['Ward boundaries (OSM)'] = L.geoJSON(null, { style: { color: '#475569', weight: 0.8, dashArray: '3 3', fill: false }, interactive: false });
  overlays['Green spaces (OSM)'].addTo(map);
  overlays['Ward boundaries (OSM)'].addTo(map);
  L.control.layers(null, overlays, { collapsed: true, position: 'topright' }).addTo(map);
}

// ---------- Selection, popups and recommendations ----------
function select(c, fromMap, pt) {
  S.selected = c;
  S.selPoint = pt || { lat: c.lat, lon: c.lon, label: c.loc.name }; // used by "Plan a site here"
  if (selLayer) selLayer.remove();
  selLayer = L.rectangle(c.bounds, { fill: false, color: '#0f172a', weight: 2.5, interactive: false }).addTo(map);
  if (!fromMap) map.flyToBounds(L.latLngBounds(c.bounds).pad(4), { maxZoom: 16, duration: 0.6 });
  L.popup({ maxWidth: 320, autoPanPadding: [20, 20] }).setLatLng([c.lat, c.lon]).setContent(popupHtml(c)).openOn(map);
  renderSelected();
}

const pct = v => fin(v) ? Math.round(v * 100) : '–';
const f2 = (v, d = 2) => fin(v) ? v.toFixed(d) : '<i>unavailable</i>';
function classOf(v) { return fin(v) ? PAL.heat.labels[PAL.heat.bin(v)].toLowerCase() : 'unavailable'; }

function openStatus(c) {
  if (c.open === null) return { txt: 'Open-space data unavailable', cls: 'warn' };
  if (!c.open.length) return { txt: 'No mapped open space found (OSM may be incomplete)', cls: '' };
  const named = c.open.find(s => s.name);
  return { txt: `${c.open.length} mapped green/open space${c.open.length > 1 ? 's' : ''}${named ? ` incl. ${esc(named.name)}` : ''}`, cls: 'ok' };
}
function quality(c) {
  const q = [];
  if (S.gridMode === 'sample') q.push('Heat, vegetation and built-up values are SAMPLE data — method demo only.');
  if (c.gap) q.push(c.lst === null ? 'Surface temperature missing (simulated cloud-masked pixels).' : 'Vegetation value missing.');
  if (c.cov) q.push(`Valid-pixel coverage: ${esc(JSON.stringify(c.cov))}.`);
  q.push('Inputs differ in resolution; the combined score is an approximate planning screen, not a validated heat map.');
  if (c.loc.kind !== 'boundary' && c.loc.kind !== 'nearest') q.push(`Locality name: ${esc(c.loc.note || 'OSM unavailable')}.`);
  return q;
}
function sourcesLine() {
  const m = S.meta;
  const osm = S.osm.status === 'unavailable' ? 'OSM unavailable' : `OSM ${S.osm.status} ${S.osm.date}`;
  return `LST: ${esc(m.lst.source)}, ${esc(m.lst.date)} · NDVI: ${esc(m.ndvi.date)} · Built-up: ${esc(m.built_frac.date)} · ${osm}`;
}

function popupHtml(c) {
  const tag = S.gridMode === 'sample' ? TYPE_TAG.sample : TYPE_TAG.satellite;
  const os = openStatus(c);
  return `<div class="pp">
    <div class="pp-title">${esc(c.loc.name)}</div>
    <div class="pp-sub">${esc(locLine(c)) || 'Ward/municipality unavailable'}</div>
    ${complete(c)
      ? `<div class="pp-est">Heat-risk estimate: <b>${classOf(c.risk)}</b> (${pct(c.risk)}/100) ${tag}</div>`
      : `<div class="pp-est warn">Estimate unavailable — missing input data. Not ranked.</div>`}
    <table>
      <tr><td>Surface temp. (LST)</td><td>${f2(c.lst, 1)}${fin(c.lst) ? ' °C' : ''}</td></tr>
      <tr><td>Vegetation (NDVI)</td><td>${f2(c.ndvi)}</td></tr>
      <tr><td>Built-up fraction</td><td>${f2(c.built_frac)}</td></tr>
      <tr><td>Open space ${TYPE_TAG.osm}</td><td class="${os.cls}">${os.txt}</td></tr>
    </table>
    <details><summary>Score breakdown</summary>${breakdownHtml(c)}</details>
    <div class="pp-src">${sourcesLine()}</div>
    <div class="pp-more">Recommendation for <b>${AUD[S.audience].label}</b> shown in the side panel.</div>
  </div>`;
}
function breakdownHtml(c) {
  if (!complete(c)) return '<p class="small">No score: at least one required input (LST, NDVI, built-up) is missing.</p>';
  return `<table class="bd">
    <tr><td>0.5 × LST (normalised ${f2(c.lstN)})</td><td>${(W_RISK.lst * c.lstN).toFixed(2)}</td></tr>
    <tr><td>0.3 × built-up</td><td>${(W_RISK.built * c.built_frac).toFixed(2)}</td></tr>
    <tr><td>0.2 × (1 − NDVI normalised)</td><td>${(W_RISK.veg * (1 - c.vegN)).toFixed(2)}</td></tr>
    <tr class="tot"><td>Heat-risk estimate</td><td>${c.risk.toFixed(2)}</td></tr>
    ${c.partial
      ? `<tr><td>(0.5 × risk + 0.3 × low vegetation) ÷ 0.8</td><td>${c.opp.toFixed(2)}</td></tr><tr class="tot"><td>Opportunity (partial — no OSM)</td><td>${c.opp.toFixed(2)}</td></tr>`
      : `<tr><td>0.5 × risk</td><td>${(W_OPP.risk * c.risk).toFixed(2)}</td></tr>
         <tr><td>0.3 × (1 − NDVI normalised)</td><td>${(W_OPP.veg * (1 - c.vegN)).toFixed(2)}</td></tr>
         <tr><td>0.2 × open-space factor (${c.of})</td><td>${(W_OPP.open * c.of).toFixed(2)}</td></tr>
         <tr class="tot"><td>Opportunity</td><td>${c.opp.toFixed(2)}</td></tr>`}
  </table><p class="small">LST and NDVI normalised over valid cells (2nd–98th percentile). Weights are prototype choices, not calibrated.</p>`;
}

const DISCLAIMER = 'Preliminary planning suggestion — not an engineering, architectural, or policy decision; requires site survey and local expertise.';
const windNow = () => S.wx.wind ? `modelled wind now from ${S.wx.wind}` : 'wind forecast unavailable';
function nearestGreen(c, n = 3) {
  return S.spaces.filter(s => s.kind !== 'grass area' || s.area >= 2000)
    .map(s => ({ s, d: distM(c.lat, c.lon, s.lat, s.lon) })).sort((a, b) => a.d - b.d).slice(0, n);
}

// Each audience: why/next step/ideas for a selected cell, and a list builder.
const AUD = {
  municipality: {
    label: 'Municipality & community',
    why: c => complete(c) ? [`Heat-risk estimate ${classOf(c.risk)} (${pct(c.risk)}/100), built-up ${f2(c.built_frac)}, vegetation NDVI ${f2(c.ndvi)}.`,
      `Opportunity score ${c.opp.toFixed(2)}${c.partial ? ' (partial: open-space data unavailable)' : ''}.`, openStatus(c).txt + '.'] : ['Not scored: missing input data.'],
    ideas: c => ['Street trees or shade structures along open road edges, bus stops and chowks.',
      'Replace unused paved surfaces with planted or permeable ground where feasible.',
      c.open?.length ? `Add tree canopy and shaded seating in mapped open space (${esc(c.open.find(s => s.name)?.name || c.open[0].kind)}); protect existing trees.` : 'Look for unmapped public land (temple courtyards, school grounds, road verges) during a site walk.'],
    next: 'Ward office site walk to confirm public land, ownership, existing trees and utilities; check with real Landsat/DHM data before budgeting.',
    data: ['lst', 'ndvi', 'built_frac', 'osm'],
  },
  residents: {
    label: 'Residents',
    why: c => {
      if (c.open === null) return ['Mapped green-space data unavailable, so nearby public spaces cannot be listed.'];
      const g = nearestGreen(c);
      return g.length ? [`Nearest mapped public green spaces: ${g.map(x => `${esc(x.s.name || 'unnamed ' + x.s.kind)} (${Math.round(x.d)} m)`).join('; ')}.`]
        : ['No mapped public green space found nearby (OSM may be incomplete).'];
    },
    ideas: () => ['Mapped parks and gardens may offer shade; check actual tree cover in person.',
      'On hot afternoons, prefer routes along tree-lined streets or riverside green where you know they exist.',
      'Cooler-route guidance is not available yet: street-level shade and tree data are not mapped in this prototype.'],
    next: 'Visit nearby spaces mid-afternoon to see real shade; add missing parks and trees to OpenStreetMap.',
    data: ['osm', 'lst'],
  },
  home: {
    label: 'Home planning',
    why: c => [complete(c) ? `Area context: heat-risk estimate ${classOf(c.risk)}, vegetation NDVI ${f2(c.ndvi)}.` : 'Area context unavailable (missing input data).', `Airflow context: ${windNow()} — one model point for the city, not your plot.`],
    ideas: () => ['Shade west- and south-west-facing walls and windows from afternoon sun (eaves, awnings, climbers or deciduous trees that still let winter sun in).',
      'Light-coloured or planted roof surfaces can reduce roof heat gain.',
      'Openings on opposite sides of a room can help cross-ventilation; local breezes depend on neighbouring buildings.',
      'Keep some ground unpaved and planted around the house.'],
    next: 'Observe your plot\'s sun and breezes across seasons and consult a local architect or engineer before building changes.',
    data: ['lst', 'ndvi', 'wx'],
  },
  schools: {
    label: 'Schools & institutions',
    why: c => {
      const ins = c.insts?.length ? `Mapped here: ${c.insts.slice(0, 3).map(i => `${esc(i.name || 'unnamed')} (${i.kind})`).join('; ')}${c.insts.length > 3 ? ` +${c.insts.length - 3} more` : ''}.` : (c.open === null ? 'Institution data unavailable.' : 'No mapped school/institution in this cell.');
      return [ins, complete(c) ? `Institution priority ${c.instP.toFixed(2)} = 0.6 × heat-risk estimate + 0.4 × low vegetation.` : 'Not scored: missing input data.'];
    },
    ideas: () => ['Shade over outdoor waiting, assembly and play areas (trees, shade sails, pergolas).',
      'Prioritise exposed paved courtyards; plant trees where roots and services allow.',
      'Keep courtyards open to breezes; avoid solid walls that trap heat.',
      'Drinking water near shaded spots.'],
    next: 'Map paved vs. shaded parts of the compound at 1–3 pm in pre-monsoon (Apr–Jun) with staff and students.',
    data: ['lst', 'ndvi', 'built_frac', 'osm'],
  },
};

function dataChips(keys) {
  const m = S.meta, gt = S.gridMode === 'sample' ? 'sample' : 'sat';
  const chip = (cls, txt) => `<span class="chip ${cls}">${txt}</span>`;
  return keys.map(k => {
    if (k === 'osm') return S.osm.status === 'unavailable' ? chip('na', 'OSM: unavailable') : chip('osm', `OSM ${S.osm.status} · ${esc(S.osm.date)}`);
    if (k === 'wx') return S.wx.status === 'ok' ? chip('mod', `Open-Meteo forecast · ${esc(S.wx.time)}`) : chip('na', 'Weather: unavailable');
    return chip(gt, `${esc(m[k].label)} · ${esc(m[k].date)}`);
  }).join('');
}

function recHtml(c) {
  const A = AUD[S.audience];
  return `<div class="rec">
    <div class="rec-h">Why this area</div><ul>${A.why(c).map(x => `<li>${x}</li>`).join('')}</ul>
    <div class="rec-h">General ideas</div><ul>${A.ideas(c).map(x => `<li>${x}</li>`).join('')}</ul>
    <div class="rec-h">Practical next step</div><p>${A.next}</p>
    <div class="rec-h">Data used</div><div class="chips">${dataChips(A.data)}</div>
    <div class="rec-h">Caveats</div><ul class="caveats">${quality(c).map(x => `<li>${x}</li>`).join('')}</ul>
    <p class="disclaimer">${DISCLAIMER}</p></div>`;
}

function renderSelected() {
  const el = document.getElementById('selected'), c = S.selected;
  if (!c) { el.innerHTML = '<p class="muted">Select an area on the map or in the list to see its summary and recommendation.</p>'; return; }
  const tag = S.gridMode === 'sample' ? TYPE_TAG.sample : TYPE_TAG.satellite;
  el.innerHTML = `<div class="sel-head"><div><h2>${esc(c.loc.name)}</h2><div class="muted">${esc(locLine(c)) || 'Ward/municipality unavailable'}</div></div>
      <button type="button" class="x" aria-label="Clear selection">×</button></div>
    <div class="stats">
      <div class="stat"><span>Heat estimate</span><b class="h${fin(c.risk) ? PAL.heat.bin(c.risk) : 'na'}">${fin(c.risk) ? classOf(c.risk) : 'n/a'}</b></div>
      <div class="stat"><span>Vegetation</span><b>${fin(c.ndvi) ? c.ndvi.toFixed(2) : 'n/a'}</b></div>
      <div class="stat"><span>Opportunity</span><b>${fin(c.opp) ? c.opp.toFixed(2) + (c.partial ? '*' : '') : 'n/a'}</b></div>
    </div>
    <div class="muted small">${tag} values · ${GRID.cell_m} m cell ${c.id}${c.partial ? ' · *partial score, no OSM' : ''}</div>
    ${['home', 'schools'].includes(S.audience) ? `<button type="button" class="btn-primary plan-here">Plan a site at ${esc(S.selPoint?.label || c.loc.name)}</button>` : ''}
    ${recHtml(c)}`;
  el.querySelector('.plan-here')?.addEventListener('click', () => Planner.open({ ...S.selPoint, use: S.audience === 'schools' ? (S.selPoint.kind === 'school' || S.selPoint.kind === 'kindergarten' ? 'school' : S.selPoint.kind ? 'institution' : 'school') : 'home' }));
  el.querySelector('.x').onclick = () => { S.selected = null; selLayer?.remove(); map.closePopup(); renderSelected(); };
}

// ---------- Lists per audience ----------
function renderList() {
  const el = document.getElementById('list'), head = document.getElementById('list-head');
  const osmNA = S.osm.status === 'unavailable';
  const item = (title, sub, reason, onGo) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'item';
    b.innerHTML = `<span class="it-title">${title}</span><span class="it-sub">${sub}</span>${reason ? `<span class="it-why">${reason}</span>` : ''}`;
    b.onclick = onGo; return b;
  };
  el.innerHTML = '';
  if (S.audience === 'municipality') {
    head.innerHTML = `Top localities by opportunity score${osmNA ? ' <span class="warn">(partial: heat + vegetation only — open-space data unavailable)</span>' : ''}. One best cell per locality; incomplete cells excluded.`;
    rankLocalities().forEach((c, i) => el.appendChild(item(`${i + 1}. ${esc(c.loc.name)} <span class="score">${c.opp.toFixed(2)}${c.partial ? '*' : ''}</span>`,
      esc(locLine(c)), `${classOf(c.risk)} heat estimate · NDVI ${c.ndvi.toFixed(2)} · ${openStatus(c).txt}`, () => select(c))));
  } else if (S.audience === 'residents') {
    if (osmNA) { head.innerHTML = '<span class="warn">Mapped green-space data unavailable</span> — cannot list nearby public spaces. Heat estimate layer still shown.'; return; }
    head.textContent = 'Largest named public green spaces mapped in OSM (unnamed ones are still on the map). Click any spot on the map to see the nearest ones.';
    S.spaces.filter(s => s.cell && s.name && s.kind !== 'grass area').sort((a, b) => b.area - a.area).slice(0, 12)
      .forEach(s => el.appendChild(item(esc(s.name), `${s.kind} · ${esc(s.cell.loc.name)}`, s.area ? `~${(s.area / 10000).toFixed(1)} ha mapped area` : '', () => select(s.cell))));
  } else if (S.audience === 'home') {
    head.innerHTML = 'General considerations — not site-specific advice. For guidance tailored to your plot size, road side and orientation, use the Site Planner.';
    const go = document.createElement('button');
    go.type = 'button'; go.className = 'btn-primary'; go.textContent = 'Open the Site Planner';
    go.onclick = () => Planner.open(S.selPoint ? { ...S.selPoint, use: 'home' } : { use: 'home' });
    el.appendChild(go);
    const d = document.createElement('div');
    d.className = 'rec'; d.innerHTML = `<ul>${AUD.home.ideas().map(x => `<li>${x}</li>`).join('')}</ul><p class="small">Airflow context: ${windNow()}.</p><p class="disclaimer">${DISCLAIMER}</p>`;
    el.appendChild(d);
  } else {
    if (osmNA) { head.innerHTML = '<span class="warn">Institution data unavailable</span> (OSM not loaded) — cannot list schools.'; return; }
    head.textContent = 'Mapped schools and institutions in areas with high heat estimate and low vegetation (priority = 0.6 × risk + 0.4 × low vegetation).';
    const seen = new Set();
    S.insts.filter(i => i.cell && complete(i.cell) && i.name && i.kind !== 'hospital')
      .sort((a, b) => b.cell.instP - a.cell.instP)
      .filter(i => !seen.has(i.name) && seen.add(i.name)).slice(0, 12)
      .forEach(i => el.appendChild(item(`${esc(i.name)} <span class="score">${i.cell.instP.toFixed(2)}</span>`, `${i.kind} · ${esc(i.cell.loc.name)}`,
        `${classOf(i.cell.risk)} heat estimate · NDVI ${i.cell.ndvi.toFixed(2)} · select, then “Plan a site”`, () => select(i.cell, false, { lat: i.lat, lon: i.lon, label: i.name, kind: i.kind }))));
  }
}

// ---------- Status chips & banner ----------
function renderStatus() {
  const gs = S.gridMode === 'sample'
    ? '<span class="st sample" title="Heat, vegetation and built-up values are synthetic">Satellite layers: SAMPLE</span>'
    : `<span class="st sat">Satellite: ${esc(S.meta.lst.date)}</span>`;
  const osm = { loading: '<span class="st">OSM: loading…</span>', unavailable: '<span class="st na">OSM: unavailable</span>' }[S.osm.status] || `<span class="st osm">OSM ${S.osm.status}: ${esc(S.osm.date)}</span>`;
  const wx = { loading: '<span class="st">Forecast: loading…</span>', fail: '<span class="st na">Forecast: unavailable</span>' }[S.wx.status] || `<span class="st mod">Forecast (model): ${esc(S.wx.time)}</span>`;
  document.getElementById('status').innerHTML = `<span class="st na" title="DHM / KMC station data not connected">Observed stations: not connected</span>${wx}${gs}${osm}`;
}

// ---------- Weather (Open-Meteo, modelled) ----------
const WX_VARS = 'temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,wind_direction_10m,cloud_cover,precipitation,rain,weather_code';
const WX_URL = 'https://api.open-meteo.com/v1/forecast?latitude=27.7172&longitude=85.324' +
  `&current=${WX_VARS}&hourly=${WX_VARS},precipitation_probability,cape&timezone=Asia%2FKathmandu&past_days=7&forecast_days=3`;
const compass = d => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(d / 45) % 8];

async function loadWeather() {
  const el = document.getElementById('weather');
  let j;
  try {
    const res = await fetch(WX_URL);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    j = await res.json();
  } catch (e) {
    S.wx = { status: 'fail' }; renderStatus();
    el.innerHTML = `<div class="status err">Weather forecast unavailable (Open-Meteo unreachable: ${esc(e.message)}). No values shown.</div>${stationsHtml()}`;
    return;
  }
  const cur = j.current, u = j.current_units, h = j.hourly;
  const now = h.time.findIndex(t => t >= cur.time.slice(0, 13) + ':00');
  S.wx = { status: 'ok', time: cur.time.replace('T', ' '), wind: `${compass(cur.wind_direction_10m)} (${cur.wind_direction_10m}°) at ${cur.wind_speed_10m} km/h` };
  renderStatus();
  const v = (x, unit) => (x === null || x === undefined) ? 'n/a' : `${x}${unit}`;
  const past = [...Array(Math.max(0, now)).keys()];
  const pastMax = Math.max(...past.map(i => h.temperature_2m[i]).filter(fin));
  const pastRain = past.reduce((s, i) => s + (h.precipitation[i] || 0), 0);
  const next = [...Array(48).keys()].map(i => now + i).filter(i => i < h.time.length);
  const capeAvail = next.some(i => fin(h.cape?.[i]));
  const storm = next.filter(i => (h.weather_code[i] >= 95 && h.weather_code[i] <= 99) || h.cape?.[i] > 1000);
  let stormHtml;
  if (storm.length) {
    const peak = storm.reduce((a, b) => ((h.cape?.[b] ?? -1) > (h.cape?.[a] ?? -1) ? b : a));
    stormHtml = `<div class="storm"><b>Thunderstorm-related forecast signal</b> in the next 48 h. Peak: ${h.time[peak].replace('T', ' ')} (code ${h.weather_code[peak]}, CAPE ${capeAvail ? v(h.cape[peak], ' J/kg') : 'unavailable'}).
      <div class="small">Forecast signal only — not lightning detection or a location-specific warning. Follow DHM for official alerts.</div></div>`;
  } else {
    stormHtml = `<div class="storm none">No thunderstorm-related forecast signal (code 95–99 or CAPE &gt; 1000 J/kg) in the next 48 h.${capeAvail ? '' : ' CAPE unavailable — weather code only.'}</div>`;
  }
  const rows = next.filter((_, k) => k % 3 === 0).map(i => `<tr><td>${h.time[i].slice(5, 16).replace('T', ' ')}</td><td>${h.temperature_2m[i]}</td><td>${h.relative_humidity_2m[i]}</td>
    <td>${h.wind_speed_10m[i]} ${compass(h.wind_direction_10m[i])}</td><td>${h.precipitation_probability?.[i] ?? 'n/a'}</td><td>${h.rain[i]}</td></tr>`).join('');
  el.innerHTML = `
    <p class="small">${TYPE_TAG.model} Open-Meteo model for one point (27.717, 85.324; marked on map). <b>Not a station or street-level reading</b>; it does not resolve neighbourhood differences.</p>
    <div class="wx-card">
      <div class="wx-top"><span class="wx-big">${v(cur.temperature_2m, u.temperature_2m)}</span><span class="muted">feels like ${v(cur.apparent_temperature, u.apparent_temperature)} (model)</span></div>
      <div class="wx-grid">
        <span>Humidity <b>${v(cur.relative_humidity_2m, u.relative_humidity_2m)}</b></span>
        <span>Wind <b>${v(cur.wind_speed_10m, ' ' + u.wind_speed_10m)} ${compass(cur.wind_direction_10m)}</b></span>
        <span>Cloud <b>${v(cur.cloud_cover, u.cloud_cover)}</b></span>
        <span>Rain <b>${v(cur.rain, ' ' + u.rain)}</b></span>
      </div>
      <div class="small muted">Model time ${cur.time.replace('T', ' ')} NPT · fetched ${new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Kathmandu', hour: '2-digit', minute: '2-digit' })} NPT</div>
    </div>
    ${stormHtml}
    <p class="small"><b>Past 7 days</b> ${TYPE_TAG.model} (model/reanalysis, not station data): max ${fin(pastMax) ? pastMax.toFixed(1) : 'n/a'} °C, total precipitation ${pastRain.toFixed(1)} mm.</p>
    <div class="tbl-wrap"><table class="wx" aria-label="48 hour forecast, every 3 hours"><thead><tr><th>Time (NPT)</th><th>°C</th><th>RH %</th><th>Wind km/h</th><th>Rain %</th><th>Rain mm</th></tr></thead><tbody>${rows}</tbody></table></div>
    ${stationsHtml()}
    <p class="small">Source: <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo.com</a> (CC BY 4.0).</p>`;
  if (S.audience === 'home') renderList();
  if (S.selected) renderSelected();
}
const stationsHtml = () => `<div class="status na"><b>Observed station data (DHM / KMC): not connected.</b> DHM observations are available on request (dhm.gov.np/request-data); none are loaded in this prototype, so no measured values are shown.</div>`;

// ---------- About ----------
function renderAbout() {
  const m = S.meta, sample = S.gridMode === 'sample';
  const row = (k) => `<tr><td>${esc(m[k].label)}</td><td>${sample ? TYPE_TAG.sample : TYPE_TAG.satellite}</td><td>${esc(m[k].source)}</td><td>${esc(m[k].date)}</td><td>${esc(m[k].resolution)}</td><td>${esc(m[k].coverage)}</td></tr>`;
  const osmRow = S.osm.status === 'unavailable'
    ? `<tr><td>Localities, wards, green spaces, institutions</td><td>${TYPE_TAG.osm}</td><td colspan="4"><b>Unavailable</b> — ${esc(S.osm.why)}</td></tr>`
    : `<tr><td>Localities, wards, green spaces, institutions</td><td>${TYPE_TAG.osm}</td><td>OpenStreetMap via Overpass (${S.osm.status})</td><td>${esc(S.osm.date)}</td><td>vector</td><td>${S.places.length} places, ${S.spaces.length} green spaces, ${S.insts.length} institutions</td></tr>`;
  document.getElementById('about').innerHTML = `
    <p>KTM CoolMap is a prototype to <b>prioritise where to look</b> for shade and greening in central Kathmandu and Lalitpur. It does not measure heat exposure and has not been validated.</p>
    <h3>Layers</h3>
    <div class="tbl-wrap"><table class="meta"><thead><tr><th>Layer</th><th>Type</th><th>Source</th><th>Date</th><th>Resolution</th><th>Coverage</th></tr></thead><tbody>
      ${row('lst')}${row('ndvi')}${row('built_frac')}${osmRow}
      <tr><td>Weather</td><td>${TYPE_TAG.model}</td><td>Open-Meteo forecast API</td><td>live</td><td>one model point</td><td>city context only</td></tr>
      <tr><td>Station observations</td><td>${TYPE_TAG.observed}</td><td>DHM / KMC</td><td colspan="3"><b>Not connected</b></td></tr>
    </tbody></table></div>
    <p class="small">Display cells are ${GRID.cell_m} m. That suits the intended inputs (Landsat thermal 100 m native; Sentinel-2 and WorldCover 10 m) but does not make any input more accurate than its source. ${sample ? '<b>With sample data the cells show no real local differences.</b>' : ''}</p>
    <h3>Method</h3>
    <p><code>risk = 0.5·LST_norm + 0.3·built_frac + 0.2·(1 − NDVI_norm)</code><br>
    <code>opportunity = 0.5·risk + 0.3·(1 − NDVI_norm) + 0.2·open_space</code><br>
    open_space: 0 = none mapped (OSM loaded), 0.5 = mapped green space under 0.5 ha in total, 1 = ≥ 0.5 ha mapped (polygons touching the cell). If OSM is unavailable, open_space is unknown and opportunity becomes <code>(0.5·risk + 0.3·(1 − NDVI_norm)) / 0.8</code>, marked "partial".<br>
    <code>institution priority = 0.6·risk + 0.4·(1 − NDVI_norm)</code><br>
    LST and NDVI are normalised over valid cells only (2nd–98th percentile, clamped). Cells missing any required input are shown hatched and never ranked.</p>
    <p class="small">Locality names come only from OSM: the place boundary containing the cell centre, else a clearly nearest place point within 400 m, else "Unnamed area near …" (≤1.2 km), else "Area row_col". Wards and municipalities: OSM admin boundaries (levels 9 and 7) containing the cell centre.</p>
    <h3>Limitations</h3>
    <ul>
      <li>Surface temperature is not air temperature or human heat exposure.</li>
      <li>Clouds, acquisition time (Landsat ~10:30 local), resolution and missing pixels affect satellite layers.</li>
      <li>Weather is a model forecast for one point, not a measurement.</li>
      <li>OSM is incomplete; unmapped does not mean absent. "Garden" may include semi-private spaces.</li>
      <li>Weights are prototype choices, not calibrated. Rankings are a planning screen, not a validated heat map.</li>
      <li>Recommendations are general and preliminary.</li>
    </ul>
    <h3>Next steps</h3>
    <ul>
      <li>Replace sample grid with cloud-masked Landsat C2 L2 ST, Sentinel-2 NDVI and ESA WorldCover (see METHODOLOGY.md for the <code>data/grid.json</code> format).</li>
      <li>Request DHM station data to validate; review results with KMC and Lalitpur ward offices, schools, planners and foresters.</li>
      <li>Field measurements: air- and globe-temperature sensors and shade transects.</li>
      <li>Optional: Copernicus DEM (broad terrain only) and ICIMOD land-cover layers.</li>
    </ul>
    <p><a class="btn" href="?osm=live">Reload with live Overpass</a> <a class="btn" href="?osm=off">Test: OSM unavailable</a> <a class="btn" href="./">Default (snapshot)</a></p>`;
}

// ---------- Audience + tabs ----------
document.getElementById('audience').addEventListener('click', e => {
  const b = e.target.closest('button[data-aud]'); if (!b) return;
  S.audience = b.dataset.aud;
  document.querySelectorAll('#audience button').forEach(x => x.setAttribute('aria-checked', x === b));
  if (S.audience === 'schools') overlays['Schools & institutions (OSM)']?.addTo(map);
  renderList(); renderSelected();
  if (S.selected && map.hasLayer(selLayer)) map.closePopup();
});
document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => {
  document.querySelectorAll('.tabs button').forEach(x => x.setAttribute('aria-selected', x === b));
  document.querySelectorAll('.tab').forEach(x => x.hidden = x.id !== 'tab-' + b.dataset.tab);
});

// ---------- Boot ----------
(async function main() {
  S.cells = makeCells();
  await loadGrid(S.cells);
  const banner = document.getElementById('banner');
  if (S.gridMode === 'sample') banner.innerHTML = `<b>SAMPLE DATA</b> — heat, vegetation and built-up values are synthetic (generated ${SAMPLE_DATE}), not measured. The ${GRID.cell_m} m cells demonstrate the method only; they show no real local differences.`;
  else { banner.className = 'banner real'; banner.innerHTML = `<b>Satellite-derived layers</b> from data/grid.json — not validated; see About for sources, dates and coverage.`; }
  renderStatus();
  L.circleMarker([27.7172, 85.324], { radius: 5, color: '#1d4ed8', weight: 2, fillColor: '#fff', fillOpacity: 1 })
    .bindTooltip('Open-Meteo forecast point (modelled, city context only)').addTo(map);
  loadWeather();

  S.osm = await loadOsm();
  if (S.osm.data) {
    const gj = osmtogeojson(S.osm.data);
    attachOsm(gj);
    drawOsmOverlays();
    overlays['Ward boundaries (OSM)'].addData(gj.features.filter(f => f.properties.boundary === 'administrative' && f.properties.admin_level === '9'));
  }
  scoreAll();
  drawGrid();
  renderStatus(); renderAbout(); renderList(); renderSelected();
  document.getElementById('osm-note').innerHTML = S.osm.status === 'unavailable'
    ? `<span class="warn">OpenStreetMap data unavailable (${esc(S.osm.why)}).</span> Locality names fall back to grid ids; opportunity scores are partial (heat + vegetation only).`
    : `Locality names, wards, green spaces and institutions: © OpenStreetMap contributors (${S.osm.status}, ${esc(S.osm.date)}). Unmapped ≠ absent.`;
  selfcheck();
  window.ktm = S; // console inspection
})();
