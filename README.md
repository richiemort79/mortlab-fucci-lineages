# Fucci lineages

**[▶ Open the lineage page](https://richiemort79.github.io/mortlab-fucci-lineages/)**: it runs in your browser, with nothing to install. Your files are read locally and never uploaded.

Builds lineage trees from Fucci time-lapse movies tracked automatically, finds the complete cell cycles and saves them as a
[Fucci_Tools](https://github.com/richiemort79/fucci_tools) results table for the
[Fucci analysis page](https://richiemort79.github.io/mortlab-fucci-analysis/), or opens them there directly.

It reads:
- [TrackMate](https://imagej.net/plugins/trackmate/): the XML file (File › Save), or the spots and edges tables
- [FluoroFate](https://github.com/isobelth/FluoroFate): the per-frame table, or the tracks table with the linked label image and the image stack
- cilia (optional): a second TrackMate run on the segmented cilia, each cilium linked to the nearest nucleus

On the way it:
- checks every division against the Fucci signal: the mother's Geminin must be high and both daughters' low
- cuts divisions that fail the check
- repairs the lineages: joins tracks across short gaps, and adds divisions the tracker missed

Built by [The Mort Lab](https://wp.lancs.ac.uk/mortlab/) at Lancaster University.

## Example data

The example menu loads:
- **Simulated movies:** six Fucci reporters from the [Fucci simulator](https://richiemort79.github.io/mortlab-fucci-sim/), with the tracking errors TrackMate makes
- **Real cells:** 24 hand-tracked Arl13b-Fucci2a cells with their cilia, converted to TrackMate output

The examples load with the page opened from disk as well as online.

- `tools/make_test_data.py` makes the simulated sets from a simulator export.
- `tools/fucci_tools_to_trackmate.py` converts a Fucci_Tools results table to TrackMate XML and a cilia spots table.

## Licence

MIT
