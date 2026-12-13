/* KTM CoolMap — Site Planner.
   Rule-based, preliminary guidance from user-entered plot details plus the city map context (app.js globals: S, map, cellAt, …).
   It calculates NO sun path, shadows, airflow, indoor temperature, energy use or building performance. */
'use strict';

const $ = id => document.getElementById(id);
const FT = 0.3048;
const norm360 = b => ((b % 360) + 360) % 360;
const sector4 = b => ['N', 'E', 'S', 'W'][Math.round(norm360(b) / 90) % 4];
const EDGES = [['road', 0], ['right', 90], ['back', 180], ['left', 270]]; // offset from the road-facing bearing; left/right as seen facing the road
const EDGE_LABEL = { road: 'road edge', back: 'back edge', left: 'left side', right: 'right side' };
const NB_OPTS = [['', 'Not sure'], ['none', 'Open / nothing tall'], ['wall', 'Wall or fence'], ['trees', 'Trees'], ['low', 'Building, 1–2 floors'], ['tall', 'Building, 3+ floors']];
const NB_LABEL = Object.fromEntries(NB_OPTS);
const SRC = { user: ['user', 'YOUR ENTRY'], osm: ['osm', 'OSM'], model: ['mod', 'FORECAST MODEL'], sat: ['sat', 'SATELLITE'], sample: ['sample', 'SAMPLE'], rule: ['rule', 'GENERAL RULE'] };
const badge = k => `<span class="tag ${SRC[k][0]}">${SRC[k][1]}</span>`;

// Datasets the planner would use if connected. Status is computed from what is actually loaded.
const FUTURE = () => [
  ['Landsat C2 L2 land-surface temperature', S.gridMode === 'real' ? 'loaded from data/grid.json' : 'not connected — sample values shown'],
  ['Sentinel-2 vegetation (NDVI)', S.gridMode === 'real' ? 'loaded from data/grid.json' : 'not connected — sample values shown'],
  ['ESA WorldCover land cover', S.gridMode === 'real' ? 'loaded from data/grid.json' : 'not connected — sample values shown'],
  ['DHM / KMC station observations', 'not connected'],
  ['Official ward and locality boundaries', S.osm.status === 'unavailable' ? 'not available' : 'OSM boundaries used instead'],
  ['Verified building footprints and heights, tree canopy, street widths', 'not connected — neighbours and road width are your entries'],
  ['Local building rules and climate guidance', 'not connected — check with the municipality'],
];

const Planner = window.Planner = { picking: false, site: null, marker: null, units: 'm', open: openPlanner };

// ---------- Form reading & validation (invalid → null, never 0) ----------
function readLen(id, loM, hiM, units) {
  const raw = $(id).value.trim(), err = $(id + '-err'), k = units === 'ft' ? FT : 1;
  if (raw === '') { err.textContent = ''; return null; }
  const m = Number(raw) * k;
  if (!fin(m) || m < loM || m > hiM) {
    err.textContent = `Expected ${+(loM / k).toFixed(1)}–${+(hiM / k).toFixed(0)} ${units}; ignored.`;
    return null;
  }
  err.textContent = m < 3 && hiM > 100 ? 'Very small — please check.' : '';
  return m;
}
function readInt(id, lo, hi) {
  const raw = $(id).value.trim(), err = $(id + '-err');
  if (raw === '') { err.textContent = ''; return null; }
  const v = Number(raw);
  if (!Number.isInteger(v) || v < lo || v > hi) { err.textContent = `Whole number ${lo}–${hi}; ignored.`; return null; }
  err.textContent = ''; return v;
}
function readForm() {
  const units = $('pl-units').value;
  const f = {
    use: $('pl-use').value, units,
    w: readLen('pl-w', 1, 500, units), d: readLen('pl-d', 1, 500, units),
    edge: $('pl-edge').value, bearing: readInt('pl-bearing', 0, 359), northOk: $('pl-north').checked,
    roadW: readLen('pl-roadw', 1, 60, units), floors: readInt('pl-floors', 1, 40), height: readLen('pl-height', 2, 150, units),
    onsite: $('pl-onsite').value,
    nb: Object.fromEntries(EDGES.map(([k]) => [k, $('pl-nb-' + k).value])),
    prio: [...document.querySelectorAll('input[name="pl-prio"]:checked')].map(x => x.value),
    notes: $('pl-notes').value.trim(),
  };
  // Floors win; height converts at ~3 m/floor (general rule, flagged in the report).
  f.levels = f.floors ?? (fin(f.height) ? Math.max(1, Math.round(f.height / 3)) : null);
  f.levelsFromHeight = f.floors === null && f.levels !== null;
  return f;
}
const fmtLen = (m, f) => f.units === 'ft' ? `${(m / FT).toFixed(0)} ft (≈${m.toFixed(1)} m)` : `${+m.toFixed(1)} m`;
const facings = f => Object.fromEntries(EDGES.map(([k, off]) => [k, norm360(f.bearing + off)]));
function longWalls(f) { // edges that are the long walls, or null if unknown/square
  if (!fin(f.w) || !fin(f.d) || !f.edge) return null;
  const along = f.edge === 'width' ? f.w : f.d, side = f.edge === 'width' ? f.d : f.w;
  if (along >= side * 1.15) return ['road', 'back'];
  if (side >= along * 1.15) return ['left', 'right'];
  return null;
}

// ---------- Local context from the city map ----------
function context() {
  const ctx = { items: [], cell: null, green: null, gtype: S.gridMode === 'sample' ? 'sample' : 'sat' };
  const add = (src, text, why) => ctx.items.push({ src, text, why });
  const site = Planner.site;
  if (!site) { add(['rule'], 'No site chosen, so no local map context. Choose a site above to add it.'); return ctx; }
  const c = ctx.cell = cellAt(site.lat, site.lon);
  if (!c) add(['rule'], 'This site is outside the 300 m detail grid (central Kathmandu/Lalitpur), so no heat or vegetation layer or locality name is available here.');
  else {
    if (S.osm.status === 'unavailable') add(['osm'], 'Locality, ward and municipality unavailable (OSM not loaded).');
    else add(['osm'], `<b>${esc(c.loc.name)}</b> · ${esc(locLine(c)) || 'ward unavailable'}`, `Name: ${esc(c.loc.note || '')}. Ward/municipality: OSM admin boundary containing the 300 m cell centre.`);
    const m = S.meta, missing = ['lst', 'ndvi', 'built_frac'].filter(k => !fin(c[k])).map(k => m[k].label);
    const dates = `${esc(m.lst.source)}, ${esc(m.lst.date)}; NDVI ${esc(m.ndvi.date)}; built-up ${esc(m.built_frac.date)}`;
    if (complete(c)) add([ctx.gtype], `Surrounding 300 m cell: heat-risk estimate <b>${classOf(c.risk)}</b> (${pct(c.risk)}/100); surface temperature ${c.lst.toFixed(1)} °C, vegetation NDVI ${c.ndvi.toFixed(2)}, built-up ${c.built_frac.toFixed(2)}.`,
      `${S.gridMode === 'sample' ? '<b>SAMPLE values — not real conditions.</b> ' : ''}Area average, not your plot; surface temperature ≠ air temperature. Source: ${dates}.`);
    else add([ctx.gtype], `Heat estimate unavailable for this cell: missing ${missing.join(', ')}.${fin(c.ndvi) ? ` Vegetation NDVI ${c.ndvi.toFixed(2)}.` : ''}`, `No value is substituted for missing data. Source: ${dates}.`);
  }
  if (S.osm.status === 'unavailable') add(['osm'], 'Mapped green-space data unavailable (OSM not loaded) — nearby parks cannot be listed.');
  else {
    ctx.green = S.spaces.filter(s => s.kind !== 'grass area' || s.area >= 2000)
      .map(s => ({ s, d: distM(site.lat, site.lon, s.lat, s.lon) })).filter(x => x.d <= 500).sort((a, b) => a.d - b.d).slice(0, 3);
    add(['osm'], ctx.green.length
      ? `Mapped green space within 500 m: ${ctx.green.map(x => `${esc(x.s.name || 'unnamed ' + x.s.kind)} (~${Math.round(x.d / 10) * 10} m)`).join('; ')}.`
      : 'No public green space mapped within 500 m. OSM may be incomplete — this does not mean none exist.', `OSM ${S.osm.status} ${esc(S.osm.date)}; distances to feature centres.`);
  }
  add(['rule'], 'No weather-station observations are connected (DHM / KMC), so no measured local temperature is shown.');
  return ctx;
}

// ---------- Guidance rules ----------
function guidance(f, ctx) {
  const G = { 'Building placement': [], Shading: [], Planting: [], 'Openings and airflow': [], 'Outdoor areas': [] };
  const add = (sec, src, text, why) => G[sec].push({ src, text, why });
  const balanced = !f.prio.length, pr = new Set(balanced ? ['shade', 'winter', 'vent', 'outdoor'] : f.prio);
  const orient = fin(f.bearing) && f.northOk;
  const F = orient ? facings(f) : null;
  const by = sec => EDGES.find(([k]) => sector4(F[k]) === sec)[0];
  const en = k => `<b>${EDGE_LABEL[k]}</b> (faces ${compass(F[k])})`;
  const built = k => ['low', 'tall'].includes(f.nb[k]);
  const sun = 'Sun path at Kathmandu (~27.7° N): high in summer, low in the southern sky in winter, low and hot from the west on summer afternoons.';

  // Placement
  if (orient) {
    const sE = by('S'), nE = by('N'), eE = by('E');
    if (Math.abs((F.road % 90) - 45) < 15) { // edges face roughly NE/SE/SW/NW: the S/W split below is a coin-flip
      const southish = EDGES.map(e => e[0]).filter(k => F[k] > 90 && F[k] < 270), westish = EDGES.map(e => e[0]).filter(k => F[k] > 180);
      add('Building placement', ['user', 'rule'], `Your plot sits diagonally to north: the ${southish.map(en).join(' and ')} share the winter sun, and the ${westish.map(en).join(' and ')} share the hot afternoon sun. Treat the suggestions below as applying to both edges of each pair.`, 'Each edge faces between two compass directions, so it gets a mix of their sun.');
    }
    if (pr.has('winter')) {
      add('Building placement', ['user', 'rule'], `Keep open space (yard, garden or terrace) on the ${en(sE)} and set the building toward the ${en(nE)}.`,
        `${sun} Open ground on the south side lets winter sun reach the yard and building.` +
        (f.nb[sE] === 'tall' ? ' <b>You noted a 3+ floor building beyond this edge — it may block low winter sun;</b> upper floors or a roof terrace may get more.' : f.nb[sE] === 'low' ? ' A 1–2 floor neighbour beyond this edge may shade the ground floor in winter.' : ''));
      if (sE === 'road') add('Building placement', ['user', 'rule'], 'Your road edge faces roughly south: a front setback can double as a sunny yard.', 'Setbacks from the road are often required anyway; on the south they receive winter sun. Check the actual setback rule.');
    } else if (pr.has('shade') || pr.has('outdoor')) {
      add('Building placement', ['user', 'rule'], `Let the building shade your outdoor space: put sitting areas on its ${en(eE)} or ${en(nE)}.`, 'Those sides are in the building\'s own shadow during hot afternoons.');
    }
    const lw = longWalls(f);
    if (lw) {
      const faces = lw.map(k => compass(F[k])).join(' and ');
      if (lw.some(k => sector4(F[k]) === 'E' || sector4(F[k]) === 'W'))
        add('Building placement', ['user', 'rule'], `The plot's longer walls face ${faces}. Keep windows on the west-facing long wall modest and shaded; stairs, storage or bathrooms can go there if the layout allows.`, 'Low east and west sun is hard to block with overhangs, and west sun arrives in the hottest part of the day.');
      else add('Building placement', ['user', 'rule'], `The plot's longer walls face ${faces}, which makes seasonal sun easier to manage.`, 'South-facing walls can take winter sun under an overhang; north-facing walls get steady daylight with little direct sun. Other layouts can work with good shading.');
    }
  } else {
    add('Building placement', ['rule'], 'Whichever side faces south gets the most winter sun; whichever faces west gets the strongest afternoon sun. Keep open space on the sunny side if winter sun matters, and limit glass on the west.',
      `${sun} ${fin(f.bearing) ? 'Tick the north confirmation to apply this to your plot edges.' : 'Set the road direction and confirm north to apply this to your plot edges.'}`);
  }
  if (f.levels >= 3) add('Building placement', ['user', 'rule'], `With about ${f.levels} floors${f.levelsFromHeight ? ' (estimated from height at ~3 m per floor)' : ''}, consider the shadow your building casts on neighbours to its north, and theirs on you.`, 'Taller buildings cast long shadows in winter when the sun is low.');

  // Shading
  if (orient) {
    const sE = by('S'), wE = by('W'), eE = by('E');
    if (pr.has('shade')) add('Shading', ['user', 'rule'], `Shade the ${en(wE)} with trees, climbers on a trellis, vertical fins or screens, and keep its windows smaller.`,
      'Afternoon sun from the west is low and hot in the pre-monsoon months; horizontal overhangs do little against low sun.' + (built(wE) ? ' You noted a building beyond this edge — it may already shade it in the afternoon; check before adding shading.' : ''));
    add('Shading', ['user', 'rule'], `Use horizontal overhangs or eaves over windows on the ${en(sE)}${pr.has('winter') && !pr.has('shade') ? ', kept shallow enough to let winter sun in' : pr.has('shade') && !pr.has('winter') ? ', deeper if summer shade matters most' : ', sized to block high summer sun but admit low winter sun'}.`,
      'The high midday summer sun is blocked by an overhang; the low winter sun passes under it. The right depth depends on window height — check with a sun-path tool or a local designer.');
    add('Shading', ['user', 'rule'], `The ${en(eE)} gets morning sun, which is usually milder; light shading or deciduous planting is often enough.`, 'Morning sun arrives before the hottest part of the day.');
  } else add('Shading', ['rule'], 'Shade west-facing walls and windows with vertical shading or trees, and use overhangs over south-facing windows.', `${sun} Low west sun needs vertical shading; high summer sun from the south is blocked by overhangs.`);
  add('Shading', ['rule'], 'Use a light-coloured, shaded or planted roof, and shade any roof terrace.', `The roof receives the most sun of any surface${f.levels >= 2 ? '; the top floor feels this most' : ''}. Check roof loads with an engineer before adding soil or planters.`);
  if (fin(f.roadW)) add('Shading', ['user', 'rule'],
    f.roadW < 4 ? `Narrow road (${fmtLen(f.roadW, f)}): buildings across it may shade your road edge for much of the day.`
      : f.roadW >= 8 ? `Wide road (${fmtLen(f.roadW, f)}): your road edge is more exposed to sun, dust and noise; street-side trees or screens can help.`
        : `Road width ${fmtLen(f.roadW, f)}: moderate exposure; check on site how long the road edge stays sunny.`,
    'Street width changes how much the buildings opposite shade the road edge. Not calculated here.');

  // Planting
  const area = fin(f.w) && fin(f.d) ? f.w * f.d : null;
  const wSide = orient ? ` — on the ${en(by('W'))} it intercepts hot afternoon sun` : ' — west and south-west sides intercept hot afternoon sun';
  if (area === null) add('Planting', ['rule'], `Plant shade on the west or south-west side if space allows; use climbers or planters where space is tight.`, 'Plot size not entered, so tree space cannot be judged.');
  else if (area < 80) add('Planting', ['user', 'rule'], `Small plot (~${Math.round(area)} m²): climbers, potted plants or terrace planters may suit better than large trees.`, 'Large trees need space for roots and crowns away from walls and foundations.');
  else if (area < 300) add('Planting', ['user', 'rule'], `Plot of ~${Math.round(area)} m²: room for small trees or large shrubs${wSide}. Keep trunks well away from walls and foundations.`, 'Safe distance depends on the species; roots can damage foundations and drains.');
  else add('Planting', ['user', 'rule'], `Plot of ~${Math.round(area)} m²: room for shade trees${wSide}.`, 'Trees give the most cooling where they shade walls, windows and paving at the hottest times.');
  if (pr.has('winter')) add('Planting', ['rule'], 'Prefer deciduous trees (leafless in winter) on the south side; avoid dense evergreens there.', 'Deciduous trees shade in summer and let winter sun through.');
  if (['trees', 'both'].includes(f.onsite)) add('Planting', ['user', 'rule'], 'You noted existing trees: keep healthy mature trees where possible.', 'Mature trees shade immediately; replacements take years.');
  add('Planting', ['rule'], 'Choose locally suited species — ask a local nursery, forester or the municipality.', 'Suitability depends on soil, water, space and maintenance.');

  // Openings and airflow
  if (pr.has('vent')) add('Openings and airflow', ['rule'], 'Give main rooms openings on two different walls, ideally opposite each other.', 'Cross-ventilation needs an inlet and an outlet; one window alone moves little air.');
  const builtEdges = EDGES.map(e => e[0]).filter(built), freeEdges = EDGES.map(e => e[0]).filter(k => ['none', 'wall', 'trees'].includes(f.nb[k]));
  if (builtEdges.length) add('Openings and airflow', ['user', 'rule'], `You noted buildings beyond the ${builtEdges.map(k => EDGE_LABEL[k]).join(', ')}: openings there may get little breeze or daylight${freeEdges.length ? `; the ${freeEdges.map(k => EDGE_LABEL[k]).join(', ')} may suit main openings better` : ''}.`, 'Close neighbours reduce daylight and air movement at that wall.');
  if (fin(f.w) && fin(f.d) && (Math.max(f.w, f.d) / Math.min(f.w, f.d) >= 2.5 || Math.min(f.w, f.d) < 6))
    add('Openings and airflow', ['user', 'rule'], 'Deep or narrow plot: a light well, small courtyard or a stair core open at the top can bring light and air into the middle.', `Your plot is ${fmtLen(f.w, f)} × ${fmtLen(f.d, f)}; rooms far from outer walls get little light or air otherwise.`);
  if (f.levels >= 2) add('Openings and airflow', ['rule'], 'A stair or light well that opens high up can let warm air escape (stack effect).', 'Warm air rises. The effect depends on detailed design and is not calculated here.');
  add('Openings and airflow', ['rule'], 'Openings on the road edge bring air but also dust and noise; screens, planting or higher windows can help.', 'Busy Kathmandu streets can be dusty and noisy.');
  if (S.wx.status === 'ok') add('Openings and airflow', ['model'], `Modelled wind at ${esc(S.wx.time)}: from ${esc(S.wx.wind)}.`, 'One forecast moment for one city point — <b>not a year-round prevailing-wind study</b>. Local breezes depend on terrain and neighbouring buildings; observe them on site across seasons before fixing window positions.');
  else add('Openings and airflow', ['rule'], 'Wind forecast unavailable. Observe breezes on site at different times and seasons.', 'No wind data is assumed.');

  // Outdoor areas
  if (f.use === 'school' || f.use === 'institution') {
    add('Outdoor areas', ['user', 'rule'], 'Shade outdoor waiting, assembly and play areas — trees, shade sails or pergolas — especially those used around midday and early afternoon.', 'Children and visitors spend long periods outdoors at the hottest times.');
    add('Outdoor areas', ['user', 'rule'], 'Prioritise exposed paved courtyards: shade them or replace some paving with planting.', 'Unshaded paving heats up strongly and radiates heat back.');
    add('Outdoor areas', ['rule'], 'Provide drinking water near shaded areas.', 'General heat-safety practice.');
  } else add('Outdoor areas', orient ? ['user', 'rule'] : ['rule'],
    orient ? `Plan a sitting area on the building's ${en(by('E'))} for summer afternoons${pr.has('winter') ? ` and one on the ${en(by('S'))} for winter sun` : ''}.` : 'Plan one outdoor spot shaded on summer afternoons and one that gets winter sun.',
    'Different seasons call for different outdoor spots.');
  if (pr.has('outdoor')) add('Outdoor areas', ['rule'], 'Use permeable or planted ground instead of hard paving where possible.', 'Planted and permeable surfaces stay cooler than paving and help drainage in the monsoon.');
  if (ctx.green?.length) add('Outdoor areas', ['osm'], `Nearby mapped green space: ${esc(ctx.green[0].s.name || 'unnamed ' + ctx.green[0].s.kind)} (~${Math.round(ctx.green[0].d / 10) * 10} m).`, 'Shared public space can complement limited plot space; check actual access and shade.');
  return G;
}

function tradeoffs(f) {
  const pr = new Set(f.prio);
  const T = [
    [['rule'], 'Summer shade vs winter sun', `Heavy shading on the south side (deep overhangs, evergreen trees) keeps summer heat out but also blocks winter sun, and Kathmandu winters are cool. ${pr.has('shade') && pr.has('winter') ? 'You chose both: deciduous trees and carefully sized overhangs are the usual compromise.' : pr.has('shade') ? 'You prioritised summer shade — check you are not losing winter sun you would miss.' : pr.has('winter') ? 'You prioritised winter sun — make sure west windows still get summer shade.' : 'With balanced priorities, aim for seasonal shading (deciduous trees, sized overhangs).'}`],
    [['rule'], 'Airflow vs dust, noise and privacy', 'Large openings toward the road help airflow but bring dust, noise and less privacy.'],
    [['rule'], 'West windows: light and views vs afternoon heat', 'Bigger west windows bring evening light and views but also the hottest sun of the day.'],
    [['rule'], 'Trees vs foundations, utilities and rooftop solar', 'Trees too close to walls, pipes, overhead lines or solar panels can cause damage or unwanted shade later.'],
  ];
  if (f.levels >= 3 || Object.values(f.nb).includes('tall')) T.push([['user', 'rule'], 'Height vs neighbours\' sun', 'Taller buildings shade plots to their north, especially in winter — yours on neighbours and theirs on you.']);
  return T;
}

function verifyList(f) {
  return [
    !f.northOk && '<b>Check true north</b> with a phone compass (away from metal) and re-enter the road bearing.',
    'Confirm plot dimensions and boundaries from official documents or a survey.',
    'Watch where the sun falls on each edge in the morning, around midday and late afternoon — ideally in both the hot season and winter.',
    'Note neighbouring building heights, distances and any planned construction.',
    'Notice breezes at different times of day and in different seasons; wind was not measured here.',
    'Check existing trees (species, health, roots near foundations) and overhead lines or pipes before planting.',
    'Check drainage and monsoon waterlogging.',
    'Ask the municipality about setbacks, ground coverage, height limits and road right-of-way, and follow the National Building Code, including seismic requirements.',
    'Consult a qualified local architect or engineer before construction.',
  ].filter(Boolean);
}

function missingInputs(f) {
  const m = [];
  if (!Planner.site) m.push(['Site location', 'adds local heat, vegetation and green-space context']);
  if (!fin(f.w) || !fin(f.d)) m.push(['Plot width and depth', 'tree space and plot-shape advice']);
  if (!f.edge) m.push(['Which edge faces the road', 'which walls are the long walls']);
  if (!fin(f.bearing)) m.push(['Road direction (bearing)', 'which edges get south and west sun']);
  else if (!f.northOk) m.push(['North confirmation', 'edge-specific sun advice is withheld until north is confirmed']);
  if (f.levels === null) m.push(['Floors or height', 'roof, stack-ventilation and neighbour-shadow notes']);
  if (Object.values(f.nb).some(v => v === '')) m.push(['What is beyond each edge', 'shading and ventilation by edge']);
  return m;
}

// ---------- Rendering ----------
const li = it => `<li>${it.src.map(badge).join(' ')} ${it.text}${it.why ? `<span class="why">Why: ${it.why}</span>` : ''}</li>`;

function siteItems(f) {
  const s = Planner.site, U = [];
  const add = (label, val, src = ['user']) => U.push({ src, text: `${label}: ${val ?? '<i>not entered</i>'}` });
  if (s) U.push({ src: s.how === 'search' ? ['osm', 'user'] : ['user'], text: `Location: ${s.lat.toFixed(5)}, ${s.lon.toFixed(5)} — ${s.how === 'search' ? `centre of mapped feature “${esc(s.label)}”, adjusted by you if you moved the pin` : s.how === 'selected' ? `from the selected area${s.label ? ` (${esc(s.label)})` : ''}` : 'your map click'}` });
  else U.push({ src: ['user'], text: 'Location: <i>not chosen</i>' });
  add('Intended use', { home: 'Home', school: 'School', institution: 'Institution', other: 'Other' }[f.use]);
  add('Plot', fin(f.w) && fin(f.d) ? `${fmtLen(f.w, f)} wide × ${fmtLen(f.d, f)} deep (≈${Math.round(f.w * f.d)} m²)` : null);
  add('Road-facing edge', f.edge ? (f.edge === 'width' ? 'a width edge' : 'a depth edge') : null);
  add('Toward the road', fin(f.bearing) ? `${f.bearing}° (${compass(f.bearing)})${f.northOk ? ', north confirmed' : ' — <b>north not confirmed</b>'}` : null);
  add('Road width', fin(f.roadW) ? fmtLen(f.roadW, f) : null);
  add('Height', f.levels !== null ? `${f.floors !== null ? `${f.floors} floor(s)` : ''}${fin(f.height) ? `${f.floors !== null ? ', ' : ''}${fmtLen(f.height, f)}` : ''}` : null);
  add('On the plot now', f.onsite ? $('pl-onsite').selectedOptions[0].text : null);
  add('Beyond the edges', EDGES.map(([k]) => `${EDGE_LABEL[k]}: ${f.nb[k] ? NB_LABEL[f.nb[k]].toLowerCase() : 'not sure'}`).join('; '));
  add('Priorities', f.prio.length ? f.prio.map(p => ({ shade: 'summer shade', winter: 'winter sunlight', vent: 'cross-ventilation', outdoor: 'outdoor comfort' }[p])).join(', ') : 'balanced (none ticked)');
  if (f.notes) add('Notes', esc(f.notes));
  return U;
}

function renderReport() {
  const f = readForm(), ctx = context(), miss = missingInputs(f);
  const lvl = miss.length <= 1 ? 'Detailed' : miss.length <= 3 ? 'Partial' : 'General';
  $('pl-missing').innerHTML = miss.length
    ? `<div class="pl-missing"><b>Guidance detail: ${lvl}.</b> Adding these would make it more specific:<ul>${miss.map(([a, b]) => `<li><b>${a}</b> — ${b}</li>`).join('')}</ul></div>`
    : '<div class="pl-missing ok"><b>Guidance detail: Detailed</b> (all plot fields entered — still preliminary).</div>';
  const G = guidance(f, ctx);
  $('pl-report').innerHTML = `
    <header class="rp-head"><h3>Preliminary planning guidance</h3><span class="lvl lvl-${lvl.toLowerCase()}">${lvl}</span></header>
    <p class="rp-disc"><b>Not an architectural, structural, engineering, code-compliance or safety assessment.</b> Check local rules with the municipality and consult a qualified local architect or engineer before construction.</p>
    ${S.gridMode === 'sample' ? '<p class="rp-sample"><b>Surrounding heat and vegetation layers are SAMPLE data</b> — synthetic values, not real conditions. Local-context figures below only demonstrate the method.</p>' : ''}
    <p class="rp-legend small">Labels: ${['user', 'osm', 'model', 'sat', 'sample', 'rule'].map(badge).join(' ')}</p>
    <section><h4>Site</h4><ul>${siteItems(f).map(li).join('')}</ul></section>
    <section><h4>Local context</h4><ul>${ctx.items.map(li).join('')}</ul></section>
    <section><h4>Guidance</h4>${Object.entries(G).filter(([, v]) => v.length).map(([h, v]) => `<h5>${h}</h5><ul>${v.map(li).join('')}</ul>`).join('')}</section>
    <section><h4>Trade-offs</h4><ul>${tradeoffs(f).map(([src, h, t]) => li({ src, text: `<b>${h}.</b> ${t}` })).join('')}</ul></section>
    <section><h4>Verify on site</h4><ol class="verify">${verifyList(f).map(x => `<li>${x}</li>`).join('')}</ol></section>
    <details class="rp-more"><summary>What this does not calculate, and data not yet connected</summary>
      <p class="small">Not calculated: sun-path or shadow geometry, airflow, indoor temperature, energy use or savings, building performance. Advice comes from general rules applied to your entries.</p>
      <ul class="small">${FUTURE().map(([a, b]) => `<li><b>${a}</b>: ${b}</li>`).join('')}</ul></details>
    <p class="disclaimer">${DISCLAIMER}</p>`;
}

// ---------- Compass widget ----------
function drawCompass(b) {
  const svg = $('pl-compass');
  const ticks = Array.from({ length: 36 }, (_, i) => { const a = i * 10 * Math.PI / 180, r1 = i % 9 === 0 ? 44 : 48; return `<line x1="${60 + r1 * Math.sin(a)}" y1="${60 - r1 * Math.cos(a)}" x2="${60 + 52 * Math.sin(a)}" y2="${60 - 52 * Math.cos(a)}" />`; }).join('');
  let arrow = '<text x="60" y="64" class="c-unset">not set</text>';
  if (fin(b)) {
    const a = b * Math.PI / 180, tx = 60 + 40 * Math.sin(a), ty = 60 - 40 * Math.cos(a);
    arrow = `<g transform="rotate(${b} 60 60)"><line x1="60" y1="60" x2="60" y2="24" class="c-arrow"/><polygon points="60,14 53,27 67,27" class="c-head"/></g>
      <circle cx="60" cy="60" r="4" class="c-hub"/><text x="${tx}" y="${ty + 3}" class="c-road">${b}°</text>`;
  }
  svg.innerHTML = `<circle cx="60" cy="60" r="54" class="c-ring"/><g class="c-ticks">${ticks}</g>
    <text x="60" y="13" class="c-n">N</text><text x="111" y="64" class="c-l">E</text><text x="60" y="114" class="c-l">S</text><text x="9" y="64" class="c-l">W</text>${arrow}`;
  svg.setAttribute('aria-valuenow', fin(b) ? b : '');
  svg.setAttribute('aria-valuetext', fin(b) ? `${b} degrees, ${compass(b)}` : 'not set');
  document.querySelectorAll('.pl-dirs button').forEach(x => x.setAttribute('aria-pressed', fin(b) && +x.dataset.b === b));
}
function setBearing(b) { $('pl-bearing').value = b === null ? '' : norm360(Math.round(b)); update(); }

// ---------- Plot sketch (north up) ----------
function drawSketch(f) {
  const cx = 130, cy = 122, hasDims = fin(f.w) && fin(f.d), alongW = f.edge !== 'depth';
  const L = hasDims ? (alongW ? f.w : f.d) : 1, D = hasDims ? (alongW ? f.d : f.w) : 1;
  const k = 100 / Math.max(L, D), pw = L * k, ph = D * k, x0 = cx - pw / 2, y0 = cy - ph / 2, yb = y0 + ph;
  const rot = fin(f.bearing) ? f.bearing - 180 : 0; // local frame: road edge at the bottom (bearing 180)
  const roadH = fin(f.roadW) ? clamp(f.roadW * k, 6, 34) : 12;
  const R = (x, y) => { const a = rot * Math.PI / 180, dx = x - cx, dy = y - cy; return [cx + dx * Math.cos(a) - dy * Math.sin(a), cy + dx * Math.sin(a) + dy * Math.cos(a)]; };
  const nbShape = (t, x, y, w, h, vertical) => {
    if (!t || t === 'none') return '';
    if (t === 'trees') return Array.from({ length: 3 }, (_, i) => { const p = (i + 0.5) / 3; return `<circle cx="${vertical ? x + 5 : x + w * p}" cy="${vertical ? y + h * p : y + 5}" r="5" class="sk-tree"/>`; }).join('');
    const th = t === 'wall' ? 3 : t === 'low' ? 8 : 13;
    return `<rect x="${vertical ? x : x}" y="${y}" width="${vertical ? th : w}" height="${vertical ? h : th}" class="sk-${t}"/>`;
  };
  const roadBottom = yb + 4 + roadH;
  const g = `<g transform="rotate(${rot} ${cx} ${cy})">
      <rect x="${x0 - 22}" y="${yb + 4}" width="${pw + 44}" height="${roadH}" class="sk-road${fin(f.roadW) ? '' : ' unknown'}"/>
      <rect x="${x0}" y="${y0}" width="${pw}" height="${ph}" class="sk-plot${hasDims ? '' : ' unknown'}"/>
      <line x1="${x0}" y1="${yb}" x2="${x0 + pw}" y2="${yb}" class="sk-front"/>
      ${nbShape(f.nb.road, x0, roadBottom + 3, pw)}${nbShape(f.nb.back, x0, y0 - (f.nb.back === 'tall' ? 17 : f.nb.back === 'low' ? 12 : 7) - 4, pw)}
      ${nbShape(f.nb.left, x0 + pw + 4, y0, 0, ph, true)}${nbShape(f.nb.right, x0 - (f.nb.right === 'tall' ? 17 : f.nb.right === 'low' ? 12 : 7), y0, 0, ph, true)}
    </g>`;
  const lab = (x, y, t, cls = 'sk-lbl') => { const [a, b] = R(x, y); return `<text x="${a.toFixed(1)}" y="${b.toFixed(1)}" class="${cls}">${t}</text>`; };
  const face = key => fin(f.bearing) ? ` · ${compass(norm360(f.bearing + EDGES.find(e => e[0] === key)[1]))}` : '';
  const dimTxt = v => hasDims ? (f.units === 'ft' ? `${(v / FT).toFixed(0)} ft` : `${+v.toFixed(1)} m`) : '';
  const notes = [!hasDims && 'size not entered — square shown', hasDims && !f.edge && 'road side assumed on width edge', !fin(f.bearing) && 'road direction not set — not oriented', fin(f.bearing) && !f.northOk && 'north not confirmed'].filter(Boolean);
  $('pl-svg').innerHTML = `${g}
    ${lab(cx, roadBottom + 22 + (['low', 'tall'].includes(f.nb.road) ? 12 : 0), `Road${face('road')}${fin(f.roadW) ? ' · ' + dimTxt(f.roadW) : ''}`, 'sk-lbl road')}
    ${lab(cx, y0 - 32, `Back${face('back')}`)}${lab(x0 + pw + 40, cy, `Left${face('left')}`)}${lab(x0 - 40, cy, `Right${face('right')}`)}
    ${hasDims ? lab(cx, yb - 7, dimTxt(L), 'sk-dim') + lab(x0 + 16, cy, dimTxt(D), 'sk-dim') : ''}
    <g class="sk-north"><line x1="18" y1="36" x2="18" y2="12"/><polygon points="18,6 13,16 23,16"/><text x="18" y="48">${f.northOk ? 'N' : 'N?'}</text></g>
    ${notes.map((n, i) => `<text x="130" y="${250 - i * 12}" class="sk-note">${n}</text>`).join('')}`;
  $('pl-svg').setAttribute('aria-label', `Plot sketch: ${hasDims ? `${dimTxt(L)} along the road by ${dimTxt(D)} deep` : 'size not entered'}; ${fin(f.bearing) ? `road toward ${compass(f.bearing)}` : 'road direction not set'}.`);
}

// ---------- Site selection ----------
function setSite(s) {
  Planner.site = s;
  if (!Planner.marker) {
    Planner.marker = L.marker([s.lat, s.lon], { draggable: true, title: 'Planned site — drag to adjust', alt: 'Planned site',
      icon: L.divIcon({ className: 'plot-pin', html: '<span></span>', iconSize: [26, 26], iconAnchor: [13, 26] }) }).addTo(map);
    Planner.marker.on('dragend', () => { const ll = Planner.marker.getLatLng(); setSite({ ...Planner.site, lat: ll.lat, lon: ll.lng, how: Planner.site.how === 'search' ? 'search' : 'map' }); });
  } else Planner.marker.setLatLng([s.lat, s.lon]);
  stopPicking();
  renderSite(); update();
}
function clearSite() {
  Planner.site = null; Planner.marker?.remove(); Planner.marker = null;
  renderSite(); update();
}
function renderSite() {
  const s = Planner.site, el = $('pl-site');
  $('plan-btn').firstChild.textContent = s ? 'Resume site plan ' : 'Plan a site ';
  if (!s) { el.innerHTML = '<p class="small muted">No site chosen yet — guidance stays general.</p>'; return; }
  const c = cellAt(s.lat, s.lon);
  el.innerHTML = `<div class="pl-chosen"><span class="pin-dot" aria-hidden="true"></span><div><b>${esc(s.label || c?.loc.name || 'Chosen point')}</b>
    <div class="small muted">${s.lat.toFixed(5)}, ${s.lon.toFixed(5)} · ${s.how === 'search' ? 'search result (mapped feature centre) — drag the pin to your exact plot' : s.how === 'selected' ? 'from selected area — drag the pin to your exact plot' : 'your map click — drag the pin to adjust'}${c ? '' : ' · outside detail grid'}</div></div></div>
    <div class="pl-row"><button type="button" class="btn-ghost" id="pl-move">Move (click map)</button><button type="button" class="btn-ghost" id="pl-zoom">Zoom to site</button><button type="button" class="btn-ghost" id="pl-clear">Clear site</button></div>`;
  $('pl-move').onclick = startPicking;
  $('pl-zoom').onclick = () => map.flyTo([s.lat, s.lon], 17, { duration: 0.6 });
  $('pl-clear').onclick = clearSite;
}
function startPicking() {
  Planner.picking = true;
  map.getContainer().classList.add('picking');
  $('pl-pick').textContent = 'Now click your plot on the map… (Esc to cancel)';
  $('pl-pick').setAttribute('aria-pressed', 'true');
  if (matchMedia('(max-width: 900px)').matches) map.getContainer().scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function stopPicking() {
  Planner.picking = false;
  map.getContainer().classList.remove('picking');
  $('pl-pick').textContent = 'Click a location on the map';
  $('pl-pick').setAttribute('aria-pressed', 'false');
}
map.on('click', e => { if (Planner.picking) { setSite({ lat: e.latlng.lat, lon: e.latlng.lng, how: 'map' }); map.closePopup(); } });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && Planner.picking) stopPicking(); });

// Search: only names present in the loaded OSM data. No geocoder, no invented results.
let searchIdx = null;
function getIndex() {
  if (S.osm.status === 'unavailable' || S.osm.status === 'loading') return null;
  if (searchIdx) return searchIdx;
  const seen = new Set(); searchIdx = [];
  const push = (name, kind, lat, lon) => { const key = name + '|' + kind; if (name && !seen.has(key)) { seen.add(key); searchIdx.push({ name, kind, lat, lon, lc: name.toLowerCase() }); } };
  S.places.forEach(p => push(p.name, p.place, p.lat, p.lon));
  S.insts.forEach(i => push(i.name, i.kind, i.lat, i.lon));
  S.spaces.forEach(s => push(s.name, s.kind, s.lat, s.lon));
  return searchIdx;
}
function searchNote() {
  const idx = getIndex(), q = $('pl-q');
  q.disabled = !idx;
  $('pl-search-note').innerHTML = idx
    ? `Searches ${idx.length} named OSM places, schools/institutions and green spaces (${S.osm.status} ${esc(S.osm.date)}). Street addresses and house numbers are not in this data — use the map for an exact plot.`
    : `<span class="warn">Search unavailable:</span> ${S.osm.status === 'loading' ? 'OSM data is still loading.' : 'OSM data is not loaded, so there are no names to search.'} Click the map to choose a site instead.`;
}
function runSearch() {
  const idx = getIndex(), q = $('pl-q').value.trim().toLowerCase(), out = $('pl-results');
  out.innerHTML = '';
  if (!idx || q.length < 2) return;
  const hits = idx.filter(x => x.lc.includes(q)).sort((a, b) => (b.lc.startsWith(q) - a.lc.startsWith(q)) || a.name.length - b.name.length).slice(0, 8);
  if (!hits.length) { out.innerHTML = `<p class="small muted">No mapped name matches “${esc(q)}”. OSM may not include it — click the map instead.</p>`; return; }
  hits.forEach(h => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'pl-hit';
    b.innerHTML = `<b>${esc(h.name)}</b> <span class="small muted">${esc(h.kind)} · OSM${cellAt(h.lat, h.lon) ? '' : ' · outside detail grid'}</span>`;
    b.onclick = () => { setSite({ lat: h.lat, lon: h.lon, label: h.name, how: 'search' }); map.flyTo([h.lat, h.lon], 17, { duration: 0.6 }); out.innerHTML = ''; };
    out.appendChild(b);
  });
}

// ---------- Open / close / wiring ----------
function openPlanner(opts = {}) {
  document.querySelector('aside').classList.add('planning');
  $('planner').hidden = false;
  if (opts.use) $('pl-use').value = opts.use;
  if (fin(opts.lat)) setSite({ lat: opts.lat, lon: opts.lon, label: opts.label, how: 'selected' });
  else if (!Planner.site) startPicking();
  searchNote(); renderSite(); update();
  document.querySelector('aside').scrollTop = 0;
  $('pl-title').focus();
}
function closePlanner() {
  stopPicking();
  document.querySelector('aside').classList.remove('planning');
  $('planner').hidden = true;
  $('plan-btn').focus();
}
function update() {
  const f = readForm();
  document.querySelectorAll('#planner .u').forEach(u => u.textContent = `(${f.units})`);
  drawCompass(f.bearing); drawSketch(f); renderReport();
}

(function wire() {
  $('pl-title').tabIndex = -1;
  for (const [k] of EDGES) $('pl-nb-' + k).innerHTML = NB_OPTS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  $('plan-btn').onclick = () => openPlanner();
  $('pl-close').onclick = closePlanner;
  $('pl-pick').onclick = () => Planner.picking ? stopPicking() : startPicking();
  $('pl-q').addEventListener('input', runSearch);
  $('pl-form').addEventListener('input', update);
  $('pl-form').addEventListener('change', update);
  $('pl-bearing-clear').onclick = () => setBearing(null);
  document.querySelector('.pl-dirs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setBearing(+b.dataset.b); });
  let prevUnits = 'm';
  $('pl-units').addEventListener('change', () => { // convert entered lengths so values keep their meaning
    const u = $('pl-units').value, k = prevUnits === u ? 1 : u === 'ft' ? 1 / FT : FT;
    ['pl-w', 'pl-d', 'pl-roadw', 'pl-height'].forEach(id => { const v = $(id).value; if (v !== '' && fin(+v)) $(id).value = +(+v * k).toFixed(1); });
    prevUnits = u; update();
  });
  const cmp = $('pl-compass');
  let drag = false;
  const fromPointer = e => { const r = cmp.getBoundingClientRect(); setBearing(Math.atan2(e.clientX - r.left - r.width / 2, -(e.clientY - r.top - r.height / 2)) * 180 / Math.PI); };
  cmp.addEventListener('pointerdown', e => { drag = true; cmp.setPointerCapture(e.pointerId); fromPointer(e); });
  cmp.addEventListener('pointermove', e => drag && fromPointer(e));
  cmp.addEventListener('pointerup', () => { drag = false; });
  cmp.addEventListener('keydown', e => {
    const cur = readForm().bearing ?? 0, step = e.shiftKey ? 1 : 5;
    const nb = { ArrowRight: cur + step, ArrowUp: cur + step, ArrowLeft: cur - step, ArrowDown: cur - step, Home: 0 }[e.key];
    if (nb !== undefined) { e.preventDefault(); setBearing(nb); }
  });
  renderSite(); update();
})();

// ---------- Self-check ----------
(function plannerSelfcheck() {
  const ok = (c, m) => console.assert(c, 'planner selfcheck: ' + m);
  const F = facings({ bearing: 180 });
  ok(F.road === 180 && F.back === 0 && F.left === 90 && F.right === 270, 'edge facings from road bearing (facing road: left = bearing − 90)');
  ok(sector4(225) === 'W' && sector4(44) === 'N' && sector4(135) === 'S', 'compass sectors');
  ok(JSON.stringify(longWalls({ w: 10, d: 30, edge: 'width' })) === '["left","right"]' && longWalls({ w: 10, d: 10, edge: 'width' }) === null && longWalls({ w: 10, d: null, edge: 'width' }) === null, 'long walls, null when unknown');
  const G = guidance({ use: 'home', units: 'm', w: null, d: null, edge: '', bearing: 90, northOk: false, roadW: null, floors: null, height: null, levels: null, onsite: '', nb: { road: '', back: '', left: '', right: '' }, prio: [], notes: '' }, { green: null });
  ok(G['Building placement'][0].src.length === 1 && G['Building placement'][0].src[0] === 'rule', 'unconfirmed north → general rule only, no edge-specific claim');
  console.log('KTM CoolMap planner selfcheck done');
})();
