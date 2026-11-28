# Save fixtures

Real saves written by the game: each file is the exact string the game kept in localStorage under
`gloomwater.save.v1`, taken at home after Murk's tally. They were made by `tools/make-fixtures.mjs`
from the build at commit 3bacf14, before the legend was renamed, so they stand for existing players'
saves. The scenario tests (`npm run scenarios`, `tools/scenarios.mjs`) load them. Do not edit them by
hand; to make a new kind of save, add a step to `tools/make-fixtures.mjs`.

Every step plays the game in headless Chromium with `?debug=1`. Fish are landed with the game's
`__gw.debug.instantCatch` (no cast or fight is played) and kept or let go on the catch card; purchases go through Murk's shelf
(`__gw.progression.loop.buy`); evenings end with Home and the tally. The Wick is Tallow throughout.

| File | How it was made |
| --- | --- |
| `fresh-first-evening.json` | New Game as Tallow, the opening tow, then the first evening: a Dusk Minnow and a Mossback Perch kept and sold. |
| `mid-mossmere.json` | From the first: three more Mossmere evenings (ten fish landed and sold, eight new kinds, so ten kinds in the journal), then 37 clams given (`debug.loop.giveClams`, to make up 160) and The Lily Maze, ten Heartmoss Balls and ten Lumen Moss bought; the Lily Maze lifted at the next set-out. Heartmoss, Lumen Moss and Mire Worms are in stock. |
| `legend-sold.json` | From mid-Mossmere: 2,000 clams given (`debug.loop.giveClams`), Under the Span, The Buoy Lights and The Bell Pool bought, then an evening at the Bell Pool with the Heartmoss Ball fitted in which the legend (`belled_matriarch`) was landed, kept and sold at the tally for her 900. |
| `sporewood-crossed.json` | From mid-Mossmere: an evening landing the rest of the Mossmere list, 3,000 clams given, the Ashwood rod and the Sporewood chart bought, then Sporewood picked on the chart, the tow, and one Sporewood evening (two fish sold). The barge is left at Sporewood. |
| `glasswater-crossed.json` | From sporewood-crossed, made by the build of Glasswater's groundwork (not the one above): Glasswater is not open to players, so the game's debug hook (`debug.loop.glasswater`) lays its chart (the lake and its two free places, the Monolith of Hymns and the Monolith of Lamps) and tows the barge there, a first arrival with a fresh kit and purse; then one Glasswater evening (two Glassgill Perch sold). The barge is left at Glasswater, and the save's tow there ships the lake while it is played (decisions.md, "Glasswater's groundwork"). |
| `bite-sequence-float.json` | Not a save: the bites the build before the Sounding Lead (commit 67c731d) drew from `legend-sold.json` with Mire Worms, 150 seeded rolls of the game's own bite roll at three places by day and at night. The scenario "with the Cork Float fitted ..." checks the game still draws exactly these. Regenerate it only when a change to who bites is meant. |
| `bite-sequence-homes.json` | Not a save: the bites the build before the local kinds (commit 41aa04a) drew from `legend-sold.json` with Hob's Lamp taken away, 200 seeded rolls of `debug.fishPoolRoll` with Mire Worms, the Feather Fly and Lumen Moss, by day, at dusk and at night, at seven spots: open water where the trip starts, the stony shallows and deep water (teleported to), the Lily Maze, Under the Span, the Buoy Lights and the Bell Pool. One letter a bite, indexing its `kinds`. The scenario "local kinds: a seeded run of bites is as before ..." checks that only the base fish's bites in the four homes change, and only to their local kind. |
