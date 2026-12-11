// Shared helpers from the Fucci analysis page: palette, formatting, statistics, SVG plots and downloads
'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const PAL = {
  dark: { cyan: '#3cd7ff', green: '#4cdc4c', red: '#ff5a5a', yellow: '#ffdc32', blue: '#7d8cff', white: '#ebebeb',
    accent: '#4f9cf0', fit: '#ff7a5c', grey: '#8a8a8a', bg: '#0d0d0d', fg: '#e8e8e8', grid: '#242424', axis: '#5a5a5a', sub: '#9a9a9a' },
  light: { cyan: '#0096c0', green: '#1e9a1e', red: '#d62828', yellow: '#d4a800', blue: '#4a5ad8', white: '#a8a8a8',
    accent: '#2166ac', fit: '#d6604d', grey: '#9a9a9a', bg: '#ffffff', fg: '#222222', grid: '#e6e6e6', axis: '#888888', sub: '#666666' },
};
let THEME = 'dark';
const col = name => PAL[THEME][name];
const CSV = {};           // downloadable tables, by key

const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
function sd(a) { if (a.length < 2) return NaN; const m = mean(a); return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1)); }
const fx = (v, d = 2) => Number.isFinite(v) ? v.toFixed(d) : '–';

/* ---------------- SVG plotting ---------------- */
let plotId = 0;
function niceTicks(lo, hi, n = 5) {
  const span = hi - lo || 1, raw = span / n, mag = 10 ** Math.floor(Math.log10(raw)), r = raw / mag;
  const step = (r < 1.5 ? 1 : r < 3 ? 2 : r < 7 ? 5 : 10) * mag, out = [];
  for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toPrecision(12));
  return out;
}
function logTicks(lo, hi) {
  const out = [];
  for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++)
    for (const m of [1, 2, 5]) { const v = m * 10 ** e; if (v >= lo * 0.999 && v <= hi * 1.001) out.push(v); }
  return out;
}
const tickLabel = v => { const a = Math.abs(v); return a === 0 ? '0' : a >= 1e5 || a < 1e-3 ? v.toExponential(0) : String(+v.toPrecision(4)); };

// o: { w, h, m:{l,r,t,b}, x:{min,max,log,label,ticks,tickFmt}, y:{...}, layers:[...], small, id }
function svgPlot(o) {
  const w = o.w || 420, h = o.h || 240, small = !!o.small;
  const m = Object.assign(small ? { l: 26, r: 6, t: 6, b: 16 } : { l: 52, r: 12, t: 10, b: 40 }, o.m || {});
  const X = o.x, Y = o.y, pw = w - m.l - m.r, ph = h - m.t - m.b;
  const tf = (ax, v) => ax.log ? Math.log10(v) : v;
  const sx = v => m.l + (tf(X, v) - tf(X, X.min)) / (tf(X, X.max) - tf(X, X.min)) * pw;
  const sy = v => m.t + ph - (tf(Y, v) - tf(Y, Y.min)) / (tf(Y, Y.max) - tf(Y, Y.min)) * ph;
  const id = o.id || 'p' + (++plotId), clip = id + 'c', fs = small ? 8 : 11;
  const P = [];
  P.push(`<svg class="plot" id="${id}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" font-family="Roboto, Helvetica, Arial, sans-serif" font-size="${fs}">`);
  P.push(`<rect width="${w}" height="${h}" fill="${col('bg')}"/>`);
  P.push(`<defs><clipPath id="${clip}"><rect x="${m.l}" y="${m.t}" width="${pw}" height="${ph}"/></clipPath></defs>`);
  const xt = X.ticks || (X.log ? logTicks(X.min, X.max) : niceTicks(X.min, X.max, small ? 4 : 6));
  const yt = Y.ticks || (Y.log ? logTicks(Y.min, Y.max) : niceTicks(Y.min, Y.max, small ? 3 : 5));
  const xf = X.tickFmt || tickLabel, yf = Y.tickFmt || tickLabel;
  for (const v of xt) { const p = sx(v); if (p < m.l - 0.5 || p > m.l + pw + 0.5) continue;
    P.push(`<line x1="${p}" x2="${p}" y1="${m.t}" y2="${m.t + ph}" stroke="${col('grid')}"/>`);
    P.push(`<text x="${p}" y="${m.t + ph + (small ? 9 : 14)}" text-anchor="middle" fill="${col('sub')}">${esc(xf(v))}</text>`); }
  for (const v of yt) { const p = sy(v); if (p < m.t - 0.5 || p > m.t + ph + 0.5) continue;
    P.push(`<line x1="${m.l}" x2="${m.l + pw}" y1="${p}" y2="${p}" stroke="${col('grid')}"/>`);
    P.push(`<text x="${m.l - 4}" y="${p + fs * 0.35}" text-anchor="end" fill="${col('sub')}">${esc(yf(v))}</text>`); }
  P.push(`<g clip-path="url(#${clip})">`);
  for (const L of o.layers || []) {
    const c = L.c || col('fg');
    if (L.band) {
      const up = [], dn = [];
      L.x.forEach((x, i) => { if (Number.isFinite(L.lo[i]) && Number.isFinite(L.hi[i])) { up.push(`${sx(x)},${sy(L.hi[i])}`); dn.push(`${sx(x)},${sy(L.lo[i])}`); } });
      if (up.length) P.push(`<polygon points="${up.join(' ')} ${dn.reverse().join(' ')}" fill="${c}" fill-opacity="${L.op ?? 0.22}" stroke="none"/>`);
    } else if (L.line) {
      let d = '', pen = false;
      L.x.forEach((x, i) => {
        const y = L.y[i];
        if (!Number.isFinite(y) || !Number.isFinite(x) || (Y.log && y <= 0) || (X.log && x <= 0)) { pen = false; return; }
        d += `${pen ? 'L' : 'M'}${sx(x).toFixed(2)},${sy(y).toFixed(2)}`; pen = true;
      });
      if (d) P.push(`<path d="${d}" fill="none" stroke="${c}" stroke-width="${L.w ?? 1.5}" ${L.dash ? `stroke-dasharray="${L.dash}"` : ''} stroke-opacity="${L.op ?? 1}" stroke-linejoin="round"/>`);
    } else if (L.pts) {
      const r = L.r ?? 2;
      L.x.forEach((x, i) => {
        const y = L.y[i];
        if (!Number.isFinite(y) || (Y.log && y <= 0) || (X.log && x <= 0)) return;
        P.push(L.open ? `<circle cx="${sx(x).toFixed(2)}" cy="${sy(y).toFixed(2)}" r="${r}" fill="none" stroke="${L.cs ? L.cs[i] : c}" stroke-width="0.8"/>`
          : `<circle cx="${sx(x).toFixed(2)}" cy="${sy(y).toFixed(2)}" r="${r}" fill="${L.cs ? L.cs[i] : c}" fill-opacity="${L.op ?? 1}"/>`);
      });
    } else if (L.rects) {
      for (const [x0, x1, y0, y1, rc] of L.rects) {
        const a = sx(x0), b = sx(x1), ya = sy(y0), yb = sy(y1), top = Math.min(ya, yb);
        P.push(`<rect x="${a.toFixed(2)}" y="${top.toFixed(2)}" width="${Math.max(0.3, b - a).toFixed(2)}" height="${Math.max(0.3, Math.abs(ya - yb)).toFixed(2)}" fill="${rc}"/>`);
      }
    } else if (L.segs) {
      for (const [x0, y0, x1, y1, sc] of L.segs)
        P.push(`<line x1="${sx(x0).toFixed(2)}" y1="${sy(y0).toFixed(2)}" x2="${sx(x1).toFixed(2)}" y2="${sy(y1).toFixed(2)}" stroke="${sc || c}" stroke-width="${L.w ?? 1}" stroke-opacity="${L.op ?? 1}"${L.dash ? ` stroke-dasharray="${L.dash}"` : ''}/>`);
    } else if (L.text) {
      for (const [x, y, s, anchor, tc] of L.text)
        P.push(`<text x="${sx(x).toFixed(2)}" y="${sy(y).toFixed(2)}" text-anchor="${anchor || 'start'}" fill="${tc || c}" font-size="${L.fs || fs}">${esc(s)}</text>`);
    }
  }
  P.push('</g>');
  P.push(`<rect x="${m.l}" y="${m.t}" width="${pw}" height="${ph}" fill="none" stroke="${col('axis')}"/>`);
  if (X.label) P.push(`<text x="${m.l + pw / 2}" y="${h - (small ? 2 : 6)}" text-anchor="middle" fill="${col('fg')}">${esc(X.label)}</text>`);
  if (Y.label) P.push(`<text transform="translate(${small ? 8 : 13},${m.t + ph / 2}) rotate(-90)" text-anchor="middle" fill="${col('fg')}">${esc(Y.label)}</text>`);
  if (o.legend) {
    let lx = m.l + 8;
    for (const [c, s] of o.legend) {
      P.push(`<rect x="${lx}" y="${m.t + 6}" width="10" height="3" fill="${c}"/><text x="${lx + 14}" y="${m.t + 10}" fill="${col('fg')}">${esc(s)}</text>`);
      lx += 22 + s.length * fs * 0.55;
    }
  }
  if (o.note) P.push(`<text x="${m.l + pw - 6}" y="${m.t + 14}" text-anchor="end" fill="${col('fg')}">${o.note.split('\n').map((s, i) => `<tspan x="${m.l + pw - 6}" dy="${i ? 1.25 : 0}em">${esc(s)}</tspan>`).join('')}</text>`);
  P.push('</svg>');
  return P.join('');
}

/* ---------------- downloads ---------------- */
function download(name, data, type) {
  const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function svgText(id) { return '<?xml version="1.0" encoding="UTF-8"?>\n' + document.getElementById(id).outerHTML.replace(' class="plot"', ''); }
function savePNG(id, name) {
  const el = document.getElementById(id), vb = el.viewBox.baseVal, k = 3;
  const img = new Image();
  img.onload = () => {
    const c = document.createElement('canvas'); c.width = vb.width * k; c.height = vb.height * k;
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    c.toBlob(b => download(name, b));
  };
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgText(id));
}
function toCSV(header, rows) {
  const q = v => { const s = typeof v === 'number' ? (Number.isFinite(v) ? String(+v.toPrecision(8)) : 'NaN') : String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [header.map(q).join(','), ...rows.map(r => r.map(q).join(','))].join('\n') + '\n';
}
const figTools = (id, name) => `<button type="button" class="mini" data-svg="${id}" data-name="${name}">SVG</button><button type="button" class="mini" data-png="${id}" data-name="${name}">PNG</button>`;
const csvTool = (key, label = 'CSV') => `<button type="button" class="mini" data-csv="${key}">${label}</button>`;
function card(title, sub, tools, inner, cls = '') {
  return `<div class="panel card ${cls}"><h3>${title}${sub ? ` <span class="sub">${sub}</span>` : ''}<span class="tools">${tools || ''}</span></h3>${inner}</div>`;
}
document.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.svg) download(b.dataset.name + '.svg', svgText(b.dataset.svg), 'image/svg+xml');
  else if (b.dataset.png) savePNG(b.dataset.png, b.dataset.name + '.png');
  else if (b.dataset.csv && CSV[b.dataset.csv]) download(CSV[b.dataset.csv].name, CSV[b.dataset.csv].text, 'text/csv');
});
