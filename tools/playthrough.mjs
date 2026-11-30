#!/usr/bin/env node
// A timed play-through of the whole Mossmere hunt, by script: New Game (fresh profile, Wick "Tallow"), then
// evening after evening until the thief is landed and the ending tally is done, or the evening limit passes.
// It changes nothing in the game. It prints one line per evening and a summary, and writes both as JSON.
//
// How it plays: a keen player, as Sporewood's and Glasswater's below.
// - Screens are worked as a player works them: the driver's sail, the tally's Sold button, Murk's and Hob's
//   speech boxes, the notepad's close button, the catch card's Keep, Let go and Into the tin.
// - On a clock of the game's own evening (day 40 s, dusk 20 s, then night; the old bell strikes 60 s after dark, 120 s
//   on the clock, and her time runs to 300 s; home when the hold is full or at 300 s) it fishes the best place and rig
//   for the hour by value a cast (the game's own shares of the bites at open water off the set-out spot and each
//   place it can fish, on each bait held, on the float and the Sounding Lead, and each lure owned, at Murk's price),
//   with the game's own cast, bite, size, landing chance and fight, and keeps every fish landed until the hold is
//   full, which Murk's tally sells. It buys the bait it fishes, then the hunt's parts as Murk shelves them (the
//   Turnback Hook, Chafe Gut, Braided Gut, then the Waxed Silk). It buys no maps, rods, reels or creels.
// - It follows the clues and the notepad's "What to try next": Hob's lamp until his map is drawn (then once a night
//   for his next line); from his map, at midnight in Hob's part, to each boil seen and a cast under it until the theft
//   finds her water; then at the marked spot after the bell, worms on the Sounding Lead until the swirl is drawn, then
//   a live minnow on the lead. On those nights the hold keeps one place free (the game refuses every cast with a full
//   hold), and once the swirl is drawn the tin is filled first, at the place and rig most likely to bring a minnow.
//   While the notepad says "Murk sells what holds" (after a loss, until the part that broke is bettered), it does not
//   go out for her but fishes for clams all evening.
// - The raft is moved by teleport (to Hob's rock, to a place, to Hob's part, to a boil, to the marked spot), so
//   sailing time is not counted. The wait to midnight is skipped with the debug clock, as the scenarios do.
// - Her answer to each cast in her time is the game's own (fishHerCast) with a random roll; a take is hooked with
//   fishHook and fought to its end with the game's own landing roll.
// - Shelf buys use the shelf's own call (loop.buy) and fitting uses the tackle screen's calls (fitDepth, fit).
//
// Usage: node tools/playthrough.mjs [--out run.json] [--evenings 40] [--page Gloomwater-Mossmere.html]
//   [--lake sporewood|glasswater --from save.txt]
//
// With --lake sporewood it plays Sporewood's hunt (sporewood-plan.md) from a save whose barge is in Sporewood (by
// default tools/fixtures/sporewood-crossed.json made into a first arrival: no Sporewood evening played yet), evening
// after evening until the wandering island is landed and her ending tally is done. Its player is a keen one: on a
// clock of the game's seconds (day 40 s, dusk 20 s, then night, home when the hold is full or at 300 s, as the
// earnings study kept it) it fishes the best place and rig for the hour by value a cast (the game's own shares of the
// bites, priced at Murk's price), with the game's own cast, bite, size and fight, and keeps every fish landed until
// the hold is full, which Murk's tally sells. It buys Spore Cake for the next evening, then the rig's parts as Murk
// shelves them (the Burl Hook, the Brass Trace, the Rootthread) and saves for the Mothsilk. It follows the clues: to
// Burr's lamp at dusk once the tale has named him, until his almanac is drawn; three Capseeds gathered in the
// seedfall (the raft put on floating pods); in her time to where the drift ends, following the moss rafts in; then
// two ordinary casts by her eddy (which may bring up a cracked pod) and her own answer (fishHerCast) on Spore Cake
// until the refusal is drawn, then on a Capseed under the Drift Float. Its evenings in the summary are Sporewood's own.
//
// With --lake glasswater it plays Glasswater's hunt (glasswater-plan.md) the same way, from a save whose barge is in
// Glasswater (by default tools/fixtures/glasswater-crossed.json made into a first arrival: no Glasswater evening
// played, no clams there, its plain kit, and Hob's Lamp and Burr's Seed, which a player who got there holds). Its
// keen player keeps the same clock (Glasswater's night is where her time is: 60 to 240 s after dark, the evening's
// 120 to 300 s), fishes the best place and rig for the hour, fits the Glowbead Float, and buys the bait it fishes,
// the Circle Hook, the Sharkskin Trace, Glass-Gut and the Frostsilk as Murk shelves them. It follows the clues: to
// the Scrivener's green lamp at dusk once the tale has named him, until his open line is drawn; then each night in
// her time to the chandelier that went out last (glassDimmingOf: the one a player watches go out last), 12 m off to
// see a pale mote, two casts 9 m off (which may bring up a frosted shard), then in under it; once the light has risen,
// her own answer (fishHerCast) on what is on the hook until the refusal is drawn, then on cut bait from the cooler
// (the first fish landed that evening cut for bait, two pieces) under the Glowbead Float, a cast every 12 s of her
// time. On a night of her time it keeps one place in the hold free, since the game refuses every cast with a full
// hold. Its evenings in the summary are Glasswater's own, and each beat's second on the evening's clock is kept
// beside its evening.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_PAGE, GameSession, MURK_BOX_BUTTON, launchBrowser } from "./game-driver.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i < 0 ? fallback : args[i + 1];
};
const OUT = option("--out", null);
const MAX_EVENINGS = Number(option("--evenings", 40)) || 40;
const PAGE = option("--page", DEFAULT_PAGE);
const SAVES = option("--saves", null); // a folder: the save string after each evening, as e<N>.save
const FROM = option("--from", null); // a save file to start from instead of New Game (for testing the tool)
const LAKE = option("--lake", "mossmere");

const LEGEND = "belled_matriarch";
const MIDNIGHT_AT = 60;
const HER_CENTRE = { x: -4, z: -14 };
const HOB_ROCK = { x: -30, z: 4 };
// Inside Hob's shaded part, about 11 m from her centre: where a player told "be in Hob's part" would wait.
const HOBS_PART = { x: -14, z: -18 };
const MIDNIGHT_LINE = "Far off, the old bell on the toll-tower strikes midnight.";

const t0 = Date.now();
const clock = () => `${((Date.now() - t0) / 60000).toFixed(1)}m`;
const say = (...a) => console.log(clock(), ...a);
const short = (text, n = 8) =>
  String(text || "")
    .split(/\s+/)
    .slice(0, n)
    .join(" ");

// ---- small steps on the page --------------------------------------------------------------------------------

const loopState = (s) =>
  s.eval(() => {
    const g = window.__gw,
      st = g.progression.loop.state();
    return JSON.parse(
      JSON.stringify({
        clams: st.clams,
        evenings: st.evenings,
        tackle: st.tackle,
        parts: st.parts,
        fitted: st.fitted,
        shelved: st.arrivals?.shelved ?? [],
        hunt: st.hunt?.mossmere ?? null,
        orders: st.orders ?? [],
        home: st.home,
        relics: st.relics ?? [],
        bait: st.bait?.mossmere ?? {},
        holdSlots: st.holdSlots,
        next: g.progression.loop.notepad?.()?.next ?? null,
      }),
    );
  });

const shelfNow = (s) =>
  s.eval(() =>
    window.__gw.progression.loop
      .shelf()
      .tabs.flatMap((t) =>
        t.items.map((i) => ({ tab: t.id, id: i.id, name: i.name, price: i.price, bought: !!i.bought })),
      ),
  );

// Records toasts, boils, escapes and landings on the page from now on.
const listen = (s) =>
  s.eval(() => {
    const g = window.__gw;
    // The bus can be a new one on each trip, so the listeners go on each bus once.
    if (g.bus.__ptListening) return;
    g.bus.__ptListening = true;
    window.__pt ||= { toasts: [], boils: [], escaped: [], landed: [], scene: [] };
    g.bus.on("toast", (e) => window.__pt.toasts.push(String(e?.text ?? "")));
    g.bus.on("hunt:boil", (b) => window.__pt.boils.push(JSON.parse(JSON.stringify(b))));
    g.bus.on("fish:escaped", (e) => window.__pt.escaped.push(JSON.parse(JSON.stringify(e))));
    g.bus.on("fish:landed", (e) => window.__pt.landed.push(e?.species?.id ?? null));
    g.bus.on("hunt:birdScene", (e) => window.__pt.scene.push(e.phase));
  });
const takeToasts = (s) =>
  s.eval(() => {
    const t = window.__pt.toasts.slice();
    window.__pt.toasts.length = 0;
    return t;
  });

const teleport = (s, at) => s.eval((a) => window.__gw.player.teleport(a, 0), at);

// The night clock put at t seconds after dark (the scenarios' atNight), with two frames run.
const atNight = (s, t) =>
  s.eval(async (t) => {
    const g = window.__gw,
      run = g.state.run;
    const was = `${run.phase}@${Number(run.phaseTime).toFixed(1)}`;
    if (run.phase !== "gloomtide") g.debug.setPhase("gloomtide");
    run.phaseTime = t;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    (window.__ptTrace ||= []).push(
      `${was}>${t}>${run.phase}@${Number(run.phaseTime).toFixed(1)}:${run.midnight?.struck}`,
    );
    return run.midnight ? JSON.parse(JSON.stringify(run.midnight)) : null;
  }, t);

// One cast's fish, drawn from the game's own bite roll for this place, light, bait and depth.
const rollFish = (s, bait) =>
  s.eval((bait) => {
    const r = window.__gw.debug.fishPoolRoll(300, { bait });
    const entries = Object.entries(r?.counts || {}).filter(
      ([id]) => id !== "none" && id !== "belled_matriarch",
    );
    const total = entries.reduce((n, [, c]) => n + c, 0);
    if (!total) return null;
    let u = Math.random() * total;
    for (const [id, c] of entries) if ((u -= c) <= 0) return id;
    return entries.at(-1)[0];
  }, bait);

// Presses the visible card button matching re; returns its text or null.
const press = (s, re) => s.clickButton(re);

// Hob's boxes: reads each and presses its button until he is done.
async function hearHob(s, waitMs = 15000) {
  const lines = [];
  for (const end = Date.now() + waitMs; Date.now() < end; ) {
    const said = await s.eval(
      () => document.querySelector('.gw-modal[data-modal="hob"].gw-in .gw-hob-text')?.textContent ?? null,
    );
    if (said) {
      lines.push(said);
      await s.eval(() => document.querySelector('.gw-modal[data-modal="hob"].gw-in .gw-hob-ok')?.click());
      await s.pause(600);
    } else if (lines.length) break;
    else await s.pause(500);
  }
  return lines;
}

// Hooks a fish (fishHook) with the game's own landing roll and plays the fight to its end, as the scenarios'
// hookOnce does. Returns { p, escape } or { p, landed } or { find: true }.
async function hookAndPlay(s, id) {
  const hooked = await s.eval((id) => {
    const g = window.__gw;
    g.debug.fishOutcome(null);
    const ok = g.debug.fishHook(id);
    return {
      ok,
      state: g.fishing.state,
      p: g.debug.fishChance(),
      loss: g.debug.fishPlay()?.loss ?? null,
      end: g.debug.fishPlay()?.end ?? null,
      escaped: window.__pt.escaped.length,
      landed: window.__pt.landed.length,
      bob: g.debug.fishing()?.bob ?? null,
      raft: { x: g.player.position.x, z: g.player.position.z },
    };
  }, id);
  if (!hooked.ok || hooked.state !== "reeling") return { failed: true, hooked };
  await s.eval(() => window.__gw.debug.fishPlayTo(0.995));
  for (const end = Date.now() + 150000; Date.now() < end; ) {
    const now = await s.eval(() => ({
      escaped: window.__pt.escaped.length,
      last: window.__pt.escaped.at(-1) ?? null,
      landed: window.__pt.landed.length,
      lastLanded: window.__pt.landed.at(-1) ?? null,
      card: [...document.querySelectorAll("button")].some(
        (b) => /Keep|Let go/.test(b.textContent) && b.getBoundingClientRect().width > 0,
      ),
      line: [...document.querySelectorAll(".gw-strike-gear")].map((e) => e.textContent.trim()).join(" "),
    }));
    if (now.escaped > hooked.escaped) {
      await s.pause(1200);
      const line = await s.eval(() =>
        [...document.querySelectorAll(".gw-strike-gear")].map((e) => e.textContent.trim()).join(" "),
      );
      return {
        p: hooked.p,
        end: hooked.end,
        loss: hooked.loss,
        escape: now.last,
        line,
        bob: hooked.bob,
        raft: hooked.raft,
      };
    }
    if (hooked.p === 1 && now.card) return { find: true };
    if (now.landed > hooked.landed && now.card)
      return { p: hooked.p, end: hooked.end, landed: now.lastLanded };
    await press(s, /^Got it$/);
    await s.pause(400);
  }
  return { stuck: true };
}

// Waits for the fishing line to be idle and nothing to hold the screen, letting go of any card.
async function settle(s) {
  for (const end = Date.now() + 90000; Date.now() < end; ) {
    if (await press(s, /^\d?Let go\b/)) await s.pause(800);
    const idle = await s.eval(() => window.__gw.fishing.state === "idle" && !window.__gw.ui.isBlocking?.());
    if (idle) return;
    // The bird at midnight is skipped with one press, as a player would.
    if (await s.eval(() => !!window.__gw.game.birdScene?.())) await s.page.keyboard.press("Enter");
    await s.closeGuides(1000);
    await s.pause(500);
  }
}

// Goes home and works the tally: Sold, Murk's box page by page, Sold again, then the notepad and any guide or
// Murk box at the jetty. Returns what was said and shown.
async function tally(s) {
  for (const homeBy = Date.now() + 90000; !(await s.eval(() => window.__gw.game.goHome())); ) {
    if (Date.now() > homeBy) throw new Error(`the game will not go home; ${JSON.stringify(await s.state())}`);
    if (await s.eval(() => !!window.__gw.game.birdScene?.())) await s.page.keyboard.press("Enter");
    await s.closeGuides(3000);
    await s.pause(1000);
  }
  const soldVisible = () =>
    [...document.querySelectorAll("button")].some(
      (b) => b.textContent.trim() === "Sold" && b.getBoundingClientRect().width > 0,
    );
  await s.waitFor("Murk's tally", 120000, soldVisible);
  const out = { murk: [], hob: [], hunt: "", gift: "", rows: [], pad: null, guides: 0 };
  await press(s, /^Sold$/);
  await s.pause(2500);
  const card = await s.eval(() => {
    const text = (sel) => document.querySelector(sel)?.textContent.replace(/\s+/g, " ").trim() ?? "";
    return {
      hunt: text(".gw-tally-hunt"),
      gift: text(".gw-tally-gift"),
      rows: [...document.querySelectorAll(".gw-trow")].map((r) => r.textContent.replace(/\s+/g, " ").trim()),
    };
  });
  Object.assign(out, card);
  // Murk's box, then Sold, then whatever opens at the jetty, until the barge is free.
  let calm = 0;
  for (const end = Date.now() + 120000; Date.now() < end && calm < 6; ) {
    const step = await s.eval((murkSel) => {
      const vis = (el) => el && el.getBoundingClientRect().width > 0;
      const murk = document.querySelector(murkSel);
      if (murk) {
        const text =
          document.querySelector('.gw-modal.gw-in[data-modal="murktalk"] .gw-murk-text')?.textContent ?? "";
        murk.click();
        return { murk: text };
      }
      const pad = document.querySelector('.gw-modal[data-modal="notepad"].gw-in .gw-pad');
      if (pad) {
        const view = {
          page: pad.querySelector(".gw-pad-page.gw-on")?.dataset.page ?? null,
          drawn: [...pad.querySelectorAll(".gw-pad-fig[data-drawn]")].map((f) => f.dataset.sketch),
          next: pad.querySelector(".gw-pad-next em")?.textContent ?? null,
          words: [...pad.querySelectorAll(".gw-pad-cap")].map((c) => c.textContent),
        };
        document.querySelector(".gw-pad-close")?.click();
        return { pad: view };
      }
      const sold = [...document.querySelectorAll("button")].find(
        (b) => b.textContent.trim() === "Sold" && vis(b),
      );
      if (sold) return sold.click(), { sold: true };
      const guide = [...document.querySelectorAll("button")].find(
        (b) => b.textContent.trim() === "Got it" && vis(b),
      );
      if (guide) return guide.click(), { guide: true };
      return { idle: window.__gw.flow === "home" && !window.__gw.ui.isBlocking?.() };
    }, MURK_BOX_BUTTON);
    if (step.murk != null) out.murk.push(step.murk);
    if (step.pad) out.pad = step.pad;
    if (step.guide) out.guides++;
    calm = step.idle ? calm + 1 : 0;
    await s.pause(700);
  }
  const trip = await s.eval(() => {
    const t = window.__gw.progression.loop.lastTrip?.();
    return t ? JSON.parse(JSON.stringify({ total: t.total, bounty: t.bounty, gift: t.gift })) : null;
  });
  out.trip = trip;
  return out;
}

// ---- the player's choices ----------------------------------------------------------------------------------

// What the hunt asks for next, cheapest first, as a player who reads Murk's lines and the notepad would buy it.
function wantList(st, shelf) {
  const want = [];
  const has = (id) => st.parts.includes(id);
  const onShelf = (id) => shelf.find((i) => i.id === id && !i.bought);
  if (onShelf("part:turnback_hook") && !has("turnback_hook")) want.push("part:turnback_hook");
  if (onShelf("part:chafe_gut") && !has("chafe_gut")) want.push("part:chafe_gut");
  // The line: Braided Gut first (Murk shelves the Silk only after it), then the Waxed Silk.
  if (st.tackle.line < 1 && onShelf("line:1")) want.push("line:1");
  if (st.tackle.line >= 1 && st.tackle.line < 2 && onShelf("line:2")) want.push("line:2");
  return want;
}

// ---- one evening ------------------------------------------------------------------------------------------

// The keen player's evening, on the clock of the game's own evening as Sporewood's and Glasswater's keep it: day 40 s,
// dusk 20 s, then night; the old bell strikes 60 s after dark (120 s on the clock) and her time runs 180 s from it, to
// 300 s. Home when the hold is full or at 300 s. A cast costs 1.5 s and its wait, a cast with no bite 0.6 s more to
// reel in, a fish its fight and 2 s for the card, a cast for her 12 s, a box read from Hob 6 s.
const MM_CLOCK = { day: 40, dusk: 20, evening: 300, midnight: 120 };
// Mossmere's places a player can fish beside open water: three are sold as maps; the Bell Pool once her water is found.
const MM_PLACES = ["lily_maze", "under_the_span", "buoy_lights", "bell_pool"];
const MM_BAIT_KEPT = 15; // each bait the best spots fish, bought at each tally up to this many
const MM_TIN = 3; // live minnows the tin holds (wo.live.cap)
const MM_MINNOWS = ["dusk_minnow", "stone_minnow", "archshade_minnow"]; // what goes into the tin (wo.live.from)

// The best place and rig for each light by value a cast, as bestSwSpots: the game's own shares of the bites at open
// water off the set-out spot and at each place the player can fish, on each of the lake's baits, on the float and
// (once Murk has given it) the Sounding Lead, and each lure owned, priced at Murk's price for an ordinary size, less
// the bait's price a cast. `best` is the best on what the player holds, `want` on any bait Murk sells (the shop buys
// its bait for the next evening). Also, for each light, the place and rig most likely to bring a minnow for the tin
// (`minnow`, and `minnowWant` on any bait). The light and the rig are put back as they were.
const bestMmSpots = (s, ctx) =>
  s.eval(
    ([places, open, minnows]) => {
      const g = window.__gw,
        d = g.debug,
        run = g.state.run,
        loop = g.progression.loop,
        st = loop.state();
      const was = {
        phase: run.phase,
        t: run.phaseTime,
        lure: st.fitted.lure ?? null,
        bait: st.fitted.bait ?? null,
        depth: st.fitted.depth ?? null,
      };
      const raft = { x: g.player.position.x, z: g.player.position.z };
      const found = st.hunt?.mossmere?.found === true;
      const can = [null, ...places.filter((p) => p !== "bell_pool" || found)];
      const depths = ["float", ...((st.parts || []).includes("sounding_lead") ? ["lead"] : [])];
      const tins = [
        ...new Set([...(g.data?.LOOP?.tins?.mossmere || []), ...Object.keys(st.bait?.mossmere || {})]),
      ].filter((id) => id !== "live_minnow");
      const held = (id) => (st.bait?.mossmere?.[id] | 0) > 0;
      const shelf = loop.shelf().tabs.flatMap((t) => t.items || []);
      const perTin = Number(g.data?.LOOP?.baitRule?.tin) || 10;
      const cost = (id) => (shelf.find((i) => i.id === `tin:${id}`)?.price ?? 0) / perTin;
      const rigs = [
        ...tins.flatMap((id) => depths.map((depth) => ({ bait: id, depth }))),
        ...(st.lures || []).map((id) => ({ lure: id })),
      ];
      const price = {};
      const value = (id) => (price[id] ??= Number(loop.priceOf?.({ speciesId: id, z: 0 })) || 0);
      const best = {},
        want = {},
        minnow = {},
        minnowWant = {},
        table = {};
      try {
        for (const light of ["calm", "dusk", "gloomtide"]) {
          d.setPhase(light);
          run.phaseTime = 2;
          for (const place of can) {
            // Open water is rolled where its cast lands, off the set-out spot.
            if (!place) g.player.teleport({ x: open.x, z: open.z }, 0);
            for (const rig of rigs) {
              if (rig.bait) loop.fit("lure", null), loop.fit("bait", rig.bait), loop.fitDepth(rig.depth);
              else loop.fit("lure", rig.lure);
              if (rig.lure && loop.state().fitted.lure !== rig.lure) continue; // not a lure for this water
              const roll = d.fishPoolRoll(1, { place, bait: rig.bait ?? null });
              if (!roll || roll.mist || (place && roll.place !== place) || !roll.shares) continue;
              let ev = 0,
                mn = 0;
              for (const [id, p] of Object.entries(roll.shares)) {
                ev += p * (id === "belled_matriarch" ? 0 : value(id));
                if (minnows.includes(id)) mn += p;
              }
              const net = ev - (rig.bait ? cost(rig.bait) : 0);
              const key = `${place || "open"}:${rig.bait || rig.lure}${rig.depth === "lead" ? ":lead" : ""}`;
              table[`${light}|${key}`] = Math.round(net * 10) / 10;
              const spot = {
                place,
                ...rig,
                net,
                ev: Math.round(net * 10) / 10,
                minnow: Math.round(mn * 100) / 100,
              };
              const have = !rig.bait || held(rig.bait);
              if (have && (!best[light] || net > best[light].net)) best[light] = spot;
              if (!want[light] || net > want[light].net) want[light] = spot;
              if (mn > 0 && have && (!minnow[light] || mn > minnow[light].minnow)) minnow[light] = spot;
              if (mn > 0 && (!minnowWant[light] || mn > minnowWant[light].minnow)) minnowWant[light] = spot;
            }
          }
        }
      } finally {
        d.setPhase(was.phase);
        run.phaseTime = was.t;
        if (was.lure) loop.fit("lure", was.lure);
        else loop.fit("lure", null), was.bait && loop.fit("bait", was.bait);
        was.depth && loop.fitDepth(was.depth);
        g.player.teleport(raft, 0);
      }
      for (const spot of [best, want, minnow, minnowWant].flatMap((o) => Object.values(o))) {
        const at = spot.place ? d.loop.at(spot.place) : open;
        Object.assign(spot, { x: at.x, z: at.z });
      }
      return { best, want, minnow, minnowWant, table };
    },
    [MM_PLACES, ctx.open, MM_MINNOWS],
  );

// Works the catch card: Into the tin while the tin still wants a minnow and the card offers it, else Keep while the
// hold has room (on a night of her hunt the last place stays free: with a full hold the game refuses every cast), else
// Let go. Returns what was done and any mark line.
async function workMmCard(s, ctx) {
  for (const end = Date.now() + 30000; Date.now() < end; ) {
    await s.pause(300);
    const card = await s.eval(() => {
      const vis = (el) => el && el.getBoundingClientRect().width > 0;
      const keep = document.querySelector(".gw-cc-keep");
      if (!vis(keep)) return null;
      const hold = window.__gw.progression.loop.hold?.() || {};
      const tin = document.querySelector(".gw-cc-tin");
      return {
        full: window.__gw.progression.loop.holdFull?.() === true,
        room: (hold.slots | 0) - (hold.fish?.length | 0),
        tin: vis(tin) && !tin.disabled,
        mark: document.querySelector(".gw-cc-markline")?.textContent ?? null,
      };
    });
    if (!card) {
      await press(s, /^Got it$/);
      continue;
    }
    let did;
    if (ctx.wantTin > 0 && card.tin) {
      await s.eval(() => document.querySelector(".gw-cc-tin").click());
      ctx.wantTin--;
      did = "tin";
      await s.pause(500);
      // The card stays up after the tin button on some builds: let it go if so.
      if (await s.eval(() => document.querySelector(".gw-cc-keep")?.getBoundingClientRect().width > 0))
        await press(s, /^\d?Let go\b/);
    } else {
      did = !card.full && !(ctx.keepRoom && card.room <= 1) ? "keep" : "let go";
      await press(s, did === "keep" ? /^\d?Keep\b/ : /^\d?Let go\b/);
    }
    await s.pause(400);
    await s.closeGuides(2000);
    return { did, mark: card.mark };
  }
  return { did: "no card" };
}

// The keen player fishes the best place for the light (the minnow place while the tin wants one) until the hold is
// full (or down to its last place on a night of her hunt) or the evening's clock reaches `until`, with the game's own
// cast and bite (castAt, then forceBite with the bait's natural roll, or a lure's own roll), the fish struck with
// fishHook (its size and landing chance the game's own) and fought out by the game (fishPlayTo). The day and the dusk
// are the script's clock: the game's own is held short of their end; at night it follows the script's, t = T - 60.
async function keenFishMm(s, rec, ctx, until) {
  let refreshed = false;
  while (ctx.T < until) {
    const hold = await s.eval(() => window.__gw.progression.loop.hold?.() || {});
    const room = (hold.slots | 0) - (hold.fish?.length | 0);
    if (room <= 0 || (ctx.keepRoom && room <= 1 && !(ctx.wantTin > 0))) {
      room <= 0 ? (rec.fullAt ??= Math.round(ctx.T)) : (rec.roomKeptAt ??= Math.round(ctx.T));
      break;
    }
    const light = ctx.T < MM_CLOCK.day ? "calm" : ctx.T < MM_CLOCK.day + MM_CLOCK.dusk ? "dusk" : "gloomtide";
    const spot = (ctx.wantTin > 0 && ctx.spots.minnow[light]) || ctx.spots.best[light];
    if (!spot) break;
    const key = `${light}:${spot.place || "open"}:${spot.bait || spot.lure}:${spot.depth || ""}`;
    if (rec.spotKey !== key) {
      rec.spotKey = key;
      rec.spots.push(
        `${light} ${spot.place || "open"} ${spot.bait || spot.lure}${spot.depth === "lead" ? " lead" : ""} (${spot.ev}${ctx.wantTin > 0 ? `, minnow ${spot.minnow}` : ""})`,
      );
      await s.eval(
        ([spot, start]) => {
          const g = window.__gw,
            loop = g.progression.loop;
          if (spot.bait) loop.fit("lure", null), loop.fit("bait", spot.bait), loop.fitDepth(spot.depth);
          else loop.fit("lure", spot.lure);
          g.player.teleport(spot.place ? { x: spot.x, z: spot.z + 6 } : start, 0);
        },
        [spot, ctx.start],
      );
      await s.pause(800);
      await s.closeGuides(1500);
    }
    const night = ctx.T - MM_CLOCK.day - MM_CLOCK.dusk;
    const c = await s.eval(
      ([light, spot, night]) => {
        const g = window.__gw,
          run = g.state.run;
        if (run.phase !== light) g.debug.setPhase(light);
        if (light === "calm" && run.phaseTime > 25) run.phaseTime = 5;
        if (light === "dusk" && run.phaseTime > 15) run.phaseTime = 5;
        if (light === "gloomtide") run.phaseTime = Math.max(run.phaseTime, night);
        if (g.fishing.state !== "idle") return g.fishing.reelInQuiet?.(), { busy: g.fishing.state };
        if (spot.bait && !(g.progression.loop.state().bait?.mossmere?.[spot.bait] > 0)) return { out: true };
        let rolled = null;
        if (spot.lure) {
          const r = g.debug.fishPoolRoll(1, { place: spot.place });
          rolled = Object.keys(r?.counts || {}).find((k) => k !== "none") || null;
        }
        const cast = g.debug.castAt(spot.x, spot.z, 0.6);
        const ok = spot.lure
          ? rolled
            ? g.debug.forceBite({ speciesId: rolled })
            : false
          : g.debug.forceBite({ natural: true });
        const f = g.debug.fishing();
        return { cast, ok, species: spot.lure ? rolled : f.species, wait: spot.lure ? null : f.wait };
      },
      [light, spot, night],
    );
    if (c.out) {
      // The bait ran out: the best of what is left.
      if (refreshed) break;
      refreshed = true;
      ctx.spots = await bestMmSpots(s, ctx);
      rec.notes.push(`out of ${spot.bait}`);
      continue;
    }
    if (c.busy) {
      rec.busy = (rec.busy || 0) + 1;
      await press(s, /^Got it$/);
      await press(s, /^\d?Let go\b/);
      await s.pause(500);
      ctx.T += 0.5;
      if (rec.busy > 40) break;
      continue;
    }
    rec.casts++;
    ctx.T += 1.5 + (Number(c.wait) || 0);
    if (!c.species || c.species === LEGEND) {
      await s.eval(() => window.__gw.fishing.reelInQuiet?.());
      ctx.T += 0.6;
      await settle(s);
      continue;
    }
    const r = await hookAndPlay(s, c.species);
    ctx.T += (Number(r.end) || 5) + 2;
    // A sure landing (a chance of 1) comes back as hookAndPlay's `find`: its card is worked the same way.
    if (r.landed || r.find) {
      const got = await workMmCard(s, ctx);
      rec.landed.push(`${c.species}:${got.did}${got.mark ? "*" : ""}`);
    } else rec.landed.push(`${c.species}:${r.escape ? "lost" : "?"}`);
    await settle(s);
  }
}

async function playEvening(s, n, ctx) {
  const rec = {
    evening: n,
    notes: [],
    landed: [],
    murk: [],
    hob: [],
    toasts: [],
    bought: [],
    wanted: [],
    gifts: [],
    debugClock: false,
    her: [],
    spots: [],
    casts: 0,
  };
  const before = await loopState(s);
  rec.clamsAtStart = before.clams;
  rec.sail = await s.sail({ wick: "Tallow", timeoutMs: 300000 });
  await listen(s);
  await s.eval(() => {
    for (const k of ["toasts", "boils", "escaped", "landed", "scene"]) window.__pt[k].length = 0;
  });
  // The set-out spot, and open water 8 m out from it.
  ctx.start = await s.eval(() => ({ x: window.__gw.player.position.x, z: window.__gw.player.position.z }));
  ctx.open = { x: ctx.start.x, z: ctx.start.z - 8 };
  ctx.T = 0;
  let st = await loopState(s);
  const h = () => st.hunt || {};
  const evNo = await s.eval(() => window.__gw.state.run.evening ?? null);
  const lampLit = await s.eval(() => window.__gw.progression.loop.hobLampLit?.() === true);

  // 1. Hob: a player told his lamp is lit sails close to it (until his map is drawn; after that once a night,
  // to hear his new line).
  if (lampLit && (!h().sketches?.map || ctx.visitHob)) {
    await teleport(s, HOB_ROCK);
    const lines = await hearHob(s, h().sketches?.map ? 8000 : 20000);
    rec.hob.push(...lines);
    ctx.T += 4 + 6 * lines.length; // sailing there and reading his boxes
    await teleport(s, ctx.start);
    await s.pause(800);
    await settle(s);
    st = await loopState(s);
  }

  // 2. A night of her hunt, from Hob's map on: the hold keeps one place free for her casts (a full hold refuses every
  // cast), and once the swirl has said she wants something alive on the bottom, the tin is filled with minnows first.
  // While the notepad's "What to try next" says Murk sells what holds (a part that broke is not yet bettered), the
  // evening goes to clams instead.
  const hunting = evNo >= 2 && h().sketches?.map > 0 && !h().landed && st.next !== "sells";
  ctx.keepRoom = hunting;
  ctx.wantTin =
    hunting && h().found && st.parts.includes("minnow_tin") && h().sketches?.swirl > 0 ? MM_TIN : 0;
  ctx.spots = await bestMmSpots(s, ctx);
  rec.spotTable = ctx.spots.table;

  // 3. The best place and rig for the hour until midnight on a night of her hunt, else until the evening ends.
  await keenFishMm(s, rec, ctx, hunting ? MM_CLOCK.midnight - 4 : MM_CLOCK.evening);
  rec.tin = await s.eval(() => window.__gw.state.run?.bait?.live_minnow ?? 0);

  // 4. Midnight: in Hob's part until her water is found, then at the marked spot.
  if (hunting) {
    rec.debugClock = true;
    await settle(s);
    await s.closeGuides(3000);
    const spot = h().found ? h().foundAt || HER_CENTRE : HOBS_PART;
    // Bait for the boils (a fish hooked on a lure there is struck at once and lost): the night's best bait held.
    await s.eval((night) => {
      const loop = window.__gw.progression.loop,
        held = loop.state().bait?.mossmere || {};
      const bait = [night?.bait, "lumen_moss", "mireworm", "heartmoss"].find((b) => b && held[b] > 0);
      loop.fit("lure", null);
      loop.fit("bait", bait || "mireworm");
    }, ctx.spots.best.gloomtide ?? null);
    await teleport(s, spot);
    await s.pause(1200);
    // Dark falls (the debug clock): a guide card that comes with the night is closed before the clock runs on,
    // since the game's clock stands still while a card is up.
    await atNight(s, MIDNIGHT_AT - 10);
    await s.pause(1500);
    await s.closeGuides(4000);
    rec.nightCards = await s.eval(() => window.__gw.ui.isBlocking?.() === true);
    await atNight(s, MIDNIGHT_AT - 1);
    await s.closeGuides(2000);
    await atNight(s, MIDNIGHT_AT + 0.05);
    await atNight(s, MIDNIGHT_AT + 3);
    await s.pause(2000);
    rec.diag = await s.eval(() => {
      const r = window.__gw.state.run;
      return { ev: r.evening, phase: r.phase, t: r.phaseTime, m: r.midnight, trace: window.__ptTrace };
    });
    await settle(s);
    ctx.T = MM_CLOCK.midnight + 3;
    if (!h().found) await findHerWater(s, rec);
    else await fishHer(s, rec, ctx);
    ctx.T = Math.max(
      ctx.T,
      MM_CLOCK.day + MM_CLOCK.dusk + (await s.eval(() => window.__gw.state.run.phaseTime)),
    );
    rec.raftAt = await s.eval(() => ({ x: window.__gw.player.position.x, z: window.__gw.player.position.z }));
    rec.partAt = (await loopState(s)).hunt?.partAt ?? null;
    await settle(s);
    // 5. The rest of her time: the best place for the night until the hold is full or her time ends.
    ctx.keepRoom = false;
    ctx.wantTin = 0;
    await keenFishMm(s, rec, ctx, MM_CLOCK.evening);
    rec.midnight = await atNight(s, MIDNIGHT_AT + 181);
    await s.pause(1500);
    await settle(s);
  }
  rec.clock = Math.round(ctx.T);
  rec.toasts.push(...(await takeToasts(s)));
  rec.bellHeard = rec.toasts.includes(MIDNIGHT_LINE);

  // 6. Home, and the tally.
  rec.clamsBeforeTally = (await loopState(s)).clams;
  const t = await tally(s);
  rec.murk.push(...t.murk);
  rec.tallyHunt = t.hunt;
  rec.tallyGift = t.gift;
  rec.trip = t.trip;
  rec.pad = t.pad;
  st = await loopState(s);
  rec.clamsAfterTally = st.clams;
  if (t.trip?.gift) rec.gifts.push(t.trip.gift);
  rec.sale = (t.trip?.total ?? 0) - (t.trip?.bounty || 0);

  // 7. At home: buy the bait it fishes and what the hunt needs next, and fit the hunt's parts.
  await shop(s, rec, ctx);
  rec.after = await loopState(s);
  rec.notepad = await s.eval(() => {
    const v = window.__gw.progression.loop.notepad?.();
    return v ? JSON.parse(JSON.stringify(v)) : null;
  });
  await s.collectGameErrors();
  rec.errors = s.errors.splice(0);
  return rec;
}

// Her water, before it is found: wait in Hob's part after the bell, sail to the boils, and fish under them.
async function findHerWater(s, rec) {
  for (let i = 0; i < 6; i++) {
    const due = await s.eval(() => window.__gw.state.run.midnight?.boilAt ?? null);
    if (due == null || due > MIDNIGHT_AT + 178) break;
    const seen = await s.eval(() => window.__pt.boils.length);
    await atNight(s, due + 0.05);
    await s.pause(600);
    const boil = await s.eval((k) => window.__pt.boils[k] ?? null, seen);
    if (!boil) continue;
    rec.notes.push(`boil ${boil.word ?? "unseen"}`);
    if (!boil.word) continue; // too far to be seen: wait for the next
    // Sail to it and cast under it: one calibration of where the float lands from the raft, then the cast.
    await teleport(s, { x: boil.x, z: boil.z });
    await s.pause(1000);
    const id = (await rollFish(s, (await loopState(s)).fitted.bait || "mireworm")) || "mossback_perch";
    const off = await s.eval(() => {
      const f = window.__gw.debug.fishing?.();
      return f?.aim ?? null;
    });
    void off;
    const r = await hookAndPlay(s, id);
    await settle(s);
    if (r.escape?.reason === "thief") {
      rec.notes.push(`theft of a ${id}`);
      rec.theft = true;
      return;
    }
    rec.notes.push(
      `${id} under the boil: ${r.landed ? "landed" : r.escape ? `lost (${r.escape.reason})` : "?"}`,
    );
    if (r.bob && r.raft) {
      // Next time, stand off so the float lands on the boil.
      const dx = r.bob.x - r.raft.x,
        dz = r.bob.z - r.raft.z;
      await teleport(s, { x: boil.x - dx, z: boil.z - dz });
    }
    const found = await s.eval(() => window.__gw.progression.loop.state().hunt.mossmere.found === true);
    if (found) return;
  }
}

// Her water found: cast at the marked spot in her time, up to three tries, a cast and its wait 12 s each. What goes on
// follows the notepad: before the swirl, worms on the Sounding Lead (Murk's gift, which his tally says to fit); once
// the swirl says she wants something alive on the bottom, a live minnow from the tin on the lead.
async function fishHer(s, rec, ctx) {
  const st = await loopState(s);
  const h = st.hunt;
  const live = await s.eval(() => window.__gw.state.run?.bait?.live_minnow ?? 0);
  const bait = h.sketches?.swirl && live > 0 ? "live_minnow" : "mireworm";
  if (h.sketches?.swirl && !live) rec.notes.push("no live minnow in the tin at midnight");
  await s.eval((bait) => {
    const loop = window.__gw.progression.loop;
    loop.fit("lure", null);
    loop.state().parts.includes("sounding_lead") && loop.fitDepth("lead");
    loop.fit("bait", bait);
  }, bait);
  for (let k = 0; k < 6 && ctx.T < MM_CLOCK.evening - 6; k++) {
    const a = await s.eval((b) => window.__gw.debug.fishHerCast({ bait: b, u: Math.random() }), bait);
    if (!a) {
      rec.her.push("closed");
      break;
    }
    rec.her.push(`${bait}:${a.part || (a.take ? "take" : "none")}${a.said ? `: ${short(a.said, 7)}` : ""}`);
    ctx.T += 12; // a cast and its wait
    await settle(s);
    if (a.take) {
      const r = await hookAndPlay(s, LEGEND);
      ctx.T += (Number(r.end) || 5) + 2;
      rec.hook = {
        p: r.p,
        reason: r.escape?.legendLossReason ?? null,
        line: r.line ?? null,
        landed: r.landed === LEGEND,
      };
      ctx.hookups++;
      if (r.landed === LEGEND) {
        await press(s, /^\d?Let go\b/);
        await s.pause(1500);
      }
      await settle(s);
      break;
    }
    if (!a.open) break;
    // A refusal that uses no try: the player changes nothing on the water (they learn at the notepad), so stop.
    if (!a.tried && a.part && k >= 2) break;
  }
}

async function shop(s, rec, ctx) {
  let st = await loopState(s);
  // The baits of its best spots on any bait (and of the best for a minnow once the tin is wanted), in tins, from the
  // clams earned; and worms for her until the swirl is drawn.
  const sp = ctx.spots || {};
  const baits = [
    ...new Set(
      [sp.best, sp.want, st.hunt?.sketches?.swirl > 0 ? sp.minnowWant : null]
        .flatMap((o) => Object.values(o || {}))
        .map((b) => b.bait)
        .filter(Boolean),
    ),
  ];
  const her = st.hunt?.sketches?.map > 0 && !st.hunt?.sketches?.swirl && !baits.includes("mireworm");
  rec.baitSpent = await s.eval(
    (want) => {
      const loop = window.__gw.progression.loop;
      let spent = 0;
      for (const [bait, n] of want)
        for (let k = 0; k < 4 && (loop.state().bait?.mossmere?.[bait] | 0) < n; k++) {
          const it = loop
            .shelf()
            .tabs.flatMap((t) => t.items || [])
            .find((i) => i.id === `tin:${bait}`);
          if (!it || loop.state().clams < it.price || !loop.buy(`tin:${bait}`)?.ok) break;
          spent += it.price;
        }
      return spent;
    },
    [...baits.map((b) => [b, MM_BAIT_KEPT]), ...(her ? [["mireworm", 3]] : [])],
  );
  if (rec.baitSpent) rec.bought.push(`bait (${rec.baitSpent})`);
  const shelf = await shelfNow(s);
  st = await loopState(s);
  for (const id of wantList(st, shelf)) {
    const item = shelf.find((i) => i.id === id);
    st = await loopState(s);
    if (st.clams >= item.price) {
      const r = await s.eval((id) => window.__gw.progression.loop.buy(id), id);
      if (r?.ok) rec.bought.push(`${item.name} (${item.price})`);
      else rec.notes.push(`buy ${id} refused: ${r?.msg ?? ""}`);
    } else {
      rec.wanted.push(`${item.name} (${item.price}, had ${st.clams})`);
      break; // saving for this one
    }
  }
  // A bought hook or leader goes on the rig in use; make sure the best owned parts are on.
  await s.eval(() => {
    const loop = window.__gw.progression.loop,
      p = loop.state().parts;
    p.includes("turnback_hook") && loop.fitPart("hook", "turnback_hook");
    p.includes("chafe_gut") && loop.fitPart("leader", "chafe_gut");
  });
  await s.closeGuides(3000);
}

// ---- milestones -------------------------------------------------------------------------------------------

const MILESTONES = [
  ["Sounding Lead given", (r) => r.after.parts.includes("sounding_lead")],
  ["tale told, notepad opens", (r) => r.after.hunt?.taleAt > 0],
  ["minnow tin given", (r) => r.after.parts.includes("minnow_tin")],
  ["Hob's first talk and map (sketch 1)", (r) => r.after.hunt?.sketches?.map > 0],
  ["Turnback Hook on the shelf", (r) => r.after.shelved.includes("turnback_hook")],
  ["leaders on the shelf", (r) => r.after.shelved.includes("chafe_gut")],
  ["line-up (sketch 3)", (r) => r.after.hunt?.sketches?.lineup > 0],
  ["midnight bell heard", (r) => r.bellHeard],
  ["theft seen, her water found (sketch 2)", (r) => r.after.hunt?.found === true],
  ["swirl (sketch 4)", (r) => r.after.hunt?.sketches?.swirl > 0],
  ["Turnback Hook bought", (r) => r.after.parts.includes("turnback_hook")],
  ["Chafe Gut bought", (r) => r.after.parts.includes("chafe_gut")],
  ["Braided Gut bought", (r) => r.after.tackle.line >= 1],
  ["Waxed Silk on the shelf", (r) => r.shelfSilk],
  ["Waxed Silk bought", (r) => r.after.tackle.line >= 2],
  ["live minnow on at midnight", (r) => r.her.some((x) => x.startsWith("live_minnow:"))],
  ["first hook-up", (r) => !!r.hook],
  ["what came back (sketch 5)", (r) => r.after.hunt?.sketches?.back > 0],
  ["landed", (r) => r.hook?.landed === true || r.after.hunt?.landed > 0],
  ["ending tally (bounty, Hob's Lamp)", (r) => r.after.relics.includes("hobs_lamp")],
];

// ---- main ---------------------------------------------------------------------------------------------------

async function main() {
  if (LAKE === "sporewood") return mainSporewood();
  if (LAKE === "glasswater") return mainGlasswater();
  const browser = await launchBrowser();
  const save = FROM ? readFileSync(FROM, "utf8") : null;
  const s = await GameSession.open(browser, {
    page: PAGE,
    save,
    debug: true,
    viewport: { width: 480, height: 270 },
  });
  const first = FROM ? (JSON.parse(save).meta?.loop?.evenings | 0) + 1 : 1;
  const evenings = [];
  const ctx = { hookups: 0, visitHob: true };
  const milestones = {};
  const quiet = [];
  let lastPointer = 0;
  let stopped = null;
  try {
    await s.boot();
    say("booted");
    for (let n = first; n <= MAX_EVENINGS; n++) {
      let rec;
      const wall = Date.now();
      try {
        rec = await playEvening(s, n, ctx);
      } catch (err) {
        stopped = `evening ${n}: ${err.message}`;
        say("STOPPED", stopped);
        await s.collectGameErrors();
        evenings.push({ evening: n, crashed: err.message, errors: s.errors.splice(0) });
        break;
      }
      rec.wallSeconds = Math.round((Date.now() - wall) / 1000);
      const shelf = await shelfNow(s);
      rec.shelfSilk = shelf.some((i) => i.id === "line:2");
      for (const [name, test] of MILESTONES) if (!(name in milestones) && test(rec)) milestones[name] = n;
      if (rec.hook) {
        rec.loss = rec.hook.landed ? null : rec.hook.reason;
      }
      // Something pointing forward: a new line from Murk or Hob, a new sketch, a new notepad foot, a shelf item.
      const pointer =
        rec.murk.length ||
        rec.hob.length ||
        rec.pad ||
        rec.tallyHunt ||
        rec.tallyGift ||
        (evenings.length && rec.notepad?.next !== evenings.at(-1).notepad?.next);
      if (pointer) lastPointer = n;
      else if (n - lastPointer >= 2) quiet.push(n);
      evenings.push(rec);
      const sk = rec.after.hunt?.sketches || {};
      const pad = Object.entries(sk)
        .filter(([, v]) => v > 0)
        .map(([k]) => k)
        .join(",");
      say(
        `E${n}`,
        `clams ${rec.clamsBeforeTally}->${rec.clamsAfterTally} (sold ${rec.sale}, bait ${rec.baitSpent || 0})`,
        `casts ${rec.casts} clock ${rec.clock}s${rec.fullAt != null ? ` full@${rec.fullAt}s` : ""}`,
        `at ${rec.spots.join(" > ")}`,
        `fish ${rec.landed.join(" ")}`,
        rec.debugClock ? `tin ${rec.tin}` : "",
        rec.murk.length ? `Murk: ${rec.murk.map((m) => `"${short(m, 6)}"`).join(" ")}` : "",
        rec.hob.length ? `Hob: ${rec.hob.map((m) => `"${short(m, 6)}"`).join(" ")}` : "",
        rec.gifts.length ? `gift ${rec.gifts}` : "",
        rec.bought.length ? `bought ${rec.bought.join(", ")}` : "",
        rec.wanted.length ? `wanted ${rec.wanted.join(", ")}` : "",
        `pad [${pad}]`,
        rec.notepad?.next ? `next "${short(rec.notepad.next, 8)}"` : "",
        rec.her.length ? `her: ${rec.her.join(" / ")}` : "",
        rec.hook ? `HOOK p=${rec.hook.p} ${rec.hook.landed ? "LANDED" : `lost: ${rec.hook.reason}`}` : "",
        rec.notes.length ? `(${rec.notes.join("; ")})` : "",
        rec.errors.length ? `ERRORS ${rec.errors.length}: ${rec.errors.join(" | ").slice(0, 300)}` : "",
        `wall ${rec.wallSeconds}s`,
      );
      if (OUT) writeFileSync(OUT, JSON.stringify({ evenings, milestones, quiet, stopped }, null, 1));
      if (SAVES) writeFileSync(join(SAVES, `e${n}.save`), await s.saved());
      if (rec.after.relics.includes("hobs_lamp")) break;
    }
  } finally {
    await browser.close();
  }
  const sales = evenings.filter((e) => e.sale != null).map((e) => e.sale);
  const summary = {
    evenings: evenings.length,
    landedOn: milestones.landed ?? null,
    milestones,
    quietEvenings: quiet,
    sales,
    meanSale: sales.length ? Math.round(sales.reduce((a, b) => a + b, 0) / sales.length) : null,
    baitSpent: evenings.reduce((n, e) => n + (e.baitSpent || 0), 0),
    hookups: ctx.hookups,
    stopped,
    minutes: (Date.now() - t0) / 60000,
    errors: evenings.flatMap((e) => (e.errors || []).map((x) => `E${e.evening}: ${x}`)),
  };
  say("SUMMARY", JSON.stringify(summary, null, 1));
  if (OUT) writeFileSync(OUT, JSON.stringify({ summary, evenings }, null, 1));
}

// ---- Sporewood's hunt (--lake sporewood) --------------------------------------------------------------------

const SW_LEGEND = "drifting_grove";
const BURR_NEAR = { x: 52, z: -25.5 };
const SW_START = { x: 40, z: 22 };
// The keen player's evening, kept on a clock of the game's seconds as the earnings study kept it: day 40 s, dusk 20 s,
// then night, which in Sporewood has no end; the player goes home when the hold is full or at 300 s. A cast costs
// 1.5 s and its wait, a cast with no bite 0.6 s more to reel in, a fish its fight and 2 s for the card. On an evening
// of her time the dusk and her time (to 181 s after the first sigh) go to the hunt.
const SW_CLOCK = { day: 40, dusk: 20, evening: 300, herTimeEnds: 40 + 1 + 181 };
const SW_PLACES = ["lullaby", "gill_harp", "veilwater", "mothers_cup", "drowned_greenhouse"];
const SW_CAKE_KEPT = 15; // Spore Cake bought at each tally up to this many (tins of 10)

const swState = (s) =>
  s.eval(() => {
    const g = window.__gw,
      st = g.progression.loop.state();
    return JSON.parse(
      JSON.stringify({
        clams: st.clams,
        evenings: st.evenings,
        lake: st.eveningsAt?.sporewood ?? 0,
        tackle: st.tackle,
        parts: st.parts,
        fitted: st.fitted,
        shelved: st.arrivals?.shelved ?? [],
        hunt: st.hunt?.sporewood ?? null,
        relics: st.relics ?? [],
        bait: st.bait?.sporewood ?? {},
        holdSlots: st.holdSlots,
        next: g.progression.loop.notepad?.("sporewood")?.next ?? null,
      }),
    );
  });

// Records the hunt's own events too: moss rafts (hunt:boil), the find, its scenes and cracked pods.
const listenSw = (s) =>
  s.eval(() => {
    const g = window.__gw;
    if (g.bus.__ptSwListening) return;
    g.bus.__ptSwListening = true;
    window.__ptSw ||= { found: [], scene: [], pods: [] };
    g.bus.on("hunt:found", (e) => window.__ptSw.found.push(JSON.parse(JSON.stringify(e))));
    g.bus.on("hunt:scene", (e) => window.__ptSw.scene.push(`${e.kind}:${e.phase}`));
    g.bus.on("hunt:pod", (e) => window.__ptSw.pods.push(JSON.parse(JSON.stringify(e))));
  });

// The clock put `tau` seconds after the seedfall's first sigh (1 s into dusk), with two frames run.
const atSeedfall = (s, tau) =>
  s.eval(async (tau) => {
    const g = window.__gw,
      run = g.state.run,
      t = 1 + tau,
      phase = t < 20 ? "dusk" : "gloomtide";
    run.phase !== phase && g.debug.setPhase(phase);
    run.phaseTime = t < 20 ? t : t - 20;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return run.midnight ? JSON.parse(JSON.stringify(run.midnight)) : null;
  }, tau);

const swEddy = (s) => s.eval(() => window.__gw.data.herWaterAt("sporewood", window.__gw.state.run.evening));

const rollSwFish = (s, bait) =>
  s.eval((bait) => {
    const r = window.__gw.debug.fishPoolRoll(300, { bait });
    const entries = Object.entries(r?.counts || {}).filter(
      ([id]) => id !== "none" && id !== "drifting_grove",
    );
    const total = entries.reduce((n, [, c]) => n + c, 0);
    if (!total) return null;
    let u = Math.random() * total;
    for (const [id, c] of entries) if ((u -= c) <= 0) return id;
    return entries.at(-1)[0];
  }, bait);

// The best place and rig for each light, by value a cast: the game's own shares of the bites (fishPoolRoll) at each
// place the player can fish, on each bait held (Capseeds kept for her) and each lure owned, priced at Murk's price
// for an ordinary size. The light and the rig are put back as they were.
const bestSwSpots = (s) =>
  s.eval((places) => {
    const g = window.__gw,
      d = g.debug,
      run = g.state.run,
      loop = g.progression.loop,
      st = loop.state();
    const was = {
      phase: run.phase,
      t: run.phaseTime,
      lure: st.fitted.lure ?? null,
      bait: st.fitted.bait ?? null,
    };
    const raft = { x: g.player.position.x, z: g.player.position.z };
    const rigs = [
      ...Object.entries(st.bait?.sporewood || {})
        .filter(([id, n]) => n > 0 && id !== "capseed")
        .map(([id]) => ({ bait: id })),
      ...(st.lures || []).map((id) => ({ lure: id })),
    ];
    const price = {};
    const value = (id) => (price[id] ??= Number(loop.priceOf?.({ speciesId: id, z: 0 })) || 0);
    const best = {},
      table = {};
    try {
      for (const light of ["calm", "dusk", "gloomtide"]) {
        d.setPhase(light);
        for (const place of places)
          for (const rig of rigs) {
            if (rig.bait) loop.fit("lure", null), loop.fit("bait", rig.bait);
            else loop.fit("lure", rig.lure);
            if (rig.lure && loop.state().fitted.lure !== rig.lure) continue; // not a lure for this water
            const roll = d.fishPoolRoll(1, { place, bait: rig.bait ?? null });
            if (!roll || roll.mist || roll.place !== place || !roll.shares) continue;
            let ev = 0;
            for (const [id, p] of Object.entries(roll.shares))
              ev += p * (id === "drifting_grove" ? 0 : value(id));
            const key = `${place}:${rig.bait || rig.lure}`;
            table[`${light}|${key}`] = Math.round(ev * 10) / 10;
            if (!best[light] || ev > best[light].ev)
              best[light] = { place, ...rig, ev: Math.round(ev * 10) / 10 };
          }
      }
    } finally {
      d.setPhase(was.phase);
      run.phaseTime = was.t;
      if (was.lure) loop.fit("lure", was.lure);
      else loop.fit("lure", null), was.bait && loop.fit("bait", was.bait);
    }
    for (const light of Object.keys(best)) {
      const at = d.loop.at(best[light].place);
      Object.assign(best[light], { x: at.x, z: at.z });
    }
    g.player.teleport(raft, 0);
    return { best, table };
  }, SW_PLACES);

// Works the catch card: Keep while the hold has room and `keep`, else Let go. Returns what was done and any mark line.
async function workCard(s, keep) {
  for (const end = Date.now() + 30000; Date.now() < end; ) {
    await s.pause(300);
    const card = await s.eval(() => {
      const keep = document.querySelector(".gw-cc-keep");
      if (!(keep && keep.getBoundingClientRect().width > 0)) return null;
      return {
        full: window.__gw.progression.loop.holdFull?.() === true,
        mark: document.querySelector(".gw-cc-markline")?.textContent ?? null,
      };
    });
    if (!card) {
      await press(s, /^Got it$/);
      continue;
    }
    const did = keep && !card.full ? "keep" : "let go";
    await press(s, did === "keep" ? /^\d?Keep\b/ : /^\d?Let go\b/);
    await s.pause(400);
    await s.closeGuides(2000);
    return { did, mark: card.mark };
  }
  return { did: "no card" };
}

// The keen player fishes the best place for the light until the hold is full or the evening's clock reaches `until`:
// the game's own cast and bite (castAt, then forceBite with the bait's natural roll, or a lure's own roll), the
// fish struck with fishHook (its size and landing chance the game's own) and fought out by the game (fishPlayTo).
async function keenFishSw(s, rec, ctx, until) {
  let refreshed = false;
  while (ctx.T < until) {
    if (await s.eval(() => window.__gw.progression.loop.holdFull?.() === true)) {
      rec.fullAt ??= Math.round(ctx.T);
      break;
    }
    const light = ctx.T < SW_CLOCK.day ? "calm" : ctx.T < SW_CLOCK.day + SW_CLOCK.dusk ? "dusk" : "gloomtide";
    const spot = ctx.spots.best[light];
    if (!spot) break;
    const key = `${light}:${spot.place}:${spot.bait || spot.lure}`;
    if (rec.spotKey !== key) {
      rec.spotKey = key;
      rec.spots.push(`${light} ${spot.place} ${spot.bait || spot.lure} (${spot.ev})`);
      await s.eval((spot) => {
        const g = window.__gw,
          loop = g.progression.loop;
        if (spot.bait) loop.fit("lure", null), loop.fit("bait", spot.bait);
        else loop.fit("lure", spot.lure);
        g.player.teleport({ x: spot.x, z: spot.z + 6 }, 0);
      }, spot);
      await s.pause(800);
      await s.closeGuides(1500);
    }
    const c = await s.eval(
      ([light, spot]) => {
        const g = window.__gw,
          run = g.state.run;
        // The day is the script's clock: the game's own is held short of dusk while the player fishes it.
        if (run.phase !== light) g.debug.setPhase(light);
        if (light === "calm" && run.phaseTime > 25) run.phaseTime = 5;
        if (g.fishing.state !== "idle") return g.fishing.reelInQuiet?.(), { busy: g.fishing.state };
        if (spot.bait && !(g.progression.loop.state().bait?.sporewood?.[spot.bait] > 0)) return { out: true };
        let rolled = null;
        if (spot.lure) {
          const r = g.debug.fishPoolRoll(1, { place: spot.place });
          rolled = Object.keys(r?.counts || {}).find((k) => k !== "none") || null;
        }
        const cast = g.debug.castAt(spot.x, spot.z, 0.6);
        const ok = spot.lure
          ? rolled
            ? g.debug.forceBite({ speciesId: rolled })
            : false
          : g.debug.forceBite({ natural: true });
        const f = g.debug.fishing();
        return { cast, ok, species: spot.lure ? rolled : f.species, wait: spot.lure ? null : f.wait };
      },
      [light, spot],
    );
    if (c.out) {
      // The bait ran out: the best of what is left.
      if (refreshed) break;
      refreshed = true;
      ctx.spots = await bestSwSpots(s);
      rec.notes.push(`out of ${spot.bait}`);
      continue;
    }
    if (c.busy) {
      rec.busy = (rec.busy || 0) + 1;
      await press(s, /^Got it$/);
      await press(s, /^\d?Let go\b/);
      await s.pause(500);
      ctx.T += 0.5;
      if (rec.busy > 40) break;
      continue;
    }
    rec.casts++;
    ctx.T += 1.5 + (Number(c.wait) || 0);
    if (!c.species || c.species === SW_LEGEND) {
      await s.eval(() => window.__gw.fishing.reelInQuiet?.());
      ctx.T += 0.6;
      await settle(s);
      continue;
    }
    const r = await hookAndPlay(s, c.species);
    ctx.T += (Number(r.end) || 5) + 2;
    // A sure landing (a chance of 1) comes back as hookAndPlay's `find`: its card is worked the same way.
    if (r.landed || r.find) {
      const got = await workCard(s, true);
      rec.landed.push(`${c.species}:${got.did}${got.mark ? "*" : ""}`);
    } else rec.landed.push(`${c.species}:${r.escape ? "lost" : "?"}`);
    await settle(s);
  }
}

// Sails the raft through the seedfall's floating pods until the pouch holds three Capseeds (the raft gathers a pod
// within 3 m of it).
async function gatherCapseeds(s, rec) {
  for (let k = 0; k < 14; k++) {
    const got = await s.eval(async (k) => {
      const g = window.__gw,
        D = g.data,
        run = g.state.run,
        set = D.seedfallPods("sporewood", run.evening),
        tau = run.phase === "dusk" ? run.phaseTime - 1 : 19 + run.phaseTime,
        at = set ? D.seedfallPodAt(set, k, tau) : null;
      if (at && (at.state === "float" || at.state === "eddy")) g.player.teleport({ x: at.x, z: at.z }, 0);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return run.bait?.capseed ?? 0;
    }, k);
    await s.pause(250);
    if (got >= 3) break;
  }
  rec.capseeds = await s.eval(() => window.__gw.state.run.bait?.capseed ?? 0);
}

// Two ordinary casts by her eddy, which may bring up a cracked pod; the line is brought in after each.
async function castsByEddy(s, at, rec) {
  for (let k = 0; k < 2; k++) {
    const cast = await s.eval((a) => {
      const g = window.__gw;
      g.player.teleport({ x: a.x + 14, z: a.z + 1 }, Math.PI / 2);
      return g.debug.castAt(a.x + 8, a.z, 0.6);
    }, at);
    if (!cast) rec.notes.push("a cast by the eddy was refused");
    // A pod comes 1.2 s of the game's clock after the float lands (podDue): wait for it, or for none to be due.
    await s
      .waitFor(
        "the cast by the eddy",
        20000,
        (n) => {
          const f = window.__gw.debug.fishing();
          return (
            window.__ptSw.pods.length > n ||
            (f?.state === "waiting" && !f.podDue) ||
            (!!f && f.state !== "waiting" && f.state !== "casting")
          );
        },
        await s.eval(() => window.__ptSw.pods.length),
      )
      .catch(() => {});
    await s.eval(() => {
      const g = window.__gw;
      g.debug.fishPlayTo?.(0.995);
      g.fishing.reelInQuiet?.();
    });
    await settle(s);
  }
  rec.pods = await s.eval(() => window.__ptSw.pods.length);
}

// Her answer at her eddy in her time: Spore Cake on the Drift Float until the refusal is drawn, then a Capseed, up
// to three tries; a take is hooked and fought out.
async function fishSwHer(s, at, rec, ctx) {
  const st = await swState(s);
  for (let k = 0; k < 6; k++) {
    const capseeds = await s.eval(() => window.__gw.state.run.bait?.capseed ?? 0);
    const bait = st.hunt?.sketches?.swirl && capseeds > 0 ? "capseed" : "spore_cake";
    await s.eval((bait) => {
      const loop = window.__gw.progression.loop;
      loop.state().parts.includes("drift_float") && loop.fitDepth("drift");
    }, bait);
    const a = await s.eval(
      ([b, at]) => window.__gw.debug.fishHerCast({ bait: b, u: Math.random(), at: { x: at.x + 2, z: at.z } }),
      [bait, at],
    );
    if (!a) {
      rec.her.push("closed");
      break;
    }
    rec.her.push(`${bait}:${a.part || (a.take ? "take" : "none")}${a.said ? `: ${short(a.said, 7)}` : ""}`);
    await settle(s);
    if (a.take) {
      const r = await hookAndPlay(s, SW_LEGEND);
      rec.hook = {
        p: r.p,
        reason: r.escape?.legendLossReason ?? null,
        line: r.line ?? null,
        landed: r.landed === SW_LEGEND,
      };
      ctx.hookups++;
      if (r.landed === SW_LEGEND) {
        await press(s, /^\d?Let go\b/);
        await s.pause(1500);
      }
      await settle(s);
      break;
    }
    if (!a.open) break;
    if (!a.tried && a.part && k >= 2) break;
  }
}

async function playSporeEvening(s, n, ctx) {
  const rec = {
    evening: n,
    notes: [],
    landed: [],
    murk: [],
    hob: [],
    toasts: [],
    bought: [],
    wanted: [],
    gifts: [],
    her: [],
    spots: [],
    casts: 0,
  };
  const before = await swState(s);
  rec.clamsAtStart = before.clams;
  rec.sail = await s.sail({ wick: "Tallow", water: "sporewood", timeoutMs: 300000 });
  await listen(s);
  await listenSw(s);
  await s.eval(() => {
    for (const k of ["toasts", "boils", "escaped", "landed", "scene"]) window.__pt[k].length = 0;
    for (const k of ["found", "scene", "pods"]) window.__ptSw[k].length = 0;
  });
  let st = await swState(s);
  const h = () => st.hunt || {};
  const lake = await s.eval(() => window.__gw.state.run.lakeEvening ?? null);
  rec.lake = lake;
  // 1. By day: the best place and rig for the day, until the hold is full or the day ends.
  ctx.T = 0;
  ctx.spots = await bestSwSpots(s);
  rec.spotTable = ctx.spots.table;
  await keenFishSw(s, rec, ctx, SW_CLOCK.day);
  // Bait for her: Spore Cake on the Drift Float (her casts fit their own).
  await s.eval(() => {
    const loop = window.__gw.progression.loop;
    loop.fit("lure", null), loop.fit("bait", "spore_cake");
  });
  // 2. Dusk, from Sporewood's evening 2: Burr's lamp is lit; sail to him until his almanac is drawn.
  if (lake >= 2 && !h().landed) {
    await atSeedfall(s, -0.6);
    await s.closeGuides(3000);
    if (!h().sketches?.map && h().taleAt > 0) {
      await teleport(s, BURR_NEAR);
      const lines = await hearHob(s, 25000);
      rec.hob.push(...lines);
      await teleport(s, SW_START);
      await s.pause(800);
      st = await swState(s);
    }
    // 3. The seedfall: gather three Capseeds once the pouch is owned (after a cutscene that is due has played).
    await atSeedfall(s, 0.2);
    await atSeedfall(s, 2);
    await s.closeGuides(3000);
    await atSeedfall(s, 8);
    await s.pause(1500);
    await settle(s);
    if (st.parts.includes("seed_pouch")) {
      await atSeedfall(s, 40);
      await gatherCapseeds(s, rec);
    }
    // 4. Her time, once the almanac is drawn: where the drift ends.
    if (h().sketches?.map) {
      rec.debugClock = true;
      const at = await swEddy(s);
      if (!h().found) {
        // Where the spores gather: wait 20 m short of the eddy, then follow a moss raft in.
        await teleport(s, { x: at.x + 20, z: at.z });
        for (let tau = 44; tau < 170 && !(await s.eval(() => window.__ptSw.found.length)); tau += 4) {
          await atSeedfall(s, tau);
          const raft = await s.eval(() => window.__pt.boils.at(-1) ?? null);
          if (raft?.word) {
            rec.notes.push(`moss raft ${raft.word}`);
            await teleport(s, { x: at.x + 6, z: at.z });
            await s.pause(1500);
          }
        }
        await settle(s);
        st = await swState(s);
        if (h().found) rec.notes.push("the island rose");
      } else {
        await atSeedfall(s, 60);
        await castsByEddy(s, at, rec);
        await settle(s);
        await fishSwHer(s, at, rec, ctx);
      }
      rec.midnight = await atSeedfall(s, 181);
      await s.pause(1200);
      await settle(s);
    }
  }
  // 5. The rest of the evening: the best place for the hour until the hold is full or the clock runs out. An evening
  // with no hunt at dusk fishes the dusk too; one with her time fishes on from its end.
  ctx.T = Math.max(
    ctx.T,
    rec.debugClock ? SW_CLOCK.herTimeEnds : lake >= 2 ? SW_CLOCK.day + SW_CLOCK.dusk : ctx.T,
  );
  if (lake >= 2 && !rec.debugClock) await atSeedfall(s, 181);
  await keenFishSw(s, rec, ctx, SW_CLOCK.evening);
  rec.clock = Math.round(ctx.T);
  rec.toasts.push(...(await takeToasts(s)));
  rec.scenes = await s.eval(() => window.__ptSw.scene.slice());
  // 6. Home, and the tally.
  rec.clamsBeforeTally = (await swState(s)).clams;
  const t = await tally(s);
  rec.murk.push(...t.murk);
  rec.tallyHunt = t.hunt;
  rec.tallyGift = t.gift;
  rec.trip = t.trip;
  rec.pad = t.pad;
  st = await swState(s);
  rec.clamsAfterTally = st.clams;
  if (t.trip?.gift) rec.gifts.push(t.trip.gift);
  rec.sale = (t.trip?.total ?? 0) - (t.trip?.bounty || 0);
  // 7. At home: fit the Drift Float, buy what the hunt needs next, and fit the hunt's parts.
  await shopSw(s, rec);
  rec.after = await swState(s);
  rec.notepad = await s.eval(() => {
    const v = window.__gw.progression.loop.notepad?.("sporewood");
    return v ? JSON.parse(JSON.stringify(v)) : null;
  });
  await s.collectGameErrors();
  rec.errors = s.errors.splice(0);
  return rec;
}

async function shopSw(s, rec) {
  let st = await swState(s);
  if (st.parts.includes("drift_float") && st.fitted.depth !== "drift") {
    await s.eval(() => window.__gw.progression.loop.fitDepth("drift"));
    rec.notes.push("fitted the Drift Float");
  }
  // Spore Cake for the next evening's casts, in tins of 10, from the clams earned.
  rec.baitSpent = await s.eval((kept) => {
    const loop = window.__gw.progression.loop;
    let spent = 0;
    for (let k = 0; k < 4 && (loop.state().bait?.sporewood?.spore_cake | 0) < kept; k++) {
      const it = loop
        .shelf()
        .tabs.flatMap((t) => t.items || [])
        .find((i) => i.id === "tin:spore_cake");
      if (!it || loop.state().clams < it.price || !loop.buy("tin:spore_cake")?.ok) break;
      spent += it.price;
    }
    return spent;
  }, SW_CAKE_KEPT);
  if (rec.baitSpent) rec.bought.push(`Spore Cake (${rec.baitSpent})`);
  const shelf = await shelfNow(s);
  st = await swState(s);
  const want = [];
  const onShelf = (id) => shelf.find((i) => i.id === id && !i.bought);
  for (const id of ["burl_hook", "brass_trace"])
    if (onShelf(`part:${id}`) && !st.parts.includes(id)) want.push(`part:${id}`);
  if (st.tackle.line < 1 && onShelf("line:1")) want.push("line:1");
  if (st.tackle.line >= 1 && st.tackle.line < 2 && onShelf("line:2")) want.push("line:2");
  for (const id of want) {
    const item = shelf.find((i) => i.id === id);
    st = await swState(s);
    if (st.clams >= item.price) {
      const r = await s.eval((id) => window.__gw.progression.loop.buy(id), id);
      if (r?.ok) rec.bought.push(`${item.name} (${item.price})`);
      else rec.notes.push(`buy ${id} refused: ${r?.msg ?? ""}`);
    } else {
      rec.wanted.push(`${item.name} (${item.price}, had ${st.clams})`);
      break;
    }
  }
  await s.eval(() => {
    const loop = window.__gw.progression.loop,
      p = loop.state().parts;
    p.includes("burl_hook") && loop.fitPart("hook", "burl_hook");
    p.includes("brass_trace") && loop.fitPart("leader", "brass_trace");
  });
  await s.closeGuides(3000);
}

const SW_MILESTONES = [
  ["Drift Float given", (r) => r.after.parts.includes("drift_float")],
  ["Seed Pouch given", (r) => r.after.parts.includes("seed_pouch")],
  ["tale told, notepad opens", (r) => r.after.hunt?.taleAt > 0],
  ["Burr's first talk and almanac (sketch 1)", (r) => r.after.hunt?.sketches?.map > 0],
  ["leaders on the shelf", (r) => r.after.shelved.includes("mossthread_snood")],
  ["line-up (sketch 3)", (r) => r.after.hunt?.sketches?.lineup > 0],
  ["first cracked pod", (r) => r.after.hunt?.marks?.person > 0],
  ["Burl Hook on the shelf", (r) => r.after.shelved.includes("burl_hook")],
  ["the island rises (sketch 2)", (r) => r.after.hunt?.found === true],
  ["the crunch", (r) => r.after.hunt?.scenesSeen?.crunch > 0],
  ["refusal (sketch 4)", (r) => r.after.hunt?.sketches?.swirl > 0],
  ["Burl Hook bought", (r) => r.after.parts.includes("burl_hook")],
  ["Brass Trace bought", (r) => r.after.parts.includes("brass_trace")],
  ["Rootthread bought", (r) => r.after.tackle.line >= 1],
  ["Mothsilk bought", (r) => r.after.tackle.line >= 2],
  ["first hook-up", (r) => !!r.hook],
  ["what came back (sketch 5)", (r) => r.after.hunt?.sketches?.back > 0],
  ["landed", (r) => r.hook?.landed === true || r.after.hunt?.landed > 0],
  ["ending tally (bounty, Burr's Seed)", (r) => r.after.relics.includes("burrs_seed")],
];

async function mainSporewood() {
  const browser = await launchBrowser();
  let save = FROM ? readFileSync(FROM, "utf8") : null;
  if (!save) {
    // sporewood-crossed made into a first arrival: the barge in Sporewood, no evening played there yet.
    const fixture = JSON.parse(
      readFileSync(
        join(new URL("..", import.meta.url).pathname, "tools/fixtures/sporewood-crossed.json"),
        "utf8",
      ),
    );
    const loop = fixture.meta.loop;
    loop.eveningsAt = { ...loop.eveningsAt, sporewood: 0 };
    loop.evenings = loop.eveningsAt.mossmere || 0;
    save = JSON.stringify(fixture);
  }
  const s = await GameSession.open(browser, {
    page: PAGE,
    save,
    debug: true,
    viewport: { width: 480, height: 270 },
  });
  const evenings = [];
  const ctx = { avgFish: 40, hookups: 0 };
  const milestones = {};
  let stopped = null;
  try {
    await s.boot();
    say("booted");
    for (let n = 1; n <= MAX_EVENINGS; n++) {
      let rec;
      try {
        rec = await playSporeEvening(s, n, ctx);
      } catch (err) {
        stopped = `evening ${n}: ${err.message}`;
        say("STOPPED", stopped);
        await s.collectGameErrors();
        evenings.push({ evening: n, crashed: err.message, errors: s.errors.splice(0) });
        break;
      }
      for (const [name, test] of SW_MILESTONES)
        if (!(name in milestones) && test(rec)) milestones[name] = rec.lake ?? n;
      evenings.push(rec);
      const sk = rec.after.hunt?.sketches || {};
      const pad = Object.entries(sk)
        .filter(([, v]) => v > 0)
        .map(([k]) => k)
        .join(",");
      say(
        `E${rec.lake ?? n}`,
        `clams ${rec.clamsBeforeTally}->${rec.clamsAfterTally} (sold ${rec.sale}, bait ${rec.baitSpent || 0})`,
        `casts ${rec.casts} clock ${rec.clock}s${rec.fullAt != null ? ` full@${rec.fullAt}s` : ""}`,
        `at ${rec.spots.join(" > ")}`,
        `fish ${rec.landed.join(" ")}`,
        rec.murk.length ? `Murk: ${rec.murk.map((m) => `"${short(m, 6)}"`).join(" ")}` : "",
        rec.hob.length ? `Burr: ${rec.hob.map((m) => `"${short(m, 6)}"`).join(" ")}` : "",
        rec.gifts.length ? `gift ${rec.gifts}` : "",
        rec.bought.length ? `bought ${rec.bought.join(", ")}` : "",
        rec.wanted.length ? `wanted ${rec.wanted.join(", ")}` : "",
        `pad [${pad}]`,
        rec.capseeds != null ? `capseeds ${rec.capseeds}` : "",
        rec.pods ? `pods ${rec.pods}` : "",
        rec.scenes?.length ? `scenes ${rec.scenes.join(",")}` : "",
        rec.her.length ? `her: ${rec.her.join(" / ")}` : "",
        rec.hook ? `HOOK p=${rec.hook.p} ${rec.hook.landed ? "LANDED" : `lost: ${rec.hook.reason}`}` : "",
        rec.notes.length ? `(${rec.notes.join("; ")})` : "",
        rec.errors.length ? `ERRORS ${rec.errors.length}` : "",
      );
      if (OUT) writeFileSync(OUT, JSON.stringify({ evenings, milestones, stopped }, null, 1));
      if (SAVES) writeFileSync(join(SAVES, `e${n}.save`), await s.saved());
      if (rec.after.relics.includes("burrs_seed")) break;
    }
  } finally {
    await browser.close();
  }
  const sales = evenings.filter((e) => e.sale != null).map((e) => e.sale);
  const summary = {
    evenings: evenings.length,
    landedOn: milestones.landed ?? null,
    milestones,
    sales,
    meanSale: sales.length ? Math.round(sales.reduce((a, b) => a + b, 0) / sales.length) : null,
    baitSpent: evenings.reduce((n, e) => n + (e.baitSpent || 0), 0),
    stopped,
    minutes: (Date.now() - t0) / 60000,
    errors: evenings.flatMap((e) => (e.errors || []).map((x) => `E${e.evening}: ${x}`)),
  };
  say("SUMMARY", JSON.stringify(summary, null, 1));
  if (OUT) writeFileSync(OUT, JSON.stringify({ summary, evenings }, null, 1));
}

// ---- Glasswater's hunt (--lake glasswater) -------------------------------------------------------------------

const GW_LEGEND = "lanterneye_sleeper";
// The water by the Scrivener's desk, within his reach (his chair at the ledger, 0.1, 19.3), and the set-out spot.
const SCRIVENER_NEAR = { x: 7.2, z: 21.5 };
const GW_START = { x: 3.5, z: -42.5 };
// The keen player's evening, on the clock of the game's own evening (day 40 s, dusk 20 s, then night): home when the
// hold is full or at 300 s, except on a night of her time once the open line is drawn, which it stays out for. The
// Dimming starts 20 s after dark (80 s on the clock), the last chandelier goes out at 60 s after dark (120 s), and her
// time runs to 240 s after dark (300 s).
const GW_CLOCK = { day: 40, dusk: 20, evening: 300, lastOut: 60, herTimeEnds: 240 };
const GW_PLACES = ["nave", "stacks", "reading_room", "undercroft", "scriveners_desk"];
const GW_BAIT_KEPT = 15; // each bait the best spots fish, bought at each tally up to this many
const GW_CUT = 2; // pieces of cut bait the player cuts on an evening it wants them for her

const gwState = (s) =>
  s.eval(() => {
    const g = window.__gw,
      st = g.progression.loop.state();
    return JSON.parse(
      JSON.stringify({
        clams: st.clams,
        evenings: st.evenings,
        lake: st.eveningsAt?.glasswater ?? 0,
        tackle: st.tackle,
        parts: st.parts,
        fitted: st.fitted,
        shelved: st.arrivals?.shelved ?? [],
        hunt: st.hunt?.glasswater ?? null,
        relics: st.relics ?? [],
        bait: st.bait?.glasswater ?? {},
        holdSlots: st.holdSlots,
        next: g.progression.loop.notepad?.("glasswater")?.next ?? null,
      }),
    );
  });

// The hunt's events on the water: pale motes (hunt:boil), the find, its scenes and frosted shards (hunt:pod).
const listenGw = (s) =>
  s.eval(() => {
    const g = window.__gw;
    if (g.bus.__ptGwListening) return;
    g.bus.__ptGwListening = true;
    window.__ptGw ||= { found: [], scene: [], pods: [], motes: [] };
    g.bus.on("hunt:found", (e) => window.__ptGw.found.push(JSON.parse(JSON.stringify(e))));
    g.bus.on("hunt:scene", (e) => window.__ptGw.scene.push(`${e.kind}:${e.phase}`));
    g.bus.on("hunt:pod", (e) => window.__ptGw.pods.push(JSON.parse(JSON.stringify(e))));
    g.bus.on("hunt:boil", (e) => window.__ptGw.motes.push(JSON.parse(JSON.stringify(e))));
  });

// The clock put `tau` seconds after dark (the Dimming's first chandelier goes out at 20, the last at 60), with two
// frames run; or at dusk when `dusk` is given.
const atDark = (s, tau) =>
  s.eval(async (tau) => {
    const g = window.__gw,
      run = g.state.run;
    // forward only: the Dimming's clock never goes back
    run.phase !== "gloomtide" && g.debug.setPhase("gloomtide");
    run.phaseTime = Math.max(run.phaseTime, tau);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {
      open: g.data.herTimeOpen(run),
      mid: run.midnight ? JSON.parse(JSON.stringify(run.midnight)) : null,
    };
  }, tau);
const atDuskGw = (s, t) =>
  s.eval(async (t) => {
    const g = window.__gw,
      run = g.state.run;
    run.phase !== "dusk" && g.debug.setPhase("dusk");
    run.phaseTime = t;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }, t);

// Tonight's point under the chandelier that goes out last (the one the player watched go out last).
const gwHerPoint = (s) =>
  s.eval(() => window.__gw.data.herWaterAt("glasswater", window.__gw.state.run.evening));
// The raft put `off` metres along the nave from her point (south of it, or north for one at the south end).
const raftOffHer = (s, off) =>
  s.eval((off) => {
    const g = window.__gw,
      at = g.data.herWaterAt("glasswater", g.state.run.evening),
      dz = at.z > 10 ? -off : off;
    g.player.teleport({ x: at.x, z: at.z + dz }, at.z > 10 ? 0 : Math.PI);
    return at;
  }, off);

// The best place and rig for each light, by value a cast, as bestSwSpots: the game's own shares of the bites at each
// place the player can fish, on each bait held (the cooler's cut bait kept for her) and each lure owned.
const bestGwSpots = (s) =>
  s.eval((places) => {
    const g = window.__gw,
      d = g.debug,
      run = g.state.run,
      loop = g.progression.loop,
      st = loop.state();
    const was = {
      phase: run.phase,
      t: run.phaseTime,
      lure: st.fitted.lure ?? null,
      bait: st.fitted.bait ?? null,
    };
    const raft = { x: g.player.position.x, z: g.player.position.z };
    const rigs = [
      ...Object.entries(st.bait?.glasswater || {})
        .filter(([id, n]) => n > 0 && id !== "cod_head" && id !== "fresh_strip")
        .map(([id]) => ({ bait: id })),
      ...(st.lures || []).map((id) => ({ lure: id })),
    ];
    const price = {};
    const value = (id) => (price[id] ??= Number(loop.priceOf?.({ speciesId: id, z: 0 })) || 0);
    const best = {},
      table = {};
    try {
      for (const light of ["calm", "dusk", "gloomtide"]) {
        d.setPhase(light);
        // (by day and at dusk, before the Dimming's clock starts)
        run.phaseTime = 2;
        for (const place of places)
          for (const rig of rigs) {
            if (rig.bait) loop.fit("lure", null), loop.fit("bait", rig.bait);
            else loop.fit("lure", rig.lure);
            if (rig.lure && loop.state().fitted.lure !== rig.lure) continue; // not a lure for this water
            const roll = d.fishPoolRoll(1, { place, bait: rig.bait ?? null });
            if (!roll || roll.mist || roll.place !== place || !roll.shares) continue;
            let ev = 0;
            for (const [id, p] of Object.entries(roll.shares))
              ev += p * (id === "lanterneye_sleeper" ? 0 : value(id));
            const key = `${place}:${rig.bait || rig.lure}`;
            table[`${light}|${key}`] = Math.round(ev * 10) / 10;
            if (!best[light] || ev > best[light].ev)
              best[light] = { place, ...rig, ev: Math.round(ev * 10) / 10 };
          }
      }
    } finally {
      d.setPhase(was.phase);
      run.phaseTime = was.t;
      if (was.lure) loop.fit("lure", was.lure);
      else loop.fit("lure", null), was.bait && loop.fit("bait", was.bait);
    }
    for (const light of Object.keys(best)) {
      const at = d.loop.at(best[light].place);
      Object.assign(best[light], { x: at.x, z: at.z });
    }
    g.player.teleport(raft, 0);
    return { best, table };
  }, GW_PLACES);

// Works the catch card: Cut for bait while the evening still wants cut bait and the card offers it, else Keep while
// the hold has room and `keep`, else Let go. Returns what was done and any mark line.
async function workGwCard(s, keep, ctx) {
  for (const end = Date.now() + 30000; Date.now() < end; ) {
    await s.pause(300);
    const card = await s.eval(() => {
      const vis = (el) => el && el.getBoundingClientRect().width > 0;
      const keep = document.querySelector(".gw-cc-keep");
      if (!vis(keep)) return null;
      const hold = window.__gw.progression.loop.hold?.() || {};
      return {
        full: window.__gw.progression.loop.holdFull?.() === true,
        room: (hold.slots | 0) - (hold.fish?.length | 0),
        cut: [...document.querySelectorAll("button")].some(
          (b) => /^Cut for bait/.test(b.textContent.trim()) && vis(b) && !b.disabled,
        ),
        mark: document.querySelector(".gw-cc-markline")?.textContent ?? null,
      };
    });
    if (!card) {
      await press(s, /^Got it$/);
      continue;
    }
    let did;
    if (ctx.wantCut > 0 && card.cut) {
      await press(s, /^Cut for bait/);
      ctx.wantCut--;
      did = "cut";
    } else {
      // On a night of her time the last place stays free: with a full hold the game refuses every cast.
      did = keep && !card.full && !(ctx.keepRoom && card.room <= 1) ? "keep" : "let go";
      await press(s, did === "keep" ? /^\d?Keep\b/ : /^\d?Let go\b/);
    }
    await s.pause(400);
    await s.closeGuides(2000);
    return { did, mark: card.mark };
  }
  return { did: "no card" };
}

// The keen player fishes the best place for the light until the hold is full (and no cut bait is wanted) or the
// evening's clock reaches `until`, as keenFishSw. At night the Dimming's clock is the script's: t = T - 60.
async function keenFishGw(s, rec, ctx, until) {
  let refreshed = false;
  while (ctx.T < until) {
    const hold = await s.eval(() => window.__gw.progression.loop.hold?.() || {});
    const room = (hold.slots | 0) - (hold.fish?.length | 0);
    if (!(ctx.wantCut > 0) && (room <= 0 || (ctx.keepRoom && room <= 1))) {
      room <= 0 ? (rec.fullAt ??= Math.round(ctx.T)) : (rec.roomKeptAt ??= Math.round(ctx.T));
      break;
    }
    const light = ctx.T < GW_CLOCK.day ? "calm" : ctx.T < GW_CLOCK.day + GW_CLOCK.dusk ? "dusk" : "gloomtide";
    const spot = ctx.spots.best[light];
    if (!spot) break;
    const key = `${light}:${spot.place}:${spot.bait || spot.lure}`;
    if (rec.spotKey !== key) {
      rec.spotKey = key;
      rec.spots.push(`${light} ${spot.place} ${spot.bait || spot.lure} (${spot.ev})`);
      await s.eval((spot) => {
        const g = window.__gw,
          loop = g.progression.loop;
        if (spot.bait) loop.fit("lure", null), loop.fit("bait", spot.bait);
        else loop.fit("lure", spot.lure);
        g.player.teleport({ x: spot.x, z: spot.z + 6 }, 0);
      }, spot);
      await s.pause(800);
      await s.closeGuides(1500);
    }
    const night = ctx.T - GW_CLOCK.day - GW_CLOCK.dusk;
    const c = await s.eval(
      ([light, spot, night]) => {
        const g = window.__gw,
          run = g.state.run;
        // The day and the dusk are the script's clock: the game's own is held short of their end while it fishes.
        if (run.phase !== light) g.debug.setPhase(light);
        if (light === "calm" && run.phaseTime > 25) run.phaseTime = 5;
        if (light === "dusk" && run.phaseTime > 15) run.phaseTime = 5;
        if (light === "gloomtide") run.phaseTime = Math.max(run.phaseTime, night);
        if (g.fishing.state !== "idle") return g.fishing.reelInQuiet?.(), { busy: g.fishing.state };
        if (spot.bait && !(g.progression.loop.state().bait?.glasswater?.[spot.bait] > 0))
          return { out: true };
        let rolled = null;
        if (spot.lure) {
          const r = g.debug.fishPoolRoll(1, { place: spot.place });
          rolled = Object.keys(r?.counts || {}).find((k) => k !== "none") || null;
        }
        const cast = g.debug.castAt(spot.x, spot.z, 0.6);
        const ok = spot.lure
          ? rolled
            ? g.debug.forceBite({ speciesId: rolled })
            : false
          : g.debug.forceBite({ natural: true });
        const f = g.debug.fishing();
        return { cast, ok, species: spot.lure ? rolled : f.species, wait: spot.lure ? null : f.wait };
      },
      [light, spot, night],
    );
    if (c.out) {
      if (refreshed) break;
      refreshed = true;
      ctx.spots = await bestGwSpots(s);
      rec.notes.push(`out of ${spot.bait}`);
      continue;
    }
    if (c.busy) {
      rec.busy = (rec.busy || 0) + 1;
      await press(s, /^Got it$/);
      await press(s, /^\d?Let go\b/);
      await s.pause(500);
      ctx.T += 0.5;
      if (rec.busy > 40) break;
      continue;
    }
    rec.casts++;
    ctx.T += 1.5 + (Number(c.wait) || 0);
    if (!c.species || c.species === GW_LEGEND) {
      await s.eval(() => window.__gw.fishing.reelInQuiet?.());
      ctx.T += 0.6;
      await settle(s);
      continue;
    }
    const r = await hookAndPlay(s, c.species);
    ctx.T += (Number(r.end) || 5) + 2;
    if (r.landed || r.find) {
      const got = await workGwCard(s, true, ctx);
      rec.landed.push(`${c.species}:${got.did}${got.mark ? "*" : ""}`);
    } else rec.landed.push(`${c.species}:${r.escape ? "lost" : "?"}`);
    await settle(s);
  }
}

// Two ordinary casts toward her point from `from` metres along the nave, landing `land` metres from it, which may
// bring up a frosted shard (within 10 m); the line is brought in after each. Once she can answer (the light has
// risen) they land outside her 7 m, so only an ordinary fish or a shard can come.
async function castsNearHer(s, rec, { from = 9, land = 4.5 } = {}) {
  for (let k = 0; k < 2; k++) {
    const cast = await s.eval(
      ([from, land]) => {
        const g = window.__gw,
          at = g.data.herWaterAt("glasswater", g.state.run.evening),
          sign = at.z > 10 ? -1 : 1;
        g.player.teleport({ x: at.x, z: at.z + sign * from }, at.z > 10 ? 0 : Math.PI);
        return g.debug.castAt(at.x + 1.5, at.z + sign * land, 0.6);
      },
      [from, land],
    );
    if (!cast) rec.notes.push("a cast near her was refused");
    await s
      .waitFor(
        "the cast near her",
        20000,
        (n) => {
          const f = window.__gw.debug.fishing();
          return (
            window.__ptGw.pods.length > n ||
            (f?.state === "waiting" && !f.podDue) ||
            (!!f && f.state !== "waiting" && f.state !== "casting")
          );
        },
        await s.eval(() => window.__ptGw.pods.length),
      )
      .catch(() => {});
    await s.eval(() => {
      const g = window.__gw;
      g.debug.fishPlayTo?.(0.995);
      g.fishing.reelInQuiet?.();
    });
    await settle(s);
  }
  rec.shards = await s.eval(() => window.__ptGw.pods.length);
}

// Her answer under her chandelier in her time: what is on the hook until the refusal is drawn, then the cooler's cut
// bait under the Glowbead Float, up to three tries; a take is hooked and fought out with the game's own roll.
async function fishGwHer(s, rec, ctx) {
  const st = await gwState(s);
  // As many casts as her time holds (to 240 s after dark, 300 s on the evening's clock), a cast and its wait about
  // 12 s each.
  for (let k = 0; k < 16 && ctx.T < GW_CLOCK.evening - 6; k++) {
    const cut = await s.eval(() => {
      const b = window.__gw.state.run.bait || {};
      return (b.cod_head | 0) > 0 ? "cod_head" : (b.fresh_strip | 0) > 0 ? "fresh_strip" : null;
    });
    const bait = st.hunt?.sketches?.swirl && cut ? cut : st.fitted.bait || "glass_larva";
    await s.eval(() => {
      const loop = window.__gw.progression.loop;
      loop.state().parts.includes("glowbead_float") && loop.fitDepth("glow");
    });
    const a = await s.eval((b) => {
      const g = window.__gw,
        at = g.data.herWaterAt("glasswater", g.state.run.evening);
      return g.debug.fishHerCast({ bait: b, u: Math.random(), at: { x: at.x + 2, z: at.z } });
    }, bait);
    if (!a) {
      rec.her.push("closed");
      break;
    }
    rec.her.push(`${bait}:${a.part || (a.take ? "take" : "none")}${a.said ? `: ${short(a.said, 7)}` : ""}`);
    ctx.T += 12; // a cast and its wait
    a.part && (rec.beatAt.refusal ??= Math.round(ctx.T));
    await settle(s);
    if (a.take) {
      rec.beatAt.take ??= Math.round(ctx.T);
      const r = await hookAndPlay(s, GW_LEGEND);
      rec.hook = {
        p: r.p,
        reason: r.escape?.legendLossReason ?? null,
        line: r.line ?? null,
        landed: r.landed === GW_LEGEND,
      };
      ctx.hookups++;
      if (r.landed === GW_LEGEND) {
        await press(s, /^\d?Let go\b/);
        await s.pause(1500);
      }
      await settle(s);
      break;
    }
    if (!a.open) break;
  }
}

async function playGlassEvening(s, n, ctx) {
  const rec = {
    evening: n,
    notes: [],
    landed: [],
    murk: [],
    hob: [],
    toasts: [],
    bought: [],
    wanted: [],
    gifts: [],
    her: [],
    spots: [],
    casts: 0,
    beatAt: {},
  };
  const before = await gwState(s);
  rec.clamsAtStart = before.clams;
  rec.sail = await s.sail({ wick: "Tallow", water: "glasswater", timeoutMs: 300000 });
  await listen(s);
  await listenGw(s);
  await s.eval(() => {
    for (const k of ["toasts", "boils", "escaped", "landed", "scene"]) window.__pt[k].length = 0;
    for (const k of ["found", "scene", "pods", "motes"]) window.__ptGw[k].length = 0;
  });
  let st = await gwState(s);
  const h = () => st.hunt || {};
  const lake = await s.eval(() => window.__gw.state.run.lakeEvening ?? null);
  rec.lake = lake;
  await s.eval(() => {
    const loop = window.__gw.progression.loop;
    loop.state().parts.includes("glowbead_float") && loop.fitDepth("glow");
  });
  // Cut bait for her, once the refusal has said she wants it and the cooler is owned: the first fish of the evening.
  const hunting = lake >= 2 && !h().landed && h().sketches?.map > 0;
  // A night of her time: the hold keeps one place free for her casts.
  ctx.keepRoom = hunting;
  ctx.wantCut = hunting && h().sketches?.swirl > 0 && st.parts.includes("bait_cooler") ? GW_CUT : 0;
  // 1. By day: the best place and rig for the day, until the hold is full or the day ends.
  ctx.T = 0;
  ctx.spots = await bestGwSpots(s);
  rec.spotTable = ctx.spots.table;
  await keenFishGw(s, rec, ctx, GW_CLOCK.day);
  // 2. Dusk, from Glasswater's evening 2: the Scrivener's green lamp is lit; sail to him until his open line is drawn.
  if (lake >= 2 && !h().landed && h().taleAt > 0 && !h().sketches?.map) {
    ctx.T = Math.max(ctx.T, GW_CLOCK.day);
    await atDuskGw(s, 2);
    await s.closeGuides(3000);
    await teleport(s, SCRIVENER_NEAR);
    const lines = await hearHob(s, 25000);
    rec.hob.push(...lines);
    if (lines.length) rec.beatAt.scrivener = Math.round(ctx.T);
    ctx.T += 6 * lines.length; // reading his boxes
    await teleport(s, GW_START);
    await s.pause(800);
    await settle(s);
    st = await gwState(s);
    // His line says where the light rises: from now on tonight the hold keeps a place free for her casts.
    ctx.keepRoom = h().sketches?.map > 0;
  }
  // 3. The rest of the dusk and the night until the last chandelier goes out (60 s after dark).
  await keenFishGw(s, rec, ctx, GW_CLOCK.day + GW_CLOCK.dusk + (lake >= 2 ? GW_CLOCK.lastOut : 0));
  // 4. The Dimming and her time, once the open line is drawn: under the chandelier that went out last.
  st = await gwState(s);
  if (lake >= 2 && !h().landed) {
    await atDark(s, 21);
    await atDark(s, 59);
    await s.closeGuides(2000);
    rec.dimming = true;
  }
  if (lake >= 2 && !h().landed && h().sketches?.map > 0) {
    rec.herTime = true;
    ctx.T = Math.max(ctx.T, GW_CLOCK.day + GW_CLOCK.dusk + GW_CLOCK.lastOut);
    const at = await gwHerPoint(s);
    rec.her.push(`chandelier ${at.id ?? at.index ?? `${at.x},${at.z}`}`);
    await atDark(s, 61);
    if (!h().found) {
      // The pale motes: 12 m off, until the first one rises; then two casts 9 m off, then in under it.
      await raftOffHer(s, 12);
      let tau = 62;
      for (; tau < 120 && !(await s.eval(() => window.__ptGw.motes.length)); tau += 3) await atDark(s, tau);
      const mote = await s.eval(() => window.__ptGw.motes[0] ?? null);
      // (the evening's clock: the night starts at 60 s)
      ctx.T = GW_CLOCK.day + GW_CLOCK.dusk + tau;
      if (mote) (rec.beatAt.mote = Math.round(ctx.T)), rec.notes.push(`a pale mote ${mote.word ?? ""}`);
      await castsNearHer(s, rec);
      ctx.T += 6; // two casts and their waits
      if (rec.shards) rec.beatAt.shard = Math.round(ctx.T);
      await raftOffHer(s, 4);
      ctx.T += 3; // sailing in under it
      await s.waitFor("the light to rise", 30000, () => window.__ptGw.found.length > 0).catch(() => {});
      if (await s.eval(() => window.__ptGw.found.length)) {
        rec.beatAt.rise = Math.round(ctx.T);
        // (the scene plays at the game's own pace: 5 s of the game's clock, slow on this machine's software drawing)
        // A guide card that comes up meanwhile holds the game (and the scene) until it is closed, as a player would.
        let ended = false;
        for (const end = Date.now() + 300000; !ended && Date.now() < end; ) {
          ended = await s.eval(() => window.__ptGw.scene.some((x) => x.startsWith("light:end")));
          if (!ended) await s.closeGuides(1500);
        }
        if (!ended) {
          rec.notes.push("the light's scene did not end: skipped");
          await s.page.keyboard.press("Enter");
        }
        rec.notes.push("the light rose");
      } else rec.notes.push("the light did not rise");
      await settle(s);
    } else {
      // The pass comes at the first Dimming after the night the light rose, 6 s after the last chandelier goes out.
      if (!h().scenesSeen?.pass) {
        await atDark(s, 67);
        await s
          .waitFor("the pass", 60000, () => window.__ptGw.scene.some((x) => x.startsWith("pass:start")))
          .then(() => (rec.beatAt.pass = Math.round(ctx.T + 7)))
          .catch(() => rec.notes.push("no pass"));
        await s
          .waitFor("the pass to end", 60000, () => window.__ptGw.scene.some((x) => x.startsWith("pass:end")))
          .catch(() => {});
        await settle(s);
      }
      await atDark(s, 80);
      ctx.T = GW_CLOCK.day + GW_CLOCK.dusk + 80;
      await castsNearHer(s, rec, { from: 13, land: 8.5 });
      ctx.T += 6;
      if (rec.shards) rec.beatAt.shard = Math.round(ctx.T);
      await raftOffHer(s, 2);
      await fishGwHer(s, rec, ctx);
    }
    rec.end = await atDark(s, GW_CLOCK.herTimeEnds + 1);
    await s.pause(1200);
    await settle(s);
    ctx.T = GW_CLOCK.evening;
  }
  // 5. The rest of the evening: the best place for the hour until the hold is full or the clock runs out.
  if (lake >= 2 && !rec.herTime) await atDark(s, GW_CLOCK.herTimeEnds + 1);
  await keenFishGw(s, rec, ctx, GW_CLOCK.evening);
  rec.clock = Math.round(ctx.T);
  rec.toasts.push(...(await takeToasts(s)));
  rec.scenes = await s.eval(() => window.__ptGw.scene.slice());
  // 6. Home, and the tally.
  rec.clamsBeforeTally = (await gwState(s)).clams;
  const t = await tally(s);
  rec.murk.push(...t.murk);
  rec.tallyHunt = t.hunt;
  rec.tallyGift = t.gift;
  rec.trip = t.trip;
  rec.pad = t.pad;
  st = await gwState(s);
  rec.clamsAfterTally = st.clams;
  if (t.trip?.gift) rec.gifts.push(t.trip.gift);
  rec.sale = (t.trip?.total ?? 0) - (t.trip?.bounty || 0);
  // 7. At home: buy the bait it fishes and what the hunt needs next, and fit the hunt's parts.
  await shopGw(s, rec, ctx);
  rec.after = await gwState(s);
  rec.notepad = await s.eval(() => {
    const v = window.__gw.progression.loop.notepad?.("glasswater");
    return v ? JSON.parse(JSON.stringify(v)) : null;
  });
  await s.collectGameErrors();
  rec.errors = s.errors.splice(0);
  return rec;
}

async function shopGw(s, rec, ctx) {
  let st = await gwState(s);
  if (st.parts.includes("glowbead_float") && st.fitted.depth !== "glow") {
    await s.eval(() => window.__gw.progression.loop.fitDepth("glow"));
    rec.notes.push("fitted the Glowbead Float");
  }
  // The baits its best spots fish, in tins, from the clams earned.
  const baits = [
    ...new Set(
      Object.values(ctx.spots?.best || {})
        .map((b) => b.bait)
        .filter(Boolean),
    ),
  ];
  rec.baitSpent = await s.eval(
    ([baits, kept]) => {
      const loop = window.__gw.progression.loop;
      let spent = 0;
      for (const bait of baits)
        for (let k = 0; k < 4 && (loop.state().bait?.glasswater?.[bait] | 0) < kept; k++) {
          const it = loop
            .shelf()
            .tabs.flatMap((t) => t.items || [])
            .find((i) => i.id === `tin:${bait}`);
          if (!it || loop.state().clams < it.price || !loop.buy(`tin:${bait}`)?.ok) break;
          spent += it.price;
        }
      return spent;
    },
    [baits, GW_BAIT_KEPT],
  );
  if (rec.baitSpent) rec.bought.push(`bait (${rec.baitSpent})`);
  const shelf = await shelfNow(s);
  st = await gwState(s);
  const want = [];
  const onShelf = (id) => shelf.find((i) => i.id === id && !i.bought);
  for (const id of ["circle_hook", "sharkskin_trace"])
    if (onShelf(`part:${id}`) && !st.parts.includes(id)) want.push(`part:${id}`);
  if (st.tackle.line < 1 && onShelf("line:1")) want.push("line:1");
  if (st.tackle.line >= 1 && st.tackle.line < 2 && onShelf("line:2")) want.push("line:2");
  for (const id of want) {
    const item = shelf.find((i) => i.id === id);
    st = await gwState(s);
    if (st.clams >= item.price) {
      const r = await s.eval((id) => window.__gw.progression.loop.buy(id), id);
      if (r?.ok) rec.bought.push(`${item.name} (${item.price})`);
      else rec.notes.push(`buy ${id} refused: ${r?.msg ?? ""}`);
    } else {
      rec.wanted.push(`${item.name} (${item.price}, had ${st.clams})`);
      break;
    }
  }
  await s.eval(() => {
    const loop = window.__gw.progression.loop,
      p = loop.state().parts;
    p.includes("circle_hook") && loop.fitPart("hook", "circle_hook");
    p.includes("sharkskin_trace") && loop.fitPart("leader", "sharkskin_trace");
  });
  await s.closeGuides(3000);
}

const GW_MILESTONES = [
  ["Glowbead Float given", (r) => r.after.parts.includes("glowbead_float")],
  ["Bait Cooler given", (r) => r.after.parts.includes("bait_cooler")],
  ["the Dimming", (r) => r.dimming === true],
  ["tale told, notepad opens", (r) => r.after.hunt?.taleAt > 0],
  ["the Scrivener's open line (sketch 1)", (r) => r.after.hunt?.sketches?.map > 0],
  ["line-up (sketch 3)", (r) => r.after.hunt?.sketches?.lineup > 0],
  ["Circle Hook on the shelf", (r) => r.after.shelved.includes("circle_hook")],
  ["Ghostline on the shelf", (r) => r.after.shelved.includes("ghostline")],
  ["Sharkskin Trace on the shelf", (r) => r.after.shelved.includes("sharkskin_trace")],
  ["first pale mote", (r) => r.beatAt.mote != null],
  ["first frosted shard", (r) => r.after.hunt?.marks?.frost > 0],
  ["the light rises (sketch 2)", (r) => r.after.hunt?.found === true],
  ["the pass", (r) => r.after.hunt?.scenesSeen?.pass > 0],
  ["refusal (sketch 4)", (r) => r.after.hunt?.sketches?.swirl > 0],
  ["Circle Hook bought", (r) => r.after.parts.includes("circle_hook")],
  ["Sharkskin Trace bought", (r) => r.after.parts.includes("sharkskin_trace")],
  ["Glass-Gut bought", (r) => r.after.tackle.line >= 1],
  ["Frostsilk bought", (r) => r.after.tackle.line >= 2],
  ["first hook-up", (r) => !!r.hook],
  ["what came back (sketch 5)", (r) => r.after.hunt?.sketches?.back > 0],
  ["landed", (r) => r.hook?.landed === true || r.after.hunt?.landed > 0],
  ["ending tally (bounty, the Twelfth Lamp)", (r) => r.after.relics.includes("twelfth_lamp")],
];

async function mainGlasswater() {
  const browser = await launchBrowser();
  let save = FROM ? readFileSync(FROM, "utf8") : null;
  if (!save) {
    // glasswater-crossed made into a first arrival: the barge in Glasswater, no evening played there, no clams in its
    // purse and its plain kit; Hob's Lamp and Burr's Seed, as a player who landed the two legends before it holds.
    const fixture = JSON.parse(
      readFileSync(
        join(new URL("..", import.meta.url).pathname, "tools/fixtures/glasswater-crossed.json"),
        "utf8",
      ),
    );
    const loop = fixture.meta.loop;
    loop.eveningsAt = { ...loop.eveningsAt, glasswater: 0 };
    loop.evenings = (loop.eveningsAt.mossmere || 0) + (loop.eveningsAt.sporewood || 0);
    loop.clams = 0;
    loop.sold = (loop.sold || []).filter((w) => w !== "glasswater");
    loop.relics = [...new Set([...(loop.relics || []), "hobs_lamp", "burrs_seed"])];
    save = JSON.stringify(fixture);
  }
  const s = await GameSession.open(browser, {
    page: PAGE,
    save,
    debug: true,
    viewport: { width: 480, height: 270 },
  });
  const evenings = [];
  const ctx = { hookups: 0 };
  const milestones = {};
  const beatClock = {};
  let stopped = null;
  try {
    await s.boot();
    say("booted");
    for (let n = 1; n <= MAX_EVENINGS; n++) {
      let rec;
      const wall = Date.now();
      try {
        rec = await playGlassEvening(s, n, ctx);
      } catch (err) {
        stopped = `evening ${n}: ${err.message}`;
        say("STOPPED", stopped);
        await s.collectGameErrors();
        evenings.push({ evening: n, crashed: err.message, errors: s.errors.splice(0) });
        break;
      }
      rec.wallSeconds = Math.round((Date.now() - wall) / 1000);
      for (const [name, test] of GW_MILESTONES)
        if (!(name in milestones) && test(rec)) milestones[name] = rec.lake ?? n;
      for (const [beat, t] of Object.entries(rec.beatAt)) beatClock[beat] ??= { lake: rec.lake ?? n, t };
      evenings.push(rec);
      const sk = rec.after.hunt?.sketches || {};
      const pad = Object.entries(sk)
        .filter(([, v]) => v > 0)
        .map(([k]) => k)
        .join(",");
      say(
        `E${rec.lake ?? n}`,
        `clams ${rec.clamsBeforeTally}->${rec.clamsAfterTally} (sold ${rec.sale}, bait ${rec.baitSpent || 0})`,
        `casts ${rec.casts} clock ${rec.clock}s${rec.fullAt != null ? ` full@${rec.fullAt}s` : ""}`,
        `at ${rec.spots.join(" > ")}`,
        `fish ${rec.landed.join(" ")}`,
        rec.murk.length ? `Murk: ${rec.murk.map((m) => `"${short(m, 6)}"`).join(" ")}` : "",
        rec.hob.length ? `Scrivener: ${rec.hob.map((m) => `"${short(m, 6)}"`).join(" ")}` : "",
        rec.gifts.length ? `gift ${rec.gifts}` : "",
        rec.bought.length ? `bought ${rec.bought.join(", ")}` : "",
        rec.wanted.length ? `wanted ${rec.wanted.join(", ")}` : "",
        `pad [${pad}]`,
        rec.shards ? `shards ${rec.shards}` : "",
        rec.scenes?.length ? `scenes ${rec.scenes.join(",")}` : "",
        rec.her.length ? `her: ${rec.her.join(" / ")}` : "",
        Object.keys(rec.beatAt).length ? `beats ${JSON.stringify(rec.beatAt)}` : "",
        rec.hook ? `HOOK p=${rec.hook.p} ${rec.hook.landed ? "LANDED" : `lost: ${rec.hook.reason}`}` : "",
        rec.notes.length ? `(${rec.notes.join("; ")})` : "",
        rec.errors.length ? `ERRORS ${rec.errors.length}: ${rec.errors.join(" | ").slice(0, 300)}` : "",
        `wall ${rec.wallSeconds}s`,
      );
      if (OUT) writeFileSync(OUT, JSON.stringify({ evenings, milestones, beatClock, stopped }, null, 1));
      if (SAVES) writeFileSync(join(SAVES, `e${n}.save`), await s.saved());
      if (rec.after.relics.includes("twelfth_lamp")) break;
    }
  } finally {
    await browser.close();
  }
  const sales = evenings.filter((e) => e.sale != null).map((e) => e.sale);
  const summary = {
    evenings: evenings.length,
    landedOn: milestones.landed ?? null,
    milestones,
    beatClock,
    sales,
    meanSale: sales.length ? Math.round(sales.reduce((a, b) => a + b, 0) / sales.length) : null,
    baitSpent: evenings.reduce((n, e) => n + (e.baitSpent || 0), 0),
    hookups: ctx.hookups,
    stopped,
    minutes: (Date.now() - t0) / 60000,
    errors: evenings.flatMap((e) => (e.errors || []).map((x) => `E${e.evening}: ${x}`)),
  };
  say("SUMMARY", JSON.stringify(summary, null, 1));
  if (OUT) writeFileSync(OUT, JSON.stringify({ summary, evenings }, null, 1));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
