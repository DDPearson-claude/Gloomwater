# How a river is made: the designer's river design

This is **the designer's river design, "Gloomwater River Maps", waters design v7.1** (from the waters design, WATERS.md
section 4 and the loop spec v7.1 section 5.3, 14 November 2026), written out in plain words. The design is the
designer's. This page keeps its rules, numbers and budgets, not its page code. Every river in the game follows it, and
where a river's own plan and this design differ, the design wins.

A river level is a full 3D water like the lakes, laid along a winding channel with banks, bends and a current you can
see. You start at the downstream end and look up the river. The camera turns with the channel, so the river always
recedes into the picture toward its landmark. The river engine is first built as a **test strip with no fish**, which
the designer sails and approves before any river level is made.

## The eight steps

1. **Draw the line.** Each river starts as 6 to 10 points joined into a smooth curve, inside a strip 120 m wide and 300
   m long. It runs up the screen: you start at the downstream end in the south and look up the river to the north. No
   stretch turns more than 60 degrees off north, and no bend is tighter than 1.5 times the half-width plus 3 m. The
   camera turns to look 20 m up the channel, so the river always recedes into the picture toward the landmark at its
   first bend.
2. **Give it width and banks.** A width at every point, 16 to 40 m (a gorge chute narrows to 12 m with a side lane). One
   ground mesh makes soft banks of mud, sand, pebble and reeds; gorges get rock walls swept along their banks. On the
   bank nearest the camera only low plants grow, so nothing ever blocks the view of the Wick. The whole river sits at
   one water level, so the mirror reflection and fishing work exactly as on a lake.
3. **Shape the bed.** Real rivers are deep on the outside of a bend and shallow on the inside, where a sand bar builds
   up. The crowns and old water sit in the deep outer bends; day water sits on the bars; shallow riffles run on the
   straights.
4. **Let it flow.** The current runs along the line, fastest mid-channel and wherever the channel narrows. Sailing lanes
   run 0.2 to 1.2 m/s, never more than a fifth of the raft's speed, so you can always go upstream. White water never
   blocks the way: it leaves a side lane at least 5.2 m wide, or it is a foam band you are carried through at a crawl,
   and the water just above it is slack. The raft is on the water from here on: leave it and it drifts.
5. **Close the ends.** Upstream is a fall, a weir or a rapid you can't climb; downstream, a bend into standing mist. The
   last 30 m at each end is dead water, and the raft slows to 40% in the last 15 m, so the edges feel like weather
   rather than walls.
6. **Place the spots.** Four or five places, 35 to 50 m apart, each 5 to 8 m across and each in slack water: pools,
   undercut banks, eddies, creek ponds, the tail of a rapid, the edge of a bar. No place sits in white water; a place
   named for a rapid sits in the eddy beside it. Docks sit on the inner banks. You start downstream, facing upstream,
   with the landmark in view.
7. **Prove you can't get stuck.** The safe lane is the water shrunk by the raft's size plus a metre. The validator
   checks that it is one connected piece reaching the start, every dock and every place, that no water flows hard into a
   fence, and that every dock has room. A drift test then runs the game's real raft code from hundreds of points: an
   idle raft must never reach an end or sit pinned against a bank.
8. **Grow it.** Plants come from the water's lushness step, from reed islands on the earliest river to a closed canopy
   on the last. Only small things ride the current: leaves, petals, seed fluff and twigs, from one mist to the other.
   Big floating meadows and islands are anchored and bob in place. At night the green turns moonlit and the fireflies
   come out.

## The raft on moving water

| What you're doing                                       | What the current does                                                                                                                                                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Nothing (no input for 1.5 s, no line out)               | The raft drifts at half the local flow, never more than 0.8 m/s, and turns slowly with it. If it sits in fast water for 2 s it is nudged toward the nearest slack water, never toward white water. It comes to rest in the still water before the mist. |
| Sailing                                                 | The current adds a quarter of its speed. You feel it, but it never stops you: the fastest sailing lane is a fifth of the raft's speed, so upstream always works.                                                                                        |
| Casting, waiting, a bite, a fish on, the show, the card | Nothing. The Wick drops a stone over the side (a plop and a ripple, no button, no words), so casting and the line behave exactly as on a lake. A hooked fish can't tow the raft out of its place.                                                       |
| Arriving, setting out, sailing home                     | Nothing. The glide follows the river and ignores the current.                                                                                                                                                                                           |
| The cast and the float                                  | On a river the cast aims along the channel, so it lands in open water. The float stays where it lands, with a small V of wake showing which way the water runs.                                                                                         |

## You can never get stuck

- Nothing can capsize, strand or carry off the raft.
- No sailing lane runs faster than 1.2 m/s; places, docks and both ends are slack water.
- White water never blocks the way: it leaves a side lane at least 5.2 m wide, or it is a foam band the raft is carried
  through at a crawl. The water just above white water is slack, so a drifting raft never pins against it.
- Within 2.5 m of a bank a soft push turns the raft to slide along it; it never bounces.
- The validator checks every river, and a drift test runs the game's real raft code from hundreds of starting points to
  prove an idle raft never reaches an end or gets stuck.

## What it costs

A lush river's world fits inside **72 draw calls on high, 58 on medium and 48 on low**. A whole river frame on high is
about **220 calls, under the 250 limit**. Before any river level is built, a test lake and the river test strip must
measure **under 230 calls and 320,000 triangles on medium, and under 0.6 s a frame in the slowest software rendering**.
The flowing-water shader is only built on rivers, so the lakes pay nothing for it.

## When it gets built

Slice 1d, right after the first moss on the built lakes: a river test strip with no fish, which the designer sails and
approves. Slice 6a then finishes it on the Thin Water, the first river, beside the Rime Sound; 6b adds the Last Light
and Pyrefall Gorge. The stepped stair, the tide, oxbows and creeks arrive with their own waters. (Since then the
designer has made the Flourwater, water 4, the first river: see `flourwater-plan.md`.)

## All six rivers

Six of the twelve new waters are rivers, alternating with six still waters (a fjord, the open sea, a reef, a fen, a
swamp and a lagoon). Real rivers are design notes only and never appear in the game. The shapes are sketches of each
river's centre line, not final layouts.

| River                                    | Kind                                                   | Reach and width               | Current                                                                       | Upstream end                                   | Downstream end                         |
| ---------------------------------------- | ------------------------------------------------------ | ----------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------- | -------------------------------------- |
| The Thin Water (water 6, lushness 5)     | Braided sand river, five bars, one wide bend           | 220 m, 30 to 40 m             | 0.5 to 0.8 m/s; the weir's sill is a foam band you can sail at its east end   | The broken weir, a fall beyond it              | Braids thin into mist over sand        |
| Pyrefall Gorge (water 8, lushness 7)     | Snowmelt gorge, two bends, three rapids                | 180 m, 16 to 24 m, pools 26 m | 0.8 to 1.2 in the runs, 0.1 in the pools; each rapid leaves a 5.2 m side lane | The temple stairs; a white cataract beyond     | The gorge closes in mist               |
| The Thunder Stair (water 10, lushness 9) | Stepped gorge of chutes and pools                      | 170 m, 10 to 30 m             | 0.3 to 0.9; the stair's chutes are foam bands you're carried through          | The lock stair and its towers, the falls above | A broad, placid reach into mist        |
| The Salt Gate (water 12, lushness 11)    | Tidal river mouth, mangrove banks                      | 220 m, 24 to 40 m             | plus or minus 0.4 to 1.0, turning with the tide as night falls                | A sweet pool under a small fall                | The sea gate's two towers, mist beyond |
| The Siltway (water 14, lushness 13)      | Great brown lowland river, one long bend               | 240 m, 36 to 40 m             | 0.3 to 0.5, slow and heavy                                                    | Where the black river joins (the Seam)         | A far bend under mist                  |
| The Inkwood (water 16, lushness 15)      | Blackwater oxbow with two blind creeks to hidden ponds | 200 m, 16 to 24 m             | 0.15 to 0.35; a little fall at the head of one creek                          | The creek fall                                 | The trunks close into mist             |

Notes on the four rivers the design draws:

- **The Thin Water:** wide and thin, 30 to 40 m of shallow water over pale sand. Five sand bars split the flow into
  braids; the one deep pan is on the outside of the bend. Its four places are the Broken Weir (old water, the slack eddy
  beside the sill's tongue), the Moonbed (the crown, the one deep pan outside the bend), the Marsh Lanes (day water,
  along a sand bar's edge) and the Lamp Ford (night water, a shallow ford between bars). Lushness 5: reed islands,
  floating meadows anchored in the shallows (they bob, they don't drift), willow scrub on the old bars, seed fluff on
  the water.
- **Pyrefall Gorge:** rock walls 16 to 24 m apart, opening into 26 m pools; the only rivers with walls are the gorges.
  Deep pools at the bends, bedrock shelves inside them. Each of the three rapids leaves a calm side lane at least 5.2 m
  wide along one wall. Pyres burn on the banks; the crown sits in the pool below the last one. Lushness 7: pines on the
  rim, hanging forest and bamboo on the walls, moss in every spray crack, ash and silk-cotton fluff on the water.
- **The Siltway:** the biggest river, 36 to 40 m of water in one long bend, made to read wider by a low far bank,
  floating meadows and mist. A long sand bar inside the great bend, the Long Hole outside it. The black water runs
  beside the brown, unmixed, for half the river: the Seam. Lushness 13: a forest wall in tiers, giant lilies, floating
  meadows anchored along the edges, lily debris riding the current.
- **The Inkwood:** narrow, 16 to 24 m, in three winding bends, with two blind creeks at least 11 m wide ending in ponds
  at least 16 m across (Rootgate Creek and the Breathing Mere). Tea-black, mirror-still water, deep at every bend. The
  slowest river, 0.15 to 0.35 m/s; the creeks drain gently into the main channel. Lushness 15, the greenest water: a
  closed canopy reaching over the river, vines and hanging roots, leaves wider than the raft, petals and gourds on the
  current.

## The design's working numbers

The design's own sketch of a river (its map, raft and current) works from these numbers, and the river engine follows
them.

- **The line.** The points are joined into one smooth curve through every point (a Catmull-Rom curve), the width eased
  between points. The river is measured along its length from the upstream end, and across from one bank to the other.
- **The bed.** How deep the water is (from shallow, 0, to deep, 1) is 0.42, plus 0.38 at the middle of the channel
  falling to nothing at the banks, plus up to 0.45 on the outside of a bend and minus as much on the inside (by how
  sharply the river bends for its width), less 0.12 on the straights. So the outer bank of a bend is deep and undercut
  and its inner bank is a shallow bar.
- **The current.** Each river has a fastest flow, reached where it is narrowest; elsewhere the flow falls with the width
  (by a river's own power of narrowest width over width), never below 0.06 m/s. Across the channel it falls from the
  middle to the banks (to 15% at the bank). It fades to nothing toward each end, from full 40 m from the end to none 22
  m from it: the dead water. White water (a rapid's fence) runs 2.2 m/s; a foam band runs 1.0 m/s; the 10 m of water
  above a fence is slack (0.25 m/s).
- **The raft** sails at 6 m/s, so the fastest lane (1.2 m/s) is a fifth of its speed. The safe lane keeps the raft's
  middle 2.6 m from each bank (its size plus a metre), off the last metres of each end, and out of white water. When the
  raft sails toward a near end inside the last 15 m, it goes at 40%. Drifting, it turns slowly toward the way it goes
  (sailing, it turns about seven times as fast).
- **The camera** looks at the point 20 m up the channel from the raft, turned no more than 60 degrees off north (the
  strip's own line, up the screen).
- **The start** is on the downstream end, about 42 m from it, facing upstream.
- **Places** are coloured by kind: day water, old water, night water and the crown (and a hidden fifth). Docks stand on
  the inner bank of their bend, reaching about 7 m out.
- **Creeks** are blind channels at least 11 m wide that drain gently (0.18 m/s) into the main channel, each ending in a
  pond at least 16 m across.
