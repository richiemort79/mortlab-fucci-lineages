#!/usr/bin/env python3
"""Make TrackMate-style test tracks from a Fucci simulator results table, whose lineage is known.

  python3 tools/make_test_data.py FucciSim_sa_20min_Results.csv examples/simulator/TrackMateSim_sa

Writes the columns of FluoroFate's trackmate_tracks.csv (track_id, t from 0, y, x, parent_track_id) plus
MEAN_INTENSITY_CHn, so no images are needed, in four versions with the links broken as TrackMate breaks them:
  _linked  every division linked (parent_track_id filled in)
  _nolink  no division links
  _carry   the mother's track carries on into one daughter; the other daughter starts a new track
  _gaps    as _carry, with random one-frame gaps that break tracks into pieces
and _complete_cycles.txt, the true complete cycles (cell, first frame, last frame; frames from 1).
If the table has cilia (a Length column, as from the Arl13b-Fucci2a simulator), each version is also written as a TrackMate
XML file (positions in µm at 0.42 µm/px, 20 min frames), and the cilia as a TrackMate spots table (_cilia_spots.csv) with a
spot a few µm from each nucleus that has a cilium, ELLIPSE_MAJOR = its length, plus stray spots as debris.
With --native-csv the linked version is also written as TrackMate spots and edges tables (for testing that reader).
Each CSV also gets a .js copy, so the page can load the examples when it is opened from disk (file://), where
browsers block fetch().
"""
import csv, sys, random, collections, json, os, math

args = [a for a in sys.argv[1:] if not a.startswith('--')]
src, out, native_csv = args[0], args[1], '--native-csv' in sys.argv
PIX, DT = 0.42, 20
rows = list(csv.reader(open(src)))
h = rows[0]; ix = {k: i for i, k in enumerate(h)}
ch = [k for k in h if k.endswith('_Mean')]
T = collections.OrderedDict()
for r in rows[1:]:
    T.setdefault(r[ix['Track']], []).append((int(r[ix['Frame']]), float(r[ix['X']]), float(r[ix['Y']]), [r[ix[c]] for c in ch]))
cil = 'Length' in ix
LEN = {(int(r[ix['Frame']]), float(r[ix['X']]), float(r[ix['Y']])): float(r[ix['Length']]) for r in rows[1:]} if cil else {}
names = list(T)
par = {n: (n[:-1] if n[-1].isalpha() and n[:-1] in T else None) for n in names}   # '1a' is a daughter of '1'; '10' is not
kids = {n: [k for k in names if par[k] == n] for n in names}
truth = [n for n in names if par[n] and len(kids[n]) >= 2]
with open(out + '_complete_cycles.txt', 'w') as f:
    f.write('Track First_frame Last_frame\n' + ''.join(f'{n} {T[n][0][0]} {T[n][-1][0]}\n' for n in truth))

hdr = ['track_id', 't', 'y', 'x', 'parent_track_id'] + [f'MEAN_INTENSITY_CH{i + 1}' for i in range(len(ch))]
def write(fn, tracks):   # tracks: (id, parent id or None, points)
    with open(fn, 'w', newline='') as f:
        w = csv.writer(f); w.writerow(hdr)
        for tid, p, pts in tracks:
            for fr, x, y, m in pts: w.writerow([tid, fr - 1, y, x, '' if p is None else p] + m)
    with open(fn[:-4] + '.js', 'w') as f:
        f.write(f'(window.EXAMPLES = window.EXAMPLES || {{}})[{json.dumps(os.path.basename(fn))}] = {json.dumps(open(fn).read())};\n')

idn = {n: i for i, n in enumerate(names)}
write(out + '_linked.csv', [(idn[n], idn[par[n]] if par[n] else None, T[n]) for n in names])
write(out + '_nolink.csv', [(idn[n], None, T[n]) for n in names])
def chain(n):            # a cell and its first daughter, granddaughter, … as one track
    pts = list(T[n]); k = n + 'a'
    while k in T: pts += T[k]; k += 'a'
    return pts
heads = [n for n in names if not par[n] or n.endswith('b')]
carry = [(i, None, chain(n)) for i, n in enumerate(heads)]
write(out + '_carry.csv', carry)
random.seed(1); gaps = []
for _, _, pts in carry:
    cur = []
    for j, p in enumerate(pts):
        if len(cur) > 5 and j < len(pts) - 5 and random.random() < 0.02:
            gaps.append((len(gaps), None, cur)); cur = []
            continue                                     # this point is lost: a one-frame gap
        cur.append(p)
    gaps.append((len(gaps), None, cur))
write(out + '_gaps.csv', gaps)

def jscopy(fn):
    with open(fn[:-4] + '.js', 'w') as f:
        f.write(f'(window.EXAMPLES = window.EXAMPLES || {{}})[{json.dumps(os.path.basename(fn))}] = {json.dumps(open(fn).read())};\n')

# TrackMate's own formats. A TrackMate track holds a whole lineage: in the linked version a daughter's first spot is joined
# to her mother's last, so the mother's spot has two links forward.
def tm_graph(tracks):
    spots, edges, sid = [], [], 0
    first, last, tmid = {}, {}, {}
    for tid, p, pts in tracks:
        ids = []
        for fr, x, y, m in pts:
            spots.append((sid, fr, x, y, m)); ids.append(sid); sid += 1
        first[tid], last[tid] = ids[0], ids[-1]
        edges += [(a, b, tid) for a, b in zip(ids, ids[1:])]
    root = {}
    for tid, p, pts in tracks:
        r = tid
        while dict((t, q) for t, q, _ in tracks).get(r) is not None: r = dict((t, q) for t, q, _ in tracks)[r]
        root[tid] = r
    for tid, p, pts in tracks:
        if p is not None: edges.append((last[p], first[tid], tid))
    return spots, [(a, b, root[t]) for a, b, t in edges], sorted(set(root.values()))
def write_xml(fn, tracks):
    spots, edges, roots = tm_graph(tracks)
    byf = collections.defaultdict(list)
    for s in spots: byf[s[1]].append(s)
    L = ['<?xml version="1.0" encoding="UTF-8"?>', '<TrackMate version="7.11.1">', '  <Model spatialunits="micron" timeunits="min">',
         f'    <AllSpots nspots="{len(spots)}">']
    for f in sorted(byf):
        L.append(f'      <SpotsInFrame frame="{f - 1}">')
        for sid, fr, x, y, m in byf[f]:
            mi = ' '.join(f'MEAN_INTENSITY_CH{i + 1}="{v}"' for i, v in enumerate(m))
            L.append(f'        <Spot ID="{sid}" name="ID{sid}" VISIBILITY="1" QUALITY="1.0" POSITION_X="{x * PIX:.4f}" POSITION_Y="{y * PIX:.4f}" '
                     f'POSITION_Z="0.0" POSITION_T="{(fr - 1) * DT}.0" FRAME="{fr - 1}" RADIUS="4.0" {mi} />')
        L.append('      </SpotsInFrame>')
    L.append('    </AllSpots>\n    <AllTracks>')
    for r in roots:
        L.append(f'      <Track name="Track_{r}" TRACK_ID="{r}">')
        L += [f'        <Edge SPOT_SOURCE_ID="{a}" SPOT_TARGET_ID="{b}" LINK_COST="1.0" />' for a, b, t in edges if t == r]
        L.append('      </Track>')
    L.append('    </AllTracks>\n    <FilteredTracks>')
    L += [f'      <TrackID TRACK_ID="{r}" />' for r in roots]
    L += ['    </FilteredTracks>', '  </Model>', '  <Settings>',
          f'    <ImageData filename="{os.path.basename(src)}" folder="" width="1024" height="1024" nslices="1" nframes="{max(byf)}" pixelwidth="{PIX}" pixelheight="{PIX}" voxeldepth="1.0" timeinterval="{DT}.0" />',
          '  </Settings>', '</TrackMate>']
    open(fn, 'w').write('\n'.join(L) + '\n')
    with open(fn + '.js', 'w') as f:   # script copy for pages opened from disk: name.xml.js
        f.write(f'(window.EXAMPLES = window.EXAMPLES || {{}})[{json.dumps(os.path.basename(fn))}] = {json.dumps(open(fn).read())};\n')
def tm_table(fn, keys, names, units, rows):   # TrackMate CSV: keys, names, short names, units, then data
    with open(fn, 'w', newline='') as f:
        w = csv.writer(f); w.writerow(keys); w.writerow(names); w.writerow(names); w.writerow(units); w.writerows(rows)

if cil:
    linked = [(idn[n], idn[par[n]] if par[n] else None, T[n]) for n in names]
    flav = {'linked': linked, 'nolink': [(idn[n], None, T[n]) for n in names], 'carry': carry, 'gaps': gaps}
    for k, tr in flav.items(): write_xml(f'{out}_{k}.xml', tr)
    # cilia: one spot per nucleus-frame with a cilium, 2-5 µm from the nucleus centre, plus debris
    random.seed(2)
    feats = ['ELLIPSE_MAJOR', 'ELLIPSE_MINOR', 'AREA']
    keys = ['LABEL', 'ID', 'TRACK_ID', 'QUALITY', 'POSITION_X', 'POSITION_Y', 'POSITION_Z', 'POSITION_T', 'FRAME', 'RADIUS', 'VISIBILITY'] + feats
    crow, cid = [], 0
    nf = max(f for f, _, _ in LEN)
    for n in names:
        for fr, x, y, m in T[n]:
            L_ = LEN[(fr, x, y)]
            if L_ <= 0: continue
            a, d = random.uniform(0, 6.2832), random.uniform(2, 5) / PIX
            crow.append([f'ID{cid}', cid, idn[n], 1.0, round((x + d * math.cos(a)) * PIX, 4), round((y + d * math.sin(a)) * PIX, 4), 0, (fr - 1) * DT, fr - 1, 1.0, 1,
                         L_, 0.4, round(L_ * 0.4, 4)]); cid += 1
    for _ in range(int(0.03 * len(crow))):   # debris anywhere in the field
        fr = random.randint(1, nf)
        crow.append([f'ID{cid}', cid, '', 0.5, round(random.uniform(0, 1024) * PIX, 4), round(random.uniform(0, 1024) * PIX, 4), 0, (fr - 1) * DT, fr - 1, 1.0, 1,
                     round(random.uniform(0.5, 6), 3), 0.4, 1.0]); cid += 1
    tm_table(out + '_cilia_spots.csv', keys, ['Label', 'Spot ID', 'Track ID', 'Quality', 'X', 'Y', 'Z', 'T', 'Frame', 'Radius', 'Visibility', 'Ellipse long axis', 'Ellipse short axis', 'Area'],
             ['', '', '', '(quality)', '(micron)', '(micron)', '(micron)', '(min)', '', '(micron)', '', '(micron)', '(micron)', '(micron^2)'], crow)
    jscopy(out + '_cilia_spots.csv')
    if native_csv:
        sp, ed_, _ = tm_graph(linked)
        nch = len(ch)
        tm_table(out + '_linked_spots.csv', ['LABEL', 'ID', 'TRACK_ID', 'QUALITY', 'POSITION_X', 'POSITION_Y', 'POSITION_Z', 'POSITION_T', 'FRAME', 'RADIUS', 'VISIBILITY'] + [f'MEAN_INTENSITY_CH{i + 1}' for i in range(nch)],
                 ['Label', 'Spot ID', 'Track ID', 'Quality', 'X', 'Y', 'Z', 'T', 'Frame', 'Radius', 'Visibility'] + [f'Mean intensity ch{i + 1}' for i in range(nch)],
                 ['', '', '', '(quality)', '(micron)', '(micron)', '(micron)', '(min)', '', '(micron)', ''] + ['(counts)'] * nch,
                 [[f'ID{sid}', sid, dict((s, t) for s_, s, t in [(0, a, t) for a, b, t in ed_] + [(0, b, t) for a, b, t in ed_]).get(sid, ''), 1.0, round(x * PIX, 4), round(y * PIX, 4), 0, (fr - 1) * DT, fr - 1, 4.0, 1] + m for sid, fr, x, y, m in sp])
        tm_table(out + '_linked_edges.csv', ['LABEL', 'TRACK_ID', 'SPOT_SOURCE_ID', 'SPOT_TARGET_ID', 'LINK_COST'], ['Label', 'Track ID', 'Source spot ID', 'Target spot ID', 'Link cost'],
                 ['', '', '', '', '(cost)'], [[f'ID{a} → ID{b}', t, a, b, 1.0] for a, b, t in ed_])
    print(f'{out}: {len(crow)} cilia spots, TrackMate XML for each version')
print(f'{out}: {len(names)} cells, {len(truth)} complete cycles; tracks linked {len(names)}, carry {len(carry)}, gaps {len(gaps)}')
