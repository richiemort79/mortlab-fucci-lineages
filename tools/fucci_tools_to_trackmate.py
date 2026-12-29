#!/usr/bin/env python3
"""Convert a Fucci_Tools results table (manual tracking in ImageJ) into TrackMate output, for testing this page on real cells.

  python3 tools/fucci_tools_to_trackmate.py Results.csv examples/real/Name [--pixel 0.6288] [--dt 20]

Writes
  Name.xml              TrackMate XML: one spot per row (positions in µm, MEAN_INTENSITY_CHn = ChN_Mean) and every
                        division linked, the mother's last spot joined to each daughter's first, as TrackMate links a division
  Name_cilia_spots.csv  TrackMate spots table of the cilia: one spot at (Cilia_COMX, Cilia_COMY) for each row with a
                        cilium (Length > 0), ELLIPSE_MAJOR = Length in µm (if the table has cilia columns)
each with a script copy (.xml.js, .js) so the page can load it when opened from disk.
Fucci_Tools names daughters by letter (the parent of "3ab" is "3a"). A table from several images is laid out as one movie,
the fields side by side 1.5 field widths apart (so no cell or cilium of one field is ever near another field's), each
field's frames kept as recorded.
"""
import csv, sys, json, os, collections, argparse

ap = argparse.ArgumentParser()
ap.add_argument('src'); ap.add_argument('out')
ap.add_argument('--pixel', type=float, default=0.6288, help='µm per pixel (the example: 1.5903 px per µm, from the original nd2 files)')
ap.add_argument('--dt', type=float, default=20, help='minutes per frame')
a = ap.parse_args()
PIX, DT = a.pixel, a.dt

rows = list(csv.DictReader(open(a.src, newline='', encoding='utf-8-sig')))
nch = 0
while f'Ch{nch + 1}_Mean' in rows[0]: nch += 1
cilia = 'Length' in rows[0] and 'Cilia_COMX' in rows[0]
images = list(dict.fromkeys(r['Image_ID'] for r in rows))
width = max(float(r['X']) for r in rows) + 1
off = {im: i * 1.5 * width for i, im in enumerate(images)}   # px

tracks = collections.OrderedDict()
for r in rows: tracks.setdefault((r['Image_ID'], r['Track']), []).append(r)
parent = {k: (k[0], k[1][:-1]) if (k[0], k[1][:-1]) in tracks and k[1][-1].isalpha() else None for k in tracks}
def root(k):
    while parent[k]: k = parent[k]
    return k

spots, edges, first, last, sid = [], [], {}, {}, 0
for k, pts in tracks.items():
    seen, ids = set(), []
    for r in pts:
        fr = int(float(r['Frame']))
        if fr in seen: continue   # a frame recorded twice: keep the first
        seen.add(fr)
        x, y = (float(r['X']) + off[k[0]]) * PIX, float(r['Y']) * PIX
        spots.append((sid, fr, x, y, [r[f'Ch{i + 1}_Mean'] for i in range(nch)])); ids.append(sid); sid += 1
    first[k], last[k] = ids[0], ids[-1]
    edges += [(p, q, root(k)) for p, q in zip(ids, ids[1:])]
for k in tracks:
    if parent[k]: edges.append((last[parent[k]], first[k], root(k)))
roots = list(dict.fromkeys(root(k) for k in tracks))
rid = {r: i for i, r in enumerate(roots)}

byf = collections.defaultdict(list)
for s in spots: byf[s[1]].append(s)
L = ['<?xml version="1.0" encoding="UTF-8"?>', '<TrackMate version="7.11.1">', '  <Model spatialunits="micron" timeunits="min">',
     f'    <AllSpots nspots="{len(spots)}">']
for f in sorted(byf):
    L.append(f'      <SpotsInFrame frame="{f - 1}">')
    for s, fr, x, y, m in byf[f]:
        mi = ' '.join(f'MEAN_INTENSITY_CH{i + 1}="{v}"' for i, v in enumerate(m))
        L.append(f'        <Spot ID="{s}" name="ID{s}" VISIBILITY="1" QUALITY="1.0" POSITION_X="{x:.4f}" POSITION_Y="{y:.4f}" '
                 f'POSITION_Z="0.0" POSITION_T="{(fr - 1) * DT}" FRAME="{fr - 1}" RADIUS="5.0" {mi} />')
    L.append('      </SpotsInFrame>')
L.append('    </AllSpots>\n    <AllTracks>')
for r in roots:
    L.append(f'      <Track name="Track_{rid[r]}" TRACK_ID="{rid[r]}">')
    L += [f'        <Edge SPOT_SOURCE_ID="{p}" SPOT_TARGET_ID="{q}" LINK_COST="1.0" />' for p, q, t in edges if t == r]
    L.append('      </Track>')
L.append('    </AllTracks>\n    <FilteredTracks>')
L += [f'      <TrackID TRACK_ID="{rid[r]}" />' for r in roots]
L += ['    </FilteredTracks>', '  </Model>', '  <Settings>',
      f'    <ImageData filename="{os.path.basename(a.out)}.tif" folder="" width="{int(len(images) * 1.5 * width)}" height="{int(width)}" nslices="1" '
      f'nframes="{max(byf)}" pixelwidth="{PIX}" pixelheight="{PIX}" voxeldepth="1.0" timeinterval="{DT}" />',
      '  </Settings>', '</TrackMate>']
os.makedirs(os.path.dirname(a.out) or '.', exist_ok=True)

def save(fn, text, js):
    open(fn, 'w').write(text)
    with open(js, 'w') as f:
        f.write(f'(window.EXAMPLES = window.EXAMPLES || {{}})[{json.dumps(os.path.basename(fn))}] = {json.dumps(text)};\n')
save(a.out + '.xml', '\n'.join(L) + '\n', a.out + '.xml.js')

nc = 0
if cilia:
    import io
    keys = ['LABEL', 'ID', 'TRACK_ID', 'QUALITY', 'POSITION_X', 'POSITION_Y', 'POSITION_Z', 'POSITION_T', 'FRAME', 'RADIUS', 'VISIBILITY', 'ELLIPSE_MAJOR']
    names = ['Label', 'Spot ID', 'Track ID', 'Quality', 'X', 'Y', 'Z', 'T', 'Frame', 'Radius', 'Visibility', 'Ellipse long axis']
    units = ['', '', '', '(quality)', '(micron)', '(micron)', '(micron)', '(min)', '', '(micron)', '', '(micron)']
    buf = io.StringIO(); w = csv.writer(buf, lineterminator='\n')
    w.writerow(keys); w.writerow(names); w.writerow(names); w.writerow(units)
    for r in rows:
        ln = float(r['Length'] or 0)
        if ln <= 0: continue
        fr = int(float(r['Frame']))
        w.writerow([f'ID{nc}', nc, '', 1.0, round((float(r['Cilia_COMX']) + off[r['Image_ID']]) * PIX, 4), round(float(r['Cilia_COMY']) * PIX, 4),
                    0, (fr - 1) * DT, fr - 1, 1.0, 1, round(ln * PIX, 4)]); nc += 1
    save(a.out + '_cilia_spots.csv', buf.getvalue(), a.out + '_cilia_spots.js')
print(f'{a.out}: {len(images)} images, {len(tracks)} tracks in {len(roots)} lineages, {len(spots)} spots, {nc} cilia spots')
