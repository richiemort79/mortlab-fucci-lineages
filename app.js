'use strict';
/* TrackMate lineages to Fucci_Tools: reads FluoroFate/TrackMate tracking, measures intensities, builds and repairs
   lineages, finds complete cell cycles and writes a Fucci_Tools results table. Helpers ($, svgPlot, …) are in plot.js. */

/* ---------------- state ---------------- */
const inp = { tracks: null, labels: null, stack: null, tm: null, cilia: null };   // FluoroFate's three inputs, or TrackMate's own; cilia
const LEN = 9;   // channel number for the cilia Length column, as on the analysis page
let base = [];          // tracks as read, with measured intensities
let cells = [];         // branches after linking and repair: one cell from birth (or movie start) to division (or end)
let info = {};          // counts for the summary
let S = {};
let activeView = 'lineage';
const dirty = new Set();
const LIN = { labels: true };
let movieFrames = [1, 1];

/* ---------------- TIFF reading ----------------
   Uncompressed, single-sample TIFF and BigTIFF, 8/16/32-bit, either byte order. ImageJ stacks keep their planes
   contiguous after the first IFD (so the first is enough, and the description gives channels, slices and frames);
   other writers (e.g. tifffile, which FluoroFate uses) get every IFD read. Planes are read one at a time with
   File.slice, so a large stack never has to fit in memory at once. */
async function tiffInfo(file) {
  const rd = async (o, n) => new DataView(await file.slice(o, o + n).arrayBuffer());
  const h = await rd(0, 16), bo = h.getUint16(0, false);
  if (bo !== 0x4949 && bo !== 0x4d4d) throw new Error('not a TIFF file');
  const le = bo === 0x4949, magic = h.getUint16(2, le), big = magic === 43;
  if (magic !== 42 && !big) throw new Error('not a TIFF file');
  const u64 = (d, o) => Number(d.getBigUint64(o, le));
  const SZ = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8 };
  const WANT = new Set([256, 257, 258, 259, 270, 273, 277, 279, 284, 339]);
  const val = (d, o, typ, i) => typ === 3 ? d.getUint16(o + 2 * i, le) : typ === 4 ? d.getUint32(o + 4 * i, le)
    : typ === 16 ? u64(d, o + 8 * i) : d.getUint8(o + i);
  let off = big ? u64(h, 8) : h.getUint32(4, le);
  const ifds = [];
  while (off && ifds.length < 200000) {
    const nd = await rd(off, big ? 8 : 2), n = big ? u64(nd, 0) : nd.getUint16(0, le), es = big ? 20 : 12;
    const d = await rd(off + (big ? 8 : 2), n * es + (big ? 8 : 4)), tags = {};
    for (let k = 0; k < n; k++) {
      const o = k * es, tag = d.getUint16(o, le), typ = d.getUint16(o + 2, le);
      if (!WANT.has(tag)) continue;
      const cnt = big ? u64(d, o + 4) : d.getUint32(o + 4, le), vo = o + (big ? 12 : 8), size = (SZ[typ] || 1) * cnt;
      let vd = d, vs = vo;
      if (size > (big ? 8 : 4)) { vd = await rd(big ? u64(d, vo) : d.getUint32(vo, le), size); vs = 0; }
      if (typ === 2) tags[tag] = new TextDecoder('latin1').decode(new Uint8Array(vd.buffer, vd.byteOffset + vs, cnt));
      else { const a = []; for (let i = 0; i < cnt; i++) a.push(val(vd, vs, typ, i)); tags[tag] = a; }
    }
    ifds.push(tags);
    off = big ? u64(d, n * es) : d.getUint32(n * es, le);
    if (ifds.length === 1 && /^ImageJ=/.test(tags[270] || '')) break;
  }
  const f = ifds[0], W = f[256][0], H = f[257][0], bits = (f[258] || [1])[0], comp = (f[259] || [1])[0];
  const spp = (f[277] || [1])[0], fmt = (f[339] || [1])[0], desc = f[270] || '';
  if (comp !== 1) throw new Error('compressed TIFF: save it uncompressed (e.g. File › Save As › Tiff in ImageJ)');
  if (spp !== 1) throw new Error('RGB TIFF: save the channels as a multichannel stack instead');
  if (![8, 16, 32].includes(bits)) throw new Error(bits + '-bit images are not supported');
  const plane = W * H * bits / 8;
  let planes, channels = 1, slices = 1, frames, finterval = NaN, ij = false;
  if (/^ImageJ=/.test(desc)) {
    ij = true;
    const kv = k => { const m = new RegExp('^' + k + '=([^\\n]*)', 'm').exec(desc); return m ? parseFloat(m[1]) : NaN; };
    const n = kv('images') || 1;
    channels = kv('channels') || 1; slices = kv('slices') || 1; frames = kv('frames') || n / (channels * slices);
    finterval = kv('finterval');
    planes = Array.from({ length: n }, (_, i) => [[f[273][0] + i * plane, plane]]);
  } else {
    planes = ifds.map(t => t[273].map((o, i) => [o, t[279][i]]));
    frames = planes.length;
    try { const sh = JSON.parse(desc.replace(/\0+$/, '')).shape; if (sh && sh.length === 4) { frames = sh[0]; channels = sh[1]; } } catch (e) { /* not tifffile */ }
  }
  return { file, name: file.name, W, H, bits, fmt, le, planes, channels, slices, frames, finterval, ij };
}
async function readPlane(T, i) {
  const parts = T.planes[i];
  const buf = parts.length === 1 ? await T.file.slice(parts[0][0], parts[0][0] + parts[0][1]).arrayBuffer()
    : await new Blob(parts.map(([o, n]) => T.file.slice(o, o + n))).arrayBuffer();
  if (T.bits === 8) return new Uint8Array(buf);
  const n = T.W * T.H, d = new DataView(buf);
  if (T.bits === 16) {
    if (T.le) return new Uint16Array(buf, 0, n);
    const a = new Uint16Array(n); for (let k = 0; k < n; k++) a[k] = d.getUint16(2 * k, false); return a;
  }
  const A = T.fmt === 3 ? Float32Array : T.fmt === 2 ? Int32Array : Uint32Array;
  if (T.le) return new A(buf, 0, n);
  const a = new A(n), g = T.fmt === 3 ? 'getFloat32' : T.fmt === 2 ? 'getInt32' : 'getUint32';
  for (let k = 0; k < n; k++) a[k] = d[g](4 * k, false);
  return a;
}

/* ---------------- inputs ---------------- */
function parseCSV(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
  const delim = lines[0].includes('\t') ? '\t' : ',';
  const split = l => l.split(delim).map(s => s.trim().replace(/^"(.*)"$/, '$1'));
  return { hdr: split(lines[0]), rows: lines.slice(1).map(split) };
}
/* A table of cells per frame, with the track and its parent track: FluoroFate's trackmate_tracks.csv (track_id, t from 0,
   y, x, parent_track_id) or its per-frame cell table (Track ID, Frame ID, Centroid X (pixels), Parent Track ID, …). */
function readFluoroTracks(name, text) {
  const { hdr, rows } = parseCSV(text), ix = (...ks) => { for (const k of ks) { const i = hdr.indexOf(k); if (i >= 0) return i; } return -1; };
  const iT = ix('track_id', 'Track ID'), iF = ix('t', 'Frame ID'), iX = ix('x', 'Centroid X (pixels)'), iY = ix('y', 'Centroid Y (pixels)'),
    iP = ix('parent_track_id', 'Parent Track ID');
  if (iT < 0 || iF < 0 || iX < 0 || iY < 0) return null;
  const iA = ix('AREA', 'Cell Area (pixels)');
  // intensities may come with the table, otherwise they are measured from the images: TrackMate's MEAN_INTENSITY_CHn,
  // or per colour ("Red Fluorescence (Mean)", or (Sum) divided by the area), placed as in the Fucci_Tools profile (Ch1 cyan or blue, Ch2 green, Ch3 red)
  let iC = hdr.map((h, i) => [/^MEAN_INTENSITY_CH(\d+)$/i.exec(h), i]).filter(([m]) => m).sort((a, b) => a[0][1] - b[0][1]).map(([, i]) => i), perArea = [];
  if (!iC.length) {
    const POS = { blue: 0, cyan: 0, green: 1, red: 2 }, found = [];
    hdr.forEach((h, i) => { const m = /^(\w+) Fluorescence \((Mean|Sum)\)$/i.exec(h); if (m) found.push([m[1].toLowerCase(), i, m[2].toLowerCase() === 'sum']); });
    const slots = [];
    for (const [c, i, sum] of found) if (c in POS) slots[POS[c]] = [i, sum];
    for (const [c, i, sum] of found) if (!(c in POS)) slots.push([i, sum]);
    for (let k = 0; k < slots.length; k++) { iC.push(slots[k] ? slots[k][0] : -1); perArea.push(!!(slots[k] && slots[k][1] && iA >= 0)); }
  }
  const by = new Map();
  const idOf = v => { const t = String(v).trim(); return t !== '' && Number.isFinite(+t) ? String(+t) : t; };   // "5.0" (pandas) = "5"
  for (const r of rows) {
    const id = idOf(r[iT]);
    if (!by.has(id)) by.set(id, { id, parentId: iP >= 0 && idOf(r[iP]) !== '' ? idOf(r[iP]) : null, pts: [] });
    by.get(id).pts.push([+r[iF] + 1, +r[iX], +r[iY], iC.map((i, k) => i < 0 ? NaN : perArea[k] ? +r[i] / +r[iA] : +r[i]), iA >= 0 ? +r[iA] : 0]);   // frames from 1, as Fucci_Tools
  }
  const tracks = [...by.values()].map(t => {
    t.pts.sort((a, b) => a[0] - b[0]);
    const pts = t.pts.filter((p, i) => i === 0 || p[0] !== t.pts[i - 1][0]);   // one point per frame
    const o = { id: t.id, label: +t.id + 1, parentId: t.parentId, frames: pts.map(p => p[0]), x: pts.map(p => p[1]), y: pts.map(p => p[2]) };
    if (iC.length) { o.m = iC.map((_, c) => pts.map(p => p[3][c])); o.area = pts.map(p => p[4]); }
    return o;
  });
  return { name, tracks, channels: iC.length };
}

/* TrackMate's own output: the XML file, or the spots and edges tables (Tracks › Export to CSV / the tables' Export button).
   TrackMate frames count from 0 and its positions are in calibrated units (µm) unless the image was uncalibrated. */
const isNum = v => v !== '' && v != null && Number.isFinite(+v);
function readTMXML(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror') || !doc.querySelector('TrackMate')) return null;
  const model = doc.querySelector('Model'), im = doc.querySelector('ImageData');
  const units = (model && model.getAttribute('spatialunits')) || '', tunits = (model && model.getAttribute('timeunits')) || '';
  const spots = [];
  for (const el of doc.getElementsByTagName('Spot')) {
    if (el.getAttribute('VISIBILITY') === '0') continue;
    const feat = {};
    for (const a of el.attributes) if (isNum(a.value)) feat[a.name] = +a.value;
    spots.push({ id: el.getAttribute('ID'), f: feat.FRAME + 1, xr: feat.POSITION_X, yr: feat.POSITION_Y, track: null, feat });
  }
  const keep = new Set([...doc.querySelectorAll('FilteredTracks TrackID')].map(e => e.getAttribute('TRACK_ID')));
  const edges = [];
  for (const tr of doc.querySelectorAll('AllTracks Track')) {
    const tid = tr.getAttribute('TRACK_ID');
    if (keep.size && !keep.has(tid)) continue;
    for (const e of tr.getElementsByTagName('Edge')) edges.push([e.getAttribute('SPOT_SOURCE_ID'), e.getAttribute('SPOT_TARGET_ID'), tid]);
  }
  const tconv = /^s/i.test(tunits) ? 1 / 60 : /^h/i.test(tunits) ? 60 : 1;   // to minutes
  return { spots, edges: doc.querySelector('AllTracks') ? edges : null, calibrated: !/pixel/i.test(units),
    pixel: im ? +im.getAttribute('pixelwidth') : NaN, dtMin: im ? +im.getAttribute('timeinterval') * tconv : NaN };
}
// TrackMate tables: a header of feature keys, then up to three rows of names, short names and units
function readTMTable(text) {
  const { hdr, rows } = parseCSV(text);
  const ix = k => hdr.indexOf(k);
  const key = ix('SPOT_SOURCE_ID') >= 0 ? 'SPOT_SOURCE_ID' : ix('POSITION_X') >= 0 && ix('FRAME') >= 0 ? 'POSITION_X' : null;
  if (!key) return null;
  const k0 = ix(key), first = rows.findIndex(r => isNum(r[k0]));
  const unitRow = first > 0 ? rows[first - 1] : null, data = rows.slice(Math.max(0, first));
  if (key === 'SPOT_SOURCE_ID') { const iS = k0, iT = ix('SPOT_TARGET_ID'), iK = ix('TRACK_ID'); return { edges: data.map(r => [r[iS], r[iT], r[iK]]) }; }
  const iI = ix('ID'), iK = ix('TRACK_ID'), iX = k0, iY = ix('POSITION_Y'), iF = ix('FRAME'), iV = ix('VISIBILITY');
  const num = hdr.map((h, i) => [h, i]).filter(([h, i]) => !['LABEL', 'ID', 'TRACK_ID'].includes(h) && data.some(r => isNum(r[i])));
  const spots = data.filter(r => iV < 0 || r[iV] !== '0').map((r, n) => {
    const feat = {}; for (const [h, i] of num) if (isNum(r[i])) feat[h] = +r[i];
    return { id: iI >= 0 ? r[iI] : String(n), f: +r[iF] + 1, xr: +r[iX], yr: +r[iY], track: iK >= 0 && isNum(r[iK]) ? r[iK] : null, feat };
  });
  return { spots, calibrated: !(unitRow && /pixel/i.test(unitRow[iX] || '')) };
}
/* TrackMate keeps a whole lineage in one track, as a graph of spots joined by edges; a division is a spot with two
   links forward. Cut the graph into cells: a cell runs from a spot with no single link back (or whose mother divides)
   to a spot that does not have exactly one link forward. */
function tracksFromGraph(spots, edges) {
  const byId = new Map(spots.map(s => [s.id, s]));
  if (!edges) {   // spots table alone: link each spot to the nearest spot of its track in the frame before
    edges = [];
    const byT = new Map();
    for (const s of spots) if (s.track != null) { if (!byT.has(s.track)) byT.set(s.track, []); byT.get(s.track).push(s); }
    for (const ss of byT.values()) {
      ss.sort((a, b) => a.f - b.f);
      for (const s of ss) {
        const prev = ss.filter(p => p.f < s.f), f = prev.length ? Math.max(...prev.map(p => p.f)) : null;
        if (f == null) continue;
        const best = prev.filter(p => p.f === f).sort((a, b) => dist(a.xr, a.yr, s.xr, s.yr) - dist(b.xr, b.yr, s.xr, s.yr))[0];
        edges.push([best.id, s.id]);
      }
    }
  }
  const nx = new Map(), pv = new Map(), used = new Set();
  for (const [a, b] of edges) {
    let s = byId.get(a), t = byId.get(b);
    if (!s || !t || s.f === t.f) continue;
    if (s.f > t.f) [s, t] = [t, s];
    if (!nx.has(s.id)) nx.set(s.id, []); nx.get(s.id).push(t);
    if (!pv.has(t.id)) pv.set(t.id, []); pv.get(t.id).push(s);
    used.add(s.id); used.add(t.id);
  }
  const into = id => pv.get(id) || [], out = id => nx.get(id) || [];
  const starts = spots.filter(s => used.has(s.id) && (into(s.id).length !== 1 || out(into(s.id)[0].id).length !== 1));
  const cellOf = new Map(), tracks = [];
  for (const s0 of starts.sort((a, b) => a.f - b.f)) {
    const pts = [s0];
    let s = s0;
    while (out(s.id).length === 1 && into(out(s.id)[0].id).length === 1) { s = out(s.id)[0]; pts.push(s); }
    const t = { id: String(tracks.length), pts };
    tracks.push(t); for (const p of pts) cellOf.set(p.id, t);
  }
  return tracks.map(t => {
    const p0 = t.pts[0], back = into(p0.id), mother = back.length === 1 ? cellOf.get(back[0].id) : null;
    return { id: t.id, parentId: mother ? mother.id : null, frames: t.pts.map(p => p.f), xr: t.pts.map(p => p.xr), yr: t.pts.map(p => p.yr),
      feat: t.pts.map(p => p.feat) };
  });
}
// TrackMate spots → tracks in the page's form, with the MEAN_INTENSITY_CHn features as the channels
function tmTracks(tm, name) {
  const tr = tracksFromGraph(tm.spots, tm.edges);
  const chans = [...new Set(tm.spots.flatMap(s => Object.keys(s.feat)))].map(k => /^MEAN_INTENSITY_CH(\d+)$/.exec(k)).filter(Boolean).map(m => +m[1]).sort((a, b) => a - b);
  const n = chans.length ? chans[chans.length - 1] : 0;
  for (const t of tr) {
    t.m = Array.from({ length: n }, (_, c) => t.feat.map(f => f['MEAN_INTENSITY_CH' + (c + 1)] ?? NaN));
    t.area = t.feat.map(f => f.AREA ?? 0);
    delete t.feat;
  }
  return { name, tracks: tr, channels: n, calibrated: tm.calibrated, edgesMissing: !tm.edges };
}

async function addFiles(fileList, target = 'nuclei') {
  const notes = [];
  for (const f of fileList) {
    try {
      if (target === 'cilia') {
        const text = await f.text(), r = /\.xml$/i.test(f.name) ? readTMXML(text) : readTMTable(text);
        if (r && r.spots) { inp.cilia = { name: f.name, spots: r.spots, calibrated: r.calibrated }; fillCiliaFeatures(); }
        else notes.push(`${f.name}: not a TrackMate XML file or spots table.`);
        continue;
      }
      if (/\.(tif|tiff)$/i.test(f.name)) {
        const T = await tiffInfo(f);
        if (/linked/i.test(f.name) || T.bits === 32) inp.labels = T;
        else if (/segmentation/i.test(f.name) && T.channels === 1) notes.push(`${f.name} looks like the unlinked segmentation: use the linked labels (linked_labels_trackmate.tiff) instead.`);
        else inp.stack = T;
      } else if (/\.xml$/i.test(f.name)) {
        const r = readTMXML(await f.text());
        if (!r) { notes.push(`${f.name}: not a TrackMate XML file.`); continue; }
        inp.tm = { name: f.name, ...r };
        if (r.calibrated && r.pixel > 0) $('cal').value = +r.pixel.toPrecision(6);
        if (r.dtMin > 0) $('dt').value = +r.dtMin.toPrecision(6);
      } else {
        const text = await f.text(), r = readFluoroTracks(f.name, text);
        if (r) { inp.tracks = r; inp.tm = null; continue; }
        const t = readTMTable(text);
        if (t && t.spots) inp.tm = { name: f.name, spots: t.spots, calibrated: t.calibrated, edges: inp.tm && inp.tm.edges && !inp.tm.spots ? inp.tm.edges : null };
        else if (t && t.edges) { if (inp.tm && inp.tm.spots) inp.tm.edges = t.edges; else inp.tm = { edges: t.edges }; }
        else notes.push(`${f.name}: not a FluoroFate tracks table or a TrackMate spots or edges table.`);
      }
    } catch (e) {
      notes.push(e.name === 'NotFoundError' || e.name === 'NotReadableError'
        ? `Your browser could not open ${f.name}. A sandboxed browser (e.g. Flatpak or Snap on Linux) cannot read files from every folder: click the box to choose the file instead.`
        : `${f.name}: ${e.message}`);
    }
  }
  if (target === 'nuclei' && inp.tm && inp.tm.spots) {
    inp.tracks = tmTracks(inp.tm, inp.tm.name);
    if (inp.tracks.edgesMissing) notes.push('No edges table: cells were linked frame to frame within each TrackMate track. Load the edges table (or the XML) to use TrackMate\'s own links.');
    if (!inp.tracks.channels) notes.push('The spots have no MEAN_INTENSITY_CH features: export them from TrackMate with the intensities.');
  }
  showInputs(notes);
  if (target === 'cilia') { update(); return; }
  if (inp.tracks && inp.tracks.channels) { inp.labels = inp.stack = null; showInputs(notes); useTableIntensities(); }
  else if (inp.tracks && inp.labels && inp.stack) await measure();
}
function showInputs(notes = []) {
  const row = (k, T, what) => `<div class="inrow"><span class="${T ? 'ok' : 'todo'}">${T ? '✓' : '○'}</span> ${what}${T ? `: <span class="fname">${esc(T.name)}</span>` : ''}</div>`;
  const own = inp.tracks && inp.tracks.channels;   // intensities came with the table: no images needed
  $('inputs').innerHTML = row('tracks', inp.tracks, 'Tracks table') +
    (own ? `<div class="inrow"><span class="ok">✓</span> Intensities: ${inp.tracks.channels} channels in the table</div>`
      : inp.labels || inp.stack ? row('labels', inp.labels, 'Label image') + row('stack', inp.stack, 'Image stack')   // measured from the images
      : inp.tracks ? `<div class="warn">No intensities in this table. From FluoroFate, load the per-frame cells table; from TrackMate, export the spots with their mean intensities.</div>` : '') +
    (inp.cilia ? row('cilia', inp.cilia, 'Cilia') : '') +
    notes.map(n => `<div class="warn">${esc(n)}</div>`).join('');
  const st = inp.stack;
  if (st) {
    if (Number.isFinite(st.finterval) && st.finterval > 0) $('dt').value = +(st.finterval / 60).toPrecision(4);
    fillChannels(st.channels);
  }
}
// colour roles and defaults as on the analysis page (Fucci_Tools profile: Ch1 cyan, Ch2 green, Ch3 red, Ch4 bright)
const ROLES = [
  { k: 'cyan', name: 'Cyan', def: 1, plot: true },
  { k: 'green', name: 'Green', def: 2, plot: true },
  { k: 'red', name: 'Red', def: 3, plot: true },
  { k: 'fred', name: 'Far-red', def: 0, plot: true },
  { k: 'bright', name: 'Bright', def: 4, plot: false },
  { k: 'cilia', name: 'Cilia length', def: LEN, plot: true },   // from the cilia file, as the Fucci_Tools Length column
];
const ROLE_COL = { cyan: '#3cd7ff', green: '#4cdc4c', red: '#ff5a5a', fred: '#ff4dff', bright: '#b0b0b0', cilia: '#3cd7ff' };
let nChan = 0;
function fillChannels(n) {
  if (n === nChan) return;
  nChan = n;
  const prev = {};
  for (const r of ROLES) { const s = $('ch-' + r.k); if (s) prev[r.k] = [+s.value, $('pl-' + r.k).checked]; }
  const optsCh = Array.from({ length: n + 1 }, (_, c) => `<option value="${c}">${c ? 'Ch' + c : '–'}</option>`).join('');
  const opts = r => r.k === 'cilia' ? `<option value="0">–</option><option value="${LEN}">Length</option>` : optsCh;
  $('chmap').innerHTML = '<span></span><span class="h">colour</span><span class="h">channel</span><span class="h">plot</span>' +
    ROLES.map(r => `<span class="dot" style="background:${ROLE_COL[r.k]}"></span><label for="ch-${r.k}">${r.name}</label>
      <select id="ch-${r.k}">${opts(r)}</select><input type="checkbox" id="pl-${r.k}" ${r.plot ? 'checked' : ''} aria-label="Plot ${r.name}">`).join('');
  for (const r of ROLES) {
    const v = prev[r.k] ? prev[r.k][0] : r.def;
    $('ch-' + r.k).value = r.k === 'cilia' || v <= n ? v : 0;
    if (prev[r.k]) $('pl-' + r.k).checked = prev[r.k][1];
  }
}

function useTableIntensities() {
  base = inp.tracks.tracks;
  movieFrames = [Math.min(...base.map(t => t.frames[0])), Math.max(...base.map(lastF))];
  fillChannels(inp.tracks.channels);
  update();
}

/* ---------------- cilia ----------------
   A second TrackMate run on the segmented cilia gives a spot per cilium per frame. In each frame every cilium goes to the
   nearest nucleus within the maximum distance, and a nucleus with more than one keeps the nearest. Its length is the chosen
   spot feature (TrackMate's ELLIPSE_MAJOR, the long axis of the cilium, by default), in µm as TrackMate measures it. */
let ciliaInfo = null;
function fillCiliaFeatures() {
  const feats = [...new Set(inp.cilia.spots.flatMap(s => Object.keys(s.feat)))]
    .filter(k => !/^(POSITION_|FRAME|ID|TRACK_ID|QUALITY|VISIBILITY|MANUAL|RADIUS$|POSITION_T)/.test(k)).sort();
  const pick = ['ELLIPSE_MAJOR', 'LENGTH', 'FERET', 'MAX_FERET', 'AREA'].find(k => feats.includes(k)) || feats[0];
  const keep = $('ciliaFeat').value;
  $('ciliaFeat').innerHTML = feats.map(k => `<option>${esc(k)}</option>`).join('');
  $('ciliaFeat').value = feats.includes(keep) ? keep : pick;
  $('ciliaCtl').hidden = false;
}
function linkCilia() {
  ciliaInfo = null;
  for (const t of base) for (const k of ['cl', 'cx', 'cy', 'cd']) delete t[k];
  if (!inp.cilia) return;
  const k = inp.cilia.calibrated ? 1 / S.cal : 1, maxPx = S.ciliaMax / S.cal;
  const atF = new Map();
  for (const t of base) {
    t.cl = t.frames.map(() => 0); t.cx = t.frames.map(() => 0); t.cy = t.frames.map(() => 0); t.cd = t.frames.map(() => 0);
    t.frames.forEach((f, i) => { if (!atF.has(f)) atF.set(f, []); atF.get(f).push([t, i]); });
  }
  let linked = 0;
  const best = new Map();   // "track:index" → [distance, spot]
  for (const s of inp.cilia.spots) {
    const pts = atF.get(s.f);
    if (!pts) continue;
    const x = s.xr * k, y = s.yr * k;
    let nb = null, nd = Infinity;
    for (const [t, i] of pts) { const d = dist(t.x[i], t.y[i], x, y); if (d < nd) { nd = d; nb = [t, i]; } }
    if (!nb || nd > maxPx) continue;
    linked++;
    const key = nb[0].id + ':' + nb[1], b = best.get(key);
    if (!b || nd < b[0]) best.set(key, [nd, x, y, s.feat[S.ciliaFeat] ?? 0, nb]);
  }
  for (const [d, x, y, len, [t, i]] of best.values()) { t.cl[i] = len; t.cx[i] = x; t.cy[i] = y; t.cd[i] = d * S.cal; }
  const n = base.reduce((s, t) => s + t.frames.length, 0);
  ciliaInfo = { total: inp.cilia.spots.length, linked, withCil: best.size / n };
}

/* ---------------- intensity measurement ---------------- */
// mean of every channel inside each cell's label, frame by frame; label = track id + 1 (FluoroFate's linked labels)
async function measure() {
  const L = inp.labels, St = inp.stack, C = St.channels, Z = St.slices;
  if (L.W !== St.W || L.H !== St.H) { $('dataSummary').innerHTML = `<div class="warn">The label image (${L.W}×${L.H}) and the stack (${St.W}×${St.H}) are different sizes.</div>`; return; }
  if (L.frames !== St.frames) { $('dataSummary').innerHTML = `<div class="warn">The label image has ${L.frames} frames and the stack ${St.frames}.</div>`; return; }
  const tr = inp.tracks.tracks, maxL = Math.max(...tr.map(t => t.label)) + 1;
  const atFrame = new Map();   // frame → [track, index]
  for (const t of tr) {
    t.m = Array.from({ length: C }, () => new Array(t.frames.length).fill(NaN)); t.area = new Array(t.frames.length).fill(0);
    t.frames.forEach((f, i) => { if (!atFrame.has(f)) atFrame.set(f, []); atFrame.get(f).push([t, i]); });
  }
  const cnt = new Uint32Array(maxL), sum = new Float64Array(maxL * C);
  for (let fr = 1; fr <= St.frames; fr++) {
    if (fr % 5 === 1) $('dataSummary').textContent = `Measuring intensities: frame ${fr} of ${St.frames}…`;
    const pts = atFrame.get(fr);
    if (!pts) continue;
    const lab = await readPlane(L, fr - 1);
    cnt.fill(0); sum.fill(0);
    for (let p = 0; p < lab.length; p++) { const l = lab[p]; if (l > 0 && l < maxL) cnt[l]++; }
    for (let c = 0; c < C; c++) {
      const z = Math.floor((Z - 1) / 2);   // a z-stack is measured on its middle slice
      const im = await readPlane(St, ((fr - 1) * Z + z) * C + c);
      for (let p = 0; p < lab.length; p++) { const l = lab[p]; if (l > 0 && l < maxL) sum[l * C + c] += im[p]; }
    }
    for (const [t, i] of pts) {
      const n = cnt[t.label];
      t.area[i] = n;
      for (let c = 0; c < C; c++) t.m[c][i] = n ? sum[t.label * C + c] / n : NaN;
    }
  }
  base = tr;
  movieFrames = [1, St.frames];
  update();
}

/* ---------------- lineages ---------------- */
const lastF = b => b.frames[b.frames.length - 1];
// Fucci check: a cell divides from S/G2/M, when Geminin (green) is high, so a mother should be green in her last frames
// (Geminin is degraded in mitosis, so look back over the last 3 h)
// green as the median of 3 frames (within points 0…end), so a one-frame flash of the segmentation or the lamp does not count
const gMed = (c, i, end = c.frames.length - 1) => {
  const v = [i - 1, i, i + 1].filter(j => j >= 0 && j <= end).map(j => lev(c, 'green', j)).sort((a, b) => a - b);
  return v.length === 3 ? v[1] : mean(v);
};
// The peak green in her last 3 h. With an SA-type reporter (red only in G1), red climbing after that peak means a new G1 has
// begun: the cell divided earlier and the track went on into a daughter, so there is no division here (returns 0).
// Fucci(CA) red (hCdt1 1/100) also rises in S/G2, so the test is skipped there.
const SCHEME = { sa: 'sa', h2bsa: 'sa', arl: 'sa', ca: 'ca', h1ca: 'ca', qucci: 'qucci' };
const rMed = (c, i, end) => { const v = [i - 1, i, i + 1].filter(j => j >= 0 && j <= end).map(j => lev(c, 'red', j)).sort((a, b) => a - b); return v.length === 3 ? v[1] : mean(v); };
const greenEnd = (c, k = c.frames.length - 1) => {
  let g = 0, p = k;
  for (let i = k; i >= 0 && c.frames[k] - c.frames[i] < Math.max(3, Math.round(180 / S.dt)); i--) { const v = gMed(c, i, k); if (v > g) { g = v; p = i; } }
  const r0 = rMed(c, p, k);
  if (SCHEME[S.preset] === 'sa' && scale.red) for (let i = p + 1; i <= k; i++) if (rMed(c, i, k) - r0 >= S.greenMin) return 0;
  return g;
};
// … and Geminin is destroyed in mitosis, so both daughters are born with little green: each must start (lower of her first
// two frames) below half the mother's late peak. A cell that is only split by the segmentation stays as green as before.
const kidGreen = ([c, i]) => Math.min(...[i, i + 1].filter(j => j < c.frames.length).map(j => gMed(c, j)));
const divOk = (c, k, kids = []) => {
  if (!S.fucciGate || !scale.green) return true;
  const g = greenEnd(c, k);
  return g >= S.greenMin && kids.every(d => kidGreen(d) < Math.min(S.greenMin, 0.5 * g));
};
// Phase order: a cell followed from one division to the next passes through G1, where Cdt1 (red) builds up, before
// Geminin (green) rises. A piece of track cut out of S/G2 by false divisions, or one that jumps between cells, does not.
// The test is scale-free, so it does not depend on a dataset's brightness or normalisation: before green onset (the
// first frame at least halfway from the track's green minimum to its peak, taken after any green left over from the
// mother), the red running mean over ~1 h must rise above its lowest value in the track by g1Min × the standard error of
// that mean, estimated from the track's own frame-to-frame noise. It does not ask how high red gets, only whether it
// clearly rises, so dim cells pass and noise alone does not.
// This is a heuristic, kept in g1Score and G1_MIN_DEFAULT so it can be changed or replaced (e.g. by a hidden Markov
// model of the phases) in one place. It only decides which cells count as complete cycles; every track is still kept,
// drawn and exported with "with a division" or "all", so cells that do something else (a G2 arrest, endoreplication) can
// still be studied, and the check can be switched off (Complete cycles › Pass through G1).
// Calibration (Dec 2026), lowest score among the true complete cycles of each test set:
//   simulated, 5% noise: Fucci(SA) 38, H2B-Fucci(SA) 34, Fucci(CA) 34, H1.0-Fucci(CA) 35, Qucci 27, Arl13b-Fucci2a 41
//   simulated Fucci(SA), 20% noise (the simulator's maximum): 12.1 linked, 12.1 with TrackMate-like gaps
//   real hand-tracked Arl13b-Fucci2a (examples/real): 46
//   noise alone: about 3 (the spread of a running mean of pure noise over a typical track)
// The default, 10, sits below the noisiest true cycles and well above noise. It was not tuned on user data: on one
// FluoroFate movie it removed 13 of 80 "complete" cycles, 12 of them 4–11 h pieces with no clear G1.
const G1_MIN_DEFAULT = 10;
const levRaw = (c, k, i) => { const s = scale[k], v = c.m[S.ch[k] - 1][i]; return s && Number.isFinite(v) ? (v - s[0]) / (s[1] - s[0] || 1) : NaN; };
function noiseSD(a) {
  const res = [];
  for (let i = 1; i < a.length - 1; i++) if (Number.isFinite(a[i - 1] + a[i] + a[i + 1])) res.push(Math.abs(a[i] - (a[i - 1] + a[i + 1]) / 2));
  if (!res.length) return NaN;
  res.sort((p, q) => p - q);
  return res[res.length >> 1] * 1.4826 / Math.sqrt(1.5);   // robust SD of the residual from a straight line through the neighbours
}
function g1Score(c) {
  const n = c.frames.length;
  if (n < 4 || !scale.red || !scale.green) return Infinity;
  const g = c.frames.map((_, i) => gMed(c, i));
  let m = 0;
  for (let i = 0; i < Math.max(1, n >> 1); i++) if (g[i] < g[m]) m = i;
  const top = Math.max(...g.slice(m));
  let on = n - 1;
  for (let i = m; i < n; i++) if (g[i] >= g[m] + 0.5 * (top - g[m])) { on = i; break; }
  const r = c.frames.map((_, i) => levRaw(c, 'red', i)), w = Math.max(3, Math.round(60 / S.dt));
  const rm = r.map((_, i) => { let s = 0, k = 0; for (let j = Math.max(0, i - (w >> 1)); j <= Math.min(n - 1, i + (w >> 1)); j++) if (Number.isFinite(r[j])) { s += r[j]; k++; } return k ? s / k : NaN; });
  const ok = rm.filter(Number.isFinite);
  if (!ok.length) return 0;
  const rise = Math.max(...rm.slice(0, on + 1).filter(Number.isFinite), -Infinity) - Math.min(...ok);
  const se = Math.max(noiseSD(r), 1e-4) / Math.sqrt(w);
  return rise / se;
}
// size check: a daughter has at least a fifth of her mother's usual nuclear area (smaller objects are segmentation fragments)
const medArea = (c, k = c.frames.length - 1) => { const a = c.area.slice(0, k + 1).filter(v => v > 0).sort((p, q) => p - q); return a.length ? a[a.length >> 1] : 0; };
const sizeOk = (m, k, kids) => { const ma = medArea(m, k); return !ma || kids.every(d => !(d.area[0] > 0) || d.area[0] >= 0.2 * ma); };
const dist = (x0, y0, x1, y1) => Math.hypot(x1 - x0, y1 - y0);
const PER = ['frames', 'x', 'y', 'area', 'cl', 'cx', 'cy', 'cd'];   // per-point arrays (cl…cd: the linked cilium)
function newCell(t) {
  const c = { id: t.id, src: [t.id], m: t.m.map(a => a.slice()), parent: null, children: [], link: null, gaps: [] };
  for (const k of PER) if (t[k]) c[k] = t[k].slice();
  return c;
}
function appendCell(a, b) {   // b is the same cell as a, picked up again after a gap
  a.gaps.push(a.frames.length);
  for (const k of PER) if (a[k]) a[k].push(...b[k]);
  a.m.forEach((arr, c) => arr.push(...b.m[c]));
  a.src.push(...b.src);
  a.children = b.children; for (const k of a.children) k.parent = a;
  b.dead = true;
}
function splitCell(a, k) {    // a divided after its point k: the rest of the track becomes a daughter
  const d = { id: a.id + '·', src: [a.id], m: a.m.map(arr => arr.splice(k + 1)), parent: a, children: a.children, link: 'split', gaps: [] };
  for (const key of PER) if (a[key]) d[key] = a[key].splice(k + 1);
  for (const c of d.children) c.parent = d;
  a.gaps = a.gaps.filter(g => g <= k); d.gaps = [];
  a.children = [d];
  return d;
}
const endPt = c => { const i = c.frames.length - 1; return { f: c.frames[i], x: c.x[i], y: c.y[i] }; };   // where a mother was last seen
function buildLineage() {
  const B = base.map(newCell), byId = new Map(B.map(b => [b.id, b]));
  base.forEach((t, i) => { const p = t.parentId != null && byId.get(t.parentId); if (p) { B[i].parent = p; B[i].link = 'tm'; p.children.push(B[i]); } });
  info = { tmDiv: B.filter(b => b.children.length).length, cut: 0, div: 0, join: 0, split: 0, rejected: 0, soon: 0, short: 0, cilia: ciliaInfo };
  // TrackMate's own divisions get the same Fucci check; one that fails is cut, so repair can treat the mother as a cell
  // that was lost (often a daughter is really the mother carrying on)
  for (const b of B) if (b.children.length && !divOk(b, b.frames.length - 1, b.children.map(k => [k, 0]))) {
    for (const k of b.children) { k.parent = null; k.link = null; k.cutFrom = endPt(b); }
    b.children = []; info.cut++;
  }
  const [f0, f1] = movieFrames;
  if (S.repair) {
    const near = (a, s) => dist(a.x[a.x.length - 1], a.y[a.y.length - 1], s.x[0], s.y[0]);
    const isStart = s => !s.dead && !s.parent && s.frames[0] > f0;
    // 1. a track that stops before the end: two tracks starting near it soon after are its daughters, one is the same cell
    const queue = B.filter(b => !b.children.length && lastF(b) < f1).sort((a, b) => lastF(a) - lastF(b));
    while (queue.length) {
      const a = queue.shift();
      if (a.dead || a.children.length) continue;
      const fe = lastF(a);
      const cand = B.filter(s => s !== a && isStart(s) && s.frames[0] > fe && s.frames[0] - fe <= S.maxGap && near(a, s) <= S.maxDist)
        .sort((p, q) => near(a, p) - near(a, q));
      if (S.addDiv && cand.length >= 2 && divOk(a, a.frames.length - 1, cand.slice(0, 2).map(s => [s, 0])) && sizeOk(a, a.frames.length - 1, cand.slice(0, 2))) {
        for (const s of cand.slice(0, 2)) { s.parent = a; s.link = 'div'; a.children.push(s); }
        info.div++;
      } else if (cand.length >= 1) {   // one track (or two that fail the checks): the same cell picked up again
        if (cand.length >= 2) info.rejected++;
        appendCell(a, cand[0]); info.join++;
        if (!a.children.length && lastF(a) < f1) { queue.push(a); queue.sort((p, q) => lastF(p) - lastF(q)); }
      }
    }
    // 2. TrackMate often carries a mother on into one daughter: a track that starts beside a running cell, just after a
    //    point on it, is the other daughter, and the running track divides there
    if (S.addDiv && S.splitRunning) {
      for (const s of B.filter(isStart).sort((p, q) => p.frames[0] - q.frames[0])) {
        let best = null;
        for (const a of B) {
          if (a === s || a.dead) continue;
          for (let k = 0; k < a.frames.length - 1; k++) {
            const gap = s.frames[0] - a.frames[k];
            if (gap < 1 || gap > S.maxGap || a.frames[k + 1] < s.frames[0]) continue;
            const d = dist(a.x[k], a.y[k], s.x[0], s.y[0]);
            if (d > S.maxDist || (best && d >= best.d)) continue;
            if (!divOk(a, k, [[s, 0], [a, k + 1]]) || !sizeOk(a, k, [s, { area: [a.area[k + 1]] }])) { info.rejected++; continue; }
            best = { a, k, d };
          }
        }
        if (!best) continue;
        const { a, k } = best;
        if (k < 1) continue;   // not enough of the mother left to call it a cell
        const d = splitCell(a, k);
        B.push(d);
        s.parent = a; s.link = 'split'; a.children.push(s);
        info.split++;
      }
    }
  }
  pruneDivisions(B);
  cells = B.filter(b => !b.dead);
  for (const c of cells) {
    c.n = c.frames.length; c.span = lastF(c) - c.frames[0] + 1;
    c.divOk = c.children.length ? divOk(c, c.frames.length - 1, c.children.map(k => [k, 0])) : null;   // a Fucci division?
  }
  // A track that ends at its green peak before the movie ends has reached mitosis, though its daughters were not tracked
  // (as in a Fucci_Tools table, where each daughter is followed to her own division only). Optional, as a track lost in G2
  // looks the same: green at least the set level and 80% of its late peak in the last four frames, as the analysis page asks
  const movieEnd = Math.max(...cells.map(lastF));
  const endsAtPeak = c => {
    if (!S.endPeak || !scale.green || c.children.length || lastF(c) >= movieEnd || c.n < 6) return false;
    const g = c.frames.map((_, i) => lev(c, 'green', i)).map((_, i, a) => a.slice(Math.max(0, i - 1), i + 2).sort((p, q) => p - q)[1] ?? a[i]);
    const lo = Math.min(...g), late = Math.max(...g.slice(Math.floor(0.4 * g.length))), end = Math.max(...g.slice(-4));
    return end >= S.greenMin && late > lo && end - lo >= 0.8 * (late - lo);
  };
  for (const c of cells) {
    c.endPeak = endsAtPeak(c);
    c.g1 = g1Score(c);
    c.complete = !!c.parent && !!c.parent.divOk && c.span >= S.minLen && (c.children.length >= 2 && !!c.divOk || c.endPeak) &&
      (!S.g1Gate || c.g1 >= S.g1Min);
  }
  nameCells();
}
// Plausibility of every division, whoever made it (the tracker or repair). Segmentation that splits a nucleus for a frame
// or two, or a track that breaks and restarts beside another cell, looks like a division, and the short pieces it leaves
// can be taken for daughters that "divide" again soon after. Two rules from biology, not from any one dataset:
//  1. a cell born at a division cannot divide again within the minimum cycle time (S.minCycle h): both divisions around
//     such a short-lived cell are cut, as either could be the false one;
//  2. a division makes two cells that both carry on: a daughter followed for less than S.minDaughter h, with no
//     daughters of her own, is cut off, unless she is lost at the end of the movie or at the edge of the field.
// A mother left with one daughter is joined to her as one cell (the tracker carried her on, or a track was split in two).
// Cut cells are kept as tracks of their own. Repeated until nothing changes, as a join can make a cell long enough again.
function pruneDivisions(B) {
  const dtH = S.dt / 60, f1 = movieFrames[1], live = () => B.filter(b => !b.dead);
  let X0 = Infinity, X1 = -Infinity, Y0 = Infinity, Y1 = -Infinity;   // the field, from the positions (no spread: too many points)
  for (const t of base) for (let i = 0; i < (t.x || []).length; i++) { const x = t.x[i], y = t.y[i]; if (x < X0) X0 = x; if (x > X1) X1 = x; if (y < Y0) Y0 = y; if (y > Y1) Y1 = y; }
  const e = S.maxDist;
  const spanH = c => (lastF(c) - c.frames[0] + 1) * dtH;
  const lostFree = c => { const i = c.frames.length - 1; return lastF(c) >= f1 || c.x[i] - X0 < e || X1 - c.x[i] < e || c.y[i] - Y0 < e || Y1 - c.y[i] < e; };
  const detach = k => { const m = k.parent; m.children = m.children.filter(q => q !== k); k.parent = null; k.link = null; k.cutFrom = endPt(m); };
  const merge = (a, b) => {   // b carries a on: one cell
    if (b.frames[0] - lastF(a) > 1) a.gaps.push(a.frames.length);
    for (const k of PER) if (a[k]) a[k].push(...b[k]);
    a.m.forEach((arr, c) => arr.push(...b.m[c]));
    a.gaps.push(...b.gaps.map(g => g + a.frames.length - b.frames.length));
    a.src.push(...b.src);
    a.children = b.children; for (const k of a.children) k.parent = a;
    b.dead = true; b.parent = null;
  };
  for (let changed = true, guard = 0; changed && guard < 50; guard++) {
    changed = false;
    if (S.minDaughter > 0) for (const m of live()) if (m.children.length >= 2)
      for (const k of [...m.children]) if (!k.children.length && spanH(k) < S.minDaughter && !lostFree(k)) { detach(k); info.short++; changed = true; }
    if (S.minCycle > 0) for (const c of live()) if (c.parent && c.children.length && spanH(c) < S.minCycle) {
      for (const k of [...c.children]) detach(k);
      detach(c); info.soon++; changed = true;
    }
    for (const m of live()) if (m.children.length === 1 && !m.dead) { merge(m, m.children[0]); changed = true; }
  }
}
// Fucci_Tools names: founders 1, 2, … in order of appearance; daughters a, b (then c …) in order of appearance and position
function nameCells() {
  const roots = cells.filter(c => !c.parent).sort((p, q) => p.frames[0] - q.frames[0] || p.y[0] - q.y[0] || p.x[0] - q.x[0]);
  const walk = (c, name) => {
    c.name = name;
    c.children.sort((p, q) => p.frames[0] - q.frames[0] || p.x[0] - q.x[0]).forEach((k, i) => walk(k, name + String.fromCharCode(97 + i)));
  };
  roots.forEach((r, i) => walk(r, String(i + 1)));
  cells.sort((p, q) => { const a = p.name.match(/^\d+/)[0], b = q.name.match(/^\d+/)[0]; return a - b || (p.name < q.name ? -1 : 1); });
  cells.roots = roots;
}

/* ---------------- settings and update ---------------- */
function readSettings() {
  const num = (id, d) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : d; };
  S = { dt: Math.max(1e-3, num('dt', 20)), cal: Math.max(1e-6, num('cal', 1)), preset: $('preset').value, repair: $('repair').checked, splitRunning: $('splitRunning').checked, addDiv: $('addDiv').checked,
    minCycle: Math.max(0, num('minCycle', 6)), minDaughter: Math.max(0, num('minDaughter', 2)),
    fucciGate: $('fucciGate').checked, greenMin: num('greenMin', 0.25), endPeak: $('endPeak').checked, g1Gate: $('g1Gate').checked, g1Min: Math.max(0, num('g1Min', G1_MIN_DEFAULT)), maxGap: Math.max(1, Math.round(num('maxGap', 2))), maxDist: Math.max(0, num('maxDist', 40)), minLen: Math.max(2, Math.round(num('minLen', 10))),
    exportSet: $('exportSet').value, ciliaFeat: $('ciliaFeat').value, ciliaMax: Math.max(0, num('ciliaMax', 10)), ch: {}, plot: {} };
  for (const r of ROLES) {
    const c = +$('ch-' + r.k).value;
    S.ch[r.k] = r.k === 'cilia' ? (inp.cilia ? c : 0) : base.length && c > base[0].m.length ? 0 : c;
    S.plot[r.k] = $('pl-' + r.k).checked;
  }
  THEME = $('theme').value;
}
// colour scale per channel over the whole movie (1st to 99th percentile of the cell means), so cells can be compared
let scale = {};
function setScales() {
  scale = {};
  for (const k of ['red', 'green', 'cyan']) {
    const c = S.ch[k];
    if (!c) continue;
    const v = base.flatMap(t => t.m[c - 1]).filter(Number.isFinite).sort((a, b) => a - b);
    if (v.length > 1) scale[k] = [v[Math.floor(0.01 * (v.length - 1))], v[Math.floor(0.99 * (v.length - 1))]];
  }
}
const lev = (c, k, i) => { const s = scale[k]; if (!s) return 0; const v = c.m[S.ch[k] - 1][i]; return Number.isFinite(v) ? Math.max(0, Math.min(1, (v - s[0]) / (s[1] - s[0] || 1))) : 0; };
// tree colour: red and green as measured, averaged over 3 frames to steady the frame-to-frame noise
const lev3 = (c, k, i) => { let s = 0, n = 0; for (let j = Math.max(0, i - 1); j <= Math.min(c.frames.length - 1, i + 1); j++) { s += lev(c, k, j); n++; } return s / n; };
const rgbAt = (c, i) => `rgb(${255 * lev3(c, 'red', i) | 0},${255 * lev3(c, 'green', i) | 0},0)`;

function update() {
  readSettings();
  if (!base.length) return;
  for (const t of base) if (t.xr) {   // TrackMate positions → pixels
    const k = inp.tracks.calibrated ? 1 / S.cal : 1;
    t.x = t.xr.map(v => v * k); t.y = t.yr.map(v => v * k);
  }
  linkCilia();
  setScales();
  buildLineage();
  const comp = cells.filter(c => c.complete);
  $('dataSummary').innerHTML = `<b>${base.length}</b> tracks · ${base.reduce((s, t) => s + t.frames.length, 0).toLocaleString()} points · ` +
    `${movieFrames[1]} frames · <b>${comp.length}</b> complete cycle${comp.length === 1 ? '' : 's'}`;
  // most divisions inferred by repair, not found by the tracker: the trees are largely the page's guesses
  // (a division the tracker also made, cut by the Fucci check and found again by repair with another partner, is the tracker's)
  const pid = new Map(base.map(t => [t.id, t.parentId]));
  const byRepair = (m, k) => (k.link === 'div' || k.link === 'split') && !m.src.includes(pid.get(k.src[0]));
  const divs = cells.filter(c => c.children.length), added = divs.filter(c => c.children.some(k => byRepair(c, k))).length;
  if (divs.length >= 10 && added > divs.length / 2)
    $('dataSummary').innerHTML += `<div class="warn">${added} of ${divs.length} divisions were added by repair, not found by the tracker, so these lineages are largely inferred. Check some against the movie, or track with division detection (untick Add missed divisions to see the tracker's own).</div>`;
  $('exportBtn').disabled = $('analysisBtn').disabled = $('mdfBtn').disabled = !cells.length;
  for (const v of ['lineage', 'branches']) dirty.add(v);
  render();
}
function render() {
  if (!dirty.has(activeView)) return;
  dirty.delete(activeView);
  const el = $('v-' + activeView);
  if (!cells.length) { el.innerHTML = '<div class="panel empty">Load TrackMate output (the XML file, or the spots and edges tables) or FluoroFate\'s per-frame cells table, or choose an example.</div>'; return; }
  (activeView === 'lineage' ? viewLineage : viewCells)(el);
}

/* ---------------- view: lineage trees ---------------- */
function viewLineage(el) {
  const dtH = S.dt / 60, comp = cells.filter(c => c.complete), cyc = comp.map(c => c.span * dtH);
  const res = [['Tracks', base.length], ['Cells after repair', cells.length], ['Lineages', cells.roots.length],
    ['Divisions in the tracking', info.tmDiv], ['Divisions added', `${info.div + info.split} <small>(${info.div} at track ends, ${info.split} beside a running track)</small>`],
    ['Tracked divisions cut', `${info.cut} <small>(failed the Fucci check)</small>`],
    ['Gaps joined', info.join], ['Divisions cut as implausible', `${info.soon + info.short} <small>(${info.soon} around a cell that divided again too soon, ${info.short} daughters followed too briefly)</small>`], ['Divisions rejected', `${info.rejected} <small>(candidates failing the Fucci or size check)</small>`], ['Complete cycles', comp.length], ...(info.cilia ? [['Cilia linked', `${info.cilia.linked} <small>of ${info.cilia.total} · ${fx(100 * info.cilia.withCil, 0)}% of cell frames have one</small>`]] : []), ['Cycle length', comp.length ? `${fx(mean(cyc))} <small>± ${fx(sd(cyc))} h</small>` : '–']]
    .map(([k, v]) => `<div><div class="k">${k}</div><div class="v">${v}</div></div>`).join('');
  let row = 0;
  const rects = [], solid = [], dashed = [], text = [], Y = new Map();
  const place = c => {   // leaves in order, a mother centred between her daughters
    if (!c.children.length) { Y.set(c, row++); return; }
    c.children.forEach(place);
    Y.set(c, mean(c.children.map(k => Y.get(k))));
  };
  for (const r of cells.roots) { place(r); row += 0.6; }
  const tx = f => (f - 1) * dtH, tMax = tx(movieFrames[1]) + dtH;
  for (const c of cells) {
    const y = Y.get(c);
    c.frames.forEach((f, i) => rects.push([tx(f) - dtH / 2, tx(f) + dtH / 2, y - 0.32, y + 0.32, rgbAt(c, i)]));
    for (const g of c.gaps) dashed.push([tx(c.frames[g - 1]) + dtH / 2, y, tx(c.frames[g]) - dtH / 2, y, col('sub')]);
    if (c.children.length) {
      const xe = tx(lastF(c)) + dtH / 2;
      for (const k of c.children) {
        const L = k.link === 'tm' ? solid : dashed;
        L.push([xe, y, xe, Y.get(k), col('fg')], [xe, Y.get(k), tx(k.frames[0]) - dtH / 2, Y.get(k), col('fg')]);
      }
    }
    if (LIN.labels) text.push([tx(lastF(c)) + dtH, y + 0.3, c.name + (c.complete ? ' ✓' : ''), 'start', c.complete ? col('fg') : col('sub')]);
  }
  const H = Math.min(6000, Math.max(160, row * 11 + 56));
  CSV.cycles = { name: 'Complete_cycles.csv', text: toCSV(['Track', 'First_frame', 'Last_frame', 'Cycle_h', 'Mother', 'Daughters', 'Division_at_start', 'Division_at_end'],
    comp.map(c => [c.name, c.frames[0], lastF(c), c.span * dtH, c.parent.name, c.children.map(k => k.name).join(' '), linkName(c.link), c.children.length ? linkName(c.children[0].link) : 'track ends at peak green'])) };
  el.innerHTML = card('Lineage trees', `${cells.roots.length} lineages · colour: measured red and green · dashed: links added by repair`, csvTool('cycles', 'Complete cycles CSV') + figTools('pLin', 'Lineages'),
    `<div class="ctlrow"><label><input type="checkbox" id="lLab" ${LIN.labels ? 'checked' : ''}> cell names (✓ complete cycle)</label></div><div class="results">${res}</div>` +
    svgPlot({ id: 'pLin', w: 820, h: H, m: { l: 20, r: LIN.labels ? 50 : 12 }, x: { min: -dtH, max: tMax + (LIN.labels ? 4 * dtH : 0), label: 'Time (h)' },
      y: { min: row, max: -0.8, ticks: [] }, layers: [{ segs: solid, w: 1 }, { segs: dashed, w: 1, dash: '3 2' }, { rects }, { text, fs: 8 }] }));
  $('lLab').onchange = e => { LIN.labels = e.target.checked; dirty.add('lineage'); render(); };
}
const linkName = l => ({ tm: 'TrackMate', div: 'added (track ends)', split: 'added (beside a running track)' })[l] || '';

/* ---------------- view: cells table ---------------- */
function viewCells(el) {
  const dtH = S.dt / 60;
  const rows = cells.map(c => [c.name, c.frames[0], lastF(c), c.n, c.span * dtH, c.parent ? c.parent.name : '', c.children.map(k => k.name).join(' '),
    linkName(c.link), c.gaps.length, c.complete ? 1 : 0, c.src.join(' '), mean(c.area.filter(a => a > 0)) * S.cal ** 2]);
  CSV.cells = { name: 'Cells.csv', text: toCSV(['Track', 'First_frame', 'Last_frame', 'Points', 'Duration_h', 'Mother', 'Daughters', 'Division_at_start', 'Gaps_joined', 'Complete_cycle', 'TrackMate_tracks', 'Mean_area'], rows) };
  el.innerHTML = card('Cells', 'click a row for its intensity trace', csvTool('cells'),
    `<div class="tblwrap"><table class="tbl" id="cellTbl"><thead><tr><th>cell</th><th>frames</th><th>duration (h)</th><th>mother</th><th>daughters</th><th>division at start</th><th>gaps joined</th><th>complete</th><th>TrackMate tracks</th></tr></thead><tbody>${cells.map((c, i) =>
      `<tr data-i="${i}"><td>${esc(c.name)}</td><td>${c.frames[0]}–${lastF(c)}</td><td>${fx(c.span * dtH)}</td><td>${c.parent ? esc(c.parent.name) : ''}</td><td>${esc(c.children.map(k => k.name).join(', '))}</td><td>${linkName(c.link)}</td><td>${c.gaps.length || ''}</td><td>${c.complete ? '✓' : ''}</td><td>${esc(c.src.join(', '))}</td></tr>`).join('')}</tbody></table></div>`);
  $('cellTbl').addEventListener('click', e => { const r = e.target.closest('tr[data-i]'); if (r) showTrace(cells[+r.dataset.i]); });
}
// one cell's channels, each scaled 0–1 within the cell as in Fucci_Tools
function showTrace(c) {
  const dtH = S.dt / 60, xs = c.frames.map(f => (f - c.frames[0]) * dtH), layers = [], legend = [];
  for (const { k } of ROLES) {
    if (!S.ch[k] || !S.plot[k] || (k === 'cilia' && !c.cl)) continue;
    const v = k === 'cilia' ? c.cl : c.m[S.ch[k] - 1], lo = Math.min(...v.filter(Number.isFinite)), hi = Math.max(...v.filter(Number.isFinite));
    const y = v.map(a => (a - lo) / (hi - lo || 1));
    const cc = PAL[THEME][k] || ROLE_COL[k];
    layers.push({ line: true, x: xs, y, c: cc, w: 1.6, dash: k === 'cilia' ? '4 3' : undefined }, { pts: true, x: xs, y, c: cc, r: 2, open: true });
    legend.push([cc, k === 'cilia' ? 'Cilia length' : `${ROLES.find(r => r.k === k).name} (Ch${S.ch[k]})`]);
  }
  $('bigBody').innerHTML = `<h3>${esc(c.name)} <span class="sub">frames ${c.frames[0]}–${lastF(c)}${c.complete ? ' · complete cycle' : ''}</span></h3>` +
    svgPlot({ id: 'pTrace', w: 760, h: 320, x: { min: 0, max: Math.max(dtH, xs[xs.length - 1]), label: 'Time (h)' }, y: { min: 0, max: 1.05, label: 'Normalised intensity' }, layers, legend }) +
    `<div style="text-align:right">${figTools('pTrace', 'Trace_' + c.name)}</div>`;
  $('big').showModal();
}

/* ---------------- export ---------------- */
// Fucci_Tools results table: ChN_Mean is image channel N; founders are mothers (Mother? = 1)
function buildTable() {
  const C = base[0].m.length, img = inp.stack ? inp.stack.name : inp.tracks.name.replace(/\.(csv|txt|xml)$/i, '');
  const cil = !!(inp.cilia && cells.length && cells[0].cl);   // Fucci_Tools cilia columns; 0 where a cell has no cilium
  // frames are written from 1, as in Fucci_Tools and ImageJ (TrackMate and FluoroFate count from 0)
  // all lineages; those with a division (every division left has passed the Fucci check, if it is on); or with a complete cycle
  const rows = [], off = frameOff();
  let num = 1;
  for (const r of cells.roots.filter(keepRoot)) {
    (function walk(c) {
      c.frames.forEach((f, i) => rows.push([num++, img, c.name, c.parent ? 0 : 1, f + off, +c.x[i].toFixed(2), +c.y[i].toFixed(2), ...c.m.map(a => a[i]),
        ...(cil ? [+c.cx[i].toFixed(2), +c.cy[i].toFixed(2), c.cd[i], c.cl[i]] : []), c.complete ? 1 : 0]));
      c.children.forEach(walk);
    })(r);
  }
  const hdr = [' ', 'Image_ID', 'Track', 'Mother?', 'Frame', 'X', 'Y', ...Array.from({ length: C }, (_, c) => `Ch${c + 1}_Mean`),
    ...(cil ? ['Cilia_COMX', 'Cilia_COMY', 'Distance_to_Cilia_(um)', 'Length'] : []),
    // this page's verdict, so the analysis page uses the same complete cycles (it has no Fucci check, G1 test or minimum
    // length of its own for lineage tables); last, so programs that read Fucci_Tools columns by position are unaffected
    'Complete_Cycle'];
  return { name: img.replace(/\.(tif|tiff)$/i, '') + '_Results.csv', csv: toCSV(hdr, rows) };
}
function exportTable() { const t = buildTable(); download(t.name, t.csv, 'text/csv'); }
const frameOff = () => movieFrames[0] < 1 ? 1 - movieFrames[0] : 0;
const keepRoot = r => S.exportSet === 'all' || (function any(c) { return (S.exportSet === 'div' ? c.children.length > 0 : c.complete) || c.children.some(any); })(r);

// MTrackJ data file of the lineages, to check the tracking on the movie in ImageJ (Plugins › Tracking › MTrackJ › Load).
// It numbers cells as the analysis page's phase-call file does, so the two can be shown together (Load one, Import the
// other): each family is a cluster numbered as in the table (3, 3a, 3b … → cluster 3), and in it the founder is track 1
// and the daughters of track k are 2k (a) and 2k + 1 (b), so 3a is track 2 and 3b track 3 (in the phase-call file their
// runs are 21, 22 … and 31, 32 …). A cell named with a third daughter letter (c …) gets a cluster of its own. Cells are
// cyan if they are a complete cycle and grey if not. The last cluster holds the divisions, each a two-point track from
// where the mother was last seen to the daughter's first point: white if the tracking gave it, magenta if repair added
// it, orange if it was cut (failed the Fucci check, or too soon or too short to be real). Same lineages as the table
// export; coordinates are the table's pixels; frames from 1. Written in the MTrackJ 1.5.1 format.
const MDF_COL = { complete: '00E5FF', other: 'A0A0A0', tracked: 'FFFFFF', repair: 'FF00FF', cut: 'FF8C00' };
function exportMdf() {
  const img = inp.stack ? inp.stack.name : inp.tracks.name.replace(/\.(csv|txt|xml)$/i, ''), off = frameOff();
  const pid = new Map(base.map(t => [t.id, t.parentId]));
  const byRepair = (m, k) => (k.link === 'div' || k.link === 'split') && !m.src.includes(pid.get(k.src[0]));
  const fams = new Map(), kept = new Set();
  let top = 0, extra = 0;
  const roots = cells.roots.filter(keepRoot);
  for (const r of roots) top = Math.max(top, +r.name);
  for (const r of roots) (function walk(c) {
    kept.add(c);
    const m = /^(\d+)([ab]*)$/.exec(c.name);
    const fam = m ? +m[1] : top + ++extra, id = m ? [...m[2]].reduce((k, l) => 2 * k + (l === 'b' ? 1 : 0), 1) : 1;
    if (!fams.has(fam)) fams.set(fam, []);
    fams.get(fam).push({ c, id });
    c.children.forEach(walk);
  })(r);
  const P = (p, f, x, y) => `Point ${p} ${(+x).toFixed(1)} ${(+y).toFixed(1)} 1.0 ${(f + off).toFixed(1)} 1.0`;
  const L = ['MTrackJ 1.5.1 Data File', 'Displaying true true true 1 2 0 0 100 10 0 0 0 2 1 12 0 true false false false', 'Assembly 1 FFFFFF'];
  for (const [fam, list] of [...fams].sort((a, b) => a[0] - b[0])) {
    L.push(`Cluster ${fam} FFFFFF`);
    for (const { c, id } of list.sort((a, b) => a.id - b.id)) {
      L.push(`Track ${id} ${c.complete ? MDF_COL.complete : MDF_COL.other} true`);
      c.frames.forEach((f, i) => L.push(P(i + 1, f, c.x[i], c.y[i])));
    }
  }
  const links = [];
  for (const c of kept) {
    if (c.parent) { const e = endPt(c.parent); links.push([byRepair(c.parent, c) ? MDF_COL.repair : MDF_COL.tracked, e, c]); }
    if (c.cutFrom) links.push([MDF_COL.cut, c.cutFrom, c]);
  }
  if (links.length) {
    L.push(`Cluster ${Math.max(top + extra, ...fams.keys()) + 1} FFFFFF`);
    links.forEach(([col, e, c], n) => L.push(`Track ${n + 1} ${col} true`, P(1, e.f, e.x, e.y), P(2, c.frames[0], c.x[0], c.y[0])));
  }
  L.push('End of MTrackJ Data File');
  download(img.replace(/\.(tif|tiff)$/i, '') + '_lineages.mdf', L.join('\n') + '\n', 'text/plain');
}

// Open the table in the analysis page, with this page's time step, pixel size, reporter and channels. The analysis page
// opens in a new tab and asks for the table once it has loaded ('fucci-ready'); the table is then passed to it directly, so
// nothing is uploaded, and it works with both pages opened from disk (the analysis repo beside this one) or online
const ANALYSIS_URL = location.protocol === 'file:' ? new URL('../mortlab-fucci-analysis/index.html', location.href).href
  : 'https://richiemort79.github.io/mortlab-fucci-analysis/';
function openInAnalysis() {
  const t = buildTable(), w = window.open(ANALYSIS_URL);
  if (!w) { alert('The browser blocked the new tab. Allow pop-ups for this page, or download the table instead.'); return; }
  const msg = { type: 'fucci-table', name: t.name, csv: t.csv, dt: S.dt, cal: S.cal, preset: S.preset, ch: S.ch, plot: S.plot };
  const target = ANALYSIS_URL.startsWith('file:') ? '*' : new URL(ANALYSIS_URL).origin;   // a page on disk has no origin to name
  const onReady = e => {
    if (e.source !== w || !e.data || e.data.type !== 'fucci-ready') return;
    window.removeEventListener('message', onReady);
    w.postMessage(msg, target);
  };
  window.addEventListener('message', onReady);
}

/* ---------------- wiring ---------------- */
$('dropCilia').addEventListener('click', () => $('fileCilia').click());
$('dropCilia').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('fileCilia').click(); } });
$('fileCilia').addEventListener('change', e => { if (e.target.files.length) addFiles([...e.target.files], 'cilia'); e.target.value = ''; });
$('drop').addEventListener('click', () => $('file').click());
$('drop').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } });
$('file').addEventListener('change', e => { if (e.target.files.length) addFiles([...e.target.files]); e.target.value = ''; });
const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
for (const ev of ['dragenter', 'dragover']) window.addEventListener(ev, e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); e.dataTransfer.dropEffect = 'copy';
  const c = !!e.target.closest('#dropCilia');   // files dropped on the cilia box are cilia, anywhere else nuclei
  $('dropCilia').classList.toggle('over', c); $('drop').classList.toggle('over', !c);
});
const unOver = () => { $('drop').classList.remove('over'); $('dropCilia').classList.remove('over'); };
window.addEventListener('dragleave', e => { if (!e.relatedTarget) unOver(); });
window.addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); unOver();
  if (e.dataTransfer.files.length) addFiles([...e.dataTransfer.files], e.target.closest('#dropCilia') ? 'cilia' : 'nuclei');
});
$('controls').addEventListener('change', e => {
  if (e.target.id === 'example' || e.target.id === 'exampleErr') { if ($('example').value) loadExample(); }
  else if (e.target.id !== 'file' && e.target.id !== 'fileCilia') update();
});
// simulated cells with known lineage, written as TrackMate tracks (tools/make_test_data.py)
async function loadExample() {
  const ex = $('example').value, real = ex === 'real', withCilia = ex === 'arl' || ex === 'arlcilia' || real;   // simulated Arl13b loads with its cilia
  // real: tracked Arl13b-Fucci2a cells (the analysis page's example), converted by tools/fucci_tools_to_trackmate.py
  const name = real ? 'real/Arl13bCerulean-Fucci2a.xml' : withCilia ? `simulator/TrackMateSim_arl_${$('exampleErr').value}.xml` : `simulator/TrackMateSim_${ex}_${$('exampleErr').value}.csv`;
  const ciliaName = real ? 'real/Arl13bCerulean-Fucci2a_cilia_spots.csv' : 'simulator/TrackMateSim_arl_cilia_spots.csv';
  $('dataSummary').textContent = 'Loading example…';
  try {
    inp.tracks = inp.labels = inp.stack = inp.tm = inp.cilia = null;
    $('ciliaCtl').hidden = true;
    $('dt').value = 20; $('cal').value = 1;
    $('preset').value = withCilia ? 'arl' : ex.replace(/_nd$/, '');   // the example's reporter, as on the analysis page
    $('endPeak').checked = real;   // hand-tracked daughters stop at their own division
    $('exportSet').value = ex === 'sa_nd' ? 'all' : 'complete';   // keeps the cells that never divide, which have no cycle
    const file = async p => new File([await getExample(p)], p.split('/').pop());
    await addFiles([await file(name)]);
    if (withCilia) await addFiles([await file(ciliaName)], 'cilia');
  } catch (e) { $('dataSummary').innerHTML = `<div class="warn">Could not load the example (${esc(e.message)}).</div>`; }
}
async function getExample(name) {
  {
    let text;
    try {
      const r = await fetch('examples/' + name);
      if (!r.ok) throw new Error(r.status + ' ' + r.statusText);
      text = await r.text();
    } catch (e) {   // opened from disk: browsers block fetch() there, but a script copy of the example still loads
      const key = name.split('/').pop();
      if (!(window.EXAMPLES && EXAMPLES[key])) await new Promise((ok, fail) => {
        const s = document.createElement('script');
        s.src = 'examples/' + (/\.xml$/.test(name) ? name + '.js' : name.replace(/\.csv$/, '.js'));
        s.onload = ok; s.onerror = () => fail(e);
        document.head.appendChild(s);
      });
      text = EXAMPLES[key];
    }
    return text;
  }
}
$('exportBtn').addEventListener('click', exportTable);
$('mdfBtn').addEventListener('click', exportMdf);
$('analysisBtn').addEventListener('click', openInAnalysis);
$('tabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-v]');
  if (!b) return;
  activeView = b.dataset.v;
  for (const x of $('tabs').querySelectorAll('button')) x.setAttribute('aria-selected', x === b ? 'true' : 'false');
  for (const v of document.querySelectorAll('.view')) v.classList.toggle('on', v.id === 'v-' + activeView);
  render();
});
$('bigClose').addEventListener('click', () => $('big').close());
$('big').addEventListener('click', e => { if (e.target === $('big')) $('big').close(); });
fillChannels(5);
showInputs();
readSettings();
dirty.add('lineage'); render();
