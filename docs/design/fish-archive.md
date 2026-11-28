# Fish archive: built, then set aside for later waters

Fish that were built in full and then cut from a lake. Each is kept whole in the repository's history and can be
brought back into a later lake or river: its record, bite rows, fight, catch-card portrait and marks, Journal and catch
lines, and its 3D field-guide entry.

## Cut from Glasswater on 28 November 2026 (the designer cut its list to ten)

Built in commit `64e8e67` ("Glasswater's fish, from the River Monsters research, and its field guide"), removed in
`bfb6651`. To restore one, take its blocks from `64e8e67`: `src/game.js` (the "Glasswater's fish" block and the fish
fights after it) and its specimen in `src/glass-guide.html`. Their niches were measured in the Glasswater of that time
(its monoliths), so they need re-homing in their new water.

| Fish             | Real fish (River Monsters)                        | Kind                | Hours                      | Best bait / lure | Value (Mossmere scale) |
| ---------------- | ------------------------------------------------- | ------------------- | -------------------------- | ---------------- | ---------------------- |
| Rosefish         | redfish (S9 "Ice Cold Killer")                    | common              | night                      | a bottom jig     | 6                      |
| Ledger Lenok     | lenok (S4 "Mongolian Mauler")                     | uncommon            | day and dusk               | a bottom jig     | 17                     |
| Hymnal Salmon    | chum salmon (S4 "Russian Killer")                 | uncommon            | day and dusk               | a flashing spoon | 21                     |
| Cusk             | cusk (S9 "Ice Cold Killer")                       | uncommon            | night                      | larvae           | 19                     |
| Ledger Lingcod   | lingcod (S7 "Alaska's Cold Water Killer")         | place fish          | dusk and night             | a bottom jig     | 50                     |
| Pane Halibut     | Pacific halibut (S7 "Alaska's Cold Water Killer") | place fish          | day                        | a bottom jig     | 56                     |
| Tidal Lake Trout | lake trout (S5, S7)                               | place fish          | night                      | a flashing spoon | 46                     |
| Candle Dace      | local kind of the Prism Dace                      | local kind          | as its base                | as its base      | as its base            |
| Hymn Grayling    | local kind of the Lampfin Grayling                | local kind          | as its base                | as its base      | as its base            |
| Frostgill Perch  | local kind of the Glassgill Perch                 | local kind          | as its base                | as its base      | as its base            |
| Ledger Cod       | local kind of the Vault Cod                       | local kind          | as its base                | as its base      | as its base            |
| Glimmer Roach    | small roach-like fish (S4 "Russian Killer")       | the Dimming's guest | night, as the lamps go out | larvae           | 26                     |

## The old glass-named Glasswater fish

The fish of the earlier version of the game (the Prism Minnow, Glassblown Puffer, Chime Jelly, Mirror Pike, Shardspine
Eel, the Blind Scrivener, the Glass Sovereign and others) were taken off Glasswater's lists in its groundwork
(`36ea534`) and are still in `src/game.js`, dropped through `wo.leftOut.glasswater`. Not from the research.
