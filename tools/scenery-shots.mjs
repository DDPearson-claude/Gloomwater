#!/usr/bin/env node
// Renders a fixed set of named views of a lake (Mossmere, or Sporewood Pools with --lake sporewood) to PNG files, the
// same way every time, so "before" and "after" pictures of the lake's scenery can be laid side by side. It changes
// nothing in the game.
//
// Usage: node tools/scenery-shots.mjs --out <dir> [--only name,name] [--quality high|low] [--size 1280x720]
//          [--rod <rod id>] [--raft top|none|keel:N|lantern:N|oars:N[+...][,...]]
//          [--lake mossmere|sporewood|glasswater|strip]
//        node tools/scenery-shots.mjs --speed [--lake mossmere|sporewood|glasswater|strip] [--quality q] [--ab N]
//        node tools/scenery-shots.mjs --lake strip --clip <dir> [--quality q] [--size WxH]
//        node tools/scenery-shots.mjs --look [--survey] --out <dir> [--lake ...] [--quality q] [--size WxH]
//        node tools/scenery-shots.mjs --look --speed [--lake ...] [--quality q] [--poses <file>] [--out <file>]
//        either may add --page <path/to/built.html> to use another build than the repo's own
//
// --lake sporewood: Sporewood Pools' own views (SPOREWOOD_VIEWS) from tools/fixtures/sporewood-crossed.json, a save
// with the barge at Sporewood, the Lullaby and the Gill Harp free and the Veilwater and the Mother's Cup still locked
// under their mist. Among them: the spore drift by the hour, the seedfall from far and near, its pods in the evening's
// eddy and the Drift Float riding the drift (its trip is evening 7, so the drift and the seedfall are that evening's),
// and the Drowned Greenhouse: hidden under its mist, its lamp seen far off, its find, and found by the hour. Then the
// hunt's pieces, the art round's views and the designer's five concept pictures' views (TARGET_VIEWS, `target-...`).
// --rod is for Mossmere's rods only.
//
// --lake glasswater: Glasswater's own views (GLASSWATER_VIEWS) from tools/fixtures/glasswater-crossed.json, a save the
// debug path towed to Glasswater (its groundwork): the set-out spot by the hour, each of its places by the hour with
// every place bought, found and lifted, the two maps and the Monolith of Ledgers under their mist, the Vault Seal and the
// North Trench.
// (the light step) Its Dimming at three moments from the nave's north end, `dimming-lit`, `dimming-half` and
// `dimming-last` (all six lit, three out, her chandelier the last one lit), on the save's night.
// (the art round) `close-night`, the water and a drift of books close by the raft at night, and `depth-day`, the clear
// water looked down into by day.
//
// --lake strip: the river test strip (decisions.md, "The Flourwater's river test strip"), entered from the title by its
// debug path (__gw.debug.loop.riverStrip, on a fresh profile: the strip never reads a save), its scenery built for the
// --quality asked: the start facing upstream by the hour, the footbridge from the concept picture's view, a riffle and
// its calm side lane, the float and its V of wake, and the strip from above (no fog). --speed measures the start, the
// footbridge and a riffle; --clip <dir> writes the frames of about 10 s of the raft drifting idle down a run.
//
// --rod: the "found" save owns and fits that Mossmere rod (willow_switch, ashwood_rod, whalebone_rod, or the found
// lamp_pole), and each picture's name gains "-<rod id>". --raft top: the save has every raft part at its top level
// (oars, keel, lantern), and each picture's name gains "-raft-top". --raft none: no raft part. --raft keel:2: that
// level of that part and none of the others (parts joined by "+", e.g. keel:2+lantern:1); the name gains
// "-raft-keel2". A comma list shoots each view once for each setting in one session: the first is in the save,
// the others are put in the game's state before their picture (the raft redraws its parts from it at once).
//
// Default: the game's best quality setting ("high") at 1280x720, device scale 1.
// --speed: at 480x270 on low quality (or --quality), prints the average time of 60 frames at the set-out spot and in the
// Lily Maze (with --lake sporewood, every place found and lifted: at each of its five places, the Lullaby, the Gill Harp,
// inside the Veilwater, by the Mother's Cup and in the Drowned Greenhouse's aisle) (wall-clock time between animation
// frames; builders use it to check the low setting is no slower).
//
// How each view is made the same every time:
// - The page's clock is replaced before the game loads: every animation frame moves the game on by a fixed step,
//   however long the frame took to draw, and performance.now() reads that clock. Math.random is a seeded generator.
//   So the water, the wind sway, the wildlife and every random roll follow the same course on every run.
// - The hour is set with the debug clock (the phase and its time) and held there while the scene settles.
// - The raft is put at a fixed spot and heading by teleport; the camera is the game's own.
// - The scene settles at a small size on low quality (fast), then the page is resized to the shot size, the quality
//   is set, a few frames are drawn and the picture is taken with the game's own HUD hidden by a style this tool
//   adds to the page for the shot only.
//
// Saves: tools/fixtures/legend-sold.json (every Mossmere place bought and lifted), edited in memory so her water is
// found (the Bell Pool's harbour frame and bell stand) and Veilback Brook is revealed; and mid-mossmere.json for a
// place still locked under its mist (Under the Span).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GameSession, ROOT, launchBrowser } from "./game-driver.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i < 0 ? fallback : args[i + 1];
};
const SPEED = args.includes("--speed");
// --speed --art (Sporewood): each place measured again with Burr standing at the Greenhouse door (on screen only in the
// Greenhouse), and the set-out spot with eight moss rafts and Burr's Seed's meadow box on the raft (on screen)
const ART = args.includes("--art");
// --speed --lake sporewood --ab N: at each place, N more pairs of measures on the same page, the scenery rebuilt without
// Sporewood's art round (LOOP.sporeArt false: no margin beds, props, lamp glass by the hour, moss on Burr's spot,
// creatures or debris) and then with it, in turn; the machine's load drifts far less between two measures a few seconds
// apart than between two pages run minutes apart
const AB = Math.max(0, Number(option("--ab", 0)) | 0);
const OUT = option("--out", null);
const ONLY = option("--only", null)
  ?.split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const QUALITY = option("--quality", "high");
// --page: another built page to shoot (default: the repo's Gloomwater-Mossmere.html), e.g. a trial build
const PAGE = option("--page", undefined);
const ROD = option("--rod", null);
const RAFT = option("--raft", null);
const LAKE = option("--lake", "mossmere");
const MOSSMERE_RODS = ["willow_switch", "ashwood_rod", "whalebone_rod"];
const RAFTS = RAFT ? RAFT.split(",").map((r) => r.trim()) : [null];
const RAFT_OK = /^(top|none|(oars|keel|lantern):\d(\+(oars|keel|lantern):\d)*)$/;
// the raft's part levels a --raft setting names (null: the save's own)
const raftLevels = (setting) => {
  if (!setting) return null;
  if (setting === "top") return { oars: 2, keel: 3, lantern: 2 };
  const levels = { oars: 0, keel: 0, lantern: 0 };
  if (setting !== "none")
    for (const part of setting.split("+")) levels[part.split(":")[0]] = Number(part.split(":")[1]);
  return levels;
};
const suffix = (setting) =>
  (ROD ? `-${ROD}` : "") + (setting ? `-raft-${setting.replace(/:/g, "").replace(/\+/g, "-")}` : "");
const [SHOT_W, SHOT_H] = option("--size", "1280x720").split("x").map(Number);
const CLIP = option("--clip", null);
if (!SPEED && !OUT && !CLIP) {
  console.error(
    "usage: node tools/scenery-shots.mjs --out <dir> [--only a,b] [--quality high|low] [--size WxH]",
  );
  console.error("       node tools/scenery-shots.mjs --speed");
  process.exit(2);
}
if (
  (ROD && ![...MOSSMERE_RODS, "lamp_pole"].includes(ROD)) ||
  (RAFT && !RAFTS.every((r) => RAFT_OK.test(r)))
) {
  console.error(
    `--rod must be one of ${MOSSMERE_RODS.join(", ")}, lamp_pole; --raft must be top, none or part:level[+part:level]`,
  );
  process.exit(2);
}
if (!["mossmere", "sporewood", "glasswater", "strip"].includes(LAKE) || (LAKE !== "mossmere" && ROD)) {
  console.error("--lake must be mossmere, sporewood, glasswater or strip; --rod is for Mossmere only");
  process.exit(2);
}
if (!["high", "medium", "low"].includes(QUALITY) || !(SHOT_W > 0 && SHOT_H > 0)) {
  console.error("--quality must be high, medium or low; --size must be WxH");
  process.exit(2);
}

const FIXTURES = join(ROOT, "tools", "fixtures");
const SETTLE_SIZE = { width: 480, height: 270 };
const SETTLE_FRAMES = 45; // at the 50 ms step: 2.25 s of game time for the camera, the hour's light and the mist to settle
const SHOT_FRAMES = 3; // frames drawn at the shot size and quality before the picture
const SEED = 1307;

// The hours: the debug clock's phase and the seconds into it. Day is the brightest part of the "calm" phase
// (its first moments still carry the set-out's warm light and its end fades into dusk); dusk is mid-dusk; night is
// a third of the way into the gloomtide, well before midnight's events.
const HOURS = {
  setout: { phase: "calm", t: 1 },
  day: { phase: "calm", t: 36 },
  dusk: { phase: "dusk", t: 7 },
  night: { phase: "gloomtide", t: 30 },
  // Sporewood's seedfall (its time clue strikes 1 s into dusk, ten sighs 2.2 s apart): mid-seedfall, with pods in the
  // air and the Mother Cap glowing; and about 100 s after its first sigh, the pods gathered in the evening's eddy.
  seedfall: { phase: "dusk", t: 12 },
  podsFalling: { phase: "dusk", t: 16 },
  gathered: { phase: "gloomtide", t: 81 },
};

// yaw that turns the raft at `from` to face `to` (the game's own convention, as its sail plans use)
const facing = (from, to) => Math.atan2(-(to.x - from.x), -(to.z - from.z));

const PLACES = {
  lily: { at: { x: -40.5, z: 33 }, look: { x: -40.5, z: 24.5 } },
  bellpool: { at: { x: -4, z: -4 }, look: { x: -4, z: -14 } },
  span: { at: { x: -28, z: 10 }, look: { x: -29.5, z: 0.5 } },
  hob: { at: { x: -20, z: 13 }, look: { x: -30, z: 8 } }, // Hob on his rock, seen from the east
  shore: { at: { x: -24.5, z: 10 }, look: { x: -30, z: 14 } }, // close under Mossbell Isle's shore and reeds
  brook: { at: { x: 56, z: 3.8 }, look: { x: 68.5, z: 5 } }, // the last leg of the brook's glide in (its place data)
  mistview: { at: { x: -27, z: 14 }, look: { x: -29.5, z: 0.5 } },
  // the reed areas: Elder Sister's ring of reeds seen from the north with a line cast into them; Mossbell Isle's
  // northern reeds from open water; the north-west shore's reed bed (its arc 120-135 degrees), the raft off it
  sister: { at: { x: -30, z: -9.5 }, look: { x: -30, z: -24 } },
  isleNorth: { at: { x: -31, z: 26 }, look: { x: -30, z: 14 } },
  nwShore: { at: { x: -27, z: 38 }, look: { x: -34, z: 45 } },
};

// Sporewood Pools' places: each raft spot faces the place across open water (the Veilwater from outside its curtain of
// moss, the Mother's Cup from the neck's side of the East Pool), close enough that the fishing camera frames it.
const SPOREWOOD_PLACES = {
  lullaby: { at: { x: -50, z: -24.5 }, look: { x: -52.5, z: -37 } }, // the sleeping cove's lily rafts, from the north
  harp: { at: { x: -9, z: 6.5 }, look: { x: 2, z: 6.5 } }, // the raft under the Gill Harp's west strings, facing the neck
  veil: { at: { x: -66, z: 29.5 }, look: { x: -84, z: 36.5 } }, // the moss curtain over the Veilwater's mouth
  cup: { at: { x: 35, z: 11 }, look: { x: 48, z: 6 } }, // the Mother's Cup under the Mother Cap
  open: { at: { x: 30, z: -6 }, look: { x: 44, z: -14 } }, // the open East Pool
  // The spore drift on the save's evening (evening 7: it runs from the Cup west to the eddy south of Murk's barge). The
  // fishing camera sits south of the raft (+z) whatever way it faces, so the drift crosses its frame: the raft in the
  // drift, facing down it; north of it (the Drift Float's cast puts the raft a cast's length off the drift, on this side,
  // clear of Murk's barge to the south, and the camera drawn back with the line out takes in the float and the raft);
  // and in the drift's last metres, with the eddy to its left.
  drift: { at: { x: 37, z: 9.4 }, look: { x: 26, z: 10 } },
  driftSide: { at: { x: 34, z: 2 }, look: { x: 35, z: 9 } },
  eddy: { at: { x: 30, z: 11.5 }, look: { x: 26, z: 10 } },
  // The seedfall from far off (by the Lullaby, facing the Mother Cap) and from near the Mother's Cup (south of it, so the
  // Cup is in the fishing camera's frame).
  lullabyCap: { at: { x: -44, z: -21 }, look: { x: 51, z: 8 } },
  cupNear: { at: { x: 44, z: 16 }, look: { x: 48, z: 6 } },
  // The Drowned Greenhouse in the south-east bay's shallows (its door at 52, -31.3, the aisle running north): the raft in
  // its flooded aisle facing the door and the lamp, and the raft out in the bay north of it, where it is first seen.
  greenhouse: { at: { x: 52, z: -25.4 }, look: { x: 52, z: -31 } },
  ghOutside: { at: { x: 51, z: -11 }, look: { x: 52, z: -31 } },
  // (the art round) inside the Veilwater, under its curtain; south of Murk's barge, facing it
  veilIn: { at: { x: -82, z: 33.5 }, look: { x: -88, z: 39 } },
  barge: { at: { x: 30, z: 14 }, look: { x: 32, z: 25 } },
  // (Sporewood to its target pictures) the raft where each concept picture has it, low on the right, its rod to the
  // left: in the Lullaby's cove, in the Gill Harp's neck, west of the Mother's Cup, in the Veilwater's pool and off
  // the Greenhouse's front
  tLullaby: { at: { x: -50.5, z: -27.5 }, look: { x: -57, z: -32 } },
  tHarp: { at: { x: 5.5, z: 4.4 }, look: { x: 0, z: 8.5 } },
  tCup: { at: { x: 28.4, z: 16.5 }, look: { x: 31, z: 11.5 } },
  tVeil: { at: { x: -88.6, z: 35.8 }, look: { x: -92, z: 32.5 } },
  tGreenhouse: { at: { x: 53, z: -21 }, look: { x: 49, z: -23 } },
};

// Glasswater's places (its groundwork): each raft spot faces its place's monolith across the place's water, from the
// side of the Vault Seal; the Seal from the south-east; the North Trench from the Seal's floor.
// Glasswater's Drowned Library: each place from the fishing camera, and the four concept pictures' views (`nave`,
// `aisle`, `desk`, `above`), each with the camera the picture was drawn from (the view's `intro`).
const GLASSWATER_PLACES = {
  nave: { at: { x: 2, z: -31 }, look: { x: 0, z: -45 } },
  stacks: { at: { x: -30.6, z: -18 }, look: { x: -30.6, z: 0 } },
  reading: { at: { x: 27, z: -16 }, look: { x: 27, z: -4 } },
  undercroft: { at: { x: 42, z: 28 }, look: { x: 52, z: 30 } },
  desk: { at: { x: 0, z: 9 }, look: { x: 0, z: 20 } },
  deskOut: { at: { x: 0, z: -2 }, look: { x: 0, z: 20 } },
  stair: { at: { x: 0, z: 34 }, look: { x: 0, z: 47 } },
  conceptNave: { at: { x: 0.5, z: -8 }, look: { x: 0, z: -30 } },
  conceptAisle: { at: { x: -30.6, z: -16 }, look: { x: -30.6, z: 10 } },
  conceptDesk: { at: { x: 0.3, z: 26.2 }, look: { x: 0, z: 10 } },
  conceptAbove: { at: { x: 0.6, z: 9 }, look: { x: 0, z: 20 } },
  // the Dimming's view: up the nave from its north end, under the six chandeliers
  dimming: { at: { x: 0, z: -46 }, look: { x: 0, z: -30 } },
  // (the art round) beside a drift of books by the middle west case, under its chandelier; and over the sunken case
  // and the fallen column in the nave's north half
  closeNight: { at: { x: -3.2, z: -4.6 }, look: { x: -11, z: -13 } },
  depthDay: { at: { x: 1.5, z: -15 }, look: { x: 0, z: -24 } },
};
// the cameras of the four concept pictures (pos, look, fov) and which chandeliers are dimmed for the night one
const GLASS_CONCEPTS = {
  nave: { pos: [0, 5.2, 9], look: [0, 6, -40], fov: 58 },
  aisle: { pos: [-30.4, 4.8, -27.5], look: [-31, 6.6, 8], fov: 60 },
  desk: { pos: [0.2, 6.2, 37], look: [0, 2.5, 14], fov: 64 },
  above: { pos: [0.3, 15.5, -3.5], look: [0, -2.5, 13], fov: 56 },
  // (the light step) the Dimming: from the nave's north end, the six chandeliers in their two rows down the hall
  dimming: { pos: [0, 4.6, -52], look: [0, 9.5, 10], fov: 62 },
  // (the art round) close by the raft at night, over the water and a drift of books; and by day, looking down from
  // over the raft into the clear water at what lies below
  closeNight: { pos: [-5, 2.3, -7], look: [-10.8, -0.3, -10.6], fov: 56 },
  depthDay: { pos: [2.4, 8.5, -11], look: [-0.5, -5.5, -25], fov: 56 },
};

// The views, in the order they are taken. `session` names the save they need; `at` a place above or "setout" (the
// spot the set-out sail ends at); `hour` a key of HOURS; `act` an extra step before the scene settles.
const MOSSMERE_VIEWS = [
  ...["day", "dusk", "night"].map((hour) => ({ name: `dock-${hour}`, session: "found", at: "dock", hour })),
  ...["day", "dusk", "night"].map((hour) => ({
    name: `lily-maze-${hour}`,
    session: "found",
    at: "lily",
    hour,
  })),
  ...["day", "dusk", "night"].map((hour) => ({
    name: `bell-pool-${hour}`,
    session: "found",
    at: "bellpool",
    hour,
  })),
  { name: "open-water-dusk", session: "found", at: "setout", hour: "dusk" },
  { name: "open-water-night", session: "found", at: "setout", hour: "night" },
  { name: "under-the-span-night", session: "found", at: "span", hour: "night" },
  { name: "mossbell-isle-hob-dusk", session: "found", at: "hob", hour: "dusk" },
  { name: "bell-close-dusk", session: "found", at: "bellpool", hour: "dusk", frame: "bell_pool" },
  { name: "bell-close-night", session: "found", at: "bellpool", hour: "night", frame: "bell_pool" },
  { name: "veilback-brook-arrival", session: "found", at: "brook", hour: "setout", frame: "veilback_brook" },
  { name: "shore-reeds-dusk", session: "found", at: "shore", hour: "dusk" },
  // a low camera close along the north-west shore's reed bed (`cam`: the landmark camera's framing, held on it)
  {
    name: "reed-bed-low-dusk",
    session: "found",
    at: "nwShore",
    hour: "dusk",
    cam: { x: -34.5, y: 0.7, z: 44, side: [0.55, -0.85], elev: 5, dist: 7.5 },
  },
  // the normal fishing camera with the line cast 9 m ahead into Elder Sister's reeds
  { name: "reed-line-out-day", session: "found", at: "sister", hour: "day", act: "cast" },
  { name: "reed-isle-night", session: "found", at: "isleNorth", hour: "night" },
  { name: "raft-line-out-dusk", session: "found", at: "setout", hour: "dusk", act: "cast" },
  // close on the angler and the rod from the right side, a little behind, with the line cast 9 m ahead
  {
    name: "rod-close-dusk",
    session: "found",
    at: "setout",
    hour: "dusk",
    act: "cast",
    close: { side: 0.85, back: 0.5, elev: 12, dist: 3.4, ahead: 0.55, y: 1.05 },
  },
  { name: "hooked-fight-dusk", session: "found", at: "setout", hour: "dusk", act: "hook" },
  { name: "mist-locked-dusk", session: "locked", at: "mistview", hour: "dusk" },
  // close on a dock that keeps its mooring posts and buoy (the lake's second dock), seen from the open water at dusk
  { name: "dock-posts-dusk", session: "found", at: "dock", dock: 1, hour: "dusk", dockCam: true },
  { name: "mist-lifting-dusk", session: "locked", at: "mistview", hour: "dusk", act: "liftMist" },
];

// Sporewood's views (--lake sporewood), all from the one save: the arrival as the set-out sail leaves the raft, each
// free place at dusk from the raft, the two locked places under their mist, the open water by the hour, the raft with the
// line out.
const SPOREWOOD_VIEWS = [
  { name: "arrival-setout", session: "crossed", at: "setout", hour: "setout" },
  { name: "lullaby-dusk", session: "crossed", at: "lullaby", hour: "dusk" },
  { name: "gill-harp-dusk", session: "crossed", at: "harp", hour: "dusk" },
  // the two locked places through their own landmark camera (the one the mist lift uses), so the picture faces the place
  { name: "veilwater-locked-dusk", session: "crossed", at: "veil", hour: "dusk", frame: "veilwater" },
  { name: "mothers-cup-locked-dusk", session: "crossed", at: "cup", hour: "dusk", frame: "mothers_cup" },
  ...["day", "dusk", "night"].map((hour) => ({
    name: `open-water-${hour}`,
    session: "crossed",
    at: "open",
    hour,
  })),
  { name: "raft-line-out-dusk", session: "crossed", at: "setout", hour: "dusk", act: "cast" },
  // The spore drift by the hour from the fishing camera, the seedfall from far and near, the pods gathered in the
  // evening's eddy, and the Drift Float riding the drift (from the fishing camera and close).
  ...["day", "dusk", "night"].map((hour) => ({
    name: `drift-${hour}`,
    session: "crossed",
    at: "drift",
    hour,
  })),
  { name: "seedfall-lullaby", session: "crossed", at: "lullabyCap", hour: "seedfall" },
  { name: "seedfall-cup", session: "crossed", at: "cupNear", hour: "podsFalling" },
  // the Mother's Cup bought and lifted, a camera held west of it that takes in the Mother Cap over the Cup: pods in the
  // air and the first on the water
  {
    name: "seedfall-cap",
    session: "cup",
    at: "cupNear",
    hour: "podsFalling",
    cam: { x: 50, y: 8.5, z: 7, side: [-0.86, -0.5], elev: 9, dist: 34 },
  },
  { name: "pods-eddy-night", session: "crossed", at: "eddy", hour: "gathered" },
  { name: "drift-float-dusk", session: "crossed", at: "driftSide", hour: "dusk", act: "driftCast" },
  {
    name: "drift-float-close-dusk",
    session: "crossed",
    at: "driftSide",
    hour: "dusk",
    act: "driftCast",
    floatClose: { elev: 16, dist: 3.2, side: 0.6 },
  },
  // The Drowned Greenhouse: found and its mist lifted, from the fishing camera in its aisle by the hour (the save's
  // evening is 7, so Burr's lamp is lit at dusk and at night); hidden under its mist from the bay with the lamp lit; the
  // lamp seen far off from the set-out spot at dusk; the find, as the raft sails into it (the title shown with the
  // game's own page, so `hud`); and close on the door, the lamp and the clear spot beside it for Burr.
  ...["day", "dusk", "night"].map((hour) => ({
    name: `greenhouse-${hour}`,
    session: "ghfound",
    at: "greenhouse",
    hour,
  })),
  { name: "greenhouse-hidden-dusk", session: "crossed", at: "ghOutside", hour: "dusk" },
  { name: "greenhouse-lamp-far-dusk", session: "crossed", at: "setout", hour: "dusk" },
  {
    name: "greenhouse-find-dusk",
    session: "crossed",
    at: "ghOutside",
    hour: "dusk",
    act: "findGreenhouse",
    hud: true,
  },
  {
    name: "greenhouse-door-night",
    session: "ghfound",
    at: "greenhouse",
    hour: "night",
    cam: { x: 52.6, y: 1.1, z: -30.9, side: [0.25, 0.97], elev: 22, dist: 6 },
  },
];
// Sporewood's hunt pieces on their own (the debug hook huntArt, as the hunt's rules that call them are built apart):
// `art` lists pieces to show ([piece, options], options as huntArt.show takes them, `ahead` and `right` in metres from
// the raft as the view puts it), a scene to play (`scene`, held at second `hold`) or an overlay to draw (`overlay`,
// with `hud` so the page shows). Burr at his spot by the Greenhouse door at dusk and at night, close and from the
// fishing camera in the aisle; the Pacu's model on her own; the island rising (three moments) and the crunch (two);
// the cracked pod; eight moss rafts; Burr's Seed's meadow box on the raft; the notepad's five sketches, the catch
// card's five marks and Burr's Seed at the tally.
// (aimed a little in front of him, so the step's own obstacle does not turn the camera into the glasshouse)
const BURR_CAM = { x: 52.9, y: 0.95, z: -30.4, side: [-0.4, 0.92], elev: 12, dist: 2.6 };
const HUNT_ART_VIEWS = [
  ...["dusk", "night"].map((hour) => ({
    name: `burr-${hour}`,
    session: "ghfound",
    at: "greenhouse",
    hour,
    art: { show: [["burr"]] },
    cam: BURR_CAM,
  })),
  { name: "burr-aisle-dusk", session: "ghfound", at: "greenhouse", hour: "dusk", art: { show: [["burr"]] } },
  {
    name: "pacu-model-day",
    session: "crossed",
    at: "open",
    hour: "day",
    art: { show: [["pacu", { ahead: 8, y: 1.6, swim: 0.2, wet: 1, yawSide: true }]] },
    artCam: { ahead: 8, y: 1.6, elev: 6, dist: 5 },
  },
  {
    name: "pacu-model-dusk",
    session: "crossed",
    at: "open",
    hour: "dusk",
    art: { show: [["pacu", { ahead: 8, y: 1.6, swim: 0.2, wet: 1, yawSide: true }]] },
    artCam: { ahead: 8, y: 1.6, elev: 24, dist: 5 },
  },
  // the scenes at the evening's eddy (the save's: the north-west one) in the dusk of the seedfall, and the island once
  // more after dark
  ...[
    ["island-1-rise", 3.0, "podsFalling"],
    ["island-2-meadow", 4.9, "podsFalling"],
    ["island-3-dive", 6.9, "podsFalling"],
    ["island-2-meadow-night", 4.9, "gathered"],
  ].map(([name, hold, hour]) => ({
    name,
    session: "crossed",
    at: "eddy",
    hour,
    art: { scene: "island", hold },
  })),
  ...[
    ["crunch-1-back", 2.6],
    ["crunch-2-crack", 3.7],
  ].map(([name, hold]) => ({
    name,
    session: "crossed",
    at: "eddy",
    hour: "podsFalling",
    art: { scene: "crunch", hold },
  })),
  {
    name: "pod-close-dusk",
    session: "crossed",
    at: "open",
    hour: "dusk",
    art: { show: [["pod", { ahead: 3, y: 0.7, open: 0.55 }]] },
    artCam: { ahead: 3, y: 0.7, elev: 18, dist: 1.5 },
  },
  {
    name: "pod-line-dusk",
    session: "crossed",
    at: "open",
    hour: "dusk",
    art: { show: [["pod", { ahead: 2.2, y: 0.9, open: 0.55 }]] },
  },
  ...["dusk", "night"].map((hour) => ({
    name: `moss-rafts-${hour}`,
    session: "crossed",
    at: "open",
    hour,
    art: { show: [["mossRafts", { ahead: 7, n: 8, r: 3.2 }]] },
  })),
  {
    name: "moss-raft-close-dusk",
    session: "crossed",
    at: "open",
    hour: "dusk",
    art: { show: [["mossRafts", { ahead: 4, n: 1, r: 0 }]] },
    artCam: { ahead: 4, y: 0.1, elev: 30, dist: 2.2 },
  },
  ...["dusk", "night"].map((hour) => ({
    name: `meadow-raft-${hour}`,
    session: "crossed",
    at: "open",
    hour,
    art: { show: [["meadow"]] },
  })),
  {
    name: "meadow-raft-close-dusk",
    session: "crossed",
    at: "open",
    hour: "dusk",
    art: { show: [["meadow"]] },
    artCam: { ahead: -0.8, right: 0.4, y: 0.45, elev: 28, dist: 2.4, from: [0.35, -1] },
  },
  ...["map", "taken", "lineup", "swirl", "back"].map((key) => ({
    name: `pad-${key}`,
    session: "crossed",
    at: "open",
    hour: "dusk",
    hud: true,
    art: { overlay: ["pad", key] },
  })),
  ...["beak", "plates", "razor", "pads", "person"].map((mark) => ({
    name: `card-${mark}`,
    session: "crossed",
    at: "open",
    hour: "dusk",
    hud: true,
    art: { overlay: ["card", mark] },
  })),
  {
    name: "relic-tally",
    session: "crossed",
    at: "open",
    hour: "dusk",
    hud: true,
    art: { overlay: ["relic"] },
  },
];
// The art round (Sporewood's parity with Mossmere's graphics passes), all with every place found and lifted (`allfound`):
// each place by day and at dusk from the fishing camera (the Veilwater and the Cup through a camera held on them, as the
// fishing camera's frame misses them), Burr's mossy spot at the Greenhouse door, the lamps by the hour (a buoy, Murk's barge, the
// Greenhouse lamp), and the lake's own wildlife and drifting debris (`wild`: the debug hook sporeWild puts the creature
// in view and says where to look; a build without it shoots the same fixed camera, `cam`).
// (Sporewood to its target pictures) the designer's five concept pictures' views, all with every place found and lifted:
// the raft where the picture has it (low on the right, about ten metres out) and a camera held at the fishing camera's
// height over the water (4.9 m) where the picture's camera stands, looking where it looks: the Lullaby by day, the Gill
// Harp at dusk, the Mother's Cup at the seedfall, the Veilwater at night and the Drowned Greenhouse at dusk, with Burr at
// his door. Each is also taken at the hour of none of the others' pictures: the Lullaby at dusk and at night, and so on.
const FISH_CAM_Y = 4.9;
const targetCam = ([cx, cz], [x, y, z]) => {
  const dx = cx - x,
    dz = cz - z,
    h = Math.hypot(dx, dz),
    up = FISH_CAM_Y - y;
  return {
    x,
    y,
    z,
    side: [dx / h, dz / h],
    elev: (Math.atan2(up, h) * 180) / Math.PI,
    dist: Math.hypot(h, up),
  };
};
const TARGET_VIEWS = [
  ["1-lullaby", "tLullaby", ["day", "dusk", "night"], targetCam([-55, -16], [-54, 4.2, -46])],
  ["2-gill-harp", "tHarp", ["dusk", "day", "night"], targetCam([17, 7], [-8, 4.4, 6.5])],
  ["3-mothers-cup", "tCup", ["podsFalling", "day", "night"], targetCam([18, 16], [52, 11, 7.5])],
  ["4-veilwater", "tVeil", ["night", "day", "dusk"], targetCam([-80.5, 36.5], [-98, 2.6, 38.5])],
  ["5-greenhouse", "tGreenhouse", ["dusk", "day", "night"], targetCam([55, -12.5], [51.6, 3.2, -30])],
].flatMap(([name, at, hours, cam]) =>
  hours.map((hour, i) => ({
    name: `target-${name}${i ? `-${hour}` : ""}`,
    session: "allfound",
    at,
    hour,
    cam,
    exact: true,
    ...(at === "tGreenhouse" ? { art: { show: [["burr"]] } } : {}),
  })),
);
const PARITY_ART_VIEWS = [
  ...[
    ["lullaby", "lullaby"],
    ["harp", "harp"],
    // (the Veilwater from its north bank, looking into the pool past the curtain; the Mother's Cup and the Mother's Foot
    // beside it from the west, over the Cup's water)
    ["veil", "veilIn", { x: -88, y: 0.6, z: 37.5, side: [0.45, -0.89], elev: 16, dist: 11 }],
    ["cup", "cupNear", { x: 54.5, y: 0.8, z: 12, side: [-0.86, 0.5], elev: 14, dist: 11 }],
    ["greenhouse", "greenhouse"],
  ].flatMap(([name, at, cam]) =>
    ["day", "dusk"].map((hour) => ({
      name: `place-${name}-${hour}`,
      session: "allfound",
      at,
      hour,
      ...(cam ? { cam } : {}),
    })),
  ),
  ...["day", "dusk"].map((hour) => ({
    name: `burr-spot-${hour}`,
    session: "allfound",
    at: "greenhouse",
    hour,
    // (aimed just off the step's front, so its own obstacle does not turn the camera into the glasshouse)
    cam: { x: 52.6, y: 0.35, z: -29.75, side: [-0.3, 0.95], elev: 32, dist: 4.2 },
  })),
  ...["day", "dusk", "night"].map((hour) => ({
    name: `lamps-buoy-${hour}`,
    session: "allfound",
    at: "setout",
    hour,
    lampCam: { key: "buoy0", elev: 10, dist: 5.5 },
  })),
  ...["day", "dusk", "night"].map((hour) => ({
    name: `lamps-barge-${hour}`,
    session: "allfound",
    at: "barge",
    hour,
    cam: { x: 32.5, y: 2, z: 24.5, side: [-0.35, -0.94], elev: 9, dist: 13 },
  })),
  ...["dusk", "night"].map((hour) => ({
    name: `lamps-greenhouse-${hour}`,
    session: "allfound",
    at: "greenhouse",
    hour,
    // (asked for from the aisle; Burr stands between it and the lamp, so the landmark camera takes its other side: the lamp
    // seen from behind the door, past Burr, over his aisle and the raft to the lake. From further east the camera stood
    // outside the glasshouse's wall, which the game cut away round the raft only, and the picture was dark)
    cam: { x: 53.3, y: 1.9, z: -30, side: [-0.35, 0.94], elev: 10, dist: 4 },
  })),
  // (the designer's "the water looks terrible", 28 November 2026) the water from the fishing camera, as in play, at the
  // Lullaby, the Gill Harp and inside the Veilwater, by day, at dusk and at night
  ...[
    ["lullaby", "lullaby"],
    ["harp", "harp"],
    ["veil", "veilIn"],
  ].flatMap(([name, at]) =>
    ["day", "dusk", "night"].map((hour) => ({
      name: `water-${name}-${hour}`,
      session: "allfound",
      at,
      hour,
    })),
  ),
  ...[
    ["wader", "day"],
    ["wader", "dusk"],
    ["gliders", "dusk"],
    ["gliders", "night"],
    ["husks", "day"],
    ["strings", "dusk"],
  ].map(([kind, hour]) => ({
    name: `wild-${kind}-${hour}`,
    session: "allfound",
    at: "open",
    hour,
    wild: kind,
    cam: { x: -40, y: 0.6, z: 30, side: [0.3, -0.95], elev: 12, dist: 9 },
  })),
];
// Glasswater's views (--lake glasswater): the four concept pictures' views (the nave by day, the Stacks at dusk, the
// chandeliers and the desk at night with the two far chandeliers dimmed, the water from above), the set-out spot by
// the hour, each place by the hour with all of them open, the two maps under their mist, the desk hidden (its lamp
// seen from up the nave) and its find, and the Deep Stair.
const GLASSWATER_VIEWS = [
  {
    name: "concept-nave-day",
    session: "glassall",
    at: "conceptNave",
    hour: "day",
    intro: GLASS_CONCEPTS.nave,
  },
  {
    name: "concept-stacks-dusk",
    session: "glassall",
    at: "conceptAisle",
    hour: "dusk",
    intro: GLASS_CONCEPTS.aisle,
  },
  {
    name: "concept-desk-night",
    session: "glassall",
    at: "conceptDesk",
    hour: "night",
    intro: GLASS_CONCEPTS.desk,
    dim: [0, 1],
  },
  {
    name: "concept-above-night",
    session: "glassall",
    at: "conceptAbove",
    hour: "night",
    intro: GLASS_CONCEPTS.above,
  },
  ...["setout", "day", "dusk", "night"].map((hour) => ({
    name: `setout-${hour}`,
    session: "glass",
    at: "setout",
    hour,
  })),
  ...["nave", "stacks", "reading", "undercroft", "desk"].flatMap((at) =>
    ["day", "dusk", "night"].map((hour) => ({ name: `${at}-${hour}`, session: "glassall", at, hour })),
  ),
  ...["reading", "undercroft"].map((at) => ({
    name: `${at}-locked-dusk`,
    session: "glass",
    at,
    hour: "dusk",
  })),
  { name: "desk-hidden-dusk", session: "glass", at: "deskOut", hour: "dusk" },
  { name: "desk-find-dusk", session: "glass", at: "deskOut", hour: "dusk", act: "findDesk", hud: true },
  { name: "stair-dusk", session: "glassall", at: "stair", hour: "dusk" },
  // (the art round) the water and the books close by the raft at night, and the depth looked down into by day
  {
    name: "close-night",
    session: "glassall",
    at: "closeNight",
    hour: "night",
    intro: GLASS_CONCEPTS.closeNight,
  },
  { name: "depth-day", session: "glassall", at: "depthDay", hour: "day", intro: GLASS_CONCEPTS.depthDay },
  // The Dimming (the light step): the six chandeliers all lit, three of them out, and her chandelier the last one
  // lit, on the save's night (Glasswater's evening 2), the night's clock pinned (`time`) and the chandeliers settled at
  // once (`snap`), seen from the nave's north end.
  ...[
    ["lit", 15],
    ["half", 39],
    ["last", 55],
  ].map(([k, t]) => ({
    name: `dimming-${k}`,
    session: "glass",
    at: "dimming",
    hour: "night",
    time: { phase: "gloomtide", t },
    intro: GLASS_CONCEPTS.dimming,
    snap: !0,
  })),
];
const VIEWS =
  LAKE === "sporewood"
    ? [...SPOREWOOD_VIEWS, ...HUNT_ART_VIEWS, ...PARITY_ART_VIEWS, ...TARGET_VIEWS]
    : LAKE === "glasswater"
      ? GLASSWATER_VIEWS
      : MOSSMERE_VIEWS;
const PLACES_HERE =
  LAKE === "sporewood" ? SPOREWOOD_PLACES : LAKE === "glasswater" ? GLASSWATER_PLACES : PLACES;

// ---- the page's fixed clock and seeded random, installed before the game's own scripts run -------------------

function installClock(seed) {
  const realRaf = window.requestAnimationFrame.bind(window);
  const realNow = performance.now.bind(performance);
  const clock = { now: 0, step: 1000 / 30, frames: 0, realNow, pin: null };
  window.__shot = clock;
  let queue = [];
  let scheduled = false;
  let nextId = 1;
  const cancelled = new Set();
  const tick = () => {
    scheduled = false;
    clock.now += clock.step;
    clock.frames++;
    const pin = clock.pin;
    const run = window.__gw?.state?.run;
    if (pin && run) run.phaseTime = pin.t; // hold the hour while the scene settles
    const list = queue;
    queue = [];
    for (const [id, cb] of list) {
      if (cancelled.delete(id)) continue;
      try {
        cb(clock.now);
      } catch (e) {
        setTimeout(() => {
          throw e;
        });
      }
    }
  };
  window.requestAnimationFrame = (cb) => {
    const id = nextId++;
    queue.push([id, cb]);
    if (!scheduled) {
      scheduled = true;
      realRaf(tick);
    }
    return id;
  };
  window.cancelAnimationFrame = (id) => cancelled.add(id);
  performance.now = () => clock.now;
  // mulberry32
  let a = seed >>> 0;
  Math.random = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- saves ---------------------------------------------------------------------------------------------------------

const readSave = (name) => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));

function foundSave(quality) {
  const save = readSave("legend-sold");
  const loop = save.meta.loop;
  save.meta.settings.quality = quality;
  // Her water found (as the scenarios' withFound): the Bell Pool's harbour frame and bell are built.
  loop.hunt = {
    mossmere: {
      lineLesson: false,
      taleAt: 2,
      hobMet: 3,
      hobNight: 3,
      mapBy: "hob",
      sketches: { map: 3, taken: 3, lineup: 0, swirl: 0, back: 0 },
      found: true,
      foundEvening: 3,
      foundBy: "theft",
      foundAt: { x: -2, z: -12 },
      takenOn: "float",
      birdCutsceneSeen: true,
    },
  };
  for (const list of [loop.maps.places, loop.places.revealed, loop.lifted])
    list.includes("bell_pool") || list.push("bell_pool");
  // Veilback Brook revealed by the Veil Angler's Notebook.
  loop.finds.got.veil_notebook = 1;
  loop.places.revealed.includes("veilback_brook") || loop.places.revealed.push("veilback_brook");
  // --rod: that rod owned (every shop rod below it too) and fitted; the found pole as a find, fitted.
  if (ROD === "lamp_pole") {
    loop.finds.got.lamp_pole = 1;
    loop.found = { ...loop.found, rod: "lamp_pole" };
  } else if (ROD) {
    loop.tackle.rod = Math.max(loop.tackle.rod || 0, MOSSMERE_RODS.indexOf(ROD));
    loop.fit = { ...loop.fit, rod: ROD };
  }
  if (RAFTS[0]) loop.raft = raftLevels(RAFTS[0]);
  return JSON.stringify(save);
}

function lockedSave(quality) {
  const save = readSave("mid-mossmere");
  save.meta.settings.quality = quality;
  return JSON.stringify(save);
}

// Sporewood as the save left it (the barge there); --raft sets its raft parts as for Mossmere.
function crossedSave(quality) {
  const save = readSave("sporewood-crossed");
  save.meta.settings.quality = quality;
  if (RAFTS[0]) save.meta.loop.raft = raftLevels(RAFTS[0]);
  return JSON.stringify(save);
}

// Sporewood with the Mother's Cup bought and its mist lifted, so the seedfall's pods are seen falling into it.
function cupSave(quality) {
  const save = JSON.parse(crossedSave(quality)),
    loop = save.meta.loop;
  loop.places = loop.places || { revealed: [] };
  for (const list of [loop.maps.places, loop.places.revealed, (loop.lifted = loop.lifted || [])])
    list.includes("mothers_cup") || list.push("mothers_cup");
  return JSON.stringify(save);
}

// Sporewood with the Drowned Greenhouse found and its mist lifted (as a sail into it leaves the save).
function ghFoundSave(quality) {
  const save = JSON.parse(crossedSave(quality)),
    loop = save.meta.loop;
  loop.places = loop.places || { revealed: [] };
  loop.places.revealed = loop.places.revealed || [];
  for (const list of [loop.maps.places, loop.places.revealed, (loop.lifted = loop.lifted || [])])
    list.includes("drowned_greenhouse") || list.push("drowned_greenhouse");
  return JSON.stringify(save);
}

// Sporewood with all five places found, bought and lifted (the art round's pictures and its --speed).
function allFoundSave(quality) {
  const save = JSON.parse(ghFoundSave(quality)),
    loop = save.meta.loop;
  for (const id of ["veilwater", "mothers_cup"])
    for (const list of [loop.maps.places, loop.places.revealed, loop.lifted])
      list.includes(id) || list.push(id);
  return JSON.stringify(save);
}

// Glasswater as the debug path left it (the barge there, its two free places open, the maps and the Ledgers not).
function glassSave(quality) {
  const save = readSave("glasswater-crossed");
  save.meta.settings.quality = quality;
  if (RAFTS[0]) save.meta.loop.raft = raftLevels(RAFTS[0]);
  return JSON.stringify(save);
}

// Glasswater with its two maps bought and the Scrivener's Desk found, every mist lifted.
function glassAllSave(quality) {
  const save = JSON.parse(glassSave(quality)),
    loop = save.meta.loop;
  loop.places = loop.places || { revealed: [] };
  loop.places.revealed = loop.places.revealed || [];
  for (const id of ["reading_room", "undercroft", "scriveners_desk"])
    for (const list of [loop.maps.places, loop.places.revealed, (loop.lifted = loop.lifted || [])])
      list.includes(id) || list.push(id);
  return JSON.stringify(save);
}

const SAVES = {
  found: foundSave,
  locked: lockedSave,
  crossed: crossedSave,
  cup: cupSave,
  ghfound: ghFoundSave,
  allfound: allFoundSave,
  glass: glassSave,
  glassall: glassAllSave,
};

// ---- steps on the page ---------------------------------------------------------------------------------------------

const t0 = Date.now();
const say = (...a) => console.log(`${((Date.now() - t0) / 1000).toFixed(0).padStart(5)}s`, ...a);

const frames = (s, n) =>
  s.eval(
    (n) =>
      new Promise((resolve) => {
        let left = n;
        const f = () => (--left <= 0 ? resolve() : requestAnimationFrame(f));
        requestAnimationFrame(f);
      }),
    n,
  );

const setStep = (s, ms) => s.eval((ms) => (window.__shot.step = ms), ms);

async function setQuality(s, q) {
  await s.eval((q) => {
    const g = window.__gw;
    if (g.state?.meta?.settings) g.state.meta.settings.quality = q;
    g.render.setQuality(q);
  }, q);
}

async function openSession(browser, save) {
  const s = await GameSession.open(browser, { page: PAGE, save, debug: true, viewport: SETTLE_SIZE });
  await s.context.addInitScript(installClock, SEED);
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await s.boot();
  await setStep(s, 50); // the set-out's shows run on the game's clock: the longest step the game takes keeps them short
  let route;
  try {
    route = await s.sail({ timeoutMs: 600_000 });
  } catch (e) {
    if (!/stayed held/.test(String(e.message))) throw e;
    await s.waitUntilFree(600_000); // a set-out show on a slow machine can outlast the driver's own wait
    route = "sailed (a long set-out show waited out)";
  }
  await setStep(s, 1000 / 30);
  say(`  on the water: ${route}`);
  // The renderer's canvas, so the shot style can hide everything else.
  await s.eval(() => window.__gw.render.renderer.domElement.setAttribute("data-scenery-shot", "1"));
  const setout = await s.eval(() => {
    const p = window.__gw.player;
    return { x: p.position.x, z: p.position.z, yaw: Number(p.heading) || 0 };
  });
  return { s, setout };
}

// Puts the hour, the raft and any extra step in place, and holds the hour while the scene settles.
async function stage(s, view, setout) {
  // (a view may pin its own moment: `time`, a phase and its time)
  const hour = view.time || HOURS[view.hour];
  let place;
  if (view.at === "setout") place = { x: setout.x, z: setout.z, yaw: setout.yaw };
  else if (view.at === "dock") {
    // The lake's first dock (the world's own list), with the raft 10 m south of it, facing it.
    const dock = await s.eval((i) => {
      const d = window.__gw.world.getDocks?.()?.[i];
      return d ? { x: d.position.x, z: d.position.z } : null;
    }, view.dock ?? 0);
    if (!dock) throw new Error("the world lists no dock");
    const at = { x: dock.x, z: dock.z + 10 };
    place = { ...at, yaw: facing(at, dock) };
    if (view.dockCam) {
      // the landmark camera on the dock, from the lake's middle side: the raft is moved out of the way
      const k = Math.hypot(dock.x, dock.z) || 1;
      view = {
        ...view,
        cam: { x: dock.x, y: 0.8, z: dock.z, side: [-dock.x / k, -dock.z / k], elev: 12, dist: 7.5 },
      };
      place = { x: dock.x * 0.7, z: dock.z * 0.7, yaw: facing({ x: dock.x * 0.7, z: dock.z * 0.7 }, dock) };
    }
  } else
    place = { ...PLACES_HERE[view.at].at, yaw: facing(PLACES_HERE[view.at].at, PLACES_HERE[view.at].look) };
  await s.eval(
    ([hour, place, intro, dim]) => {
      const g = window.__gw;
      g.render.frameLandmark?.(null);
      // a view's own camera (Glasswater's concept pictures), and its chandeliers dimmed; every other view has none
      g.render.setIntroCamera?.(intro ? { ...intro, w: 1 } : null);
      const ch = g.data.glassChandelier;
      if (typeof ch === "function") for (let i = 0; i < 6; i++) ch(i, !(dim || []).includes(i));
      if (g.fishing?.state && g.fishing.state !== "idle") g.debug.fishPlayTo?.(0.995);
      if (g.state.run.phase !== hour.phase) g.debug.setPhase(hour.phase);
      window.__shot.pin = { t: hour.t };
      g.player.teleport({ x: place.x, z: place.z }, place.yaw);
    },
    [hour, place, view.intro || null, view.dim || null],
  );
  await frames(s, 10);
  await s.closeGuides(1500);
  // (Glasswater's Dimming views) the chandeliers as they should be at the pinned moment, with no easing
  if (view.snap) {
    await s.eval(() => window.__gw.world.library?.()?.snap?.());
    await frames(s, 3);
  }
  // Sporewood's hunt pieces (HUNT_ART_VIEWS): shown, played or drawn, with the landmark camera on them (`artCam`, in
  // metres from the raft as the view puts it)
  const artOut = await s.eval(
    ([art, place, cam]) => {
      const g = window.__gw,
        h = g.debug.huntArt;
      if (!h) return art || cam ? "no huntArt debug hook" : null;
      h.clear();
      if (!art) return null;
      const fx = -Math.sin(place.yaw),
        fz = -Math.cos(place.yaw),
        rel = (o) => {
          if (o?.ahead == null && o?.right == null) return o || {};
          const a = o.ahead || 0,
            r = o.right || 0;
          const x = place.x + fx * a - fz * r,
            z = place.z + fz * a + fx * r;
          return { ...o, x, z, yaw: o.yawSide ? place.yaw : o.yaw };
        };
      for (const [piece, o] of art.show || []) if (!h.show(piece, rel(o))) return `could not show ${piece}`;
      if (art.scene && !h.scene(art.scene, { hold: art.hold })) return `could not play ${art.scene}`;
      if (art.overlay && !h[art.overlay[0]]?.(...art.overlay.slice(1)))
        return `could not draw ${art.overlay}`;
      if (cam) {
        // `from`: where the camera is from its target, [right, ahead] of the raft (the landmark camera's `side`)
        const at = rel(cam),
          [r, a] = cam.from || [1, 0],
          side = [-fz * r + fx * a, fx * r + fz * a];
        g.render.frameLandmark(
          { x: at.x, y: cam.y, z: at.z, r: 1, side, elev: cam.elev, dist: cam.dist },
          { dur: 600 },
        );
      }
      return null;
    },
    [view.art || null, place, view.artCam || null],
  );
  if (artOut) throw new Error(artOut);
  // (the art round) the lake's wildlife put in view by its debug hook, which says where to look; a lamp spot framed close
  if (view.wild) {
    const cam = await s.eval(
      ([kind, place]) => window.__gw.debug.sporeWild?.stage?.(kind, place) || null,
      [view.wild, place],
    );
    if (cam) view = { ...view, cam };
  }
  if (view.lampCam) {
    const cam = await s.eval(
      ([lc, place]) => {
        const spot = (window.__gw.world.getLampSpots?.() || []).find((l) => l.key === lc.key);
        if (!spot) return null;
        const dx = place.x - spot.x,
          dz = place.z - spot.z,
          k = Math.hypot(dx, dz) || 1;
        return {
          x: spot.x,
          y: spot.y * 0.6,
          z: spot.z,
          r: 1,
          side: [dx / k, dz / k],
          elev: lc.elev,
          dist: lc.dist,
        };
      },
      [view.lampCam, place],
    );
    if (!cam) throw new Error(`no lamp spot ${view.lampCam.key}`);
    view = { ...view, cam };
  }
  if (view.cam && view.exact) {
    // (the concept pictures' views: the camera exactly where it is asked for, never turned aside by the raft's obstacles,
    // which the landmark camera keeps out of its frame; the obstacles are given back once the pose is set)
    await s.eval(async (cam) => {
      const g = window.__gw,
        own = g.world.getObstacles;
      g.world.getObstacles = () => null;
      g.render.frameLandmark(cam, { dur: 600 });
      for (let i = 0; i < 3; i++) await new Promise((res) => requestAnimationFrame(res));
      g.world.getObstacles = own;
    }, view.cam);
  } else if (view.cam) {
    await s.eval((cam) => window.__gw.render.frameLandmark(cam, { dur: 600 }), view.cam);
  } else if (view.frame) {
    // The place's landmark camera (the one the mist lift and the reveal use), held on it.
    await s.eval((id) => {
      const g = window.__gw,
        a = g.world.placeAnchor(id);
      if (!a) throw new Error(`no anchor for ${id}`);
      g.render.frameLandmark(a, { dur: 600 });
    }, view.frame);
  } else if (view.act === "cast") {
    await s.eval(
      ([p, close]) => {
        const g = window.__gw,
          d = 9;
        g.debug.castAt(p.x - Math.sin(p.yaw) * d, p.z - Math.cos(p.yaw) * d, 0.6);
        if (!close) return;
        // The landmark camera held on the angler: aimed a little ahead of the raft's middle, from its right side
        // and behind (forward is (-sin yaw, -cos yaw), right is (cos yaw, -sin yaw)).
        const [fx, fz] = [-Math.sin(p.yaw), -Math.cos(p.yaw)],
          [rx, rz] = [Math.cos(p.yaw), -Math.sin(p.yaw)],
          at = g.player.position;
        g.render.frameLandmark(
          {
            x: at.x + fx * close.ahead,
            y: close.y,
            z: at.z + fz * close.ahead,
            r: 1,
            side: [rx * close.side - fx * close.back, rz * close.side - fz * close.back],
            elev: close.elev,
            dist: close.dist,
          },
          { dur: 600 },
        );
      },
      [place, view.close || null],
    );
  } else if (view.act === "driftCast") {
    // Sporewood's Drift Float owned and fitted (as Murk's gift leaves it), cast into the spore drift past halfway
    // down it, the raft 9 m to its side facing it; with floatClose the landmark camera is held on the float.
    await s.eval(
      ([p0, close]) => {
        const g = window.__gw,
          loop = g.state.meta.loop,
          D = g.data,
          drift = D.sporeDriftOf(g.state.run.evening, "sporewood"),
          q = D.driftAt(drift, drift.len * 0.55),
          x = q.x,
          z = q.z,
          side = (p0.x - x) * -q.dz + (p0.z - z) * q.dx >= 0 ? 1 : -1,
          rx = x - q.dz * 9 * side,
          rz = z + q.dx * 9 * side,
          p = { x: rx, z: rz, yaw: Math.atan2(-(x - rx), -(z - rz)) };
        g.player.teleport({ x: p.x, z: p.z }, p.yaw);
        for (const id of ["drift_float", "seed_pouch"]) loop.parts.includes(id) || loop.parts.push(id);
        g.progression.loop.fitDepth("drift");
        g.debug.castAt(x, z, 0.6);
        if (!close) return;
        const [ux, uz] = [Math.cos(p.yaw), -Math.sin(p.yaw)];
        g.render.frameLandmark(
          {
            x,
            y: 0.1,
            z,
            r: 0.5,
            side: [ux * close.side + Math.sin(p.yaw), uz * close.side + Math.cos(p.yaw)],
            elev: close.elev,
            dist: close.dist,
          },
          { dur: 600 },
        );
      },
      [place, view.floatClose || null],
    );
  } else if (view.act === "findGreenhouse") {
    // Sail into the Greenhouse's aisle: the game finds it (its update, four times a second) and lifts its mist.
    await s.eval(() => {
      const g = window.__gw,
        a = g.data.loopPlace("drowned_greenhouse")?.area;
      if (!a) throw new Error("no Drowned Greenhouse");
      g.player.teleport({ x: a.x, z: a.z + 1 }, 0);
    });
  } else if (view.act === "findDesk") {
    // Sail onto the Scrivener's Desk's water: the game finds it, shows its title and lifts its mist.
    await s.eval(() => {
      const g = window.__gw,
        a = g.data.loopPlace("scriveners_desk")?.area;
      if (!a) throw new Error("no Scrivener's Desk");
      g.player.teleport({ x: a.x, z: a.z - 1 }, Math.PI);
    });
  } else if (view.act === "hook") {
    await s.eval(() => {
      const g = window.__gw;
      g.debug.fishOutcome("lose");
      if (!g.debug.fishHook("mossback_perch")) throw new Error("could not hook a fish");
    });
  } else if (view.act === "liftMist") {
    await s.eval(() => {
      const g = window.__gw,
        a = g.world.placeAnchor("under_the_span");
      g.world.liftMist("under_the_span", 3);
      if (a) g.render.frameLandmark(a, { dur: 600 });
    });
  }
}

async function shoot(s, view, dir, setting = RAFTS[0]) {
  await setStep(s, 50);
  // A hooked fish's fight and the mist lift are moments: they settle for less time.
  const settle =
    view.act === "hook"
      ? 30
      : view.act === "liftMist"
        ? 70
        : view.act === "findGreenhouse" || view.act === "findDesk"
          ? 72
          : SETTLE_FRAMES;
  await frames(s, settle);
  await setStep(s, 1000 / 30);
  await s.page.setViewportSize({ width: SHOT_W, height: SHOT_H });
  await setQuality(s, QUALITY);
  await frames(s, SHOT_FRAMES);
  view.hud ||
    (await s.page.addStyleTag({
      content:
        "*{visibility:hidden!important} canvas[data-scenery-shot]{visibility:visible!important}" +
        " html,body{background:#000!important}",
    }));
  await frames(s, 1);
  const file = join(dir, `${view.name}${suffix(setting)}.png`);
  await s.page.screenshot({ path: file, timeout: 300_000 });
  await s.eval(() =>
    document
      .querySelectorAll("style")
      .forEach((el) => /data-scenery-shot/.test(el.textContent) && el.remove()),
  );
  await s.page.setViewportSize(SETTLE_SIZE);
  await setQuality(s, "low");
  return file;
}

async function shots() {
  mkdirSync(OUT, { recursive: true });
  const views = ONLY ? VIEWS.filter((v) => ONLY.includes(v.name)) : VIEWS;
  if (ONLY) for (const n of ONLY) if (!VIEWS.some((v) => v.name === n)) console.error(`no view named ${n}`);
  const browser = await launchBrowser();
  const failed = [];
  try {
    for (const kind of Object.keys(SAVES)) {
      const mine = views.filter((v) => v.session === kind);
      if (!mine.length) continue;
      say(`session ${kind}: ${mine.length} views`);
      const { s, setout } = await openSession(browser, SAVES[kind](QUALITY));
      say(`  set-out spot ${setout.x.toFixed(1)}, ${setout.z.toFixed(1)}`);
      for (const view of mine)
        for (const [i, setting] of RAFTS.entries()) {
          const name = view.name + suffix(setting);
          try {
            // The first setting is the save's and the view is staged for it; the others are put in the game's
            // state, which the raft reads, with the view left as it is (staging again would move the camera).
            if (i === 0) await stage(s, view, setout);
            else if (kind !== "locked")
              await s.eval((levels) => {
                window.__gw.state.meta.loop.raft = levels;
              }, raftLevels(setting));
            const file = await shoot(s, view, OUT, setting);
            say(`  ${name}: ${file}`);
          } catch (e) {
            failed.push(name);
            say(`  ${name}: FAILED ${String(e.message || e).split("\n")[0]}`);
            await s.page.setViewportSize(SETTLE_SIZE).catch(() => {});
            await setQuality(s, "low").catch(() => {});
          }
        }
      await s.collectGameErrors();
      if (s.errors.length) say(`  page errors: ${s.errors.slice(0, 5).join(" | ")}`);
      await s.close();
    }
  } finally {
    await browser.close();
  }
  say(failed.length ? `done; not taken: ${failed.join(", ")}` : "done");
  if (failed.length) process.exitCode = 1;
}

// ---- --speed ---------------------------------------------------------------------------------------------------------

async function speed() {
  const browser = await launchBrowser();
  try {
    // Low unless --quality is given, so the dearer settings can be compared too.
    const q = args.includes("--quality") ? QUALITY : "low";
    // The scenery is built for the quality the save names when the lake loads (low or not, and medium or high for
    // some pieces), so the save carries the measured quality: a change of setting alone does not rebuild it.
    // (Sporewood: the Drowned Greenhouse found, so its glass and lamp are there with no mist over them; an older build
    // simply has no such place)
    // (the art round: every place found and lifted, and each of the five measured)
    const { s, setout } = await openSession(
      browser,
      LAKE === "sporewood" ? allFoundSave(q) : LAKE === "glasswater" ? glassAllSave(q) : foundSave(q),
    );
    await setQuality(s, q);
    const measure = () =>
      s.eval(
        () =>
          new Promise((resolve) => {
            const clock = window.__shot;
            let n = 0,
              start = 0;
            const f = () => {
              if (n === 0) start = clock.realNow();
              if (++n > 60) return resolve((clock.realNow() - start) / 60);
              requestAnimationFrame(f);
            };
            requestAnimationFrame(f);
          }),
      );
    const out = {};
    for (const [name, view] of [
      ["set-out spot", { at: "setout", hour: "dusk" }],
      LAKE === "sporewood"
        ? ["the Lullaby", { at: "lullaby", hour: "dusk" }]
        : LAKE === "glasswater"
          ? ["the Nave by day", { at: "conceptNave", hour: "day", intro: GLASS_CONCEPTS.nave }]
          : ["Lily Maze", { at: "lily", hour: "dusk" }],
      ...(LAKE === "sporewood"
        ? [
            ["the Gill Harp", { at: "harp", hour: "dusk" }],
            ["the Veilwater", { at: "veilIn", hour: "dusk" }],
            ["the Mother's Cup", { at: "cupNear", hour: "dusk" }],
            ["the Greenhouse", { at: "greenhouse", hour: "dusk" }],
          ]
        : []),
      ...(LAKE === "glasswater"
        ? [
            ["the Stacks at dusk", { at: "conceptAisle", hour: "dusk", intro: GLASS_CONCEPTS.aisle }],
            ["the desk at night", { at: "conceptDesk", hour: "night", intro: GLASS_CONCEPTS.desk }],
          ]
        : []),
    ]) {
      await stage(s, view, setout);
      await frames(s, 20);
      out[name] = await measure();
      // the last frame's totals (the game resets the renderer's counts at the start of each frame)
      const info = await s.eval(() => {
        const r = window.__gw.render.renderer.info.render;
        return { calls: r.calls, triangles: r.triangles };
      });
      console.log(
        `${name}: ${out[name].toFixed(1)} ms a frame (60 frames, 480x270, ${q});` +
          ` ${info.calls} draw calls, ${info.triangles} triangles`,
      );
      if (AB && LAKE === "sporewood") {
        const t = { without: [], with: [] },
          last = {};
        for (let k = 0; k < AB; k++)
          for (const on of [!1, !0]) {
            await s.eval((on) => {
              const g = window.__gw;
              g.data.LOOP.sporeArt = on;
              g.world.rebuildScenery();
            }, on);
            await frames(s, 20);
            t[on ? "with" : "without"].push(await measure());
            last[on ? "with" : "without"] = await s.eval(() => {
              const r = window.__gw.render.renderer.info.render;
              return `${r.calls} draw calls, ${r.triangles} triangles`;
            });
          }
        const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
        console.log(
          `  ${name}, art round off and on in turn (${AB} pairs): without ${mean(t.without).toFixed(1)} ms` +
            ` (${t.without.map((v) => v.toFixed(0)).join(", ")}; ${last.without}),` +
            ` with ${mean(t.with).toFixed(1)} ms (${t.with.map((v) => v.toFixed(0)).join(", ")}; ${last.with}):` +
            ` ${((mean(t.with) / mean(t.without) - 1) * 100).toFixed(1)}%`,
        );
      }
      if (!ART) continue;
      const extra = [["with Burr at the door", ["burr"]]];
      if (view.at === "setout")
        extra.push([
          "with eight moss rafts and the meadow box",
          ["mossRafts", { ahead: 6, n: 8, r: 3 }],
          ["meadow"],
        ]);
      for (const [what, ...pieces] of extra) {
        await s.eval(
          ([pieces, place]) => {
            const g = window.__gw,
              h = g.debug.huntArt,
              p = g.player.position,
              yaw = Number(g.player.heading) || 0;
            h.clear();
            for (const [piece, o] of pieces)
              h.show(
                piece,
                o?.ahead ? { ...o, x: p.x - Math.sin(yaw) * o.ahead, z: p.z - Math.cos(yaw) * o.ahead } : o,
              );
          },
          [pieces.map((x) => (Array.isArray(x) ? x : [x])), null],
        );
        await frames(s, 20);
        const ms = await measure(),
          info2 = await s.eval(() => {
            const r = window.__gw.render.renderer.info.render;
            return { calls: r.calls, triangles: r.triangles };
          });
        console.log(
          `${name}, ${what}: ${ms.toFixed(1)} ms a frame; ${info2.calls} draw calls, ${info2.triangles} triangles`,
        );
        await s.eval(() => window.__gw.debug.huntArt.clear());
      }
    }
    await s.close();
  } finally {
    await browser.close();
  }
}

// ---- the river test strip (--lake strip) ----------------------------------------------------------------------------

// Its views: where the raft is put (in the page, from the river's own model) and the hour; `top`, the strip from above.
const STRIP_VIEWS = [
  ...["day", "dusk", "night"].map((hour) => ({ name: `start-${hour}`, at: "start", hour })),
  { name: "footbridge-day", at: "bridgeView", hour: "day" },
  { name: "footbridge-dusk", at: "bridgeView", hour: "dusk" },
  { name: "riffle-lane-day", at: "riffleLane", hour: "day" },
  { name: "float-wake-day", at: "floatRun", hour: "day", act: "cast" },
  { name: "float-wake-close-day", at: "floatRun", hour: "day", act: "cast", close: true },
  { name: "above-day", at: "start", hour: "day", top: true },
];

async function openStrip(browser, quality, size = SETTLE_SIZE) {
  const s = await GameSession.open(browser, { page: PAGE, debug: true, viewport: size });
  await s.context.addInitScript(installClock, SEED);
  await s.page.reload({ waitUntil: "domcontentloaded" });
  await s.boot();
  const ok = await s.eval((q) => {
    const g = window.__gw;
    g.state.meta.settings.quality = q;
    g.render.setQuality(q);
    return g.debug.loop.riverStrip({});
  }, quality);
  if (!ok) throw new Error(`the strip did not open: ${JSON.stringify(await s.state())}`);
  await s.eval(() => window.__gw.player.skipGlide?.());
  await frames(s, 10);
  await s.eval(() => window.__gw.render.renderer.domElement.setAttribute("data-scenery-shot", "1"));
  return s;
}

// The raft at a view's spot, facing up the river (the camera turns there itself), the hour held.
async function stageStrip(s, view) {
  const hour = HOURS[view.hour];
  await s.eval(
    ([at, hour, act, close, top]) => {
      const g = window.__gw,
        M = g.debug.river.model(),
        D = g.data,
        R = D.RIVER;
      g.render.frameLandmark?.(null);
      g.render.setIntroCamera?.(null);
      if (g.fishing?.state && g.fishing.state !== "idle") g.fishing.cancel?.("home");
      if (g.state.run.phase !== hour.phase) g.debug.setPhase(hour.phase);
      window.__shot.pin = { t: hour.t };
      const along = (s, u) => {
        const a = M.main.S[Math.round((Math.max(0, Math.min(M.L, s)) / M.L) * (M.main.N - 1))];
        return { x: a.x + a.nx * u * a.w * 0.5, z: a.z + a.nz * u * a.w * 0.5, tx: a.tx, tz: a.tz };
      };
      let p;
      if (at === "start") p = { ...M.start, tx: 0, tz: 1 };
      else if (at === "bridgeView") p = along(M.bridge.s + 20, -0.3);
      else if (at === "riffleLane") {
        const f = M.fences[0],
          w = M.main.S[Math.round((f.s / M.L) * (M.main.N - 1))].w;
        p = along(f.s1 + 13, f.lane * (1 - 3 / (w * 0.5)));
      } else if (at === "floatRun") p = along(M.L * 0.69, 0.15);
      const yaw = p.yaw ?? Math.atan2(p.tx, p.tz);
      g.player.teleport({ x: p.x, z: p.z }, yaw);
      g.render.snapCamera?.();
      // (the strip from above: from high over its middle, north (upstream) at the top, with no fog)
      g.render.__own || (g.render.__own = g.render.render);
      if (top) {
        g.render.setIntroCamera({ pos: [0, 430, 60], look: [0, 0, 0], fov: 39, w: 1 });
        g.render.render = () => {
          g.render.scene.fog && (g.render.scene.fog.density = 0.0001);
          g.render.__own();
        };
      } else g.render.render = g.render.__own;
    },
    [view.at, hour, view.act || null, !!view.close, !!view.top],
  );
  await frames(s, 10);
  // (the cast once the raft and its rod have settled where they were put: a line cast from the rod's old place breaks)
  if (view.act === "cast")
    await s.eval((close) => {
      const g = window.__gw,
        M = g.debug.river.model(),
        p = g.player.position;
      {
        const v = M.viewYaw(p.x, p.z),
          d = 9,
          bx = p.x - Math.sin(v) * d,
          bz = p.z - Math.cos(v) * d;
        window.__stripCast = g.debug.castAt(bx, bz, 0.6);
        close &&
          g.render.frameLandmark(
            {
              x: bx,
              y: 0.1,
              z: bz,
              r: 0.5,
              side: [Math.sin(v) * 0.85 + Math.cos(v) * 0.5, Math.cos(v) * 0.85 - Math.sin(v) * 0.5],
              elev: 34,
              dist: 5.5,
            },
            { dur: 600 },
          );
      }
    }, !!view.close);
  await frames(s, 4);
}

async function stripShots() {
  mkdirSync(OUT, { recursive: true });
  const views = ONLY ? STRIP_VIEWS.filter((v) => ONLY.includes(v.name)) : STRIP_VIEWS;
  const browser = await launchBrowser();
  const failed = [];
  try {
    const s = await openStrip(browser, QUALITY);
    say(`strip open at ${QUALITY}: ${views.length} views`);
    for (const view of views)
      try {
        await stageStrip(s, view);
        const file = await shoot(
          s,
          { ...view, name: `${view.name}-${QUALITY === "high" ? "best" : QUALITY}` },
          OUT,
          null,
        );
        const st = await s.eval(() => ({
          cast: window.__stripCast ?? null,
          line: window.__gw.fishing.state,
        }));
        say(`  ${view.name}: ${file}${view.act ? ` (cast ${st.cast}, the line ${st.line})` : ""}`);
      } catch (e) {
        failed.push(view.name);
        say(`  ${view.name}: FAILED ${String(e.message || e).split("\n")[0]}`);
        await s.page.setViewportSize(SETTLE_SIZE).catch(() => {});
      }
    await s.collectGameErrors();
    if (s.errors.length) say(`  page errors: ${s.errors.slice(0, 5).join(" | ")}`);
    await s.close();
  } finally {
    await browser.close();
  }
  say(failed.length ? `done; not taken: ${failed.join(", ")}` : "done");
  if (failed.length) process.exitCode = 1;
}

async function stripSpeed() {
  const browser = await launchBrowser();
  try {
    const q = args.includes("--quality") ? QUALITY : "low";
    // (at 480x270, or at --size WxH)
    const size = process.argv.includes("--size")
      ? { width: SHOT_W, height: SHOT_H }
      : { width: 480, height: 270 };
    const s = await openStrip(browser, q, size);
    const measure = () =>
      s.eval(
        () =>
          new Promise((resolve) => {
            const clock = window.__shot;
            let n = 0,
              start = 0;
            const f = () => {
              if (n === 0) start = clock.realNow();
              if (++n > 60) return resolve((clock.realNow() - start) / 60);
              requestAnimationFrame(f);
            };
            requestAnimationFrame(f);
          }),
      );
    for (const [name, at] of [
      ["the start", "start"],
      ["the footbridge", "bridgeView"],
      ["a riffle", "riffleLane"],
    ]) {
      await stageStrip(s, { at, hour: "dusk" });
      await frames(s, 20);
      const ms = await measure(),
        info = await s.eval(() => {
          const r = window.__gw.render.renderer.info.render;
          return { calls: r.calls, triangles: r.triangles };
        });
      console.log(
        `${name}: ${ms.toFixed(1)} ms a frame (60 frames, ${size.width}x${size.height}, ${q}); ${info.calls} draw calls, ${info.triangles} triangles`,
      );
    }
    await s.close();
  } finally {
    await browser.close();
  }
}

// About 10 s of the raft drifting idle down a run, a frame every 0.2 s of the game's clock.
async function stripClip() {
  mkdirSync(CLIP, { recursive: true });
  const browser = await launchBrowser();
  try {
    const s = await openStrip(browser, QUALITY);
    await s.eval(() => {
      const g = window.__gw,
        M = g.debug.river.model(),
        a = M.main.S[Math.round(0.66 * (M.main.N - 1))];
      g.debug.setPhase("calm");
      window.__shot.pin = { t: 36 };
      g.player.teleport(
        { x: a.x + a.nx * 0.1 * a.w * 0.5, z: a.z + a.nz * 0.1 * a.w * 0.5 },
        Math.atan2(a.tx, a.tz),
      );
      g.render.snapCamera?.();
    });
    await setStep(s, 50);
    await frames(s, 40); // the raft left alone for 2 s: it has begun to drift
    await s.page.setViewportSize({ width: SHOT_W, height: SHOT_H });
    await setQuality(s, QUALITY);
    await s.page.addStyleTag({
      content:
        "*{visibility:hidden!important} canvas[data-scenery-shot]{visibility:visible!important} html,body{background:#000!important}",
    });
    const log = [];
    for (let k = 0; k < 50; k++) {
      await frames(s, 4);
      await s.page.screenshot({
        path: join(CLIP, `frame-${String(k).padStart(3, "0")}.png`),
        timeout: 300_000,
      });
      log.push(await s.eval(() => window.__gw.debug.river.raft()));
    }
    const a = log[0],
      b = log[log.length - 1];
    say(
      `clip: 50 frames; the raft drifted ${Math.hypot(b.x - a.x, b.z - a.z).toFixed(2)} m (${a.state?.mode} to ${b.state?.mode}, flow ${a.flow} to ${b.flow} m/s)`,
    );
    await s.close();
  } finally {
    await browser.close();
  }
}

// ---- free look (decisions.md, "Free look"): the camera turned, tilted and zoomed ------------------------------------
//
// --look --out <dir>: in the lake (--lake) the raft from its front, from high up, from low by the water and zoomed out
// (the camera's limits) at the set-out spot, and (with --lake glasswater) the camera pulled in by the hall's north wall;
// with --survey, every place of the lake from each of the four quarters at the usual height and distance, and from
// north and south high and zoomed out, to look for scenery made to be seen from one side only. Names: <lake>-<view>.
// --look --speed [--quality q] [--poses <file>] [--out <file>]: the frame time at the set-out spot at dusk as the
// camera usually is, then with the camera turned to each of eight bearings at the usual zoom and zoomed out (free
// look, as a player turns it), each pose kept; with --poses (a file written by --out), each pose is set instead as a
// film's camera would be (setIntroCamera), so an older build, with no free look, draws the very same views (a pose
// marked `free` is turned to with free look again, from its face and zoom).
const LOOK = args.includes("--look");
const SURVEY = args.includes("--survey");
const POSES = option("--poses", null);
// a view's camera: `face` the way it looks, a compass bearing in degrees (0 north, up the lake's map; 90 east), or
// "front" (from in front of the raft, looking back at it), or "usual"; `elev` "low", "high" or degrees above level;
// `zoom` "far", "near" or a factor on the usual distance
const LOOK_SETS = {
  mossmere: {
    session: "found",
    places: ["setout", "dock", "lily", "bellpool", "span", "hob", "nwShore", "brook"],
    lockedSession: "locked",
    locked: ["mistview"],
  },
  sporewood: {
    session: "allfound",
    places: ["setout", "lullaby", "harp", "veilIn", "cup", "greenhouse", "barge", "open"],
    lockedSession: "crossed",
    locked: ["veil", "cupNear"],
  },
  glasswater: {
    session: "glassall",
    places: ["setout", "nave", "stacks", "reading", "undercroft", "desk", "stair"],
    lockedSession: "glass",
    locked: ["reading", "undercroft"],
  },
  strip: { places: ["start", "bridgeView", "riffleLane", "floatRun"] },
};
const lookViews = () => {
  const set = LOOK_SETS[LAKE],
    first = set.places[0],
    out = [
      { name: "front", at: first, face: "front" },
      { name: "high", at: first, face: "usual", elev: "high" },
      { name: "low", at: first, face: "usual", elev: "low" },
      { name: "zoomed-out", at: first, face: "usual", zoom: "far" },
    ];
  // in the Stacks' aisle by the hall's west wall, the camera turned to stand between the raft and the wall
  LAKE === "glasswater" && out.push({ name: "wall-pulled-in", at: "stacks", face: 90, zoom: "far" });
  if (!SURVEY) return out.map((v) => ({ ...v, session: set.session }));
  const views = [];
  for (const [session, places, tag] of [
    [set.session, set.places, ""],
    [set.lockedSession || set.session, set.locked || [], "-locked"],
  ])
    for (const at of places) {
      for (const face of [0, 90, 180, 270]) views.push({ name: `${at}${tag}-${face}`, session, at, face });
      for (const face of [0, 180])
        views.push({ name: `${at}${tag}-far-${face}`, session, at, face, elev: 40, zoom: "far" });
    }
  return views;
};
// Turns, tilts and zooms the camera with free look (the scenery drawn for it first, so it may go out to its farthest).
async function applyLook(s, view) {
  // a word from Murk or Hob, or a guide box, that holds the screen: pressed through
  for (let k = 0; k < 30 && (await s.eval(() => window.__gw.ui.isBlocking?.() === true)); k++) {
    await s.clickButton(/^(Next|Got it)$/);
    await frames(s, 3);
  }
  await s.waitFor("free look", 30_000, () => window.__gw.render.freeLook?.(0.001));
  await s.waitFor(
    "the scenery drawn for the camera",
    120_000,
    () => window.__gw.render.lookState().solids === "ready",
  );
  const r = await s.eval((v) => {
    const g = window.__gw,
      r = g.render,
      L = r.lookState(),
      now = r.getYaw(),
      M = g.debug.river?.on?.() ? g.debug.river.model() : null,
      p = g.player.position,
      // "usual": where the camera looks when no one has turned it (north on a lake, up the channel on the river)
      want =
        v.face === "usual"
          ? M
            ? M.viewYaw(p.x, p.z)
            : 0
          : v.face === "front"
            ? (Number(g.player.heading) || 0) + Math.PI
            : (-v.face * Math.PI) / 180,
      dYaw = Math.atan2(Math.sin(want - now), Math.cos(want - now)),
      base = L.elev - L.pitch,
      elev = v.elev == null ? base : typeof v.elev === "number" ? v.elev : L.limits[v.elev],
      zoom = v.zoom == null ? 1 : typeof v.zoom === "number" ? v.zoom : L.limits[v.zoom];
    return r.freeLook(dYaw, elev - L.elev, zoom / L.zoom);
  }, view);
  if (!r) throw new Error("free look was refused");
}
const facingOf = (s) => s.eval(() => window.__gw.render.lookState());

async function lookShots() {
  mkdirSync(OUT, { recursive: true });
  const views = lookViews().filter((v) => !ONLY || ONLY.includes(v.name));
  const browser = await launchBrowser();
  const failed = [];
  try {
    const sessions = LAKE === "strip" ? [null] : [...new Set(views.map((v) => v.session))];
    for (const kind of sessions) {
      const mine = views.filter((v) => LAKE === "strip" || v.session === kind);
      if (!mine.length) continue;
      say(`session ${kind || "strip"}: ${mine.length} views`);
      const opened =
        LAKE === "strip"
          ? { s: await openStrip(browser, QUALITY) }
          : await openSession(browser, SAVES[kind](QUALITY));
      const { s, setout } = opened;
      for (const view of mine) {
        const name = `${LAKE}-${view.name}`;
        try {
          if (LAKE === "strip")
            await stageStrip(s, { at: view.at === "setout" ? "start" : view.at, hour: "day" });
          else await stage(s, { ...view, hour: view.hour || "day" }, setout);
          await applyLook(s, view);
          const file = await shoot(s, { ...view, name }, OUT, null);
          const l = await facingOf(s);
          say(
            `  ${name}: ${file} (yaw ${l.yawDeg}, ${l.elev} deg, ${l.dist} m${l.pulled != null ? `, pulled in to ${l.pulled} m from the deck` : ""}${l.lifted != null ? `, lifted ${l.lifted} m` : ""}${l.risen != null ? `, risen ${l.risen} deg` : ""})`,
          );
        } catch (e) {
          failed.push(name);
          say(`  ${name}: FAILED ${String(e.message || e).split("\n")[0]}`);
          await s.page.setViewportSize(SETTLE_SIZE).catch(() => {});
          await setQuality(s, "low").catch(() => {});
        }
      }
      await s.collectGameErrors();
      if (s.errors.length) say(`  page errors: ${s.errors.slice(0, 5).join(" | ")}`);
      await s.close();
    }
  } finally {
    await browser.close();
  }
  say(failed.length ? `done; not taken: ${failed.join(", ")}` : "done");
  if (failed.length) process.exitCode = 1;
}

async function lookSpeed() {
  const browser = await launchBrowser();
  const q = args.includes("--quality") ? QUALITY : "low";
  const result = { lake: LAKE, quality: q, page: PAGE || "repo", views: [] };
  try {
    const { s, setout } =
      LAKE === "strip"
        ? { s: await openStrip(browser, q) }
        : await openSession(
            browser,
            LAKE === "sporewood" ? allFoundSave(q) : LAKE === "glasswater" ? glassAllSave(q) : foundSave(q),
          );
    await setQuality(s, q);
    const measure = () =>
      s.eval(
        () =>
          new Promise((resolve) => {
            const clock = window.__shot;
            let n = 0,
              start = 0;
            const f = () => {
              if (n === 0) start = clock.realNow();
              if (++n > 60) return resolve((clock.realNow() - start) / 60);
              requestAnimationFrame(f);
            };
            requestAnimationFrame(f);
          }),
      );
    const info = () =>
      s.eval(() => {
        const g = window.__gw,
          r = g.render.renderer.info.render,
          c = g.render.camera,
          e = c.matrixWorld.elements;
        return {
          calls: r.calls,
          triangles: r.triangles,
          pose: {
            pos: [c.position.x, c.position.y, c.position.z],
            look: [c.position.x - e[8] * 10, c.position.y - e[9] * 10, c.position.z - e[10] * 10],
            fov: c.fov,
          },
        };
      });
    const restage = () =>
      LAKE === "strip"
        ? stageStrip(s, { at: "start", hour: "dusk" })
        : stage(s, { at: "setout", hour: "dusk" }, setout);
    await restage();
    await frames(s, 20);
    const usual = { name: "usual", ms: await measure(), ...(await info()) };
    result.views.push(usual);
    console.log(
      `${LAKE} usual: ${usual.ms.toFixed(1)} ms (${q}); ${usual.calls} calls, ${usual.triangles} triangles`,
    );
    const poses = POSES
      ? JSON.parse(readFileSync(POSES, "utf8")).views.filter((v) => v.name !== "usual")
      : null;
    const list =
      poses ||
      [1, "far"].flatMap((zoom) =>
        [0, 45, 90, 135, 180, 225, 270, 315].map((face) => ({
          name: `${face}${zoom === 1 ? "" : "-far"}`,
          face,
          zoom,
        })),
      );
    for (const v of list) {
      // (a pose marked `free` is turned to with free look again, from its face and zoom)
      if (v.pose && !v.free) await s.eval((p) => window.__gw.render.setIntroCamera({ ...p, w: 1 }), v.pose);
      else await s.eval(() => window.__gw.render.setIntroCamera(null)), await applyLook(s, v);
      await frames(s, 20);
      const row = { name: v.name, face: v.face, zoom: v.zoom, ms: await measure(), ...(await info()) };
      v.pose && !v.free && (row.pose = v.pose);
      row.how = v.pose && !v.free ? "film camera" : "free look";
      result.views.push(row);
      console.log(
        `${LAKE} ${row.name}: ${row.ms.toFixed(1)} ms; ${row.calls} calls, ${row.triangles} triangles`,
      );
    }
    poses && (await s.eval(() => window.__gw.render.setIntroCamera(null)));
    await s.close();
  } finally {
    await browser.close();
  }
  OUT && writeFileSync(OUT, JSON.stringify(result, null, 1));
}

await (LOOK
  ? SPEED
    ? lookSpeed()
    : lookShots()
  : LAKE === "strip"
    ? CLIP
      ? stripClip()
      : SPEED
        ? stripSpeed()
        : stripShots()
    : SPEED
      ? speed()
      : shots());
