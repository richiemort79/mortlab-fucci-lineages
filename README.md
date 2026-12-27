# Fucci lineages

**[▶ Open the lineage page](https://richiemort79.github.io/mortlab-fucci-lineages/)**: it runs in your browser, with nothing to install. Your files are read locally and never uploaded.

Builds lineage trees from Fucci time-lapse movies tracked automatically, finds the complete cell cycles and saves them as a
[Fucci_Tools](https://github.com/richiemort79/fucci_tools) results table for the
[Fucci analysis page](https://richiemort79.github.io/mortlab-fucci-analysis/), or opens them there directly.

It reads:
- [TrackMate](https://imagej.net/plugins/trackmate/): the XML file (File › Save), or the spots and edges tables
- [FluoroFate](https://github.com/isobelth/FluoroFate): the per-frame cells table (its tracks table has no intensities)
- cilia (optional): a second TrackMate run on the segmented cilia, each cilium linked to the nearest nucleus

On the way it:
- checks every division against the Fucci signal: the mother's Geminin must be high and both daughters' low
- cuts divisions that fail the check
- repairs the lineages: joins tracks across short gaps, and adds divisions the tracker missed

Built by [The Mort Lab](https://wp.lancs.ac.uk/mortlab/) at Lancaster University.

> **Research software: use at your own risk.** Read *About the method* on the page for the method and its limits, and check the lineages against your movies before relying on the results.

## What counts as a complete cycle

A cell followed from the division that made it to its own division, at least the minimum length, where:
- **both divisions pass the Fucci check:** the mother's Geminin (green) is high in her last 3 h, and both daughters start low
- **the cell passes through G1** (optional, on by default): red (Cdt1) clearly rises before green does. The rise of the 1 h
  running mean of red, before green onset, must be at least 10 × its standard error from the track's own frame-to-frame noise.
  This is scale-free, so it does not depend on a dataset's brightness or normalisation.

These rules are heuristics, checked against simulated movies (where the true cycles are known, at 5% and 20% noise) and
hand-tracked cells. The G1 test and its calibration are in `g1Score` in `app.js`, so the calling method can be changed in
one place. They only decide which cells count as complete: every track is kept and can be exported, so cells that behave
differently (a G2 arrest, for example) can still be analysed.

The exported table ends with a `Complete_Cycle` column (1 or 0) holding this verdict, and the analysis page uses it, so the
two pages count the same cells as complete.

## Example data

The example menu loads:
- **Simulated movies:** six Fucci reporters from the [Fucci simulator](https://richiemort79.github.io/mortlab-fucci-sim/), with the tracking errors TrackMate makes
- **Real cells:** 24 hand-tracked Arl13b-Fucci(SA) cells with their cilia, converted to TrackMate output

The examples load with the page opened from disk as well as online.

- `tools/make_test_data.py` makes the simulated sets from a simulator export.
- `tools/fucci_tools_to_trackmate.py` converts a Fucci_Tools results table to TrackMate XML and a cilia spots table.

## Licence

MIT
