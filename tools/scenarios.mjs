#!/usr/bin/env node
// Scenario tests: each scenario loads a save fixture from tools/fixtures/ into localStorage, boots the built
// game in headless Chromium and drives it through the game's own hooks (window.__gw; ?debug=1 when a
// scenario asks for it). A scenario fails on any console error, uncaught page error, crash or new entry in
// the game's own error log, as well as on its own checks.
//
// Prints one line per scenario and exits non-zero if any failed. Scenarios run a few at a time.
//
// Usage: node tools/scenarios.mjs [--page page.html] [--fixtures dir] [--jobs n] [name filter ...]
//   (npm run scenarios; a filter keeps the scenarios whose name contains any of the given words)
//
// Adding a scenario: append an object to SCENARIOS below.
//   name     what it proves, one line
//   fixture  a file name in tools/fixtures/ without ".json", or null for a fresh profile; omit both
//            fixture and run's session for a check that needs no browser (set browser: false)
//   debug    true to boot with ?debug=1 (instantCatch, giveClams and the other debug hooks)
//   editSave (save) => { ... }: changes the parsed fixture before it is loaded, for a kind of save no
//            fixture holds
//   timeoutMs a longer time limit than SCENARIO_TIMEOUT_MS, for a scenario that opens many screens
//   open     more options for GameSession.open: viewport, scale (pixel ratio), init scripts, gesture: false
//   run      async (session, { fixture, page, browser }) => { ... }: throw an Error to fail. `session` is a
//            GameSession (tools/game-driver.mjs) that has booted to the title; `fixture` is the parsed save;
//            `browser` opens a second session (a reload of a saved string).

import { readFileSync } from "node:fs";
import * as acorn from "acorn";
import { join } from "node:path";
import {
  DEFAULT_PAGE,
  GameSession,
  MURK_BOX_BUTTON,
  ROOT,
  SAVE_KEY,
  SLOW,
  launchBrowser,
} from "./game-driver.mjs";

const BUDGET_MS = 3_600_000 * SLOW; // every scenario, launch to exit (GW_SLOW stretches every limit)
const SCENARIO_TIMEOUT_MS = 240_000;
// Smaller than the smoke test's 480 x 270: SwiftShader draws every frame on the CPU, and several
// scenarios share it. The game's layout still fits (its phone layout).
const VIEWPORT = { width: 320, height: 180 };

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const value = args[i + 1];
  args.splice(i, 2);
  return value;
};
const PAGE = option("--page", DEFAULT_PAGE);
const FIXTURES_DIR = option("--fixtures", join(ROOT, "tools", "fixtures"));
const JOBS = Math.max(1, Number(option("--jobs", 3)) || 3);
const FILTERS = args;

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};

// ---- shared steps ---------------------------------------------------------------------------------------

// From the title, Continue and set out; checks the save was kept and the trip is on the barge's water.
async function continueToPlay(session, fixture) {
  const actions = await session.sail({ water: fixture.meta.loop.barge.water });
  const s = await session.eval(() => {
    const g = window.__gw;
    const loop = g.progression.loop.state();
    return {
      flow: g.flow,
      outing: g.state.run?.outing ?? null,
      active: g.state.run?.active === true,
      zone: g.state.run?.zone ?? null,
      barge: loop?.barge?.water ?? null,
      evenings: loop?.evenings ?? null,
      wick: loop?.wick ?? null,
    };
  });
  const want = fixture.meta.loop;
  check(s.flow === "playing", `flow is ${s.flow}, expected playing`);
  check(s.active && s.outing === "trip", `no active trip: ${JSON.stringify(s)}`);
  check(s.zone === want.barge.water, `the trip is on ${s.zone}, expected ${want.barge.water}`);
  check(
    s.evenings === want.evenings && s.wick === want.wick,
    `the save was not kept: evenings ${s.evenings} (fixture ${want.evenings}), Wick ${s.wick} (fixture ${want.wick})`,
  );
  return `${actions}; trip on ${s.zone}, evening ${s.evenings + 1}`;
}

// Visible text of the top modal (or of the whole body), whitespace collapsed.
const visibleText = (session, selector) =>
  session.eval((sel) => {
    const els = [...document.querySelectorAll(sel)].filter((el) => el.getBoundingClientRect().width > 0);
    return els.map((el) => el.textContent.replace(/\s+/g, " ").trim()).join(" | ");
  }, selector);

// The legend's old name and epithet, as they must no longer read anywhere a player can see.
const OLD_LEGEND_WORDS = /Matriarch|Tolls? for the Drowned|tolled for the drowned/i;
const NEW_LEGEND_NAME = "Bellhead Catfish";

// The parts of the built page a player can read: everything except script code, plus the two embedded
// field guides (JSON-encoded HTML documents) decoded. Code identifiers such as belled_matriarch and code
// comments are then removed: they are allowed to keep the old word.
function playerFacingMatches(html, words = OLD_LEGEND_WORDS) {
  const hits = [];
  const report = (where, text, found) =>
    hits.push(`${where}: ...${text.slice(Math.max(0, found.index - 40), found.index + 60)}...`);
  // In code only string and template literals can reach the screen, so read those tokens alone.
  const lookInCode = (where, code, sourceType) => {
    for (const token of acorn.tokenizer(code, { ecmaVersion: "latest", sourceType, allowHashBang: true })) {
      if (token.type !== acorn.tokTypes.string && token.type !== acorn.tokTypes.template) continue;
      const text = String(token.value).replace(/\b[a-z0-9]+(?:_[a-z0-9]+)+\b/g, " "); // snake_case ids
      const found = text.match(words);
      if (found) report(where, text, found);
    }
  };
  const lookInDocument = (where, doc) => {
    for (const m of doc.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      if (/type="application\/json"/.test(m[1]))
        lookInDocument(`${where} embedded document`, JSON.parse(m[2]));
      else lookInCode(`${where} script`, m[2], /type="module"/.test(m[1]) ? "module" : "script");
    }
    const markup = doc.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, " ");
    const found = markup.match(words);
    if (found) report(`${where} markup`, markup, found);
  };
  lookInDocument("page", html);
  return hits;
}

// ---- the Bellhead Catfish's landing rules ----------------------------------------------------------------

const LEGEND_ID = "belled_matriarch";
const LANDING_CAP = 0.75;
const LINE_LOSS_TEXT = "That one got away! Your line snaps by the rod. You draw it in your notepad.";
const HOOK_LOSS_TEXT = "That one got away! Your hook comes back bare. You draw it in your notepad.";
const LEADER_LOSS_TEXT =
  "That one got away! Your line comes back worn at the end. You draw it beside Hob's old end.";
// A lost fight on a fully right rig: the dice. While it still wounds her, one more sentence says so.
const FIGHT_LOSS_TEXT =
  "It shook free right under the raft. Everything held. It will be a little weaker next time.";

// Gives the player the thief's hook and leader parts (and the Sounding Lead) and fits the hook and leader given:
// by default the two that hold her, so only the line and the dice decide a fight.
const fitHerParts = (session, { hook = "turnback_hook", leader = "chafe_gut", depth = null } = {}) =>
  session.eval(
    ([hook, leader, depth]) => {
      const s = window.__gw.progression.loop.state();
      for (const id of ["turnback_hook", "chafe_gut", "pike_wire", "sounding_lead"])
        s.parts.includes(id) || s.parts.push(id);
      (s.fitted.hook = hook), (s.fitted.leader = leader);
      depth && (s.fitted.depth = depth);
      return { ...s.fitted };
    },
    [hook, leader, depth],
  );

// At home: gives clams and buys the given shelf items (e.g. "line:1") in order; returns the tackle tiers.
async function buyAtHome(session, ids) {
  const result = await session.eval((list) => {
    const loop = window.__gw.progression.loop;
    window.__gw.debug.loop.giveClams(5000);
    const refused = list.filter((id) => loop.buy(id)?.ok !== true);
    return { refused, tackle: { ...loop.state().tackle } };
  }, ids);
  check(!result.refused.length, `Murk's shelf refused ${result.refused.join(", ")}`);
  return result.tackle;
}

// On the water: hooks the species at once through the debug hooks (a struck strike) with the outcome forced
// ("land", "lose") or left to the game's roll (null), then plays the fight to its end. Returns the landing
// chance the strike rolled against and what happened: { p, escape } (the fish:escaped event) or { p, landed }.
// The cast's own snag roll can put a find on the hook instead (a certain catch, p 1); that one is let go and
// the hook tried again. With `lead` (seconds), the fight plays at its own pace that long before it is
// skipped to its end, so what the first moments show (the banner) is seen.
// `z` sets the fish's size (0 is an ordinary one), for a test that must not meet a fish over the line's limit.
async function hookAndPlayOut(session, speciesId, outcome, { lead = 0, z = null } = {}) {
  for (let tries = 0; tries < 5; tries++) {
    const result = await hookOnce(session, speciesId, outcome, lead, z);
    if (!result.find) return result;
    await session.clickButton(/^\d?Let go\b/);
    await session.pause(800);
    await session.closeGuides(4000);
  }
  throw new Error(`a find came up on every hook of ${speciesId}`);
}

async function hookOnce(session, speciesId, outcome, lead = 0, z = null) {
  const hooked = await session.eval(
    ([id, forced, size]) => {
      const g = window.__gw;
      if (!window.__hookLog) {
        window.__hookLog = { escaped: [], landed: [] };
        g.bus.on("fish:escaped", (e) => window.__hookLog.escaped.push(JSON.parse(JSON.stringify(e))));
        g.bus.on("fish:landed", (e) => window.__hookLog.landed.push(e?.species?.id ?? null));
      }
      g.debug.fishOutcome(forced);
      const ok = size == null ? g.debug.fishHook(id) : g.debug.fishHook(id, { z: size });
      return {
        ok,
        state: g.fishing.state,
        p: g.debug.fishChance(),
        loss: g.debug.fishPlay()?.loss ?? null,
        escaped: window.__hookLog.escaped.length,
        landed: window.__hookLog.landed.length,
      };
    },
    [speciesId, outcome, z],
  );
  check(hooked.ok && hooked.state === "reeling", `could not hook ${speciesId}: ${JSON.stringify(hooked)}`);
  for (const leadEnd = Date.now() + 60_000; lead > 0 && Date.now() < leadEnd; ) {
    const f = await session.eval(() => window.__gw.debug.fishing());
    if (f.state !== "reeling" || f.playT >= lead) break;
    await session.clickButton(/^Got it$/);
    await session.pause(300);
  }
  await session.eval(() => window.__gw.debug.fishPlayTo(0.995));
  const end = Date.now() + 150_000; // a landing show is slow when other sessions share the CPU
  while (Date.now() < end) {
    const now = await session.eval(() => ({
      escaped: window.__hookLog.escaped,
      landed: window.__hookLog.landed,
      card: [...document.querySelectorAll("button")].some(
        (b) => /Keep|Let go/.test(b.textContent) && b.getBoundingClientRect().width > 0,
      ),
    }));
    if (now.escaped.length > hooked.escaped)
      return { p: hooked.p, loss: hooked.loss, escape: now.escaped.at(-1) };
    if (hooked.p === 1 && now.card) return { find: true };
    if (now.landed.length > hooked.landed && now.card) return { p: hooked.p, landed: now.landed.at(-1) };
    await session.clickButton(/^Got it$/);
    await session.pause(400);
  }
  throw new Error(`the fight did not end; ${JSON.stringify(await session.state())}`);
}

// The escape line shown where the gear-limit message appears (the strike word, gw-strike-gear).
async function escapeLine(session) {
  await session.waitFor("the escape line", 10_000, () =>
    [...document.querySelectorAll(".gw-strike-gear")].some((el) => el.textContent.trim()),
  );
  return visibleText(session, ".gw-strike-gear");
}

const legendRecord = (session) =>
  session.eval(
    (id) => ({
      hunt: JSON.parse(JSON.stringify(window.__gw.progression.loop.state().hunt ?? null)),
      wounds: window.__gw.state.meta.legendWounds?.[id] ?? 0,
    }),
    LEGEND_ID,
  );

// Her landing odds as the journal's species page shows them ("Landing odds once hooked").
async function journalOdds(session) {
  await session.eval((id) => window.__gw.ui.openJournal({ sel: id }), LEGEND_ID);
  await session.waitFor("her odds on the journal page", 10_000, () => !!document.querySelector(".gw-odds"));
  const text = await visibleText(session, ".gw-odds");
  await session.eval(() => window.__gw.ui.closeAll());
  return text;
}

// ---- the thief stays hidden until she is landed -----------------------------------------------------------

// Words that would say what she is. Until she is landed the game says "the thief" and "Something ancient.".
const HER_WORDS = /Bellhead|cat\s?fish|\bwels\b|whisker|Matriarch|Tolls? for the Drowned/i;
const HER_LORE = "She's a wels catfish, the biggest fish in Mossmere.";
const HIDDEN_BANNER = "Something ancient.";

// What the open screens put in front of the player: all text outside scripts and styles (folded and hidden
// parts included), every element's label, the species that cards and rows stand for, and whether the Bell
// Pool's map card carries a fish picture.
const screenContents = (session) =>
  session.eval(() => {
    const texts = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        node.parentElement?.closest("script, style, template")
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node.nodeValue);
    const labels = [...document.querySelectorAll("[aria-label], [title], [alt], [placeholder]")].flatMap(
      (el) => ["aria-label", "title", "alt", "placeholder"].map((a) => el.getAttribute(a)).filter(Boolean),
    );
    const fish = [...document.querySelectorAll("[data-fish], [data-species]")].map(
      (el) => el.dataset.fish || el.dataset.species,
    );
    return {
      text: `${texts.join(" ")} ${labels.join(" | ")}`.replace(/\s+/g, " "),
      fish: [...new Set(fish)],
      bellPoolFishArt: !!document.querySelector(
        '[data-place="bell_pool"] .gw-plate-map, [data-place="bell_pool"] .gw-map-fish',
      ),
    };
  });

// Fails if the open screens show anything of her: her name or kind in words, a card or row for her, or a
// fish picture on the Bell Pool's map card.
async function expectHidden(session, where, seen) {
  const c = await screenContents(session);
  const found = c.text.match(HER_WORDS);
  check(
    !found,
    `${where} says "${found?.[0]}": ...${c.text.slice(Math.max(0, (found?.index ?? 0) - 80), (found?.index ?? 0) + 80)}...`,
  );
  check(!c.fish.includes(LEGEND_ID), `${where} has a card or row for her`);
  check(!c.bellPoolFishArt, `${where}: the Bell Pool's map card has a fish picture`);
  seen.push(where);
}

const clickAll = (session, selector, index) =>
  session.eval(
    ([sel, i]) => {
      const el = document.querySelectorAll(sel)[i];
      if (!el) return false;
      el.click();
      return true;
    },
    [selector, index],
  );
const countOf = (session, selector) => session.eval((sel) => document.querySelectorAll(sel).length, selector);

// At home: the chart closed with Escape leaves the barge's menu; and with every screen closed (as a sail or tow
// closes them), Escape, the pause key (a controller's B and Start) and a tap on the water each bring it back.
// Then the chart's Sail still sets out. Returns what was tried.
async function homeMenuComesBack(session, water) {
  const jettyUp = () => session.eval(() => !!document.querySelector('.gw-modal.gw-in[data-modal="jetty"]'));
  const tried = [];
  for (let n = 0; n < 3; n++) {
    await session.eval(() => document.querySelector('[data-modal="jetty"] [data-tile="chart"]')?.click());
    await session.waitFor(
      "the chart",
      10_000,
      () => !!document.querySelector('.gw-modal.gw-in[data-modal="chart"]'),
    );
    await session.pause(n * 400);
    await session.page.keyboard.press("Escape");
    await session.pause(900);
    check(await jettyUp(), `no barge's menu after Escape on the chart (try ${n + 1})`);
  }
  tried.push("chart and Escape x3");
  const view = session.page.viewportSize();
  for (const [name, act] of [
    ["Escape", () => session.page.keyboard.press("Escape")],
    ["P", () => session.page.keyboard.press("KeyP")],
    ["a tap", () => session.page.mouse.click(view.width / 2, view.height / 2)],
  ]) {
    await session.eval(() => window.__gw.ui.closeAll());
    await session.pause(900);
    check(!(await jettyUp()), "the barge's menu is still up after every screen was closed");
    await act();
    await session.waitFor(
      `the barge's menu after ${name}`,
      5_000,
      () => !!document.querySelector('.gw-modal.gw-in[data-modal="jetty"]'),
    );
    tried.push(name);
  }
  await session.sail({ water, timeoutMs: 200_000 });
  const zone = await session.eval(() => window.__gw.state.run?.zone ?? null);
  check(zone === water, `the trip after the menu came back is on ${zone}`);
  return tried.join(", ");
}

// Closes screens (Escape) until the barge at home is in front again, with Murk, Chart and Journal.
async function backToJetty(session) {
  for (let i = 0; i < 8; i++) {
    const top = await session.eval(
      () =>
        [...document.querySelectorAll(".gw-modal")]
          .filter((m) => m.classList.contains("gw-in") && !m.classList.contains("gw-covered"))
          .map((m) => m.dataset.modal)
          .pop() ?? null,
    );
    if (top === "jetty") return;
    await session.page.keyboard.press("Escape");
    await session.pause(500);
  }
  const open = await session.eval(() =>
    [...document.querySelectorAll(".gw-modal")]
      .filter((m) => m.classList.contains("gw-in"))
      .map((m) => `${m.dataset.modal}${m.classList.contains("gw-covered") ? " (covered)" : ""}`),
  );
  throw new Error(
    `could not get back to the barge; open: ${open.join(", ") || "nothing"}; ${JSON.stringify(await session.state())}`,
  );
}

// The field guide opens in a new tab. Pages through every species and returns what each page showed
// ({ name, lore, alt, locked }) and the picker's labels.
async function fieldGuidePages(session) {
  const opened = session.context.waitForEvent("page", { timeout: 20_000 });
  check(await session.clickButton(/^3D field guide$/), "the journal has no 3D field guide button");
  const guide = await opened;
  try {
    await guide.waitForFunction(() => document.getElementById("picker")?.options.length > 0, null, {
      timeout: 20_000,
    });
    return await guide.evaluate(() => {
      const picker = document.getElementById("picker");
      const pages = [];
      for (let i = 0; i < picker.options.length; i++) {
        document.getElementById("next").click();
        pages.push({
          name: document.getElementById("name").textContent,
          lore: document.getElementById("lore").textContent,
          alt: document.getElementById("plate").alt,
          locked: !document.getElementById("locked").hidden,
        });
      }
      return { options: [...picker.options].map((o) => o.textContent), pages };
    });
  } finally {
    await guide.close();
  }
}

// At home: opens every screen a player can reach and runs `look(where)` on each: the Journal and each of its
// tabs (the Wick's sheet page by page, its Odds page for every place and light), the field guide, Murk's
// shelf tab by tab, the chart and each of its marks, and settings.
async function visitEveryScreen(session, look) {
  await look("home");
  await session.eval(() => window.__gw.ui.openJournal({}));
  await session.waitFor("the journal", 10_000, () => !!document.querySelector(".gw-m-catalogue .gw-tab"));
  const tabs = ".gw-m-catalogue .gw-tab";
  for (let t = 0; t < (await countOf(session, tabs)); t++) {
    await clickAll(session, tabs, t);
    await session.pause(700);
    const tab = await session.eval(
      ([sel, i]) => {
        const el = document.querySelectorAll(sel)[i];
        return el?.dataset.tab || el?.getAttribute("aria-label") || el?.textContent.trim() || String(i);
      },
      [tabs, t],
    );
    await look(`journal tab ${tab}`);
    const pages = "[data-sheet-page]";
    for (let p = 0; p < (await countOf(session, pages)); p++) {
      const page = await session.eval(
        ([sel, i]) => document.querySelectorAll(sel)[i]?.dataset.sheetPage,
        [pages, p],
      );
      await clickAll(session, pages, p);
      await session.pause(500);
      await look(`journal sheet page ${page}`);
      if (page !== "odds") continue;
      // Every place, then every light.
      for (const pick of ["[data-where]", "[data-hour]"])
        for (let i = 0; i < (await countOf(session, pick)); i++) {
          await clickAll(session, pick, i);
          await session.pause(400);
          const picked = await session.eval(() =>
            [...document.querySelectorAll("[data-where][aria-pressed=true], [data-hour][aria-pressed=true]")]
              .map((b) => b.dataset.where || b.dataset.hour)
              .join(" "),
          );
          await look(`odds sheet, ${picked}`);
        }
    }
  }
  // The lake page again, for its field guide button.
  await session.eval(() => window.__gw.ui.openJournal({ zone: "mossmere" }));
  await session.pause(800);
  const guide = await fieldGuidePages(session);
  await backToJetty(session);
  // Murk's shelf, every tab.
  check(await session.clickButton(/^Murk$/), "no Murk button at home");
  await session.pause(1500);
  await session.closeGuides(3000);
  for (const tab of ["Tackle", "Raft", "Bait", "Maps", "Home"]) {
    if (!(await session.clickButton(new RegExp(`^${tab}$`)))) continue;
    await session.pause(800);
    await look(`Murk's ${tab} tab`);
  }
  await backToJetty(session);
  // The chart, and each place and purchase marked on it.
  const openChart = async () => {
    await session.waitFor("the Chart button", 10_000, () =>
      [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Chart"),
    );
    await session.clickButton(/^Chart$/);
    await session.waitFor("the chart", 10_000, () => !!document.querySelector(".gw-chart-hit"));
    await session.pause(800);
  };
  await openChart();
  await look("chart");
  const marks = await session.eval(() =>
    [...document.querySelectorAll(".gw-chart-hit")]
      .map((h) => h.dataset.id)
      .filter((id) => /^(place|buy|sealed):/.test(id)),
  );
  for (const mark of marks) {
    if (!(await session.eval(() => !!document.querySelector(".gw-chart-hit")))) {
      await backToJetty(session);
      await openChart();
    }
    await session.eval((id) => document.querySelector(`.gw-chart-hit[data-id="${id}"]`)?.click(), mark);
    await session.pause(900);
    await look(`chart mark ${mark}`);
  }
  await backToJetty(session);
  await session.eval(() => window.__gw.ui.openSettings());
  await session.pause(800);
  await look("settings");
  await backToJetty(session);
  return guide;
}

// The field guide's pages must show her only as a locked "Undiscovered" page.
function expectGuideHidden(guide) {
  const all = [...guide.options, ...guide.pages.flatMap((p) => [p.name, p.lore, p.alt])].join(" | ");
  const found = all.match(HER_WORDS);
  check(!found, `the field guide shows "${found?.[0]}"`);
  check(!all.includes(HER_LORE), "the field guide shows her lore");
}

// Her odds row on the Odds sheet at home, for the Bell Pool (owned, its mist lifted) by night (or `light`)
// with the Worm Bunch on the Sounding Lead (the lead given if the save has none): the place, light and rig she
// bites on (by night, after the midnight bell). Also the count of kinds not met, and whether the sheet carries
// the line about her time.
async function bellPoolOdds(session, light = "night") {
  const odds = await session.eval(
    ([id, light]) => {
      const loop = window.__gw.progression.loop,
        s = loop.state();
      loop.markLifted("bell_pool");
      s.parts.includes("sounding_lead") || s.parts.push("sounding_lead");
      const fitted = loop.fit("bait", "heartmoss")?.ok === true && loop.fitDepth("lead")?.ok === true;
      const sheet = loop.sheet({ place: "bell_pool", light });
      return {
        fitted,
        place: sheet?.picks?.place ?? null,
        row: sheet?.odds?.rows?.find((r) => r.id === id) ?? null,
        unmet: sheet?.odds?.unmet ?? null,
        herTime: sheet?.odds?.herTime ?? null,
      };
    },
    [LEGEND_ID, light],
  );
  check(
    odds.fitted && odds.place === "bell_pool",
    `the Odds sheet is not on the Bell Pool with the Worm Bunch on the lead: ${JSON.stringify(odds)}`,
  );
  return odds;
}

// Records everything the hook-up, the fight and its end put on screen (every text or label added to the
// page, the banner included, and every toast) and, while she is on the line, whether her model is in the
// water. Read it back with heardOnWater.
const listenOnWater = (session) =>
  session.eval(() => {
    const said = (window.__thiefWatch = { lines: [], models: [], landedAt: null });
    const note = (t) => {
      const line = String(t ?? "")
        .replace(/\s+/g, " ")
        .trim();
      if (line && !said.lines.includes(line)) said.lines.push(line);
    };
    new MutationObserver((changes) => {
      for (const m of changes) {
        if (m.type === "characterData") note(m.target.textContent);
        if (m.type === "attributes") note(m.target.getAttribute(m.attributeName));
        for (const n of m.addedNodes || [])
          if (!n.parentElement?.closest?.("script, style")) note(n.textContent);
      }
    }).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["aria-label", "title", "alt"],
    });
    window.__gw.bus.on("toast", (e) => note(e?.text));
    window.__gw.bus.on("fish:landed", () => (said.landedAt ??= said.lines.length));
    // Her model during the fight: the fishing snapshot's model length is null while only a dark shape shows.
    said.timer = setInterval(() => {
      const f = window.__gw.debug.fishing?.();
      if (f?.species === "belled_matriarch")
        said.models.push({ state: f.state, revealed: f.revealed, model: f.fvLength ?? null });
    }, 250);
  });
const heardOnWater = (session) =>
  session.eval(() => {
    const { lines, models, landedAt } = window.__thiefWatch;
    return { lines, models, landedAt };
  });

// ---- the midnight bell and her time ---------------------------------------------------------------------

const MIDNIGHT_AT = 60;
const MIDNIGHT_LINE = "Far off, the old bell on the toll-tower strikes midnight.";
const MISSING_LINE = "This is when things go missing.";
const STILL_LINE = "The water goes still again.";
const HOLD_FULL_LINE =
  "Your hold is full. You can still fish and let them go. The old bell strikes midnight soon.";
const BIRDS_LINE = "The birds by the Gatehouse scatter across the water.";
const HER_ODDS_LINE =
  "The Bellhead Catfish bites only in the few minutes after the old bell strikes midnight.";
// The Gatehouse roost (LOOP.wildlife.lampbills.groups[2]) and her centre, 20.4 m from it.
const ROOST = { x: 13.4, z: -24.6 };
const HER_CENTRE = { x: -4, z: -14 };

// Puts the raft at `at` and returns its distance from the Gatehouse roost.
const raftAt = (session, at) =>
  session.eval(
    ([at, roost]) => {
      const g = window.__gw;
      g.player.teleport(at, 0);
      return Math.hypot(g.player.position.x - roost.x, g.player.position.z - roost.z);
    },
    [at, ROOST],
  );
// How many times the Gatehouse birds have fled (the raft's flee and the bell's scatter both count).
const roostFlees = (session) =>
  session.eval(() =>
    (window.__gw.debug.wildlife?.()?.lampbills ?? [])
      .filter((b) => b.g === 2)
      .reduce((n, b) => n + b.flees, 0),
  );

// Records every toast's text from now on; read it back with toastsSeen.
const listenForToasts = (session) =>
  session.eval(() => {
    window.__toasts = [];
    window.__gw.bus.on("toast", (e) => window.__toasts.push(String(e?.text ?? "")));
  });
const toastsSeen = (session) => session.eval(() => window.__toasts.slice());

// Puts the trip at `t` seconds after dark (with `evening`, a new evening: the run's evening flags cleared),
// lets the game run two frames, and returns the run's midnight flags and the tower window's flare.
const atNight = (session, t, { evening = null } = {}) =>
  session.eval(
    async ([t, evening]) => {
      const g = window.__gw;
      const run = g.state.run;
      if (evening != null) {
        run.evening = evening;
        delete run.midnight;
      }
      if (run.phase !== "gloomtide") g.debug.setPhase("gloomtide");
      run.phaseTime = t;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        midnight: run.midnight ? { ...run.midnight } : null,
        flare: g.world.tollTowerFlare?.() ?? null,
      };
    },
    [t, evening],
  );

// ---- the Sounding Lead (Mossmere gear, first step) -------------------------------------------------------

const LEAD = "sounding_lead";
const GIFT_LINE = "Not every fish looks up. A lead takes your worm down to the ones that don't.";
const BOTTOM = ["gutter_crayfish", "rustfin_sucker", "weeping_carp", "milkeye_perch", "bridgechain_sturgeon"];
const HIGH = ["dusk_minnow", "lampsipper", "reedjaw_pike"];
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;

// Gives a save the lead (as the gift would) and, with fit, fits it: for scenarios about what it does.
const withLead =
  (fit = true) =>
  (save) => {
    const loop = save.meta.loop;
    loop.parts = ["cork_float", LEAD];
    loop.fitted = { ...loop.fitted, depth: fit ? "lead" : "float" };
  };

const leadRecord = (session) =>
  session.eval(() => {
    const s = window.__gw.progression.loop.state();
    // The Plain Knot and the Mere Hook are everyone's from the start (mossmere-gear-deeper.md B4): left out here,
    // where the Depth scenarios read the parts that are given.
    const given = (s.parts ?? []).filter((id) => id !== "plain_knot" && id !== "mere_hook");
    return { parts: given, depth: s.fitted?.depth ?? null, gift: s.lastTrip?.gift ?? null };
  });

// Goes home and reads Murk's tally once it has counted (the gift block's text, if any), then closes it.
async function tallyAndGift(session) {
  const homeBy = Date.now() + 60_000;
  while (!(await session.eval(() => window.__gw.game.goHome()))) {
    if (Date.now() > homeBy)
      throw new Error(`the game will not go home; ${JSON.stringify(await session.state())}`);
    await session.closeGuides(3000);
    await session.pause(1000);
  }
  const soldVisible = () =>
    [...document.querySelectorAll("button")].some(
      (b) => b.textContent.trim() === "Sold" && b.getBoundingClientRect().width > 0,
    );
  await session.waitFor("Murk's tally", 90_000, soldVisible);
  await session.clickButton(/^Sold$/); // finishes the count
  await session.pause(2500);
  const gift = await session.eval(() => {
    const el = document.querySelector(".gw-tally-gift");
    return el
      ? { text: el.textContent.replace(/\s+/g, " ").trim(), shown: el.classList.contains("gw-in") }
      : null;
  });
  const end = Date.now() + 60_000;
  while (Date.now() < end && (await session.eval(soldVisible))) {
    await session.clickButton(/^Sold$/);
    await session.pause(1500);
  }
  await session.closeGuides();
  return gift;
}

// Murk's shelf: the rod, line and reel cards ("line:2:Waxed Silk").
const tackleShelf = (session) =>
  session.eval(() =>
    (window.__gw.progression.loop.shelf().tabs.find((t) => t.id === "tackle")?.items || [])
      .filter((c) => /^(rod|line|reel):/.test(c.id))
      .map((c) => `${c.id}:${c.name}`),
  );

// A part's tray on the rig picture (the tackle screen, opened from the rack): its owned options [{ key, on }], the
// fitted option's lines, the tray's notes, what Murk's shelf adds (`more`, shelf ids) and each option's text; or
// null when the picture has no such part.
async function rigTray(session, part) {
  await session.eval(() => window.__gw.ui.loop.tackle.openScreen({ from: "rack" }));
  await session.pause(800);
  const opened = await session.eval((p) => {
    const node = document.querySelector(`.gw-rig-node[data-part="${p}"]`);
    node?.click();
    return !!node;
  }, part);
  if (!opened) return null;
  await session.pause(800);
  return session.eval((p) => {
    const tray = document.querySelector(`.gw-rig-tray[data-part="${p}"]`);
    if (!tray) return null;
    const opts = [...tray.querySelectorAll(".gw-rig-opt[data-owned=true]")];
    const on = opts.find((o) => o.getAttribute("aria-pressed") === "true");
    return {
      chips: opts.map((c) => ({ key: c.dataset.key, on: c.getAttribute("aria-pressed") === "true" })),
      lines: on
        ? [...on.querySelectorAll(".gw-rig-line:not(.gw-rig-log)")].map((n) => n.textContent.trim())
        : [],
      notes: [...tray.querySelectorAll(".gw-rig-note")].map((n) => n.textContent.trim()),
      more: [...tray.querySelectorAll(".gw-rig-shop")].map((c) => c.dataset.buy),
      text: Object.fromEntries(opts.map((c) => [c.dataset.key, c.textContent.replace(/\s+/g, " ").trim()])),
    };
  }, part);
}
// The Depth part's tray: { chips: [{ key, on }], lines } or null when the picture has no Depth part.
const depthRow = (session) => rigTray(session, "depth");

// The rig picture on the tackle screen (opened from the rack): its parts, what is drawn, the limit line and the
// "Here, now" strip; whether a tray is open, and whether any two part labels overlap. Leaves the screen open.
const GRAZERS = ["rustfin_sucker", "weeping_carp"];
async function rigScreen(session) {
  await session.eval(() => window.__gw.ui.loop.tackle.openScreen({ from: "rack" }));
  await session.pause(800);
  return session.eval(() => {
    const card = document.querySelector(".gw-rig"),
      has = (sel) => !!card?.querySelector(sel),
      limit = document.querySelector(".gw-rig-limit"),
      boxes = [...document.querySelectorAll(".gw-rig-node")].map((b) => {
        const r = b.getBoundingClientRect();
        return [Math.round(r.top), Math.round(r.bottom)];
      });
    return {
      nodes: [...document.querySelectorAll(".gw-rig-node")].map((b) => ({
        part: b.dataset.part,
        key: b.dataset.key,
        name: b.querySelector(".gw-rig-name")?.textContent ?? "",
      })),
      depth: card?.dataset.depth ?? null,
      drawn: {
        cork: has(".gw-rig-cork"),
        lead: has(".gw-rig-lead"),
        bell: has(".gw-rig-brass"),
        wire: has(".gw-rig-wire"),
        gut: has(".gw-rig-gut"),
        knot: has(".gw-rig-knot"),
        worm: has(".gw-rig-worm"),
        lure: has(".gw-rig-lure"),
        hook: card?.querySelectorAll(".gw-rig-hook").length ?? 0,
      },
      limit: limit ? { by: limit.dataset.by, cls: limit.dataset.cls, text: limit.textContent } : null,
      here: [...document.querySelectorAll(".gw-rig-fishname")].map((li) => li.dataset.species),
      unmetText: document.querySelector(".gw-rig-unmet")?.textContent ?? null,
      trayOpen: !!document.querySelector(".gw-rig-tray"),
      boxes,
      overlap: boxes.some((b, i) => i > 0 && b[0] < boxes[i - 1][1] - 1),
    };
  });
}
const closeTackle = (session) => session.eval(() => window.__gw.ui.loop.tackle.closeScreen());
// The rig picture's marks where it is open (`sel`: the tackle screen's picture, or a RIG_HOST): each marked part's
// label as "part:key:mark", and the parts the picture draws a red notch or a brass tick beside.
const rigMarksShown = (session, sel = ".gw-rig") =>
  session.eval((s) => {
    const host = document.querySelector(s);
    if (!host) return null;
    const drawn = (cls) => [...host.querySelectorAll(cls)].map((p) => p.dataset.part).sort();
    return {
      labels: [...host.querySelectorAll(".gw-rig-node[data-mark]")]
        .map((b) => `${b.dataset.part}:${b.dataset.key}:${b.dataset.mark}`)
        .sort(),
      notch: drawn(".gw-rig-notch"),
      tick: drawn(".gw-rig-tick"),
    };
  }, sel);
// The marks on the tackle screen's picture (opened from the rack, then closed).
async function rigScreenMarks(session) {
  await rigScreen(session);
  const marks = await rigMarksShown(session);
  await closeTackle(session);
  return marks;
}

// The saved rigs' tabs on the tackle screen (opened from the rack): each one's label, name, whether it is pressed,
// whether its bait has none left and whether its bait icon is greyed. Leaves the screen open.
async function rigTabsShown(session) {
  await session.eval(() => window.__gw.ui.loop.tackle.openScreen({ from: "rack" }));
  await session.pause(800);
  return session.eval(() =>
    [...document.querySelectorAll(".gw-rig-tab")].map((b) => ({
      label: b.querySelector(".gw-rig-tabn")?.textContent ?? "",
      name: b.querySelector(".gw-rig-tabname")?.textContent ?? "",
      on: b.getAttribute("aria-pressed") === "true",
      out: b.dataset.out === "true",
      greyed: !!b.querySelector(".gw-rig-ico--out"),
    })),
  );
}

// The foot lines of the Odds page (the Wick's sheet, opened as Murk's "Odds" button does).
async function oddsFoot(session) {
  await session.eval(() => window.__gw.ui.openTackle());
  await session.pause(1500);
  const lines = await session.eval(() =>
    [...document.querySelectorAll(".gw-sh-foot")].map((e) => e.textContent.trim()),
  );
  await backToJetty(session);
  return lines;
}
const LEAD_ODDS = "On the Sounding Lead: bottom feeders \u00d72, higher feeders \u00d70.5.";

// One Mire Worm bait roll at the raft (or a place), float or lead, through the game's own odds (fishPoolRoll).
const rollBoth = (session, opts) =>
  session.eval((o) => {
    const loop = window.__gw.progression.loop,
      d = window.__gw.debug;
    o.light && d.setPhase(o.light);
    const roll = (depth) => (loop.fitDepth(depth), d.fishPoolRoll(1, { bait: "mireworm", ...o.roll }));
    const float = roll("float"),
      lead = roll("lead");
    loop.fitDepth("float");
    return { float, lead };
  }, opts);

// ---- the Live Minnow and Murk's tin (Mossmere gear, step 3) ------------------------------------------------

const TIN = "minnow_tin";
const TIN_LINE_HUNTER =
  "Perch like to eat little fish, so here's a tin to keep live ones in. Press \u201cInto the tin\u201d on a small Dusk Minnow to put one in.";
const TIN_LINE_PLAIN =
  "Here's a tin to keep live bait in. Press \u201cInto the tin\u201d on a small Dusk Minnow to put one in.";
const LIVE_GOOD = "Good for: hunters such as perch, pike and bass.";
const LIVE_COST = "Costs you: you must catch it first, and grazers ignore it.";

// Gives a save the lead and the tin, as Murk's two gifts would, the float fitted.
const withTin = (save) => {
  withLead(false)(save);
  save.meta.loop.parts.push(TIN);
};

const liveInRun = (session) => session.eval(() => window.__gw.state.run?.bait?.live_minnow ?? 0);

// ---- Sporewood's spore drift, Drift Float, seedfall and Seed Pouch (sporewood-plan.md, order of work step 3) ----

const DRIFT_FLOAT = "drift_float";
const SEED_POUCH = "seed_pouch";
const DRIFT_GIFT_LINE = "That pale ribbon of spores is a current. Cast this float into it and let it ride.";
const POUCH_GIFT_LINE =
  "At dusk the Mother Cap drops its seed pods. Sail through them, and this pouch holds three.";
const DRIFT_GOOD =
  "Cast it into the spore drift and it rides along. Fish that feed in the drift bite more often.";
const DRIFT_COST = "Fish that like still water bite less often while it rides.";
const SEEDFALL_FIRST = "The Mother Cap sighs, and its seed pods fall. Watch where the drift carries them.";
const SEEDFALL_LINE = "The Mother Cap sighs. Its seed pods fall like snow.";
const SEEDFALL_STILL = "The last pods sink, and the drift goes quiet.";
const CAPSEED_FIRST = "You scoop up a seed pod. It is a Capseed now, and it fits on your hook.";
const CAPSEED_SPOILED = "Your Capseeds went soft. They only keep for one evening.";
const CAPSEED_GOOD = "Seed eaters and crushers, such as puffers and rays, take it.";
const CAPSEED_COST = "You gather it at the seedfall, and it spoils at the tally.";
// The Drift Float's tags, and the fish the Capseed's column names (any grade above 0).
const DRIFT_FISH = ["netcloud_fry", "falsesmile_barb", "lostsea_mackerel", "sleepspore_jelly"];
const STILL_FISH = ["hushcap_koi", "downcast_catfish", "mildew_angler"];
const CAPSEED_FISH = [
  "sporebelly_puffer",
  "velvet_ray",
  "hushcap_koi",
  "nightbloom_carp",
  "falsesmile_barb",
  "festival_puffer",
  "cindertail_catfish",
  "capshell_crayfish",
  "netcloud_fry",
];
// The seedfall's clock: the first sigh 1 s into dusk, ten 2.2 s apart, her time 180 s; dusk lasts 20 s.
const SEEDFALL = { at: 1, strokes: 10, gap: 2.2, herTime: 180, dusk: 20 };

const readFixture = (name) => JSON.parse(readFileSync(join(FIXTURES_DIR, `${name}.json`), "utf8"));

// Gives a Sporewood save Murk's two gifts (as its tallies would) and, with fit, fits the Drift Float.
const withDriftFloat =
  (fit = true) =>
  (save) => {
    const loop = save.meta.loop;
    loop.parts = [
      ...new Set([...(Array.isArray(loop.parts) ? loop.parts : ["cork_float"]), DRIFT_FLOAT, SEED_POUCH]),
    ];
    loop.fitted = { ...loop.fitted, depth: fit ? "drift" : "float" };
  };

// A point `k` of the way along tonight's drift (0 to 1).
const driftPoint = (session, k) =>
  session.eval((k) => {
    const g = window.__gw,
      d = g.data.sporeDriftOf(g.state.run.evening, "sporewood"),
      p = d.pts[Math.round(k * (d.pts.length - 1))];
    return { x: p[0], z: p[1] };
  }, k);

// One Spore Cake bait roll at the raft through the game's own odds (fishPoolRoll), on the Cork Float and on the Drift
// Float.
const rollDrift = (session, opts) =>
  session.eval((o) => {
    const loop = window.__gw.progression.loop,
      d = window.__gw.debug;
    o.light && d.setPhase(o.light);
    const roll = (depth) => (loop.fitDepth(depth), d.fishPoolRoll(1, { bait: "spore_cake", ...o.roll }));
    const float = roll("float"),
      drift = roll("drift");
    loop.fitDepth("float");
    return { float, drift };
  }, opts);

// Brings a cast in, if one is out, and waits for the line to be home (the fishing state idle).
async function lineIn(session) {
  await session.eval(() => {
    const g = window.__gw;
    g.debug.fishPlayTo?.(0.995);
    g.fishing.reelInQuiet?.();
  });
  for (let i = 0; i < 40; i++) {
    if (await session.eval(() => window.__gw.debug.fishDrift() === null)) return;
    if (await session.eval(() => window.__gw.ui.isBlocking?.() === true)) await session.closeGuides(1500);
    await session.pause(500);
  }
  throw new Error(
    `the line did not come in: ${JSON.stringify(await session.eval(() => window.__gw.debug.fishDrift()))}`,
  );
}
// Casts the fitted rig onto tonight's drift: at `k` of its length, or `fromEnd` metres short of its end, `aside` metres
// to its side. The raft stands `back` metres off the target, across the drift; with back null it stands on the
// drift's line upstream, at the line's length less 0.4 m. Returns the target, the raft, the eddy and the reach.
const castOnDrift = (session, { k = null, fromEnd = null, back = null, aside = 0 }) =>
  session.eval(
    ([k, fromEnd, back, aside]) => {
      const g = window.__gw,
        D = g.data,
        d = D.sporeDriftOf(g.state.run.evening, "sporewood"),
        s = fromEnd != null ? d.len - fromEnd : k * d.len,
        p = D.driftAt(d, s),
        [nx, nz] = [-p.dz, p.dx],
        target = { x: p.x + nx * aside, z: p.z + nz * aside },
        reach = g.debug.fishReach(),
        raft =
          back == null
            ? { x: target.x - p.dx * (reach - 0.4), z: target.z - p.dz * (reach - 0.4) }
            : { x: target.x + nx * back, z: target.z + nz * back };
      g.player.teleport(raft, Math.atan2(-(target.x - raft.x), -(target.z - raft.z)));
      const ok = g.debug.castAt(target.x, target.z, 0.6);
      return { ok, target, raft, eddy: d.eddy, reach };
    },
    [k, fromEnd, back, aside],
  );

// Casts onto the drift (castOnDrift) and rides the float (rideFloat), casting again, up to three times, when the
// line does not wait (a fish can take at once).
async function castAndRide(session, cast, until, n) {
  let c = null,
    ride = null;
  for (let tries = 0; tries < 3; tries++) {
    tries && (await lineIn(session));
    c = await castOnDrift(session, cast);
    ride = await rideFloat(session, until, n);
    if (c.ok && ride.first?.state === "waiting" && ride.last?.state === "waiting") break;
  }
  return { cast: c, ...ride };
}
// Waits for the cast to land and the line to wait, then holds the game's clock (no fish bites meanwhile) and rides
// the float on `step` seconds at a time, until `until(float)` or `n` steps: the float as it landed and as it is last.
async function rideFloat(session, until, n, step = 0.25) {
  let first = null;
  for (let i = 0; i < 60 && !first; i++) {
    if (await session.eval(() => window.__gw.ui.isBlocking?.() === true)) await session.closeGuides(1500);
    const f = await session.eval(() => window.__gw.debug.fishDrift());
    if (f?.state === "waiting") {
      await session.eval(() => (window.__gw.time.timeScale = 0));
      first = await session.eval(() => window.__gw.debug.fishDrift());
    } else await session.pause(250);
  }
  let last = first;
  for (let i = 0; first && i < n && !until(last); i++)
    last = await session.eval((dt) => (window.__gw.debug.fishRide(dt), window.__gw.debug.fishDrift()), step);
  await session.eval(() => (window.__gw.time.timeScale = 1));
  return { first, last };
}

// Puts the trip at `t` seconds into dusk (with `evening`, a new evening: the run's evening flags cleared), lets the
// game run two frames, and returns the run's seedfall flags and the drift's drawing.
// (A Sporewood evening given here is also the trip's evening in its lake, which its hunt's thresholds read.)
const atDusk = (session, t, { evening = null } = {}) =>
  session.eval(
    async ([t, evening]) => {
      const g = window.__gw;
      const run = g.state.run;
      if (evening != null) {
        run.evening = evening;
        run.lakeEvening = evening;
        delete run.midnight;
      }
      if (run.phase !== "dusk") g.debug.setPhase("dusk");
      run.phaseTime = t;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        midnight: run.midnight ? JSON.parse(JSON.stringify(run.midnight)) : null,
        drift: g.debug.drift?.() ?? null,
      };
    },
    [t, evening],
  );

// Puts the trip `tau` seconds after the seedfall's first sigh on `evening` (a new evening when it changes; `empty`
// empties the pouch) and the raft on seed pod `i` (or `off` metres across the drift from it), lets two frames pass
// and returns the Capseeds in the pouch, the pods taken and the nearest pod still out.
const gatherAt = (session, i, { evening, tau, off = 0, empty = false }) =>
  session.eval(
    async ([i, evening, tau, off, empty, sf]) => {
      const g = window.__gw,
        D = g.data,
        run = g.state.run;
      if (run.evening !== evening) {
        run.evening = evening;
        run.lakeEvening = evening;
        delete run.midnight;
      }
      empty && (run.bait.capseed = 0);
      const clock = sf.at + tau;
      if (clock < sf.dusk) {
        if (run.phase !== "dusk") g.debug.setPhase("dusk");
        run.phaseTime = clock;
      } else {
        if (run.phase !== "gloomtide") g.debug.setPhase("gloomtide");
        run.phaseTime = clock - sf.dusk;
      }
      const set = D.seedfallPods("sporewood", run.evening),
        at = D.seedfallPodAt(set, i, tau),
        out = (c, taken) =>
          Math.min(
            ...set.pods.map((_, k) => {
              const p = D.seedfallPodAt(set, k, tau);
              return taken.includes(k) || !(p.state === "float" || p.state === "eddy")
                ? 1 / 0
                : Math.hypot(p.x - c.x, p.z - c.z);
            }),
          );
      // With `off`, the spot that far from the pod that lies farthest from every pod.
      let spot = { x: at.x, z: at.z };
      if (off) {
        let best = -1;
        for (let a = 0; a < 16; a++) {
          const c = {
              x: at.x + Math.cos((a * Math.PI) / 8) * off,
              z: at.z + Math.sin((a * Math.PI) / 8) * off,
            },
            n = out(c, run.midnight?.podsTaken ?? []);
          n > best && ((best = n), (spot = c));
        }
      }
      g.player.teleport(spot, 0);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const taken = run.midnight?.podsTaken ?? [],
        nearest = out(spot, taken);
      return {
        capseed: run.bait.capseed ?? 0,
        taken: [...taken],
        state: at.state,
        nearest: +nearest.toFixed(2),
      };
    },
    [i, evening, tau, off, empty, SEEDFALL],
  );

// Goes home and returns the whole tally card's text once it has counted, then closes it.
async function tallyCardText(session) {
  const homeBy = Date.now() + 60_000;
  while (!(await session.eval(() => window.__gw.game.goHome()))) {
    if (Date.now() > homeBy)
      throw new Error(`the game will not go home; ${JSON.stringify(await session.state())}`);
    await session.closeGuides(3000);
    await session.pause(1000);
  }
  const soldVisible = () =>
    [...document.querySelectorAll("button")].some(
      (b) => b.textContent.trim() === "Sold" && b.getBoundingClientRect().width > 0,
    );
  await session.waitFor("Murk's tally", 90_000, soldVisible);
  await session.clickButton(/^Sold$/);
  await session.pause(2500);
  const text = await session.eval(() =>
    (document.querySelector(".gw-tally")?.textContent ?? "").replace(/\s+/g, " ").trim(),
  );
  const end = Date.now() + 60_000;
  while (Date.now() < end && (await session.eval(soldVisible))) {
    await session.clickButton(/^Sold$/);
    await session.pause(1500);
  }
  await session.closeGuides();
  return text;
}

// Lands a fish (z sets its size) and waits for its catch card. Returns the card's "Into the tin" text or null,
// the fish's size class and the creel's length, and leaves the card open.
async function catchCard(session, speciesId, z) {
  const ok = await session.eval(([id, z]) => window.__gw.debug.instantCatch(id, { z }), [speciesId, z]);
  if (!ok) throw new Error(`instantCatch(${speciesId}) refused; ${JSON.stringify(await session.state())}`);
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    await session.pause(400);
    if (await session.clickButton(/^Got it$/)) continue;
    const card = await session.eval(() => {
      const keep = document.querySelector(".gw-cc-keep");
      if (!keep || keep.getBoundingClientRect().width === 0) return null;
      const tin = document.querySelector(".gw-cc-tin");
      return {
        tin: tin ? tin.textContent.replace(/\s+/g, " ").trim() : null,
        creel: window.__gw.state.run?.creel?.length ?? 0,
      };
    });
    if (card) return card;
  }
  throw new Error(`no catch card for ${speciesId}; ${JSON.stringify(await session.state())}`);
}

// ---- the Worm Bunch and what the thief takes (Mossmere gear, step 4) --------------------------------------

const BUNCH = "heartmoss"; // the Worm Bunch keeps Heartmoss's id
const BUNCH_LINE = "A fistful of worms on a big hook. Too much for little mouths.";
const BUNCH_GOOD = "Good for: carp, suckers, crayfish and sturgeon.";
const BUNCH_COST = "Costs you: small fish mostly leave it.";

// The bait part of her bite check for a cast of `bait` released now, and `n` seeded rolls of it.
const legendBite = (session, bait, n = 0) =>
  session.eval(
    ([bait, n]) => (window.__gw.debug.fishSeed(20261122), window.__gw.debug.legendBite({ bait, n })),
    [bait, n],
  );

// ---- the scenarios --------------------------------------------------------------------------------------

const FIXTURE_NAMES = ["fresh-first-evening", "mid-mossmere", "legend-sold", "sporewood-crossed"];

// ---- the hunt: the tale, the notepad and Hob (mossmere-hunt-2.md sections 1, 2 and 5) --------------------------
const TALE =
  "Things go missing on Mossmere at night. Birds go, and floats, and once a whole rod went too. People say the gloom takes them.";
const TALE_MURK =
  "It always happens just after the old bell strikes midnight. Hob on Mossbell Isle says it's a fish, so sail over and ask him about it.";
const PAD_INTRO =
  "This is your notepad. Each time you find a clue, you draw it here. Look at the pictures to work out what you're hunting, and where.";
const NEXT_HOB = "Hob's lamp is lit on Mossbell Isle. Sail close to talk to him.";
const NEXT_MIDNIGHT = "Be in Hob's part when the old bell strikes midnight.";
const MAP_WORDS = "Hob lost it somewhere in this shaded part, between the Gatehouse and the Sisters.";
const HOB_FIRST = [
  "Good evening! I'm Hob, and I've fished off this rock for forty years.",
  "I hooked something huge once, out in my old boat, and it broke my line. I can't think now what it was.",
  "It was out this way, I'm nearly sure of it. Here, let me draw it for you.",
  "My line came back like this, worn rough, not cut. You keep it, in case it helps you.",
];
const HOB_ROD = "Another night it took my whole rod, and it pulled it right over the side.";
const HOB_GREETING = "Any luck out there tonight? Mind you keep warm on the water.";
const DRAWN = "You draw it in your notepad.";
const MURK_FIND_HOB = "Hob's lamp is lit out on Mossbell Isle. Sail close to it and say hello to him.";
const MURK_MAP = "Hob always said it was between the Gatehouse and the Sisters. I've drawn it for you.";

// Setting out can take minutes when several sessions share the CPU.
const SLOW_SAIL = { timeoutMs: 300_000 };

// ---- her tries, refusals and losses ------------------------------------------------------------------------
const DRAWN_SWIRL = "Something huge turns under your rig, then sinks back down. You draw what you saw.";
const REFUSE_LURE = "Something huge swirls behind the lure, and sinks back down.";
const REFUSE_FLOAT_LIVE = "Something huge takes the minnow, feels the float pull, and lets go.";
const REFUSE_FLOAT_WORMS = "Something huge rises under the float, looks at the worms, and sinks back down.";
const REFUSE_BAIT = "Something heavy noses your worms on the bottom, and leaves them.";
const REFUSE_BUNCH = "Something mouths the Worm Bunch, and lets it go.";
const REFUSE_WIRE = "Something mouths the minnow, feels the wire, and lets it go.";
const REFUSE_LESSON = {
  hook: "Something mouths the minnow, and lets it go. It remembers the hook.",
  leader: "Something mouths the minnow, and lets it go. It remembers the leader.",
  line: "Something mouths the minnow, and lets it go. It remembers the line.",
};
const SWIRL_LURE_WORDS = "It turned away from the lure. It wants something real, down on the bottom.";
const BACK_WORDS = [
  "The hook pulled out of a soft mouth and came back bare.",
  "The end came back worn rough, just like Hob's.",
  "The line snapped by the rod, so it is too heavy for this line.",
];
const HELD_WORDS = "Your hook, your leader and your line all held.";
const NEXT_SWIRL = "Look again at the swirl in your notepad.";
const NEXT_SELLS = "Your notepad shows what broke. Murk sells what holds.";
const MURK_HOOK_HUNT =
  "Something out there grabs the bait and runs with it. There's a new hook on my shelf, so have a look.";

// Her answer to a cast released now in her water (the debug hook fishHerCast), with her roll fixed at u.
const herCast = (session, opts) => session.eval((o) => window.__gw.debug.fishHerCast(o), opts);
// On the water: fits the given depth, leader and hook, and puts on (or takes off, null) a lure.
const herRig = (session, rig) =>
  session.eval((r) => {
    const g = window.__gw,
      fitted = g.progression.loop.state().fitted;
    for (const slot of ["depth", "leader", "hook"]) r[slot] && (fitted[slot] = r[slot]);
    "lure" in r && (g.state.run.lure = r.lure);
  }, rig);

const huntOf = (session) => session.eval(() => window.__gw.progression.loop.state().hunt.mossmere);

// What the open notepad shows (the one that opened by itself, or the Journal's Notepad tab), or null.
const notepadShown = (session, where) =>
  session.eval((sel) => {
    const pad = document.querySelector(sel);
    if (!pad) return null;
    return {
      pages: [...pad.querySelectorAll(".gw-pad-tab")].map((b) => b.textContent.trim()),
      page: pad.querySelector(".gw-pad-page.gw-on")?.dataset.page ?? null,
      places: pad.querySelectorAll(".gw-pad-fig").length,
      drawn: [...pad.querySelectorAll(".gw-pad-fig[data-drawn]")].map((f) => f.dataset.sketch),
      blank: pad.querySelectorAll(".gw-pad-fig.gw-pad-blank").length,
      intro: pad.querySelector(".gw-pad-intro")?.textContent ?? null,
      next: pad.querySelector(".gw-pad-next em")?.textContent ?? null,
      words: [...pad.querySelectorAll(".gw-pad-cap")].map((c) => c.textContent),
    };
  }, where);

// Goes home and closes Murk's tally; returns the hunt lines the tally showed ("" for none) and what the notepad
// showed if it then opened by itself (closed with one press of its button), or null. `look` runs while it is open.
async function tallyAndPad(session, { look = null } = {}) {
  for (const homeBy = Date.now() + 60_000; !(await session.eval(() => window.__gw.game.goHome())); ) {
    check(Date.now() < homeBy, `the game will not go home; ${JSON.stringify(await session.state())}`);
    await session.closeGuides(3000);
    await session.pause(1000);
  }
  const soldVisible = () =>
    [...document.querySelectorAll("button")].some(
      (b) => b.textContent.trim() === "Sold" && b.getBoundingClientRect().width > 0,
    );
  await session.waitFor("Murk's tally", 90_000, soldVisible);
  await session.clickButton(/^Sold$/); // finishes the count
  await session.pause(2500);
  const hunt = await session.eval(
    () => document.querySelector(".gw-tally-hunt")?.textContent.replace(/\s+/g, " ").trim() ?? "",
  );
  for (const end = Date.now() + 60_000; Date.now() < end && (await session.eval(soldVisible)); )
    await session.clickButton(/^Sold$/), await session.pause(1500);
  // At the barge the notepad opens by itself if it has something new; guide cards are closed on the way.
  let pad = null;
  for (const end = Date.now() + 15_000; Date.now() < end; ) {
    pad = await notepadShown(session, '.gw-modal[data-modal="notepad"].gw-in .gw-pad');
    if (pad) break;
    // A guide card or Murk's box at the jetty comes first: one press each.
    await session.eval(
      (murkButton) =>
        (document.querySelector(".gw-m-guide .gw-guide-ok") || document.querySelector(murkButton))?.click(),
      MURK_BOX_BUTTON,
    );
    await session.pause(600);
  }
  if (pad) {
    if (look) await look();
    await session.eval(() => document.querySelector(".gw-pad-close").click());
    await session.pause(900);
    pad.closedByOnePress = !(await session.eval(
      () => !!document.querySelector('.gw-modal[data-modal="notepad"].gw-in'),
    ));
  }
  await session.closeGuides(4000);
  return { hunt, pad };
}

// Hob: the raft put near his rock on Mossbell Isle (the isle's middle is at -30, 14), or well away from it.
const nearHob = (session) => session.eval(() => window.__gw.player.teleport({ x: -30, z: 4 }, 0));
const awayFromHob = (session) => session.eval(() => window.__gw.player.teleport({ x: 0, z: 30 }, 0));
// Reads each of Hob's boxes and presses its button until he is done; [] if he says nothing within waitMs.
async function hearHob(session, waitMs = 20_000) {
  const lines = [];
  for (const end = Date.now() + waitMs; Date.now() < end; ) {
    const said = await session.eval(
      () => document.querySelector('.gw-modal[data-modal="hob"].gw-in .gw-hob-text')?.textContent ?? null,
    );
    if (said) {
      lines.push(said);
      await session.eval(() =>
        document.querySelector('.gw-modal[data-modal="hob"].gw-in .gw-hob-ok').click(),
      );
      await session.pause(600);
    } else if (lines.length) break;
    else await session.pause(500);
  }
  return lines;
}
// Sails away from Hob and back, so he may speak again.
async function passHobAgain(session, waitMs) {
  await awayFromHob(session);
  await session.pause(1500);
  await nearHob(session);
  return hearHob(session, waitMs);
}

// ---- her water: hidden until the theft, found by the boils, and remembered (mossmere-hunt-2.md section 4) -----
const TAKEN_FLOAT =
  "Taken! Something grabs your fish and pulls it under, float and all. Your line comes back empty.";
const SPARE_FLOAT = "You tie on a spare float.";
const CORK_LINE = "You drop a marker cork on the spot.";
const BELL_LINE = "An old harbour bell stands over the spot, cracked and silent.";
const BOIL_LINE =
  /^(Something big boils up on the water, (ahead of you|behind you|to your left|to your right)\.|Something huge boils up, right beside you\.)$/;
const TAKEN_WORDS =
  "Something took a fish off the line, right here. It happened just after the bell struck midnight.";
const TAKEN_SELF = "You found this spot yourself.";
const NEXT_BOILS = "After the bell, watch Hob's part for boils, and fish where they rise.";
const NEXT_SPOT = "Fish the marked spot after the bell, and watch your rig.";
const MURK_MIDNIGHT = "Try to be out in Hob's part of the mere when the old bell strikes midnight.";
const MURK_BOILS = "After the bell strikes, watch the water for boils, and cast right where they come up.";
const MURK_FOUND = "It took a fish right off your line? I've marked that spot on your chart for you.";

// mid-mossmere (four evenings played) with the tale told at evening 2 and Hob's map drawn on evening 3; her
// water not found. The float is fitted, with worms.
const withMap = (save) => {
  withLead(false)(save);
  save.meta.loop.hunt = {
    mossmere: {
      lineLesson: false,
      taleAt: 2,
      hobMet: 3,
      hobNight: 3,
      mapBy: "hob",
      sketches: { map: 3, taken: 0, lineup: 0, swirl: 0, back: 0 },
    },
  };
};

// What marks her water on the water now, with the raft put at (x, z): the mist bank, the harbour frame, the
// marker cork, the dark tone over her hole, and what a cast there is (its place and any mist).
const herWaterMarks = (session, at = HER_CENTRE) =>
  session.eval(async (at) => {
    const g = window.__gw;
    g.player.teleport(at, 0);
    for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
    const scene = g.render?.scene;
    let rim = null;
    scene?.traverse((o) => {
      const u = o.material?.uniforms?.uWcRim;
      if (u && rim === null) rim = u.value;
    });
    const banks = g.debug.loop.places()?.banks?.banks ?? [];
    const cast = g.debug.fishPoolRoll(3) ?? {};
    return {
      bank: banks.find((b) => b.id === "bell_pool") ?? null,
      frame: scene?.getObjectByName("Bell Pool oak frame")?.visible ?? null,
      cork: scene?.getObjectByName("Marker cork")?.visible ?? null,
      rim,
      castPlace: cast.place ?? null,
      castMist: cast.mist ?? null,
    };
  }, at);

// At home: the places the chart marks (its tap areas' data-place), then back to the barge.
// (A chart opened in the first moment can come up without its tap areas, a known fault: it is reopened.)
async function chartPlaces(session) {
  for (let tries = 0; ; tries++) {
    await session.waitFor("the Chart button", 10_000, () =>
      [...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Chart"),
    );
    await session.clickButton(/^Chart$/);
    try {
      await session.waitFor("the chart", 5_000, () => !!document.querySelector(".gw-chart-hit"));
      break;
    } catch (err) {
      if (tries >= 2) throw err;
      await backToJetty(session);
    }
  }
  await session.pause(600);
  const places = await session.eval(() => [
    ...new Set([...document.querySelectorAll(".gw-chart-hit[data-place]")].map((b) => b.dataset.place)),
  ]);
  await backToJetty(session);
  return places;
}

// Hooks an ordinary fish through the debug hooks and plays the fight out (as hookOnce), with the raft put so the
// debug cast's float lands close to `spot`. A calibration hook first (from `spot`, forced to get away, before
// `then` runs) measures where the debug cast lands from the raft; `then` (for example: into her time) runs
// before each real hook. A find on the hook (the cast's own snag roll) is let go and the hook tried again.
// Returns hookOnce's result and where the thief took it (null if it did not).
async function hookNear(session, speciesId, spot, outcome, then = async () => {}) {
  const settle = () => session.pause(1500);
  // Plays the fight on the hook to its end, letting go of anything that comes up on a card.
  const playOut = async () => {
    await session.eval(() => window.__gw.debug.fishPlayTo(0.995));
    for (const end = Date.now() + 90_000; ; ) {
      check(Date.now() < end, `the fight did not end; ${JSON.stringify(await session.state())}`);
      if (await session.clickButton(/^\d?Let go\b/)) await session.pause(800);
      const idle = await session.eval(
        () => window.__gw.fishing.state === "idle" && !window.__gw.ui.isBlocking?.(),
      );
      if (idle) break;
      await session.closeGuides(1000);
      await session.pause(500);
    }
  };
  await session.eval((s) => window.__gw.player.teleport(s, 0), spot);
  await settle();
  const offset = await session.eval((id) => {
    const g = window.__gw;
    g.debug.fishOutcome("lose");
    if (!g.debug.fishHook(id)) return null;
    const f = g.debug.fishing(),
      raft = g.player.position;
    return { dx: f.bob.x - raft.x, dz: f.bob.z - raft.z };
  }, speciesId);
  check(offset, `the calibration hook of ${speciesId} failed`);
  await playOut();
  await session.eval(
    ([s, o]) => window.__gw.player.teleport({ x: s.x - o.dx, z: s.z - o.dz }, 0),
    [spot, offset],
  );
  await settle();
  for (let tries = 0; tries < 4; tries++) {
    await then();
    const result = await hookOnce(session, speciesId, outcome);
    if (result.find) {
      await playOut();
      continue;
    }
    const thiefAt = await session.eval(() => window.__gw.debug.fishing().thiefAt);
    return { ...result, thiefAt, offset };
  }
  throw new Error(`a find came up on every hook of ${speciesId}`);
}

// ---- the bird at midnight (mossmere-hunt-2.md section 1; decisions.md "The midnight cutscene") --------------
const BIRD_LINE = "A bird went under, and it didn't come back up. This is when it feeds.";

// mid-mossmere with Hob's map drawn and her water found by the theft on `foundEvening` (the Bell Pool owned,
// revealed and already lifted, so no lift waits at the set-out). The record has no birdCutsceneSeen: an older save.
const withFound =
  (foundEvening, extra = {}) =>
  (save) => {
    withMap(save);
    const loop = save.meta.loop;
    Object.assign(loop.hunt.mossmere, {
      found: true,
      foundEvening,
      foundBy: "theft",
      foundAt: { x: -2, z: -12 },
      takenOn: "float",
      ...extra,
    });
    loop.hunt.mossmere.sketches.taken = foundEvening;
    for (const list of [loop.maps.places, loop.places.revealed, loop.lifted])
      list.includes("bell_pool") || list.push("bell_pool");
  };

// Records the bird at midnight's phases and the later nights' mark from now on (and every toast).
const listenForBirdScene = (session) =>
  session.eval(() => {
    window.__toasts = [];
    window.__scene = [];
    const g = window.__gw;
    g.bus.on("toast", (e) => window.__toasts.push(String(e?.text ?? "")));
    g.bus.on("hunt:birdScene", (e) => window.__scene.push(e.phase + (e.skipped ? ":skipped" : "")));
    g.bus.on("hunt:herTimeMark", () => window.__scene.push("mark"));
  });
const birdSceneSeen = (session) =>
  session.eval(() => ({
    phases: window.__scene.slice(),
    toasts: window.__toasts.slice(),
    playing: window.__gw.game.birdScene(),
    seen: window.__gw.progression.loop.state().hunt.mossmere.birdCutsceneSeen,
  }));
// Rings midnight on `evening` (its first stroke on time) and lets the night run to `until` s after dark.
async function strikeMidnight(session, evening, until = MIDNIGHT_AT + 5) {
  await atNight(session, MIDNIGHT_AT - 1, { evening });
  await atNight(session, MIDNIGHT_AT + 0.05);
  await atNight(session, until);
  await session.pause(2000);
}

// ---- the Leader and the Hook for ordinary fish (mossmere-gear-deeper.md, gear step 3a) ---------------------

const HOOK_LINE =
  "Carp like to grab the bait and run with it. There's a hook on my shelf now that sets itself, so have a look.";
const LEADERS_LINE =
  "So Hob gave you his old line end? I have leaders on my shelf now, so have a look at them.";
const WARY = ["likely_chub", "kissmark_trout", "rosefleck_trout", "milkeye_perch"];
const DELICATE = ["dusk_minnow", "lampsipper", "rainglass_darter"];
const LOSS_TEETH = "It bit through your line. Pike Wire stops sharp teeth like that.";
const LOSS_LIPS = "Its rough lips wore through your line. Chafe Gut won't wear through like that.";
const LOSS_RAN = "It ran before the hook was set. A Turnback Hook sets itself.";

// ---- Sporewood's Leader and Hook parts (sporewood-plan.md "Tackle") ----------------------------------------
const SPORE_PARTS = ["brass_trace", "mossthread_snood", "burl_hook"];
// Sporewood's shy fish (wary or delicate on both leaders), its toothy ones, its rough ones.
// The Drowned Greenhouse's words (src/game.js: Ca.maps.drowned_greenhouse, Ca.murk.firstSold, the piranha's record).
const GREENHOUSE_LINE = "Rows of old glasshouses lie half sunk here, with moss in the broken panes.";
const PIRANHA_HINT =
  "It bites only at dusk and at night, and only in the Drowned Greenhouse. Cut Strip and the Ember Minnow suit it best.";
const PIRANHA_LORE =
  "A deep, short piranha, grey above and red below. Its teeth are as sharp as broken glass.";
const MURK_PIRANHA =
  "That's a piranha from the old greenhouse, with teeth as sharp as glass. A Brass Trace will hold them, but thread won't.";
const SPORE_SHY = ["hushcap_koi", "falsesmile_barb", "netcloud_fry", "sleepspore_jelly"];
const SPORE_TOOTHY = ["sporebelly_puffer", "lostsea_mackerel", "mildew_angler", "festival_puffer"];
const SPORE_ROUGH = [
  "threadling_eel",
  "cindertail_catfish",
  "downcast_catfish",
  "velvet_ray",
  "nightbloom_carp",
  "harpstring_eel",
];
const TRACE_LINES = [
  "Fish with sharp teeth or rough lips, such as puffers and catfish, land more often.",
  "Shy fish, such as koi, barbs and fry, bite less often.",
];
const SNOOD_LINES = [
  "Shy fish, such as koi, barbs and fry, bite more often.",
  "Sharp teeth cut thread, so puffers and mackerel land less often.",
];
const BURL_LINES = [
  "Fish that grab and run, such as catfish, eels and koi, are always hooked clean.",
  "Quick nibblers, such as fry, barbs and puffers, are never hooked clean.",
];
const BURL_ARRIVAL =
  "The catfish here like to grab the bait and run with it. There's a hook on my shelf now that sets itself, so have a look.";
const TRACE_ARRIVAL =
  "A puffer's beak will cut right through your line. I have the Brass Trace on my shelf now, and it stops them.";
const SNOOD_ARRIVAL =
  "Shy fish are happy to come to soft thread. I have the Mossthread Snood on my shelf now, so have a look.";
// The snood with Burr's almanac, the trace being on the shelf already (Sporewood's hunt).
const SNOOD_ONLY_ARRIVAL =
  "So Burr showed you his almanac? I have the Mossthread Snood on my shelf now, so have a look.";
const SPORE_LOSS_TEETH = "It bit through your line. A Brass Trace stops sharp teeth like that.";
const SPORE_LOSS_LIPS = "Its rough lips wore through your line. A Brass Trace won't wear through like that.";
const SPORE_LOSS_RAN = "It ran before the hook was set. A Burl Hook sets itself.";
// Gives a Sporewood save rig parts as if bought, the Spore Moth for lure casts, and optionally fits parts.
const withSporeParts =
  (parts, fitted = {}) =>
  (save) => {
    const loop = save.meta.loop;
    loop.parts = [...new Set([...(loop.parts || ["cork_float", "plain_knot", "mere_hook"]), ...parts])];
    loop.lures = [...new Set([...(loop.lures || []), "spore_moth"])];
    loop.fitted = { ...loop.fitted, ...fitted };
  };
// Each kind's share of a roll on `leader` over its share on the Plain Knot, against an untagged kind's (`base`):
// what the leader does to how often it bites. Checks each against want(id); returns how many moved.
function leaderRatios(rolls, leader, base, want, label) {
  const plain = rolls.plain_knot.shares,
    on = rolls[leader].shares,
    ref = on[base] / plain[base];
  check(plain[base] > 0, `${label}: no ${base} to compare against`);
  let moved = 0;
  for (const id of Object.keys(plain).filter((id) => plain[id] > 0)) {
    check(on[id] > 0, `${label}: ${id} bites on the Plain Knot but not on ${leader}`);
    const ratio = on[id] / plain[id] / ref,
      expect = want(id);
    check(
      near(ratio, expect, 1e-6),
      `${label}: ${id} ${ratio.toFixed(4)} times as often, expected ${expect}`,
    );
    expect !== 1 && moved++;
  }
  check(moved > 0, `${label}: no tagged fish here, so this proves nothing`);
  return moved;
}

// Gives a save rig parts as if bought (on top of whatever the loader adds), the Feather Fly for lure casts, and
// optionally fits parts.
const withParts =
  (parts, fitted = {}) =>
  (save) => {
    const loop = save.meta.loop;
    loop.parts = [...new Set([...(loop.parts || ["cork_float"]), ...parts])];
    loop.lures = [...new Set([...(loop.lures || []), "feather_fly"])];
    loop.fitted = { ...loop.fitted, ...fitted };
  };

// One roll of the game's own odds for each leader in turn (fishPoolRoll), then the Plain Knot back on.
const rollLeaders = (session, leaders, roll = {}) =>
  session.eval(
    ([leaders, roll]) => {
      const loop = window.__gw.progression.loop,
        d = window.__gw.debug,
        out = {};
      for (const id of leaders) {
        loop.fitPart("leader", id);
        out[id] = d.fishPoolRoll(1, roll);
      }
      loop.fitPart("leader", "plain_knot");
      return out;
    },
    [leaders, roll],
  );

// Hooks a small fish of this kind (well inside the gear's limits) through the debug hooks, forces it to get away,
// plays the fight out and returns the fish:escaped event.
async function loseSmallFish(session, speciesId) {
  const ok = await session.eval((id) => {
    const g = window.__gw;
    window.__lost = null;
    window.__lostListen ||
      ((window.__lostListen = true),
      g.bus.on("fish:escaped", (e) => (window.__lost = JSON.parse(JSON.stringify(e)))));
    g.debug.fishOutcome("lose");
    const hooked = g.debug.fishHook(id, { z: -0.5 });
    hooked && g.debug.fishPlayTo(0.995);
    return hooked;
  }, speciesId);
  check(ok, `could not hook ${speciesId}: ${JSON.stringify(await session.state())}`);
  const end = Date.now() + 150_000;
  while (Date.now() < end) {
    const lost = await session.eval(() => window.__lost);
    if (lost) return await session.eval(() => (window.__gw.debug.fishOutcome(null), window.__lost));
    await session.clickButton(/^Got it$/);
    await session.pause(400);
  }
  throw new Error(`the ${speciesId} did not get away; ${JSON.stringify(await session.state())}`);
}

// A part's tray ("leader", "hook") on the rig picture: { chips: [{ key, on }], lines } or null when there is none.
const partRow = (session, kind) => rigTray(session, kind);

// ---- the line-up and the bite marks (mossmere-hunt-2.md section 3, sketch 3) ---------------------------------

const LINEUP = ["reedjaw_pike", "milkeye_perch", "kissmark_trout", "weeping_carp", "bridgechain_sturgeon"];
const MURK_LINEUP =
  "I can think of five fish here that are big enough to pull a rod in. Catch each of them, and see which one it might be.";
const LINEUP_HEAD = "These five fish are big enough to pull a rod in.";
const LINEUP_FRAME = "It isn't any of these, so far.";
const LINEUP_NONE = "It's none of them. Nobody here has ever caught it.";
const STURGEON_WHY = "It is long, but its mouth is a small tube for snails.";
const PIKE_WHY = "Its teeth cut a line clean. Hob's line was worn, not cut.";
const RING_LINE =
  "This fish has a wide ring of fine scrapes, and no tooth holes. Something big had it in a soft, rough mouth.";
const PIKE_CARD = "Look at its teeth. They leave two rows of small cuts.";
const CUTS_OPEN = "Something leaves two rows of small cuts.";
const CUTS_MATCH = "A pike's teeth leave two rows of small cuts.";
const RING_OPEN = "Something else leaves a wide ring of fine scrapes.";
const KISS_PLAIN = "It is big, but its mouth could not take a bird.";
const KISS_RINGED = "It has the ring of scrapes on it. Something had it, and let go.";
const HOOK_HUNT_LINE =
  "Something out there grabs the bait and runs with it. There's a new hook on my shelf, so have a look.";

// withMap, with sketch 3 drawn at the tally of evening 3 as the game draws it: the fish already caught crossed
// out, and the Kissmark's ring with it. `forget` takes kinds out of the Journal first, so their first catch is
// still to come.
const withLineup =
  (forget = []) =>
  (save) => {
    withMap(save);
    const journal = save.meta.journal || {};
    for (const id of forget) delete journal[id];
    const h = save.meta.loop.hunt.mossmere;
    h.sketches.lineup = 3;
    h.crossed = Object.fromEntries(LINEUP.filter((id) => journal[id]?.caught > 0).map((id) => [id, 3]));
    // A Kissmark crossed out from the Journal carried no ring: about one in four does, and that one is noted
    // when it is landed.
    h.marks = { cuts: 0, holes: 0, ring: 0 };
    h.ringed = [];
  };

// What a notepad element shows on its line-up page: the head line, each fish's row (crossed out or not, its words,
// how many red strokes), the empty frame's line, and the marks strip.
const lineupIn = (session, where) =>
  session.eval((sel) => {
    const pad = document.querySelector(sel);
    if (!pad) return null;
    const rows = [...pad.querySelectorAll(".gw-pad-lu-row")];
    return {
      head: pad.querySelector(".gw-pad-lu-head")?.textContent ?? null,
      rows: rows
        .filter((r) => r.dataset.fish !== "?")
        .map((r) => ({
          fish: r.dataset.fish,
          out: r.classList.contains("gw-out"),
          why: r.querySelector(".gw-pad-why")?.textContent ?? "",
          reds: r.querySelectorAll(".pl.r").length,
        })),
      frame: rows.find((r) => r.dataset.fish === "?")?.querySelector(".gw-pad-why")?.textContent ?? null,
      marks: [...pad.querySelectorAll(".gw-pad-mark")].map((m) => ({
        mark: m.dataset.mark,
        words: m.textContent.trim(),
      })),
    };
  }, where);

// The line-up as the Journal's Notepad tab shows it.
async function lineupInJournal(session) {
  await session.eval(() => window.__gw.ui.openJournal({ tab: "notepad" }));
  await session.waitFor("the notepad tab", 10_000, () => !!document.querySelector(".gw-journal-pad .gw-pad"));
  const shown = await lineupIn(session, ".gw-journal-pad .gw-pad");
  await session.eval(() => window.__gw.ui.closeAll());
  await session.pause(600);
  return shown;
}

// Lands a fish through the debug hook and reads its catch card before keeping it: the line under the picture and
// the ink mark drawn on it (its class), or null for each.
async function catchAndReadCard(session, speciesId) {
  const ok = await session.eval((id) => window.__gw.debug.instantCatch(id), speciesId);
  check(ok, `instantCatch(${speciesId}) refused`);
  let card = null;
  for (const end = Date.now() + 30_000; Date.now() < end && !card; ) {
    await session.pause(400);
    if (await session.clickButton(/^Got it$/)) continue;
    card = await session.eval(() => {
      const keep = [...document.querySelectorAll("button")].some(
        (b) => /^\d?Keep\b/.test(b.textContent.trim()) && b.getBoundingClientRect().width > 0,
      );
      return keep
        ? {
            line: document.querySelector(".gw-cc-markline")?.textContent ?? null,
            ink: document.querySelector(".gw-cc-art .gw-cc-mark")?.getAttribute("class") ?? null,
          }
        : null;
    });
  }
  check(card, `no catch card for ${speciesId}; ${JSON.stringify(await session.state())}`);
  await session.clickButton(/^\d?Keep\b/);
  await session.pause(600);
  await session.closeGuides(8000);
  return card;
}

// ---- the end of the hunt: measure and release, the bounty, Hob's Lamp, Hob's rod, Sporewood opens ----------
const MEASURED = [
  "So that's the thief. She's a great wels catfish, the biggest fish in Mossmere.",
  "An old brass bell is grown into her head. A scrap of old line is still wound round it.",
];
const RELEASE_LINE = "You let her go. She sinks back down to her hole, slow and easy.";
const MURK_LANDED = "You landed the thief at last! Sit down, and I'll count this one twice.";
const MURK_LAMP = "Hob rowed over with this for you. He says you've earned it, and it's yours to keep now.";
const LAMP_LINE =
  "Hob lit it on his rock every night for forty years. New kinds of fish bite more often while it hangs on your raft. It goes with you to every lake.";
const ROD_LINES = [
  "Your hook catches on something heavy. It's an old rod, green with weed, and its bell is gone.",
  "Take it to Hob on Mossbell Isle.",
];
const HOB_LANDED = "A bell, on its head? Well, now, I had a bell just like that once.";
const HOB_ROD_BACK = "My rod, after all these years! And she's got my old bell, so she can keep it.";
const PAD_SOLVED = "You solved it. It was never the gloom. It was her.";
const NEXT_ROD = "Take it to Hob on Mossbell Isle.";
const RING_LANDED = "She leaves the wide ring of scrapes.";
const FRAME_LANDED = "It was her all along.";
const LAMP = "hobs_lamp";

// legend-sold as if she had never been landed: her sale and her catch record taken out. The Bell Pool stays
// owned, so her water is found, and the hunt is not over.
const unsold =
  (more = null) =>
  (save) => {
    save.meta.loop.legends.belled_matriarch = 0;
    delete save.meta.journal.belled_matriarch;
    if (save.meta.loop.prints) delete save.meta.loop.prints.belled_matriarch;
    more?.(save);
  };

// Takes Hob's Lamp away again (an older save that sold her is given it on loading), so that scenarios which
// compare bite rolls with the build before the lamp roll the same.
const dropLamp = (session) =>
  session.eval(() => {
    window.__gw.progression.loop.state().relics.length = 0;
  });

// The tally as the player sees it: goes home, finishes the count, and returns the hunt block's and the gift
// block's words, then closes the tally and anything that opens after it (the notepad included). With `hear`,
// it also returns the pages Murk's box speaks over the card (murk) and the order of the two blocks (order).
async function tallyWords(session, { hear = false } = {}) {
  for (const homeBy = Date.now() + 60_000; !(await session.eval(() => window.__gw.game.goHome())); ) {
    check(Date.now() < homeBy, `the game will not go home; ${JSON.stringify(await session.state())}`);
    await session.closeGuides(3000);
    await session.pause(1000);
  }
  const soldVisible = () =>
    [...document.querySelectorAll("button")].some(
      (b) => b.textContent.trim() === "Sold" && b.getBoundingClientRect().width > 0,
    );
  await session.waitFor("Murk's tally", 90_000, soldVisible);
  await session.clickButton(/^Sold$/);
  const murk = hear ? (await hearMurk(session)).map((p) => p.text) : null;
  await session.pause(2500);
  const shown = await session.eval(() => {
    const text = (sel) => document.querySelector(sel)?.textContent.replace(/\s+/g, " ").trim() ?? "";
    return {
      hunt: text(".gw-tally-hunt"),
      gift: text(".gw-tally-gift"),
      rows: [...document.querySelectorAll(".gw-trow")].map((r) => r.textContent.replace(/\s+/g, " ").trim()),
      order: [...document.querySelectorAll(".gw-tally-hunt, .gw-tally-gift")].map((el) =>
        el.classList.contains("gw-tally-hunt") ? "hunt" : "gift",
      ),
    };
  });
  if (murk) shown.murk = murk;
  for (const end = Date.now() + 60_000; Date.now() < end && (await session.eval(soldVisible)); )
    await session.clickButton(/^Sold$/), await session.pause(1500);
  for (let i = 0; i < 8; i++) {
    await session.eval(() =>
      document.querySelector('.gw-modal[data-modal="notepad"].gw-in .gw-pad-close')?.click(),
    );
    await session.closeGuides(1000);
    await session.pause(500);
  }
  return shown;
}

// Whether Hob's Lamp stands on the raft (its 3D object, by name) and whether his rock still shows it.
const lampsInWorld = (session) =>
  session.eval(() => {
    const g = window.__gw,
      scene = g.render?.scene;
    let raft = null,
      rock = null;
    scene?.traverse((o) => {
      o.name === "relic:hobsLamp" && (raft = o.visible);
      o.name === "Hob's lamp" && (rock = o.visible);
    });
    return { raft, rock, lit: g.progression.loop.hobLampLit(), here: g.progression.loop.hobHere() };
  });

// ---- practice orders on Murk's Order Board ----------------------------------------------------------------

// The parts that post practice orders, and the designer's table (mossmere-review-addendum.md section 3): the part,
// one of its fish, and Murk's line for it.
const PRACTICE_PARTS = ["minnow_tin", "sounding_lead", "turnback_hook", "chafe_gut"];
const PRACTICE_TABLE = [
  ["minnow_tin", "mossback_perch", "Could you bring me a Mossback Perch, taken on a live minnow, please?"],
  ["minnow_tin", "milkeye_perch", "Could you bring me a Milkeye Perch, taken on a live minnow, please?"],
  ["sounding_lead", "rustfin_sucker", "Could you bring me a Rustfin Sucker, caught on the bottom, please?"],
  [
    "sounding_lead",
    "bridgechain_sturgeon",
    "Could you bring me a Bridgechain Sturgeon, caught on the bottom, please?",
  ],
  [
    "turnback_hook",
    "weeping_carp",
    "Could you bring me a Weeping Carp, caught on the Turnback Hook, please?",
  ],
  ["chafe_gut", "overbold_bass", "Could you bring me an Overbold Bass, caught on Chafe Gut, please?"],
];
// The practice order for the Turnback Hook, as the board keeps it.
const PRACTICE_CARP = {
  id: "ord_practice_carp",
  speciesId: "weeping_carp",
  kind: "rig",
  n: 1,
  have: 0,
  part: "turnback_hook",
  rig: { hook: "turnback_hook" },
  said: true,
};
// A hash (FNV-1a) of the 40 seeded refills of a two-order board from mid-mossmere.json (practiceKit's rng, seed
// 12345), drawn by the build before practice orders (commit 41aa04a).
const BOARD_BEFORE = "9de5392b";

// Puts window.__practice in the page: a seeded rng, a copy of the loaded loop with a board and parts as asked,
// and the board's own refill (the game's Uy) for a water.
const practiceKit = (session) =>
  session.eval(() => {
    const g = window.__gw,
      D = g.data,
      base = JSON.parse(JSON.stringify(g.progression.loop.state()));
    window.__practice = {
      D,
      rng(seed) {
        return () => {
          seed = (seed + 0x6d2b79f5) | 0;
          let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
      },
      hash(text) {
        let h = 2166136261;
        for (const c of text) (h ^= c.charCodeAt(0)), (h = Math.imul(h, 16777619) >>> 0);
        return h.toString(16);
      },
      loop({ board = 1, parts = [], ready = parts, filled = [], places = null } = {}) {
        const l = JSON.parse(JSON.stringify(base));
        l.home.orders = board;
        l.parts = [...new Set([...l.parts, ...parts])];
        l.practice = { ready: [...ready], filled: [...filled] };
        l.orders = [];
        places && (l.maps.places = [...places]);
        return l;
      },
      refill(l, rng, water = "mossmere") {
        return D.refillOrders(D, l, { listFor: D.orderList, water, rng });
      },
    };
  });

// ---- each lake's own kit and purse (mossmere-gear-deeper.md B4 "Each lake's own kit and purse") ----------
// The live fields that are the kit of the lake the barge is in.
const KIT_KEYS = [
  "clams",
  "tackle",
  "fit",
  "holdSlots",
  "raft",
  "carry",
  "parts",
  "rigs",
  "activeRig",
  "fitted",
];
// The live kit, the stored kits, bait and the gear pointer, as plain data.
const kitNow = (session) =>
  session.eval((keys) => {
    const s = window.__gw.progression.loop.state(),
      kit = {};
    for (const k of keys) kit[k] = s[k];
    return JSON.parse(
      JSON.stringify({ kit, kits: s.kits, bait: s.bait, gearWater: s.gearWater, water: s.barge.water }),
    );
  }, KIT_KEYS);
// The state change of a tow, as the tow controller makes it (towBarge), without the animation.
const towKit = (session, water) => session.eval((w) => window.__gw.progression.loop.towBarge(w), water);
// Murk's Tackle and Raft tabs as id, price, which lake's piece and whether owned, and the fitted tackle's Grip
// and cast as the Sheet shows them (holdOf).
const shelfAndGrip = (session) =>
  session.eval(() => {
    const loop = window.__gw.progression.loop;
    return {
      items: loop
        .shelf()
        .tabs.filter((t) => t.id === "tackle" || t.id === "raft")
        .flatMap((t) =>
          t.items.map((i) => `${i.id}:${i.price}:${i.itemId ?? "-"}:${i.bought ? "owned" : "sale"}`),
        ),
      grip: loop.holdOf(),
    };
  });
// A Mossmere kit with something in every field: rod, line and reel tiers, a creel, oars, the lead and Pike Wire
// on Rig 1 with Rig 2 in use, and clams.
async function fillMossmereKit(session) {
  await buyAtHome(session, ["rod:1", "line:1", "reel:1", "hold:4", "oars:1"]);
  await session.eval(() => window.__gw.progression.loop.useRig(1));
}
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const NEW_GAME_PARTS = ["cork_float", "plain_knot", "mere_hook"];

// ---- the rig picture on Taper's Sheet and in Murk's Tackle tab ------------------------------------------------

// Opens the Sheet's Tackle page (as the rack does) or Murk's Tackle tab, and returns what its rig picture shows:
// the parts' nodes, the tabs, whether old plates or a hook row are left, and whether the picture says it is busy.
const RIG_HOST = { sheet: ".gw-sh-sec--tackle .gw-rig-host", shop: ".gw-mb-page--rig .gw-rig-host" };
async function openRigHost(session, where) {
  await session.eval(
    (w) =>
      w === "sheet"
        ? window.__gw.ui.openSheet({ from: "rack", section: "tackle" })
        : window.__gw.ui.loop.openShelf({ tab: "tackle" }),
    where,
  );
  await session.waitFor(
    `the rig picture (${where})`,
    15_000,
    (sel) => !!document.querySelector(sel),
    RIG_HOST[where],
  );
  await session.pause(500);
  return rigHostShown(session, where);
}
const rigHostShown = (session, where) =>
  session.eval((sel) => {
    const host = document.querySelector(sel);
    return host
      ? {
          nodes: [...host.querySelectorAll(".gw-rig-node")].map((b) => `${b.dataset.part}:${b.dataset.key}`),
          tabs: host.querySelectorAll(".gw-rig-tab").length,
          busy: host.classList.contains("gw-ts-busy"),
          tray: host.querySelector(".gw-rig-tray")?.dataset.part ?? null,
          plates: document.querySelectorAll(".gw-sh-sec--tackle .gw-sh-plate:not([data-plate^=note])").length,
          hookRow: !!document.querySelector(".gw-sh-sec--tackle .gw-sh-hookrow"),
        }
      : null;
  }, RIG_HOST[where]);
// Presses a part's node and returns its tray: each option's key or shelf id, whether it is pressed, its text and
// its price (a shelf piece), and the tray's notes.
async function rigHostTray(session, where, part) {
  await session.eval(
    ([sel, p]) => document.querySelector(`${sel} .gw-rig-node[data-part="${p}"]`)?.click(),
    [RIG_HOST[where], part],
  );
  await session.pause(700);
  return session.eval((sel) => {
    const tray = document.querySelector(`${sel} .gw-rig-tray`);
    if (!tray) return null;
    return {
      part: tray.dataset.part,
      owned: [...tray.querySelectorAll(".gw-rig-opt[data-owned=true]")].map((o) => ({
        key: o.dataset.key,
        on: o.getAttribute("aria-pressed") === "true",
        tag: o.querySelector(".gw-rig-owned")?.textContent ?? "",
        text: o.textContent.replace(/\s+/g, " ").trim(),
      })),
      shop: [...tray.querySelectorAll(".gw-rig-shop")].map((o) => ({
        id: o.dataset.buy,
        button: o.tagName === "BUTTON",
        price: Number((o.querySelector(".gw-rig-price")?.textContent || "").replace(/\D/g, "")),
        text: o.textContent.replace(/\s+/g, " ").trim(),
      })),
      notes: [...tray.querySelectorAll(".gw-rig-note")].map((n) => n.textContent.trim()),
    };
  }, RIG_HOST[where]);
}
const rigHostPress = (session, where, selector) =>
  session.eval(
    ([sel, s]) => {
      const el = document.querySelector(`${sel} .gw-rig-tray ${s}`);
      el?.click();
      return !!el;
    },
    [RIG_HOST[where], selector],
  );
const rigHostBack = (session, where) =>
  session.eval((sel) => document.querySelector(`${sel} .gw-rig-tray .gw-rig-back`)?.click(), RIG_HOST[where]);
const RIG_PARTS_SAVE = (save) => {
  withParts([])(save);
  // Every Leader and Hook part on Murk's shelf, and clams for them.
  save.meta.loop.arrivals = {
    seq: 3,
    beats: { turnback_hook: 1, pike_wire: 2, chafe_gut: 2 },
    shelved: ["turnback_hook", "pike_wire", "chafe_gut"],
  };
};

// ---- Murk's speech box: the box Hob talks in, at the tally and at the jetty --------------------------------
const MURK_BOX = '.gw-modal.gw-in[data-modal="murktalk"]';
const FIT_LINE = "To fit it, press the float on the Tackle screen.";
// From now until the page is left, notes every box that is ever on screen together with Murk's: a guide box,
// Hob's box or the notepad. murkSharedWith() reads the list.
const watchMurkAlone = (session) =>
  session.eval(() => {
    window.__murkShared = [];
    const on = (id) => !!document.querySelector(`.gw-modal.gw-in[data-modal="${id}"]`);
    setInterval(() => {
      if (!on("murktalk")) return;
      for (const id of ["guide", "hob", "notepad"])
        if (on(id) && !window.__murkShared.includes(id)) window.__murkShared.push(id);
    }, 40);
  });
const murkSharedWith = (session) => session.eval(() => window.__murkShared ?? null);
const murkBoxUp = (session) => session.eval((sel) => !!document.querySelector(sel), MURK_BOX);
// Waits for Murk's box, then reads each page and goes on until he is done. The first page is turned with the
// Escape key when `escapeFirst` (it must go on a page, never end the talk). Each page: { tag, text, button,
// tally } (tally: his card is open under the box).
async function hearMurk(session, { waitMs = 30_000, escapeFirst = false } = {}) {
  await session.waitFor("Murk's box", waitMs, (sel) => !!document.querySelector(sel), MURK_BOX);
  const pages = [];
  for (let i = 0; i < 12; i++) {
    const page = await session.eval((sel) => {
      const box = document.querySelector(sel);
      return box
        ? {
            tag: box.querySelector(".gw-speech-tag").textContent.trim(),
            text: box.querySelector(".gw-murk-text").textContent,
            button: box.querySelector(".gw-murk-ok").textContent.trim(),
            tally: !!document.querySelector('.gw-modal.gw-in[data-modal="tally"]'),
          }
        : null;
    }, MURK_BOX);
    if (!page) break;
    pages.push(page);
    if (escapeFirst && pages.length === 1) await session.page.keyboard.press("Escape");
    else await session.eval((sel) => document.querySelector(`${sel} .gw-murk-ok`).click(), MURK_BOX);
    await session.pause(700);
  }
  return pages;
}
// Saves, reloads the page and presses Continue: back at home as a player coming back to the game.
async function reloadToHome(session) {
  await session.eval(() => window.__gw.game.save());
  // A reloaded file page is sometimes handed an older copy of localStorage (the browser's fault, not the game's),
  // so the save just written is put back before the game boots.
  const saved = await session.saved();
  await session.context.addInitScript(([key, value]) => localStorage.setItem(key, value), [SAVE_KEY, saved]);
  await session.page.reload({ waitUntil: "domcontentloaded" });
  await session.boot();
  await session.clickButton(/^Continue$/);
  await session.waitFor("home", 60_000, () => window.__gw.flow === "home");
}

// ---- a controller alone, and a screen of another refresh rate (the Lenovo Legion Go and Go S) -----------------

// A standard-mapping gamepad (the Xbox layout) behind navigator.getGamepads, as the browser shows one once it is
// used. window.__padConnect() plugs it in and fires gamepadconnected; __padSet(button, down) presses a button by
// the standard mapping's number (PAD) and __padAxes([lx, ly, rx, ry]) moves the sticks.
const GAMEPAD_INIT = () => {
  const buttons = Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 }));
  const pad = {
    id: "Xbox 360 Controller (XInput STANDARD GAMEPAD)",
    index: 0,
    connected: true,
    mapping: "standard",
    timestamp: 0,
    axes: [0, 0, 0, 0],
    buttons,
    vibrationActuator: { type: "dual-rumble", playEffect: () => Promise.resolve("complete") },
  };
  let on = false;
  Object.defineProperty(Navigator.prototype, "getGamepads", {
    configurable: true,
    value: () => (on ? [pad, null, null, null] : [null, null, null, null]),
  });
  window.__padConnect = () => {
    on = true;
    pad.timestamp = performance.now();
    const e = new Event("gamepadconnected");
    e.gamepad = pad;
    window.dispatchEvent(e);
  };
  window.__padSet = (i, down) => {
    Object.assign(buttons[i], { pressed: !!down, touched: !!down, value: down ? 1 : 0 });
    pad.timestamp = performance.now();
  };
  window.__padAxes = (a) => {
    pad.axes = a.slice();
    pad.timestamp = performance.now();
  };
};
const PAD = { A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, START: 9, UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 };

const gameFrame = (session) => session.eval(() => window.__gw.time.frame);
async function waitFrames(session, n) {
  const until = (await gameFrame(session)) + n;
  for (const end = Date.now() + 120_000 * SLOW; Date.now() < end; await session.pause(20))
    if ((await gameFrame(session)) >= until) return;
  throw new Error(`${n} frames did not pass`);
}

// One press of a controller button: down for two frames (the game reads the pad once a frame), then up for two.
async function padPress(session, name, frames = 2) {
  await session.eval((i) => window.__padSet(i, true), PAD[name]);
  await waitFrames(session, frames);
  await session.eval((i) => window.__padSet(i, false), PAD[name]);
  await waitFrames(session, 2);
}

// What a controller player sees: the screen on top, the focused control and whether it is drawn on screen, the
// A and B glyphs shown, the sound card, and the sound's state.
const padView = (session) =>
  session.eval(() => {
    const g = window.__gw;
    const open = [...document.querySelectorAll(".gw-modal-layer > .gw-modal")].filter(
      (m) => !m.classList.contains("gw-out") && !m.dataset.held,
    );
    const f = document.querySelector(".gw-padfocus");
    const r = f?.getBoundingClientRect();
    return {
      flow: g.flow,
      fishing: g.fishing?.state ?? null,
      top: open.at(-1)?.dataset.modal ?? null,
      mode: g.debug.pad?.()?.mode ?? null,
      focus: f
        ? (f.getAttribute("aria-label") || f.textContent).trim().replace(/\s+/g, " ").slice(0, 40)
        : null,
      focusShown: !!r && r.width > 1 && r.height > 1 && r.bottom > 0 && r.top < innerHeight,
      glyphs: [...document.querySelectorAll(".gw-padg.gw-on")].map((c) => c.textContent),
      hush: !!document.querySelector(".gw-hush:not(.gw-out)"),
      sound: g.debug.audio?.()?.state ?? null,
      tab: [...(open.at(-1)?.querySelectorAll("[role=tab][aria-selected=true]") ?? [])]
        .map((t) => t.textContent.trim())
        .join(","),
    };
  });

// The page's clock for a test of real time: performance.now, Date.now, the timers and requestAnimationFrame all
// follow one clock, and the screen refreshes `hz` times a second of it however long a frame really takes here.
// Frames come as fast as the machine allows, so the game sees a perfect display at that rate.
const VIRTUAL_CLOCK = (hz) => {
  const step = 1000 / hz;
  const realTimeout = window.setTimeout.bind(window);
  const dateBase = Date.now() - performance.now();
  let now = performance.now();
  let nextId = 1;
  const timers = new Map();
  let frames = [];
  performance.now = () => now;
  Date.now = () => Math.floor(dateBase + now);
  window.setTimeout = (fn, ms = 0, ...args) => {
    timers.set(nextId, { due: now + Math.max(0, Number(ms) || 0), fn, args, every: 0 });
    return nextId++;
  };
  window.setInterval = (fn, ms = 0, ...args) => {
    const every = Math.max(1, Number(ms) || 0);
    timers.set(nextId, { due: now + every, fn, args, every });
    return nextId++;
  };
  window.clearTimeout = window.clearInterval = (id) => timers.delete(id);
  window.requestAnimationFrame = (cb) => (frames.push({ id: nextId, cb }), nextId++);
  window.cancelAnimationFrame = (id) => (frames = frames.filter((f) => f.id !== id));
  window.requestIdleCallback = (cb) =>
    window.setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 5 }), 1);
  window.cancelIdleCallback = (id) => timers.delete(id);
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    const target = now + step;
    for (let guard = 0; guard < 10000; guard++) {
      let next = null;
      for (const entry of timers)
        if (entry[1].due <= target && (!next || entry[1].due < next[1].due)) next = entry;
      if (!next) break;
      const [id, t] = next;
      now = Math.max(now, t.due);
      t.every ? (t.due += t.every) : timers.delete(id);
      try {
        t.fn(...t.args);
      } catch (e) {
        console.error(e);
      }
    }
    now = target;
    const due = frames;
    frames = [];
    for (const f of due)
      try {
        f.cb(now);
      } catch (e) {
        console.error(e);
      }
    window.__onFrame?.(now);
    realTimeout(() => channel.port2.postMessage(0), 0);
  };
  channel.port2.postMessage(0);
};

// On the water from mid-Mossmere, with the page on VIRTUAL_CLOCK: how long things take in the page's real time,
// counted only while nothing holds the game (a card, a guide box, the pause), so the moments a test takes to press
// a box away do not count. Returns { hz, dusk, window, fight, landing, sail } in milliseconds (sail in m/s).
async function timeRealPlay(session) {
  await session.eval(() => (window.__gw.render.render = () => {})); // the CPU-drawn picture only slows the test
  await session.sail();
  await session.eval(() => {
    const g = window.__gw;
    const rec = (window.__real = {
      states: [],
      phases: [],
      raft: [],
      free: 0,
      first: performance.now(),
      last: performance.now(),
      frames: 0,
    });
    let state = null;
    g.bus.on("phase:change", (e) => rec.phases.push([rec.free, e?.phase ?? null]));
    window.__onFrame = (t) => {
      const held = g.ui.isBlocking?.() === true || g.paused || g.flow !== "playing";
      held || (rec.free += t - rec.last);
      (rec.last = t), rec.frames++;
      g.fishing.state !== state && rec.states.push([rec.free, (state = g.fishing.state)]);
      rec.raftOn && rec.raft.push([rec.free, g.player.position.x, g.player.position.z]);
    };
  });
  const free = () => session.eval(() => window.__real.free);
  const waitFree = async (ms) => {
    const until = (await free()) + ms;
    for (const end = Date.now() + 240_000 * SLOW; (await free()) < until; await session.pause(40))
      if (Date.now() > end) throw new Error(`${ms} ms of play did not pass`);
  };
  const waitState = async (ok, what) => {
    for (const end = Date.now() + 240_000 * SLOW; ; await session.pause(30)) {
      if (ok(await session.eval(() => window.__gw.fishing.state))) return;
      if (Date.now() > end) throw new Error(`no ${what}; ${JSON.stringify(await session.state())}`);
      if (await session.eval(() => window.__gw.ui.isBlocking?.() === true))
        await session.clickButton(/^(Got it|Next)$/);
    }
  };
  const out = {};
  // The dusk: one whole part of the evening, between two changes of the light, with nothing pressed.
  for (const end = Date.now() + 600_000 * SLOW; ; await session.pause(500)) {
    const phases = await session.eval(() => window.__real.phases.slice());
    if (phases.length >= 2) {
      out.dusk = phases[1][0] - phases[0][0];
      break;
    }
    if (Date.now() > end) throw new Error(`the light did not change twice: ${JSON.stringify(phases)}`);
  }
  // The strike window: a bite left alone, from the float going under until the fish is gone.
  await session.eval(() => {
    window.__gw.debug.fishSeed(7);
    window.__real.states.length = 0;
    window.__gw.debug.forceBite("mossback_perch");
  });
  await waitState((st) => st === "bite", "bite");
  await waitState((st) => st !== "bite", "end of the bite");
  const states = await session.eval(() => window.__real.states.slice());
  const bite = states.findIndex((s) => s[1] === "bite");
  out.window = states[bite + 1][0] - states[bite][0];
  await session.closeGuides(3000);
  // A fight: the same fish, seed and outcome; from the hook to the landing, and the landing to the card.
  await session.eval(() => {
    const g = window.__gw;
    g.debug.fishSeed(11);
    g.debug.fishOutcome("land");
    window.__real.states.length = 0;
    g.debug.fishHook("mossback_perch", { z: 1 });
  });
  await waitState((st) => !["reeling", "landing", "hooked"].includes(st), "end of the fight");
  const fight = await session.eval(() => window.__real.states.slice());
  const at = (name) => fight.find((s) => s[1] === name)?.[0];
  out.fight = at("landing") - (at("reeling") ?? 0);
  out.landing = fight.find((s, i) => i > 0 && !["reeling", "landing"].includes(s[1]))[0] - at("landing");
  for (let i = 0; i < 30 && !(await session.clickButton(/^\d?Let go\b/)); i++) {
    await session.clickButton(/^Got it$/);
    await session.pause(300);
  }
  await session.closeGuides(4000);
  // Sailing: the left stick held forward; the raft's speed over the last two of three seconds.
  await session.eval(() => {
    window.__padConnect();
    window.__real.raftOn = true;
    window.__padAxes([0, -1, 0, 0]);
  });
  await waitFree(3000);
  const raft = await session.eval(() => {
    window.__padAxes([0, 0, 0, 0]);
    window.__real.raftOn = false;
    return window.__real.raft.slice();
  });
  const span = raft.filter((r) => r[0] >= raft.at(-1)[0] - 2000);
  let metres = 0;
  for (let i = 1; i < span.length; i++)
    metres += Math.hypot(span[i][1] - span[i - 1][1], span[i][2] - span[i - 1][2]);
  out.sail = (metres / (span.at(-1)[0] - span[0][0])) * 1000;
  out.hz = await session.eval(
    () => (window.__real.frames / (window.__real.last - window.__real.first)) * 1000,
  );
  return out;
}

// ---- Sporewood's hunt (sporewood-plan.md, its fourteen beats; hunt-per-lake.md) ---------------------------------
// Its words are read from the page's own table (TEXT_LOOP.hunts.sporewood) where a scenario checks many; the tale's
// lines are written out here as well, so a change to them shows.
const SW_TALE =
  "Burr kept the seeds of the old gardens. He planted his best on a mossy islet in the pools. By morning, the islet had gone.";
const SW_TALE_MURK =
  "It still turns up now and then, but never in the same place twice. They call it the wandering island. Burr lives at the old glasshouses, so sail over and ask him.";
const SW_BURR_FIRST = [
  "Good evening to you. I'm Burr, and a long time ago I kept the seeds for the old gardens.",
  "I planted my best seeds on a little islet of moss out there. By morning it had gone, seeds and all.",
  "I've seen it since, here and there, but never in the same place twice.",
  "Here, take this page of my almanac. It always turns up where the spores gather, at the seedfall.",
];
const SW_NEXT_BURR = "Burr's lamp is lit at the old glasshouses from dusk. Sail close to talk to him.";
// The door of the Drowned Greenhouse (Burr waits beside it), and a point in its aisle within his reach.
const GH_DOOR = { x: 52, z: -31.3 };
const NEAR_BURR = { x: 52, z: -25.5 };
const AWAY_FROM_BURR = { x: 40, z: 10 };
// Her name and kind, which nothing may show before she is landed.
const SW_HER_WORDS = /Meadowback|\bpacu\b|Drifting Grove/i;
const swWords = (session) => session.eval(() => window.__gw.data.TEXT_LOOP.hunts.sporewood);
const swHunt = (session) =>
  session.eval(() => JSON.parse(JSON.stringify(window.__gw.progression.loop.state().hunt.sporewood ?? null)));

// A Sporewood save (sporewood-crossed) with Murk's two gifts, `lake` evenings played in Sporewood (the next trip is
// the lake's evening lake + 1), the given parts owned and on the shelf, the line tier, and a hunt record (the game
// fills in what it leaves out). The Drift Float is fitted unless `fit` is false.
const withSporeHunt =
  ({ lake = 1, record = null, parts = [], shelved = [], line = null, fit = true } = {}) =>
  (save) => {
    withDriftFloat(fit)(save);
    const loop = save.meta.loop;
    loop.eveningsAt = { ...loop.eveningsAt, sporewood: lake };
    loop.evenings = (loop.eveningsAt.mossmere || 0) + lake;
    loop.parts = [...new Set([...loop.parts, ...parts])];
    const arrivals = loop.arrivals && typeof loop.arrivals == "object" ? loop.arrivals : {};
    loop.arrivals = {
      ...arrivals,
      beats: { ...(arrivals.beats || {}) },
      shelved: [...new Set([...(arrivals.shelved || []), ...shelved])],
    };
    line != null && (loop.tackle = { ...loop.tackle, line });
    if (record) {
      loop.hunt = loop.hunt && typeof loop.hunt == "object" ? loop.hunt : {};
      loop.hunt.sporewood = JSON.parse(JSON.stringify(record));
    }
  };
// A record keeps the game's evenings (the trip's run.evening): Sporewood's evening n in sporewood-crossed, whose five
// evenings before it were Mossmere's, is the game's evening 5 + n.
const SWG = (n) => 5 + n;
// Hunt records at each step: the tale told on Sporewood's evening 2; Burr's almanac drawn on evening 3; the line-up
// drawn on evening 4; the island risen on evening 4.
const SW_TALE_TOLD = { taleAt: SWG(2) };
const SW_ALMANAC = {
  taleAt: SWG(2),
  sketches: { map: SWG(3) },
  mapBy: "hob",
  hobMet: SWG(3),
  hobNight: SWG(3),
  padIntro: true,
};
const SW_LINEUP = { ...SW_ALMANAC, sketches: { map: SWG(3), lineup: SWG(4) } };
const SW_RISEN = {
  ...SW_LINEUP,
  found: true,
  foundEvening: SWG(4),
  foundBy: "rise",
  murkFound: true,
  sketches: { map: SWG(3), lineup: SWG(4), taken: SWG(4) },
  scenesSeen: { island: SWG(4) },
};
// Her parts for a take: the Burl Hook and the Brass Trace owned and fitted, with the line tier given.
const SW_TAKE_PARTS = { parts: ["burl_hook", "brass_trace"], shelved: ["burl_hook", "brass_trace"] };

// Puts the trip `tau` seconds after the seedfall's first sigh (her time is 0 to 180), at dusk or into the night, on
// `evening` when given (the run's evening flags cleared), with two frames run.
const atSeedfall = (session, tau, { evening = null } = {}) =>
  session.eval(
    async ([tau, evening]) => {
      const g = window.__gw,
        run = g.state.run,
        t = 1 + tau;
      if (evening != null) {
        run.evening = evening;
        delete run.midnight;
      }
      const phase = t < 20 ? "dusk" : "gloomtide";
      run.phase !== phase && g.debug.setPhase(phase);
      run.phaseTime = t < 20 ? t : t - 20;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        midnight: run.midnight ? JSON.parse(JSON.stringify(run.midnight)) : null,
        open: g.data.herTimeOpen(run),
        eddy: g.data.herWaterAt("sporewood", run.evening),
      };
    },
    [tau, evening],
  );
// Her water tonight (the evening's eddy), and the raft put `off` metres east of it.
const swEddy = (session) =>
  session.eval(() => window.__gw.data.herWaterAt("sporewood", window.__gw.state.run.evening));
const raftByEddy = (session, off = 0, { dz = 0 } = {}) =>
  session.eval(
    ([off, dz]) => {
      const g = window.__gw,
        at = g.data.herWaterAt("sporewood", g.state.run.evening);
      g.player.teleport({ x: at.x + off, z: at.z + dz }, 0);
      return at;
    },
    [off, dz],
  );
// Records the hunt's events on the water: toasts, moss rafts, the find, scenes and pods.
const listenSpore = (session) =>
  session.eval(() => {
    const g = window.__gw;
    window.__sw = { toasts: [], rafts: [], found: [], scene: [], pods: [], titles: [] };
    g.bus.on("toast", (e) => window.__sw.toasts.push(String(e?.text ?? "")));
    g.bus.on("hunt:boil", (e) => window.__sw.rafts.push(JSON.parse(JSON.stringify(e))));
    g.bus.on("hunt:found", (e) => window.__sw.found.push(JSON.parse(JSON.stringify(e))));
    g.bus.on("hunt:scene", (e) => window.__sw.scene.push(`${e.kind}:${e.phase}${e.plain ? ":plain" : ""}`));
    g.bus.on("hunt:title", (e) => window.__sw.titles.push(`${e.phase}:${e.name ?? ""}`));
    g.bus.on("hunt:pod", (e) => window.__sw.pods.push(JSON.parse(JSON.stringify(e))));
    g.bus.on("hunt:herTimeMark", () => window.__sw.scene.push("mark"));
  });
const swSeen = (session) => session.eval(() => JSON.parse(JSON.stringify(window.__sw)));
// Burr's boxes: reads each (its tag and words) and presses its button until he is done; [] if he says nothing.
async function hearBurr(session, waitMs = 20_000) {
  const lines = [];
  for (const end = Date.now() + waitMs; Date.now() < end; ) {
    const said = await session.eval(() => {
      const box = document.querySelector('.gw-modal[data-modal="hob"].gw-in');
      return box
        ? {
            tag: box.querySelector(".gw-speech-tag span")?.textContent ?? "",
            text: box.querySelector(".gw-hob-text")?.textContent ?? "",
          }
        : null;
    });
    if (said?.text) {
      lines.push(said);
      await session.eval(() =>
        document.querySelector('.gw-modal[data-modal="hob"].gw-in .gw-hob-ok').click(),
      );
      await session.pause(600);
    } else if (lines.length) break;
    else {
      await session.closeGuides(400);
      await session.pause(500);
    }
  }
  return lines;
}
// Goes home and works the tally: Murk's box page by page (its tag and words), Sold, and the notepad if it opens by
// itself (read, then closed with one press). Returns { hunt, gift, murk: [{ tag, text }], pad, trip }.
async function sporeTally(session) {
  for (const homeBy = Date.now() + 90_000; !(await session.eval(() => window.__gw.game.goHome())); ) {
    check(Date.now() < homeBy, `the game will not go home; ${JSON.stringify(await session.state())}`);
    if (await session.eval(() => !!window.__gw.game.birdScene?.()))
      await session.page.keyboard.press("Enter");
    await session.closeGuides(3000);
    await session.pause(1000);
  }
  const soldVisible = () =>
    [...document.querySelectorAll("button")].some(
      (b) => b.textContent.trim() === "Sold" && b.getBoundingClientRect().width > 0,
    );
  await session.waitFor("Murk's tally", 120_000, soldVisible);
  await session.clickButton(/^Sold$/);
  await session.pause(2500);
  const out = await session.eval(() => {
    const text = (sel) =>
      [...document.querySelectorAll(sel)].map((e) => e.textContent.replace(/\s+/g, " ").trim()).join(" | ");
    return { hunt: text(".gw-tally-hunt"), gift: text(".gw-tally-gift"), rows: text(".gw-trow") };
  });
  out.murk = [];
  out.pad = null;
  let calm = 0;
  for (const end = Date.now() + 120_000; Date.now() < end && calm < 5; ) {
    const step = await session.eval((murkSel) => {
      const vis = (el) => el && el.getBoundingClientRect().width > 0;
      const murk = document.querySelector(murkSel);
      if (murk) {
        const box = document.querySelector('.gw-modal.gw-in[data-modal="murktalk"]');
        const said = {
          tag: box?.querySelector(".gw-speech-tag span")?.textContent ?? "",
          text: box?.querySelector(".gw-murk-text")?.textContent ?? "",
        };
        murk.click();
        return { murk: said };
      }
      const pad = document.querySelector('.gw-modal[data-modal="notepad"].gw-in .gw-pad');
      if (pad) return { pad: true };
      const sold = [...document.querySelectorAll("button")].find(
        (b) => b.textContent.trim() === "Sold" && vis(b),
      );
      if (sold) return sold.click(), { sold: true };
      const guide = document.querySelector(".gw-m-guide .gw-guide-ok");
      if (vis(guide)) return guide.click(), { guide: true };
      return { idle: window.__gw.flow === "home" && !window.__gw.ui.isBlocking?.() };
    }, MURK_BOX_BUTTON);
    if (step.murk) out.murk.push(step.murk);
    if (step.pad) {
      out.pad = await notepadShown(session, '.gw-modal[data-modal="notepad"].gw-in .gw-pad');
      await session.eval(() => document.querySelector(".gw-pad-close")?.click());
      await session.pause(900);
    }
    calm = step.idle ? calm + 1 : 0;
    await session.pause(700);
  }
  out.trip = await session.eval(() => {
    const t = window.__gw.progression.loop.lastTrip?.();
    return t
      ? JSON.parse(JSON.stringify({ total: t.total, bounty: t.bounty, gift: t.gift, giftSay: t.giftSay }))
      : null;
  });
  await session.closeGuides(3000);
  return out;
}
// Lands a fish with instantCatch and reads its catch card's mark line and drawing, then lets it go.
async function swCatchMark(session, speciesId) {
  await catchCard(session, speciesId, 0);
  const card = await session.eval(() => ({
    line: document.querySelector(".gw-cc-markline")?.textContent ?? null,
    mark: document.querySelector(".gw-cc-markline")?.dataset.mark ?? null,
    art: !!document.querySelector(".gw-cc-art.gw-cc-marked svg"),
    text: document.querySelector(".gw-catch")?.textContent ?? document.body.textContent,
  }));
  await session.clickButton(/^\d?Let go\b/);
  await session.pause(900);
  await session.closeGuides(3000);
  return card;
}

// ---- Old Rivals in Sporewood (each lake's own, by Mossmere's rules: wo.rivals, rivalBook) ------------------------
// Sporewood's rival names: one of its gardeners' titles and one of its own words (ELDER_NAMES), then the fish's part.
const SW_RIVAL_NAME =
  /^(Old|Granny|Gaffer|Mother|Brother|Sister|Squire|Sower|Auntie|Abbot) (Seed|Spore|Moss|Root|Thorn|Husk|Fern|Bloom|Loam|Bud|Briar|Sprig)[a-z]+$/;
const SW_RIVALS_EMPTY = "Murk keeps a page here for the big ones that get away in the pools.";
const MOSS_RIVALS_EMPTY = "Murk keeps a page here for the big ones that get away.";
// The tags on the bent hooks at Murk's counter: Sporewood's seed tag and Mossmere's card (wo.rivals).
const SW_TAG_PAPER = "#c4c690";
const MOSS_TAG_PAPER = "#b39668";
const LINE_CLUE = "It took the hook, but your line only lands fish up to Prize. Try Mothsilk line.";
// A rival as the game keeps one (loseOldRival), for a save; with `landed` (an evening) as the landing keeps it.
const rivalRecord = (id, name, speciesId, o = {}) => ({
  id,
  name,
  needsPurchase: o.needs ?? [],
  speciesId,
  z: o.z ?? 3.1,
  ancient: false,
  place: o.place ?? null,
  evening: o.evening ?? 9,
  escapes: o.escapes ?? 1,
  gap: o.gap ?? 0,
  sightings: o.sightings ?? 0,
  clue: o.clue ?? LINE_CLUE,
  observation: o.observation ?? null,
  ...(o.landed != null
    ? { length: 61, weight: 4.25, landedEvening: o.landed, landedAt: "2026-11-20T18:00:00.000Z" }
    : {}),
});
// Puts rivals in a save: Mossmere's where older saves keep them (meta.oldRivals), Sporewood's in meta.rivalBooks.
const withRivals =
  ({ mossmere = null, sporewood = null } = {}) =>
  (save) => {
    if (mossmere) save.meta.oldRivals = JSON.parse(JSON.stringify(mossmere));
    if (sporewood) save.meta.rivalBooks = { sporewood: JSON.parse(JSON.stringify(sporewood)) };
  };
// An older save's Mossmere book (meta.oldRivals, from before Sporewood had rivals): one waiting, one landed; and its
// Rivals page as the build before Sporewood's rivals showed it.
const OLD_SAVE_RIVALS = {
  active: rivalRecord("mere-2", "Parson Bellwhisker", "mossback_perch", {
    place: "lily_maze",
    needs: ["line:2"],
    escapes: 2,
    observation: "It took Mire Worms by day here.",
    clue: "It took the hook, but your line only lands fish up to Trophy. Try Waxed Silk line.",
  }),
  landed: [rivalRecord("mere-1", "Widow Chainjaw", "reedjaw_pike", { place: "under_the_span", landed: 4 })],
};
const OLD_SAVE_PAGE = [
  "OLD RIVALS",
  "Still out there",
  "Parson Bellwhisker",
  "It got away from you twice, at the Lily Maze.",
  "It took the hook, but your line only lands fish up to Trophy. Try Waxed Silk line.",
  "It took Mire Worms by day here.",
  "It will not bite again until you buy Waxed Silk from Murk.",
  "Recovered hook",
  "Widow Chainjaw",
  "It got away from you once, under the Span.",
  "Elder Reedjaw Pike \u00b7 9 lb 6 oz \u00b7 61 cm",
  "You kept Widow Chainjaw\u2019s Bent Hook. You landed it on evening 4, on Nov 20, 2026.",
];
// The two lakes' books as the game holds them, and the lakes in meta.rivalBooks.
const rivalBooksNow = (session) =>
  session.eval(() => {
    const m = window.__gw.state.meta;
    return JSON.parse(
      JSON.stringify({
        mossmere: m.oldRivals ?? null,
        sporewood: m.rivalBooks?.sporewood ?? null,
        lakes: Object.keys(m.rivalBooks ?? {}),
      }),
    );
  });
// Sets the gap of each lake's waiting rival (rollRivalVisit: at 6 the next cast at its water brings it).
const rivalGaps = (session, gaps) =>
  session.eval((gaps) => {
    const m = window.__gw.state.meta,
      book = { mossmere: m.oldRivals, sporewood: m.rivalBooks?.sporewood };
    for (const [lake, gap] of Object.entries(gaps)) if (book[lake]?.active) book[lake].active.gap = gap;
  }, gaps);
// From home: the Sheet's tabs and its Rivals page line by line as shown (innerText), then back to the barge.
async function rivalsPage(session) {
  await session.eval(() => window.__gw.ui.openJournal({ tab: "sheet" }));
  await session.waitFor("the Sheet", 10_000, () => !!document.querySelector(".gw-kit-row"));
  const tabs = await session.eval(() =>
    [...document.querySelectorAll("[data-sheet-page]")].map((b) => b.dataset.sheetPage),
  );
  await session.eval(() => document.querySelector('[data-sheet-page="rivals"]')?.click());
  await session.pause(700);
  const lines = await session.eval(() =>
    (document.querySelector(".gw-sh-sec--rivals:not([hidden])")?.innerText ?? "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );
  await backToJetty(session);
  return { tabs, lines };
}
// Murk's counter: whether a bent hook hangs there, and the paper of its tag (the barge looks every 0.55 s).
const counterHook = (session) =>
  session.eval(async () => {
    await new Promise((r) => setTimeout(r, 1500));
    const hook = window.__gw.render.scene.getObjectByName("Recovered rival hook"),
      tag = hook?.children.find((c) => c.material?.map?.image?.getContext),
      img = tag?.material.map.image,
      px = img ? [...img.getContext("2d").getImageData(30, 60, 1, 1).data].slice(0, 3) : null;
    return {
      shown: !!hook?.visible,
      paper: px ? "#" + px.map((v) => v.toString(16).padStart(2, "0")).join("") : null,
    };
  });
// On the water: casts the fitted bait at `at` from where the raft is and, once the float is down, returns the rival
// the cast brings (debug.fishing(): rivalVisit, or rivalFight once its bite is chosen as the float lands; null for
// none), the cast's place and the rivals' gaps; then reels in. `prep` runs just before the cast (the hour, say).
async function castForRival(session, at, prep = null) {
  await session.waitFor("the line in", 20_000, () => window.__gw.fishing.state === "idle");
  await session.closeGuides(1500);
  if (prep) await prep();
  const cast = await session.eval((p) => window.__gw.debug.castAt(p.x, p.z, 0.6), at);
  check(cast, `could not cast at ${JSON.stringify(at)}: ${JSON.stringify(await session.state())}`);
  await session.waitFor("the float down", 20_000, () => window.__gw.fishing.state !== "casting");
  const out = await session.eval(() => {
    const g = window.__gw,
      f = g.debug.fishing(),
      m = g.state.meta;
    return {
      visit: f.rivalVisit ?? f.rivalFight,
      place: f.place,
      bob: f.bob,
      state: f.state,
      gaps: {
        mossmere: m.oldRivals?.active?.gap ?? null,
        sporewood: m.rivalBooks?.sporewood?.active?.gap ?? null,
      },
    };
  });
  await session.eval(() => window.__gw.fishing.cancel("home"));
  await session.pause(500);
  return out;
}

// ---- Glasswater's fish (glasswater-plan.md "Fish": the ten in the Drowned Library) -----------------------------
// The debug path to Glasswater is the groundwork's: the glasswater-crossed fixture, a save the debug hook towed there,
// which ships the lake while it is played. glassReady sets out there, owns its two free places, buys its two maps and
// its lures (each by its role in the lake's bait order, data.glassItem), and finds the Scrivener's Desk.
// Its two tins and Cut Strip (cut from a catch in play) in stock before the trip sets out, which takes them on board,
// as the Greenhouse's scenarios give theirs.
const glassStock = (save) => {
  const loop = save.meta.loop;
  loop.bait.glasswater = { ...loop.bait.glasswater, glass_larva: 40, ice_shrimp: 40, cut_strip: 40 };
};
const GLASS_PLACES = ["nave", "stacks", "reading_room", "undercroft", "scriveners_desk"];
// The two places that come with the lake's chart, owned as a save that laid it owns them (the fixture's save was made
// when they were the monoliths'), so Murk's map shelf offers the two maps.
const glassFreePlaces = (session) =>
  session.eval(() => {
    const g = window.__gw;
    for (const p of ["nave", "stacks"])
      g.progression.loop.state().maps.places.includes(p) ||
        (g.debug.loop.own(p), g.progression.loop.markLifted(p));
  });
async function glassReady(session) {
  await session.toHome();
  await session.sail({ water: "glasswater" });
  await glassFreePlaces(session);
  await session.eval((places) => {
    const g = window.__gw,
      loop = g.progression.loop,
      D = g.data;
    g.debug.loop.giveClams(50000);
    for (const p of ["reading_room", "undercroft"])
      if (!loop.buy(`place:${p}`)?.ok) throw new Error(`could not buy the ${p} map`);
    for (const role of ["fly", "spoon", "jig", "giant"])
      if (!loop.buy(`lure:${D.glassItem(role)}`)?.ok) throw new Error(`could not buy the ${role} lure`);
    g.debug.loop.own("scriveners_desk");
    for (const p of places) loop.markLifted(p);
  }, GLASS_PLACES);
}
// The ten, as the plan homes them in the library: when each bites (`hours`, by the light: calm is day, gloomtide is
// night), where (`homes`: its places, "open" for the hall's open water between them; a giant's one place), and its
// niche: the light, its best bait or lure (by role) and the place it bites most at (with the place's name as its
// Journal line says it), the least share of the bites it has there, and an hour it never bites in.
const GLASS_TEN = {
  prism_dace: {
    hours: ["calm", "dusk"],
    homes: ["open", "nave", "reading_room"],
    light: "calm",
    role: "fly",
    place: "reading_room",
    where: "the Reading Room",
    min: 0.3,
    off: "gloomtide",
  },
  glassgill_perch: {
    hours: ["calm", "dusk"],
    homes: ["open", "stacks", "scriveners_desk"],
    light: "calm",
    role: "bait2",
    place: "stacks",
    where: "the Stacks",
    min: 0.3,
    off: "gloomtide",
  },
  vault_cod: {
    hours: ["calm", "dusk", "gloomtide"],
    homes: ["open", "nave", "stacks", "reading_room", "undercroft", "scriveners_desk"],
    light: "gloomtide",
    role: "cut",
    place: "undercroft",
    where: "the Undercroft",
    min: 0.3,
  },
  lampfin_grayling: {
    hours: ["dusk", "gloomtide"],
    homes: ["reading_room", "scriveners_desk"],
    light: "dusk",
    role: "fly",
    place: "reading_room",
    where: "the Reading Room",
    min: 0.3,
    off: "calm",
  },
  glasseye_zander: {
    hours: ["dusk", "gloomtide"],
    homes: ["stacks", "undercroft"],
    light: "gloomtide",
    role: "spoon",
    place: "stacks",
    where: "the Stacks",
    min: 0.3,
    off: "calm",
  },
  ghost_ratfish: {
    hours: ["gloomtide"],
    homes: ["undercroft", "scriveners_desk"],
    light: "gloomtide",
    role: "bait2",
    place: "undercroft",
    where: "the Undercroft",
    min: 0.2,
    off: "dusk",
  },
  shelf_skate: {
    hours: ["calm", "dusk", "gloomtide"],
    homes: ["reading_room", "nave"],
    light: "calm",
    role: "cut",
    place: "reading_room",
    where: "the Reading Room",
    min: 0.15,
  },
  mirror_musky: {
    hours: ["calm", "dusk"],
    homes: ["nave", "stacks"],
    light: "calm",
    role: "giant",
    place: "nave",
    where: "the Nave",
    min: 0.2,
    off: "gloomtide",
  },
  moonmane_taimen: {
    giant: !0,
    hours: ["gloomtide"],
    homes: ["undercroft"],
    light: "gloomtide",
    role: "giant",
    place: "undercroft",
    where: "the Undercroft",
    min: 0.04,
  },
  crystalback_kaluga: {
    giant: !0,
    hours: ["calm", "dusk"],
    homes: ["nave"],
    light: "calm",
    role: "cut",
    place: "nave",
    where: "the Nave",
    min: 0.04,
  },
};
// The fish cut from Glasswater (decisions.md, "Glasswater's ten fish and prices, as built"): the old list's four,
// the three place fish, the four local kinds and the Dimming's guest.
const GLASS_CUT = [
  "rosefish",
  "ledger_lenok",
  "hymnal_salmon",
  "cusk",
  "ledger_lingcod",
  "pane_halibut",
  "tidal_lake_trout",
  "candle_dace",
  "hymn_grayling",
  "frostgill_perch",
  "ledger_cod",
  "glimmer_roach",
];
// The five suspects and the mark each leaves on the frosted glass, for the hunt.
const GLASS_SUSPECTS = {
  shelf_skate: "thorns",
  mirror_musky: "teeth",
  ghost_ratfish: "spine",
  crystalback_kaluga: "scutes",
  glasseye_zander: "teeth",
};

// ---- the intro film -------------------------------------------------------------------------------------------------
const INTRO_LINES = [
  "A kingdom hung a great lantern over its waters.",
  "It fell, and the kingdom with it.",
  "Its last candles fish to stay lit.",
  "Every water keeps one fish no one has ever landed.",
  "You are one of the candles.",
];
const INTRO_BEATS = ["lit", "fall", "murk", "below", "wick", "home"];

// Records the film as it plays (window.__film): its lines and beats in order, its skip and its end; Murk's beat (his
// barge's drift, his lamp, the game's own barge and tender shown); and, every few frames once the night float's line has
// snapped, anything of a fish in the scene (a fish model, its shadow or proxy, or the old film's flank). Needs
// VIRTUAL_CLOCK, which calls window.__onFrame after each frame.
async function recordFilm(session) {
  await session.eval(() => {
    const g = window.__gw;
    const rec = (window.__film = {
      lines: [],
      beats: [],
      skip: null,
      done: null,
      after: null,
      afterMurk: null,
    });
    Object.assign(rec, { murk: null, below: null, fish: [], looks: 0 });
    const fishIn = () => {
      const out = [];
      const walk = (o) => {
        if (!o.visible) return;
        if (/^fish[:-]|flank/i.test(o.name || "")) out.push(o.name);
        for (const c of o.children) walk(c);
      };
      return walk(g.render.scene), out;
    };
    let n = 0,
      nights = 0;
    const look = () => {
      const st = g.intro?.isActive?.() ? g.intro.stage?.stats?.() : null;
      if (!st) return;
      if (st.murk && st.barge) {
        const m = (rec.murk = rec.murk || { d0: st.murk.d, lamp: 0 });
        (m.d1 = st.murk.d), (m.lamp = Math.max(m.lamp, st.murk.lamp));
        (m.home = g.actors.home?.object3d?.visible === true), (m.merchant = g.actors.merchant?.mode ?? null);
      }
      if (st.below?.snapped && n++ % 4 === 0) rec.looks++, (rec.below = st.below), rec.fish.push(...fishIn());
      // a few frames into the night: Murk's barge and tender given back to the game
      if (st.below && !rec.afterMurk && ++nights > 3)
        rec.afterMurk = {
          lamp: g.actors.merchant?.introLamp ?? null,
          merchant: g.actors.merchant?.mode ?? null,
          home: (({ visible, x, z, yaw }) => ({ visible, x, z, yaw }))(g.actors.home.stats()),
          barge: st.barge,
        };
    };
    g.bus.on("intro:line", (e) => e && e.i != null && rec.lines.push([e.i, e.text]));
    g.bus.on("intro:beat", (e) => e?.id && rec.beats.push(e.id));
    g.bus.on("intro:skip", (e) => (rec.skip = { ...e }));
    g.bus.on("intro:done", (e) => {
      rec.done = { ...e };
      rec.after = { lamp: g.actors.merchant?.introLamp ?? null };
    });
    const prev = window.__onFrame;
    window.__onFrame = (t) => (prev?.(t), look());
  });
}

// ---- Glasswater's light: the Dimming, its tackle and signs (glasswater-plan.md step 3; decisions.md, "Glasswater's
// light, the Dimming and its tackle") -----------------------------------------------------------------------------
const GLASS_CHANDELIERS = [1, 2, 3, 4, 5, 6].map((n) => `chandelier_${n}`);
// The Dimming's clock: the first goes out 20 s after nightfall, one every 8 s; her time from the last (60 s) for 180
// s; they light again from 1 s after it ends, one every 1.6 s.
const GLASS_DIM = { at: 20, gap: 8, from: 60, to: 240, relight: 241, relightGap: 1.6 };
const GLASS_DIM_LINES = {
  first: "The chandeliers begin to go out, one at a time. Watch which one goes out last.",
  strikes: "One by one, the chandeliers begin to go out.",
  last: "The last chandelier goes out, and the hall is very still.",
  still: "The chandeliers light again, one by one.",
};
const GLOWBEAD = "glowbead_float";
const COOLER = "bait_cooler";
const GLASS_GIFT_LINES = {
  glowbead_float:
    "This float has a little lit bead on top. After dark, fish come to its light, so you get more bites.",
  bait_cooler:
    "Here's a cooler for bait. Put a fish you catch in it, and it keeps as cut bait for the night.",
};
const GLASS_ARRIVAL_LINES = {
  circle_hook:
    "Some fish here roll on the line or spit the hook. There's a Circle Hook on my shelf now, and it holds in the corner of the jaw.",
  ghostline:
    "The water here is so clear that shy fish can see your line. There's a Ghostline on my shelf now, and they can hardly see it.",
  sharkskin_trace:
    "Thorns and teeth cut a plain line here. There's a Sharkskin Trace on my shelf now, and they can't cut through it.",
};
// Their prices on Murk's shelf (Mossmere's Turnback Hook 40, Chafe Gut and Pike Wire 60) and the parts' lines.
const GLASS_PART_PRICES = { circle_hook: 45, ghostline: 65, sharkskin_trace: 85 };
const GLASS_PARTS = ["ghostline", "sharkskin_trace", "circle_hook"];
const CUT_FIRST = "Your fish goes into the cooler as cut bait. It keeps until the night is over.";
const CUT_SPOILED = "Your cut bait went off overnight. It only keeps for one night.";
// The leaders' tags by fish: line-shy (they bite more on the Ghostline, less on the trace), and the five suspects
// (teeth, thorns, scutes, a spine: more Grip on the trace, less on the Ghostline); the Circle Hook's rollers and
// spitters (more Grip) and nibblers (never hooked clean); the cut bait's favoured fish.
const LINE_SHY = ["prism_dace", "glassgill_perch", "lampfin_grayling", "glasseye_zander"];
const SUSPECTS = ["shelf_skate", "mirror_musky", "ghost_ratfish", "crystalback_kaluga", "glasseye_zander"];
const ROLL_SPIT = [
  "crystalback_kaluga",
  "moonmane_taimen",
  "mirror_musky",
  "glasseye_zander",
  "lampfin_grayling",
];
const NIBBLERS = ["prism_dace", "glassgill_perch"];
const GLASS_LIGHT_TEN = [
  "prism_dace",
  "glassgill_perch",
  "vault_cod",
  "lampfin_grayling",
  "glasseye_zander",
  "ghost_ratfish",
  "shelf_skate",
  "mirror_musky",
  "moonmane_taimen",
  "crystalback_kaluga",
];
const CUT_FAVOURED = [...new Set(["moonmane_taimen", "crystalback_kaluga", ...SUSPECTS])];
// Gives a Glasswater save its light step's parts: Murk's two gifts and, with `bought`, its three shelf parts; `fit`
// fitted as given.
const withGlassParts =
  (bought = [], fit = {}) =>
  (save) => {
    const loop = save.meta.loop;
    loop.parts = [...new Set([...(loop.parts || ["cork_float"]), GLOWBEAD, COOLER, ...bought])];
    loop.fitted = { ...loop.fitted, ...fit };
  };

// ---- the lakes' films (Sporewood's and Glasswater's) ---------------------------------------------------------------
const LAKE_FILM_LINES = {
  sporewood: [
    "Beneath the royal gardens, the fungi kept growing.",
    "A seed-keeper planted his best seeds on a mossy islet.",
    "By morning, the islet had gone. It is seen still, never twice in the same place.",
  ],
  glasswater: [
    "Here the kingdom shelved its light, like books.",
    "One lamp in the ledger never went out.",
    "On the darkest nights, it still moves below.",
  ],
};

// Records every film that plays from now on (window.__lake): its lines and beats in order, its skip and its end, the
// film's id, its stage's props as they are shown, and, every few frames while it plays, anything in the scene that
// would be the Scrivener or a fish (a fish model, its shadow or proxy). Needs VIRTUAL_CLOCK (window.__onFrame).
async function recordLakeFilms(session) {
  await session.eval(() => {
    const g = window.__gw;
    const rec = (window.__lake = { films: [], cur: null, frames: 0, odd: [], props: {} });
    const odd = () => {
      const out = [];
      const walk = (o) => {
        if (!o.visible) return;
        if (/scrivener|^fish[:-]|flank/i.test(o.name || "")) out.push(o.name);
        for (const c of o.children) walk(c);
      };
      return walk(g.render.scene), out;
    };
    g.bus.on("intro:start", () => {
      rec.cur = {
        id: g.data.INTRO.id,
        water: g.data.INTRO.water ?? null,
        lines: [],
        beats: [],
        skip: null,
        done: null,
      };
      rec.films.push(rec.cur);
    });
    g.bus.on("intro:line", (e) => rec.cur && e && e.i != null && rec.cur.lines.push([e.i, e.text]));
    g.bus.on("intro:beat", (e) => rec.cur && e?.id && rec.cur.beats.push(e.id));
    g.bus.on("intro:skip", (e) => rec.cur && (rec.cur.skip = { ...e }));
    g.bus.on("intro:done", (e) => rec.cur && ((rec.cur.done = { ...e }), (rec.cur = null)));
    let n = 0;
    const prev = window.__onFrame;
    window.__onFrame = (t) => {
      prev?.(t);
      if (!rec.cur || n++ % 5) return;
      rec.frames++, rec.odd.push(...odd());
      const p = g.intro.stage?.stats?.()?.props || {};
      for (const k of Object.keys(p)) rec.props[k] = (rec.props[k] || 0) + 1;
    };
  });
}

// From home: the chart, `water` picked on it, Sail and Tow, the tow's chart tapped through, until the lake's film
// plays (returns "film") or the barge has arrived on that water with no film (returns "home"; the sail goes on into
// the evening there).
async function towWithFilm(session, water, timeoutMs = 240_000) {
  const end = Date.now() + timeoutMs * SLOW;
  const seen = [];
  let picked = false;
  while (Date.now() < end) {
    const act = await session.eval(
      ([w, murkButton, pick]) => {
        const g = window.__gw;
        const button = (text) =>
          [...document.querySelectorAll("button")].find(
            (b) => b.getBoundingClientRect().width > 0 && b.textContent.trim().replace(/\s+/g, " ") === text,
          );
        if (g.flow === "intro") return "film";
        const loop = g.progression.loop.state();
        // (a sail to another lake is a tow, then the evening there: arrived once the barge is there and the tow done)
        if (
          (g.flow === "home" || g.flow === "playing") &&
          !g.game.towing?.() &&
          loop?.barge?.water === w &&
          g.world.getZone?.()?.id === w
        )
          return "home";
        const murk = document.querySelector(murkButton);
        if (murk) return murk.click(), "hear Murk";
        if (button("Got it")) return button("Got it").click(), "close guide";
        if (button("Sold")) return button("Sold").click(), "close tally";
        if (button("Tow")) return button("Tow").click(), "agree to the tow";
        if (document.querySelector(".gw-tow")) return document.querySelector(".gw-tow").click(), "tap tow";
        if (g.game.towing?.()) return "wait (towing)";
        const hit = (kind) => pick && document.querySelector(`.gw-chart-hit[data-id="${kind}:${w}"]`);
        if (hit("water")) return hit("water").click(), `pick ${w}`;
        if (hit("sheet")) return hit("sheet").click(), `turn to ${w}`;
        // Sail only from the chart, with the water picked on it (home has a Sail of its own, for its own lake)
        const chart = document.querySelector(".gw-m-chart");
        if (chart && pick) return "wait for the chart";
        if (chart && button("Sail")) return button("Sail").click(), "sail";
        if (g.flow === "home" && !g.ui?.isBlocking?.() && button("Chart"))
          return button("Chart").click(), "open chart";
        return "wait";
      },
      [water, MURK_BOX_BUTTON, !picked],
    );
    act.startsWith("pick ") && (picked = true);
    act === "sail" && (picked = false);
    if (!act.startsWith("wait") && seen[seen.length - 1] !== act) seen.push(act);
    if (act === "film" || act === "home") return { act, seen: seen.join(" > ") };
    await session.pause(300);
  }
  throw new Error(
    `the tow to ${water} did not end: ${seen.join(" > ")}; ${JSON.stringify(await session.state())}`,
  );
}

// The state a lake's film leaves: where the barge is, the film's record, the flow and whether a tow or film runs.
const lakeAfter = (session) =>
  session.eval(() => {
    const g = window.__gw,
      loop = g.progression.loop.state();
    return {
      flow: g.flow,
      zone: g.world.getZone?.()?.id ?? null,
      barge: loop?.barge?.water ?? null,
      films: loop?.films ?? null,
      towing: g.game.towing?.() ?? null,
      film: g.intro.isActive(),
      home: (({ visible, x, z }) => ({ visible, x: +x.toFixed(2), z: +z.toFixed(2) }))(g.actors.home.stats()),
      mooring: g.world.getMooring?.()?.hull ?? null,
      evenings: loop?.eveningsAt ?? null,
    };
  });

// ---- Glasswater's hunt: the lamp that swims (glasswater-plan.md, the hunt's beats 4 to 14; decisions.md, "Glasswater's
// hunt, its rules, words and flow") -------------------------------------------------------------------------------------
// Its words are read from the page's own table (TEXT_LOOP.hunts.glasswater) where a scenario checks many; the tale's lines
// and the Scrivener's first talk are written out here as well, so a change to them shows.
const GW_TALE =
  "The Vault kept a ledger of every lamp it ever lit. The twelfth lamp went out four hundred years ago, but its line was never closed.";
const GW_TALE_MURK =
  "On the darkest nights a pale light still moves deep under the hall, they say. The Scrivener keeps that ledger at his desk in the nave, so sail over and ask him.";
const GW_SCRIVENER_FIRST = [
  "Good evening. I am the Scrivener, and I keep the Vault's ledger. My eyes are long gone, so I read it by touch.",
  "Every lamp the kingdom ever lit has a line in here. Each line is closed when its lamp goes out, all but one.",
  "This is lamp twelve, on the north row. It went out four hundred years ago, but its light still moves below the hall.",
  "Here, I have copied its line out for you. The light always rises under the chandelier that goes out last.",
];
const GW_NEXT_SCRIVENER = "The Scrivener's lamp is lit at his desk from dusk. Sail close to talk to him.";
// The water by the Scrivener's desk (his chair, at 1.85, 19.95, turned out to the east), within his reach, and far off
// in the Stacks, clear of every chandelier.
const NEAR_SCRIVENER = { x: 7.2, z: 21.5 };
const AWAY_FROM_SCRIVENER = { x: -30.6, z: 0 };
// Her name and kind, which nothing may show before she is landed.
const GW_HER_WORDS = /Lanterneye|\bSleeper\b|\bshark\b/i;
const GW_BOUNTY = 1050;
const gwWords = (session) => session.eval(() => window.__gw.data.TEXT_LOOP.hunts.glasswater);
const gwHunt = (session) =>
  session.eval(() =>
    JSON.parse(JSON.stringify(window.__gw.progression.loop.state().hunt.glasswater ?? null)),
  );
// A Glasswater save (glasswater-crossed) with Murk's two gifts and the Glowbead Float fitted (unless `fit` is false),
// `lake` evenings played in Glasswater (the next trip is its evening lake + 1), the given parts owned and on the shelf,
// the line tier, and a hunt record (the game fills in what it leaves out).
const withGlassHunt =
  ({ lake = 1, record = null, parts = [], shelved = [], line = null, fit = true } = {}) =>
  (save) => {
    withGlassParts(parts, fit ? { depth: "glow" } : {})(save);
    const loop = save.meta.loop;
    loop.eveningsAt = { ...loop.eveningsAt, glasswater: lake };
    loop.evenings = (loop.eveningsAt.mossmere || 0) + (loop.eveningsAt.sporewood || 0) + lake;
    const arrivals = loop.arrivals && typeof loop.arrivals == "object" ? loop.arrivals : {};
    loop.arrivals = {
      ...arrivals,
      beats: { ...(arrivals.beats || {}) },
      shelved: [...new Set([...(arrivals.shelved || []), ...shelved])],
    };
    line != null && (loop.tackle = { ...loop.tackle, line });
    if (record) {
      loop.hunt = loop.hunt && typeof loop.hunt == "object" ? loop.hunt : {};
      loop.hunt.glasswater = JSON.parse(JSON.stringify(record));
    }
  };
// A record keeps the game's evenings: Glasswater's evening n in glasswater-crossed, whose six evenings before it were
// Mossmere's and Sporewood's, is the game's evening 6 + n.
const GWG = (n) => 6 + n;
// Hunt records at each step: the tale told on Glasswater's evening 2; the ledger line drawn on evening 3; the line-up
// on evening 4; the light risen on evening 4.
const GW_TALE_TOLD = { taleAt: GWG(2) };
const GW_LEDGER = {
  taleAt: GWG(2),
  sketches: { map: GWG(3) },
  mapBy: "hob",
  hobMet: GWG(3),
  hobNight: GWG(3),
  padIntro: true,
};
const GW_LINEUP = { ...GW_LEDGER, sketches: { map: GWG(3), lineup: GWG(4) } };
const GW_RISEN = {
  ...GW_LINEUP,
  found: true,
  foundEvening: GWG(4),
  foundBy: "rise",
  murkFound: true,
  sketches: { map: GWG(3), lineup: GWG(4), taken: GWG(4) },
  scenesSeen: { light: GWG(4) },
};
// Her parts for a take: the Circle Hook and the Sharkskin Trace owned and on the shelf.
const GW_TAKE_PARTS = {
  parts: ["circle_hook", "sharkskin_trace"],
  shelved: ["circle_hook", "sharkskin_trace"],
};
// Puts the trip `tau` seconds into the night (the Dimming's first chandelier goes out at 20, the last at 60, her time
// 60 to 240), on `evening` when given (the run's evening flags cleared), with two frames run.
const atDimming = (session, tau, { evening = null } = {}) =>
  session.eval(
    async ([tau, evening]) => {
      const g = window.__gw,
        run = g.state.run;
      if (evening != null) {
        run.evening = evening;
        delete run.midnight;
      }
      run.phase !== "gloomtide" && g.debug.setPhase("gloomtide");
      run.phaseTime = tau;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        midnight: run.midnight ? JSON.parse(JSON.stringify(run.midnight)) : null,
        open: g.data.herTimeOpen(run),
        her: g.data.herWaterAt("glasswater", run.evening),
      };
    },
    [tau, evening],
  );
// Her water tonight (under the last chandelier), and the raft put `off` metres along the nave from it (south, or north
// for a chandelier at the south end), with `dx` across.
const gwHer = (session) =>
  session.eval(() => window.__gw.data.herWaterAt("glasswater", window.__gw.state.run.evening));
const raftByHer = (session, off = 0, { dx = 0 } = {}) =>
  session.eval(
    ([off, dx]) => {
      const g = window.__gw,
        at = g.data.herWaterAt("glasswater", g.state.run.evening),
        dz = at.z > 10 ? -off : off;
      g.player.teleport({ x: at.x + dx, z: at.z + dz }, 0);
      return at;
    },
    [off, dx],
  );
// Any shape of hers in the scene now: her model, or the hooked fish's dark proxy or shadow, visible.
const fishShapesShown = (session) =>
  session.eval(() => {
    const out = [],
      walk = (o) => {
        if (!o.visible) return;
        if (/^(fish:lanterneye_sleeper|fish-proxy|fish-shadow)$/.test(o.name || "")) out.push(o.name);
        for (const c of o.children) walk(c);
      };
    walk(window.__gw.render.scene);
    return out;
  });
// Records the hunt's events on the water (as listenSpore, into the same window.__sw), and for each pale mote the word
// the raft's bearing to it should give, worked out again here from the camera at that moment (ahead within 45 degrees
// of where the camera looks, behind, left or right; "close" within boilClose).
const listenGlass = (session) =>
  session.eval(() => {
    const g = window.__gw;
    window.__sw = { toasts: [], rafts: [], found: [], scene: [], pods: [], titles: [] };
    const bearing = (x, z) => {
      const raft = g.player.position,
        m = g.render.camera.matrixWorld.elements,
        fx = raft.x - m[12],
        fz = raft.z - m[14],
        dx = x - raft.x,
        dz = z - raft.z,
        d = Math.hypot(dx, dz),
        ahead = dx * fx + dz * fz,
        right = -dx * fz + dz * fx;
      return {
        d,
        word:
          d < 5
            ? "close"
            : Math.abs(right) <= ahead
              ? "ahead"
              : Math.abs(right) <= -ahead
                ? "behind"
                : right > 0
                  ? "right"
                  : "left",
      };
    };
    g.bus.on("toast", (e) => window.__sw.toasts.push(String(e?.text ?? "")));
    g.bus.on("hunt:boil", (e) => {
      const b = bearing(e.x, e.z);
      window.__sw.rafts.push({ ...JSON.parse(JSON.stringify(e)), expect: b.d <= 25 ? b.word : null });
    });
    g.bus.on("hunt:found", (e) => window.__sw.found.push(JSON.parse(JSON.stringify(e))));
    g.bus.on("hunt:scene", (e) => window.__sw.scene.push(`${e.kind}:${e.phase}${e.plain ? ":plain" : ""}`));
    g.bus.on("hunt:title", (e) => window.__sw.titles.push(`${e.phase}:${e.name ?? ""}`));
    g.bus.on("hunt:pod", (e) => window.__sw.pods.push(JSON.parse(JSON.stringify(e))));
    g.bus.on("hunt:herTimeMark", () => window.__sw.scene.push("mark"));
  });
// Fits the rig for her: hook, leader and depth (the Glowbead Float unless named).
const gwFit = (session, hook, leader, depth = "glow") =>
  session.eval(
    ([hook, leader, depth]) => {
      const f = window.__gw.progression.loop.state().fitted;
      (f.hook = hook), (f.leader = leader), (f.depth = depth);
    },
    [hook, leader, depth],
  );

const SCENARIOS = [
  {
    name: "gear: on the water with the lead: no float, the line slants in, the Tip Bell on every rod, the depth word, the tip answers, a real press strikes and lands",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 600_000,
    editSave: withLead(false),
    async run(session) {
      await session.toHome();
      check(
        !(await oddsFoot(session)).includes(LEAD_ODDS),
        "the Odds page gives the lead's numbers on the float",
      );
      // Fitted the way a player does it: the Sounding Lead in the Depth part's tray on the rig picture.
      await depthRow(session);
      await session.eval(() =>
        document
          .querySelector('.gw-rig-tray[data-part="depth"] .gw-rig-opt[data-key="sounding_lead"]')
          .click(),
      );
      await session.pause(800);
      const row = (await depthRow(session))?.lines ?? [];
      await closeTackle(session);
      check((await leadRecord(session)).depth === "lead", "the Depth chip did not fit the lead");
      check(
        row.join(" ") ===
          "Fish that feed on the bottom bite more often. Fish that feed higher bite less often, and there is no float to watch.",
        `the lead's lines: ${row}`,
      );
      // Its numbers are on the Odds page only.
      const odds = await oddsFoot(session);
      check(odds.includes(LEAD_ODDS), `the Odds page does not give the lead's numbers: ${odds}`);
      await buyAtHome(session, ["rod:1", "rod:2"]);
      await session.sail();
      // The Tip Bell sits on the tip of each of the three rods.
      const rods = [];
      for (const pick of ["willow_switch", "ashwood_rod", null]) {
        await session.eval((id) => window.__gw.progression.loop.fitTackle("rod", id), pick);
        await session.pause(1500);
        const r = await session.eval(() => {
          const a = window.__gw.actors.leadDebug();
          let model = null;
          window.__gw.render.scene.traverse((o) => {
            o.name === "rod-blank" && o.parent?.name === "rod" && (model = o.userData.tackleId);
          });
          return { model, bell: a.bell.visible, off: Math.hypot(...a.bell.at.map((v, i) => v - a.tip[i])) };
        });
        check(r.bell && r.off < 0.02, `the Tip Bell on ${r.model}: ${JSON.stringify(r)}`);
        rods.push(r.model);
      }
      check(new Set(rods).size === 3, `three rod models: ${rods}`);
      // A cast on the lead, watched to the bite; every line shown is recorded.
      await listenOnWater(session);
      await session.eval(() => {
        const g = window.__gw;
        window.__leadWatch = {
          events: [],
          maxNibbleLoad: 0,
          maxSwing: 0,
          float: false,
          ring: false,
          biteLoad: 0,
        };
        for (const n of ["fishing:nibble", "fishing:tell", "fishing:bite"])
          g.bus.on(n, (e) => window.__leadWatch.events.push(`${n}${e?.onLead ? ":lead" : ""}`));
        const p = g.player.position,
          yaw = g.render.getYaw();
        g.debug.castAt(p.x - Math.sin(yaw) * 9, p.z - Math.cos(yaw) * 9, 0.6);
        window.__leadTimer = setInterval(() => {
          const a = g.actors.leadDebug(),
            w = window.__leadWatch;
          if (g.fishing.state === "waiting" || g.fishing.state === "bite") {
            w.float ||= a.floatShown;
            w.ring ||= a.ringShown;
            w.sink = a.sink;
            w.lineDrop = a.lineDrop;
            w.events.length && (w.maxNibbleLoad = Math.max(w.maxNibbleLoad, a.tipLoad));
            w.maxSwing = Math.max(w.maxSwing, a.bell.swing);
          }
          g.fishing.state === "bite" && (w.biteLoad = Math.max(w.biteLoad, a.tipLoad));
        }, 50);
      });
      let state = "casting";
      for (const end = Date.now() + 240_000; Date.now() < end; ) {
        state = await session.eval(() => window.__gw.fishing.state);
        if (state === "bite" || state === "reeling" || state === "idle") break;
        await session.clickButton(/^Got it$/);
        await session.pause(120);
      }
      check(state === "bite", `no bite on the lead (state ${state})`);
      // The real strike input: a press on the water.
      // The test window is small, so the rig chip can sit mid-screen: press the first spot of open water.
      const box = await session.page.locator("canvas").first().boundingBox();
      const spot = await session.eval(
        (b) =>
          [
            [0.5, 0.6],
            [0.5, 0.78],
            [0.72, 0.62],
            [0.28, 0.78],
            [0.8, 0.5],
          ]
            .map(([fx, fy]) => [b.x + b.width * fx, b.y + b.height * fy])
            .find(([x, y]) => document.elementFromPoint(x, y)?.tagName === "CANVAS") ?? null,
        box,
      );
      check(spot, "no open water to press");
      await session.page.mouse.click(spot[0], spot[1]);
      await session.pause(1500);
      const watch = await session.eval(() => (clearInterval(window.__leadTimer), window.__leadWatch));
      const hooked = await session.eval(() => window.__gw.fishing.state);
      check(hooked === "reeling" || hooked === "landing", `the press did not strike: ${hooked}`);
      check(!watch.float && !watch.ring, `a float or its ring showed: ${JSON.stringify(watch)}`);
      check(
        watch.sink > 0.99 && watch.lineDrop > 0.3,
        `the lead did not settle, the line slanting in: ${JSON.stringify(watch)}`,
      );
      check(
        watch.events.includes("fishing:nibble:lead") &&
          watch.events.includes("fishing:tell:lead") &&
          watch.events.includes("fishing:bite:lead"),
        `the tells were not on the lead: ${watch.events}`,
      );
      check(
        watch.maxNibbleLoad > 0.2 && watch.maxSwing > 0.02,
        `the tip and bell did not answer: ${JSON.stringify(watch)}`,
      );
      check(watch.biteLoad > 0.5, `the tip did not pull round at the bite: ${watch.biteLoad}`);
      // Landed: the catch card. A fish can still get away (the landing roll is the game's); then cast again.
      const castAndStrike = async () => {
        await session.eval(() => {
          const g = window.__gw,
            p = g.player.position,
            yaw = g.render.getYaw();
          g.debug.castAt(p.x - Math.sin(yaw) * 9, p.z - Math.cos(yaw) * 9, 0.6);
        });
        for (const end = Date.now() + 240_000; Date.now() < end; ) {
          const st = await session.eval(() => window.__gw.fishing.state);
          if (st === "bite") break;
          await session.clickButton(/^Got it$/);
          await session.pause(120);
        }
        await session.page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.6);
      };
      await session.eval(() => {
        window.__landed = { landed: 0, escaped: 0 };
        window.__gw.bus.on("fish:landed", () => window.__landed.landed++);
        window.__gw.bus.on("fish:escaped", () => window.__landed.escaped++);
      });
      let card = false,
        tries = 1;
      for (const end = Date.now() + 400_000; Date.now() < end && !card; ) {
        await session.clickButton(/^Got it$/);
        card = await session.eval(() =>
          [...document.querySelectorAll("button")].some(
            (b) => /Keep/.test(b.textContent) && b.getBoundingClientRect().width > 0,
          ),
        );
        const now = await session.eval(() => ({ ...window.__landed, state: window.__gw.fishing.state }));
        if (!card && now.escaped >= tries && now.state === "idle" && tries < 3) {
          tries++;
          await castAndStrike();
        }
        await session.pause(400);
      }
      check(card, `the fish was not landed in ${tries} tries`);
      await session.clickButton(/^\d?Keep\b/);
      const heard = await heardOnWater(session);
      const word = heard.lines.find((l) => /^(Shallow|Middling|Deep)$/.test(l));
      check(word, `no depth word after the cast: ${heard.lines.slice(0, 20).join(" | ")}`);
      // The guide's boxes are the first-play guide's own words and are not changed here; a save that never saw
      // its bite box (made before the guide) sees it at its first bite, on the lead too.
      const floaty = heard.lines.find(
        (l) => !/^Guide\b/.test(l) && /\bfloat|\bcork|\bunder\b|bobber/i.test(l),
      );
      check(!floaty, `a line on the lead speaks of a float: "${floaty}"`);
      // A hard take slams the tip and rings the bell hardest.
      const slam = await session.eval(async () => {
        const g = window.__gw;
        const p = g.player.position,
          yaw = g.render.getYaw();
        g.debug.castAt(p.x - Math.sin(yaw) * 9, p.z - Math.cos(yaw) * 9, 0.6);
        for (let k = 0; k < 400 && g.fishing.state !== "waiting"; k++)
          await new Promise((r) => setTimeout(r, 100));
        g.actors.takeLoad("hard");
        await new Promise((r) => setTimeout(r, 60));
        return g.actors.leadDebug().bell.speed;
      });
      check(slam > 3, `the bell did not ring at a hard take: ${slam}`);
      return `rods ${rods.join(", ")}; word "${word}"; tip ${watch.maxNibbleLoad.toFixed(2)} at a nibble, ${watch.biteLoad.toFixed(2)} at the bite; struck by a press and landed (${tries} ${tries > 1 ? "casts" : "cast"})`;
    },
  },
  {
    name: "rod looks: fitting each Mossmere rod changes the rod drawn on the raft at once, its blank ends at the tip the line leaves, a reload shows the fitted rod, and a seeded real cast reaches as far as before",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      // The reach each rod's cast had before rods had their own looks: the shop rods' casts in the kit data.
      const REACH = { willow_switch: 16, ashwood_rod: 17.5, whalebone_rod: 19 };
      await session.toHome();
      await buyAtHome(session, ["rod:1", "rod:2"]);
      await session.sail();
      await session.closeGuides(3000);
      const looks = [];
      for (const id of Object.keys(REACH)) {
        await session.closeGuides(2000);
        const r = await session.eval(async (id) => {
          const g = window.__gw;
          g.progression.loop.fitTackle("rod", id);
          await new Promise((done) => setTimeout(done, 1200));
          const look = g.actors.rodLook(),
            reach = g.progression.loop.holdOf().cast - (g.progression.loop.state().carry?.cast || 0);
          // (the blank's last ring leans with its sweep, so its top sits within 5 mm of the tip)
          // A real cast: the press starts the meter, the release lets it go. The seed fixes the cast's own rolls.
          g.debug.fishSeed(4242);
          const seen = [];
          const off = g.bus.on("fishing:cast", (e) => seen.push(e));
          // A press can meet a card or a moving raft and come to nothing: then it is tried again.
          for (let tries = 0; tries < 8 && !seen.length; tries++) {
            g.fishing.onPointerDown({ input: "mouse" });
            await new Promise((done) => setTimeout(done, 700));
            g.fishing.onPointerUp();
            await new Promise((done) => setTimeout(done, 400 + 800 * tries));
          }
          typeof off == "function" && off();
          const p = g.player.position,
            cast = seen[0],
            dist = cast ? Math.hypot(cast.target.x - p.x, cast.target.z - p.z) : null;
          const minDist = g.data?.LOOP?.cast?.minDist ?? 3;
          // Reeled in again for the next rod: a press while it waits brings the line in.
          for (let k = 0; k < 40 && g.fishing.state === "casting"; k++)
            await new Promise((done) => setTimeout(done, 100));
          if (g.fishing.state === "waiting")
            g.fishing.onPointerDown({ input: "mouse" }), g.fishing.onPointerUp();
          for (let k = 0; k < 40 && g.fishing.state !== "idle"; k++)
            await new Promise((done) => setTimeout(done, 250));
          return { look, reach, power: cast?.power ?? null, dist, minDist };
        }, id);
        check(r.look?.rod === id, `the rod drawn is ${r.look?.rod} with ${id} fitted`);
        check(
          Math.abs(r.look.top - r.look.length) < 0.005,
          `${id}: the blank ends at ${r.look.top}, the tip at ${r.look.length}`,
        );
        check(r.look.triangles <= 320, `${id}: ${r.look.triangles} triangles`);
        check(Math.abs(r.reach - REACH[id]) < 1e-9, `${id} reaches ${r.reach} m, ${REACH[id]} m before`);
        check(r.dist !== null, `${id}: no cast went out`);
        const want = Math.max(r.minDist, r.power * REACH[id]);
        check(
          Math.abs(r.dist - want) < 0.51,
          `${id}: the cast at ${r.power.toFixed(3)} power went ${r.dist.toFixed(2)} m, ${want.toFixed(2)} m before`,
        );
        looks.push(r);
      }
      const marks = looks.map((r) => `${r.look.rod}@${r.look.length}`);
      // Every rod the system draws, the found pole and the other lakes' rods too, stays near 300 triangles.
      const counts = await session.eval(() =>
        ["lamp_pole", "stalkwood", "amberheart", "glassreed_rod", "lantern_spine"].map((id) =>
          window.__gw.actors.rodLook(id),
        ),
      );
      const heavy = counts.filter((c) => !(c.triangles > 0 && c.triangles <= 320));
      check(!heavy.length, `over 320 triangles: ${heavy.map((c) => `${c.rod} ${c.triangles}`).join(", ")}`);
      check(new Set(marks).size === 3, `three rod looks: ${marks}`);
      // The save remembers the fitted rod: home, the save written, and the page loaded again.
      await session.goHomeAndTally();
      await reloadToHome(session);
      await session.sail();
      const loaded = await session.eval(() => window.__gw.actors.rodLook());
      check(loaded?.rod === "whalebone_rod", `after a reload the raft shows ${loaded?.rod}`);
      return (
        looks
          .map(
            (r) =>
              `${r.look.rod} ${r.look.length} m, ${r.look.triangles} tris, cast ${r.dist.toFixed(2)} m at ${r.power.toFixed(2)}`,
          )
          .join("; ") +
        `; ${counts.map((c) => `${c.rod} ${c.triangles} tris`).join(", ")}; reloaded: ${loaded.rod}`
      );
    },
  },
  {
    name: "raft looks: each keel and lantern level draws something different on the raft at once after it is bought, the lantern's frame grows and gains brass, and a reload shows the same raft",
    fixture: "legend-sold",
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      await session.toHome();
      // The raft redraws its parts from the save's levels (it looks twice a second): read through its debug hook
      // until it shows the level, for at most 3 s after the buy.
      const look = (want) =>
        session.eval(async (want) => {
          const g = window.__gw;
          let l = null;
          for (let t = 0; t < 30; t++) {
            l = g.actors.raftGear.debug();
            if (!want || l[want[0]] === want[1]) break;
            await new Promise((done) => setTimeout(done, 100));
          }
          return { ...l, saved: JSON.stringify(g.state.meta.loop.raft) };
        }, want);
      const sig = (l) => `${l.parts}|${l.frame}|${l.glass}|${l.brass}`;
      const seen = [{ id: "none", ...(await look()) }];
      for (const id of ["keel:1", "keel:2", "keel:3", "lantern:1", "lantern:2"]) {
        const [slot, level] = id.split(":");
        // Keel III is on the shelf's fourth tier, which no water in this build opens: it is written into the save
        // as the shelf would write it.
        if (id === "keel:3")
          await session.eval(() => {
            window.__gw.state.meta.loop.raft.keel = 3;
          });
        else await buyAtHome(session, [id]);
        const l = await look([slot, Number(level)]);
        check(
          l[slot] === Number(level),
          `after buying ${id} the raft draws ${slot} ${l[slot]} (the save has ${l.saved})`,
        );
        seen.push({ id, ...l });
      }
      check(
        new Set(seen.map(sig)).size === seen.length,
        `two levels look the same: ${seen.map(sig).join(", ")}`,
      );
      for (let i = 1; i < 4; i++)
        check(seen[i].parts > seen[i - 1].parts, `${seen[i].id} adds nothing to the raft's parts`);
      for (let i = 4; i < 6; i++) {
        const [a, b] = [seen[i - 1], seen[i]];
        check(b.frame > a.frame || b.brass > a.brass, `${b.id} adds nothing to the lantern's frame`);
        check(b.glass > a.glass, `${b.id}: the glass is ${b.glass}, ${a.glass} before`);
      }
      // A reload draws the same raft from the save.
      await reloadToHome(session);
      const loaded = await look(["lantern", 2]);
      check(
        sig(loaded) === sig(seen[5]),
        `after a reload the raft draws ${sig(loaded)}, ${sig(seen[5])} before`,
      );
      return (
        seen
          .map(
            (l) =>
              `${l.id}: parts ${l.parts} tris, frame ${l.frame} tris (${l.brass} brass), glass ${l.glass}`,
          )
          .join("; ") + `; reloaded ${sig(loaded)}`
      );
    },
  },
  {
    name: "gear: with the Cork Float fitted, a seeded run of bait casts bites exactly as before the Sounding Lead",
    fixture: "legend-sold",
    debug: true,
    timeoutMs: 360_000,
    async run(session, { fixture }) {
      // An older save that sold her has Hob's Lamp: taken away here, so the rolls compare with the build before it.
      await dropLamp(session);
      const want = JSON.parse(readFileSync(join(FIXTURES_DIR, "bite-sequence-float.json"), "utf8"));
      check(fixture.meta.loop.fitted.depth === undefined, "the fixture already knows the Depth part");
      await session.sail();
      const loaded = await leadRecord(session);
      check(
        loaded.depth === "float" && JSON.stringify(loaded.parts) === '["cork_float"]',
        `the old save does not load with the Cork Float: ${JSON.stringify(loaded)}`,
      );
      let rolls = 0;
      for (const [key, sequence] of Object.entries(want.sequences)) {
        const [light, place] = key.split("|");
        const got = await session.eval(
          ([light, place, n, seed, bait]) => {
            const d = window.__gw.debug;
            d.setPhase(light);
            d.fishSeed(seed);
            const seq = [];
            for (let k = 0; k < n; k++) {
              const r = d.fishPoolRoll(1, { place, bait });
              seq.push(r?.mist ? `mist:${r.mist}` : Object.keys(r?.counts ?? {})[0]);
            }
            return seq;
          },
          [light, place === "open" ? null : place, sequence.length, want.seed, want.bait],
        );
        // Two of these places are homes of local kinds (wo.localKinds): there a local kind may take its base
        // fish's bite, and is counted as that base fish; every other bite is as recorded.
        const home = LOCAL_HOMES[place];
        const at = got.findIndex((id, i) => (home && id === home ? LOCAL_BASES[id] : id) !== sequence[i]);
        check(at < 0, `${key}: roll ${at} drew ${got[at]}, the recorded build drew ${sequence[at]}`);
        rolls += got.length;
      }
      return `${rolls} rolls at 3 places and 2 lights match the recorded sequence`;
    },
  },

  {
    name: "gear: the Sounding Lead doubles bottom feeders and halves higher feeders in all three bite paths, and stops none",
    fixture: "legend-sold",
    debug: true,
    editSave: withLead(false),
    async run(session) {
      // An older save that sold her has Hob's Lamp: taken away here, so the rolls compare with the build before it.
      await dropLamp(session);
      await session.sail();
      // 1. Pool rows (l1), open water by day: each kind's share against an any-depth fish (Mossback Perch).
      const day = await rollBoth(session, { light: "calm", roll: {} });
      check(
        !day.float.onLead && day.lead.onLead,
        `the lead did not fish: ${JSON.stringify([day.float.onLead, day.lead.onLead])}`,
      );
      const f = day.float.shares,
        l = day.lead.shares,
        base = l.mossback_perch / f.mossback_perch,
        ratio = (id) => l[id] / f[id] / base;
      const kinds = Object.keys(f).filter((id) => f[id] > 0);
      for (const id of kinds) {
        check(l[id] > 0, `${id} bites on the float but not on the lead`);
        const want = BOTTOM.includes(id) ? 2 : HIGH.includes(id) ? 0.5 : 1;
        check(near(ratio(id), want, 1e-6), `${id}: ${ratio(id).toFixed(4)} times as often, expected ${want}`);
      }
      check(
        kinds.some((id) => BOTTOM.includes(id)) && kinds.some((id) => HIGH.includes(id)),
        "no mix of kinds here",
      );
      const sum = (s, ids) => ids.reduce((t, id) => t + (s[id] || 0), 0);
      check(sum(l, BOTTOM) > sum(f, BOTTOM) && sum(l, HIGH) < sum(f, HIGH), "the shares did not move");
      // 2. Guests (P7): the Lily Gardener's Notebook brings Nightbloom Carp (a bottom feeder) to the pads at night.
      await session.eval(() => {
        window.__gw.progression.loop.state().finds.got.lily_notebook = 1;
        window.__gw.player.teleport({ x: 40, z: 28 }, 0);
      });
      await session.pause(1500);
      const pads = await rollBoth(session, { light: "gloomtide", roll: {} });
      check(pads.float.area === "pads", `not on the pads: ${pads.float.area}`);
      const p = pads.float.shares.nightbloom_carp,
        guestWant = (2 * p) / (1 - p) / (1 + (2 * p) / (1 - p));
      check(p > 0, "no Nightbloom Carp on the float");
      check(
        near(pads.lead.shares.nightbloom_carp, guestWant, 1e-9),
        `Nightbloom Carp share ${pads.lead.shares.nightbloom_carp} on the lead, expected ${guestWant} (float ${p})`,
      );
      // 3. Sign and sight takes (_7): a prerolled sucker takes more surely, a minnow less.
      const sucker = await rollBoth(session, {
        light: "calm",
        roll: { preroll: { speciesId: "rustfin_sucker", base: 0.2 } },
      });
      const minnow = await rollBoth(session, {
        light: "calm",
        roll: { preroll: { speciesId: "dusk_minnow", base: 0.45 } },
      });
      check(
        near(sucker.lead.preroll, Math.min(0.9, 2 * sucker.float.preroll), 1e-9) &&
          sucker.lead.preroll > sucker.float.preroll,
        `sucker take ${sucker.float.preroll} -> ${sucker.lead.preroll}`,
      );
      check(
        near(minnow.lead.preroll, minnow.float.preroll / 2, 1e-9),
        `minnow take ${minnow.float.preroll} -> ${minnow.lead.preroll}`,
      );
      // Lure casts are untouched: with a lure fitted the lead does not fish.
      const lure = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          d = window.__gw.debug;
        loop.fitDepth("lead");
        loop.state().lures.includes("feather_fly") || loop.state().lures.push("feather_fly");
        loop.changeHook({ lure: "feather_fly" });
        const r = d.fishPoolRoll(1, {}),
          leadFishes = loop.leadFishes();
        loop.changeHook({ lure: null, bait: "mireworm" });
        return { onLead: r.onLead, leadFishes };
      });
      check(!lure.onLead && !lure.leadFishes, `the lead fished under a lure: ${JSON.stringify(lure)}`);
      return `pool: bottom x2, high x0.5 across ${kinds.length} kinds; guest ${p.toFixed(3)} -> ${pads.lead.shares.nightbloom_carp.toFixed(3)}; takes ${sucker.float.preroll} -> ${sucker.lead.preroll}, ${minnow.float.preroll} -> ${minnow.lead.preroll}`;
    },
  },

  {
    name: "gear: Murk gives the Sounding Lead at the next tally with his line, once, and an old save loads with the float",
    fixture: "fresh-first-evening",
    debug: true,
    timeoutMs: 720_000,
    async run(session, { fixture, page, browser }) {
      check(fixture.meta.loop.said.firstSale === true, "the fixture has not sold yet");
      await session.toHome();
      const loaded = await leadRecord(session);
      check(
        loaded.depth === "float" && JSON.stringify(loaded.parts) === '["cork_float"]',
        `the old save does not load with the Cork Float alone: ${JSON.stringify(loaded)}`,
      );
      check(
        (await depthRow(session)) === null,
        "the tackle screen offers a Depth choice before the lead is owned",
      );
      await closeTackle(session);
      await session.sail();
      await session.catchFish("dusk_minnow");
      const gift = await tallyAndGift(session);
      check(
        gift?.shown && gift.text.includes(GIFT_LINE),
        `the tally does not show Murk's gift: ${JSON.stringify(gift)}`,
      );
      check(gift.text.includes("Sounding Lead"), `the gift is not named: ${gift.text}`);
      const after = await leadRecord(session);
      check(
        after.gift === LEAD &&
          after.parts.filter((id) => id === LEAD).length === 1 &&
          after.depth === "float",
        `after the tally: ${JSON.stringify(after)}`,
      );
      // The tackle screen now offers Depth, the float fitted.
      const row = await depthRow(session);
      check(
        JSON.stringify(row?.chips) === '[{"key":"cork_float","on":true},{"key":"sounding_lead","on":false}]',
        `the Depth row: ${JSON.stringify(row)}`,
      );
      await closeTackle(session);
      // Reloaded, it is not given again.
      const saved = await session.saved();
      const again = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await again.boot();
        await again.sail();
        await again.catchFish("mossback_perch");
        const second = await tallyAndGift(again);
        const record = await leadRecord(again);
        // The next tally brings the next new thing (the Minnow Tin), never a second lead.
        check(!/Sounding Lead/.test(second?.text ?? ""), `a second lead: ${JSON.stringify(second)}`);
        check(
          record.gift !== LEAD && record.parts.filter((id) => id === LEAD).length === 1,
          `after reloading and another tally: ${JSON.stringify(record)}`,
        );
        await again.collectGameErrors();
        check(!again.errors.length, `errors after reloading: ${again.errors.join("; ")}`);
      } finally {
        await again.close();
      }
      return `"${gift.text.slice(0, 60)}..." at the next tally; once only after a reload`;
    },
  },

  {
    name: "gear: the gift waits for the first tally with a sale",
    fixture: "fresh-first-evening",
    debug: true,
    timeoutMs: 420_000,
    // A save that has never sold (its first tally had nothing to sell).
    editSave: (save) => delete save.meta.loop.said.firstSale,
    async run(session) {
      await session.sail();
      const empty = await tallyAndGift(session);
      const before = await leadRecord(session);
      check(
        empty === null && !before.parts.includes(LEAD),
        `the lead came at a tally with no sale: ${JSON.stringify(before)}`,
      );
      await session.sail();
      await session.catchFish("dusk_minnow");
      const gift = await tallyAndGift(session);
      const after = await leadRecord(session);
      check(
        gift?.text.includes(GIFT_LINE) && after.parts.includes(LEAD),
        `no gift at the first sale: ${JSON.stringify(after)}`,
      );
      return "nothing at an empty tally, the lead at the first sale";
    },
  },

  {
    name: "gear: mid-mossmere gets the lead at its next tally",
    fixture: "mid-mossmere",
    debug: true,
    async run(session) {
      await session.sail();
      await session.catchFish("dusk_minnow");
      const gift = await tallyAndGift(session);
      const after = await leadRecord(session);
      check(
        gift?.text.includes(GIFT_LINE) && after.gift === LEAD && after.depth === "float",
        `${JSON.stringify(after)}`,
      );
      return "given at the next tally";
    },
  },

  {
    name: "gear: Sporewood ignores depth and does not offer it",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: withLead(true),
    async run(session) {
      await session.toHome();
      check((await depthRow(session)) === null, "Sporewood's tackle screen offers Depth");
      await closeTackle(session);
      await session.sail({ water: "sporewood" });
      const r = await rollBoth(session, { light: "calm", roll: { bait: "spore_cake" } });
      check(
        !r.lead.onLead && JSON.stringify(r.lead.shares) === JSON.stringify(r.float.shares),
        `Sporewood odds moved: ${JSON.stringify(r)}`,
      );
      const leadFishes = await session.eval(() => window.__gw.progression.loop.leadFishes());
      check(leadFishes === false, "the lead fishes in Sporewood");
      return "no Depth row, odds unchanged";
    },
  },
  {
    name: "live minnow: Murk gives the tin at the tally after the lead's, never with it, with his perch line, and it survives a reload",
    fixture: "fresh-first-evening",
    debug: true,
    timeoutMs: 720_000,
    async run(session, { page, browser }) {
      await session.sail();
      await session.catchFish("mossback_perch");
      const first = await tallyAndGift(session);
      const atLead = await leadRecord(session);
      check(
        atLead.gift === LEAD && !atLead.parts.includes(TIN) && !first?.text.includes("Minnow Tin"),
        `the lead's tally: ${JSON.stringify({ atLead, first })}`,
      );
      await session.sail();
      await session.catchFish("mossback_perch", { keep: false });
      const second = await tallyAndGift(session);
      const atTin = await leadRecord(session);
      check(
        second?.shown && second.text.includes(TIN_LINE_HUNTER) && second.text.includes("Minnow Tin"),
        `the tin's tally: ${JSON.stringify(second)}`,
      );
      check(
        atTin.gift === TIN && atTin.parts.filter((id) => id === TIN).length === 1,
        `after the tin's tally: ${JSON.stringify(atTin)}`,
      );
      const saved = await session.saved();
      const again = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await again.boot();
        await again.toHome();
        const reloaded = await leadRecord(again);
        check(
          reloaded.parts.filter((id) => id === TIN).length === 1,
          `after a reload: ${JSON.stringify(reloaded)}`,
        );
        await again.collectGameErrors();
        check(!again.errors.length, `errors after reloading: ${again.errors.join("; ")}`);
      } finally {
        await again.close();
      }
      return "the lead first, the tin at the next tally with the perch line, kept after a reload";
    },
  },

  {
    name: "live minnow: an old save that owns the lead gets the tin at its next tally, with the plain line when no perch was landed",
    fixture: "mid-mossmere",
    debug: true,
    editSave: withLead(false),
    timeoutMs: 420_000,
    async run(session) {
      await session.sail();
      await session.catchFish("dusk_minnow");
      const gift = await tallyAndGift(session);
      const after = await leadRecord(session);
      check(
        gift?.text.includes(TIN_LINE_PLAIN) && !gift.text.includes("Perch eat") && after.gift === TIN,
        `${JSON.stringify({ gift, after })}`,
      );
      return "given at the next tally with the plain line";
    },
  },

  {
    name: "live minnow: Into the tin shows only on a small or keeper Dusk Minnow with room, counts down, adds one and uses the fish up, and stops at three",
    fixture: "mid-mossmere",
    debug: true,
    editSave: withTin,
    timeoutMs: 420_000,
    async run(session) {
      await session.sail();
      const seen = [];
      for (let k = 0; k < 3; k++) {
        const card = await catchCard(session, "dusk_minnow", -1.5);
        check(card.tin === `Into the tin (${3 - k} left)`, `minnow ${k + 1}: the button reads ${card.tin}`);
        await session.clickButton(/^Into the tin/);
        await session.pause(1200);
        await session.closeGuides(4000);
        const after = await session.eval(() => ({
          live: window.__gw.state.run.bait.live_minnow,
          creel: window.__gw.state.run.creel.length,
        }));
        check(
          after.live === k + 1 && after.creel === card.creel,
          `after minnow ${k + 1}: ${JSON.stringify({ card, after })}`,
        );
        seen.push(card.tin);
      }
      const full = await catchCard(session, "dusk_minnow", -1.5);
      check(full.tin === null, `the tin is full, yet the card shows ${full.tin}`);
      await session.clickButton(/^\d?Let go\b/);
      await session.pause(1000);
      check((await liveInRun(session)) === 3, "the tin holds more than three");
      const perch = await catchCard(session, "mossback_perch", -1.5);
      check(perch.tin === null, `a perch's card shows ${perch.tin}`);
      await session.clickButton(/^\d?Let go\b/);
      await session.pause(1000);
      // The rule itself, for sizes and owners a card is slow to reach.
      const rule = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          run = window.__gw.state.run,
          fish = (sizeClass, speciesId = "dusk_minnow") => ({ uid: `t-${sizeClass}`, speciesId, sizeClass });
        run.bait.live_minnow = 1;
        const keeper = loop.tinRoom(fish("keeper")),
          prize = loop.tinRoom(fish("prize")),
          chub = loop.tinRoom(fish("small", "likely_chub"));
        const parts = loop.state().parts;
        parts.splice(parts.indexOf("minnow_tin"), 1);
        const unowned = loop.tinRoom(fish("small"));
        parts.push("minnow_tin");
        return { keeper, prize, chub, unowned };
      });
      check(
        rule.keeper === 2 && rule.prize === null && rule.chub === null && rule.unowned === null,
        `tinRoom: ${JSON.stringify(rule)}`,
      );
      return `${seen.join(", ")}; none when full, none on a perch`;
    },
  },

  {
    name: "live minnow: with a Live Minnow fitted, who bites follows the Live column, and the tackle screen shows it with its two lines",
    fixture: "mid-mossmere",
    debug: true,
    editSave: withTin,
    async run(session) {
      await session.sail();
      const rolls = await session.eval(() => {
        const d = window.__gw.debug,
          out = {};
        for (const light of ["calm", "gloomtide"]) {
          d.setPhase(light);
          out[light] = {
            worm: d.fishPoolRoll(1, { bait: "mireworm" }).shares,
            live: d.fishPoolRoll(1, { bait: "live_minnow" }).shares,
          };
        }
        return out;
      });
      const grazers = ["rustfin_sucker", "weeping_carp"];
      let wormGrazers = 0;
      for (const [light, r] of Object.entries(rolls)) {
        for (const id of grazers) {
          wormGrazers += r.worm[id] > 0 ? 1 : 0;
          check(!(r.live[id] > 0), `${light}: ${id} bites a Live Minnow (${r.live[id]})`);
        }
        check(r.live.mossback_perch > 0, `${light}: no Mossback Perch on a Live Minnow`);
        check(
          r.live.mossback_perch > r.worm.mossback_perch,
          `${light}: a perch is no likelier on a Live Minnow (${r.worm.mossback_perch} -> ${r.live.mossback_perch})`,
        );
        check(!(r.live.dusk_minnow > 0), `${light}: a Dusk Minnow bites a Live Minnow`);
      }
      check(wormGrazers > 0, "no grazer bites worms here, so the test proves nothing");
      // Fitted on the hook: the bait's tray on the rig picture lists it with its count and its two lines.
      const fitted = await session.eval(() => {
        const loop = window.__gw.progression.loop;
        window.__gw.state.run.bait.live_minnow = 2;
        const fit = loop.changeHook({ bait: "live_minnow" });
        return { fit: fit?.ok === true, item: window.__gw.data.CATCH_V3?.items?.live_minnow ?? null };
      });
      const tray = await rigTray(session, "bait");
      const row = {
        ...fitted,
        chip: tray?.text.live_minnow ?? null,
        on: !!tray?.chips.find((c) => c.key === "live_minnow")?.on,
        lines: tray?.lines ?? [],
      };
      await closeTackle(session);
      check(
        row.fit && row.on && /Live Minnow/.test(row.chip) && /2/.test(row.chip),
        `chip: ${JSON.stringify(row)}`,
      );
      check(JSON.stringify(row.lines) === JSON.stringify([LIVE_GOOD, LIVE_COST]), `lines: ${row.lines}`);
      check(
        row.item?.family === "predator" && row.item?.hold === 4,
        `CATCH_V3 item: ${JSON.stringify(row.item)}`,
      );
      return `grazers 0, perch ${rolls.calm.worm.mossback_perch.toFixed(3)} -> ${rolls.calm.live.mossback_perch.toFixed(3)}; chip "${row.chip}"`;
    },
  },

  {
    name: "live minnow: the tin is empty after the tally, and the hook goes back to worms",
    fixture: "mid-mossmere",
    debug: true,
    editSave: withTin,
    timeoutMs: 420_000,
    async run(session) {
      await session.sail();
      await session.eval(() => {
        window.__gw.state.run.bait.live_minnow = 2;
        window.__gw.progression.loop.changeHook({ bait: "live_minnow" });
      });
      await session.catchFish("mossback_perch");
      await tallyAndGift(session);
      const after = await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        return { live: s.bait?.mossmere?.live_minnow ?? 0, fitted: s.fitted?.bait ?? null };
      });
      check(after.live === 0, `Live Minnows left after the tally: ${after.live}`);
      check(after.fitted === "mireworm", `the hook after the tally: ${after.fitted}`);
      await session.sail();
      check((await liveInRun(session)) === 0, "the next evening starts with Live Minnows");
      return "empty after the tally, worms fitted";
    },
  },

  {
    name: "live minnow: Sporewood has no tin and no button; its tally's gift is its own Drift Float, never the tin",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: withLead(false),
    timeoutMs: 420_000,
    async run(session) {
      await session.sail({ water: "sporewood" });
      const room = await session.eval(() =>
        window.__gw.progression.loop.tinRoom({ uid: "t", speciesId: "dusk_minnow", sizeClass: "small" }),
      );
      check(room === null, `a tin in Sporewood: ${room}`);
      await session.catchFish("netcloud_fry");
      const gift = await tallyAndGift(session);
      const after = await leadRecord(session);
      // Murk's first tally there gives the Drift Float (Sporewood's tackle arrivals wait for his gifts), never a tin.
      check(
        gift?.text.includes("Drift Float") && after.gift === DRIFT_FLOAT && !after.parts.includes(TIN),
        `Sporewood's tally: ${JSON.stringify({ gift, after })}`,
      );
      return "no tin; the Drift Float";
    },
  },
  {
    name: "spore drift: it runs from the Mother's Cup to the evening's eddy, a new eddy each evening by the seeded roll and the same every time; its four eddies are in free water and far apart; by day and at dusk it is the lane",
    fixture: "sporewood-crossed",
    debug: true,
    async run(session) {
      await session.sail({ water: "sporewood" });
      const r = await session.eval(() => {
        const g = window.__gw,
          D = g.data,
          rule = D.sporeDriftOf(1, "sporewood"),
          seq = [],
          again = [];
        for (let e = 1; e <= 24; e++) {
          const d = D.sporeDriftOf(e, "sporewood");
          seq.push({
            eddy: d.eddy.id,
            x: d.eddy.x,
            z: d.eddy.z,
            start: d.pts[0],
            end: d.pts[d.pts.length - 1],
          });
          again.push(D.sporeDriftOf(e, "sporewood").eddy.id);
        }
        const eddies = {};
        for (const s of seq) eddies[s.eddy] = { x: s.x, z: s.z };
        // Each eddy: no place, no mist, water a raft sails (not land, not the shallows' edge).
        const where = {};
        for (const [id, at] of Object.entries(eddies)) {
          g.player.teleport({ x: at.x, z: at.z }, 0);
          const roll = g.debug.fishPoolRoll(1, { bait: "spore_cake" });
          where[id] = {
            place: roll?.place ?? null,
            mist: roll?.mist ?? null,
            shore: +g.world.getFromShore(at.x, at.z).toFixed(1),
          };
        }
        // The lane: points down tonight's drift by day (in open water it is the lane; near stones or the shallows
        // those win, as they did over the wind lane), then the first lane point at dusk and at night.
        const run = g.state.run,
          d = D.sporeDriftOf(run.evening, "sporewood"),
          area = (p, light) => {
            g.player.teleport({ x: p[0], z: p[1] }, 0);
            g.debug.setPhase(light);
            return g.debug.fishPoolRoll(1, { bait: "spore_cake" })?.area ?? null;
          },
          byDay = [0.35, 0.5, 0.65, 0.8].map((k) => d.pts[Math.round(k * (d.pts.length - 1))]),
          days = byDay.map((p) => area(p, "calm")),
          at = byDay[days.indexOf("lane")],
          lane = at
            ? { calm: "lane", dusk: area(at, "dusk"), gloomtide: area(at, "gloomtide") }
            : { calm: days.join("/") };
        g.debug.setPhase("calm");
        return { seq, again, eddies, where, lane, from: rule.pts[0] };
      });
      const ids = r.seq.map((s) => s.eddy);
      check(sameJson(ids, r.again), `the drift is not the same every time: ${ids} / ${r.again}`);
      check(
        ids.every((id, k) => k === 0 || id !== ids[k - 1]),
        `the eddy did not move from one evening to the next: ${ids}`,
      );
      check(Object.keys(r.eddies).length === 4, `the eddies seen in 24 evenings: ${Object.keys(r.eddies)}`);
      for (const s of r.seq)
        check(
          sameJson(s.start, r.from) && Math.hypot(s.end[0] - s.x, s.end[1] - s.z) < 0.05,
          `a drift does not run from the Cup to its eddy: ${JSON.stringify(s)}`,
        );
      check(Math.hypot(r.from[0] - 48, r.from[1] - 6) < 6, `the drift does not leave the Cup: ${r.from}`);
      const list = Object.entries(r.eddies);
      for (let i = 0; i < list.length; i++)
        for (let j = i + 1; j < list.length; j++) {
          const d = Math.hypot(list[i][1].x - list[j][1].x, list[i][1].z - list[j][1].z);
          check(d >= 25, `${list[i][0]} and ${list[j][0]} are ${d.toFixed(1)} m apart`);
        }
      for (const [id, w] of Object.entries(r.where))
        check(
          !w.place && !w.mist && w.shore > 4,
          `the ${id} eddy is not in free water: ${JSON.stringify(w)}`,
        );
      check(
        r.lane.calm === "lane" && r.lane.dusk === "lane" && r.lane.gloomtide !== "lane",
        `the drift's bite area: ${JSON.stringify(r.lane)}`,
      );
      return `eddies ${ids.slice(0, 8).join(", ")}...; ${list.map(([id, at]) => `${id} (${at.x}, ${at.z})`).join(", ")}`;
    },
  },

  {
    name: "spore drift: drawn on the lowest setting by day, at dusk and at night, the swirl on the evening's eddy only, and nothing of it in Mossmere",
    fixture: "sporewood-crossed",
    debug: true,
    async run(session, { browser, page }) {
      await session.sail({ water: "sporewood" });
      const r = await session.eval(async () => {
        const g = window.__gw,
          out = {};
        g.render.setQuality("low");
        for (const light of ["calm", "dusk", "gloomtide"]) {
          g.debug.setPhase(light);
          await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
          const scene = g.render.scene,
            band = scene.getObjectByName("sporeDrift"),
            swirl = scene.getObjectByName("sporeEddy");
          out[light] = {
            ...g.debug.drift(),
            band: !!band?.visible,
            swirl: !!swirl?.visible,
            alpha: +(band?.material?.uniforms?.uAlpha?.value ?? 0).toFixed(2),
            night: +(band?.material?.uniforms?.uNight?.value ?? 0).toFixed(2),
          };
        }
        out.eddy = g.data.sporeDriftOf(g.state.run.evening, "sporewood").eddy;
        return out;
      });
      for (const light of ["calm", "dusk", "gloomtide"]) {
        const h = r[light];
        check(h.on && h.band && h.swirl && h.motes > 0 && h.calls >= 3, `${light}: ${JSON.stringify(h)}`);
        check(
          Math.hypot(h.swirlAt.x - r.eddy.x, h.swirlAt.z - r.eddy.z) < 0.05,
          `${light}: the swirl is not on the evening's eddy: ${JSON.stringify([h.swirlAt, r.eddy])}`,
        );
      }
      check(r.gloomtide.night === 1 && r.calm.night === 0, `the band's night glow: ${JSON.stringify(r)}`);
      // Mossmere: none of it.
      const moss = await GameSession.open(browser, {
        page,
        save: JSON.stringify(readFixture("mid-mossmere")),
        debug: true,
        viewport: VIEWPORT,
      });
      try {
        await moss.boot();
        await moss.sail();
        const m = await moss.eval(() => ({
          ...(window.__gw.debug.drift?.() ?? {}),
          band: !!window.__gw.render.scene.getObjectByName("sporeDrift")?.visible,
        }));
        check(!m.on && !m.band && !m.calls, `the drift in Mossmere: ${JSON.stringify(m)}`);
        await moss.collectGameErrors();
        check(!moss.errors.length, `errors in Mossmere: ${moss.errors.join("; ")}`);
      } finally {
        await moss.close();
      }
      return `low: ${r.calm.calls} draw calls for the drift, ${r.calm.motes} spores; night glow ${r.gloomtide.night}`;
    },
  },

  {
    name: "Drift Float: Murk gives it at Sporewood's first tally with a sale, once, with his line, and the Seed Pouch at the next tally, never with it; an old save that sold there gets the float at its next tally",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    async run(session, { fixture, page, browser }) {
      check(fixture.meta.loop.lastTrip.zone === "sporewood", "the fixture never sold in Sporewood");
      // The old save sold in Sporewood before the float existed: it comes at the next tally, with nothing sold.
      await session.sail({ water: "sporewood" });
      const first = await tallyAndGift(session);
      const atFloat = await leadRecord(session);
      check(
        first?.shown && first.text.includes(DRIFT_GIFT_LINE) && first.text.includes("Drift Float"),
        `the float's tally: ${JSON.stringify(first)}`,
      );
      check(
        atFloat.gift === DRIFT_FLOAT && !atFloat.parts.includes(SEED_POUCH) && atFloat.depth === "float",
        `after the float's tally: ${JSON.stringify(atFloat)}`,
      );
      await session.sail({ water: "sporewood" });
      const second = await tallyAndGift(session);
      const atPouch = await leadRecord(session);
      check(
        second?.text.includes(POUCH_GIFT_LINE) && second.text.includes("Seed Pouch"),
        `the pouch's tally: ${JSON.stringify(second)}`,
      );
      check(
        atPouch.gift === SEED_POUCH &&
          atPouch.parts.filter((id) => id === DRIFT_FLOAT).length === 1 &&
          atPouch.parts.filter((id) => id === SEED_POUCH).length === 1,
        `after the pouch's tally: ${JSON.stringify(atPouch)}`,
      );
      // Reloaded: neither again.
      const saved = await session.saved();
      const again = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await again.boot();
        await again.sail({ water: "sporewood" });
        await again.catchFish("netcloud_fry");
        const third = await tallyAndGift(again);
        const record = await leadRecord(again);
        check(
          !/Drift Float|Seed Pouch/.test(third?.text ?? "") &&
            record.parts.filter((id) => id === DRIFT_FLOAT || id === SEED_POUCH).length === 2,
          `a third tally: ${JSON.stringify({ third, record })}`,
        );
        await again.collectGameErrors();
        check(!again.errors.length, `errors after reloading: ${again.errors.join("; ")}`);
      } finally {
        await again.close();
      }
      return `"${first.text.slice(0, 50)}...", then "${second.text.slice(0, 40)}..."`;
    },
  },

  {
    name: "Drift Float: in a Sporewood never sold in, it waits for the first tally with a sale; Mossmere's gifts are as before",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 720_000,
    // Sporewood as a lake reached but never sold in: no evening there, none of its fish in the Journal.
    editSave(save) {
      const loop = save.meta.loop;
      loop.eveningsAt = { ...loop.eveningsAt, sporewood: 0 };
      for (const id of ["netcloud_fry", "falsesmile_barb"]) delete save.meta.journal[id];
      loop.lastTrip = { ...loop.lastTrip, zone: "mossmere" };
    },
    async run(session) {
      await session.sail({ water: "sporewood" });
      const sold = await session.eval(() => window.__gw.progression.loop.state().sold);
      check(!sold.includes("sporewood"), `the save counts as sold in Sporewood: ${sold}`);
      const empty = await tallyAndGift(session);
      const before = await leadRecord(session);
      check(
        empty === null && !before.parts.includes(DRIFT_FLOAT),
        `the float came at a tally with no sale: ${JSON.stringify({ empty, before })}`,
      );
      await session.sail({ water: "sporewood" });
      await session.catchFish("falsesmile_barb");
      const gift = await tallyAndGift(session);
      const after = await leadRecord(session);
      check(
        gift?.text.includes(DRIFT_GIFT_LINE) &&
          after.parts.includes(DRIFT_FLOAT) &&
          !after.parts.includes(LEAD),
        `no float at the first sale: ${JSON.stringify({ gift, after })}`,
      );
      const moss = await session.eval(() => {
        const D = window.__gw.data,
          L = (parts) => ({ parts, sold: ["mossmere"] });
        return {
          mossmere: D.lakeGiftAtTally(L(["cork_float"]), "mossmere", true),
          first: D.lakeGiftAtTally(L(["cork_float"]), "sporewood", true),
          none: D.lakeGiftAtTally(L(["cork_float"]), "sporewood", false),
          next: D.lakeGiftAtTally(L(["cork_float", "drift_float"]), "sporewood", false),
          done: D.lakeGiftAtTally(L(["cork_float", "drift_float", "seed_pouch"]), "sporewood", true),
        };
      });
      check(
        sameJson(moss, { mossmere: null, first: DRIFT_FLOAT, none: null, next: SEED_POUCH, done: null }),
        `the gifts' rule: ${JSON.stringify(moss)}`,
      );
      return "nothing at an empty tally, the float at the first sale";
    },
  },

  {
    name: "Drift Float: riding the drift doubles drift fish and halves still fish in the pool and in sign and sight takes; out of the drift, under a lure or on the Cork Float nothing changes",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: withDriftFloat(false),
    async run(session) {
      await session.sail({ water: "sporewood" });
      const table = await session.eval(
        ([drift, still]) => {
          const D = window.__gw.data,
            ids = [
              ...drift,
              ...still,
              "capshell_crayfish",
              "harpstring_eel",
              "festival_puffer",
              "drifting_grove",
            ];
          return Object.fromEntries(ids.map((id) => [id, D.depthBiteMult(id, "drift", "sporewood")]));
        },
        [DRIFT_FISH, STILL_FISH],
      );
      for (const [id, m] of Object.entries(table)) {
        const want = DRIFT_FISH.includes(id) ? 2 : STILL_FISH.includes(id) ? 0.5 : 1;
        check(m === want, `${id} rides at ${m}, expected ${want}`);
      }
      const at = await driftPoint(session, 0.5);
      await session.eval((p) => window.__gw.player.teleport({ x: p.x, z: p.z }, 0), at);
      // 1. Pool rows, by day: each kind against an untagged fish (the Capshell Crayfish).
      const day = await rollDrift(session, { light: "calm", roll: {} });
      check(!day.float.onDrift && day.drift.onDrift, `the float did not ride: ${JSON.stringify(day)}`);
      const f = day.float.shares,
        d = day.drift.shares,
        base = d.capshell_crayfish / f.capshell_crayfish,
        kinds = Object.keys(f).filter((id) => f[id] > 0);
      for (const id of kinds) {
        const want = DRIFT_FISH.includes(id) ? 2 : STILL_FISH.includes(id) ? 0.5 : 1;
        check(
          near(d[id] / f[id] / base, want, 1e-6),
          `${id}: ${(d[id] / f[id] / base).toFixed(4)}, expected ${want}`,
        );
      }
      check(
        kinds.some((id) => DRIFT_FISH.includes(id)) && kinds.some((id) => STILL_FISH.includes(id)),
        `no mix of kinds here: ${kinds}`,
      );
      // 2. Sign and sight takes: a prerolled fry takes more surely, a still catfish less.
      const fry = await rollDrift(session, {
        light: "calm",
        roll: { preroll: { speciesId: "netcloud_fry", base: 0.2 } },
      });
      const cat = await rollDrift(session, {
        light: "calm",
        roll: { preroll: { speciesId: "downcast_catfish", base: 0.45 } },
      });
      check(
        near(fry.drift.preroll, Math.min(0.9, 2 * fry.float.preroll), 1e-9) &&
          fry.drift.preroll > fry.float.preroll,
        `fry take ${fry.float.preroll} -> ${fry.drift.preroll}`,
      );
      check(
        near(cat.drift.preroll, cat.float.preroll / 2, 1e-9),
        `catfish take ${cat.float.preroll} -> ${cat.drift.preroll}`,
      );
      // 3. Out of the drift: the same odds on both.
      const out = await session.eval(([x, z]) => window.__gw.player.teleport({ x, z }, 0), [52, -14]);
      void out;
      const away = await rollDrift(session, { light: "calm", roll: {} });
      check(
        !away.drift.onDrift && sameJson(away.drift.shares, away.float.shares),
        `out of the drift the odds moved: ${JSON.stringify(away)}`,
      );
      // 4. Under a lure the Drift Float does not fish.
      const lure = await session.eval(() => {
        const loop = window.__gw.progression.loop;
        loop.fitDepth("drift");
        loop.state().lures.includes("seedpod_twirl") || loop.state().lures.push("seedpod_twirl");
        loop.changeHook({ lure: "seedpod_twirl" });
        const fishes = loop.driftFishes();
        loop.changeHook({ lure: null, bait: "spore_cake" });
        loop.fitDepth("float");
        return fishes;
      });
      check(lure === false, "the Drift Float fished under a lure");
      return `drift x2, still x0.5 across ${kinds.length} kinds; takes ${fry.float.preroll} -> ${fry.drift.preroll}, ${cat.float.preroll} -> ${cat.drift.preroll}`;
    },
  },

  {
    name: "Drift Float: cast into the drift it rides towards the eddy, paying out line, and holds at the line's length and at the drift's end; cast beside it, it stays put",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: withDriftFloat(true),
    timeoutMs: 480_000,
    async run(session) {
      await session.sail({ water: "sporewood" });
      await session.eval(() => window.__gw.progression.loop.changeHook({ bait: "spore_cake" }));
      // 1. A cast at the line's length less 0.4 m, the raft upstream on the drift: it rides, then holds at its length.
      const { cast: reach, ...long } = await castAndRide(session, { k: 0.8, back: null }, (f) => f.held, 40);
      check(reach.ok, `the cast at the line's length was refused: ${JSON.stringify(reach)}`);
      check(
        long.first?.riding && long.last?.held && long.last.travel > 0.2 && long.last.travel < 1.2,
        `at the line's length: ${JSON.stringify({ reach, long })}`,
      );
      check(
        Math.abs(Math.hypot(long.last.x - reach.raft.x, long.last.z - reach.raft.z) - long.last.reach) < 0.25,
        `it did not hold at the line's length: ${JSON.stringify({ reach, last: long.last })}`,
      );
      // 2. A cast 0.5 m short of the eddy: it rides to the drift's end and holds there.
      await lineIn(session);
      const { cast: end, ...ends } = await castAndRide(session, { fromEnd: 0.5, back: 8 }, (f) => f.held, 40);
      check(end.ok, `the cast near the end was refused: ${JSON.stringify(end)}`);
      check(
        ends.last?.held && Math.hypot(ends.last.x - end.eddy.x, ends.last.z - end.eddy.z) < 2.2,
        `at the drift's end: ${JSON.stringify({ end, ends })}`,
      );
      // 3. Cast 8 m beside the drift: a plain float, it does not move.
      await lineIn(session);
      const { cast: side, ...stays } = await castAndRide(
        session,
        { k: 0.5, back: 8, aside: 8 },
        () => !1,
        12,
      );
      check(side.ok, `the cast beside the drift was refused: ${JSON.stringify(side)}`);
      check(
        !stays.first?.riding &&
          Math.hypot(stays.last.x - side.target.x, stays.last.z - side.target.z) < 0.05 &&
          !(stays.last.travel > 0),
        `beside the drift: ${JSON.stringify({ side, stays })}`,
      );
      return `held after ${long.last.travel} m at its ${long.last.reach} m line; held at the end after ${ends.last.travel} m`;
    },
  },

  {
    name: "seedfall: from evening 2, once an evening, ten sighs 2.2 s apart from 1 s into dusk with the first seedfall's line once and the plain line after; her time is three minutes from the first sigh; never in Mossmere, and the legend never takes the old bulb",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 480_000,
    async run(session, { browser, page }) {
      await session.sail({ water: "sporewood" });
      await listenForToasts(session);
      const none = await atDusk(session, 6, { evening: 1 });
      check(!none.midnight?.struck, `a seedfall on evening 1: ${JSON.stringify(none.midnight)}`);
      await atDusk(session, SEEDFALL.at - 0.5, { evening: 2 });
      const struck = [];
      for (let k = 0; k < SEEDFALL.strokes; k++) {
        const now = await atDusk(session, SEEDFALL.at + k * SEEDFALL.gap + 0.05);
        struck.push(now.midnight?.struck ?? 0);
      }
      check(sameJson(struck, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), `sighs counted at each due time: ${struck}`);
      let toasts = await toastsSeen(session);
      check(
        toasts.filter((t) => t === SEEDFALL_FIRST).length === 1 && !toasts.includes(SEEDFALL_LINE),
        `the first seedfall's line: ${JSON.stringify(toasts)}`,
      );
      // Once an evening: back before the sighs and through them again, nothing more.
      await atDusk(session, SEEDFALL.at + 0.05);
      const again = await atDusk(session, SEEDFALL.at + 4);
      toasts = await toastsSeen(session);
      check(
        again.midnight.struck === SEEDFALL.strokes && toasts.filter((t) => t === SEEDFALL_FIRST).length === 1,
        `the seedfall came again: ${JSON.stringify({ again, toasts })}`,
      );
      // Her time: from the first sigh for three minutes, through dusk into the night (dusk is 20 s long).
      const open = await session.eval(
        async ([sf]) => {
          const g = window.__gw,
            D = g.data,
            run = g.state.run,
            at = (phase, t) => {
              run.phase = phase;
              run.phaseTime = t;
              return { clock: D.huntClock(run, D.LOOP.hunts.sporewood.time), open: D.herTimeOpen(run) };
            },
            out = {
              before: at("dusk", sf.at - 0.2),
              first: at("dusk", sf.at + 0.1),
              dark: at("gloomtide", 5),
              last: at("gloomtide", sf.at + sf.herTime - sf.dusk - 0.2),
              after: at("gloomtide", sf.at + sf.herTime - sf.dusk + 0.3),
            };
          g.debug.setPhase("gloomtide");
          run.phaseTime = sf.at + sf.herTime - sf.dusk + 1;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          return out;
        },
        [SEEDFALL],
      );
      check(
        !open.before.open && open.first.open && open.dark.open && open.last.open && !open.after.open,
        `her time: ${JSON.stringify(open)}`,
      );
      check(
        near(open.dark.clock, SEEDFALL.dusk + 5, 1e-9),
        `the clock runs on into the night: ${JSON.stringify(open)}`,
      );
      toasts = await toastsSeen(session);
      check(toasts.includes(SEEDFALL_STILL), `the end of her time has no line: ${JSON.stringify(toasts)}`);
      // The next evening's seedfall has the plain line.
      await atDusk(session, SEEDFALL.at - 0.5, { evening: 3 });
      await atDusk(session, SEEDFALL.at + 0.05);
      toasts = await toastsSeen(session);
      check(toasts.includes(SEEDFALL_LINE), `the later seedfall's line: ${JSON.stringify(toasts)}`);
      // The legend takes no Glowcap Bulb and no Spore Cake (her hunt's rule: only a Capseed under the Drift Float).
      const legend = await session.eval(() => {
        const d = window.__gw.debug;
        return {
          bulb: d.fishLegendRoll({ place: "mothers_cup", bait: "glowcap_bulb", rolls: 0 })?.chance ?? null,
          cake: d.fishLegendRoll({ place: "mothers_cup", bait: "spore_cake", rolls: 0 })?.chance ?? null,
        };
      });
      check(legend.bulb === 0 && legend.cake === 0, `the legend's bait rule: ${JSON.stringify(legend)}`);
      // Mossmere: no seedfall at dusk.
      const moss = await GameSession.open(browser, {
        page,
        save: JSON.stringify(readFixture("mid-mossmere")),
        debug: true,
        viewport: VIEWPORT,
      });
      try {
        await moss.boot();
        await moss.sail();
        const m = await atDusk(moss, SEEDFALL.at + 3, { evening: 4 });
        check(!m.midnight?.struck && !m.drift?.pods, `a seedfall in Mossmere: ${JSON.stringify(m)}`);
        await moss.collectGameErrors();
        check(!moss.errors.length, `errors in Mossmere: ${moss.errors.join("; ")}`);
      } finally {
        await moss.close();
      }
      return `none on evening 1; ten sighs on evening 2, her time ${open.first.clock.toFixed(1)} to ${open.last.clock.toFixed(1)} s`;
    },
  },

  {
    name: "Seed Pouch: in the seedfall and her time the raft gathers each pod within 3 m as a Capseed, up to three, with the first one's line; without the pouch pods just drift",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: withDriftFloat(false),
    timeoutMs: 480_000,
    async run(session) {
      await session.sail({ water: "sporewood" });
      await listenForToasts(session);
      // Without the pouch: a pod floats by and nothing is gathered.
      await session.eval(() => {
        const L = window.__gw.progression.loop.state();
        L.parts = L.parts.filter((id) => id !== "seed_pouch");
      });
      const plain = await gatherAt(session, 0, { evening: 4, tau: 45 });
      check(
        plain.capseed === 0 && !plain.taken.length,
        `gathered without the pouch: ${JSON.stringify(plain)}`,
      );
      // The pouch given away from the pods, before the next evening's seedfall.
      await session.eval(() => {
        const g = window.__gw;
        g.player.teleport({ x: 42, z: 20 }, 0);
        g.debug.setPhase("calm");
        g.progression.loop.state().parts.push("seed_pouch");
      });
      // Pods from sighs far apart (the 1st, 6th and 10th), so each is gathered alone; then a fourth with a full pouch.
      const got = [];
      for (const [k, i] of [0, 7, 13, 3].entries())
        got.push(await gatherAt(session, i, { evening: 5, tau: 45 + k, empty: k === 0 }));
      // Every pod in reach is gathered, one Capseed each, until the pouch holds three; then none.
      check(
        got[0].capseed >= 1 &&
          got.every((g, k) => g.capseed === g.taken.length && (k === 0 || g.capseed >= got[k - 1].capseed)) &&
          got[got.length - 1].capseed === 3,
        `gathered: ${JSON.stringify(got)}`,
      );
      // Pods more than 3 m off are left alone (a fresh evening, room in the pouch).
      const far = await gatherAt(session, 13, { evening: 6, tau: 45, off: 6, empty: true });
      check(far.nearest > 3 && far.capseed === 0, `a pod over 3 m off was gathered: ${JSON.stringify(far)}`);
      // After her time, pods sink and are not gathered.
      const late = await gatherAt(session, 1, { evening: 7, tau: SEEDFALL.herTime + 1, empty: true });
      check(late.capseed === 0, `a pod gathered after her time: ${JSON.stringify(late)}`);
      const toasts = await toastsSeen(session);
      check(
        toasts.filter((t) => t === CAPSEED_FIRST).length === 1,
        `the first Capseed's line: ${JSON.stringify(toasts)}`,
      );
      return `pods gathered ${got.map((g) => g.capseed).join(", ")}`;
    },
  },

  {
    name: "Seed Pouch: a Capseed fits, who bites follows its column, the bait chip counts it, and Capseeds spoil at the tally with a line",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: withDriftFloat(false),
    timeoutMs: 600_000,
    async run(session) {
      await session.sail({ water: "sporewood" });
      const r = await session.eval(() => {
        const g = window.__gw,
          loop = g.progression.loop,
          d = g.debug;
        g.state.run.bait.capseed = 2;
        const fit = loop.changeHook({ bait: "capseed" });
        d.setPhase("calm");
        const cake = d.fishPoolRoll(1, { bait: "spore_cake" }).shares,
          seed = d.fishPoolRoll(1, { bait: "capseed" }).shares;
        return { fit, cake, seed, takers: g.data.CATCH_V3?.items?.capseed?.species ?? [] };
      });
      check(r.fit?.ok === true && r.fit.count === 2, `a Capseed did not fit: ${JSON.stringify(r.fit)}`);
      check(
        r.takers.includes("sporebelly_puffer") &&
          r.takers.includes("velvet_ray") &&
          !r.takers.includes("lostsea_mackerel"),
        `the Capseed's takers: ${r.takers}`,
      );
      const seen = Object.keys(r.seed).filter((id) => r.seed[id] > 0);
      check(
        seen.length > 0 && seen.every((id) => CAPSEED_FISH.includes(id)),
        `bites on a Capseed: ${JSON.stringify(r.seed)}`,
      );
      check(
        Object.keys(r.cake).some((id) => r.cake[id] > 0 && !CAPSEED_FISH.includes(id)),
        `every Spore Cake fish takes a Capseed here, so the test proves nothing: ${JSON.stringify(r.cake)}`,
      );
      const tray = await rigTray(session, "bait");
      await closeTackle(session);
      check(
        tray?.chips.some((c) => c.key === "capseed" && c.on) &&
          /Capseed/.test(tray.text.capseed) &&
          /2/.test(tray.text.capseed),
        `the bait tray: ${JSON.stringify(tray)}`,
      );
      check(sameJson(tray.lines, [CAPSEED_GOOD, CAPSEED_COST]), `the Capseed's lines: ${tray.lines}`);
      // The tally: they spoil, with a line, and the hook goes back to a bait in stock.
      await session.eval(() => window.__gw.player.teleport({ x: 42, z: 20 }, 0));
      const card = await tallyCardText(session);
      const after = await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        return {
          capseed: s.bait?.sporewood?.capseed ?? 0,
          fitted: s.fitted?.bait ?? null,
          spoiled: s.lastTrip?.spoiled ?? 0,
        };
      });
      check(card.includes(CAPSEED_SPOILED), `the tally card: ${card}`);
      check(
        after.capseed === 0 && after.spoiled === 2 && after.fitted === "spore_cake",
        `after the tally: ${JSON.stringify(after)}`,
      );
      return `${seen.length} kinds bite a Capseed here; spoiled ${after.spoiled}`;
    },
  },
  {
    name: "rig picture in Sporewood: with the Drift Float its Depth part offers the Cork Float and the Drift Float with their lines and draws the quill and its sail; a Capseed is drawn on the hook",
    fixture: "sporewood-crossed",
    debug: true,
    editSave(save) {
      withDriftFloat(true)(save);
      save.meta.loop.bait.sporewood = { ...save.meta.loop.bait.sporewood, capseed: 2 };
      save.meta.loop.fitted = { ...save.meta.loop.fitted, bait: "capseed", lure: null };
    },
    async run(session) {
      await session.toHome();
      const row = await depthRow(session);
      await closeTackle(session);
      check(
        sameJson(row?.chips, [
          { key: "cork_float", on: false },
          { key: DRIFT_FLOAT, on: true },
        ]),
        `the Depth row: ${JSON.stringify(row)}`,
      );
      check(sameJson(row.lines, [DRIFT_GOOD, DRIFT_COST]), `the Drift Float's lines: ${row.lines}`);
      const r = await rigScreen(session);
      const quill = await session.eval(() => ({
        sail: !!document.querySelector(".gw-rig .gw-rig-moss"),
        depth: document.querySelector(".gw-rig")?.dataset.depth ?? null,
      }));
      await closeTackle(session);
      check(
        sameJson(
          r.nodes.map((n) => n.part),
          ["rod", "reel", "line", "depth", "bait"],
        ) &&
          r.nodes[3].key === DRIFT_FLOAT &&
          r.nodes[4].key === "capseed" &&
          r.drawn.cork &&
          !r.drawn.lead &&
          quill.sail,
        `the picture: ${JSON.stringify({ r, quill })}`,
      );
      return `${r.nodes.map((n) => `${n.part}:${n.name}`).join(", ")}`;
    },
  },

  {
    name: "Sporewood saves: an old save loads with the Cork Float and its sales read from what it holds; the Drift Float fitted and the pouch survive a save and reload",
    fixture: "sporewood-crossed",
    debug: true,
    async run(session, { fixture, page, browser }) {
      await session.toHome();
      const old = await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        return { sold: s.sold, depth: s.fitted.depth, parts: s.parts, bait: s.bait.sporewood };
      });
      check(
        sameJson(old.sold, ["mossmere", "sporewood"]) &&
          old.depth === "float" &&
          !old.parts.includes(DRIFT_FLOAT) &&
          sameJson(old.bait, fixture.meta.loop.bait.sporewood),
        `the old save: ${JSON.stringify(old)}`,
      );
      await session.eval(() => {
        const L = window.__gw.progression.loop;
        L.state().parts.push("drift_float", "seed_pouch");
        L.fitDepth("drift");
      });
      await session.sail({ water: "sporewood" });
      const saved = await session.saved();
      const again = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await again.boot();
        // Saved on the water, so Continue goes back out on it.
        await again.sail({ water: "sporewood" });
        const back = await again.eval(() => {
          const s = window.__gw.progression.loop.state();
          return {
            depth: s.fitted.depth,
            parts: s.parts,
            sold: s.sold,
            rigs: s.rigs.map((r) => r.depth),
            fishes: window.__gw.progression.loop.driftFishes(),
          };
        });
        check(
          back.depth === "drift" &&
            back.fishes === true &&
            back.parts.includes(DRIFT_FLOAT) &&
            back.parts.includes(SEED_POUCH) &&
            back.rigs.includes("drift"),
          `after a reload: ${JSON.stringify(back)}`,
        );
        await again.collectGameErrors();
        check(!again.errors.length, `errors after reloading: ${again.errors.join("; ")}`);
      } finally {
        await again.close();
      }
      return `old save sold in ${old.sold.join(" and ")}; the Drift Float stays fitted`;
    },
  },
  {
    name: "worm bunch: Murk sells it at 20 clams for 10 with its new name and line, an old save's Heartmoss is the same count of Worm Bunch, and a cast spends one like any bait",
    fixture: "mid-mossmere",
    debug: true,
    async run(session, { fixture }) {
      const held = fixture.meta.loop.bait.mossmere[BUNCH];
      check(held > 0, "the fixture holds no Heartmoss, so the test proves nothing");
      await session.toHome();
      const shelf = await session.eval((id) => {
        const loop = window.__gw.progression.loop,
          tabs = loop.shelf().tabs,
          card = tabs.flatMap((t) => t.items || []).filter((c) => c.baitId === id);
        return {
          cards: card.map((c) => ({ id: c.id, tab: c.tab, name: c.name, line: c.line, price: c.price })),
          count: loop.state().bait.mossmere[id],
          baitTab: (tabs.find((t) => t.id === "bait")?.items || []).map((c) => c.id),
        };
      }, BUNCH);
      check(shelf.count === held, `the save holds ${shelf.count} Worm Bunch, the fixture ${held} Heartmoss`);
      const [card] = shelf.cards;
      check(shelf.cards.length === 1 && card.tab === "bait", `shelf cards: ${JSON.stringify(shelf)}`);
      check(
        card.name === "Worm Bunch" && card.line === BUNCH_LINE && card.price === 20,
        `the shelf card: ${JSON.stringify(card)}`,
      );
      const bought = await session.eval((cardId) => {
        const loop = window.__gw.progression.loop;
        window.__gw.debug.loop.giveClams(100);
        const before = loop.state().clams,
          ok = loop.buy(cardId)?.ok === true;
        return { ok, paid: before - loop.state().clams, count: loop.state().bait.mossmere.heartmoss };
      }, card.id);
      check(
        bought.ok && bought.paid === 20 && bought.count === held + 10,
        `buying a Worm Bunch: ${JSON.stringify(bought)}`,
      );
      // On the water: a cast spends one, as with Mire Worms, and an early reel-in gives it back.
      await session.sail();
      const cast = await session.eval((id) => {
        const g = window.__gw,
          run = g.state.run;
        g.progression.loop.changeHook({ bait: id });
        const before = run.bait[id],
          spent = g.progression.consumeBait(),
          after = run.bait[id],
          refunded = g.progression.refundBait(id) === true;
        return {
          before,
          spent,
          after,
          refunded,
          back: run.bait[id],
          legend: g.data.BAITS.find((b) => b.id === id),
        };
      }, BUNCH);
      check(
        cast.spent === BUNCH && cast.after === cast.before - 1,
        `a cast did not spend one: ${JSON.stringify(cast)}`,
      );
      check(cast.refunded && cast.back === cast.before, `no refund: ${JSON.stringify(cast)}`);
      check(
        cast.legend.legend === false &&
          !("consumeOnCast" in cast.legend) &&
          !("legendBiteChance" in cast.legend) &&
          cast.legend.name === "Worm Bunch",
        `its record: ${JSON.stringify(cast.legend)}`,
      );
      return `${held} Heartmoss -> ${shelf.count} Worm Bunch; "${card.name}" at ${card.price}; ${cast.before} -> ${cast.after} on a cast, refunded`;
    },
  },

  {
    name: "worm bunch: who bites follows the Bunch column (no Dusk Minnow or Reedjaw Pike, carp and sturgeon yes), and the tackle screen shows its two lines",
    fixture: "legend-sold",
    debug: true,
    async run(session) {
      // An older save that sold her has Hob's Lamp: taken away here, so the rolls compare with the build before it.
      await dropLamp(session);
      await session.sail();
      const rolls = await session.eval((id) => {
        const d = window.__gw.debug,
          out = {};
        for (const light of ["calm", "gloomtide"]) {
          d.setPhase(light);
          out[light] = {
            worm: d.fishPoolRoll(1, { bait: "mireworm" }).shares,
            bunch: d.fishPoolRoll(1, { bait: id }).shares,
            spanWorm: d.fishPoolRoll(1, { place: "under_the_span", bait: "mireworm" }).shares,
            spanBunch: d.fishPoolRoll(1, { place: "under_the_span", bait: id }).shares,
          };
        }
        return out;
      }, BUNCH);
      let wormSmall = 0;
      for (const [light, r] of Object.entries(rolls)) {
        for (const fish of ["dusk_minnow", "reedjaw_pike"]) {
          wormSmall += r.worm[fish] > 0 ? 1 : 0;
          check(!(r.bunch[fish] > 0), `${light}: ${fish} bites a Worm Bunch (${r.bunch[fish]})`);
        }
        check(r.bunch.weeping_carp > 0, `${light}: no Weeping Carp on a Worm Bunch`);
        check(r.spanBunch.bridgechain_sturgeon > 0, `${light}: no Bridgechain Sturgeon on a Worm Bunch`);
        check(
          r.spanBunch.bridgechain_sturgeon > r.spanWorm.bridgechain_sturgeon,
          `${light}: a sturgeon (grade 3) is no likelier on a Worm Bunch than on worms`,
        );
      }
      check(wormSmall > 0, "neither small fish bites worms here, so the test proves nothing");
      const fit = await session.eval(
        (id) => window.__gw.progression.loop.changeHook({ bait: id })?.ok === true,
        BUNCH,
      );
      const tray = await rigTray(session, "bait");
      const row = {
        fit,
        chip: tray?.text[BUNCH] ?? null,
        on: !!tray?.chips.find((c) => c.key === BUNCH)?.on,
        lines: tray?.lines ?? [],
      };
      await closeTackle(session);
      check(row.fit && row.on && /Worm Bunch/.test(row.chip), `chip: ${JSON.stringify(row)}`);
      check(JSON.stringify(row.lines) === JSON.stringify([BUNCH_GOOD, BUNCH_COST]), `lines: ${row.lines}`);
      return `carp ${rolls.calm.bunch.weeping_carp.toFixed(3)}, sturgeon ${rolls.calm.spanWorm.bridgechain_sturgeon.toFixed(3)} -> ${rolls.calm.spanBunch.bridgechain_sturgeon.toFixed(3)}; no minnow or pike; chip "${row.chip}"`;
    },
  },

  {
    name: "the thief's bait: on the lead a Live Minnow gives her 1 in 3 and a Worm Bunch 1 in 6; never on the Cork Float, under a lure or on any other bait; the Odds sheet agrees",
    fixture: "legend-sold",
    debug: true,
    editSave: withLead(true),
    async run(session) {
      // An older save that sold her has Hob's Lamp: taken away here, so the rolls compare with the build before it.
      await dropLamp(session);
      await session.sail();
      const N = 6000;
      await session.eval(() => (window.__gw.state.run.bait.live_minnow = 2));
      const live = await legendBite(session, "live_minnow", N),
        bunch = await legendBite(session, BUNCH, N);
      check(
        live.species === LEGEND_ID && live.onLead,
        `not her, or not on the lead: ${JSON.stringify(live)}`,
      );
      check(near(live.chance, 1 / 3, 1e-12), `Live Minnow on the lead: ${live.chance}`);
      check(near(bunch.chance, 1 / 6, 1e-12), `Worm Bunch on the lead: ${bunch.chance}`);
      // The seeded rolls land near their chance (about five standard deviations).
      check(Math.abs(live.hits - N / 3) < 5 * Math.sqrt((N * 2) / 9), `live hits ${live.hits} of ${N}`);
      check(Math.abs(bunch.hits - N / 6) < 5 * Math.sqrt((N * 5) / 36), `bunch hits ${bunch.hits} of ${N}`);
      for (const bait of ["mireworm", "lumen_moss", "cut_strip", "bare", null]) {
        const r = await legendBite(session, bait, 200);
        check(r.chance === 0 && r.hits === 0, `${bait} on the lead: ${JSON.stringify(r)}`);
      }
      // On the Cork Float, and under a lure with the lead still fitted.
      await session.eval(() => window.__gw.progression.loop.fitDepth("float"));
      for (const bait of ["live_minnow", BUNCH]) {
        const r = await legendBite(session, bait, 200);
        check(!r.onLead && r.chance === 0 && r.hits === 0, `${bait} on the float: ${JSON.stringify(r)}`);
      }
      await session.eval(() => {
        const loop = window.__gw.progression.loop;
        loop.fitDepth("lead");
        loop.state().lures.includes("feather_fly") || loop.state().lures.push("feather_fly");
        loop.changeHook({ lure: "feather_fly" });
      });
      for (const bait of ["live_minnow", BUNCH]) {
        const r = await legendBite(session, bait, 200);
        check(r.chance === 0 && r.hits === 0, `${bait} under a lure: ${JSON.stringify(r)}`);
      }
      // The Odds sheet (she has been landed, so she has a row) reads the same rule: the Bell Pool by night,
      // the only light her row is listed under.
      const sheet = await session.eval((id) => {
        const loop = window.__gw.progression.loop,
          share = (bait, depth) => {
            loop.changeHook({ lure: null, bait });
            loop.fitDepth(depth);
            return (
              loop.sheet({ place: "bell_pool", light: "night" })?.odds?.rows?.find((r) => r.id === id)
                ?.share ?? 0
            );
          };
        loop.markLifted("bell_pool");
        return {
          live: share("live_minnow", "lead"),
          bunch: share("heartmoss", "lead"),
          worm: share("mireworm", "lead"),
          bunchFloat: share("heartmoss", "float"),
        };
      }, LEGEND_ID);
      check(
        near(sheet.live, 1 / 3, 1e-9) &&
          near(sheet.bunch, 1 / 6, 1e-9) &&
          sheet.worm === 0 &&
          sheet.bunchFloat === 0,
        `her Odds row: ${JSON.stringify(sheet)}`,
      );
      return `live ${live.hits}/${N}, bunch ${bunch.hits}/${N}; float, lure and other baits 0; Odds ${sheet.live.toFixed(4)} and ${sheet.bunch.toFixed(4)}`;
    },
  },

  {
    name: "the thief's bait: Sporewood's legend takes only a Capseed under the Drift Float, at 1 in 3; never the old Glowcap Bulb, Spore Cake or the Cork Float, lead or not",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: (save) => (withLead(true)(save), withDriftFloat(true)(save)),
    async run(session) {
      await session.sail({ water: "sporewood" });
      const seed = await legendBite(session, "capseed", 600),
        bulb = await legendBite(session, "glowcap_bulb", 50),
        cake = await legendBite(session, "spore_cake", 50);
      check(
        seed.species === "drifting_grove" &&
          Math.abs(seed.chance - 1 / 3) < 1e-9 &&
          seed.hits > 160 &&
          seed.hits < 240,
        `a Capseed on the Drift Float: ${JSON.stringify(seed)}`,
      );
      check(bulb.chance === 0 && bulb.hits === 0, `the bulb: ${JSON.stringify(bulb)}`);
      check(cake.chance === 0 && cake.hits === 0, `Spore Cake: ${JSON.stringify(cake)}`);
      await session.eval(() => window.__gw.progression.loop.fitDepth("float"));
      const still = await legendBite(session, "capseed", 50);
      check(still.chance === 0 && still.hits === 0, `a Capseed on the Cork Float: ${JSON.stringify(still)}`);
      return `Capseed on the drift ${seed.hits}/600, bulb, cake and the Cork Float 0`;
    },
  },

  ...FIXTURE_NAMES.map((name) => ({
    name: `${name} loads and reaches play without errors`,
    fixture: name,
    run: (session, { fixture }) => continueToPlay(session, fixture),
  })),

  {
    name: "legend-sold: the journal and the catch record name the Bellhead Catfish",
    fixture: "legend-sold",
    debug: true,
    async run(session) {
      await session.toHome();
      const shown = [];
      const expectName = (where, text) => {
        check(
          text.includes(NEW_LEGEND_NAME),
          `${where} does not show "${NEW_LEGEND_NAME}": ${text.slice(0, 300)}`,
        );
        check(
          !OLD_LEGEND_WORDS.test(text),
          `${where} still shows the old name or epithet: ${text.slice(0, 300)}`,
        );
        shown.push(where);
      };
      // Her journal entry (the species page the Giants list and the lake page open).
      await session.eval(() => window.__gw.ui.openJournal({ sel: "belled_matriarch" }));
      await session.waitFor("her journal entry", 10_000, () => !!document.querySelector(".gw-jr-detail h3"));
      const entry = await visibleText(session, ".gw-jr-detail");
      expectName("journal entry", entry);
      check(
        /wels catfish/i.test(entry),
        `her journal lore does not read as a catfish: ${entry.slice(0, 300)}`,
      );
      // The Prints and Giants tabs, which record her catch.
      for (const tab of ["prints", "giants"]) {
        await session.eval((t) => window.__gw.ui.openJournal({ tab: t }), tab);
        await session.pause(800);
        expectName(`journal ${tab} tab`, await visibleText(session, ".gw-m-catalogue"));
      }
      await session.eval(() => window.__gw.ui.closeAll());
      // The catch card when she is landed (again) on this save.
      await session.sail();
      check(
        await session.eval(() => window.__gw.debug.instantCatch("belled_matriarch")),
        "instantCatch(belled_matriarch) refused",
      );
      await session.waitFor("her catch card", 30_000, () =>
        [...document.querySelectorAll("button")].some(
          (b) => /Keep|Let go/.test(b.textContent) && b.getBoundingClientRect().width > 0,
        ),
      );
      expectName("catch card", await visibleText(session, ".gw-modal"));
      return `checked: ${shown.join(", ")}`;
    },
  },

  {
    name: 'built page: no player-facing "Matriarch" or old epithet',
    browser: false,
    run(_, { page }) {
      const html = readFileSync(page, "utf8");
      const hits = playerFacingMatches(html);
      check(hits.length === 0, `${hits.length} found:\n    ${hits.join("\n    ")}`);
      const named = html.split(NEW_LEGEND_NAME).length - 1;
      check(
        named >= 2,
        `"${NEW_LEGEND_NAME}" appears ${named} times in the page, expected the game and field guide`,
      );
      return `"${NEW_LEGEND_NAME}" appears ${named} times`;
    },
  },

  {
    name: "hunt rules: an old save gains the hunt record; on Braided Gut she is always lost, with the line message, the lesson saved and no wound",
    fixture: "mid-mossmere",
    debug: true,
    async run(session, { fixture }) {
      // The old save (made before the hunt record existed) loads and gains it, the rest kept.
      check(fixture.meta.loop.hunt === undefined, "the fixture already has a hunt record");
      const loaded = await legendRecord(session);
      // (The record has grown with the hunt: here only its first field and the unfound water matter.)
      check(
        loaded.hunt?.mossmere?.lineLesson === false &&
          loaded.hunt.mossmere.sketches?.map === 0 &&
          loaded.hunt.mossmere.found === false,
        `the loaded save's hunt record: ${JSON.stringify(loaded.hunt)}`,
      );
      await session.toHome();
      const written = JSON.parse(await session.saved());
      check(
        written.meta.loop.hunt?.mossmere?.lineLesson === false,
        `the written save's hunt record: ${JSON.stringify(written.meta.loop.hunt)}`,
      );
      check(written.meta.loop.evenings === fixture.meta.loop.evenings, "the rest of the save was not kept");
      const tackle = await buyAtHome(session, ["line:1"]);
      check(tackle.line === 1, `the line is tier ${tackle.line}, expected Braided Gut (1)`);
      // The hook and leader that hold her, so the line is the part that breaks.
      await fitHerParts(session);
      await session.sail();
      // Forced to "land": a line too weak for her must still lose.
      const hooked = await hookAndPlayOut(session, LEGEND_ID, "land");
      check(hooked.p === 0, `landing chance on Braided Gut is ${hooked.p}, expected 0`);
      check(hooked.escape, "she was landed on Braided Gut");
      check(
        hooked.escape.legendLossReason === "line",
        `escape reason ${hooked.escape.legendLossReason}, expected line`,
      );
      const shown = await escapeLine(session);
      check(shown === LINE_LOSS_TEXT, `escape line "${shown}", expected "${LINE_LOSS_TEXT}"`);
      const after = await legendRecord(session);
      check(
        after.hunt?.mossmere?.lineLesson === true,
        `the lesson was not set: ${JSON.stringify(after.hunt)}`,
      );
      check(after.wounds === 0, `a loss to the line added a wound (${after.wounds})`);
      const saved = JSON.parse(await session.saved());
      check(saved.meta.loop.hunt?.mossmere?.lineLesson === true, "the lesson is not in the written save");
      check(!saved.meta.legendWounds?.[LEGEND_ID], "the written save has a wound for her");
      return `old save gained the record; p 0, "${shown}", lineLesson saved, no wound`;
    },
  },

  {
    name: "hunt rules: landing odds and caps (her 0.75 and the line rule on the odds page; the Grove's 0.5; ordinary fish)",
    fixture: "legend-sold",
    debug: true,
    async run(session) {
      await session.toHome();
      // The journal's odds for her follow the fitted line: nothing on Braided Gut, a chance on Waxed Silk.
      await buyAtHome(session, ["line:1"]);
      const gutOdds = await journalOdds(session);
      check(/(^|\D)0%/.test(gutOdds), `the journal odds on Braided Gut do not read 0%: ${gutOdds}`);
      const tackle = await buyAtHome(session, ["line:2"]);
      check(tackle.line === 2, `the line is tier ${tackle.line}, expected Waxed Silk (2)`);
      const silkOdds = await journalOdds(session);
      const silkPct = Number(silkOdds.match(/(\d+)%/)?.[1]);
      check(silkPct > 0 && silkPct <= 75, `the journal odds on Waxed Silk read ${silkOdds}`);
      const r = await session.eval((id) => {
        const parts = (species, cls, hold, strike, wounds = 0) =>
          window.__gw.data.catchParts(species, cls, { hold }, { strike, wounds });
        const strong = { rod: 1000, line: 1000, reel: 1000 };
        return {
          ceiling: parts(id, "legend", strong, "clean"),
          fullKit: parts(id, "legend", { rod: 5, line: 5, reel: 5 }, "clean", 3),
          silkAlone: parts(id, "legend", { rod: 0, line: 5, reel: 0 }, "struck"),
          onGut: parts(id, "legend", { rod: 1000, line: 2, reel: 1000 }, "clean", 3),
          grove: parts("drifting_grove", "legend", strong, "clean"),
          groveTwine: parts("drifting_grove", "legend", { rod: 5, line: 0, reel: 5 }, "clean"),
          pikeTwine: parts("reedjaw_pike", "trophy", { rod: 5, line: 0, reel: 5 }, "clean"),
        };
      }, LEGEND_ID);
      check(r.ceiling.cap === LANDING_CAP, `her cap is ${r.ceiling.cap}, expected ${LANDING_CAP}`);
      check(r.ceiling.p <= LANDING_CAP && r.ceiling.p > 0.74, `her ceiling is ${r.ceiling.p}`);
      check(Math.abs(r.fullKit.p - 0.728) < 0.001, `full kit, 3 wounds: ${r.fullKit.p}, expected 0.728`);
      check(
        Math.abs(r.silkAlone.p - 0.3937) < 0.001,
        `Waxed Silk alone, struck: ${r.silkAlone.p}, expected 0.3937`,
      );
      check(
        r.onGut.p === 0 && r.onGut.landingBlockedBy === "line",
        `on Braided Gut: ${JSON.stringify(r.onGut)}`,
      );
      check(
        r.grove.cap === 0.5 && r.grove.p <= 0.5 && r.grove.p > 0.49,
        `the Grove: ${JSON.stringify(r.grove)}`,
      );
      // Sporewood's hunt gives her a line rule too: nothing short of the Mothsilk lands her.
      check(
        r.groveTwine.p === 0 && r.groveTwine.landingBlockedBy === "line",
        `the Grove on Twine: ${JSON.stringify(r.groveTwine)}`,
      );
      check(
        r.pikeTwine.p > 0 && r.pikeTwine.cap === 0.88 && !r.pikeTwine.landingBlockedBy,
        `pike: ${JSON.stringify(r.pikeTwine)}`,
      );
      return `journal ${gutOdds.match(/\d+%/)?.[0]} on Braided Gut, ${silkPct}% on Waxed Silk; her ceiling ${r.ceiling.p.toFixed(4)}; Grove cap ${r.grove.cap}`;
    },
  },

  {
    name: "hunt rules: on Waxed Silk a lost fight says so and wounds her",
    fixture: "legend-sold",
    debug: true,
    async run(session) {
      await session.toHome();
      await buyAtHome(session, ["line:1", "line:2"]);
      await fitHerParts(session);
      await session.sail();
      const lost = await hookAndPlayOut(session, LEGEND_ID, "lose");
      check(lost.p > 0 && lost.p <= LANDING_CAP, `landing chance on Waxed Silk is ${lost.p}`);
      check(
        lost.escape?.legendLossReason === "fight",
        `escape reason ${lost.escape?.legendLossReason}, expected fight`,
      );
      const shown = await escapeLine(session);
      check(shown === FIGHT_LOSS_TEXT, `escape line "${shown}", expected "${FIGHT_LOSS_TEXT}"`);
      const record = await legendRecord(session);
      check(record.wounds === 1, `a lost fight gave ${record.wounds} wounds, expected 1`);
      check(record.hunt?.mossmere?.lineLesson === false, "a lost fight on Waxed Silk set the line lesson");
      return `lost at p ${lost.p.toFixed(3)}, "${shown}", wounds 1`;
    },
  },

  {
    name: "hunt rules: on Waxed Silk she can be landed; each landing makes her next fight 2 harder, up to 10, and her Odds row and the Journal's odds are the fight's own chance; the save keeps the count",
    fixture: "legend-sold",
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      await session.toHome();
      await buyAtHome(session, ["line:1", "line:2"]);
      await fitHerParts(session);
      // At home, the Odds page's row for her at night in the Bell Pool, against the Journal's chance, at her
      // count of landings so far and at the top step (five landings).
      const sheetAt = async (n) => {
        const kept = await session.eval((n) => {
          const h = window.__gw.progression.loop.state().hunt.mossmere,
            was = h.landings;
          n == null || (h.landings = n);
          return was;
        }, n);
        const sheet = await bellPoolOdds(session);
        const journal = await session.eval(
          (id) => window.__gw.debug.odds(id)?.odds?.legend ?? null,
          LEGEND_ID,
        );
        await session.eval(
          (was) => (window.__gw.progression.loop.state().hunt.mossmere.landings = was),
          kept,
        );
        return { row: sheet.row?.land?.legend ?? null, journal };
      };
      const sheetNow = await sheetAt(null),
        sheetTop = await sheetAt(5);
      check(
        near(sheetNow.row, sheetNow.journal, 1e-9) && near(sheetTop.row, sheetTop.journal, 1e-9),
        `the Odds row and the Journal: ${JSON.stringify({ sheetNow, sheetTop })}`,
      );
      await session.sail();
      // Her landing chance as the Journal reads it, her landings so far, and the fight's own numbers for this rig
      // at a given count of landings (catchParts, struck, with her wounds).
      const now = () =>
        session.eval((id) => {
          const g = window.__gw,
            s = g.progression.loop.state(),
            rig = g.debug.odds(id);
          return {
            odds: rig?.odds?.legend ?? null,
            landings: s.hunt.mossmere.landings,
            caught: g.state.meta.journal[id]?.caught ?? 0,
            sold: s.legends[id] ?? 0,
          };
        }, LEGEND_ID);
      const first = await now();
      // The fixture sold her once before the hunt was written: an old save, counted from her landings so far.
      check(
        first.landings === Math.max(1, first.caught, first.sold),
        `the old save's count: ${JSON.stringify(first)}`,
      );
      const landed = await hookAndPlayOut(session, LEGEND_ID, "land");
      check(landed.p > 0 && landed.p <= LANDING_CAP, `landing chance on Waxed Silk is ${landed.p}`);
      check(landed.landed === LEGEND_ID, `she was not landed: ${JSON.stringify(landed)}`);
      check(near(first.odds, landed.p, 1e-9), `the Journal said ${first.odds}, the fight played ${landed.p}`);
      await session.clickButton(/^\d?(Keep|Let go)\b/);
      await session.pause(800);
      await session.closeGuides(5000);
      // Landed once more: one more landing counted, and her next fight is harder; the Journal and the Odds row
      // say so before it is fought.
      const after = await now();
      const shown = await journalOdds(session);
      const again = await hookAndPlayOut(session, LEGEND_ID, "land");
      const pct = `${Math.floor(again.p * 100 + 1e-9)}%`;
      check(after.landings === first.landings + 1, `the count ${first.landings} then ${after.landings}`);
      check(
        after.odds < first.odds && near(after.odds, again.p, 1e-9),
        `odds ${first.odds} then ${after.odds}; the fight ${landed.p} then ${again.p}`,
      );
      check(shown.includes(pct), `the Journal's odds read "${shown}", the fight plays ${pct}`);
      await session.clickButton(/^\d?(Keep|Let go)\b/);
      await session.pause(800);
      await session.closeGuides(5000);
      // The rule by the fight's own numbers: her fight grows by 2 a landing, up to 10 (five steps), and her first
      // fight (no landings) is the hunt's. On this rig (the Journal's chance, from the fight's engine) she is still
      // landable at the top step and past it.
      const rule = await session.eval((id) => {
        const g = window.__gw,
          h = g.progression.loop.state().hunt.mossmere,
          kept = h.landings,
          out = { fight: [], p: [] };
        for (const n of [0, 1, 2, 3, 4, 5, 6, 9]) {
          h.landings = n;
          out.fight.push(
            g.data.catchParts(id, "legend", {}, { strike: "struck", landings: n })?.fight ?? null,
          );
          out.p.push(g.debug.odds(id)?.odds?.legend ?? null);
        }
        h.landings = kept;
        return out;
      }, LEGEND_ID);
      const ps = rule.p;
      check(
        sameJson(rule.fight, [16, 18, 20, 22, 24, 26, 26, 26]),
        `her fight by landings 0,1,2,3,4,5,6,9: ${JSON.stringify(rule.fight)}`,
      );
      check(
        ps.slice(0, 6).every((p, n) => n === 0 || p < ps[n - 1]) && near(ps[5], ps[6]) && near(ps[5], ps[7]),
        `her chance by landings 0,1,2,3,4,5,6,9: ${JSON.stringify(ps)}`,
      );
      check(ps[5] > 0.01, `at the top step her chance is ${ps[5]}`);
      // The top step in play: five landings counted, the Journal, the Odds row and the fight agree.
      await session.eval(() => (window.__gw.progression.loop.state().hunt.mossmere.landings = 5));
      const top = await now();
      check(
        near(top.odds, ps[5], 1e-9) && near(sheetTop.row, top.odds, 1e-9),
        `at the top step: the Journal ${top.odds}, the rule ${ps[5]}, the Odds row ${sheetTop.row}`,
      );
      const last = await hookAndPlayOut(session, LEGEND_ID, "land");
      check(
        last.landed === LEGEND_ID && near(last.p, top.odds, 1e-9),
        `the top step's fight: ${JSON.stringify(last)}`,
      );
      await session.eval(() => window.__gw.game.save());
      const saved = JSON.parse(await session.saved());
      check(
        saved.meta.loop.hunt.mossmere.landings === 6,
        `the save's count: ${saved.meta.loop.hunt.mossmere.landings}`,
      );
      return `landings ${first.landings} -> ${after.landings}: odds ${first.odds.toFixed(4)} -> ${after.odds.toFixed(4)} (${pct}); by landings 0-6, 9: ${ps.map((p) => p.toFixed(4)).join(", ")}`;
    },
  },

  ...["fresh-first-evening", "mid-mossmere"].map((name) => ({
    name: `the thief stays hidden: ${name}, every screen at home`,
    fixture: name,
    debug: true,
    timeoutMs: 420_000,
    async run(session) {
      await session.toHome();
      const seen = [];
      const guide = await visitEveryScreen(session, (where) => expectHidden(session, where, seen));
      expectGuideHidden(guide);
      return `${seen.length} screens and ${guide.pages.length} field guide pages`;
    },
  })),

  {
    name: "the thief stays hidden: an old save that has seen and lost her, with the two cheaper charts owned",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 420_000,
    // An older game marked her seen and lost; the two cheaper charts are owned. (Murk once offered the Bell
    // Pool's map card next; it is never sold now, so her water is given by the debug hook below.)
    editSave(save) {
      save.meta.journal[LEGEND_ID] = { caught: 0, biggest: 0, seen: true, gotAway: [{ zone: "mossmere" }] };
      save.meta.loop.maps.places.push("under_the_span", "buoy_lights");
      save.meta.loop.clams = 2000;
    },
    async run(session) {
      await session.toHome();
      const seen = [];
      const guide = await visitEveryScreen(session, (where) => expectHidden(session, where, seen));
      expectGuideHidden(guide);
      check(seen.includes("Murk's Maps tab"), `Murk's Maps tab was not opened: ${seen.join(", ")}`);
      const card = await session.eval(() =>
        window.__gw.progression.loop.mapCards().find((c) => c.placeId === "bell_pool"),
      );
      check(!card, `Murk offers the Bell Pool's map card: ${JSON.stringify(card)}`);
      // Her own journal page does not open.
      await session.eval((id) => window.__gw.ui.openJournal({ sel: id }), LEGEND_ID);
      await session.pause(800);
      check(
        !(await session.eval(() => !!document.querySelector(".gw-jr-detail"))),
        "her journal page opened",
      );
      await expectHidden(session, "the journal opened at her page", seen);
      await backToJetty(session);
      // With the Bell Pool owned and the Worm Bunch on the lead she can bite, but the Odds sheet has no row
      // for her: she counts as a kind not met.
      check(
        await session.eval(() => window.__gw.debug.loop.own("bell_pool")?.includes("bell_pool") === true),
        "the debug hook did not give the Bell Pool",
      );
      const odds = await bellPoolOdds(session);
      check(odds.unmet >= 1, `the Odds sheet counts ${odds.unmet} kinds not met`);
      check(!odds.row, `the Odds sheet has a row for her: ${JSON.stringify(odds.row)}`);
      await session.eval(() => window.__gw.ui.openJournal({ tab: "sheet" }));
      await session.pause(800);
      await clickAll(session, '[data-sheet-page="odds"]', 0);
      await session.pause(500);
      await clickAll(session, '[data-where="bell_pool"]', 0);
      await session.pause(300);
      await clickAll(session, '[data-hour="day"]', 0);
      await session.pause(500);
      await expectHidden(session, "odds sheet, bell_pool day, Worm Bunch on the lead", seen);
      return `${seen.length} screens; no Bell Pool card; odds: ${odds.unmet} not met, no row`;
    },
  },

  {
    name: 'the thief while hooked: "Something ancient." through the hook-up, a fight on Waxed Silk and its loss, no model',
    fixture: "mid-mossmere",
    debug: true,
    async run(session) {
      await session.toHome();
      await buyAtHome(session, ["line:1", "line:2"]);
      await fitHerParts(session);
      await session.sail();
      // The Sporewood seal built from her name reads as the thief too.
      const seal = await session.eval(() => {
        const req = window.__gw.data.ZONES.find((z) => z.id === "sporewood")?.unlock?.requires?.[0];
        const stored = req?.label;
        if (req) delete req.label;
        const built = window.__gw.progression.getGateInfo?.()?.requirements?.[0]?.label ?? null;
        if (req) req.label = stored;
        return { stored, built };
      });
      check(seal.stored === "Land the thief of the mere.", `the stored seal label reads "${seal.stored}"`);
      check(
        seal.built === "Land the thief of the mere.",
        `the seal label built from her name reads "${seal.built}"`,
      );
      await listenOnWater(session);
      const lost = await hookAndPlayOut(session, LEGEND_ID, "lose", { lead: 2 });
      check(lost.escape?.legendLossReason === "fight", `escape reason ${lost.escape?.legendLossReason}`);
      const shown = await escapeLine(session);
      check(shown === FIGHT_LOSS_TEXT, `escape line "${shown}", expected "${FIGHT_LOSS_TEXT}"`);
      const heard = await heardOnWater(session);
      check(
        heard.lines.some((l) => l.includes(HIDDEN_BANNER)),
        `"${HIDDEN_BANNER}" was never shown: ${heard.lines.join(" / ").slice(0, 400)}`,
      );
      const said = heard.lines.join(" / ");
      const found = said.match(HER_WORDS);
      check(
        !found,
        `the water showed "${found?.[0]}": ${said.slice(Math.max(0, found?.index - 120), found?.index + 80)}`,
      );
      check(!/\b(she|her)\b/i.test(shown), `the escape line calls her "she": ${shown}`);
      const fight = heard.models.filter((m) => m.state === "reeling" || m.state === "lost");
      check(fight.length > 0, "the fight was never sampled");
      check(
        fight.every((m) => m.model === null),
        `her model was in the water during the fight (${fight.filter((m) => m.model !== null).length} samples)`,
      );
      await expectHidden(session, "the water after she got away", []);
      // Home: Murk's tally of the evening says nothing of her either.
      for (const homeBy = Date.now() + 60_000; !(await session.eval(() => window.__gw.game.goHome())); ) {
        check(Date.now() < homeBy, `the game will not go home: ${JSON.stringify(await session.state())}`);
        await session.closeGuides(3000);
        await session.pause(1000);
      }
      const soldShown = () =>
        [...document.querySelectorAll("button")].some(
          (b) => b.textContent.trim() === "Sold" && b.getBoundingClientRect().width > 0,
        );
      await session.waitFor("Murk's tally", 90_000, soldShown);
      await expectHidden(session, "Murk's tally after she got away", []);
      return `banner "${HIDDEN_BANNER}", ${fight.length} samples of the fight and loss without her model, "${shown}"`;
    },
  },

  {
    name: "the thief revealed: hidden before, named on the catch card when landed, then shown in the Journal, Giants tab, Odds sheet and field guide",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 420_000,
    async run(session) {
      await session.toHome();
      // Before: no card, no Giants entry, no field guide page.
      const before = [];
      await session.eval(() => window.__gw.ui.openJournal({ zone: "mossmere" }));
      await session.pause(800);
      await expectHidden(session, "journal lake page before", before);
      const guideBefore = await fieldGuidePages(session);
      expectGuideHidden(guideBefore);
      await session.eval(() => window.__gw.ui.openJournal({ tab: "giants" }));
      await session.pause(800);
      await expectHidden(session, "journal Giants tab before", before);
      await backToJetty(session);
      // Landed: the hook-up still says "Something ancient."; the catch card names her and shows her model.
      await buyAtHome(session, ["line:1", "line:2"]);
      await fitHerParts(session);
      await session.sail();
      await listenOnWater(session);
      const landed = await hookAndPlayOut(session, LEGEND_ID, "land", { lead: 2 });
      check(landed.landed === LEGEND_ID, `she was not landed: ${JSON.stringify(landed)}`);
      const heard = await heardOnWater(session);
      check(
        heard.lines.some((l) => l.includes(HIDDEN_BANNER)),
        `"${HIDDEN_BANNER}" was never shown: ${heard.lines.join(" / ").slice(0, 400)}`,
      );
      const beforeLanding = heard.lines.slice(0, heard.landedAt ?? heard.lines.length).join(" / ");
      check(
        !HER_WORDS.test(beforeLanding),
        `she was named before she was landed: ${beforeLanding.slice(0, 400)}`,
      );
      const card = await visibleText(session, ".gw-modal");
      check(card.includes(NEW_LEGEND_NAME), `the catch card does not name her: ${card.slice(0, 300)}`);
      check(
        heard.models.some((m) => m.state === "reeling" && !m.revealed) &&
          heard.models.every((m) => m.revealed || m.model === null),
        `her model was in the water before the landing: ${JSON.stringify(heard.models.slice(0, 8))}`,
      );
      check(
        heard.models.some((m) => m.revealed && m.model > 0),
        `her model is not shown at the landing: ${JSON.stringify(heard.models.slice(-4))}`,
      );
      // She is measured and let go (the measuring card has no Keep).
      await session.clickButton(/^\d?Let go\b/);
      await session.pause(800);
      await session.closeGuides(5000);
      await session.goHomeAndTally();
      // After: her card on the lake page, her Giants entry, her own page with the new lore, her Odds row
      // and her field guide page.
      await session.eval(() => window.__gw.ui.openJournal({ zone: "mossmere" }));
      await session.pause(800);
      let c = await screenContents(session);
      check(c.fish.includes(LEGEND_ID), "the lake page has no card for her after the landing");
      await session.eval(() => window.__gw.ui.openJournal({ tab: "giants" }));
      await session.pause(800);
      c = await screenContents(session);
      check(
        c.fish.includes(LEGEND_ID) && c.text.includes(NEW_LEGEND_NAME),
        "the Giants tab does not show her",
      );
      await session.eval((id) => window.__gw.ui.openJournal({ sel: id }), LEGEND_ID);
      await session.waitFor("her journal page", 10_000, () => !!document.querySelector(".gw-jr-detail h3"));
      const entry = await visibleText(session, ".gw-jr-detail");
      check(entry.includes(NEW_LEGEND_NAME) && entry.includes(HER_LORE), `her page: ${entry.slice(0, 300)}`);
      await session.eval(() => window.__gw.ui.openJournal({ zone: "mossmere" }));
      await session.pause(800);
      const guide = await fieldGuidePages(session);
      const page = guide.pages.find((p) => p.name === NEW_LEGEND_NAME);
      check(
        page && !page.locked && page.lore.includes(HER_LORE),
        `her field guide page: ${JSON.stringify(page)}`,
      );
      check(guide.options.includes(NEW_LEGEND_NAME), "the field guide's picker does not name her");
      await session.eval(() => window.__gw.ui.closeAll());
      await buyAtHome(session, ["place:under_the_span", "place:buoy_lights"]);
      await session.eval(() => window.__gw.debug.loop.own("bell_pool"));
      const odds = await bellPoolOdds(session);
      check(odds.row?.legend === true && odds.row.share > 0, `her Odds row: ${JSON.stringify(odds)}`);
      return `hidden before; "${HIDDEN_BANNER}" on the hook; named on the catch card; shown after (odds share ${odds.row.share})`;
    },
  },

  {
    name: "legend-sold: she shows on the lake page, the Giants tab, the Odds sheet and the field guide",
    fixture: "legend-sold",
    debug: true,
    async run(session) {
      await session.toHome();
      await session.eval(() => window.__gw.ui.openJournal({ zone: "mossmere" }));
      await session.pause(800);
      let c = await screenContents(session);
      check(c.fish.includes(LEGEND_ID), "the lake page has no card for her");
      const guide = await fieldGuidePages(session);
      const page = guide.pages.find((p) => p.name === NEW_LEGEND_NAME);
      check(page && page.lore.includes(HER_LORE), `her field guide page: ${JSON.stringify(page)}`);
      await session.eval(() => window.__gw.ui.openJournal({ tab: "giants" }));
      await session.pause(800);
      c = await screenContents(session);
      check(
        c.fish.includes(LEGEND_ID) && c.text.includes(NEW_LEGEND_NAME),
        "the Giants tab does not show her",
      );
      await session.eval(() => window.__gw.ui.closeAll());
      const odds = await bellPoolOdds(session);
      check(odds.row?.legend === true && odds.row.share > 0, `her Odds row: ${JSON.stringify(odds)}`);
      return `lake page, Giants tab, field guide and Odds row (share ${odds.row.share})`;
    },
  },

  {
    name: "built page: her old lines are gone and her new lore is in all three copies",
    browser: false,
    run(_, { page }) {
      const html = readFileSync(page, "utf8");
      const hits = playerFacingMatches(
        html,
        /Hook-Thief|Land the Bellhead|great catfish|Listen for a bell beneath/i,
      );
      check(hits.length === 0, `${hits.length} found:\n    ${hits.join("\n    ")}`);
      const copies = html.split(HER_LORE).length - 1;
      check(
        copies === 3,
        `her new lore appears ${copies} times, expected 3 (species, live record, field guide)`,
      );
      return `new lore in ${copies} copies`;
    },
  },

  {
    name: "midnight: from evening 2 the bell strikes twelve times 60 s after dark, once an evening, with both lines while her water is unfound; never on evening 1",
    fixture: "mid-mossmere",
    debug: true,
    async run(session, { fixture }) {
      check(!fixture.meta.loop.maps.places.includes("bell_pool"), "the fixture owns the Bell Pool");
      await session.sail();
      await listenForToasts(session);
      // Evening 1: dark falls and a minute passes, and nothing strikes.
      const first = await atNight(session, MIDNIGHT_AT + 1, { evening: 1 });
      check(first.midnight === null, `the bell struck on evening 1: ${JSON.stringify(first.midnight)}`);
      // Evening 2: just before midnight, nothing; then the twelve strokes, 2.2 s apart.
      await atNight(session, MIDNIGHT_AT - 1, { evening: 2 });
      let toasts = await toastsSeen(session);
      check(!toasts.includes(MIDNIGHT_LINE), "the midnight line showed before midnight");
      const struck = [];
      let flared = 0;
      for (let k = 0; k < 12; k++) {
        const now = await atNight(session, MIDNIGHT_AT + k * 2.2 + 0.05);
        struck.push(now.midnight?.struck ?? 0);
        if (now.flare > 0.3) flared++;
      }
      check(
        JSON.stringify(struck) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
        `strokes counted at each due time: ${struck}`,
      );
      check(flared === 12, `the tower window flared on ${flared} of 12 strokes`);
      toasts = await toastsSeen(session);
      check(
        toasts.filter((t) => t === MIDNIGHT_LINE).length === 1 &&
          toasts.filter((t) => t === MISSING_LINE).length === 1,
        `the lines at the first stroke: ${JSON.stringify(toasts)}`,
      );
      check(
        toasts.indexOf(MIDNIGHT_LINE) < toasts.indexOf(MISSING_LINE),
        `the lines are out of order: ${JSON.stringify(toasts)}`,
      );
      // Once an evening: back before the strokes and through them again, nothing more.
      await atNight(session, MIDNIGHT_AT + 0.05);
      const again = await atNight(session, MIDNIGHT_AT + 5);
      toasts = await toastsSeen(session);
      check(
        again.midnight.struck === 12 && toasts.filter((t) => t === MIDNIGHT_LINE).length === 1,
        `the bell struck again: ${JSON.stringify({ again, toasts })}`,
      );
      return `no bell on evening 1; 12 strokes and flares on evening 2, the two lines once`;
    },
  },

  {
    name: "hunt: the tale is told once, at the tally of evening 2 and never on evening 1; the notepad then opens by itself, blank under Where, Suspects and Gear, and one press closes it",
    fixture: "fresh-first-evening",
    debug: true,
    timeoutMs: 720_000,
    // The first evening again (the lead already given, so no gift shares the tally).
    editSave(save) {
      withLead(false)(save);
      save.meta.loop.evenings = 0;
      save.meta.loop.eveningsAt = { ...save.meta.loop.eveningsAt, mossmere: 0 };
    },
    async run(session) {
      await session.sail(SLOW_SAIL);
      check(
        (await session.eval(() => window.__gw.progression.loop.hobLampLit())) === false,
        "Hob's lamp is lit on evening 1",
      );
      await nearHob(session);
      check((await hearHob(session, 5000)).length === 0, "Hob spoke on evening 1");
      const first = await tallyAndPad(session);
      check(first.hunt === "" && first.pad === null, `evening 1's tally: ${JSON.stringify(first)}`);
      check(
        (await session.eval(() => window.__gw.progression.loop.notepad())) === null,
        "the notepad exists after evening 1",
      );
      await session.sail(SLOW_SAIL);
      check(
        (await session.eval(() => window.__gw.progression.loop.hobLampLit())) === true,
        "Hob's lamp is not lit on evening 2",
      );
      const second = await tallyAndPad(session);
      check(
        second.hunt.includes(TALE) && second.hunt.includes(TALE_MURK),
        `evening 2's tally: "${second.hunt}"`,
      );
      const pad = second.pad;
      check(pad, "the notepad did not open by itself after the tale");
      check(pad.intro === PAD_INTRO, `its first line: ${pad.intro}`);
      check(
        pad.places === 5 && pad.blank === 5 && pad.drawn.length === 0 && pad.page === "where",
        `the notepad: ${JSON.stringify(pad)}`,
      );
      check(JSON.stringify(pad.pages) === '["Where","Suspects","Gear"]', `its pages: ${pad.pages}`);
      check(pad.next === NEXT_HOB, `What to try next: ${pad.next}`);
      check(pad.closedByOnePress, "one press did not close the notepad");
      const record = await huntOf(session);
      check(record.taleAt === 2 && record.padDue === false, `the record: ${JSON.stringify(record)}`);
      // The Journal has it too, under its own tab.
      await session.eval(() => window.__gw.ui.openJournal({ tab: "notepad" }));
      await session.pause(1200);
      const tab = await notepadShown(session, ".gw-m-catalogue .gw-pad");
      check(
        tab && tab.places === 5 && tab.blank === 5 && tab.next === NEXT_HOB && tab.intro === null,
        `the Journal's Notepad tab: ${JSON.stringify(tab)}`,
      );
      await backToJetty(session);
      return "no lamp, Hob or tale on evening 1; the tale and a blank notepad at evening 2's tally";
    },
  },

  {
    name: "murk speaks at the tally: his box over the card says the lead, where to fit it, the tale and his word, a page each in the card's order, every line of the tale his on the card too; Escape turns a page; the card keeps them; a reload does not speak them again; then the notepad opens by itself",
    fixture: "fresh-first-evening",
    debug: true,
    timeoutMs: 600_000,
    // Evening 2 with nothing caught: the lead (the save has sold before) and the tale share the tally, and the
    // empty tally's own line ("Nothing? ...") is said every time, so it stays on the card only.
    async run(session) {
      await session.sail(SLOW_SAIL);
      await watchMurkAlone(session);
      for (
        const homeBy = Date.now() + 60_000 * SLOW;
        !(await session.eval(() => window.__gw.game.goHome()));

      ) {
        check(Date.now() < homeBy, `the game will not go home; ${JSON.stringify(await session.state())}`);
        await session.closeGuides(3000);
        await session.pause(1000);
      }
      await session.waitFor("Murk's tally", 90_000, () => !!document.querySelector(".gw-tally-sold"));
      check(!(await murkBoxUp(session)), "Murk's box came up before the card");
      // One press of Sold finishes the count, as a player would; his box then comes up over the card by itself.
      await session.eval(() => document.querySelector(".gw-tally-sold").click());
      const pages = await hearMurk(session, { escapeFirst: true });
      const said = pages.map((p) => p.text);
      check(
        sameJson(said, [GIFT_LINE, FIT_LINE, TALE, TALE_MURK]),
        `Murk's box said ${JSON.stringify(said)}`,
      );
      check(
        pages.every((p) => p.tag === "Murk" && p.tally) &&
          sameJson(
            pages.map((p) => p.button),
            ["Next", "Next", "Next", "Got it"],
          ),
        `the pages: ${JSON.stringify(pages)}`,
      );
      const card = await session.eval(() => {
        const text = (sel) => document.querySelector(sel)?.textContent.replace(/\s+/g, " ").trim() ?? "";
        return {
          open: !!document.querySelector('.gw-modal.gw-in[data-modal="tally"]'),
          gift: text(".gw-tally-gift"),
          hunt: text(".gw-tally-hunt"),
          // Each line of the tale on the card, and whether it is set as Murk's line (his quoted words).
          tale: [...document.querySelectorAll(".gw-tally-hunt > p")].map((p) => [
            p.textContent,
            p.classList.contains("gw-murk-line"),
          ]),
          spoken: window.__gw.progression.loop.state().lastTrip?.spoken === true,
        };
      });
      check(
        sameJson(card.tale, [
          [TALE, true],
          [TALE_MURK, true],
        ]),
        `the tale on the card is not all Murk's: ${JSON.stringify(card.tale)}`,
      );
      check(
        card.open &&
          card.gift.includes(GIFT_LINE) &&
          card.gift.includes(FIT_LINE) &&
          card.hunt.includes(TALE) &&
          card.hunt.includes(TALE_MURK) &&
          card.spoken,
        `after "Got it", the card: ${JSON.stringify(card)}`,
      );
      // A reload before Sold: the save keeps the tally as spoken, and his box stays down. (Today the game comes
      // back to the jetty, not to the card; if a card is shown, Sold closes it.)
      await reloadToHome(session);
      await watchMurkAlone(session);
      await session.pause(4000 * SLOW);
      check(!(await murkBoxUp(session)), "Murk's box spoke the tally again after a reload");
      const kept = await session.eval(() => window.__gw.progression.loop.state().lastTrip?.spoken === true);
      check(kept, "the save lost the tally's spoken mark");
      for (let i = 0; i < 3; i++) {
        await session.eval(() => document.querySelector(".gw-tally-sold")?.click());
        await session.pause(1500);
      }
      check(!(await murkBoxUp(session)), "Murk's box spoke the tally again after a reload");
      // At the jetty the notepad opens by itself.
      await session.waitFor(
        "the notepad, by itself",
        30_000,
        () => !!document.querySelector('.gw-modal.gw-in[data-modal="notepad"]'),
      );
      check(!(await murkBoxUp(session)), "Murk's box and the notepad are up together");
      await session.eval(() => document.querySelector(".gw-pad-close").click());
      const shared = await murkSharedWith(session);
      check(sameJson(shared, []), `Murk's box was on screen with: ${JSON.stringify(shared)}`);
      return `${said.length} pages over the card, kept on it, not again after a reload; then the notepad`;
    },
  },

  {
    name: "murk speaks at home: a new order in his box as soon as the jetty is up, before the guide's box and never with it; once only, so a reload brings no box",
    fixture: "mid-mossmere",
    debug: true,
    // The Order Board with one order Murk has not said yet, and the guide's box about Murk not yet seen: both
    // want the bare jetty at once.
    editSave(save) {
      const loop = save.meta.loop;
      loop.home = { ...loop.home, orders: 1 };
      loop.orders = [{ id: "murk-box", speciesId: "likely_chub", kind: "count", n: 1, have: 0 }];
      save.meta.guide.seen.murk = false;
    },
    async run(session) {
      await watchMurkAlone(session);
      await session.clickButton(/^Continue$/);
      await session.waitFor("home", 60_000, () => window.__gw.flow === "home");
      await session.waitFor("Murk's box", 30_000, (sel) => !!document.querySelector(sel), MURK_BOX);
      // The guide's box waits while he speaks.
      await session.pause(2500 * SLOW);
      const held = await session.eval(() => ({
        guide: !!document.querySelector('.gw-modal.gw-in[data-modal="guide"]'),
        jettyLine: document.querySelector(".gw-jetty-say .gw-murk-line")?.textContent ?? "",
      }));
      check(!held.guide, "the guide's box opened while Murk's box was up");
      const pages = await hearMurk(session);
      check(
        pages.length === 1 &&
          pages[0].tag === "Murk" &&
          pages[0].button === "Got it" &&
          /^Could you bring me .*Likely Chub.*, please\?$/.test(pages[0].text) &&
          pages[0].text === held.jettyLine,
        `Murk's box: ${JSON.stringify(pages)}; the jetty's line "${held.jettyLine}"`,
      );
      const said = await session.eval(() =>
        window.__gw.progression.loop.state().orders.every((o) => o.said === true),
      );
      check(said, "the order is not marked as said");
      // Then the guide's box, on its own.
      await session.waitFor(
        "the guide's box about Murk",
        20_000,
        () => !!document.querySelector('.gw-modal.gw-in[data-modal="guide"] .gw-guide--murk'),
      );
      check(!(await murkBoxUp(session)), "Murk's box is up with the guide's");
      await session.closeGuides();
      const shared = await murkSharedWith(session);
      check(sameJson(shared, []), `Murk's box was on screen with: ${JSON.stringify(shared)}`);
      // Coming home again with the same order: no box.
      await reloadToHome(session);
      await session.pause(5000 * SLOW);
      check(!(await murkBoxUp(session)), "Murk's box said the same order again after a reload");
      return `"${pages[0].text}" once, then the guide's box`;
    },
  },

  {
    name: "midnight: she can take only in her time (from the first stroke for three minutes, until she is hooked); the still-water line shows once; her Journal page says she feeds after the bell",
    fixture: "legend-sold",
    debug: true,
    async run(session) {
      // Her Journal page (she is landed in this save): the feeding line agrees with her lore.
      await session.toHome();
      await session.eval((id) => window.__gw.ui.openJournal({ sel: id }), LEGEND_ID);
      await session.waitFor("her journal page", 10_000, () => !!document.querySelector(".gw-jr-where"));
      const where = await visibleText(session, ".gw-jr-where");
      // Closed as a player closes it (closing every screen at once would also take the barge's own screen away).
      await backToJetty(session);
      check(
        where.includes("She feeds just after the old bell strikes midnight") && !/calm/i.test(where),
        `her Journal page's feeding line: "${where}"`,
      );
      // Her time as it runs while she is hunted: the hunt record taken back to before her landing.
      await session.eval(() => (window.__gw.progression.loop.state().hunt.mossmere.landed = 0));
      // She takes only a bait laid on the bottom: the Worm Bunch on the Sounding Lead, at 1 in 6.
      const rigged = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          s = loop.state();
        s.parts.includes("sounding_lead") || s.parts.push("sounding_lead");
        s.bait.mossmere.heartmoss = Math.max(5, s.bait.mossmere.heartmoss | 0);
        return loop.fit("bait", "heartmoss")?.ok === true && loop.fitDepth("lead")?.ok === true;
      });
      check(rigged, "could not fit the Worm Bunch on the Sounding Lead");
      await session.sail();
      await listenForToasts(session);
      const roll = () =>
        session.eval(
          () =>
            window.__gw.debug.fishLegendRoll({ place: "bell_pool", bait: "heartmoss", rolls: 400 }) ?? {
              none: true,
            },
        );
      const seen = {};
      // By day she no longer takes (today's "calm" rule is gone), nor at dusk, nor in the first minute of dark.
      await session.eval(() => window.__gw.debug.setPhase("calm"));
      seen.day = await roll();
      check(
        seen.day.place === "bell_pool" && !seen.day.mist,
        `the cast is not on the Bell Pool: ${JSON.stringify(seen.day)}`,
      );
      await session.eval(() => window.__gw.debug.setPhase("dusk"));
      seen.dusk = await roll();
      await atNight(session, MIDNIGHT_AT - 2);
      seen.beforeBell = await roll();
      // Her time: at the first stroke and near its end she takes at her own odds.
      await atNight(session, MIDNIGHT_AT + 0.5);
      seen.firstStroke = await roll();
      await atNight(session, MIDNIGHT_AT + 179);
      seen.lateInHerTime = await roll();
      let toasts = await toastsSeen(session);
      check(!toasts.includes(STILL_LINE), "the still-water line showed inside her time");
      // After the three minutes: closed, and the still-water line shows once. (Setting out re-reads the save
      // and marks her landed again, so the record is taken back once more.)
      await session.eval(() => (window.__gw.progression.loop.state().hunt.mossmere.landed = 0));
      await atNight(session, MIDNIGHT_AT + 181);
      seen.after = await roll();
      await atNight(session, MIDNIGHT_AT + 200);
      toasts = await toastsSeen(session);
      check(
        toasts.filter((t) => t === STILL_LINE).length === 1,
        `the still-water line: ${JSON.stringify(toasts)}`,
      );
      // A new evening on evening 1: no time for her at all.
      await atNight(session, MIDNIGHT_AT + 1, { evening: 1 });
      seen.eveningOne = await roll();
      // Hooked tonight: her time closes for the evening.
      await atNight(session, MIDNIGHT_AT + 1, { evening: 3 });
      seen.openAgain = await roll();
      await session.eval(() => (window.__gw.state.run.midnight.hooked = true));
      seen.hooked = await roll();
      for (const key of ["day", "dusk", "beforeBell", "after", "eveningOne", "hooked"])
        check(
          seen[key].may === false && seen[key].takes === 0,
          `${key}: she may take ${JSON.stringify(seen[key])}`,
        );
      for (const key of ["firstStroke", "lateInHerTime", "openAgain"]) {
        const takes = seen[key].takes;
        // Her own roll: the Worm Bunch on the lead at 1 in 6, so about 67 of 400.
        check(seen[key].may === true && takes >= 40 && takes <= 95, `${key}: ${JSON.stringify(seen[key])}`);
      }
      return `closed by day, dusk, before the bell, after 3 min, on evening 1 and once hooked; open in her time (${seen.firstStroke.takes}/400, ${seen.lateInHerTime.takes}/400); still line once; Journal "${where}"`;
    },
  },

  {
    name: "hunt: an old save loads with the hunt record filled in and hears the tale at its next tally; nothing on the notepad names the thief",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 600_000,
    // The lead already given: a tally with Murk's gift tells nothing else (one new thing a tally).
    editSave: withLead(false),
    async run(session) {
      await session.toHome();
      const loaded = await huntOf(session);
      check(
        loaded.taleAt === 0 &&
          JSON.stringify(loaded.sketches) === '{"map":0,"taken":0,"lineup":0,"swirl":0,"back":0}' &&
          Array.isArray(loaded.padUnseen) &&
          Array.isArray(loaded.hobLines) &&
          loaded.hobMet === 0,
        `the old save's hunt record: ${JSON.stringify(loaded)}`,
      );
      await session.sail(SLOW_SAIL);
      const seen = [];
      const { hunt, pad } = await tallyAndPad(session, {
        look: () => expectHidden(session, "the notepad as it opens by itself", seen),
      });
      check(hunt.includes(TALE) && hunt.includes(TALE_MURK), `the tally: "${hunt}"`);
      check(pad?.closedByOnePress && pad.blank === 5, `the notepad: ${JSON.stringify(pad)}`);
      check((await huntOf(session)).taleAt === 5, "the tale was not told at evening 5");
      await session.eval(() => window.__gw.ui.openJournal({ tab: "notepad" }));
      await session.pause(1200);
      await expectHidden(session, "the Journal's Notepad tab", seen);
      await backToJetty(session);
      return "back-filled, the tale at evening 5, the notepad says nothing of her";
    },
  },

  {
    name: "hunt: Hob talks once near his lit lamp and draws his map, which opens in the notepad at the next tally; next evening he says one new line, once; it all survives a reload",
    fixture: "fresh-first-evening",
    debug: true,
    timeoutMs: 900_000,
    editSave: withLead(false),
    async run(session, { page, browser }) {
      await session.sail(SLOW_SAIL);
      await nearHob(session);
      const talk = await hearHob(session);
      check(JSON.stringify(talk) === JSON.stringify(HOB_FIRST), `Hob's first talk: ${JSON.stringify(talk)}`);
      const toast = await session.eval(() =>
        [...document.querySelectorAll(".gw-toast")].map((t) => t.textContent.trim()).join(" | "),
      );
      check(toast.includes(DRAWN), `no "${DRAWN}" on the water: ${toast}`);
      const met = await huntOf(session);
      check(
        met.sketches.map === 2 && met.mapBy === "hob" && met.hobMet === 2 && met.padUnseen.includes("map"),
        `after the talk: ${JSON.stringify(met)}`,
      );
      // The same evening he only greets, once.
      const again = await passHobAgain(session, 15_000);
      check(
        JSON.stringify(again) === JSON.stringify([HOB_GREETING]),
        `passing again: ${JSON.stringify(again)}`,
      );
      check((await passHobAgain(session, 5000)).length === 0, "Hob spoke a third time in one evening");
      const { hunt, pad } = await tallyAndPad(session);
      check(hunt.includes(TALE), `the tally: "${hunt}"`);
      check(
        pad && pad.page === "where" && JSON.stringify(pad.drawn) === '["map"]' && pad.blank === 4,
        `the notepad at the tally: ${JSON.stringify(pad)}`,
      );
      check(pad.words.includes(MAP_WORDS) && pad.next === NEXT_MIDNIGHT, `its words: ${JSON.stringify(pad)}`);
      check(pad.closedByOnePress, "one press did not close the notepad");
      // Reloaded: the map and Hob's progress are kept; on evening 3 he says one new line, then only greets.
      const saved = await session.saved();
      const next = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await next.boot();
        await next.sail(SLOW_SAIL);
        const kept = await huntOf(next);
        check(
          kept.sketches.map === 2 && kept.hobMet === 2 && kept.padDue === false && kept.taleAt === 2,
          `after a reload: ${JSON.stringify(kept)}`,
        );
        await nearHob(next);
        const night = await hearHob(next);
        check(JSON.stringify(night) === JSON.stringify([HOB_ROD]), `evening 3: ${JSON.stringify(night)}`);
        const later = await passHobAgain(next, 15_000);
        check(
          JSON.stringify(later) === JSON.stringify([HOB_GREETING]),
          `evening 3 again: ${JSON.stringify(later)}`,
        );
        const record = await huntOf(next);
        check(JSON.stringify(record.hobLines) === '["rod"]' && record.hobNight === 3, JSON.stringify(record));
        await next.collectGameErrors();
        check(!next.errors.length, `errors after reloading: ${next.errors.join("; ")}`);
      } finally {
        await next.close();
      }
      return "four boxes and the map; a greeting once; the map at the tally; the rod line on evening 3";
    },
  },

  {
    name: "midnight: a hold that fills before midnight from evening 2 shows the full-hold line once",
    fixture: "mid-mossmere",
    debug: true,
    async run(session) {
      await session.sail();
      await listenForToasts(session);
      await session.eval(() => (window.__gw.state.run.evening = 2));
      for (let i = 0; i < 9 && !(await session.eval(() => window.__gw.progression.loop.holdFull())); i++)
        await session.catchFish("mossback_perch");
      check(await session.eval(() => window.__gw.progression.loop.holdFull()), "the hold did not fill");
      await session.pause(1500);
      const toasts = await toastsSeen(session);
      check(
        toasts.filter((t) => t === HOLD_FULL_LINE).length === 1,
        `the full-hold line: ${JSON.stringify(toasts)}`,
      );
      const flags = await session.eval(() => window.__gw.state.run.midnight);
      check(flags?.holdFullSaid === true, `the run's flag: ${JSON.stringify(flags)}`);
      return "the line showed once when the hold filled";
    },
  },

  {
    name: "hunt: Hob missed: after one evening Murk says where he is, after two Murk passes the map on",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 720_000,
    // The tale was told at evening 4's tally; Hob has not been met.
    editSave(save) {
      withLead(false)(save);
      save.meta.loop.hunt = { mossmere: { lineLesson: false, taleAt: 4 } };
    },
    async run(session) {
      await session.sail(SLOW_SAIL);
      const one = await tallyAndPad(session);
      check(one.hunt === MURK_FIND_HOB && one.pad === null, `after one evening: ${JSON.stringify(one)}`);
      const view = await session.eval(() => window.__gw.progression.loop.notepad());
      check(view?.next === "hob" && view.sketches.map === 0, `the notepad: ${JSON.stringify(view)}`);
      await session.sail(SLOW_SAIL);
      const two = await tallyAndPad(session);
      check(two.hunt === MURK_MAP, `after two evenings: "${two.hunt}"`);
      check(
        two.pad && JSON.stringify(two.pad.drawn) === '["map"]' && two.pad.next === NEXT_MIDNIGHT,
        `the notepad: ${JSON.stringify(two.pad)}`,
      );
      const record = await huntOf(session);
      check(
        record.mapBy === "murk" && record.sketches.map === 6 && record.murkNudged,
        JSON.stringify(record),
      );
      return "Murk's word at evening 5, the map at evening 6";
    },
  },

  {
    name: "midnight birds: at the first stroke the Gatehouse birds scatter, with their line once, only when the raft is within 30 m; never on evening 1",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 420_000,
    async run(session) {
      await session.sail();
      await listenForToasts(session);
      const frames = () =>
        session.eval(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const strike = async (evening) => {
        await atNight(session, MIDNIGHT_AT - 1, { evening });
        const before = await roostFlees(session);
        await atNight(session, MIDNIGHT_AT + 0.05);
        await frames();
        await atNight(session, MIDNIGHT_AT + 2.3);
        await frames();
        return (await roostFlees(session)) - before;
      };
      const farFrom = {
        x: ROOST.x + (HER_CENTRE.x - ROOST.x) * 2,
        z: ROOST.z + (HER_CENTRE.z - ROOST.z) * 2,
      };
      // The birds are drawn only above the lowest quality, and they only scatter where they can be seen.
      await session.eval(() => window.__gw.render.setQuality("medium"));
      // Evening 1: no bell, so no scatter, even close by.
      const nearOne = await raftAt(session, HER_CENTRE);
      const eveningOne = await strike(1);
      // Evening 2, about 41 m off: the bell strikes and the birds stay.
      const far = await raftAt(session, farFrom);
      const farFled = await strike(2);
      let toasts = await toastsSeen(session);
      check(
        toasts.includes(MIDNIGHT_LINE),
        `the bell did not strike on evening 2: ${JSON.stringify(toasts)}`,
      );
      // Evening 3, 20 m off (out of the raft's own 10 m reach): they scatter at the first stroke.
      const near = await raftAt(session, HER_CENTRE);
      const nearFled = await strike(3);
      // Later strokes and her time do not scatter them again or repeat the line.
      await atNight(session, MIDNIGHT_AT + 10);
      await frames();
      toasts = await toastsSeen(session);
      check(
        nearOne < 30 && near < 30 && near > 12 && far > 30,
        `raft distances: ${nearOne}, ${far}, ${near}`,
      );
      check(eveningOne === 0, `the birds fled on evening 1: ${eveningOne}`);
      check(farFled === 0, `the birds fled with the raft ${far.toFixed(1)} m off: ${farFled}`);
      check(
        nearFled === 3,
        `${nearFled} of the 3 Gatehouse birds fled with the raft ${near.toFixed(1)} m off`,
      );
      check(
        toasts.filter((t) => t === BIRDS_LINE).length === 1,
        `the birds' line: ${JSON.stringify(toasts)}`,
      );
      check(
        toasts.indexOf(BIRDS_LINE) > toasts.lastIndexOf(MIDNIGHT_LINE),
        `the birds' line came before the third evening's bell: ${JSON.stringify(toasts)}`,
      );
      return `evening 1: none; ${far.toFixed(0)} m: none; ${near.toFixed(0)} m: ${nearFled} fled and the line once`;
    },
  },

  {
    name: "midnight odds: once she is landed, her Odds row is under Night with the line about the bell, and not by day or dusk",
    fixture: "legend-sold",
    debug: true,
    async run(session) {
      await session.toHome();
      await session.eval(() => window.__gw.ui.closeAll());
      const day = await bellPoolOdds(session, "day");
      const dusk = await bellPoolOdds(session, "dusk");
      const night = await bellPoolOdds(session, "night");
      check(!day.row && !day.herTime, `by day: ${JSON.stringify(day)}`);
      check(!dusk.row && !dusk.herTime, `at dusk: ${JSON.stringify(dusk)}`);
      check(
        night.row?.legend === true && night.row.share > 0 && night.herTime === true,
        `by night: ${JSON.stringify(night)}`,
      );
      // The sheet itself, as the player opens it: Odds, the Bell Pool, Night.
      await session.eval(() => window.__gw.ui.openJournal({ tab: "sheet" }));
      await session.pause(800);
      await clickAll(session, '[data-sheet-page="odds"]', 0);
      await session.pause(500);
      await clickAll(session, '[data-where="bell_pool"]', 0);
      await session.pause(300);
      const shown = {};
      for (const hour of ["day", "night"]) {
        await clickAll(session, `[data-hour="${hour}"]`, 0);
        await session.pause(500);
        shown[hour] = await session.eval(() => ({
          rows: [...document.querySelectorAll(".gw-sh-row")].map((r) => r.dataset.fish),
          foot: [...document.querySelectorAll(".gw-sh-foot")].map((p) => p.textContent),
        }));
      }
      check(
        !shown.day.rows.includes(LEGEND_ID) && !shown.day.foot.includes(HER_ODDS_LINE),
        `the sheet by day: ${JSON.stringify(shown.day)}`,
      );
      check(
        shown.night.rows.includes(LEGEND_ID) && shown.night.foot.includes(HER_ODDS_LINE),
        `the sheet by night: ${JSON.stringify(shown.night)}`,
      );
      return `no row by day or dusk; by night share ${night.row.share} and the line`;
    },
  },

  {
    name: "chart at once: a chart opened the moment home is free after Continue, before its art is ready, gets its tap areas",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 420_000,
    async run(session, { fixture }) {
      const water = fixture.meta.loop.barge.water;
      // Hold the chart's art (its images decode only when released), so the chart is surely opened before
      // its art is ready, as it can be on a slow phone or a busy machine. Then boot again with the hold on.
      await session.context.addInitScript(() => {
        window.__holdChartArt = true;
        const decode = HTMLImageElement.prototype.decode;
        HTMLImageElement.prototype.decode = function () {
          return new Promise((done, fail) => {
            const go = () =>
              window.__holdChartArt ? setTimeout(go, 100) : decode.call(this).then(done, fail);
            go();
          });
        };
      });
      await session.page.reload({ waitUntil: "domcontentloaded" });
      await session.boot();
      await session.clickButton(/^Continue$/);
      // Press Chart on the first frame home is free, while the title screen is still fading out.
      const opened = await session.eval(
        () =>
          new Promise((done) => {
            const t0 = performance.now();
            const tick = () => {
              const g = window.__gw;
              const chart = [...document.querySelectorAll("button")].find(
                (b) => b.getBoundingClientRect().width > 0 && b.textContent.trim() === "Chart",
              );
              if (g.flow === "home" && !g.ui.isBlocking() && chart) return chart.click(), done(true);
              if (performance.now() - t0 > 60_000) return done(false);
              requestAnimationFrame(tick);
            };
            tick();
          }),
      );
      check(opened, "home was never free with a Chart button");
      await session.pause(1000);
      const before = await session.eval(() => ({
        status: window.__gw.debug.loop.chart()?.status ?? null,
        list: document.querySelectorAll(".gw-m-chart .gw-chart-row").length,
        hits: document.querySelectorAll(".gw-chart-hit").length,
      }));
      check(before.status === "loading" && before.hits === 0, `before the art: ${JSON.stringify(before)}`);
      await session.eval(() => (window.__holdChartArt = false));
      await session.waitFor(
        `the chart's tap area for ${water}`,
        20_000,
        (w) => !!document.querySelector(`.gw-chart-hit[data-id="water:${w}"]`),
        water,
      );
      const ids = await session.eval(() =>
        [...document.querySelectorAll(".gw-chart-hit")].map((h) => h.dataset.id),
      );
      return `the list (${before.list} rows) while the art loaded, then ${ids.length} tap areas: ${ids.join(" ")}`;
    },
  },

  {
    name: "sail: a trip refused after the sail-out glide brings the jetty back; with the sailing flag left set and nothing in flight, Sail from the chart still reaches the water",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 420_000,
    async run(session) {
      await session.toHome();
      const chartSail = () =>
        session.eval((murkButton) => {
          const button = (text) =>
            [...document.querySelectorAll("button")].find(
              (b) => b.getBoundingClientRect().width > 0 && b.textContent.trim() === text,
            );
          const murk = document.querySelector(murkButton);
          if (murk) return murk.click(), "hear Murk";
          if (button("Got it")) return button("Got it").click(), "close guide";
          if (button("Sail")) return button("Sail").click(), "sail";
          if (button("Chart") && !window.__gw.ui.isBlocking()) return button("Chart").click(), "chart";
          return "wait";
        }, MURK_BOX_BUTTON);
      const home = () => session.eval(() => window.__gw.debug.loop.homeState());
      // A refused trip: the next trip will not start. Chart, Sail, the glide out, then the jetty is back.
      const armed = await session.eval(() => window.__gw.debug.loop.sailStall("trip"));
      check(armed?.flow === "home" && !armed.sailing, `before the refused trip: ${JSON.stringify(armed)}`);
      let pressed = null;
      for (const end = Date.now() + 60_000 * SLOW; Date.now() < end && pressed !== "sail"; ) {
        pressed = await chartSail();
        await session.pause(500);
      }
      check(pressed === "sail", "the chart's Sail button never showed");
      await session.waitFor(
        "the refused trip",
        60_000,
        () => window.__gw.debug.loop.homeState().sailRefused === "trip",
      );
      await session.waitFor(
        "the jetty back after the refused trip",
        20_000,
        () =>
          !!document.querySelector('[data-loop="jetty"]') &&
          [...document.querySelectorAll("button")].some(
            (b) => b.getBoundingClientRect().width > 0 && b.textContent.trim() === "Chart",
          ),
      );
      const refused = await home();
      check(
        refused.flow === "home" && !refused.sailing && !refused.glide,
        `after the refused trip: ${JSON.stringify(refused)}`,
      );
      // The stuck state: the sailing flag set, no glide and no tow in flight. Sail from the chart still sails.
      const stuck = await session.eval(() => window.__gw.debug.loop.sailStall("flag"));
      check(stuck?.sailing === true && stuck.glide === null, `the stuck state: ${JSON.stringify(stuck)}`);
      const actions = await session.sail();
      const out = await session.eval(() => ({
        flow: window.__gw.flow,
        outing: window.__gw.state.run?.outing ?? null,
        home: window.__gw.debug.loop.homeState(),
      }));
      check(
        out.flow === "playing" && out.outing === "trip" && !out.home.sailing && out.home.sailRefused === null,
        `after Sail with the flag stuck: ${JSON.stringify(out)}`,
      );
      return `refused: ${refused.sailRefused}, jetty back; stuck flag: ${actions}`;
    },
  },

  {
    name: "her water: unfound, nothing marks it on the water or the chart, and Murk never sells the Bell Pool",
    fixture: "mid-mossmere",
    debug: true,
    editSave(save) {
      withMap(save);
      save.meta.loop.maps.places.push("under_the_span", "buoy_lights");
    },
    async run(session) {
      await session.toHome();
      const shelf = await session.eval(() => {
        const loop = window.__gw.progression.loop;
        window.__gw.debug.loop.giveClams(5000);
        return {
          card: loop.mapCards().find((c) => c.placeId === "bell_pool") ?? null,
          bought: loop.buy("place:bell_pool")?.ok === true,
          owned: loop.state().maps.places.includes("bell_pool"),
        };
      });
      check(!shelf.card && !shelf.bought && !shelf.owned, `Murk's shelf: ${JSON.stringify(shelf)}`);
      const chart = await chartPlaces(session);
      check(
        chart.includes("lily_maze") && !chart.includes("bell_pool"),
        `the chart marks ${chart.join(", ")}`,
      );
      await session.sail();
      // Over her hole by day and in her time: plain water.
      for (const when of ["day", "her time"]) {
        if (when === "her time") await atNight(session, MIDNIGHT_AT + 20, { evening: 5 });
        const marks = await herWaterMarks(session);
        check(
          marks.bank && marks.bank.op === 0 && marks.bank.target === 0,
          `${when}: the mist bank shows: ${JSON.stringify(marks.bank)}`,
        );
        check(marks.frame === false && marks.cork === false, `${when}: ${JSON.stringify(marks)}`);
        check(marks.rim === 0, `${when}: the water is shaded over her hole (uWcRim ${marks.rim})`);
        check(
          marks.castPlace === null && marks.castMist === null,
          `${when}: a cast there is not plain water: ${JSON.stringify(marks)}`,
        );
      }
      return "no shelf card or sale, no chart mark; no mist bank, frame, cork, dark tone or mist on a cast";
    },
  },

  {
    name: "her water: boils rise only with Hob's map and in her time, every 20 to 30 s within 6 m of her centre, with a word only within 25 m; twice as often and from 40 m on the nudge night",
    fixture: "mid-mossmere",
    debug: true,
    editSave: withMap,
    async run(session) {
      await session.sail();
      await listenForToasts(session);
      await session.eval(() => {
        window.__boils = [];
        window.__gw.bus.on("hunt:boil", (b) => window.__boils.push(b));
      });
      const boilsNow = () => session.eval(() => window.__boils.length);
      // Steps to the next boil: the night clock put just past the run's next boil time.
      const nextBoil = async (raft) => {
        await session.eval((at) => window.__gw.player.teleport(at, 0), raft);
        const due = await session.eval(() => window.__gw.state.run.midnight?.boilAt ?? null);
        check(due != null, "no boil is due in her time");
        const before = await boilsNow();
        await atNight(session, due + 0.05);
        check((await boilsNow()) === before + 1, `no boil rose at ${due}`);
        return session.eval(() => ({
          boil: window.__boils.at(-1),
          toasts: window.__toasts.slice(),
          nextDue: window.__gw.state.run.midnight.boilAt,
        }));
      };
      // No map: nothing in her time.
      await session.eval(() => (window.__gw.state.meta.loop.hunt.mossmere.sketches.map = 0));
      await atNight(session, MIDNIGHT_AT + 1, { evening: 5 });
      await atNight(session, MIDNIGHT_AT + 60);
      check((await boilsNow()) === 0, "a boil rose before Hob's map was drawn");
      await session.eval(() => (window.__gw.state.meta.loop.hunt.mossmere.sketches.map = 3));
      // Before midnight and after her time: nothing.
      await atNight(session, MIDNIGHT_AT - 5, { evening: 5 });
      await atNight(session, MIDNIGHT_AT - 1);
      check((await boilsNow()) === 0, "a boil rose before midnight");
      // In her time: the next boil is 20 to 30 s off; far away, no word; 12 m off, a direction word.
      await atNight(session, MIDNIGHT_AT + 1);
      const far = await nextBoil({ x: 40, z: 30 });
      const near = await nextBoil({ x: HER_CENTRE.x, z: HER_CENTRE.z + 12 });
      // (Each gap is the next boil's time less the time this one rose.)
      const gaps = [far.nextDue - far.boil.t, near.nextDue - near.boil.t];
      for (const b of [far.boil, near.boil])
        check(
          Math.hypot(b.x - HER_CENTRE.x, b.z - HER_CENTRE.z) <= 6.01,
          `a boil 6 m off: ${JSON.stringify(b)}`,
        );
      check(
        gaps.every((g) => g >= 20 && g <= 30),
        `boil gaps ${gaps}`,
      );
      check(far.boil.word === null, `a word for a boil 50 m off: ${JSON.stringify(far.boil)}`);
      const boilToasts = (list) => list.filter((t) => BOIL_LINE.test(t));
      check(boilToasts(far.toasts).length === 0, `a boil line far off: ${JSON.stringify(far.toasts)}`);
      check(
        ["ahead", "behind", "left", "right"].includes(near.boil.word) && boilToasts(near.toasts).length === 1,
        `the near boil: ${JSON.stringify(near)}`,
      );
      // After her time: none.
      await atNight(session, MIDNIGHT_AT + 181);
      const after = await boilsNow();
      await atNight(session, MIDNIGHT_AT + 240);
      check((await boilsNow()) === after, "a boil rose after her time");
      // The nudge night: every 10 to 15 s, and a word from 32 m off.
      await session.eval(() => (window.__gw.state.meta.loop.hunt.mossmere.nudged.boost = 6));
      await atNight(session, MIDNIGHT_AT + 1, { evening: 6 });
      const nudged = await nextBoil({ x: HER_CENTRE.x, z: HER_CENTRE.z + 34 });
      const nudgedGap = nudged.nextDue - nudged.boil.t;
      check(nudgedGap >= 10 && nudgedGap <= 15, `the nudge night's gap ${nudgedGap}`);
      check(
        nudged.boil.word !== null,
        `no word 28 to 40 m off on the nudge night: ${JSON.stringify(nudged.boil)}`,
      );
      return `gaps ${gaps.map((g) => g.toFixed(1))}; far: none; near: "${near.boil.word}"; nudge night every ${nudgedGap.toFixed(1)} s`;
    },
  },

  {
    name: "her water: the theft takes the first fish hooked on the float within 8 m in her time, once; it draws sketch 2, finds her water and lifts it; frame, cork and chart ring then survive a reload",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 900_000,
    // The line-up was drawn at the tally after the map, so this tally has only its own word.
    editSave: withLineup(),
    async run(session, { page, browser }) {
      await session.sail(SLOW_SAIL);
      await listenForToasts(session);
      await session.eval(() => {
        window.__lifts = [];
        window.__gw.bus.on("place:lift", (e) => window.__lifts.push(`${e.placeId}:${e.phase}:${e.name}`));
      });
      const before = await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        return JSON.stringify({ tackle: s.tackle, parts: s.parts, fitted: s.fitted, lures: s.lures });
      });
      // Outside her time near her hole: no theft (the calibration hook is one such).
      const lost = await hookNear(session, "mossback_perch", HER_CENTRE, null, () =>
        atNight(session, MIDNIGHT_AT + 20, { evening: 5 }),
      );
      check(lost.thiefAt, `the hook was not taken: ${JSON.stringify(lost)}`);
      check(
        Math.hypot(lost.thiefAt.x - HER_CENTRE.x, lost.thiefAt.z - HER_CENTRE.z) <= 8,
        `taken ${JSON.stringify(lost.thiefAt)} more than 8 m from her centre`,
      );
      check(
        lost.escape?.reason === "thief" && lost.escape.onLead === false,
        `the escape: ${JSON.stringify(lost.escape)}`,
      );
      check(
        !lost.escape.overCap && !lost.escape.oldRivalId && !lost.escape.markedFish,
        JSON.stringify(lost.escape),
      );
      const found = await session.eval(() => {
        const g = window.__gw;
        const s = g.progression.loop.state();
        return {
          hunt: JSON.parse(JSON.stringify(s.hunt.mossmere)),
          owned: s.maps.places.includes("bell_pool"),
          revealed: s.places.revealed.includes("bell_pool"),
          took: g.state.run.midnight.thiefTook === true,
          wounds: g.state.meta.legendWounds?.belled_matriarch ?? 0,
          gear: JSON.stringify({ tackle: s.tackle, parts: s.parts, fitted: s.fitted, lures: s.lures }),
        };
      });
      const h = found.hunt;
      check(
        h.found === true && h.foundBy === "theft" && h.foundEvening === 5 && h.sketches.taken === 5,
        `the record: ${JSON.stringify(h)}`,
      );
      check(h.padUnseen.includes("taken") && h.takenOn === "float", `the record: ${JSON.stringify(h)}`);
      check(found.owned && found.revealed && found.took, `the find: ${JSON.stringify(found)}`);
      check(found.wounds === 0 && found.gear === before, `a wound or gear lost: ${JSON.stringify(found)}`);
      // The lines, then the lift with its title, then the cork and the bell.
      await session.waitFor("the lift of her water", 120_000, () =>
        window.__gw.progression.loop.lifted().includes("bell_pool"),
      );
      await session.pause(1500);
      const lifts = await session.eval(() => window.__lifts.slice());
      check(lifts.includes("bell_pool:title:The Bell Pool"), `the lift: ${JSON.stringify(lifts)}`);
      const toasts = await toastsSeen(session);
      const order = [TAKEN_FLOAT, SPARE_FLOAT, DRAWN, CORK_LINE, BELL_LINE].map((t) => toasts.indexOf(t));
      check(
        order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])),
        `the lines: ${JSON.stringify(toasts)}`,
      );
      // Never again: the next fish there is not taken, tonight or another night.
      await session.closeGuides(3000);
      const again = await hookNear(session, "mossback_perch", HER_CENTRE, "lose", () =>
        atNight(session, MIDNIGHT_AT + 60, { evening: 6 }),
      );
      check(!again.thiefAt && again.escape?.reason !== "thief", `taken again: ${JSON.stringify(again)}`);
      // Found: the frame, the cork and the dark tone show, and a cast there fishes the Bell Pool.
      const marks = await herWaterMarks(session);
      check(
        marks.frame && marks.cork && marks.rim === 1 && marks.castPlace === "bell_pool" && !marks.castMist,
        `after the find: ${JSON.stringify(marks)}`,
      );
      // Reloaded (the trip goes on): still found, with the frame and cork on the water. At the tally Murk
      // speaks of the find and the notepad opens on sketch 2; the chart then marks it (Murk's ring is drawn
      // with that mark).
      const saved = await session.saved();
      const next = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await next.boot();
        await next.sail(SLOW_SAIL);
        const kept = await huntOf(next);
        check(kept.found === true && kept.sketches.taken === 5, `after a reload: ${JSON.stringify(kept)}`);
        const after = await herWaterMarks(next);
        check(
          after.frame && after.cork && after.castPlace === "bell_pool",
          `after a reload: ${JSON.stringify(after)}`,
        );
        const { hunt, pad } = await tallyAndPad(next);
        check(hunt === MURK_FOUND, `the tally: "${hunt}"`);
        check(
          pad && pad.page === "where" && pad.drawn.includes("taken") && pad.words.includes(TAKEN_WORDS),
          `the notepad at the tally: ${JSON.stringify(pad)}`,
        );
        check(pad.next === NEXT_SPOT, `the notepad's foot: ${pad.next}`);
        const chart = await chartPlaces(next);
        check(chart.includes("bell_pool"), `the chart after a reload marks ${chart.join(", ")}`);
        await next.collectGameErrors();
        check(!next.errors.length, `errors after reloading: ${next.errors.join("; ")}`);
      } finally {
        await next.close();
      }
      return `taken ${Math.hypot(lost.thiefAt.x - HER_CENTRE.x, lost.thiefAt.z - HER_CENTRE.z).toFixed(1)} m off; found, lifted, lines in order; not again; kept after a reload`;
    },
  },

  {
    name: "the bird at midnight: it plays once, at the first midnight after the night her water was found; never on the night of the find or for unfound water, and not again after a reload",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 900_000,
    editSave: withFound(5),
    async run(session, { page, browser }) {
      await session.sail(SLOW_SAIL);
      await listenForBirdScene(session);
      check((await huntOf(session)).birdCutsceneSeen === false, "an older record was not given the flag");
      // The night of the find (evening 5): the bell and her time, and no cutscene.
      await strikeMidnight(session, 5, MIDNIGHT_AT + 20);
      let seen = await birdSceneSeen(session);
      check(
        !seen.phases.length && !seen.playing && !seen.seen,
        `the night of the find: ${JSON.stringify(seen)}`,
      );
      // Water that is not found: none, on a later night too.
      await session.eval(() => (window.__gw.state.meta.loop.hunt.mossmere.found = false));
      await strikeMidnight(session, 6, MIDNIGHT_AT + 20);
      seen = await birdSceneSeen(session);
      check(
        !seen.phases.length && !seen.playing && !seen.seen,
        `with her water unfound: ${JSON.stringify(seen)}`,
      );
      await session.eval(() => (window.__gw.state.meta.loop.hunt.mossmere.found = true));
      // The first night after the find: it plays through by itself, and the line shows once at its end.
      await strikeMidnight(session, 6);
      await session.waitFor("the bird at midnight to play", 240_000, () => window.__scene.includes("end"));
      seen = await birdSceneSeen(session);
      check(
        JSON.stringify(seen.phases) === JSON.stringify(["start", "take", "end"]) && seen.seen === true,
        `the cutscene: ${JSON.stringify(seen)}`,
      );
      check(
        seen.toasts.filter((t) => t === BIRD_LINE).length === 1 &&
          seen.toasts.lastIndexOf(MIDNIGHT_LINE) < seen.toasts.indexOf(BIRD_LINE),
        `the lines: ${JSON.stringify(seen.toasts)}`,
      );
      // Later in her time the same night: not again.
      await atNight(session, MIDNIGHT_AT + 90);
      await session.pause(2000);
      check((await birdSceneSeen(session)).phases.length === 3, "it started again the same night");
      // Reloaded, on a later night: the flag is kept and it does not play again.
      const saved = await session.saved();
      const next = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await next.boot();
        await next.sail(SLOW_SAIL);
        await listenForBirdScene(next);
        await strikeMidnight(next, 7, MIDNIGHT_AT + 20);
        const after = await birdSceneSeen(next);
        check(
          after.seen === true && !after.playing && !after.phases.includes("start"),
          `after a reload: ${JSON.stringify(after)}`,
        );
        await next.collectGameErrors();
        check(!next.errors.length, `errors after reloading: ${next.errors.join("; ")}`);
      } finally {
        await next.close();
      }
      return "not on the find night or for unfound water; once the next night with its line; not after a reload";
    },
  },

  {
    name: "the bird at midnight: it waits while a fish is on the line; while it plays the night clock stands still and the bird is on the water; one press skips it, the line shows once and play carries on",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 600_000,
    editSave: withFound(3),
    async run(session) {
      await session.sail(SLOW_SAIL);
      await listenForBirdScene(session);
      await listenOnWater(session);
      // A fish on the line through the first stroke: nothing plays until the fight is over.
      await atNight(session, MIDNIGHT_AT - 1, { evening: 5 });
      const hooked = await session.eval(() => {
        const g = window.__gw;
        g.debug.fishOutcome("lose");
        return g.debug.fishHook("mossback_perch") && g.fishing.state;
      });
      check(hooked === "reeling", `could not hook a fish: ${hooked}`);
      await atNight(session, MIDNIGHT_AT + 0.05);
      await atNight(session, MIDNIGHT_AT + 4);
      await session.pause(2000);
      const waiting = await birdSceneSeen(session);
      check(!waiting.phases.length && !waiting.playing, `it played over a fight: ${JSON.stringify(waiting)}`);
      await session.eval(() => window.__gw.debug.fishPlayTo(0.995));
      // The fight plays out (any guide card closed as a player would); then it starts by itself.
      for (const end = Date.now() + 240_000; !(await session.eval(() => !!window.__gw.game.birdScene())); ) {
        check(Date.now() < end, `it did not start after the fight: ${JSON.stringify(await session.state())}`);
        await session.clickButton(/^Got it$/);
        await session.pause(300);
      }
      const during = await session.eval(async () => {
        const g = window.__gw;
        const t0 = g.state.run.phaseTime;
        await new Promise((r) => setTimeout(r, 1200));
        return {
          t0,
          t1: g.state.run.phaseTime,
          cinematic: g.cinematic,
          camera: g.render.landmarkState?.().on ?? null,
          bird: g.debug.wildlife?.()?.staged ?? null,
          scene: g.game.birdScene(),
          fishing: g.fishing.state,
        };
      });
      check(during.t1 === during.t0, `the night clock moved: ${during.t0} to ${during.t1}`);
      check(
        during.cinematic && during.camera && during.bird?.shown && during.scene && during.fishing === "idle",
        `while it plays: ${JSON.stringify(during)}`,
      );
      check(!(await birdSceneSeen(session)).toasts.includes(BIRD_LINE), "the line showed before the end");
      // One press skips it.
      await session.page.keyboard.press("Enter");
      await session.pause(1000);
      const after = await session.eval(() => {
        const g = window.__gw;
        return { cinematic: g.cinematic, fishing: g.fishing.state, t: g.state.run.phaseTime };
      });
      const seen = await birdSceneSeen(session);
      check(
        !seen.playing && !after.cinematic && seen.phases.at(-1) === "end:skipped",
        `after the press: ${JSON.stringify({ ...seen, ...after })}`,
      );
      check(
        seen.toasts.filter((t) => t === BIRD_LINE).length === 1,
        `the line: ${JSON.stringify(seen.toasts)}`,
      );
      check(after.fishing === "idle", `the press cast the line: ${after.fishing}`);
      // Play carries on: the night clock runs again (a first-play guide box may open in the free moment after
      // the scene, and it holds the clock until it is closed).
      await session.closeGuides(3000);
      await session.pause(1500);
      const later = await session.eval(() => window.__gw.state.run.phaseTime);
      check(later > after.t, `the night clock stayed stopped at ${after.t}`);
      // Nothing on the water said or showed what it is.
      const { lines, models } = await heardOnWater(session);
      const named = lines.filter((l) => HER_WORDS.test(l));
      check(!named.length && !models.length, `named or shown: ${JSON.stringify({ named, models })}`);
      return `waited out the fight; clock held at ${during.t0.toFixed(1)} s; skipped with one press; the line once`;
    },
  },

  {
    name: "the bird at midnight: on the nights after it was seen, a splash and a ripple mark her spot at the first stroke, with no cutscene and no line",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 420_000,
    editSave: withFound(2, { birdCutsceneSeen: true }),
    async run(session) {
      await session.sail(SLOW_SAIL);
      await listenForBirdScene(session);
      await atNight(session, MIDNIGHT_AT - 1, { evening: 5 });
      check(!(await birdSceneSeen(session)).phases.length, "a mark before midnight");
      await strikeMidnight(session, 5, MIDNIGHT_AT + 30);
      await atNight(session, MIDNIGHT_AT + 90);
      await session.pause(1500);
      const seen = await birdSceneSeen(session);
      check(JSON.stringify(seen.phases) === JSON.stringify(["mark"]), `the marks: ${JSON.stringify(seen)}`);
      check(
        !seen.playing && !seen.toasts.includes(BIRD_LINE),
        `a cutscene or its line: ${JSON.stringify(seen)}`,
      );
      return "one splash at the first stroke; no cutscene, no line";
    },
  },

  {
    name: "the theft's own words: a fish the thief takes shows no got-away toast, card or gear word and joins no got-away list; a fish that gets away still shows its gear word",
    fixture: "mid-mossmere",
    debug: true,
    editSave: withMap,
    async run(session) {
      await session.sail(SLOW_SAIL);
      // An escape as the fight sends it (fish:escaped), for a trophy fish the thief took and for one that threw
      // the hook. What shows and what the save keeps after each.
      const escape = (reason) =>
        session.eval(async (reason) => {
          const g = window.__gw;
          const meta = g.state.meta;
          const count = () => ({
            journal: meta.journal?.mossback_perch?.gotAway?.length ?? 0,
            run: g.state.run?.flags?.gotAway?.length ?? 0,
            lastAway: JSON.stringify(meta.lastAway ?? null),
          });
          const before = count();
          const word = "Its rough lips wore through your line. Chafe Gut won't wear through like that.";
          g.bus.emit("fish:escaped", {
            speciesId: "mossback_perch",
            sizeClass: "trophy",
            ancient: false,
            z: 1.6,
            approxLength: 40,
            reason,
            place: null,
            x: -3,
            zPos: -13,
            markedFish: false,
            legendary: false,
            zone: "mossmere",
            partLossText: word,
            ...(reason === "thief" ? { onLead: false } : {}),
          });
          await new Promise((r) => setTimeout(r, 600));
          const on = (sel) => !!document.querySelector(`${sel}.gw-on`);
          return {
            before,
            after: count(),
            toast: on(".gw-away"),
            card: on(".gw-gotaway"),
            word: on(".gw-strike") && document.querySelector(".gw-strike-w")?.textContent === word,
          };
        }, reason);
      const taken = await escape("thief");
      check(!taken.toast && !taken.card && !taken.word, `the theft showed: ${JSON.stringify(taken)}`);
      check(
        JSON.stringify(taken.after) === JSON.stringify(taken.before),
        `the theft joined a got-away list: ${JSON.stringify(taken)}`,
      );
      // The same fish getting away the ordinary way still shows its gear word. (On a trip the game keeps no
      // got-away list for ordinary fish either, so only the word tells them apart.)
      const lost = await escape("thrown");
      check(lost.word, `an ordinary escape: ${JSON.stringify(lost)}`);
      return "theft: nothing shown or kept; an ordinary escape: its word shown";
    },
  },

  {
    name: "her water: an old save that owns the Bell Pool loads as found, with sketches 1 and 2 drawn and sketch 2 saying it found the spot itself",
    fixture: "legend-sold",
    // Her hunt is not over: she has never been landed in this copy of the save.
    editSave: unsold(),
    debug: true,
    async run(session) {
      await session.toHome();
      const h = await huntOf(session);
      check(
        h.found === true &&
          h.foundBy === "chart" &&
          h.sketches.map > 0 &&
          h.sketches.taken > 0 &&
          h.murkFound,
        `the record: ${JSON.stringify(h)}`,
      );
      await session.eval(() => window.__gw.ui.openJournal({ tab: "notepad" }));
      await session.waitFor(
        "the notepad tab",
        10_000,
        () => !!document.querySelector(".gw-journal-pad .gw-pad"),
      );
      const pad = await notepadShown(session, ".gw-journal-pad .gw-pad");
      // Back to the barge as a player gets there. (closeAll would shut the barge's own menu too, and the Chart
      // button with it.)
      await backToJetty(session);
      check(
        JSON.stringify(pad?.drawn) === '["map","taken"]' && pad.words.includes(TAKEN_SELF),
        `the notepad: ${JSON.stringify(pad)}`,
      );
      check(
        !pad.words.includes(TAKEN_WORDS) && pad.next === NEXT_SPOT,
        `the notepad: ${JSON.stringify(pad)}`,
      );
      const chart = await chartPlaces(session);
      check(chart.includes("bell_pool"), `the chart marks ${chart.join(", ")}`);
      return `found by its chart; sketches ${pad.drawn.join(", ")}; "${TAKEN_SELF}"`;
    },
  },

  {
    name: "her water: the nudges: with the map but not in Hob's part at midnight, Murk says to be there; in it with no find, he says to watch for boils; the notepad's foot moves on with them",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 720_000,
    // The line-up was drawn at the tally after the map, so this tally has only its own word.
    editSave: withLineup(),
    async run(session) {
      // Evening 5: away from Hob's part all night.
      await session.sail(SLOW_SAIL);
      await session.eval(() => window.__gw.player.teleport({ x: 30, z: 30 }, 0));
      await atNight(session, MIDNIGHT_AT + 30);
      const one = await tallyAndPad(session);
      check(one.hunt === MURK_MIDNIGHT, `after an evening away: "${one.hunt}"`);
      let view = await session.eval(() => window.__gw.progression.loop.notepad());
      check(view?.next === "midnight", `the notepad's foot: ${JSON.stringify(view)}`);
      // Evening 6: in Hob's part in her time, and nothing found.
      await session.sail(SLOW_SAIL);
      await session.eval((c) => window.__gw.player.teleport({ x: c.x - 10, z: c.z - 4 }, 0), HER_CENTRE);
      await atNight(session, MIDNIGHT_AT + 30);
      const partAt = (await huntOf(session)).partAt;
      check(partAt === 6, `in Hob's part at midnight: partAt ${partAt}`);
      const two = await tallyAndPad(session);
      check(two.hunt === MURK_BOILS, `after an evening there: "${two.hunt}"`);
      view = await session.eval(() => window.__gw.progression.loop.notepad());
      check(view?.next === "boils", `the notepad's foot: ${JSON.stringify(view)}`);
      const record = await huntOf(session);
      check(record.nudged.midnight === 5 && record.nudged.boils === 6, JSON.stringify(record.nudged));
      return "Murk's midnight line at evening 5, his boils line at evening 6";
    },
  },

  {
    name: "leader: Pike Wire and Chafe Gut shift bites by their tags in all three bite paths, on bait and on lures, never to zero, and add Grip to toothy and rough fish",
    fixture: "legend-sold",
    debug: true,
    editSave: withParts(["sounding_lead", "pike_wire", "chafe_gut"]),
    async run(session) {
      // An older save that sold her has Hob's Lamp: taken away here, so the rolls compare with the build before it.
      await dropLamp(session);
      await session.sail(SLOW_SAIL);
      const ratioCheck = (rolls, leader, want, label) => {
        const plain = rolls.plain_knot.shares,
          on = rolls[leader].shares,
          base = on.mossback_perch / plain.mossback_perch;
        check(plain.mossback_perch > 0, `${label}: no Mossback Perch to compare against`);
        let moved = 0;
        for (const id of Object.keys(plain).filter((id) => plain[id] > 0)) {
          check(on[id] > 0, `${label}: ${id} bites on the Plain Knot but not on ${leader}`);
          const ratio = on[id] / plain[id] / base,
            expect = want(id);
          check(
            near(ratio, expect, 1e-6),
            `${label}: ${id} ${ratio.toFixed(4)} times as often, expected ${expect}`,
          );
          expect !== 1 && moved++;
        }
        check(moved > 0, `${label}: no tagged fish here, so this proves nothing`);
        return moved;
      };
      // 1. Pool rows (l1), bait: wary fish x0.7 on Pike Wire, delicate x0.7 on Chafe Gut, the rest unchanged.
      await session.eval(() => window.__gw.debug.setPhase("calm"));
      const bait = await rollLeaders(session, ["plain_knot", "pike_wire", "chafe_gut"], { bait: "mireworm" });
      check(
        bait.pike_wire.leader === "pike_wire" && bait.plain_knot.leader === null,
        "the leader did not fish",
      );
      const wary = ratioCheck(bait, "pike_wire", (id) => (WARY.includes(id) ? 0.7 : 1), "bait, Pike Wire");
      const dainty = ratioCheck(
        bait,
        "chafe_gut",
        (id) => (DELICATE.includes(id) ? 0.7 : 1),
        "bait, Chafe Gut",
      );
      // On the Sounding Lead too: a Dusk Minnow (a high feeder, x0.5) on Chafe Gut (x0.7) is at the 0.35 floor.
      const lead = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          d = window.__gw.debug;
        loop.fitDepth("lead");
        const roll = (id) => (loop.fitPart("leader", id), d.fishPoolRoll(1, { bait: "mireworm" }).shares);
        const out = { plain: roll("plain_knot"), gut: roll("chafe_gut") };
        loop.fitPart("leader", "plain_knot");
        loop.fitDepth("float");
        return out;
      });
      const leadRatio =
        lead.gut.dusk_minnow / lead.plain.dusk_minnow / (lead.gut.mossback_perch / lead.plain.mossback_perch);
      check(
        near(leadRatio, 0.7, 1e-6) && lead.gut.dusk_minnow > 0,
        `the lead and Chafe Gut on a Dusk Minnow: ${leadRatio}`,
      );
      // 2. Sign and sight takes (_7): a prerolled chub takes 0.7 times as surely on wire; on the lead with Chafe Gut a
      // Dusk Minnow takes at 0.35 of its float chance, never 0.
      const takes = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          d = window.__gw.debug,
          take = (sp, base) =>
            d.fishPoolRoll(1, { bait: "mireworm", preroll: { speciesId: sp, base } }).preroll;
        const chubPlain = take("likely_chub", 0.45);
        loop.fitPart("leader", "pike_wire");
        const chubWire = take("likely_chub", 0.45);
        const perchWire = take("mossback_perch", 0.45);
        loop.fitPart("leader", "plain_knot");
        const perchPlain = take("mossback_perch", 0.45);
        const minnowFloat = take("dusk_minnow", 0.45);
        loop.fitDepth("lead");
        loop.fitPart("leader", "chafe_gut");
        const minnowFloor = take("dusk_minnow", 0.45);
        loop.fitPart("leader", "plain_knot");
        loop.fitDepth("float");
        return { chubPlain, chubWire, perchPlain, perchWire, minnowFloat, minnowFloor };
      });
      check(
        near(takes.chubWire, takes.chubPlain * 0.7, 1e-9),
        `chub take ${takes.chubPlain} -> ${takes.chubWire}`,
      );
      check(
        takes.perchPlain > 0 && near(takes.perchWire, takes.perchPlain, 1e-9),
        `an untagged perch's take moved: ${JSON.stringify(takes)}`,
      );
      check(
        takes.minnowFloor > 0 && near(takes.minnowFloor, takes.minnowFloat * 0.35, 1e-9),
        `minnow take on the lead and gut ${takes.minnowFloor}, float ${takes.minnowFloat}`,
      );
      // 3. Guests (P7): the Veil Notebook's Rosefleck Trout (wary) at the inflow by day bites 0.7 times as often.
      await session.eval(() => {
        window.__gw.progression.loop.state().finds.got.veil_notebook = 1;
        window.__gw.player.teleport({ x: 54, z: 4 }, 0);
      });
      await session.pause(1500);
      const guest = await rollLeaders(session, ["plain_knot", "pike_wire"], { bait: "mireworm" });
      const odds = (p) => p / (1 - p),
        g0 = guest.plain_knot.shares.rosefleck_trout,
        g1 = guest.pike_wire.shares.rosefleck_trout;
      check(g0 > 0, `no Rosefleck Trout guest at ${guest.plain_knot.area}`);
      check(near(odds(g1), 0.7 * odds(g0), 1e-9), `guest share ${g0} -> ${g1}, expected odds x0.7`);
      // 4. A lure cast: the leader still counts.
      const lure = await session.eval(() => {
        const loop = window.__gw.progression.loop;
        window.__gw.player.teleport({ x: 0, z: 30 }, 0);
        loop.changeHook({ lure: "feather_fly" });
        return true;
      });
      await session.pause(1500);
      const lureRolls = await rollLeaders(session, ["plain_knot", "pike_wire"], {});
      await session.eval(() => window.__gw.progression.loop.changeHook({ lure: null, bait: "mireworm" }));
      check(lure && lureRolls.pike_wire.leader === "pike_wire", "no leader on the lure cast");
      const onLure = ratioCheck(
        lureRolls,
        "pike_wire",
        (id) => (WARY.includes(id) ? 0.7 : 1),
        "lure, Pike Wire",
      );
      // 5. Grip when landing: +4 for toothy fish on wire and rough mouths on gut, nothing else, never for her.
      const grip = await session.eval(() => {
        const parts = (id, leader) =>
          window.__gw.data.catchParts(
            id,
            "keeper",
            { hold: { rod: 5, line: 5, reel: 5 } },
            { strike: "clean", lake: "mossmere", leader },
          );
        const gain = (id, leader) => parts(id, leader).hold - parts(id, null).hold;
        const her = (leader) =>
          window.__gw.data.catchParts(
            "belled_matriarch",
            "legend",
            { hold: { rod: 5, line: 5, reel: 5 } },
            { strike: "clean", leader },
          ).hold;
        return {
          pikeWire: gain("reedjaw_pike", "pike_wire"),
          milkeyeWire: gain("milkeye_perch", "pike_wire"),
          carpGut: gain("weeping_carp", "chafe_gut"),
          carpWire: gain("weeping_carp", "pike_wire"),
          perchWire: gain("mossback_perch", "pike_wire"),
          pikeP: [parts("reedjaw_pike", null).p, parts("reedjaw_pike", "pike_wire").p],
          her: her("chafe_gut") - her(null),
        };
      });
      check(
        grip.pikeWire === 4 &&
          grip.milkeyeWire === 4 &&
          grip.carpGut === 4 &&
          grip.carpWire === 0 &&
          grip.perchWire === 0 &&
          grip.her === 0,
        `Grip: ${JSON.stringify(grip)}`,
      );
      check(grip.pikeP[1] > grip.pikeP[0], `a pike lands no more often on wire: ${grip.pikeP}`);
      return `bait: ${wary} wary and ${dainty} dainty kinds x0.7; lead floor 0.35; takes ${takes.chubPlain} -> ${takes.chubWire}; guest odds x0.7; lure ${onLure} kinds; Grip +4`;
    },
  },

  {
    name: "hook: on the Turnback Hook a self-setter's struck strike is clean (a hard take too) and a quick nibbler's clean is struck, on bait only",
    fixture: "mid-mossmere",
    debug: true,
    editSave: withParts(["turnback_hook"], { hook: "turnback_hook" }),
    timeoutMs: 420_000,
    async run(session) {
      await session.sail(SLOW_SAIL);
      const grades = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          d = window.__gw.debug,
          set = (grade, speciesId) => d.fishHookSet({ grade, speciesId });
        const out = {
          carpStruck: set("struck", "weeping_carp"),
          pikeStruck: set("struck", "reedjaw_pike"),
          carpClean: set("clean", "weeping_carp"),
          carpEarly: set("early", "weeping_carp"),
          chubClean: set("clean", "likely_chub"),
          chubStruck: set("struck", "likely_chub"),
          perchStruck: set("struck", "mossback_perch"),
          perchClean: set("clean", "mossback_perch"),
        };
        loop.fitPart("hook", "mere_hook");
        out.mereCarp = set("struck", "weeping_carp");
        out.mereChub = set("clean", "likely_chub");
        loop.fitPart("hook", "turnback_hook");
        loop.changeHook({ lure: "feather_fly" });
        out.lureCarp = set("struck", "weeping_carp");
        out.lureChub = set("clean", "likely_chub");
        loop.changeHook({ lure: null, bait: "mireworm" });
        return out;
      });
      const want = {
        carpStruck: ["clean", "turnback_hook"],
        pikeStruck: ["clean", "turnback_hook"],
        carpClean: ["clean", "turnback_hook"],
        carpEarly: ["early", "turnback_hook"],
        chubClean: ["struck", "turnback_hook"],
        chubStruck: ["struck", "turnback_hook"],
        perchStruck: ["struck", "turnback_hook"],
        perchClean: ["clean", "turnback_hook"],
        mereCarp: ["struck", null],
        mereChub: ["clean", null],
        lureCarp: ["struck", null],
        lureChub: ["clean", null],
      };
      for (const [k, [grade, hook]] of Object.entries(want))
        check(
          grades[k]?.grade === grade && grades[k]?.hook === hook,
          `${k}: ${JSON.stringify(grades[k])}, expected ${grade} on ${hook}`,
        );
      // At the real strike: the debug hook strikes "struck", as a hard take does (Nn("struck", null, true)). On the
      // Turnback Hook a carp's strike becomes clean, with the word "Set itself".
      await session.eval(() => {
        window.__setItself = 0;
        window.__gw.bus.on("fishing:setItself", () => window.__setItself++);
      });
      const carp = await loseSmallFish(session, "weeping_carp");
      const seen = await session.eval(() => window.__setItself);
      check(
        carp?.grade === "clean" && seen === 1,
        `the carp on the Turnback: ${JSON.stringify({ grade: carp?.grade, seen })}`,
      );
      return `struck -> clean for carp and pike, clean -> struck for chub, nothing on the Mere Hook or a lure; a real carp strike clean`;
    },
  },

  {
    name: "tackle arrival: one piece a tally, the hook after its beat or on a quiet tally after the tin, the leaders after Hob's map and never Chafe Gut sooner, Pike Wire alone after a first pike",
    fixture: "mid-mossmere",
    debug: true,
    async run(session) {
      await session.boot();
      const r = await session.eval(() => {
        const g = window.__gw.data,
          arrive = g.rigArrivalAtTally,
          beat = g.noteArrivalBeat,
          loop = (parts = ["cork_float", "plain_knot", "mere_hook"], map = 0) => ({
            parts: [...parts],
            arrivals: { seq: 0, beats: { turnback_hook: 0, pike_wire: 0, leaders: 0 }, shelved: [] },
            hunt: { mossmere: { sketches: { map } } },
          }),
          tallies = (l, n, water = "mossmere") => Array.from({ length: n }, () => arrive(l, water));
        const out = {};
        // Nothing due and no tin yet: nothing. With the tin: the hook on the next quiet tally, then nothing.
        out.noTin = tallies(loop(), 2);
        let l = loop(["cork_float", "plain_knot", "mere_hook", "sounding_lead", "minnow_tin"]);
        out.quiet = tallies(l, 2);
        // A carp ran (the hook's beat) before Hob's map: the hook, then the leaders.
        l = loop();
        beat(l, "turnback_hook");
        l.hunt.mossmere.sketches.map = 3;
        out.hookThenLeaders = tallies(l, 3);
        // The map first, then a pike: both leaders together, and no Pike Wire alone after.
        l = loop();
        l.hunt.mossmere.sketches.map = 2;
        out.mapFirst = arrive(l, "mossmere");
        beat(l, "pike_wire");
        out.afterMap = arrive(l, "mossmere");
        out.mapShelf = [...l.arrivals.shelved];
        // A pike first: Pike Wire alone, and Chafe Gut only after the map, named alone.
        l = loop();
        beat(l, "pike_wire");
        out.pikeAlone = tallies(l, 3);
        out.gutWaits = l.arrivals.shelved.includes("chafe_gut");
        l.hunt.mossmere.sketches.map = 5;
        out.gutAfterMap = arrive(l, "mossmere");
        // A tie goes to the hook.
        l = loop();
        l.arrivals.beats = { turnback_hook: 4, pike_wire: 4, leaders: 4 };
        out.tie = tallies(l, 3);
        // Sporewood: its own Burl Hook on a quiet tally once Murk's two gifts there are given, never Mossmere's
        // Turnback Hook.
        l = loop(["cork_float", "plain_knot", "mere_hook", "minnow_tin", "drift_float", "seed_pouch"]);
        beat(l, "turnback_hook");
        out.sporewood = arrive(l, "sporewood");
        return out;
      });
      const key = (a) => (a ? `${a.gift}:${a.giftSay}` : null);
      const seq = (list) => JSON.stringify(list.map(key));
      check(seq(r.noTin) === "[null,null]", `no tin: ${seq(r.noTin)}`);
      check(seq(r.quiet) === '["turnback_hook:quiet",null]', `quiet: ${seq(r.quiet)}`);
      check(
        seq(r.hookThenLeaders) === '["turnback_hook:beat","leaders:beat",null]',
        `hook beat then map: ${seq(r.hookThenLeaders)}`,
      );
      check(
        key(r.mapFirst) === "leaders:beat" && r.afterMap === null,
        `map first: ${key(r.mapFirst)}, then ${key(r.afterMap)}`,
      );
      check(
        JSON.stringify(r.mapShelf) === '["pike_wire","chafe_gut"]',
        `the shelf after the map: ${r.mapShelf}`,
      );
      check(
        seq(r.pikeAlone) === '["pike_wire:beat",null,null]' && !r.gutWaits,
        `pike first: ${seq(r.pikeAlone)}, gut ${r.gutWaits}`,
      );
      check(key(r.gutAfterMap) === "leaders:gutOnly", `the gut after the map: ${key(r.gutAfterMap)}`);
      check(seq(r.tie) === '["turnback_hook:beat","pike_wire:beat","leaders:gutOnly"]', `tie: ${seq(r.tie)}`);
      check(key(r.sporewood) === "burl_hook:quiet", `Sporewood: ${key(r.sporewood)}`);
      return "one a tally in beat order, a tie to the hook, the quiet hook after the tin, Chafe Gut only after the map";
    },
  },

  {
    name: "tackle arrival at the tally: the Turnback Hook on a quiet tally after the tin with Murk's line, then the leaders after Hob's map, on the shelf at 40 and 60, and kept after a reload",
    fixture: "mid-mossmere",
    debug: true,
    editSave: withTin,
    timeoutMs: 720_000,
    async run(session, { page, browser }) {
      await session.sail(SLOW_SAIL);
      const before = await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        return {
          parts: [...s.parts],
          fitted: { ...s.fitted },
          arrivals: JSON.parse(JSON.stringify(s.arrivals)),
        };
      });
      check(
        before.parts.includes("plain_knot") &&
          before.parts.includes("mere_hook") &&
          before.fitted.leader === "plain_knot" &&
          before.fitted.hook === "mere_hook",
        `the old save did not gain the defaults: ${JSON.stringify(before)}`,
      );
      await session.catchFish("mossback_perch");
      const first = await tallyAndGift(session);
      check(
        first?.text.includes(HOOK_LINE) && first.text.includes("Turnback Hook"),
        `the first tally: ${JSON.stringify(first)}`,
      );
      // Hob's map is drawn (as his first talk does): at the next tally the leaders arrive.
      await session.eval(() => {
        const loop = window.__gw.progression.loop.state();
        loop.hunt.mossmere.sketches.map = loop.evenings;
        loop.hunt.mossmere.mapBy = "hob";
      });
      await session.sail(SLOW_SAIL);
      await session.catchFish("mossback_perch");
      const second = await tallyAndGift(session);
      check(
        second?.text.includes(LEADERS_LINE) && second.text.includes("Pike Wire and Chafe Gut"),
        `the second tally: ${JSON.stringify(second)}`,
      );
      const shelf = (s) =>
        s.eval(() =>
          (window.__gw.progression.loop.shelf().tabs.find((t) => t.id === "tackle")?.items || [])
            .filter((c) => c.id.startsWith("part:"))
            .map((c) => `${c.id}:${c.price}:${c.bought}`),
        );
      const cards = await shelf(session);
      check(
        JSON.stringify(cards) ===
          '["part:turnback_hook:40:false","part:pike_wire:60:false","part:chafe_gut:60:false"]',
        `the shelf: ${JSON.stringify(cards)}`,
      );
      const saved = await session.saved();
      const again = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await again.boot();
        await again.toHome();
        const kept = await shelf(again);
        check(JSON.stringify(kept) === JSON.stringify(cards), `after a reload: ${JSON.stringify(kept)}`);
        await again.collectGameErrors();
        check(!again.errors.length, `errors after reloading: ${again.errors.join("; ")}`);
      } finally {
        await again.close();
      }
      return `"${HOOK_LINE}" then "${LEADERS_LINE}"; ${cards.length} parts on the shelf, kept after a reload`;
    },
  },

  {
    name: "tackle screen: the Leader and Hook rows show only once there is a choice, fitting works, a bought part is fitted, and a lure carries its own hook",
    fixture: "mid-mossmere",
    debug: true,
    editSave: (save) => {
      withParts([])(save);
      save.meta.loop.arrivals = { seq: 1, beats: { turnback_hook: 1 }, shelved: ["turnback_hook"] };
    },
    async run(session) {
      await session.toHome();
      check(
        (await partRow(session, "leader")) === null && (await partRow(session, "hook")) === null,
        "a row with no choice",
      );
      await closeTackle(session);
      const bought = await session.eval(() => {
        const loop = window.__gw.progression.loop;
        window.__gw.debug.loop.giveClams(500);
        const r = loop.buy("part:turnback_hook");
        return { ok: r?.ok === true, fitted: loop.state().fitted.hook, parts: [...loop.state().parts] };
      });
      check(
        bought.ok && bought.fitted === "turnback_hook" && bought.parts.includes("turnback_hook"),
        `buying: ${JSON.stringify(bought)}`,
      );
      const row = await partRow(session, "hook");
      check(
        JSON.stringify(row?.chips) === '[{"key":"mere_hook","on":false},{"key":"turnback_hook","on":true}]' &&
          JSON.stringify(row.lines) ===
            JSON.stringify([
              "Fish that grab and run, such as carp, bass and pike, are always hooked clean.",
              "Quick nibblers, such as minnows and chub, are never hooked clean.",
            ]),
        `the Hook row: ${JSON.stringify(row)}`,
      );
      check((await partRow(session, "leader")) === null, "a Leader row with only the Plain Knot");
      // Pressing the Mere Hook fits it.
      await session.eval(() =>
        document.querySelector('.gw-rig-tray[data-part="hook"] .gw-rig-opt[data-key="mere_hook"]').click(),
      );
      await session.pause(800);
      const after = await session.eval(() => window.__gw.progression.loop.state().fitted.hook);
      const row2 = await partRow(session, "hook");
      check(
        after === "mere_hook" && row2?.chips[0]?.on === true,
        `after pressing the Mere Hook: ${after} ${JSON.stringify(row2)}`,
      );
      await closeTackle(session);
      // With a lure on, the Hook merges into the lure: no Hook part, and the lure's tray says why.
      await session.eval(() => window.__gw.progression.loop.changeHook({ lure: "feather_fly" }));
      const hookUnderLure = await partRow(session, "hook");
      const lureRow = await rigTray(session, "lure");
      await closeTackle(session);
      check(
        hookUnderLure === null && lureRow?.notes.includes("Lures carry their own hooks."),
        `with a lure: ${JSON.stringify({ hookUnderLure, lureRow })}`,
      );
      return "no rows with one option; the Hook row with both, its lines, a press fits; one line under a lure";
    },
  },

  {
    name: "loss words: once the part is on the shelf, a pike bitten through, a rough mouth worn through and a hard take that ran each say why on the default part, once a night",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 420_000,
    async run(session) {
      await session.sail(SLOW_SAIL);
      const r = await session.eval(() => {
        const g = window.__gw,
          loop = g.progression.loop,
          word = (speciesId, hardTake = false) => g.debug.fishLossWord({ speciesId, hardTake });
        const out = { before: [word("reedjaw_pike"), word("weeping_carp"), word("weeping_carp", true)] };
        loop.state().arrivals.shelved.push("pike_wire", "chafe_gut", "turnback_hook");
        out.pike = [word("reedjaw_pike"), word("reedjaw_pike"), word("milkeye_perch")];
        out.carp = [word("weeping_carp"), word("overbold_bass")];
        out.perch = word("mossback_perch", true);
        out.ran = [word("kissmark_trout", true), word("weeping_carp", true)];
        (g.state.run.flags ||= {}).partWords = {};
        loop.state().parts.push("pike_wire");
        loop.fitPart("leader", "pike_wire");
        out.onWire = [word("reedjaw_pike"), word("weeping_carp")];
        loop.fitPart("leader", "plain_knot");
        (g.state.run.flags ||= {}).partWords = {};
        loop.state().lures.includes("feather_fly") || loop.state().lures.push("feather_fly");
        loop.changeHook({ lure: "feather_fly" });
        out.lureRan = word("kissmark_trout", true);
        loop.changeHook({ lure: null, bait: "mireworm" });
        (g.state.run.flags ||= {}).partWords = {};
        return out;
      });
      check(JSON.stringify(r.before) === "[null,null,null]", `before the shelf: ${JSON.stringify(r.before)}`);
      check(
        r.pike[0] === LOSS_TEETH && r.pike[1] === null && r.pike[2] === null,
        `pike: ${JSON.stringify(r.pike)}`,
      );
      check(r.carp[0] === LOSS_LIPS && r.carp[1] === null, `carp: ${JSON.stringify(r.carp)}`);
      check(r.perch === null, `a perch said: ${r.perch}`);
      check(r.ran[0] === LOSS_RAN && r.ran[1] === null, `ran: ${JSON.stringify(r.ran)}`);
      check(r.onWire[0] === null && r.onWire[1] === null, `on Pike Wire: ${JSON.stringify(r.onWire)}`);
      check(r.lureRan === null, `on a lure: ${r.lureRan}`);
      // A real loss on the water: a pike lost on the Plain Knot carries the words and shows them by the float.
      const lost = await loseSmallFish(session, "reedjaw_pike");
      check(lost?.partLossText === LOSS_TEETH && !lost.overCap, `the pike's loss: ${JSON.stringify(lost)}`);
      return "each once a night, only with the part on the shelf, never on the better part or a lure";
    },
  },
  // ---- Sporewood's Leader and Hook parts (sporewood-plan.md "Tackle") ------------------------------------

  {
    name: "Sporewood's leaders: the Brass Trace and the Mossthread Snood shift bites by their tags on bait, on lures and in sign and sight takes, never to zero, and change Grip on toothy and rough fish; the Plain Knot's losses name the Brass Trace",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: withSporeParts(["brass_trace", "mossthread_snood"]),
    timeoutMs: 420_000,
    async run(session) {
      await session.sail(SLOW_SAIL);
      const LEADERS = ["plain_knot", "brass_trace", "mossthread_snood"];
      // 1. Pool rows, bait, by day: shy fish x0.7 on the trace and x1.4 on the snood; toothy and rough fish bite as
      // on the Plain Knot (their tags are Grip only). The crayfish has no tag.
      await session.eval(() => window.__gw.debug.setPhase("calm"));
      const bait = await rollLeaders(session, LEADERS, { bait: "spore_cake" });
      check(
        bait.brass_trace.leader === "brass_trace" && bait.plain_knot.leader === null,
        `the leader did not fish: ${bait.brass_trace.leader}`,
      );
      const shy = (mult) => (id) => (SPORE_SHY.includes(id) ? mult : 1);
      const onTrace = leaderRatios(bait, "brass_trace", "capshell_crayfish", shy(0.7), "bait, Brass Trace");
      const onSnood = leaderRatios(bait, "mossthread_snood", "capshell_crayfish", shy(1.4), "bait, Snood");
      // 2. Sign and sight takes: a prerolled barb takes 0.7 times as surely on the trace and 1.4 times on the snood
      // (raised, never past 0.9); an untagged crayfish's take does not move.
      const takes = await session.eval((LEADERS) => {
        const loop = window.__gw.progression.loop,
          d = window.__gw.debug,
          take = (sp) =>
            d.fishPoolRoll(1, { bait: "spore_cake", preroll: { speciesId: sp, base: 0.45 } }).preroll,
          out = {};
        for (const id of LEADERS) {
          loop.fitPart("leader", id);
          out[id] = { barb: take("falsesmile_barb"), cray: take("capshell_crayfish") };
        }
        loop.fitPart("leader", "plain_knot");
        return out;
      }, LEADERS);
      const p0 = takes.plain_knot;
      check(
        p0.barb > 0 &&
          near(takes.brass_trace.barb, p0.barb * 0.7, 1e-9) &&
          near(takes.mossthread_snood.barb, Math.min(0.9, p0.barb * 1.4), 1e-9) &&
          near(takes.brass_trace.cray, p0.cray, 1e-9) &&
          near(takes.mossthread_snood.cray, p0.cray, 1e-9),
        `sign takes: ${JSON.stringify(takes)}`,
      );
      // 3. A lure cast at dusk (the Spore Moth): the leader still counts. The Plumgill Perch has no leader tag.
      await session.eval(() => {
        window.__gw.debug.setPhase("dusk");
        window.__gw.progression.loop.changeHook({ lure: "spore_moth" });
      });
      const lure = await rollLeaders(session, LEADERS, {});
      await session.eval(() => window.__gw.progression.loop.changeHook({ lure: null, bait: "spore_cake" }));
      const lureTrace = leaderRatios(lure, "brass_trace", "plumgill_perch", shy(0.7), "lure, Brass Trace");
      leaderRatios(lure, "mossthread_snood", "plumgill_perch", shy(1.4), "lure, Snood");
      // 4. Grip when landing: +4 for toothy and rough fish on the trace, -4 for toothy fish on the snood.
      const grip = await session.eval(() => {
        const parts = (id, leader) =>
          window.__gw.data.catchParts(
            id,
            "keeper",
            { hold: { rod: 5, line: 5, reel: 5 } },
            { strike: "clean", lake: "sporewood", leader },
          );
        const gain = (id, leader) => parts(id, leader).hold - parts(id, null).hold;
        return {
          puffTrace: gain("sporebelly_puffer", "brass_trace"),
          puffSnood: gain("sporebelly_puffer", "mossthread_snood"),
          catTrace: gain("cindertail_catfish", "brass_trace"),
          catSnood: gain("cindertail_catfish", "mossthread_snood"),
          eelTrace: gain("threadling_eel", "brass_trace"),
          barbTrace: gain("falsesmile_barb", "brass_trace"),
          barbSnood: gain("falsesmile_barb", "mossthread_snood"),
          crayTrace: gain("capshell_crayfish", "brass_trace"),
          puffP: ["mossthread_snood", null, "brass_trace"].map((l) => parts("sporebelly_puffer", l).p),
        };
      });
      check(
        grip.puffTrace === 4 &&
          grip.puffSnood === -4 &&
          grip.catTrace === 4 &&
          grip.catSnood === 0 &&
          grip.eelTrace === 4 &&
          grip.barbTrace === 0 &&
          grip.barbSnood === 0 &&
          grip.crayTrace === 0 &&
          grip.puffP[0] < grip.puffP[1] &&
          grip.puffP[1] < grip.puffP[2],
        `Grip: ${JSON.stringify(grip)}`,
      );
      // 5. On the Plain Knot, with the Brass Trace owned, a puffer and a catfish lost say so, once a night each;
      // on the trace or the snood nothing is said.
      const words = await session.eval(() => {
        const g = window.__gw,
          loop = g.progression.loop,
          word = (speciesId) => g.debug.fishLossWord({ speciesId });
        const out = {
          knot: [word("sporebelly_puffer"), word("cindertail_catfish"), word("lostsea_mackerel")],
        };
        (g.state.run.flags ||= {}).partWords = {};
        loop.fitPart("leader", "mossthread_snood");
        out.snood = [word("sporebelly_puffer"), word("cindertail_catfish")];
        loop.fitPart("leader", "plain_knot");
        out.cray = word("capshell_crayfish");
        (g.state.run.flags ||= {}).partWords = {};
        return out;
      });
      check(
        sameJson(words.knot, [SPORE_LOSS_TEETH, SPORE_LOSS_LIPS, null]) &&
          sameJson(words.snood, [null, null]) &&
          words.cray === null,
        `loss words: ${JSON.stringify(words)}`,
      );
      return `bait: ${onTrace} shy kinds x0.7 on the trace, ${onSnood} x1.4 on the snood; takes ${p0.barb} -> ${takes.brass_trace.barb} / ${takes.mossthread_snood.barb}; lure ${lureTrace} kinds; Grip +4 / -4`;
    },
  },

  {
    name: "Burl Hook: in Sporewood a self-setter's struck strike is clean (a hard take too) and a quick nibbler's clean is struck, on bait only; a hard take lost on the Mere Hook names it",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: withSporeParts(["burl_hook"], { hook: "burl_hook" }),
    timeoutMs: 420_000,
    async run(session) {
      await session.sail(SLOW_SAIL);
      const grades = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          d = window.__gw.debug,
          set = (grade, speciesId) => d.fishHookSet({ grade, speciesId });
        const out = {
          catStruck: set("struck", "cindertail_catfish"),
          eelStruck: set("struck", "threadling_eel"),
          koiStruck: set("struck", "hushcap_koi"),
          catClean: set("clean", "cindertail_catfish"),
          catEarly: set("early", "cindertail_catfish"),
          fryClean: set("clean", "netcloud_fry"),
          puffClean: set("clean", "sporebelly_puffer"),
          fryStruck: set("struck", "netcloud_fry"),
          giantStruck: set("struck", "festival_puffer"),
        };
        loop.fitPart("hook", "mere_hook");
        out.mereCat = set("struck", "cindertail_catfish");
        out.mereFry = set("clean", "netcloud_fry");
        loop.fitPart("hook", "burl_hook");
        loop.changeHook({ lure: "spore_moth" });
        out.lureCat = set("struck", "cindertail_catfish");
        out.lureFry = set("clean", "netcloud_fry");
        loop.changeHook({ lure: null, bait: "spore_cake" });
        return out;
      });
      const want = {
        catStruck: ["clean", "burl_hook"],
        eelStruck: ["clean", "burl_hook"],
        koiStruck: ["clean", "burl_hook"],
        catClean: ["clean", "burl_hook"],
        catEarly: ["early", "burl_hook"],
        fryClean: ["struck", "burl_hook"],
        puffClean: ["struck", "burl_hook"],
        fryStruck: ["struck", "burl_hook"],
        giantStruck: ["struck", "burl_hook"],
        mereCat: ["struck", null],
        mereFry: ["clean", null],
        lureCat: ["struck", null],
        lureFry: ["clean", null],
      };
      for (const [k, [grade, hook]] of Object.entries(want))
        check(
          grades[k]?.grade === grade && grades[k]?.hook === hook,
          `${k}: ${JSON.stringify(grades[k])}, expected ${grade} on ${hook}`,
        );
      // At the real strike (the debug hook strikes "struck", as a hard take does), a catfish's strike becomes
      // clean on the Burl Hook, with the word "Set itself".
      await session.eval(() => {
        window.__setItself = 0;
        window.__gw.bus.on("fishing:setItself", () => window.__setItself++);
      });
      const cat = await loseSmallFish(session, "cindertail_catfish");
      const seen = await session.eval(() => window.__setItself);
      check(
        cat?.grade === "clean" && seen === 1,
        `the catfish: ${JSON.stringify({ grade: cat?.grade, seen })}`,
      );
      // On the Mere Hook, with the Burl Hook owned, a hard take that ran says so, once a night.
      const ran = await session.eval(() => {
        const g = window.__gw;
        (g.state.run.flags ||= {}).partWords = {};
        g.progression.loop.fitPart("hook", "mere_hook");
        const out = [
          g.debug.fishLossWord({ speciesId: "downcast_catfish", hardTake: true }),
          g.debug.fishLossWord({ speciesId: "velvet_ray", hardTake: true }),
          g.debug.fishLossWord({ speciesId: "netcloud_fry", hardTake: true }),
        ];
        g.progression.loop.fitPart("hook", "burl_hook");
        return out;
      });
      check(sameJson(ran, [SPORE_LOSS_RAN, null, null]), `the loss words: ${JSON.stringify(ran)}`);
      return "struck -> clean for catfish, eel and koi, clean -> struck for fry and puffer, nothing on the Mere Hook or a lure; a real strike clean";
    },
  },

  {
    name: "tackle arrival in Sporewood: one piece a tally, the Burl Hook on a quiet tally once Murk's two gifts are given; a toothy fish brings the trace, Burr's almanac both leaders (or the one left), a catfish that ran the hook; never Mossmere's parts",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 420_000,
    async run(session) {
      await session.boot();
      const r = await session.eval(() => {
        const g = window.__gw.data,
          arrive = g.rigArrivalAtTally,
          beat = g.noteArrivalBeat,
          // Murk's two gifts there (the Drift Float, the Seed Pouch) given: quiet tallies wait for them.
          loop = (parts = [], gifts = ["drift_float", "seed_pouch"]) => ({
            parts: ["cork_float", "plain_knot", "mere_hook", ...gifts, ...parts],
            arrivals: { seq: 0, beats: {}, shelved: [] },
            hunt: {},
          }),
          tallies = (l, n, water = "sporewood") => Array.from({ length: n }, () => arrive(l, water));
        const out = {};
        let l = loop([], ["drift_float"]);
        out.waits = tallies(l, 2);
        l = loop();
        out.quiet = tallies(l, 4);
        out.shelf = [...l.arrivals.shelved];
        // Burr's almanac (the hunt's beats.map): both leaders; after a toothy fish, the snood alone.
        l = loop();
        beat(l, "sporewood_leaders");
        out.almanac = tallies(l, 3);
        out.almanacShelf = [...l.arrivals.shelved];
        l = loop();
        beat(l, "brass_trace");
        beat(l, "sporewood_leaders");
        out.snoodOnly = tallies(l, 4);
        // A toothy fish first: the trace, then the hook and the snood.
        l = loop();
        beat(l, "brass_trace");
        out.traceFirst = tallies(l, 4);
        // A catfish ran, then a puffer: the hook, then the trace (their beats' order), then the snood.
        l = loop();
        beat(l, "burl_hook");
        beat(l, "brass_trace");
        out.beats = tallies(l, 4);
        // One owned already is skipped.
        l = loop(["brass_trace"]);
        out.owned = tallies(l, 3);
        // Mossmere's beats bring nothing here, and Sporewood's nothing to Mossmere.
        l = loop();
        beat(l, "turnback_hook");
        beat(l, "pike_wire");
        out.mossBeats = arrive(l, "sporewood");
        l = loop(["minnow_tin"]);
        beat(l, "brass_trace");
        out.inMossmere = tallies(l, 2, "mossmere");
        out.mossShelf = [...l.arrivals.shelved];
        // A new game's record has every lake's beats.
        out.fresh = Object.keys(window.__gw.progression.loop.state().arrivals.beats);
        return out;
      });
      const key = (a) => (a ? `${a.gift}:${a.giftSay}` : null);
      const seq = (list) => JSON.stringify(list.map(key));
      check(seq(r.waits) === "[null,null]", `before the Seed Pouch: ${seq(r.waits)}`);
      check(
        seq(r.quiet) === '["burl_hook:quiet",null,null,null]' && sameJson(r.shelf, ["burl_hook"]),
        `quiet: ${seq(r.quiet)}, shelf ${r.shelf}`,
      );
      check(
        seq(r.almanac) === '["sporewood_leaders:beat","burl_hook:quiet",null]' &&
          sameJson(r.almanacShelf, ["brass_trace", "mossthread_snood", "burl_hook"]),
        `Burr's almanac: ${seq(r.almanac)}, shelf ${r.almanacShelf}`,
      );
      check(
        seq(r.snoodOnly) === '["brass_trace:beat","sporewood_leaders:snoodOnly","burl_hook:quiet",null]',
        `the trace, then the almanac: ${seq(r.snoodOnly)}`,
      );
      check(
        seq(r.traceFirst) === '["brass_trace:beat","burl_hook:quiet",null,null]',
        `a toothy fish first: ${seq(r.traceFirst)}`,
      );
      check(seq(r.beats) === '["burl_hook:beat","brass_trace:beat",null,null]', `two beats: ${seq(r.beats)}`);
      check(seq(r.owned) === '["burl_hook:quiet",null,null]', `owned: ${seq(r.owned)}`);
      check(key(r.mossBeats) === "burl_hook:quiet", `Mossmere's beats in Sporewood: ${key(r.mossBeats)}`);
      check(
        seq(r.inMossmere) === '["turnback_hook:quiet",null]' && sameJson(r.mossShelf, ["turnback_hook"]),
        `Sporewood's beat in Mossmere: ${seq(r.inMossmere)}, ${r.mossShelf}`,
      );
      // (every lake's beats are kept in the save by their own names: Glasswater's three since its light step)
      check(
        sameJson(r.fresh, [
          "turnback_hook",
          "pike_wire",
          "leaders",
          "burl_hook",
          "brass_trace",
          "mossthread_snood",
          "sporewood_leaders",
          "circle_hook",
          "ghostline",
          "sharkskin_trace",
        ]),
        `a new game's beats: ${r.fresh}`,
      );
      // On the water: a Sporebelly Puffer landed is the trace's beat, a catfish that ran before the hook was set
      // (struck, on the Mere Hook) the hook's.
      await session.sail(SLOW_SAIL);
      await session.catchFish("sporebelly_puffer");
      await loseSmallFish(session, "cindertail_catfish");
      const beats = await session.eval(() => ({ ...window.__gw.progression.loop.state().arrivals.beats }));
      check(
        beats.brass_trace > 0 && beats.burl_hook > beats.brass_trace && !beats.mossthread_snood,
        `the beats on the water: ${JSON.stringify(beats)}`,
      );
      return "quiet tallies wait for the gifts, then the hook; the trace by its fish, both leaders by Burr's almanac; Mossmere's and Sporewood's beats stay in their own lake";
    },
  },

  {
    name: "tackle arrival at a Sporewood tally: with Murk's two gifts given, the Brass Trace after a puffer with Murk's line, the Burl Hook on the next quiet tally, then the Mossthread Snood with Burr's almanac; on the shelf at 80, 45 and 55, and kept after a reload",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    // The Drift Float and the Seed Pouch already given, so no tally here is a gift's.
    editSave: withSporeParts([DRIFT_FLOAT, SEED_POUCH]),
    async run(session, { page, browser }) {
      await session.sail(SLOW_SAIL);
      await session.catchFish("sporebelly_puffer");
      const first = await sporeTally(session);
      check(
        first.gift.includes(TRACE_ARRIVAL) && first.gift.includes("Brass Trace"),
        `the first tally: ${JSON.stringify(first)}`,
      );
      await session.sail(SLOW_SAIL);
      await session.catchFish("netcloud_fry");
      const second = await sporeTally(session);
      check(
        second.gift.includes(BURL_ARRIVAL) && second.gift.includes("Burl Hook"),
        `the second tally: ${JSON.stringify(second)}`,
      );
      // Burr's almanac drawn (as if he had talked): the snood comes alone, the trace being on the shelf.
      await session.sail(SLOW_SAIL);
      await session.eval(() => {
        const g = window.__gw,
          h = g.progression.loop.state().hunt.sporewood;
        (h.sketches.map = g.state.run.evening), (h.mapBy = "hob"), (h.hobMet = g.state.run.evening);
      });
      await session.catchFish("netcloud_fry");
      const third = await sporeTally(session);
      check(
        third.gift.includes(SNOOD_ONLY_ARRIVAL) && third.gift.includes("Mossthread Snood"),
        `the third tally: ${JSON.stringify(third)}`,
      );
      const shelf = (s) =>
        s.eval(() =>
          (window.__gw.progression.loop.shelf().tabs.find((t) => t.id === "tackle")?.items || [])
            .filter((c) => c.id.startsWith("part:"))
            .map((c) => `${c.id}:${c.price}:${c.bought}`),
        );
      const cards = await shelf(session);
      check(
        sameJson(cards, [
          "part:brass_trace:80:false",
          "part:burl_hook:45:false",
          "part:mossthread_snood:55:false",
        ]),
        `the shelf: ${JSON.stringify(cards)}`,
      );
      // A fourth tally brings nothing new.
      await session.sail(SLOW_SAIL);
      await session.catchFish("netcloud_fry");
      const fourth = await sporeTally(session);
      check(!fourth.gift, `the fourth tally: ${JSON.stringify(fourth)}`);
      const saved = await session.saved();
      const again = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await again.boot();
        await again.toHome();
        const kept = await shelf(again);
        check(sameJson(kept, cards), `after a reload: ${JSON.stringify(kept)}`);
        await again.collectGameErrors();
        check(!again.errors.length, `errors after reloading: ${again.errors.join("; ")}`);
      } finally {
        await again.close();
      }
      return `"${TRACE_ARRIVAL}", "${BURL_ARRIVAL}", "${SNOOD_ONLY_ARRIVAL}"; ${cards.length} parts on the shelf, kept after a reload`;
    },
  },

  {
    name: "tackle screen in Sporewood: the Leader and Hook rows show once there is a choice, fitting works, a bought part is fitted, and the rig picture draws the brass trace, the green snood and the dark burl hook",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: (save) => {
      withSporeParts([])(save);
      save.meta.loop.arrivals = { seq: 0, beats: {}, shelved: [...SPORE_PARTS] };
    },
    async run(session) {
      await session.toHome();
      check(
        (await partRow(session, "leader")) === null && (await partRow(session, "hook")) === null,
        "a row with no choice",
      );
      await closeTackle(session);
      const buy = (id) =>
        session.eval((id) => {
          const loop = window.__gw.progression.loop;
          window.__gw.debug.loop.giveClams(500);
          const r = loop.buy(`part:${id}`);
          return { ok: r?.ok === true, fitted: { ...loop.state().fitted }, parts: [...loop.state().parts] };
        }, id);
      // The rig picture's end tackle: which looks it draws.
      const looks = async () => {
        await rigScreen(session);
        const drawn = await session.eval(() => {
          const card = document.querySelector(".gw-rig");
          const has = (sel) => !!card?.querySelector(sel);
          return {
            trace: has(".gw-rig-trace") && has(".gw-rig-crimp"),
            snood: has(".gw-rig-snood"),
            burl: has(".gw-rig-burl") && has(".gw-rig-burl-knot"),
            wire: has(".gw-rig-wire"),
            gut: has(".gw-rig-gut"),
            knot: has(".gw-rig-knot"),
          };
        });
        await closeTackle(session);
        return drawn;
      };
      const trace = await buy("brass_trace");
      check(trace.ok && trace.fitted.leader === "brass_trace", `buying the trace: ${JSON.stringify(trace)}`);
      const row = await partRow(session, "leader");
      check(
        sameJson(row?.chips, [
          { key: "plain_knot", on: false },
          { key: "brass_trace", on: true },
        ]) && sameJson(row.lines, TRACE_LINES),
        `the Leader row: ${JSON.stringify(row)}`,
      );
      await closeTackle(session);
      const drawnTrace = await looks();
      check(
        drawnTrace.trace && !drawnTrace.snood && !drawnTrace.wire && !drawnTrace.gut && !drawnTrace.knot,
        `the trace drawn: ${JSON.stringify(drawnTrace)}`,
      );
      const snood = await buy("mossthread_snood");
      const row2 = await partRow(session, "leader");
      check(
        snood.fitted.leader === "mossthread_snood" &&
          row2?.chips.length === 3 &&
          row2.chips[2].on &&
          sameJson(row2.lines, SNOOD_LINES),
        `the snood: ${JSON.stringify({ snood, row2 })}`,
      );
      await closeTackle(session);
      const drawnSnood = await looks();
      check(drawnSnood.snood && !drawnSnood.trace, `the snood drawn: ${JSON.stringify(drawnSnood)}`);
      const burl = await buy("burl_hook");
      const hookRow = await partRow(session, "hook");
      check(
        burl.fitted.hook === "burl_hook" &&
          sameJson(hookRow?.chips, [
            { key: "mere_hook", on: false },
            { key: "burl_hook", on: true },
          ]) &&
          sameJson(hookRow.lines, BURL_LINES),
        `the Hook row: ${JSON.stringify({ burl, hookRow })}`,
      );
      await closeTackle(session);
      const drawnBurl = await looks();
      check(drawnBurl.burl && drawnBurl.snood, `the burl hook drawn: ${JSON.stringify(drawnBurl)}`);
      // Pressing the Mere Hook and the Plain Knot fits them, and the plain look comes back.
      await partRow(session, "hook");
      await session.eval(() =>
        document.querySelector('.gw-rig-tray[data-part="hook"] .gw-rig-opt[data-key="mere_hook"]').click(),
      );
      await session.pause(800);
      await closeTackle(session);
      await partRow(session, "leader");
      await session.eval(() =>
        document.querySelector('.gw-rig-tray[data-part="leader"] .gw-rig-opt[data-key="plain_knot"]').click(),
      );
      await session.pause(800);
      await closeTackle(session);
      const fitted = await session.eval(() => ({ ...window.__gw.progression.loop.state().fitted }));
      const plain = await looks();
      check(
        fitted.hook === "mere_hook" &&
          fitted.leader === "plain_knot" &&
          plain.knot &&
          !plain.burl &&
          !plain.snood,
        `back to plain: ${JSON.stringify({ fitted, plain })}`,
      );
      // With a lure on, the Hook merges into the lure.
      await session.eval(() => window.__gw.progression.loop.changeHook({ lure: "seedpod_twirl" }));
      const hookUnderLure = await partRow(session, "hook");
      const lureRow = await rigTray(session, "lure");
      await closeTackle(session);
      check(
        hookUnderLure === null && lureRow?.notes.includes("Lures carry their own hooks."),
        `with a lure: ${JSON.stringify({ hookUnderLure, lureRow })}`,
      );
      return "no rows with one option; each bought part fitted with its lines and its own look; a press fits; one line under a lure";
    },
  },

  {
    name: "practice orders in Sporewood: its board posts only its own parts' orders, the Burl Hook's and the Mossthread Snood's, naming a fish each truly helps, in Murk's words; the right fish on the part fills it and pays double",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    editSave(save) {
      withSporeParts(["burl_hook", "mossthread_snood"], { hook: "burl_hook" })(save);
      save.meta.loop.home.orders = 1;
      save.meta.loop.practice = { filled: [], ready: ["burl_hook", "mossthread_snood"] };
    },
    async run(session) {
      await session.boot();
      await practiceKit(session);
      const r = await session.eval(
        (ALL) => {
          const P = window.__practice,
            D = P.D,
            seeded = P.rng(777),
            posted = {},
            texts = new Set();
          let rig = 0;
          for (let k = 0; k < 300; k++) {
            const l = P.loop({ board: 1, parts: ALL });
            P.refill(l, seeded, "sporewood");
            for (const o of l.orders.filter((o) => o.kind === "rig")) {
              rig++;
              posted[`${o.part}:${o.speciesId}`] = (posted[`${o.part}:${o.speciesId}`] || 0) + 1;
              texts.add(D.orderLine(D, [o]).line);
              texts.add(D.orderBoardText(D, o));
            }
          }
          return { rig, posted, texts: [...texts].sort() };
        },
        [...PRACTICE_PARTS, "burl_hook", "mossthread_snood"],
      );
      const allowed = new Set([
        "burl_hook:cindertail_catfish",
        "burl_hook:threadling_eel",
        "mossthread_snood:falsesmile_barb",
        "mossthread_snood:hushcap_koi",
      ]);
      check(
        r.rig > 60 && r.rig < 240 && Object.keys(r.posted).every((k) => allowed.has(k)),
        `Sporewood's practice orders: ${JSON.stringify(r)}`,
      );
      check(
        Object.keys(r.posted).some((k) => k.startsWith("burl_hook:")) &&
          Object.keys(r.posted).some((k) => k.startsWith("mossthread_snood:")),
        `both parts post: ${JSON.stringify(r.posted)}`,
      );
      const WORDS = [
        "A Cindertail Catfish, caught on the Burl Hook.",
        "Could you bring me a Cindertail Catfish, caught on the Burl Hook, please?",
        "A Falsesmile Barb, caught on the Mossthread Snood.",
        "Could you bring me a Falsesmile Barb, caught on the Mossthread Snood, please?",
      ];
      for (const w of WORDS) check(r.texts.includes(w), `"${w}" is not said: ${JSON.stringify(r.texts)}`);
      // On the water: the board holds the Burl Hook's order; a catfish on the Burl Hook fills it at the tally.
      await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        s.orders = [
          {
            id: "ord_practice_cat",
            speciesId: "cindertail_catfish",
            kind: "rig",
            n: 1,
            have: 0,
            part: "burl_hook",
            rig: { hook: "burl_hook" },
            water: "sporewood",
            said: true,
          },
        ];
      });
      await session.sail(SLOW_SAIL);
      const landed = await hookAndPlayOut(session, "cindertail_catfish", "land", { z: 0 });
      check(landed.landed === "cindertail_catfish", `the catfish was not landed: ${JSON.stringify(landed)}`);
      check(await session.clickButton(/^\d?Keep\b/), "no Keep on the catfish's card");
      await session.pause(800);
      await session.closeGuides(8000);
      const rec = await session.eval(() =>
        window.__gw.state.run.creel.find((f) => f.speciesId === "cindertail_catfish"),
      );
      check(rec?.castRig?.hook === "burl_hook", `the catfish's record: ${JSON.stringify(rec?.castRig)}`);
      await session.goHomeAndTally();
      const after = await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        return {
          line: s.lastTrip.lines.find((l) => l.speciesId === "cindertail_catfish"),
          filled: [...s.practice.filled],
          board: s.orders.map((o) => o.id),
        };
      });
      check(
        after.line?.order &&
          after.line.clams === after.line.base * 2 &&
          sameJson(after.filled, ["burl_hook"]),
        `after the tally: ${JSON.stringify(after)}`,
      );
      return `${r.rig} practice orders in 300 refills: ${Object.keys(r.posted).join(", ")}; paid ${after.line.clams} for ${after.line.base}`;
    },
  },

  {
    name: "signs on the water in Sporewood: rises, swirls, nervous water and sighted fish come up by day, at dusk and at night, each made only by a Sporewood fish that bites there and then",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      await session.sail(SLOW_SAIL);
      await session.eval(() => {
        const g = window.__gw,
          loop = g.progression.loop;
        g.debug.loop.giveClams(9000);
        loop.buy("place:veilwater");
        loop.markLifted("veilwater");
      });
      const r = {};
      for (const phase of ["calm", "dusk", "gloomtide"])
        r[phase] = await session.eval((phase) => {
          const d = window.__gw.debug,
            SPORE = new Set(
              window.__gw.data.SPECIES.filter((sp) => sp.zone === "sporewood").map((sp) => sp.id),
            );
          d.setPhase(phase);
          d.fishSeed(1124);
          const out = { forms: {}, makers: {}, sighted: {}, bad: [], n: 0 };
          for (let x = -108; x <= 108; x += 8)
            for (let z = -66; z <= 66; z += 8) {
              const at = d.fishSignPool({ x, z });
              if (!at?.area) continue;
              const s = d.sign(null, { x, z });
              if (!s) continue;
              out.n++;
              const form = `${s.kind}/${s.form}`;
              out.forms[form] = (out.forms[form] || 0) + 1;
              const pre = d.fishSigns().find((f) => f.id === s.id)?.preroll?.speciesId ?? null;
              const live = (s.makers || []).filter((id) => at.pool[id] > 0);
              for (const id of pre ? [pre] : live) out.makers[id] = (out.makers[id] || 0) + 1;
              const notOurs = (s.makers || []).filter((id) => !SPORE.has(id));
              if (s.kind !== "gas" && (!live.length || notOurs.length || (pre && !(at.pool[pre] > 0))))
                out.bad.push({ form, area: at.area, makers: s.makers, pre });
              if (["margin", "pads", "stones", "reeds", "inflow", "lullaby"].includes(at.area)) {
                const f = d.sight(null, { x, z });
                if (f) {
                  out.sighted[f.speciesId] = (out.sighted[f.speciesId] || 0) + 1;
                  (!SPORE.has(f.speciesId) || !(at.pool[f.speciesId] > 0)) &&
                    out.bad.push({ sight: f.speciesId, area: at.area });
                }
                d.sightClear();
              }
            }
          return out;
        }, phase);
      for (const [phase, v] of Object.entries(r)) check(!v.bad.length, `${phase}: ${JSON.stringify(v.bad)}`);
      const has = (phase, ids) => ids.every((id) => r[phase].makers[id] > 0);
      const never = (phase, ids) => ids.every((id) => !r[phase].makers[id] && !r[phase].sighted[id]);
      check(
        has("calm", ["netcloud_fry", "falsesmile_barb", "cindertail_catfish", "velvet_ray"]) &&
          never("calm", ["plumgill_perch", "hushcap_koi", "mildew_angler", "nightbloom_carp"]),
        `by day: ${JSON.stringify(r.calm)}`,
      );
      check(
        has("dusk", ["netcloud_fry", "falsesmile_barb", "plumgill_perch", "downcast_catfish"]) &&
          never("dusk", ["hushcap_koi", "mildew_angler", "nightbloom_carp"]),
        `at dusk: ${JSON.stringify(r.dusk)}`,
      );
      check(
        has("gloomtide", ["netcloud_fry", "plumgill_perch", "hushcap_koi", "mildew_angler"]) &&
          never("gloomtide", [
            "falsesmile_barb",
            "sporebelly_puffer",
            "lostsea_mackerel",
            "downcast_catfish",
          ]),
        `at night: ${JSON.stringify(r.gloomtide)}`,
      );
      check(
        r.calm.sighted.netcloud_fry > 0 &&
          r.calm.sighted.falsesmile_barb > 0 &&
          r.calm.sighted.capshell_crayfish > 0 &&
          r.gloomtide.sighted.plumgill_perch > 0,
        `sighted fish: ${JSON.stringify({ day: r.calm.sighted, night: r.gloomtide.sighted })}`,
      );
      for (const phase of ["calm", "dusk", "gloomtide"])
        check(
          Object.keys(r[phase].forms).length >= 7,
          `${phase}: few kinds of sign: ${JSON.stringify(r[phase].forms)}`,
        );
      return Object.entries(r)
        .map(
          ([p, v]) =>
            `${p}: ${v.n} signs of ${Object.keys(v.forms).length} kinds by ${Object.keys(v.makers).length} fish, ${Object.keys(v.sighted).length} kinds sighted`,
        )
        .join("; ");
    },
  },
  // ---- the thief's tries, refusals and losses (mossmere-hunt-2.md section 2, B3) -------------------------

  {
    name: "her tries: three a night, counted only on a rig that could bring her; her time then closes for the night",
    fixture: "legend-sold",
    // Her hunt is not over: she has never been landed in this copy of the save.
    editSave: unsold(),
    debug: true,
    async run(session) {
      await session.toHome();
      await buyAtHome(session, ["line:1", "line:2"]);
      await fitHerParts(session, { depth: "lead" });
      await session.sail();
      await atNight(session, MIDNIGHT_AT + 5, { evening: 4 });
      const miss = (bait) => herCast(session, { bait, u: 0.9 });
      // Never a try: Pike Wire, the Cork Float, a bait she never takes, a lure.
      const none = [];
      await herRig(session, { leader: "pike_wire" });
      none.push(await miss("live_minnow"));
      await herRig(session, { leader: "chafe_gut", depth: "float" });
      none.push(await miss("live_minnow"));
      await herRig(session, { depth: "lead" });
      none.push(await miss("mireworm"));
      await herRig(session, { lure: "bent_spoon" });
      none.push(await miss("live_minnow"));
      await herRig(session, { lure: null });
      check(
        none.every((a) => a && a.tried === false && a.tries === 0 && a.open === true),
        `a wrong rig used a try: ${JSON.stringify(none)}`,
      );
      // On the right rig every cast is a try, whether her roll comes or not, the Worm Bunch's too.
      const t = [await miss("live_minnow"), await miss("heartmoss"), await miss("live_minnow")];
      check(
        t.map((a) => `${a?.tried}:${a?.tries}:${a?.open}`).join(" ") ===
          "true:1:true true:2:true true:3:false",
        `the three tries: ${JSON.stringify(t)}`,
      );
      // Then her time is closed for the night: no take, no refusal, nothing.
      const after = await herCast(session, { bait: "live_minnow", u: 0 });
      check(after === null, `a cast after her three tries: ${JSON.stringify(after)}`);
      const roll = await session.eval(() =>
        window.__gw.debug.fishLegendRoll({ place: "bell_pool", bait: "live_minnow", rolls: 50 }),
      );
      check(roll && roll.may === false && roll.takes === 0, `after her tries: ${JSON.stringify(roll)}`);
      // A new night brings three more, and the first can bring her.
      await atNight(session, MIDNIGHT_AT + 5, { evening: 5 });
      const fresh = await herCast(session, { bait: "live_minnow", u: 0 });
      check(fresh?.take === true && fresh.tries === 1, `the next night: ${JSON.stringify(fresh)}`);
      return `wrong rigs used none; three tries then closed; the next night took on try 1`;
    },
  },

  {
    name: "her refusals: a lure, the Cork Float, a bait she won't take, the Worm Bunch's weak half and Pike Wire each swirl with their own line once a night and use no try; the first draws sketch 4",
    fixture: "legend-sold",
    // Her hunt is not over: she has never been landed in this copy of the save.
    editSave: unsold(),
    debug: true,
    async run(session) {
      await session.toHome();
      await buyAtHome(session, ["line:1", "line:2"]);
      await fitHerParts(session, { depth: "lead" });
      await session.sail();
      await atNight(session, MIDNIGHT_AT + 5, { evening: 4 });
      check((await huntOf(session)).sketches.swirl === 0, "sketch 4 is drawn before any refusal");
      const said = [];
      const cast = async (rig, bait, u, expect) => {
        await herRig(session, rig);
        const a = await herCast(session, { bait, u });
        said.push(a?.said ?? null);
        check(
          a && a.part === expect.part && a.said === expect.said && a.take === false,
          `${JSON.stringify(rig)} ${bait}: ${JSON.stringify(a)}, expected ${JSON.stringify(expect)}`,
        );
        return a;
      };
      // The first refusal draws sketch 4, with the lure's words.
      await cast({ lure: "bent_spoon" }, "live_minnow", 0, { part: "lure", said: DRAWN_SWIRL });
      const drawn = await huntOf(session);
      check(
        drawn.sketches.swirl === 4 && drawn.swirlKind === "lure" && drawn.padUnseen.includes("swirl"),
        `sketch 4: ${JSON.stringify({ s: drawn.sketches, k: drawn.swirlKind, u: drawn.padUnseen })}`,
      );
      // Each part's own line, once a night.
      await cast({ lure: "bent_spoon" }, "live_minnow", 0, { part: "lure", said: REFUSE_LURE });
      await cast({ lure: "bent_spoon" }, "live_minnow", 0, { part: "lure", said: null });
      await cast({ lure: null, depth: "float" }, "live_minnow", 0, {
        part: "depth",
        said: REFUSE_FLOAT_LIVE,
      });
      await cast({ depth: "lead" }, "mireworm", 0, { part: "bait", said: REFUSE_BAIT });
      const bunch = await cast({}, "heartmoss", 0.2, { part: "bunch", said: REFUSE_BUNCH });
      await cast({ leader: "pike_wire" }, "live_minnow", 0, { part: "wire", said: REFUSE_WIRE });
      await cast({}, "live_minnow", 0, { part: "wire", said: null });
      const tries = await session.eval(() => window.__gw.state.run.midnight.tries);
      check(
        bunch.tried === true && tries === 1,
        `tries after the refusals: ${tries} (only the Worm Bunch's)`,
      );
      // On the second evening of the sketch 4 nudge the line shows on every refusal.
      await session.eval(() => (window.__gw.progression.loop.state().hunt.mossmere.nudged.swirlBoost = 4));
      await cast({ leader: "chafe_gut", lure: "bent_spoon" }, "live_minnow", 0, {
        part: "lure",
        said: REFUSE_LURE,
      });
      // A new night: the float line again, for worms this time.
      await atNight(session, MIDNIGHT_AT + 5, { evening: 5 });
      await cast({ lure: null, depth: "float" }, "mireworm", 0, { part: "depth", said: REFUSE_FLOAT_WORMS });
      const lines = said.filter(Boolean).join(" / ");
      check(!HER_WORDS.test(lines) && !/slate|credit/i.test(lines), `a refusal line names her: ${lines}`);
      // The notepad: sketch 4 with the lure's words, and the foot points back to it.
      await session.eval(() => window.__gw.ui.openJournal({ tab: "notepad" }));
      await session.waitFor(
        "the notepad tab",
        10_000,
        () => !!document.querySelector(".gw-journal-pad .gw-pad"),
      );
      const pad = await notepadShown(session, ".gw-journal-pad .gw-pad");
      await session.eval(() => window.__gw.ui.closeAll());
      check(
        pad?.drawn.includes("swirl") && pad.words.includes(SWIRL_LURE_WORDS) && pad.next === NEXT_SWIRL,
        `the notepad: ${JSON.stringify(pad)}`,
      );
      return `${said.filter(Boolean).length} lines, one try (the Worm Bunch); sketch 4 "${SWIRL_LURE_WORDS}"`;
    },
  },

  {
    name: "her first take waits until the Turnback Hook and Chafe Gut are both shelved or owned; until then a right rig is no bite and no try",
    fixture: "legend-sold",
    // Her hunt is not over: she has never been landed in this copy of the save.
    editSave: unsold(),
    debug: true,
    async run(session) {
      await session.toHome();
      await buyAtHome(session, ["line:1", "line:2"]);
      // The lead only: neither part on the shelf.
      await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        s.parts.includes("sounding_lead") || s.parts.push("sounding_lead");
        s.fitted.depth = "lead";
        s.arrivals.shelved = [];
      });
      await session.sail();
      await atNight(session, MIDNIGHT_AT + 5, { evening: 4 });
      const take = () => herCast(session, { bait: "live_minnow", u: 0 });
      const none = await take();
      const shelve = (id) =>
        session.eval((x) => window.__gw.progression.loop.state().arrivals.shelved.push(x), id);
      await shelve("turnback_hook");
      const hookOnly = await take();
      await shelve("chafe_gut");
      const both = await take();
      check(
        none?.part === "gate" && !none.take && none.said == null && !none.tried && none.tries === 0,
        `nothing shelved: ${JSON.stringify(none)}`,
      );
      check(hookOnly?.part === "gate" && !hookOnly.take, `the hook alone: ${JSON.stringify(hookOnly)}`);
      check(both?.take === true && both.tries === 1, `both shelved: ${JSON.stringify(both)}`);
      // The theft that finds her water is the Turnback Hook's beat, with Murk's line for it at the tally.
      const r = await session.eval(() => {
        const d = window.__gw.data,
          loop = () => ({
            parts: ["cork_float", "plain_knot", "mere_hook", "sounding_lead", "minnow_tin"],
            arrivals: { seq: 0, beats: { turnback_hook: 0, pike_wire: 0, leaders: 0 }, shelved: [] },
            maps: { lakes: ["mossmere"], places: [] },
            places: { revealed: [] },
            evenings: 4,
            hunt: {
              mossmere: { sketches: { map: 3, taken: 0 }, padUnseen: [], found: false, hookByTheft: false },
            },
          });
        const l = loop();
        d.findHerWater(l, null, { x: -4, z: -14, water: "mossmere" });
        const shelvedFirst = loop();
        shelvedFirst.arrivals.shelved.push("turnback_hook");
        d.findHerWater(shelvedFirst, null, { x: -4, z: -14, water: "mossmere" });
        return {
          beat: l.arrivals.beats.turnback_hook,
          byTheft: l.hunt.mossmere.hookByTheft,
          tally: d.rigArrivalAtTally(l, "mossmere"),
          shelvedFirst: [shelvedFirst.arrivals.beats.turnback_hook, shelvedFirst.hunt.mossmere.hookByTheft],
          line: d.TEXT_LOOP.arrivals.lines.hookHunt,
        };
      });
      check(r.beat > 0 && r.byTheft === true, `the theft's beat: ${JSON.stringify(r)}`);
      check(
        r.tally?.gift === "turnback_hook" && r.tally.giftSay === "hunt" && r.line === MURK_HOOK_HUNT,
        `the tally: ${JSON.stringify(r)}`,
      );
      check(JSON.stringify(r.shelvedFirst) === "[0,false]", `already shelved: ${JSON.stringify(r)}`);
      return `no bite until both; the theft brings the hook with "${r.line}"`;
    },
  },

  {
    name: "her losses: the Mere Hook early, a leader not Chafe Gut halfway, a weak line at the end; each named, taught, drawn into sketch 5, no wound; then she turns away at the bite",
    fixture: "legend-sold",
    // Her hunt is not over: she has never been landed in this copy of the save.
    editSave: unsold(),
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      await session.toHome();
      await buyAtHome(session, ["line:1"]);
      await fitHerParts(session, { hook: "mere_hook", leader: "plain_knot", depth: "lead" });
      await session.sail();
      const steps = [
        { rig: { hook: "mere_hook", leader: "plain_knot" }, part: "hook", frac: 0.15, text: HOOK_LOSS_TEXT },
        {
          rig: { hook: "turnback_hook", leader: "plain_knot" },
          part: "leader",
          frac: 0.5,
          text: LEADER_LOSS_TEXT,
        },
        {
          rig: { hook: "turnback_hook", leader: "chafe_gut" },
          part: "line",
          frac: null,
          text: LINE_LOSS_TEXT,
        },
      ];
      const done = [];
      let evening = 3;
      for (const step of steps) {
        await herRig(session, step.rig);
        // Forced to "land": the wrong part must still lose.
        const hooked = await hookAndPlayOut(session, LEGEND_ID, "land");
        check(
          hooked.p === 0 && hooked.escape?.legendLossReason === step.part,
          `${step.part}: ${JSON.stringify({ p: hooked.p, escape: hooked.escape, loss: hooked.loss })}`,
        );
        check(
          step.frac == null ? hooked.loss?.frac > 0.5 : Math.abs(hooked.loss?.frac - step.frac) < 0.001,
          `${step.part}: she got away at ${hooked.loss?.frac} of the fight`,
        );
        const shown = await escapeLine(session);
        check(shown === step.text, `${step.part}: the line "${shown}", expected "${step.text}"`);
        done.push(step.part);
        const rec = await legendRecord(session);
        const h = rec.hunt.mossmere;
        check(rec.wounds === 0, `${step.part}: a wound (${rec.wounds})`);
        check(
          h.lessons[step.part] === true &&
            JSON.stringify(h.back) === JSON.stringify(done) &&
            h.sketches.back > 0,
          `${step.part}: ${JSON.stringify({ lessons: h.lessons, back: h.back, s: h.sketches })}`,
        );
        // Another night, the same part still wrong: she turns away at the bite. No try, no fight.
        await session.closeGuides(3000);
        await atNight(session, MIDNIGHT_AT + 5, { evening: ++evening });
        const again = await herCast(session, { bait: "live_minnow", u: 0 });
        check(
          again?.part === "lesson" && !again.take && !again.tried && again.said === REFUSE_LESSON[step.part],
          `${step.part} after its loss: ${JSON.stringify(again)}`,
        );
        await atNight(session, 10, { evening: ++evening });
      }
      const saved = JSON.parse(await session.saved()).meta.loop.hunt.mossmere;
      check(
        JSON.stringify(saved.back) === '["hook","leader","line"]' && saved.lessons.line && saved.lineLesson,
        `the written save: ${JSON.stringify({ back: saved.back, lessons: saved.lessons })}`,
      );
      // Hob's line about the worn end waits for it, and comes now.
      const hob = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          h = loop.state().hunt.mossmere;
        (h.hobMet = 1), (h.hobNight = 0), (h.hobLines = ["rod", "bell", "taken"]);
        return loop.hobTalk();
      });
      check(hob?.line === "worn", `Hob's line: ${JSON.stringify(hob)}`);
      // The notepad: the three parts in fight order, each with its sentence; the foot sends you to Murk.
      await session.eval(() => window.__gw.ui.openJournal({ tab: "notepad" }));
      await session.waitFor(
        "the notepad tab",
        10_000,
        () => !!document.querySelector(".gw-journal-pad .gw-pad"),
      );
      const pad = await notepadShown(session, ".gw-journal-pad .gw-pad");
      await session.eval(() => window.__gw.ui.closeAll());
      const order = BACK_WORDS.map((w) => pad?.words.indexOf(w));
      check(
        order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])) && pad.next === NEXT_SELLS,
        `the notepad: ${JSON.stringify(pad)}`,
      );
      return `lost to ${done.join(", ")}; taught; no wound; turned away after each; notepad in order`;
    },
  },

  {
    name: "her right rig: a lost fight says everything held and wounds her; landed with no loss, sketch 5 reads What held",
    fixture: "legend-sold",
    // Her hunt is not over: she has never been landed in this copy of the save.
    editSave: unsold(),
    debug: true,
    timeoutMs: 420_000,
    async run(session) {
      await session.toHome();
      await buyAtHome(session, ["line:1", "line:2"]);
      await fitHerParts(session, { depth: "lead" });
      await session.sail();
      const lost = await hookAndPlayOut(session, LEGEND_ID, "lose");
      check(lost.p > 0 && lost.escape?.legendLossReason === "fight", `the dice: ${JSON.stringify(lost)}`);
      const shown = await escapeLine(session);
      check(shown === FIGHT_LOSS_TEXT, `the line "${shown}"`);
      let rec = await legendRecord(session);
      let h = rec.hunt.mossmere;
      check(rec.wounds === 1, `wounds ${rec.wounds}, expected 1`);
      check(
        h.back.length === 0 && Object.values(h.lessons).every((v) => v === false),
        `the dice taught a part: ${JSON.stringify({ back: h.back, lessons: h.lessons })}`,
      );
      // Landed with no loss behind it: the page is drawn at the landing as "What held".
      await session.eval(() => {
        const h = window.__gw.progression.loop.state().hunt.mossmere;
        (h.sketches.back = 0), (h.padUnseen = h.padUnseen.filter((k) => k !== "back"));
      });
      await session.closeGuides(3000);
      const landed = await hookAndPlayOut(session, LEGEND_ID, "land");
      check(landed.landed === LEGEND_ID, `she was not landed: ${JSON.stringify(landed)}`);
      h = await huntOf(session);
      check(
        h.sketches.back > 0 && h.back.length === 0 && h.padUnseen.includes("back"),
        JSON.stringify(h.sketches),
      );
      await session.clickButton(/^\d?(Keep|Let go)\b/);
      await session.pause(800);
      await session.closeGuides(5000);
      await session.eval(() => window.__gw.ui.openJournal({ tab: "notepad" }));
      await session.waitFor(
        "the notepad tab",
        10_000,
        () => !!document.querySelector(".gw-journal-pad .gw-pad"),
      );
      const pad = await session.eval(() => ({
        title:
          document.querySelector('.gw-journal-pad [data-sketch="back"] .gw-pad-fig-h')?.textContent ?? null,
        words: [...document.querySelectorAll('.gw-journal-pad [data-sketch="back"] .gw-pad-cap')].map(
          (c) => c.textContent,
        ),
      }));
      await session.eval(() => window.__gw.ui.closeAll());
      check(
        pad.title === "5What held" && JSON.stringify(pad.words) === JSON.stringify([HELD_WORDS]),
        `sketch 5: ${JSON.stringify(pad)}`,
      );
      return `"${shown}", wounds 1; landed; sketch 5 "${HELD_WORDS}"`;
    },
  },

  {
    name: "her lessons in an old save: a line lesson from before the notepad carries over, taught and drawn into sketch 5",
    fixture: "mid-mossmere",
    debug: true,
    editSave(save) {
      save.meta.loop.hunt = { mossmere: { lineLesson: true, taleAt: 2 } };
    },
    async run(session) {
      await session.toHome();
      const h = await huntOf(session);
      check(
        h.lessons?.line === true &&
          h.lessons.hook === false &&
          JSON.stringify(h.back) === '["line"]' &&
          h.sketches.back > 0 &&
          h.lineLesson === true,
        `the loaded record: ${JSON.stringify({ lessons: h.lessons, back: h.back, s: h.sketches })}`,
      );
      return `lessons ${JSON.stringify(h.lessons)}, back ${JSON.stringify(h.back)}`;
    },
  },
  {
    name: "line-up: Murk names the five fish once, at the first tally after Hob's map (not the tale's tally, nor the one that passes the map on); sketch 3 opens with the fish already caught crossed out",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 720_000,
    // An older record, from before the line-up: Hob's map on evening 3, no crossed or marks fields.
    editSave: withMap,
    async run(session) {
      await session.sail(SLOW_SAIL);
      const filled = await huntOf(session);
      check(
        JSON.stringify(filled.crossed) === "{}" &&
          JSON.stringify(filled.marks) === '{"cuts":0,"holes":0,"ring":0}' &&
          filled.sketches.lineup === 0,
        `the old record was not filled in: ${JSON.stringify(filled)}`,
      );
      // The game's own tally rule on copies of the record: a map drawn before the tale waits past the tale's
      // tally; a map Murk passes on waits past that tally; then it comes once.
      const rule = await session.eval(() => {
        const g = window.__gw.data,
          base = JSON.parse(JSON.stringify(window.__gw.progression.loop.state().hunt.mossmere)),
          rec = (over) => ({ ...JSON.parse(JSON.stringify(base)), ...over }),
          tally = (r, evening) => {
            const loop = { hunt: { mossmere: r }, evenings: evening };
            const beat = g.huntTallyBeat(loop, { zone: "mossmere", evening }, undefined, { journal: {} });
            return beat ? Object.keys(beat).join("+") + (beat.murk ? ":" + beat.murk : "") : "none";
          },
          early = rec({ taleAt: 0, sketches: { ...base.sketches, map: 2 } }),
          passed = rec({ taleAt: 4, murkNudged: true, sketches: { ...base.sketches, map: 0 } });
        return {
          taleTally: tally(early, 2),
          afterTale: tally(early, 3),
          again: tally(early, 4),
          passTally: tally(passed, 6),
          afterPass: tally(passed, 7),
          sporewood: g.huntTallyBeat(
            { hunt: { mossmere: rec({}) } },
            { zone: "sporewood", evening: 5 },
            undefined,
            { journal: {} },
          ),
        };
      });
      check(
        rule.taleTally === "tale" &&
          rule.afterTale.includes("lineup") &&
          !rule.again.includes("lineup") &&
          rule.passTally === "murk:mapPassed" &&
          rule.afterPass.includes("lineup") &&
          rule.sporewood === null,
        `the tally rule: ${JSON.stringify(rule)}`,
      );
      // The real tally of evening 5: Murk's line, and the notepad opens on Suspects with sketch 3.
      let look = null;
      const { hunt, pad } = await tallyAndPad(session, {
        look: async () => (look = await lineupIn(session, '.gw-modal[data-modal="notepad"].gw-in .gw-pad')),
      });
      check(hunt.includes(MURK_LINEUP), `the tally: "${hunt}"`);
      check(
        pad && pad.page === "suspects" && pad.drawn.includes("lineup") && pad.drawn.includes("map"),
        `the notepad at the tally: ${JSON.stringify(pad)}`,
      );
      const caught = ["reedjaw_pike", "milkeye_perch", "kissmark_trout", "weeping_carp"];
      check(look?.head === LINEUP_HEAD && look.rows.length === 5, `the line-up: ${JSON.stringify(look)}`);
      for (const row of look.rows) {
        const out = caught.includes(row.fish);
        check(
          row.out === out && (out ? row.why.length > 10 && row.reds >= 1 : row.why === "" && row.reds === 0),
          `the ${row.fish} row: ${JSON.stringify(row)}`,
        );
      }
      check(look.frame === LINEUP_FRAME, `the empty frame: ${look.frame}`);
      // A Kissmark known only from the Journal is crossed out for its small mouth, and no ring is claimed.
      const kissRow = look.rows.find((r) => r.fish === "kissmark_trout");
      check(kissRow?.why === KISS_PLAIN, `the Kissmark's reason: ${JSON.stringify(kissRow)}`);
      check(look.marks.length === 0, `the marks strip: ${JSON.stringify(look.marks)}`);
      const record = await huntOf(session);
      check(
        record.sketches.lineup === 5 &&
          JSON.stringify(Object.keys(record.crossed).sort()) === JSON.stringify([...caught].sort()) &&
          record.marks.ring === 0 &&
          record.ringed.length === 0 &&
          record.padUnseen.length === 0,
        `the record: ${JSON.stringify(record)}`,
      );
      return `"${MURK_LINEUP}" at evening 5; four crossed out on the page; the rule waits past the tale and the pass`;
    },
  },

  {
    name: "line-up: a first catch of a line-up fish crosses it out with its reason and the sketch line; all five crossed out changes the frame's line; the notepad opens on it at the tally",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 720_000,
    editSave: withLineup(),
    async run(session) {
      await session.sail(SLOW_SAIL);
      await listenForToasts(session);
      await session.catchFish("bridgechain_sturgeon");
      await session.pause(1200);
      let toasts = await toastsSeen(session);
      const why = toasts.indexOf(STURGEON_WHY);
      check(why >= 0 && toasts.indexOf(DRAWN, why) > why, `the lines: ${JSON.stringify(toasts)}`);
      let record = await huntOf(session);
      check(
        record.crossed.bridgechain_sturgeon === 5 && record.padUnseen.includes("cross:bridgechain_sturgeon"),
        `the record: ${JSON.stringify(record)}`,
      );
      // A line-up fish already crossed out is not crossed again.
      await session.catchFish("reedjaw_pike");
      await session.pause(1200);
      toasts = await toastsSeen(session);
      check(
        !toasts.includes(PIKE_WHY) && toasts.filter((t) => t === DRAWN).length === 1,
        `a second crossing: ${JSON.stringify(toasts)}`,
      );
      let look = null;
      const { pad } = await tallyAndPad(session, {
        look: async () => (look = await lineupIn(session, '.gw-modal[data-modal="notepad"].gw-in .gw-pad')),
      });
      check(pad && pad.page === "suspects", `the notepad at the tally: ${JSON.stringify(pad)}`);
      check(
        look && look.rows.every((r) => r.out && r.reds >= 1),
        `not every fish crossed out: ${JSON.stringify(look)}`,
      );
      check(
        look.rows.find((r) => r.fish === "bridgechain_sturgeon")?.why === STURGEON_WHY,
        `the sturgeon's words: ${JSON.stringify(look.rows)}`,
      );
      check(look.frame === LINEUP_NONE, `the frame: ${look.frame}`);
      record = await huntOf(session);
      check(record.padUnseen.length === 0 && !record.padDue, `after the notepad: ${JSON.stringify(record)}`);
      return "the sturgeon crossed out with its words; all five out; the frame says none of them";
    },
  },

  {
    name: "bite marks: the roll puts cuts and holes only on their fish, in their places and light, about 1 in 8; the ring on about one Kissmark in four; near her water only in her time and with Hob's map, about 1 in 2",
    fixture: "mid-mossmere",
    debug: true,
    editSave: withMap,
    async run(session) {
      await session.boot();
      const r = await session.eval(() => {
        const g = window.__gw.data;
        let seed = 7;
        const rng = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
        const N = 8000,
          share = (fn) => {
            const n = {};
            for (let i = 0; i < N; i++) {
              const m = fn() ?? "none";
              n[m] = (n[m] || 0) + 1;
            }
            return Object.fromEntries(Object.entries(n).map(([k, v]) => [k, v / N]));
          },
          roll = (id, area, phase) =>
            share(() => g.catchMarkRoll(id, area, phase, rng, g.LOOP.hunts.mossmere.marks));
        const loop = window.__gw.progression.loop.state(),
          noMap = { hunt: { mossmere: { ...loop.hunt.mossmere, sketches: { map: 0 } } } },
          run = (t, over = {}) => ({
            outing: "trip",
            zone: "mossmere",
            evening: 5,
            phase: "gloomtide",
            phaseTime: t,
            ...over,
          }),
          near = (l, rn, id = "weeping_carp", x = -4 + 10, z = -14) =>
            share(() => g.catchMarkFor(l, rn, { speciesId: id, area: "open", phase: rn.phase, x, z }, rng));
        return {
          cutsReeds: roll("mossback_perch", "reeds", "calm"),
          cutsPads: roll("lampsipper", "pads", "dusk"),
          cutsOpen: roll("mossback_perch", "open", "calm"),
          cutsWrongFish: roll("weeping_carp", "reeds", "calm"),
          holesNight: roll("rustfin_sucker", "deep", "gloomtide"),
          holesDuskDrop: roll("dusk_minnow", "dropoff", "dusk"),
          holesDay: roll("rustfin_sucker", "deep", "calm"),
          holesWrongFish: roll("likely_chub", "deep", "gloomtide"),
          kissmark: roll("kissmark_trout", "open", "calm"),
          herTime: near(loop, run(75)),
          beforeMidnight: near(loop, run(30)),
          afterHerTime: near(loop, run(60 + 200)),
          tooFar: near(loop, run(75), "weeping_carp", -4 + 17, -14),
          noMap: near(noMap, run(75)),
          kissmarkNoMap: near(noMap, run(75), "kissmark_trout"),
          legend: g.catchMarkFor(loop, run(75), {
            speciesId: "belled_matriarch",
            legendary: true,
            x: -4,
            z: -14,
          }),
          sporewood: g.catchMarkFor(loop, run(75, { zone: "sporewood" }), { speciesId: "kissmark_trout" }),
        };
      });
      const about = (v, want) => Math.abs((v || 0) - want) < 0.025;
      check(about(r.cutsReeds.cuts, 1 / 8) && about(r.cutsPads.cuts, 1 / 8), `cuts: ${JSON.stringify(r)}`);
      check(
        about(r.holesNight.holes, 1 / 8) && about(r.holesDuskDrop.holes, 1 / 8),
        `holes: ${JSON.stringify(r)}`,
      );
      for (const k of [
        "cutsOpen",
        "cutsWrongFish",
        "holesDay",
        "holesWrongFish",
        "beforeMidnight",
        "afterHerTime",
        "tooFar",
        "noMap",
        "kissmarkNoMap",
      ])
        check(r[k].none === 1, `${k} carried a mark: ${JSON.stringify(r[k])}`);
      check(about(r.kissmark.ring, 0.25), `the Kissmark: ${JSON.stringify(r.kissmark)}`);
      check(
        about(r.herTime.ring, 0.5) && about(r.herTime.none, 0.5),
        `near her water: ${JSON.stringify(r.herTime)}`,
      );
      check(r.legend === null && r.sporewood === null, `her or Sporewood: ${r.legend} ${r.sporewood}`);
      return `cuts ${r.cutsReeds.cuts.toFixed(3)}, holes ${r.holesNight.holes.toFixed(3)}, near her ${r.herTime.ring.toFixed(3)}`;
    },
  },

  {
    name: "bite marks: a mark shows on the catch card with its line and is kept on the catch; its first sighting adds it to the strip; the pike's card names its cuts and matches them; all kept after a reload",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 720_000,
    editSave: withLineup(["kissmark_trout", "reedjaw_pike"]),
    async run(session, { page, browser }) {
      await session.sail(SLOW_SAIL);
      await listenForToasts(session);
      // About one Kissmark in four carries the ring: make this one carry it.
      await session.eval(() => (window.__gw.data.LOOP.hunts.mossmere.marks.ring.oftenChance = 1));
      const kiss = await catchAndReadCard(session, "kissmark_trout");
      check(
        kiss.line === RING_LINE && /gw-cc-mark--ring/.test(kiss.ink || ""),
        `the Kissmark's card: ${JSON.stringify(kiss)}`,
      );
      await session.pause(1000);
      const toasts = await toastsSeen(session);
      check(toasts.includes(DRAWN), `no "${DRAWN}": ${JSON.stringify(toasts)}`);
      let record = await huntOf(session);
      check(
        record.marks.ring === 5 &&
          record.padUnseen.includes("mark:ring") &&
          record.padUnseen.includes("cross:kissmark_trout") &&
          record.ringed.includes("kissmark_trout"),
        `after the Kissmark: ${JSON.stringify(record)}`,
      );
      const kept = await session.eval(() =>
        window.__gw.state.run.creel.map((f) => `${f.speciesId}:${f.mark ?? ""}`),
      );
      check(kept.includes("kissmark_trout:ring"), `the creel: ${JSON.stringify(kept)}`);
      // Landed with the ring on it, the Kissmark is crossed out for that.
      const kissRow = (await lineupInJournal(session)).rows.find((r) => r.fish === "kissmark_trout");
      check(
        kissRow?.out && kissRow.why === KISS_RINGED,
        `the ringed Kissmark's row: ${JSON.stringify(kissRow)}`,
      );
      await session.eval(() => window.__gw.ui.closeAll());
      // A fish with no mark has no line; the cuts seen once (put in the record as a sighting would), then the pike.
      const carp = await catchAndReadCard(session, "weeping_carp");
      check(carp.line === null && carp.ink === null, `the carp's card: ${JSON.stringify(carp)}`);
      await session.eval(() => (window.__gw.progression.loop.state().hunt.mossmere.marks.cuts = 5));
      let strip = (await lineupInJournal(session)).marks;
      check(
        JSON.stringify(strip) ===
          JSON.stringify([
            { mark: "cuts", words: CUTS_OPEN },
            { mark: "ring", words: RING_OPEN },
          ]),
        `the strip before the pike: ${JSON.stringify(strip)}`,
      );
      const pike = await catchAndReadCard(session, "reedjaw_pike");
      check(pike.line === PIKE_CARD && pike.ink === null, `the pike's card: ${JSON.stringify(pike)}`);
      strip = (await lineupInJournal(session)).marks;
      check(
        strip[0]?.words === CUTS_MATCH && strip[1]?.words === RING_OPEN,
        `the strip after: ${JSON.stringify(strip)}`,
      );
      // Reloaded, the trip goes on: the marks, the crossings and the scraped Kissmark in the creel are kept.
      const saved = await session.saved();
      const next = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await next.boot();
        await next.sail(SLOW_SAIL);
        const h = await huntOf(next);
        check(
          h.marks.ring === 5 &&
            h.marks.cuts === 5 &&
            h.crossed.kissmark_trout === 5 &&
            h.crossed.reedjaw_pike === 5,
          `after a reload: ${JSON.stringify(h)}`,
        );
        const creel = await next.eval(() =>
          (window.__gw.state.run.creel || []).map((f) => `${f.speciesId}:${f.mark ?? ""}`),
        );
        check(creel.includes("kissmark_trout:ring"), `the creel after a reload: ${JSON.stringify(creel)}`);
        await next.collectGameErrors();
        check(!next.errors.length, `errors after reloading: ${next.errors.join("; ")}`);
      } finally {
        await next.close();
      }
      return "the ring on the Kissmark's card and in the strip; the pike's card; the cuts matched; kept";
    },
  },

  {
    name: "bite marks: the first ring of scrapes is a beat for the Turnback Hook, which Murk then brings with his hunt line; Sporewood catches note nothing",
    fixture: "mid-mossmere",
    debug: true,
    editSave: withMap,
    async run(session) {
      await session.boot();
      const r = await session.eval(() => {
        const g = window.__gw.data,
          base = JSON.parse(JSON.stringify(window.__gw.progression.loop.state().hunt.mossmere)),
          loop = () => ({
            parts: ["cork_float", "plain_knot", "mere_hook", "sounding_lead", "minnow_tin"],
            evenings: 4,
            arrivals: {
              seq: 0,
              beats: { turnback_hook: 0, pike_wire: 0, leaders: 0 },
              shelved: ["pike_wire", "chafe_gut"],
            },
            hunt: { mossmere: JSON.parse(JSON.stringify(base)) },
          }),
          trip = { zone: "mossmere", evening: 5 };
        const ring = loop(),
          noted = g.noteHuntCatch(ring, trip, "mossback_perch", { mark: "ring" }),
          beat = ring.arrivals.beats.turnback_hook,
          gift = g.rigArrivalAtTally(ring, "mossmere"),
          again = g.noteHuntCatch(ring, trip, "mossback_perch", { mark: "ring" });
        const cuts = loop();
        g.noteHuntCatch(cuts, trip, "mossback_perch", { mark: "cuts" });
        const spore = loop(),
          sporeNoted = g.noteHuntCatch(spore, { zone: "sporewood", evening: 5 }, "kissmark_trout", {
            mark: "ring",
          });
        return {
          noted,
          beat,
          gift,
          again,
          cutsBeat: cuts.arrivals.beats.turnback_hook,
          cutsMarks: cuts.hunt.mossmere.marks,
          sporeNoted,
          sporeMarks: spore.hunt.mossmere.marks,
          line: window.__gw.data.TEXT_LOOP.arrivals.lines.hookHunt,
        };
      });
      check(r.noted?.mark === "ring" && r.beat === 1 && r.again === null, `the ring: ${JSON.stringify(r)}`);
      check(
        r.gift?.gift === "turnback_hook" && r.gift.giftSay === "hunt" && r.line === HOOK_HUNT_LINE,
        `the tally: ${JSON.stringify(r.gift)}`,
      );
      check(r.cutsBeat === 0 && r.cutsMarks.cuts === 5, `the cuts: ${JSON.stringify(r)}`);
      check(r.sporeNoted === null && r.sporeMarks.ring === 0, `Sporewood: ${JSON.stringify(r)}`);
      return `the ring noted the hook's beat; Murk says "${HOOK_HUNT_LINE}"`;
    },
  },
  // ---- the end of the hunt (mossmere-hunt-2.md sections 1, 5 and 6, B4 to B6) ----------------------------

  {
    name: "ending: landed, she gets the measuring card with her name and bell and one Let go, is never in the hold, opens Sporewood with no sale; the tally pays 900 once with Murk's line, said before he gives Hob's Lamp",
    fixture: "legend-sold",
    debug: true,
    editSave: unsold(),
    timeoutMs: 600_000,
    async run(session) {
      await session.toHome();
      await buyAtHome(session, ["line:1", "line:2"]);
      await fitHerParts(session, { depth: "lead" });
      const before = await session.eval(() => {
        const loop = window.__gw.progression.loop;
        return {
          open: loop.isOpen("sporewood"),
          lakes: [...loop.state().maps.lakes],
          landings: loop.state().hunt.mossmere.landings,
        };
      });
      check(
        before.open === false && !before.lakes.includes("sporewood") && before.landings === 0,
        `before: ${JSON.stringify(before)}`,
      );
      await session.sail();
      await listenForToasts(session);
      const hooked = await hookOnce(session, LEGEND_ID, "land");
      check(hooked.landed === LEGEND_ID, `she was not landed: ${JSON.stringify(hooked)}`);
      const card = await session.eval(() => {
        const el = document.querySelector('.gw-modal[data-modal="catch"]');
        return {
          name: el?.querySelector(".gw-catch-name")?.textContent.trim() ?? null,
          words: [...(el?.querySelectorAll(".gw-cc-measured-words p") || [])].map((p) => p.textContent),
          length: el?.querySelector(".gw-cc-len")?.textContent.trim() ?? "",
          weight: el?.querySelector(".gw-cc-hero")?.getAttribute("aria-label") ?? "",
          buttons: [...(el?.querySelectorAll(".gw-catch-actions button") || [])].map((b) =>
            b.textContent.trim(),
          ),
        };
      });
      check(card.name === "Bellhead Catfish", `the card's name: ${JSON.stringify(card)}`);
      check(
        JSON.stringify(card.words) === JSON.stringify(MEASURED),
        `the card's lines: ${JSON.stringify(card)}`,
      );
      check(/\d/.test(card.length) && /\d/.test(card.weight), `length and weight: ${JSON.stringify(card)}`);
      check(card.buttons.length === 1 && /^\d?Let go$/.test(card.buttons[0]), `the buttons: ${card.buttons}`);
      // Keeping her is refused even when asked for directly.
      const kept = await session.eval(
        (id) => window.__gw.progression.fishAction({ uid: "her-test", speciesId: id }, "keep")?.ok ?? null,
        LEGEND_ID,
      );
      check(kept === false, `keeping her was not refused: ${kept}`);
      await session.clickButton(/^\d?Let go\b/);
      await session.pause(1500);
      const after = await session.eval((id) => {
        const g = window.__gw,
          loop = g.progression.loop,
          s = loop.state();
        return {
          creel: (g.state.run.creel || []).map((f) => f.speciesId),
          landed: s.hunt.mossmere.landed,
          landings: s.hunt.mossmere.landings,
          sold: s.legends[id] | 0,
          open: loop.isOpen("sporewood"),
          clams: s.clams,
        };
      }, LEGEND_ID);
      const toasts = await toastsSeen(session);
      check(toasts.includes(RELEASE_LINE), `no release line: ${JSON.stringify(toasts)}`);
      check(!after.creel.includes(LEGEND_ID), `she is in the hold: ${after.creel}`);
      check(
        after.landed > 0 && after.sold === 0 && after.landings === 1,
        `landed ${after.landed}, sold ${after.sold}, landings ${after.landings}`,
      );
      check(after.open === true, "Sporewood is not open after the landing");
      // At the tally: the bounty row and Murk's line, then Hob's Lamp with his line. His box says his line about
      // her first, then the lamp's two lines, and the card lists them in that order.
      const tally = await tallyWords(session, { hear: true });
      const trip = await session.eval(() => window.__gw.progression.loop.lastTrip());
      const home = await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        return { clams: s.clams, relics: [...s.relics], paid: s.hunt.mossmere.bountyPaid };
      });
      check(tally.hunt.includes(MURK_LANDED), `the tally's hunt words: ${tally.hunt}`);
      check(
        sameJson(tally.murk, [MURK_LANDED, MURK_LAMP, LAMP_LINE]) && sameJson(tally.order, ["hunt", "gift"]),
        `Murk's line is not before the lamp: ${JSON.stringify({ murk: tally.murk, order: tally.order })}`,
      );
      check(
        tally.gift.includes("Hob's Lamp") && tally.gift.includes(MURK_LAMP) && tally.gift.includes(LAMP_LINE),
        `the tally's gift: ${tally.gift}`,
      );
      check(
        tally.rows.some((r) => r.includes("Bellhead Catfish") && r.includes("Bounty") && r.includes("900")),
        `the tally's rows: ${JSON.stringify(tally.rows)}`,
      );
      check(trip.bounty === 900 && trip.gift === LAMP, `the trip: ${JSON.stringify(trip)}`);
      check(
        home.clams - after.clams === trip.total && trip.total >= 900,
        `clams ${after.clams} -> ${home.clams}`,
      );
      check(home.relics.includes(LAMP) && home.paid === true, `after the tally: ${JSON.stringify(home)}`);
      // The next evening: the lamp on the raft and not on Hob's rock; the next tally pays nothing more.
      await session.sail();
      await session.pause(1500);
      const lamps = await lampsInWorld(session);
      check(lamps.raft === true && lamps.rock === false, `the lamps: ${JSON.stringify(lamps)}`);
      const again = await tallyWords(session);
      const trip2 = await session.eval(() => window.__gw.progression.loop.lastTrip());
      check(
        trip2.bounty === undefined && !again.hunt.includes(MURK_LANDED) && trip2.gift !== LAMP,
        `the next tally: ${JSON.stringify({ trip2, again })}`,
      );
      const saved = JSON.parse(await session.saved());
      check(
        saved.meta.loop.relics.includes(LAMP) && saved.meta.loop.hunt.mossmere.landed > 0,
        "the written save lost the lamp or the landing",
      );
      return `card "${card.name}", ${card.length}, ${card.weight}; bounty ${trip.bounty} once; lamp on the raft`;
    },
  },

  {
    name: "Hob's Lamp: kept on loading, it makes a never-caught kind bite 1.5 times as often in all three bite paths, never a legend, never a kind already caught",
    fixture: "mid-mossmere",
    debug: true,
    editSave: (save) => {
      withLead(false)(save);
      save.meta.loop.relics = [LAMP];
    },
    async run(session) {
      await session.sail();
      const kept = await session.eval(() => [...window.__gw.progression.loop.state().relics]);
      check(JSON.stringify(kept) === JSON.stringify([LAMP]), `the relics after loading: ${kept}`);
      const lamps = await lampsInWorld(session);
      check(lamps.raft === true && lamps.rock === false, `the lamps: ${JSON.stringify(lamps)}`);
      const roll = (opts) =>
        session.eval(
          ([o, lamp]) => {
            const g = window.__gw,
              s = g.progression.loop.state();
            s.relics.length = 0;
            lamp && s.relics.push("hobs_lamp");
            g.debug.setPhase("calm");
            return g.debug.fishPoolRoll(1, { bait: "mireworm", ...o });
          },
          [opts, opts.lamp],
        );
      const caught = (id) => session.eval((id) => (window.__gw.state.meta.journal[id]?.caught | 0) > 0, id);
      // 1. Pool rows (l1): each kind's share against a caught kind's (Mossback Perch).
      const off = await roll({ lamp: false }),
        on = await roll({ lamp: true });
      const base = on.shares.mossback_perch / off.shares.mossback_perch;
      const kinds = Object.keys(off.shares).filter((id) => off.shares[id] > 0);
      let unmet = 0;
      for (const id of kinds) {
        const want = (await caught(id)) ? 1 : 1.5;
        want > 1 && unmet++;
        const ratio = on.shares[id] / off.shares[id] / base;
        check(near(ratio, want, 1e-6), `${id}: ${ratio.toFixed(4)} times as often, expected ${want}`);
      }
      check(unmet > 0 && unmet < kinds.length, `no mix of met and unmet kinds here: ${kinds}`);
      // 2. Guests (P7): the Lily Gardener's Notebook brings the Nightbloom Carp (never caught) to the pads at night.
      await session.eval(() => {
        window.__gw.progression.loop.state().finds.got.lily_notebook = 1;
        window.__gw.player.teleport({ x: 40, z: 28 }, 0);
      });
      await session.pause(1500);
      const night = (lamp) =>
        session.eval((lamp) => {
          const g = window.__gw,
            s = g.progression.loop.state();
          s.relics.length = 0;
          lamp && s.relics.push("hobs_lamp");
          g.debug.setPhase("gloomtide");
          return g.debug.fishPoolRoll(1, { bait: "mireworm" });
        }, lamp);
      const p0 = (await night(false)).shares.nightbloom_carp,
        p1 = (await night(true)).shares.nightbloom_carp;
      check(p0 > 0 && !(await caught("nightbloom_carp")), `no Nightbloom Carp guest here: ${p0}`);
      // A guest's weight is the pool's times x = p / (1 - p), so the lamp makes x half again as large.
      const x0 = p0 / (1 - p0),
        x1 = p1 / (1 - p1);
      check(near(x1 / x0, 1.5, 1e-6), `the guest ${p0} -> ${p1}: x times ${x1 / x0}`);
      // 3. Sign and sight takes (_7): an unmet kind's prerolled take rises by half; a met kind's stays.
      const take = async (speciesId, lamp) =>
        (await roll({ lamp, roll: undefined, preroll: { speciesId, base: 0.2 } })).preroll;
      await session.eval(() => window.__gw.player.teleport({ x: 0, z: 30 }, 0));
      await session.pause(1200);
      check(!(await caught("gutter_crayfish")), "the Gutter Crayfish has been caught in this save");
      const u0 = await take("gutter_crayfish", false),
        u1 = await take("gutter_crayfish", true),
        m0 = await take("mossback_perch", false),
        m1 = await take("mossback_perch", true);
      check(near(u1, Math.min(0.9, 1.5 * u0), 1e-9) && u1 > u0, `the crayfish's take ${u0} -> ${u1}`);
      check(near(m0, m1, 1e-12), `a caught kind's take moved: ${m0} -> ${m1}`);
      // Never a legend, whatever the journal says.
      const rule = await session.eval(() => {
        const g = window.__gw.data,
          lamp = g.lampOf({ loop: { relics: ["hobs_lamp"] }, journal: {} });
        return {
          her: g.lampBiteMult({ id: "belled_matriarch", rarity: "legendary" }, lamp),
          grove: g.lampBiteMult({ id: "drifting_grove", rarity: "legendary" }, lamp),
          pike: g.lampBiteMult({ id: "reedjaw_pike", rarity: "rare" }, lamp),
          none: g.lampOf({ loop: { relics: [] }, journal: {} }),
        };
      });
      check(
        rule.her === 1 && rule.grove === 1 && rule.pike === 1.5 && rule.none === null,
        `the rule: ${JSON.stringify(rule)}`,
      );
      return `pool: ${unmet} unmet kinds x1.5 of ${kinds.length}; guest ${p0.toFixed(3)} -> ${p1.toFixed(3)}; take ${u0} -> ${u1}`;
    },
  },

  {
    name: "ending, old save: a save that sold her loads with every sketch drawn, the hunt landed and Hob's Lamp; no tale, line-up, nudge or bounty; Sporewood is open and the lamp crosses with the tow",
    fixture: "legend-sold",
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      await session.toHome();
      const r = await session.eval(() => {
        const g = window.__gw,
          loop = g.progression.loop,
          s = loop.state(),
          h = s.hunt.mossmere,
          evening = s.evenings + 1;
        return {
          h: JSON.parse(JSON.stringify(h)),
          relics: [...s.relics],
          lakes: [...s.maps.lakes],
          open: loop.isOpen("sporewood"),
          beat: g.data.huntTallyBeat(JSON.parse(JSON.stringify(s)), { zone: "mossmere", evening }),
          next: loop.notepad()?.next ?? null,
        };
      });
      check(
        Object.values(r.h.sketches).every((v) => v > 0),
        `sketches: ${JSON.stringify(r.h.sketches)}`,
      );
      check(
        r.h.landed > 0 && r.h.landedBy === "save" && r.h.bountyPaid === true,
        `the record: ${JSON.stringify(r.h)}`,
      );
      check(r.h.birdCutsceneSeen === true && r.h.taleAt > 0, `cutscene or tale due: ${JSON.stringify(r.h)}`);
      check(r.relics.includes(LAMP), `no lamp: ${r.relics}`);
      check(r.lakes.includes("sporewood") && r.open === true, `Sporewood: ${JSON.stringify(r)}`);
      check(r.beat === null, `a tally would say ${JSON.stringify(r.beat)}`);
      check(r.next === "solved", `the notepad's foot: ${r.next}`);
      // The notepad in the Journal: its last line, the frame's line and the ring's line once she is landed.
      await session.eval(() => {
        const h = window.__gw.progression.loop.state().hunt.mossmere;
        h.marks.ring = h.marks.ring || 1;
      });
      await session.eval(() => window.__gw.ui.openJournal({ tab: "notepad" }));
      await session.waitFor(
        "the notepad tab",
        10_000,
        () => !!document.querySelector(".gw-journal-pad .gw-pad"),
      );
      const pad = await session.eval(() => ({
        foot: document.querySelector(".gw-journal-pad .gw-pad-next")?.textContent.trim() ?? "",
        words: [...document.querySelectorAll(".gw-journal-pad .gw-pad-cap")].map((c) => c.textContent),
        text: document.querySelector(".gw-journal-pad")?.textContent ?? "",
      }));
      await session.eval(() => window.__gw.ui.closeAll());
      check(pad.foot === PAD_SOLVED, `the foot: "${pad.foot}"`);
      check(
        pad.words.includes(FRAME_LANDED) && pad.words.includes(RING_LANDED),
        `captions: ${JSON.stringify(pad.words)}`,
      );
      check(!/What to try next/i.test(pad.foot), "the foot still has its heading");
      // To Sporewood: the first tow leaves its kit behind, but not the lamp.
      await session.sail({ water: "sporewood" });
      await session.pause(1500);
      const there = await session.eval(() => ({
        water: window.__gw.state.run?.zone,
        relics: [...window.__gw.progression.loop.state().relics],
      }));
      const lamps = await lampsInWorld(session);
      check(
        there.water === "sporewood" && there.relics.includes(LAMP),
        `in Sporewood: ${JSON.stringify(there)}`,
      );
      check(lamps.raft === true, `the raft's lamp in Sporewood: ${JSON.stringify(lamps)}`);
      return `all five drawn, landed, lamp kept through the tow; foot "${pad.foot}"`;
    },
  },

  {
    name: "Hob's rod: the first cast in her water after the landing brings it up with its two lines, once; at Mossbell Isle Hob says his last lines once and the notepad ends; her time no longer runs",
    fixture: "legend-sold",
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      await session.toHome();
      await buyAtHome(session, ["line:1", "line:2"]);
      await fitHerParts(session, { depth: "lead" });
      await session.sail();
      await listenForToasts(session);
      // After the landing, in her time: a wrong rig uses no try and says nothing; no boil, no still-water line.
      await atNight(session, MIDNIGHT_AT + 5, { evening: 6 });
      await herRig(session, { lure: "bent_spoon" });
      const lure = await herCast(session, { bait: "live_minnow", u: 0 });
      await herRig(session, { lure: null });
      const worms = await herCast(session, { bait: "mireworm", u: 0 });
      check(
        [lure, worms].every((a) => !a || (!a.said && !a.part && a.tries === 0)),
        `after the landing she still refuses or counts tries: ${JSON.stringify([lure, worms])}`,
      );
      await atNight(session, MIDNIGHT_AT + 200);
      await session.pause(800);
      let toasts = await toastsSeen(session);
      check(
        !toasts.includes(STILL_LINE) && !toasts.some((t) => BOIL_LINE.test(t)),
        `her time ran: ${JSON.stringify(toasts)}`,
      );
      // The rod: cast into her water.
      await session.eval(() => {
        const g = window.__gw;
        g.progression.loop.markLifted?.("bell_pool");
        g.debug.setPhase("calm");
        g.player.teleport({ x: -4, z: -3 }, 0);
      });
      await session.pause(1500);
      await session.closeGuides(3000);
      const castOnce = () =>
        session.eval(async () => {
          const g = window.__gw,
            found = () => g.progression.loop.state().hunt.mossmere.rodFound;
          const before = found();
          g.debug.castAt(-4, -14, 0.6);
          for (let i = 0; i < 400 && g.fishing.state !== "waiting"; i++)
            await new Promise((r) => setTimeout(r, 25));
          const f = g.debug.fishing(),
            snagged = !!f.rodDue;
          // The game's clock runs slowly in a software-rendered browser: wait for the snag on its own clock.
          for (let i = 0; i < 300 && snagged && found() === before; i++) {
            // A guide card holds the game's clock: close any that opens.
            document.querySelector(".gw-m-guide .gw-guide-ok")?.click();
            await new Promise((r) => setTimeout(r, 100));
          }
          return {
            place: f.place,
            snagged,
            state: g.fishing.state,
            rodFound: found(),
            rodDue: g.debug.fishing().rodDue,
            paused: !!g.paused,
            top: document.querySelector(".gw-modal.gw-in")?.dataset.modal ?? null,
          };
        });
      const first = await castOnce();
      toasts = await toastsSeen(session);
      check(first.rodFound > 0, `no rod: ${JSON.stringify(first)}`);
      check(
        ROD_LINES.every((l) => toasts.filter((t) => t === l).length === 1),
        `the rod's lines: ${JSON.stringify(toasts)}`,
      );
      check(
        (await session.eval(() => window.__gw.progression.loop.notepad().next)) === "rod",
        "the foot does not point to Hob",
      );
      await session.eval(() => window.__gw.fishing.reelInQuiet?.());
      await session.pause(800);
      await castOnce();
      toasts = await toastsSeen(session);
      check(
        ROD_LINES.every((l) => toasts.filter((t) => t === l).length === 1),
        "the rod came up twice",
      );
      await session.eval(() => window.__gw.fishing.reelInQuiet?.());
      // To Hob: his last lines, once; then only his greeting.
      await session.pause(800);
      await session.closeGuides(5000);
      await nearHob(session);
      const lines = await hearHob(session);
      const why = lines.length
        ? null
        : await session.eval(() => {
            const g = window.__gw;
            return {
              fishing: g.fishing.state,
              top: document.querySelector(".gw-modal.gw-in")?.dataset.modal ?? null,
              paused: !!g.paused,
              cinematic: !!g.cinematic,
              here: g.progression.loop.hobHere(),
              pos: g.player.position,
              hunt: g.ui?.debug?.hunt?.() ?? null,
              flow: g.flow,
            };
          });
      check(
        lines.length >= 2 && lines.at(-2) === HOB_LANDED && lines.at(-1) === HOB_ROD_BACK,
        `Hob said: ${JSON.stringify(lines)} ${JSON.stringify(why)}`,
      );
      const again = await passHobAgain(session, 12_000);
      check(
        !again.includes(HOB_ROD_BACK) && !again.includes(HOB_LANDED),
        `Hob again: ${JSON.stringify(again)}`,
      );
      const h = await huntOf(session);
      check(h.rodReturned > 0, `the rod was not given back: ${JSON.stringify(h)}`);
      check((await session.eval(() => window.__gw.progression.loop.notepad().next)) === "solved", "the foot");
      return `rod found, Hob: ${JSON.stringify(lines)}; again: ${JSON.stringify(again)}`;
    },
  },
  // ---- the rig picture (mossmere-gear.md "The rig picture" and B6; mossmere-gear-deeper.md) ---------------

  {
    name: "rig picture: it draws the fitted rig, the float or the lead, the bait or the lure, and the leader and hook only when there is a choice",
    fixture: "mid-mossmere",
    debug: true,
    async run(session) {
      await session.toHome();
      const plain = await rigScreen(session);
      await closeTackle(session);
      check(
        JSON.stringify(plain.nodes.map((n) => n.part)) === '["rod","reel","line","bait"]' &&
          plain.nodes[3].key === "mireworm" &&
          plain.depth === "float" &&
          plain.drawn.cork &&
          !plain.drawn.lead &&
          plain.drawn.worm &&
          !plain.drawn.wire &&
          !plain.drawn.gut &&
          !plain.drawn.knot &&
          plain.drawn.hook === 1,
        `the starting rig: ${JSON.stringify(plain)}`,
      );
      // The lead, a second leader and a second hook owned: Depth, Leader and Hook become parts, drawn as fitted.
      await session.eval(() => {
        const loop = window.__gw.progression.loop,
          s = loop.state();
        for (const id of ["sounding_lead", "pike_wire", "turnback_hook"])
          s.parts.includes(id) || s.parts.push(id);
        loop.fitDepth("lead"), loop.fitPart("leader", "pike_wire"), loop.fitPart("hook", "turnback_hook");
      });
      const full = await rigScreen(session);
      await closeTackle(session);
      check(
        JSON.stringify(full.nodes.map((n) => `${n.part}:${n.key}`).slice(3)) ===
          '["depth:sounding_lead","leader:pike_wire","hook:turnback_hook","bait:mireworm"]' &&
          full.depth === "lead" &&
          full.drawn.lead &&
          full.drawn.bell &&
          !full.drawn.cork &&
          full.drawn.wire &&
          full.drawn.hook === 1,
        `the full rig: ${JSON.stringify(full)}`,
      );
      // A lure: the Depth and the Hook merge into it; the leader stays.
      await session.eval(() => window.__gw.progression.loop.changeHook({ lure: "bent_spoon" }));
      const lure = await rigScreen(session);
      await closeTackle(session);
      check(
        JSON.stringify(lure.nodes.map((n) => `${n.part}:${n.key}`).slice(3)) ===
          '["leader:pike_wire","lure:bent_spoon"]' &&
          lure.depth === "lure" &&
          lure.drawn.lure &&
          !lure.drawn.cork &&
          !lure.drawn.lead &&
          !lure.drawn.worm &&
          lure.drawn.hook === 0,
        `the lure rig: ${JSON.stringify(lure)}`,
      );
      // The labels do not overlap one another.
      check(!plain.overlap && !full.overlap, `labels overlap: ${JSON.stringify([plain.boxes, full.boxes])}`);
      return `${plain.nodes.length}, ${full.nodes.length} and ${lure.nodes.length} parts`;
    },
  },

  {
    name: "rig picture: a part's tray shows its options and lines; an owned one fits and the picture follows; Murk's are priced, bought only at Murk's",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 420_000,
    editSave: (save) => {
      withParts(["sounding_lead", "pike_wire"])(save);
      save.meta.loop.arrivals = { ...(save.meta.loop.arrivals || {}), shelved: ["pike_wire", "chafe_gut"] };
    },
    async run(session) {
      await session.toHome();
      // Depth: both options with their two lines; the float fitted. Pressing the lead fits it and closes the tray.
      const depth = await rigTray(session, "depth");
      const allLines = await session.eval(() =>
        [...document.querySelectorAll(".gw-rig-tray .gw-rig-opt")].map(
          (o) => o.querySelectorAll(".gw-rig-line").length,
        ),
      );
      check(
        JSON.stringify(depth?.chips) ===
          '[{"key":"cork_float","on":true},{"key":"sounding_lead","on":false}]' &&
          JSON.stringify(allLines) === "[2,2]" &&
          depth.lines[0] === "Every fish bites, and you see each nibble on the float.",
        `the Depth tray: ${JSON.stringify({ depth, allLines })}`,
      );
      await session.eval(() =>
        document.querySelector('.gw-rig-tray .gw-rig-opt[data-key="sounding_lead"]').click(),
      );
      await session.pause(800);
      const after = await rigScreen(session);
      const fitted = await session.eval(() => window.__gw.progression.loop.state().fitted.depth);
      check(
        fitted === "lead" &&
          !after.trayOpen &&
          after.depth === "lead" &&
          after.nodes.find((n) => n.part === "depth")?.key === "sounding_lead",
        `after pressing the lead: ${fitted} ${JSON.stringify(after)}`,
      );
      // Leader: Chafe Gut is on Murk's shelf, not owned. It is priced under "More at Murk's" and cannot be fitted.
      const leader = await rigTray(session, "leader");
      const shop = await session.eval(() => {
        const el = document.querySelector('.gw-rig-tray .gw-rig-shop[data-buy="part:chafe_gut"]');
        return {
          head: [...document.querySelectorAll(".gw-rig-tray .gw-rig-more")].map((h) => h.textContent.trim()),
          tag: el?.tagName ?? null,
          price: el?.querySelector(".gw-rig-price")?.textContent.trim() ?? null,
          lines: el ? [...el.querySelectorAll(".gw-rig-line")].map((n) => n.textContent.trim()) : [],
          pressed: el?.hasAttribute("aria-pressed") ?? null,
        };
      });
      check(
        JSON.stringify(leader?.chips.map((c) => c.key).sort()) === '["pike_wire","plain_knot"]' &&
          JSON.stringify(leader.more) === '["part:chafe_gut"]' &&
          shop.head[0] === "More at Murk's" &&
          shop.price === "60" &&
          shop.lines[0] === "Fish with rough mouths, such as carp, bass and sturgeon, land more often." &&
          shop.pressed === false,
        `the Leader tray: ${JSON.stringify({ leader, shop })}`,
      );
      // At Murk's (home) it is a button that buys: refused with too few clams, then bought and fitted.
      const buys = await session.eval(async () => {
        const loop = window.__gw.progression.loop,
          s = loop.state(),
          press = async () => {
            document.querySelector('.gw-rig-tray .gw-rig-shop[data-buy="part:chafe_gut"]')?.click();
            await new Promise((r) => setTimeout(r, 600));
          };
        s.clams = 10;
        await press();
        const poor = { owned: s.parts.includes("chafe_gut"), fitted: s.fitted.leader, clams: s.clams };
        window.__gw.debug.loop.giveClams(500);
        await press();
        return {
          poor,
          owned: s.parts.includes("chafe_gut"),
          fitted: s.fitted.leader,
          trayOpen: !!document.querySelector('.gw-rig-tray[data-part="leader"]'),
          pressed: document
            .querySelector('.gw-rig-tray .gw-rig-opt[data-key="chafe_gut"]')
            ?.getAttribute("aria-pressed"),
        };
      });
      await closeTackle(session);
      check(
        !buys.poor.owned && buys.poor.fitted !== "chafe_gut" && buys.poor.clams === 10,
        `bought without the clams: ${JSON.stringify(buys)}`,
      );
      check(
        buys.owned && buys.fitted === "chafe_gut" && buys.trayOpen && buys.pressed === "true",
        `buying in the tray: ${JSON.stringify(buys)}`,
      );
      // The keyboard: the arrows move between the parts, Enter opens a tray, B closes it again.
      await session.eval(() => window.__gw.ui.loop.tackle.openScreen({ from: "rack" }));
      await session.pause(800);
      await session.page.keyboard.press("ArrowDown");
      await session.page.keyboard.press("ArrowDown");
      const focused = await session.eval(() => document.activeElement?.dataset?.part ?? null);
      await session.page.keyboard.press("Enter");
      await session.pause(800);
      const keyTray = await session.eval(() => document.querySelector(".gw-rig-tray")?.dataset.part ?? null);
      await session.page.keyboard.press("KeyB");
      await session.pause(800);
      const keyBack = await session.eval(() => ({
        tray: !!document.querySelector(".gw-rig-tray"),
        screen: !!document.querySelector(".gw-rig"),
        focus: document.activeElement?.dataset?.part ?? null,
      }));
      check(
        focused === "reel" &&
          keyTray === "reel" &&
          !keyBack.tray &&
          keyBack.screen &&
          keyBack.focus === "reel",
        `the keys: ${JSON.stringify({ focused, keyTray, keyBack })}`,
      );
      await closeTackle(session);
      // Out on the water Murk's lures are shown and priced in the bait's tray, but cannot be bought there.
      await session.sail();
      const raft = await rigTray(session, "bait");
      const raftShop = await session.eval(async () => {
        const loop = window.__gw.progression.loop,
          el = document.querySelector('.gw-rig-tray .gw-rig-shop[data-buy="lure:glimmer_spoon"]'),
          clams = loop.state().clams;
        el?.click();
        await new Promise((r) => setTimeout(r, 400));
        return {
          tag: el?.tagName ?? null,
          price: !!el?.querySelector(".gw-rig-price"),
          owned: loop.state().lures.includes("glimmer_spoon"),
          clamsKept: loop.state().clams === clams,
        };
      });
      await closeTackle(session);
      check(
        raft?.more.includes("lure:glimmer_spoon") &&
          raftShop.tag === "DIV" &&
          raftShop.price &&
          !raftShop.owned &&
          raftShop.clamsKept,
        `on the water: ${JSON.stringify({ raft, raftShop })}`,
      );
      return "lead fitted from its tray; Chafe Gut priced, refused, then bought at Murk's; shown but not sold on the water";
    },
  },

  {
    name: "rig picture: the limit line names the class and the part that sets it",
    fixture: "mid-mossmere",
    debug: true,
    async run(session) {
      await session.toHome();
      const limitWith = async (fit) => {
        await session.eval((f) => {
          const loop = window.__gw.progression.loop;
          loop.state().bait.mossmere.cut_strip = 3;
          loop.changeHook(f);
        }, fit);
        const r = await rigScreen(session);
        await closeTackle(session);
        return r.limit;
      };
      const worms = await limitWith({ bait: "mireworm" });
      const bare = await limitWith({ bait: null, lure: null });
      const spoon = await limitWith({ lure: "bent_spoon" });
      await buyAtHome(session, ["line:1"]);
      const wormsGut = await limitWith({ bait: "mireworm" });
      const strip = await limitWith({ bait: "cut_strip" });
      const got = { worms, bare, spoon, wormsGut, strip };
      const want = {
        worms: "Lands up to Prize: the line is the limit.",
        bare: "Lands up to Keeper: the bare hook is the limit.",
        spoon: "Lands up to Keeper: the lure is the limit.",
        wormsGut: "Lands up to Trophy: the line is the limit.",
        strip: "Lands up to Prize: the bait is the limit.",
      };
      for (const [k, text] of Object.entries(want))
        check(got[k]?.text === text, `${k}: "${got[k]?.text}", expected "${text}"`);
      return Object.values(want).length + " rigs";
    },
  },

  {
    name: "rig picture: Here, now lists at most five caught fish that bite this rig here, as the Odds engine says, with the lead and the leader; never her",
    fixture: "legend-sold",
    debug: true,
    editSave: withParts(["sounding_lead", "chafe_gut"]),
    async run(session) {
      await session.toHome();
      const r = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          s = loop.state(),
          journal = window.__gw.state.meta?.journal ?? {},
          caught = (id) => Number(journal[id]?.caught) > 0,
          here = (rig, live = null) => loop.rigHereNow(live, null, rig),
          shares = (h) => Object.fromEntries(h.fish.map((f) => [f.id, f.share])),
          // The Odds page's rows for the same rig, place and light: caught kinds only, likeliest first.
          odds = (view = {}) =>
            (loop.sheet(view)?.odds?.rows || [])
              .filter((row) => !row.legend && caught(row.id) && row.share > 0)
              .map((row) => row.id),
          out = {};
        loop.changeHook({ bait: "mireworm" });
        const worms = here({ bait: "mireworm" });
        out.worms = worms.fish.map((f) => f.id);
        out.wormsOdds = odds().slice(0, 5);
        out.wormsAll = odds().length;
        out.unmet = worms.unmet;
        out.allCaught = worms.fish.every((f) => caught(f.id));
        s.bait.mossmere.live_minnow = 2;
        loop.changeHook({ bait: "live_minnow" });
        out.live = here({ bait: "live_minnow" }).fish.map((f) => f.id);
        loop.changeHook({ bait: "mireworm" });
        // The lead: a bottom feeder comes more often. Chafe Gut: a Dusk Minnow comes less often.
        out.floatShares = shares(here({ bait: "mireworm" }));
        loop.fitDepth("lead");
        out.leadShares = shares(here({ bait: "mireworm" }));
        loop.fitDepth("float");
        loop.fitPart("leader", "chafe_gut");
        out.gutShares = shares(here({ bait: "mireworm" }));
        loop.fitPart("leader", "plain_knot");
        // Her water at night on her rig: the Odds page has her, the strip never does.
        loop.markLifted("bell_pool");
        loop.fitDepth("lead");
        loop.changeHook({ bait: "live_minnow" });
        const pool = here({ bait: "live_minnow" }, { place: "bell_pool", light: "night" });
        out.pool = pool.fish.map((f) => f.id);
        out.poolPlace = pool.place;
        out.herOdds = (loop.sheet({ place: "bell_pool", light: "night" })?.odds?.rows || []).some(
          (row) => row.id === "belled_matriarch" && row.share > 0,
        );
        loop.fitDepth("float");
        loop.changeHook({ bait: "mireworm" });
        return out;
      });
      check(r.allCaught && r.worms.length <= 5, `named: ${JSON.stringify(r.worms)}`);
      check(
        JSON.stringify(r.worms) === JSON.stringify(r.wormsOdds) && r.worms.length === Math.min(5, r.wormsAll),
        `not the Odds page's fish: ${JSON.stringify(r)}`,
      );
      check(
        r.worms.some((id) => GRAZERS.includes(id)) && !r.live.some((id) => GRAZERS.includes(id)),
        `the bait does not change the strip: worms ${r.worms}, live ${r.live}`,
      );
      check(
        r.leadShares.rustfin_sucker > r.floatShares.rustfin_sucker,
        `the lead does not bring the sucker more often: ${JSON.stringify([r.floatShares, r.leadShares])}`,
      );
      check(
        r.gutShares.dusk_minnow < r.floatShares.dusk_minnow,
        `Chafe Gut does not put the minnow off: ${JSON.stringify([r.floatShares, r.gutShares])}`,
      );
      check(
        r.poolPlace === "bell_pool" && r.herOdds && !r.pool.includes("belled_matriarch"),
        `her water: ${JSON.stringify(r)}`,
      );
      // On the screen: the same names, and the count of kinds not caught.
      const screen = await rigScreen(session);
      await closeTackle(session);
      check(
        JSON.stringify(screen.here) === JSON.stringify(r.worms) &&
          (r.unmet > 0 ? screen.unmetText != null : screen.unmetText == null),
        `the strip on screen: ${JSON.stringify(screen)} vs ${JSON.stringify(r)}`,
      );
      return `worms: ${r.worms.join(", ")}; live: ${r.live.join(", ")}; ${screen.unmetText ?? "none uncaught"}`;
    },
  },

  {
    name: "rig picture: Sporewood's tackle screen still works, with no Depth, and Mossmere's Leader and Hook parts never on it",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: (save) => {
      withLead(true)(save);
      withParts(["pike_wire", "turnback_hook"], { leader: "pike_wire", hook: "turnback_hook" })(save);
    },
    async run(session) {
      await session.toHome();
      const r = await rigScreen(session);
      const bait = await rigTray(session, "bait");
      await closeTackle(session);
      check(
        JSON.stringify(r.nodes.map((n) => n.part)) === '["rod","reel","line","bait"]' &&
          r.nodes[3].key === "spore_cake" &&
          r.drawn.cork &&
          !r.drawn.lead &&
          r.limit?.by === "line",
        `Sporewood's picture: ${JSON.stringify(r)}`,
      );
      check(
        bait?.chips.some((c) => c.key === "spore_cake" && c.on),
        `Sporewood's bait tray: ${JSON.stringify(bait)}`,
      );
      return `${r.limit.text}`;
    },
  },

  {
    name: "sheet in Sporewood: the Odds page lists only Sporewood's places, never Mossmere's (the maps of both lakes are in one list)",
    fixture: "sporewood-crossed",
    debug: true,
    async run(session) {
      await session.toHome();
      const r = await session.eval(() => {
        const g = window.__gw,
          loop = g.progression.loop;
        return {
          owned: loop.state().maps.places,
          choices: loop.sheet({}).picks.choices.map((c) => c.id),
        };
      });
      check(r.owned.includes("lily_maze"), `the fixture owns no Mossmere map: ${JSON.stringify(r)}`);
      check(
        sameJson(r.choices, [null, "lullaby", "gill_harp"]),
        `the Odds page's places in Sporewood: ${JSON.stringify(r.choices)}`,
      );
      await session.eval(() => window.__gw.ui.openJournal({ tab: "sheet" }));
      await session.waitFor("the Sheet", 10_000, () => !!document.querySelector(".gw-kit-row"));
      await session.eval(() => document.querySelector('[data-sheet-page="odds"]')?.click());
      await session.pause(800);
      const odds = await visibleText(session, ".gw-kit-page");
      check(
        odds.includes("The Lullaby") && !/Lily Maze|Under the Span|Buoy Lights|Bell Pool/.test(odds),
        `the Odds page on screen: ${odds.slice(0, 400)}`,
      );
      return r.choices.map((id) => id ?? "open water").join(", ");
    },
  },
  {
    name: "sheet in Sporewood: a Rivals page of Sporewood's own, empty until one of its fish gets away (Old Rivals are each lake's own); the Journal's hints for Sporewood's fish say where, when and on what they bite",
    fixture: "sporewood-crossed",
    debug: true,
    async run(session) {
      await session.toHome();
      const sheet = await rivalsPage(session);
      check(
        sameJson(sheet.tabs, ["buffs", "tackle", "raft", "home", "odds", "rivals"]),
        `the Sheet's tabs: ${sheet.tabs}`,
      );
      check(sameJson(sheet.lines, ["OLD RIVALS", SW_RIVALS_EMPTY]), `the Rivals page: ${sheet.lines}`);
      // The hints of fish not yet caught (the measured bites are in the Sporewood audit's table).
      const WANT = {
        sleepspore_jelly: "It bites only in the Lullaby, by day and at dusk, and only on Amber Larvae.",
        nightbloom_carp: "It bites only at night, and only in the Veilwater.",
        mildew_angler:
          "It bites only at night, and Amber Larvae suits it best. It feeds most in the Lullaby, the Gill Harp and the Mother's Cup.",
        velvet_ray: "It bites at any hour and feeds most in the Lullaby. The Root Jig suits it best.",
        capshell_crayfish:
          "It bites at any hour, all over the pools. Spore Cake, Amber Larvae and the Root Jig all suit it.",
        harpstring_eel: "It never leaves the gill-strings, so it bites only at the Gill Harp.",
      };
      for (const [id, want] of Object.entries(WANT)) {
        await session.eval((id) => window.__gw.ui.openJournal({ zone: "sporewood", sel: id }), id);
        await session.waitFor(`${id}'s page`, 10_000, () => !!document.querySelector(".gw-jr-where"));
        const where = await visibleText(session, ".gw-jr-where");
        check(where === want, `${id}: the Journal says "${where}", expected "${want}"`);
        await backToJetty(session);
      }
      // Nightbloom Carp keeps its Mossmere line, where it is a guest on the lily pads at night.
      const mossmere = await session.eval(() => window.__gw.data.SPECIES_BY_ID.nightbloom_carp.hint);
      check(
        mossmere === "It bites only at night, and it likes the lily pads best.",
        `the carp's own hint: ${mossmere}`,
      );
      const gloom = await session.eval(() =>
        window.__gw.data.SPECIES.filter((sp) => /Gloomtide/.test(sp.hint || "")).map((sp) => sp.id),
      );
      check(gloom.length === 0, `hints that still say Gloomtide: ${gloom}`);
      return `tabs ${sheet.tabs.join(", ")}, "${SW_RIVALS_EMPTY}"; ${Object.keys(WANT).length} hints`;
    },
  },
  // ---- Old Rivals in Sporewood (by Mossmere's rules, each lake's own) -------------------------------------
  {
    name: "Old Rivals in Sporewood: an elder lost there over the gear's limit becomes a rival in Sporewood's own book, named in its own style, with the Mothsilk named for the shelf and its own toast; the Sheet's Rivals page shows it in Sporewood's words, and Mossmere's book is untouched",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    editSave: withSporeHunt({ lake: 5, fit: false }),
    async run(session) {
      await session.sail();
      await listenForToasts(session);
      await session.eval(() => {
        const g = window.__gw,
          at = g.debug.loop.at("lullaby");
        g.player.teleport({ x: at.x, z: at.z + 6 }, 0);
      });
      await session.pause(1500);
      // Four losses in five leave a rival (loseOldRival), so the hook is tried again until one does.
      let lost = null;
      for (let tries = 0; tries < 8 && !lost?.escape?.oldRivalId; tries++)
        lost = await hookAndPlayOut(session, "capshell_crayfish", "lose", { z: 3.2 });
      const e = lost?.escape;
      check(e?.oldRivalId, `no rival after eight losses: ${JSON.stringify(lost)}`);
      check(
        e.oldRivalId === "pools-1" &&
          SW_RIVAL_NAME.test(e.name) &&
          e.zone === "sporewood" &&
          e.place === "lullaby",
        `the escape: ${JSON.stringify(e)}`,
      );
      const shop = "It will not bite again until you buy Mothsilk from Murk.";
      check(e.overCap?.advice === `${LINE_CLUE} ${shop}`, `its advice: ${e.overCap?.advice}`);
      const books = await rivalBooksNow(session);
      const r = books.sporewood?.active;
      check(
        r?.id === "pools-1" &&
          r.name === e.name &&
          sameJson(r.needsPurchase, ["line:2"]) &&
          r.place === "lullaby" &&
          r.speciesId === "capshell_crayfish" &&
          r.z === 3.2 &&
          r.escapes === 1 &&
          r.clue === LINE_CLUE &&
          sameJson(books.sporewood.landed, []),
        `Sporewood's book: ${JSON.stringify(books.sporewood)}`,
      );
      check(
        books.mossmere === null && sameJson(books.lakes, ["sporewood"]),
        `the books: ${JSON.stringify(books)}`,
      );
      const toasts = await toastsSeen(session);
      const slipped = `${e.name} slipped off into the pools. You'll find a clue under Rivals, on the Sheet in your Journal.`;
      check(toasts.includes(slipped), `the toasts: ${toasts.join(" | ")}`);
      check(!toasts.some((t) => /slipped away/.test(t)), `Mossmere's toast: ${toasts.join(" | ")}`);
      await session.goHomeAndTally();
      const sheet = await rivalsPage(session);
      const want = [
        "OLD RIVALS",
        "Still in the pools",
        e.name,
        "It slipped off your line once, at the Lullaby.",
        LINE_CLUE,
        shop,
      ];
      check(
        sheet.tabs.includes("rivals") && sameJson(sheet.lines, want),
        `the Rivals page: ${sheet.lines.join(" / ")}`,
      );
      check(
        (await counterHook(session)).shown === false,
        "a bent hook hangs at Murk's counter with nothing landed",
      );
      return `"${e.name}" (${e.oldRivalId}), "${slipped}"; the page: ${sheet.lines.slice(1).join(" / ")}`;
    },
  },
  {
    name: "Old Rivals in Sporewood, met again: once the Mothsilk is bought, its rival comes back where it was lost with the spores parting over its wake, takes the hook and is named in the toasts over its catch card; landed, its bent hook hangs on a seed tag at Murk's counter and on the Sheet, kept through two tows and a reload",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: (save) => {
      withSporeHunt({ lake: 5, fit: false })(save);
      withRivals({
        sporewood: {
          active: rivalRecord("pools-1", "Gaffer Thornclaw", "capshell_crayfish", {
            place: "lullaby",
            needs: ["line:2"],
          }),
          landed: [],
        },
      })(save);
    },
    async run(session) {
      const NAME = "Gaffer Thornclaw";
      await session.toHome();
      const waiting = await rivalsPage(session);
      check(
        waiting.lines.at(-1) === "It will not bite again until you buy Mothsilk from Murk.",
        `before the Mothsilk: ${waiting.lines.join(" / ")}`,
      );
      // The Rootthread first: the shelf sells one step at a time, and only the Mothsilk opens its gate.
      await buyAtHome(session, ["line:1"]);
      check(
        sameJson((await rivalBooksNow(session)).sporewood.active.needsPurchase, ["line:2"]),
        "the Rootthread opened its gate",
      );
      await buyAtHome(session, ["line:2"]);
      const open = (await rivalBooksNow(session)).sporewood.active;
      check(
        sameJson(open.needsPurchase, []) && open.gap === 0,
        `after the Mothsilk: ${JSON.stringify(open)}`,
      );
      const told = await rivalsPage(session);
      check(
        told.lines.at(-1) === "You first hooked it on evening 9. Go back and fish at the Lullaby again.",
        `after the Mothsilk: ${told.lines.join(" / ")}`,
      );
      await session.sail();
      await listenForToasts(session);
      const at = await session.eval(() => {
        const g = window.__gw,
          p = g.debug.loop.at("lullaby");
        g.player.teleport({ x: p.x, z: p.z + 6 }, 0);
        return { x: p.x, z: p.z };
      });
      await session.pause(1500);
      // Away from its water it never comes, however long it has waited.
      await rivalGaps(session, { sporewood: 5 });
      const away = await castForRival(session, { x: at.x + 7, z: at.z + 16 });
      check(
        away.place !== "lullaby" && away.visit === null,
        `away from the Lullaby: ${JSON.stringify(away)}`,
      );
      // At the Lullaby it comes, with its wake.
      await rivalGaps(session, { sporewood: 5 });
      const visit = await castForRival(session, at);
      check(
        visit.place === "lullaby" && visit.visit === "pools-1",
        `at the Lullaby: ${JSON.stringify(visit)}`,
      );
      const wake = `The spores part over a heavy wake. ${NAME} is still here.`;
      check(
        (await toastsSeen(session)).includes(wake),
        `the toasts: ${(await toastsSeen(session)).join(" | ")}`,
      );
      // It takes the hook (its own size), says so and is landed.
      await rivalGaps(session, { sporewood: 5 });
      const met = await hookAndPlayOut(session, "capshell_crayfish", "land", { z: 3.1 });
      check(met.landed === "capshell_crayfish", `the fight: ${JSON.stringify(met)}`);
      // On its catch card it is named by its toasts, as Mossmere's rivals are (the card itself names neither lake's).
      const card = await session.eval(() =>
        [...document.querySelectorAll(".gw-cc")].map((c) => c.textContent).join(" | "),
      );
      check(card.includes("Capshell Crayfish"), `its catch card: ${card.slice(0, 300)}`);
      const toasts = await toastsSeen(session);
      const back = `${NAME} is on the line again.`,
        landed = `${NAME} is landed at last. Its bent hook now hangs at Murk’s counter, on a seed tag.`;
      check(toasts.includes(back) && toasts.includes(landed), `the toasts: ${toasts.join(" | ")}`);
      await session.clickButton(/^\d?Keep\b/);
      await session.pause(1500);
      await session.closeGuides(4000);
      const books = await rivalBooksNow(session);
      check(
        books.sporewood.active === null &&
          books.sporewood.landed.length === 1 &&
          books.sporewood.landed[0].id === "pools-1" &&
          books.mossmere === null,
        `the books: ${JSON.stringify(books)}`,
      );
      await session.goHomeAndTally();
      const hook = await counterHook(session);
      check(hook.shown && hook.paper === SW_TAG_PAPER, `Murk's counter: ${JSON.stringify(hook)}`);
      const page = await rivalsPage(session);
      const keptLine = new RegExp(
        `^You kept ${NAME}’s Bent Hook, on a seed tag\\. You landed it on evening \\d+, on .+\\.$`,
      );
      const pageOk = (lines) =>
        lines.length === 6 &&
        sameJson(lines.slice(0, 4), [
          "OLD RIVALS",
          "Hook on a seed tag",
          NAME,
          "It slipped off your line once, at the Lullaby.",
        ]) &&
        /^(Elder|Ancient) Capshell Crayfish · .+ · [\d.]+ cm$/.test(lines[4]) &&
        keptLine.test(lines[5]);
      check(pageOk(page.lines), `the Rivals page: ${page.lines.join(" / ")}`);
      // In Mossmere neither the page nor the counter shows it; back in Sporewood, and after a reload, both do.
      await towKit(session, "mossmere");
      const moss = await rivalsPage(session),
        mossHook = await counterHook(session);
      check(
        sameJson(moss.lines, ["OLD RIVALS", MOSS_RIVALS_EMPTY]),
        `Mossmere's page: ${moss.lines.join(" / ")}`,
      );
      check(!mossHook.shown, `Mossmere's counter: ${JSON.stringify(mossHook)}`);
      await towKit(session, "sporewood");
      check(pageOk((await rivalsPage(session)).lines), "the page after the tows");
      await reloadToHome(session);
      const reloaded = await rivalsPage(session),
        reHook = await counterHook(session);
      check(pageOk(reloaded.lines), `after a reload: ${reloaded.lines.join(" / ")}`);
      check(
        reHook.shown && reHook.paper === SW_TAG_PAPER,
        `the counter after a reload: ${JSON.stringify(reHook)}`,
      );
      check(sameJson((await rivalBooksNow(session)).sporewood, books.sporewood), "the book after a reload");
      return `"${wake}", "${back}", "${landed}"; ${page.lines.slice(1, 2).join("")} on the Sheet and the counter, kept`;
    },
  },
  {
    name: "Old Rivals by lake: with a rival due in each lake, only Sporewood's comes in Sporewood and only Mossmere's in Mossmere, and each lake's Sheet and Murk's counter show only its own",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: (save) => {
      withSporeHunt({ lake: 5, fit: false })(save);
      withRivals({
        mossmere: {
          active: rivalRecord("mere-2", "Parson Bellwhisker", "mossback_perch"),
          landed: [
            rivalRecord("mere-1", "Widow Chainjaw", "reedjaw_pike", { place: "under_the_span", landed: 4 }),
          ],
        },
        sporewood: {
          active: rivalRecord("pools-2", "Granny Mossclaw", "capshell_crayfish"),
          landed: [
            rivalRecord("pools-1", "Abbot Seedcoil", "threadling_eel", { place: "gill_harp", landed: 8 }),
          ],
        },
      })(save);
    },
    async run(session) {
      const MOSS = /Parson Bellwhisker|Widow Chainjaw/,
        SPORE = /Granny Mossclaw|Abbot Seedcoil/;
      const lakeShows = async (lake, own, other, paper) => {
        const page = (await rivalsPage(session)).lines.join(" / "),
          hook = await counterHook(session);
        check(own.test(page) && !other.test(page), `${lake}'s Rivals page: ${page}`);
        check(hook.shown && hook.paper === paper, `${lake}'s counter: ${JSON.stringify(hook)}`);
      };
      // Each waiting rival is due: its gate is open and the next cast at its water brings it (both wait in open water).
      const castBoth = async () => {
        await rivalGaps(session, { mossmere: 5, sporewood: 5 });
        await session.pause(1500);
        const at = await session.eval(() => {
          const p = window.__gw.player.position;
          return { x: p.x, z: p.z - 8 };
        });
        return castForRival(session, at);
      };
      await session.toHome();
      await lakeShows("Sporewood", SPORE, MOSS, SW_TAG_PAPER);
      await session.sail();
      await listenForToasts(session);
      const here = await castBoth();
      check(here.place === null && here.visit === "pools-2", `a cast in Sporewood: ${JSON.stringify(here)}`);
      check(
        here.gaps.mossmere === 5,
        `Mossmere's rival was rolled in Sporewood: ${JSON.stringify(here.gaps)}`,
      );
      const swToasts = await toastsSeen(session);
      check(
        swToasts.includes("The spores part over a heavy wake. Granny Mossclaw is still here.") &&
          !swToasts.some((t) => MOSS.test(t)),
        `Sporewood's toasts: ${swToasts.join(" | ")}`,
      );
      await session.goHomeAndTally();
      // The barge is towed to Mossmere on the chart, and the trip sets out there.
      await session.sail({ water: "mossmere", timeoutMs: 300_000 });
      await listenForToasts(session);
      const there = await castBoth();
      check(there.place === null && there.visit === "mere-2", `a cast in Mossmere: ${JSON.stringify(there)}`);
      check(
        there.gaps.sporewood === 5,
        `Sporewood's rival was rolled in Mossmere: ${JSON.stringify(there.gaps)}`,
      );
      // (Its wake's word waits out the 20 s since Sporewood's, as the fishing clock carries over.)
      const mmToasts = await toastsSeen(session);
      check(!mmToasts.some((t) => SPORE.test(t)), `Mossmere's toasts: ${mmToasts.join(" | ")}`);
      await session.goHomeAndTally();
      await lakeShows("Mossmere", MOSS, SPORE, MOSS_TAG_PAPER);
      return "pools-2 in Sporewood and mere-2 in Mossmere, each lake's page and tag its own";
    },
  },
  {
    name: "Old Rivals in Sporewood, her eddy in her time: a rival due never comes within 10 m of the evening's eddy from the seedfall's first sigh to the end of her time; it comes there before the seedfall and after her time, and further off in her time",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: (save) => {
      withSporeHunt({ lake: 5, fit: false })(save);
      withRivals({
        sporewood: { active: rivalRecord("pools-1", "Sister Fernclaw", "capshell_crayfish"), landed: [] },
      })(save);
    },
    async run(session) {
      await session.sail();
      await listenForToasts(session);
      // tau: seconds from the seedfall's first sigh (her time runs 0 to 180; null: by day, before the seedfall); off:
      // how far from the eddy the float lands.
      const CASES = [
        { tau: null, off: 0, comes: true },
        { tau: 30, off: 0, comes: false },
        { tau: 165, off: 6, comes: false },
        { tau: 60, off: 24, comes: true },
        { tau: 190, off: 0, comes: true },
      ];
      const hour = (tau) =>
        tau == null ? session.eval(() => window.__gw.debug.setPhase("calm")) : atSeedfall(session, tau);
      const seen = [];
      for (const c of CASES) {
        await hour(c.tau);
        const eddy = await swEddy(session);
        // The float lands `off` metres from the eddy, towards the barge's water (open water), cast from 8 m further.
        const at = await session.eval(
          ([eddy, off]) => {
            const g = window.__gw,
              home = { x: 32, z: 25 },
              d = Math.hypot(home.x - eddy.x, home.z - eddy.z) || 1,
              ux = (home.x - eddy.x) / d,
              uz = (home.z - eddy.z) / d,
              to = { x: eddy.x + ux * off, z: eddy.z + uz * off };
            g.player.teleport({ x: to.x + ux * 8, z: to.z + uz * 8 }, 0);
            return to;
          },
          [eddy, c.off],
        );
        await session.pause(1200);
        // Its gap is set and the hour put back just before the cast, so the clock has not moved on.
        const r = await castForRival(session, at, async () => {
          await rivalGaps(session, { sporewood: 5 });
          await hour(c.tau);
        });
        const dist = Math.hypot(r.bob.x - eddy.x, r.bob.z - eddy.z);
        seen.push(`${c.tau == null ? "by day" : `${c.tau} s`}, ${dist.toFixed(1)} m: ${r.visit ?? "none"}`);
        check(r.place === null, `the float is in a place: ${JSON.stringify(r)}`);
        check(
          c.comes ? r.visit === "pools-1" : r.visit === null && r.gaps.sporewood === 5,
          `${JSON.stringify(c)} at ${dist.toFixed(1)} m from the ${eddy.id} eddy: ${JSON.stringify(r)}`,
        );
      }
      const toasts = await toastsSeen(session);
      check(
        toasts.filter((t) => t === "The spores part over a heavy wake. Sister Fernclaw is still here.")
          .length >= 1,
        `the toasts: ${toasts.join(" | ")}`,
      );
      return seen.join("; ");
    },
  },
  {
    name: "Old Rivals, an old save: a Mossmere rival kept in meta.oldRivals loads unchanged and never shows in Sporewood (not on its Sheet, not at Murk's counter); after a tow and a reload Mossmere's Rivals page shows it as before",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    editSave: (save) => {
      withSporeHunt({ lake: 5, fit: false })(save);
      withRivals({ mossmere: OLD_SAVE_RIVALS })(save);
    },
    async run(session, { fixture }) {
      await session.toHome();
      const loaded = await rivalBooksNow(session);
      check(
        sameJson(loaded.mossmere, fixture.meta.oldRivals) &&
          loaded.sporewood === null &&
          !loaded.lakes.length,
        `after loading: ${JSON.stringify(loaded)}`,
      );
      const sw = await rivalsPage(session),
        swHook = await counterHook(session);
      check(sameJson(sw.lines, ["OLD RIVALS", SW_RIVALS_EMPTY]), `Sporewood's page: ${sw.lines.join(" / ")}`);
      check(!swHook.shown, `Sporewood's counter: ${JSON.stringify(swHook)}`);
      await towKit(session, "mossmere");
      const mm = await rivalsPage(session),
        mmHook = await counterHook(session);
      check(sameJson(mm.lines, OLD_SAVE_PAGE), `Mossmere's page: ${mm.lines.join(" / ")}`);
      check(mmHook.shown && mmHook.paper === MOSS_TAG_PAPER, `Mossmere's counter: ${JSON.stringify(mmHook)}`);
      await reloadToHome(session);
      check(sameJson((await rivalsPage(session)).lines, OLD_SAVE_PAGE), "Mossmere's page after a reload");
      const kept = await rivalBooksNow(session);
      check(
        sameJson(kept.mossmere, fixture.meta.oldRivals) && !kept.lakes.length,
        `after a reload: ${JSON.stringify(kept)}`,
      );
      return `${OLD_SAVE_PAGE.length} lines, as before`;
    },
  },
  {
    name: "Sporewood's list of 12: the Sporebelly Puffer, Plumgill Perch and Hushcap Koi each bite in a niche of their own by the game's own roll, are landed there, show on the lake's page and in its count, and their hints are true",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      // Each one's niche: its hour, its place and its bait or lure, and an hour when it never bites.
      const THREE = {
        sporebelly_puffer: {
          name: "Sporebelly Puffer",
          light: "calm",
          off: "gloomtide",
          place: "lullaby",
          rig: { lure: "seedpod_twirl" },
          hint: "It bites only by day and at dusk, and feeds most in the Lullaby. The Seedpod Twirl suits it best.",
          line: "It bites only by day and at dusk. It feeds at any depth.",
        },
        plumgill_perch: {
          name: "Plumgill Perch",
          light: "dusk",
          off: "calm",
          place: "gill_harp",
          rig: { lure: "spore_moth" },
          hint: "It bites only at dusk and at night, and feeds most at the Gill Harp. The Spore Moth suits it best.",
          line: "It bites only at dusk and at night. It feeds at any depth.",
        },
        hushcap_koi: {
          name: "Hushcap Koi",
          light: "gloomtide",
          off: "calm",
          place: "veilwater",
          rig: { lure: null, bait: "spore_cake" },
          hint: "It bites only at night, and feeds most in the Veilwater. Spore Cake suits it best.",
          line: "It bites only at night. It feeds at any depth.",
        },
      };
      await session.toHome();
      const before = await session.eval(() => window.__gw.progression.loop.listCount("sporewood"));
      check(before.need === 12 && before.have === 2, `Sporewood's list before: ${JSON.stringify(before)}`);
      // Not yet caught, each one's Journal page shows its hint.
      for (const [id, f] of Object.entries(THREE)) {
        await session.eval((id) => window.__gw.ui.openJournal({ zone: "sporewood", sel: id }), id);
        await session.waitFor(`${id}'s page`, 10_000, () => !!document.querySelector(".gw-jr-where"));
        const where = await visibleText(session, ".gw-jr-where");
        check(where === f.hint, `${id}: the Journal says "${where}", expected "${f.hint}"`);
        await backToJetty(session);
      }
      await session.sail();
      await session.eval(() => {
        const g = window.__gw,
          loop = g.progression.loop;
        g.debug.loop.giveClams(5000);
        for (const item of ["place:veilwater", "lure:spore_moth"]) loop.buy(item);
        loop.markLifted("veilwater");
      });
      const seen = [];
      for (const [id, f] of Object.entries(THREE)) {
        // The game's own odds for this rig: at its place in its hour, in open water then, and at its place in
        // an hour it never bites. Then the game's own roll, cast after cast at its place, until it bites.
        const r = await session.eval(
          ([id, f]) => {
            const d = window.__gw.debug,
              loop = window.__gw.progression.loop;
            loop.changeHook(f.rig);
            const share = (light, place) => {
              d.setPhase(light);
              const roll = d.fishPoolRoll(1, { place, bait: f.rig.bait ?? null });
              return {
                place: roll.place,
                p: roll.shares?.[id] ?? 0,
                top: Math.max(...Object.values(roll.shares)),
              };
            };
            const out = {
              home: share(f.light, f.place),
              open: share(f.light, null),
              off: share(f.off, f.place),
            };
            d.setPhase(f.light);
            d.fishSeed(7);
            for (out.casts = 1; out.casts <= 400; out.casts++) {
              const roll = d.fishPoolRoll(1, { place: f.place, bait: f.rig.bait ?? null });
              if (roll.counts[id]) break;
            }
            return out;
          },
          [id, f],
        );
        check(r.home.place === f.place, `${id}: rolled at ${r.home.place}, not ${f.place}`);
        check(
          r.home.p >= 0.15 && r.home.p >= 2 * r.open.p,
          `${id}: share ${r.home.p} at ${f.place}, ${r.open.p} in open water`,
        );
        check(r.off.p === 0, `${id} bites at ${f.place} in the wrong hour: ${r.off.p}`);
        check(r.casts <= 400, `${id} never bit in 400 casts at ${f.place}`);
        await session.catchFish(id);
        seen.push(
          `${id} ${(100 * r.home.p).toFixed(0)}% at ${f.place} (open ${(100 * r.open.p).toFixed(0)}%), cast ${r.casts}`,
        );
      }
      // The lake's page: the three by name, the count of 12, and each one's line now that it is caught.
      const after = await session.eval(() => window.__gw.progression.loop.listCount("sporewood"));
      check(after.need === 12 && after.have === 5, `Sporewood's list after: ${JSON.stringify(after)}`);
      await session.eval(() => window.__gw.ui.openJournal({ zone: "sporewood" }));
      await session.waitFor("the Journal", 10_000, () => !!document.querySelector(".gw-m-catalogue .gw-tab"));
      const tabs = await visibleText(session, ".gw-m-catalogue .gw-tab");
      check(/Sporewood[^|]*5\/12/.test(tabs), `the Journal's tabs: ${tabs}`);
      // The lake's page: its head counts the list, and each fish on the list carries a notch.
      await session.waitFor(
        "the lake's page",
        15_000,
        () => !!document.querySelector(".gw-cat-list .gw-cat-card"),
      );
      const page = await session.eval(() => ({
        count: document.querySelector(".gw-cat-head .gw-cat-count")?.textContent ?? "",
        listed: [...document.querySelectorAll(".gw-cat-list .gw-cat-card")]
          .filter((card) => card.querySelector(".gw-jr-notch"))
          .map((card) => card.querySelector(".gw-cat-name > span")?.textContent ?? ""),
      }));
      check(
        page.listed.length === 12 && /5\D+12/.test(page.count),
        `the lake's page: ${JSON.stringify(page)}`,
      );
      for (const f of Object.values(THREE))
        check(page.listed.includes(f.name), `${f.name} is not on the lake's list: ${page.listed}`);
      await session.eval(() => window.__gw.ui.closeAll());
      for (const [id, f] of Object.entries(THREE)) {
        await session.eval((id) => window.__gw.ui.openJournal({ zone: "sporewood", sel: id }), id);
        await session.waitFor(`${id}'s page`, 10_000, () => !!document.querySelector(".gw-jr-where"));
        const where = await visibleText(session, ".gw-jr-where");
        check(where === f.line, `${id} caught: the Journal says "${where}", expected "${f.line}"`);
        await session.eval(() => window.__gw.ui.closeAll());
      }
      return `${seen.join("; ")}; list ${after.have}/${after.need}`;
    },
  },
  // ---- Sporewood's local kinds and guests (sporewood-plan.md "Fish", step 4b) ---------------------------------
  {
    name: "local kinds in Sporewood: in its one home each takes 1 in 4 of its base fish's bites (the Lantern Fry at night only), every other share is as it is without them, none bites anywhere else, and each keeps its base fish's tags",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      await session.sail({ water: "sporewood" });
      await session.eval(() => {
        const g = window.__gw,
          loop = g.progression.loop;
        g.debug.loop.giveClams(9000);
        for (const item of ["place:veilwater", "place:mothers_cup"]) loop.buy(item);
        loop.markLifted("veilwater");
        loop.markLifted("mothers_cup");
      });
      // The shares here with the local kinds, and with Sporewood's four taken out of the table.
      const roll = (spot) =>
        session.eval(
          ([[, at, light, bait], ids]) => {
            const g = window.__gw,
              d = g.debug,
              kinds = g.data.LOOP.localKinds.kinds,
              loop = g.progression.loop;
            loop.changeHook({ lure: null, bait });
            if (at.x != null) g.player.teleport({ x: at.x, z: at.z }, 0);
            d.setPhase(light);
            const withKinds = d.fishPoolRoll(0, { place: at.place ?? null, bait });
            const kept = Object.fromEntries(ids.map((id) => [id, kinds[id]]));
            for (const id of ids) delete kinds[id];
            const without = d.fishPoolRoll(0, { place: at.place ?? null, bait });
            Object.assign(kinds, kept);
            return { place: withKinds.place, with: withKinds.shares, without: without.shares };
          },
          [spot, Object.keys(SPORE_LOCAL_BASES)],
        );
      const seen = [];
      for (const spot of SPORE_LOCAL_SPOTS) {
        const [name, , , , home] = spot;
        const r = await roll(spot);
        const kinds = Object.keys(SPORE_LOCAL_BASES).filter((id) => r.with?.[id] > 0);
        check(sameJson(kinds, home ? [home] : []), `${name}: local kinds ${JSON.stringify(kinds)}`);
        for (const [id, p] of Object.entries(r.without)) {
          const now = home && id === SPORE_LOCAL_BASES[home] ? r.with[id] + r.with[home] : r.with[id];
          check(near(now, p, 1e-9), `${name}: ${id} has ${now} of the bites, ${p} without the local kinds`);
        }
        if (!home) continue;
        const base = SPORE_LOCAL_BASES[home],
          share = r.with[home] / (r.with[home] + r.with[base]);
        check(near(share, 0.25, 1e-9), `${name}: ${home} takes ${share} of the ${base}'s bites`);
        seen.push(`${home} ${(100 * r.with[home]).toFixed(1)}% at ${r.place}`);
      }
      // The rule: never another lake, place or light; the base fish's tags and baits.
      const rule = await session.eval((bases) => {
        const D = window.__gw.data,
          at = D.localKindAt,
          tags = (id) => ({
            drift: D.rigBiteMult(id, "drift", null, "sporewood"),
            trace: D.leaderTags(id, "brass_trace", "sporewood"),
            snood: D.leaderTags(id, "mossthread_snood", "sporewood"),
            baits: ["spore_cake", "capseed", "amber_larvae", "root_jig", "ember_minnow"].map((b) =>
              D.hookGrade(id, { bait: b, water: "sporewood" }),
            ),
          });
        return {
          places: {
            veilDay: at("netcloud_fry", { water: "sporewood", place: null, area: "deep", light: "calm" }),
            veilNight: at("netcloud_fry", { water: "sporewood", place: "veilwater", light: "gloomtide" }),
            harpOpen: at("falsesmile_barb", {
              water: "sporewood",
              place: null,
              area: "stones",
              light: "calm",
            }),
            lullabyInMossmere: at("capshell_crayfish", {
              water: "mossmere",
              place: "lullaby",
              light: "calm",
            }),
            cup: at("downcast_catfish", { water: "sporewood", place: "mothers_cup", light: "dusk" }),
            cupOther: at("cindertail_catfish", { water: "sporewood", place: "mothers_cup", light: "dusk" }),
          },
          same: Object.entries(bases).every(
            ([id, base]) => JSON.stringify(tags(id)) === JSON.stringify(tags(base)),
          ),
          tags: tags("gillstring_barb"),
        };
      }, SPORE_LOCAL_BASES);
      check(
        sameJson(rule.places, {
          veilDay: null,
          veilNight: "lantern_fry",
          harpOpen: null,
          lullabyInMossmere: null,
          cup: "cupwell_catfish",
          cupOther: null,
        }),
        `the rule: ${JSON.stringify(rule.places)}`,
      );
      check(rule.same, `a local kind's tags differ from its base fish's: ${JSON.stringify(rule.tags)}`);
      // The game's own roll, cast after cast in its home, until it bites; then it is landed there.
      for (const [home, [place, light, bait]] of Object.entries(SPORE_LOCAL_ROLL)) {
        const casts = await session.eval(
          ([home, place, light, bait]) => {
            const d = window.__gw.debug;
            window.__gw.progression.loop.changeHook({ lure: null, bait });
            d.setPhase(light);
            d.fishSeed(41);
            for (let n = 1; n <= 1500; n++) if (d.fishPoolRoll(1, { place, bait })?.counts?.[home]) return n;
            return null;
          },
          [home, place, light, bait],
        );
        check(casts != null, `${home} never bit in 1500 casts at ${place}`);
        await session.catchFish(home, { keep: false });
        seen.push(`${home} cast ${casts}`);
      }
      return seen.join("; ");
    },
  },

  {
    name: "local kinds in Sporewood: catching each changes no list count, catch seal or order; the Journal's Local kinds strip shows it under its caught base fish, a ? until caught, and its entry says its one home; Murk's line at the first one sold",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: withDriftFloat(false),
    timeoutMs: 900_000,
    async run(session) {
      await session.sail({ water: "sporewood" });
      const counts = () =>
        session.eval(() => {
          const loop = window.__gw.progression.loop;
          return {
            list: loop.listCount("sporewood"),
            seals: JSON.stringify(loop.seals()),
            page: loop.catalogue("sporewood").head,
          };
        });
      // The four base fish caught first, so each one's strip shows.
      for (const base of new Set(Object.values(SPORE_LOCAL_BASES)))
        await session.catchFish(base, { keep: false });
      const before = await counts();
      const orders = await session.eval((bases) => {
        const loop = window.__gw.progression.loop,
          fish = (speciesId) => ({ uid: `o-${speciesId}`, speciesId, sizeClass: "keeper", length: 20 });
        const out = {};
        for (const [id, base] of Object.entries(bases)) {
          loop.state().orders.push({ id: `ord-${base}`, speciesId: base, kind: "count", n: 1, have: 0 });
          out[id] = [loop.orderFor(fish(base)), loop.orderFor(fish(id))];
          loop.state().orders.pop();
        }
        return out;
      }, SPORE_LOCAL_BASES);
      for (const [id, [base, kind]] of Object.entries(orders))
        check(base === `ord-${SPORE_LOCAL_BASES[id]}` && kind === null, `orders: ${JSON.stringify(orders)}`);
      // Not yet caught: each a "?" under its base fish, and no name anywhere on the page.
      await session.eval(() => window.__gw.ui.openJournal({ zone: "sporewood" }));
      await session.pause(800);
      const strips = () =>
        session.eval(() =>
          Object.fromEntries(
            [...document.querySelectorAll("[data-loop=locals]")].map((s) => [
              s.dataset.of,
              [...s.querySelectorAll(".gw-cat-local")].map((b) =>
                b.matches("button")
                  ? `${b.dataset.species}:${b.textContent.trim()}:${!!b.querySelector("canvas")}`
                  : `${b.dataset.species}:${b.textContent.trim()}`,
              ),
            ]),
          ),
        );
      const unknown = await strips();
      check(
        Object.entries(SPORE_LOCAL_BASES).every(([id, base]) => sameJson(unknown[base], [`${id}:?`])),
        `the strips before: ${JSON.stringify(unknown)}`,
      );
      const text = await session.eval(() => document.querySelector(".gw-cat-scroll")?.textContent ?? "");
      check(
        !Object.values(SPORE_LOCAL_NAMES).some((n) => text.includes(n)),
        "a local kind is named before it is caught",
      );
      await session.eval(() => window.__gw.ui.closeAll());
      // The first kept, to be sold at the tally; the others let go (the hold is small).
      for (const [k, id] of Object.keys(SPORE_LOCAL_BASES).entries())
        await session.catchFish(id, { keep: k === 0 });
      const after = await counts();
      check(sameJson(after, before), `the counts moved: ${JSON.stringify({ before, after })}`);
      // The tally: Murk's line at the first local kind sold, once.
      await session.goHomeAndTally();
      const said = await session.eval(
        () => window.__gw.progression.loop.state().said?.["at:sporewood:local"],
      );
      check(said === true, "Murk's line for the first local kind sold was not said");
      await session.eval(() => window.__gw.ui.openJournal({ zone: "sporewood" }));
      await session.pause(800);
      const known = await strips();
      check(
        Object.entries(SPORE_LOCAL_BASES).every(([id, base]) =>
          sameJson(known[base], [`${id}:${SPORE_LOCAL_NAMES[id]}:true`]),
        ),
        `the strips after: ${JSON.stringify(known)}`,
      );
      const entries = [];
      for (const id of Object.keys(SPORE_LOCAL_BASES)) {
        await session.eval(
          (id) => document.querySelector(`button.gw-cat-local[data-species=${id}]`).click(),
          id,
        );
        await session.pause(600);
        const entry = await session.eval(() => ({
          name: document.querySelector(".gw-cat-species h3")?.textContent ?? null,
          where: document.querySelector(".gw-cat-species .gw-jr-where")?.textContent ?? null,
        }));
        check(
          entry.name === SPORE_LOCAL_NAMES[id] && entry.where?.startsWith(SPORE_LOCAL_WHERE[id]),
          `${id}'s entry: ${JSON.stringify(entry)}`,
        );
        entries.push(entry.where);
        await session.eval(() => window.__gw.ui.closeAll());
        await session.eval(() => window.__gw.ui.openJournal({ zone: "sporewood" }));
        await session.pause(600);
      }
      return `list ${after.list.have}/${after.list.need} before and after; ${entries.join(" | ")}`;
    },
  },

  {
    name: "Seedfall Silver Dollar: it bites only in the seedfall and her time, along the evening's drift and at its eddy, a Capseed best and Spore Cake too; never out of the drift, before or after, by day, on a lure or in Mossmere; its card says its teeth look like a person's",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: withDriftFloat(false),
    timeoutMs: 600_000,
    async run(session, { page, browser }) {
      await session.sail({ water: "sporewood" });
      await atDusk(session, SEEDFALL.at - 0.5, { evening: 4 });
      const r = await session.eval(
        ([id, sf]) => {
          const g = window.__gw,
            D = g.data,
            d = g.debug,
            loop = g.progression.loop,
            run = g.state.run,
            drift = D.sporeDriftOf(run.evening, "sporewood"),
            mid = drift.pts[Math.floor(drift.pts.length / 2)];
          // Capseeds in the pouch on this trip, as the seedfall gathers them.
          run.bait.capseed = 3;
          const share = (x, z, rig, phase, t) => {
            g.player.teleport({ x, z }, 0);
            loop.changeHook(rig);
            if (run.phase !== phase) d.setPhase(phase);
            run.phaseTime = t;
            const roll = d.fishPoolRoll(0, { bait: rig.bait ?? null });
            return roll?.shares?.[id] ?? 0;
          };
          const capseed = { lure: null, bait: "capseed" },
            cake = { lure: null, bait: "spore_cake" };
          return {
            band: share(mid[0], mid[1], capseed, "dusk", sf.at + 5),
            bandCake: share(mid[0], mid[1], cake, "dusk", sf.at + 5),
            bandLarvae: share(mid[0], mid[1], { lure: null, bait: "amber_larvae" }, "dusk", sf.at + 5),
            night: share(mid[0], mid[1], capseed, "gloomtide", 60),
            eddy: share(drift.eddy.x + 3, drift.eddy.z, capseed, "gloomtide", 60),
            off: share(mid[0] + 14, mid[1] + 14, capseed, "dusk", sf.at + 5),
            before: share(mid[0], mid[1], capseed, "dusk", sf.at - 0.5),
            after: share(mid[0], mid[1], capseed, "gloomtide", sf.at + sf.herTime - sf.dusk + 1),
            day: share(mid[0], mid[1], capseed, "calm", 10),
            // Last, as it puts a lure on.
            bandLure: share(mid[0], mid[1], { lure: "seedpod_twirl" }, "dusk", sf.at + 5),
            onList: loop.listCount("sporewood"),
            rule: D.LOOP.seedfallGuest.sporewood,
            mid,
          };
        },
        [DOLLAR, SEEDFALL],
      );
      const p = r.rule.share;
      check(
        near(r.band, p * 1.5, 1e-9) && near(r.bandCake, p, 1e-9) && near(r.eddy, p * 1.5, 1e-9),
        `its share in the drift and at its eddy: ${JSON.stringify(r)}`,
      );
      check(near(r.night, p * 1.5, 1e-9), `its share in her time after dark: ${JSON.stringify(r)}`);
      check(
        [r.bandLarvae, r.bandLure, r.off, r.before, r.after, r.day].every((x) => x === 0),
        `it bites out of its niche: ${JSON.stringify(r)}`,
      );
      check(r.onList.need === 12, `the lake's list: ${JSON.stringify(r.onList)}`);
      // The game's own roll in the drift on a Capseed, cast after cast, until it bites.
      const casts = await session.eval(
        ([id, mid, sf]) => {
          const g = window.__gw,
            d = g.debug,
            run = g.state.run;
          g.player.teleport({ x: mid[0], z: mid[1] }, 0);
          g.progression.loop.changeHook({ lure: null, bait: "capseed" });
          d.setPhase("dusk");
          run.phaseTime = sf.at + 5;
          d.fishSeed(23);
          for (let n = 1; n <= 200; n++) if (d.fishPoolRoll(1, { bait: "capseed" })?.counts?.[id]) return n;
          return null;
        },
        [DOLLAR, r.mid, SEEDFALL],
      );
      check(casts != null, "the Silver Dollar never bit in 200 casts in the drift on a Capseed");
      // Its card, with its line under the picture, and no line on another fish's card.
      const card = async (id) => {
        await catchCard(session, id, 0);
        const line = await session.eval(() => document.querySelector(".gw-cc-markline")?.textContent ?? null);
        await session.clickButton(/^\d?Keep\b/);
        await session.pause(600);
        await session.closeGuides(6000);
        return line;
      };
      const line = await card(DOLLAR);
      check(line === DOLLAR_LINE, `its card's line: ${line}`);
      const other = await card("netcloud_fry");
      check(other === null, `another fish's card has a line: ${other}`);
      // Mossmere: no Silver Dollar at dusk on the drift's ground.
      const moss = await GameSession.open(browser, {
        page,
        save: JSON.stringify(readFixture("mid-mossmere")),
        debug: true,
        viewport: VIEWPORT,
      });
      try {
        await moss.boot();
        await moss.sail();
        await atDusk(moss, SEEDFALL.at + 5, { evening: 4 });
        const m = await moss.eval((id) => {
          const g = window.__gw;
          return {
            guest: g.data.seedfallGuestsAt(g.data, g.state.run, 37, 9),
            share: g.debug.fishPoolRoll(0, { bait: "mireworm" })?.shares?.[id] ?? 0,
          };
        }, DOLLAR);
        check(m.guest === null && m.share === 0, `a Silver Dollar in Mossmere: ${JSON.stringify(m)}`);
      } finally {
        await moss.close();
      }
      return `${(100 * r.band).toFixed(1)}% on a Capseed and ${(100 * r.bandCake).toFixed(1)}% on Spore Cake in the drift in her time; first bite on cast ${casts}; "${line}"`;
    },
  },

  {
    name: "Seedfall Silver Dollar: it sells, stays off the lake's list and the catch seal, shows in the Journal's guests row with no book, its entry says when it comes, and Murk has a line at its first sale",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: withDriftFloat(false),
    timeoutMs: 600_000,
    async run(session) {
      await session.sail({ water: "sporewood" });
      const before = await session.eval(() => ({
        list: window.__gw.progression.loop.listCount("sporewood"),
        seals: JSON.stringify(window.__gw.progression.loop.seals()),
        price: window.__gw.progression.loop.priceOf({ speciesId: "seedfall_silver_dollar", z: 0 }),
      }));
      check(before.price > 0, `its price: ${before.price}`);
      await session.catchFish(DOLLAR);
      const tally = await session.goHomeAndTally();
      const after = await session.eval(() => ({
        list: window.__gw.progression.loop.listCount("sporewood"),
        seals: JSON.stringify(window.__gw.progression.loop.seals()),
        said: window.__gw.progression.loop.state().said?.["at:sporewood:dollar"] ?? null,
      }));
      check(
        sameJson(after.list, before.list) && after.seals === before.seals,
        `the list or seal moved: ${JSON.stringify({ before, after })}`,
      );
      check(after.said === true, `Murk's line at its first sale: ${JSON.stringify(after)}`);
      await session.eval(() => window.__gw.ui.openJournal({ zone: "sporewood" }));
      await session.pause(900);
      const row = await session.eval(() => {
        const sec = document.querySelector("[data-loop=guests]");
        return sec
          ? [...sec.querySelectorAll(".gw-cat-card")].map((c) => ({
              name: c.querySelector(".gw-cat-name")?.textContent.trim() ?? "",
              book: !!c.querySelector(".gw-cat-note"),
            }))
          : null;
      });
      check(
        row?.length === 1 && row[0].name.includes("Seedfall Silver Dollar") && !row[0].book,
        `the guests row: ${JSON.stringify(row)}`,
      );
      const listed = await session.eval(() =>
        [...document.querySelectorAll(".gw-cat-list .gw-cat-card")].map(
          (c) => c.querySelector(".gw-cat-name")?.textContent ?? "",
        ),
      );
      check(!listed.some((n) => n.includes("Silver Dollar")), `on the lake's list: ${listed}`);
      await session.eval(() => window.__gw.ui.closeAll());
      await session.eval(() =>
        window.__gw.ui.openJournal({ zone: "sporewood", sel: "seedfall_silver_dollar" }),
      );
      await session.waitFor("its page", 10_000, () => !!document.querySelector(".gw-jr-where"));
      const where = await visibleText(session, ".gw-jr-where");
      check(where.startsWith(DOLLAR_WHERE), `its Journal line: ${where}`);
      return `sold for ${before.price} at z 0; tally ${tally.lastTrip?.total}; "${where}"`;
    },
  },

  {
    name: "Sporewood's visitor from Mossmere: the Pond-Keeper's Notebook brings the Candlefin Koi to the lily rafts by day and at dusk, as Mossmere's guests come; never at night, elsewhere or in Mossmere; the Journal and the Odds show it with the book, and its Mossmere record is unchanged",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session, { page, browser }) {
      await session.sail({ water: "sporewood" });
      const r = await session.eval(() => {
        const g = window.__gw,
          D = g.data,
          d = g.debug,
          loop = g.progression.loop,
          koi = (phase, x, z, bait = "spore_cake") => {
            g.player.teleport({ x, z }, 0);
            loop.changeHook({ lure: null, bait });
            d.setPhase(phase);
            const roll = d.fishPoolRoll(0, { bait });
            return { area: roll?.area ?? null, p: roll?.shares?.candlefin_koi ?? 0 };
          };
        const out = { without: koi("calm", -54, 32) };
        loop.state().finds.got.pond_notebook = 1;
        Object.assign(out, {
          day: koi("calm", -54, 32),
          dusk: koi("dusk", -54, 32),
          night: koi("gloomtide", -54, 32),
          open: koi("calm", 20, 30),
          lullaby: koi("calm", -51.5, -35),
          larvae: koi("calm", -54, 32, "amber_larvae"),
          lines: D.lostTackleLines(D, "pond_notebook"),
          rule: D.LOOP.lostTackle.pond_notebook.guest,
          record: (({ zone, guestOf, hint, place, depth }) => ({
            zone,
            guestOf: guestOf ?? null,
            hint,
            place,
            depth,
          }))(D.SPECIES_BY_ID.candlefin_koi),
          find: D.TEXT_LOOP.finds.items.pond_notebook,
        });
        return out;
      });
      const p = r.rule.share;
      check(
        r.without.p === 0 && near(r.day.p, p * 1.5, 1e-9) && near(r.dusk.p, p * 1.5, 1e-9),
        `the koi in the lily rafts: ${JSON.stringify(r)}`,
      );
      check(near(r.larvae.p, p * 0.25, 1e-9), `on Amber Larvae: ${JSON.stringify(r.larvae)}`);
      check(
        r.night.p === 0 && r.open.p === 0 && r.lullaby.p === 0,
        `it bites out of its niche: ${JSON.stringify(r)}`,
      );
      check(sameJson(r.lines, KOI_NOTEBOOK_LINES), `the notebook's lines: ${JSON.stringify(r.lines)}`);
      check(
        sameJson(r.record, KOI_MOSSMERE_RECORD),
        `the Candlefin Koi's own record: ${JSON.stringify(r.record)}`,
      );
      // Caught, it shows in the guests row with the book, and on the Odds with the book.
      await session.eval(() => {
        const g = window.__gw;
        g.player.teleport({ x: -54, z: 32 }, 0);
        g.debug.setPhase("calm");
      });
      await session.catchFish("candlefin_koi");
      await session.goHomeAndTally();
      const said = await session.eval(
        () => window.__gw.progression.loop.state().said?.["at:sporewood:koi"] ?? null,
      );
      check(said === true, "Murk's line at the koi's first sale was not said");
      await session.eval(() => window.__gw.ui.openJournal({ zone: "sporewood" }));
      await session.pause(900);
      const row = await session.eval(() =>
        [...(document.querySelector("[data-loop=guests]")?.querySelectorAll(".gw-cat-card") ?? [])].map(
          (c) =>
            `${c.querySelector(".gw-cat-name")?.textContent.trim()}:${!!c.querySelector(".gw-cat-note")}`,
        ),
      );
      check(sameJson(row, ["Candlefin Koi:true"]), `the guests row: ${JSON.stringify(row)}`);
      await session.eval(() => window.__gw.ui.closeAll());
      // Mossmere with the Pond-Keeper's Notebook: its pads by day are as they are without it.
      const moss = await GameSession.open(browser, {
        page,
        save: JSON.stringify(readFixture("mid-mossmere")),
        debug: true,
        viewport: VIEWPORT,
      });
      let m;
      try {
        await moss.boot();
        await moss.sail();
        m = await moss.eval(() => {
          const g = window.__gw,
            d = g.debug,
            got = g.progression.loop.state().finds.got;
          g.player.teleport({ x: 40, z: 28 }, 0);
          d.setPhase("calm");
          const shares = () => d.fishPoolRoll(0, { bait: "mireworm" })?.shares;
          const without = shares();
          got.pond_notebook = 1;
          const withIt = shares();
          return { without, withIt };
        });
        check(sameJson(m.withIt, m.without), `Mossmere's pads with the notebook: ${JSON.stringify(m)}`);
      } finally {
        await moss.close();
      }
      return `${(100 * r.day.p).toFixed(1)}% on Spore Cake in the lily rafts by day; "${r.lines.join(" ")}"`;
    },
  },

  // ---- Sporewood's third visitor and Root Keel III (parity with Mossmere) ----------------------------------------
  {
    name: "Glassgill Perch: Sporewood's third visitor, Glasswater's, bites only in the Drowned Greenhouse once it is found, by day, best on Amber Larvae, a little on Spore Cake, and every moth take there; never at dusk or at night, elsewhere in Sporewood or in Mossmere; its record stays Glasswater's",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    editSave(save) {
      const loop = save.meta.loop;
      loop.lures = [...new Set([...loop.lures, "spore_moth", "ember_minnow"])];
      loop.bait.sporewood = { ...loop.bait.sporewood, spore_cake: 20, amber_larvae: 20, cut_strip: 20 };
    },
    async run(session, { page, browser }) {
      await session.sail(SLOW_SAIL);
      const r = await session.eval((id) => {
        const g = window.__gw,
          D = g.data,
          d = g.debug,
          loop = g.progression.loop,
          GH = "drowned_greenhouse",
          share = (light, place, rig) => {
            d.setPhase(light);
            if (rig.bait) loop.fit("lure", null), loop.fit("bait", rig.bait);
            else loop.fit("lure", rig.lure);
            if (!place) g.player.teleport({ x: 20, z: 30 }, 0);
            const roll = d.fishPoolRoll(1, { place, bait: rig.bait ?? null });
            return roll.mist ? "mist" : +(roll.shares?.[id] ?? 0).toFixed(4);
          },
          larvae = { lure: null, bait: "amber_larvae" },
          cake = { lure: null, bait: "spore_cake" },
          cut = { lure: null, bait: "cut_strip" },
          moth = { lure: "spore_moth" };
        // Unfound, its water is lost in the mist.
        const out = { unfound: share("calm", GH, larvae) };
        // Found, as sailing in finds it (the chart, the lift and the revealed list).
        const s = loop.state();
        for (const list of [s.maps.places, s.places.revealed]) list.includes(GH) || list.push(GH);
        loop.markLifted(GH);
        Object.assign(out, {
          dayLarvae: share("calm", GH, larvae),
          dayCake: share("calm", GH, cake),
          dayCut: share("calm", GH, cut),
          dayMoth: share("calm", GH, moth),
          duskLarvae: share("dusk", GH, larvae),
          nightLarvae: share("gloomtide", GH, larvae),
          duskMoth: share("dusk", GH, moth),
          lullaby: share("calm", "lullaby", larvae),
          harp: share("calm", "gill_harp", larvae),
          open: share("calm", null, larvae),
          rule: D.LOOP.places[GH].guests?.[id] ?? null,
          guests: D.LOOP.guests.sporewood.slice(),
          record: (({ zone, guestOf, visitor, rarity }) => ({
            zone,
            guestOf: guestOf ?? null,
            visitor: visitor ?? null,
            rarity,
          }))(D.SPECIES_BY_ID[id]),
          list: loop.listCount("sporewood"),
          price: loop.priceOf({ speciesId: id, z: 0 }),
        });
        loop.fit("lure", null), loop.fit("bait", "spore_cake");
        return out;
      }, PERCH);
      check(r.unfound === "mist", `in the unfound Greenhouse: ${JSON.stringify(r)}`);
      check(
        r.dayLarvae >= 0.15 && r.dayLarvae <= 0.35 && r.dayCake > 0 && r.dayCake < 0.03 && r.dayMoth === 1,
        `its niche by day: ${JSON.stringify(r)}`,
      );
      check(r.dayCut > 0 && r.dayCut < r.dayLarvae, `on Cut Strip: ${JSON.stringify(r)}`);
      check(
        [r.duskLarvae, r.nightLarvae, r.duskMoth, r.lullaby, r.harp, r.open].every((x) => x === 0),
        `it bites out of its niche: ${JSON.stringify(r)}`,
      );
      check(
        sameJson(r.rule, { lights: ["day"], weight: 0.7 }) && r.guests.includes(PERCH),
        `its rule: ${JSON.stringify(r)}`,
      );
      check(sameJson(r.record, PERCH_RECORD), `its own record: ${JSON.stringify(r.record)}`);
      check(r.list.need === 12 && r.price > 0, `the lake's list or its price: ${JSON.stringify(r)}`);
      // The game's own roll by day in the Greenhouse on Amber Larvae, cast after cast, until it bites.
      const casts = await session.eval((id) => {
        const g = window.__gw,
          d = g.debug;
        g.progression.loop.fit("bait", "amber_larvae");
        d.setPhase("calm");
        d.fishSeed(31);
        for (let n = 1; n <= 200; n++)
          if (d.fishPoolRoll(1, { place: "drowned_greenhouse", bait: "amber_larvae" })?.counts?.[id])
            return n;
        return null;
      }, PERCH);
      check(casts != null, "the Glassgill Perch never bit in 200 casts in the Greenhouse on Amber Larvae");
      // Mossmere: no place there has a guest of this kind, and no Glassgill Perch bites by day on worms anywhere.
      const moss = await GameSession.open(browser, {
        page,
        save: JSON.stringify(readFixture("legend-sold")),
        debug: true,
        viewport: VIEWPORT,
      });
      let m;
      try {
        await moss.boot();
        await moss.sail();
        m = await moss.eval((id) => {
          const g = window.__gw,
            d = g.debug,
            L = g.data.LOOP,
            out = {
              guests: Object.keys(L.places).filter(
                (p) => L.places[p].water === "mossmere" && L.places[p].guests,
              ),
            };
          d.setPhase("calm");
          for (const place of [null, "lily_maze", "under_the_span", "veilback_brook"]) {
            if (!place) g.player.teleport({ x: 20, z: 30 }, 0);
            const roll = d.fishPoolRoll(0, { place, bait: "mireworm" });
            out[place || "open"] = roll?.mist ? "mist" : (roll?.shares?.[id] ?? 0);
          }
          return out;
        }, PERCH);
        check(
          !m.guests.length &&
            ["open", "lily_maze", "under_the_span", "veilback_brook"].every(
              (k) => m[k] === 0 || m[k] === "mist",
            ),
          `a Glassgill Perch in Mossmere: ${JSON.stringify(m)}`,
        );
      } finally {
        await moss.close();
      }
      return `by day in the Greenhouse ${(100 * r.dayLarvae).toFixed(1)}% on Amber Larvae, ${(100 * r.dayCake).toFixed(1)}% on Spore Cake, ${(100 * r.dayCut).toFixed(1)}% on Cut Strip, every Spore Moth take; first bite on cast ${casts}; sells for ${r.price} at z 0; none at dusk, at night, elsewhere or in Mossmere`;
    },
  },
  {
    name: "Glassgill Perch: caught, it sells, stays off the lake's list and the catch seal, shows in Sporewood's guests row with no book, its Journal entry says where and when it comes, its card draws it as glass, the field guide has its entry and portrait, and Murk has a line at its first sale",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    editSave(save) {
      const loop = save.meta.loop;
      for (const list of [loop.maps.places, loop.lifted, loop.places.revealed])
        list.includes("drowned_greenhouse") || list.push("drowned_greenhouse");
    },
    async run(session) {
      await session.toHome();
      const before = await session.eval(() => ({
        list: window.__gw.progression.loop.listCount("sporewood"),
        seals: JSON.stringify(window.__gw.progression.loop.seals()),
      }));
      await session.sail(SLOW_SAIL);
      await session.eval(() => {
        const g = window.__gw;
        g.player.teleport({ x: 52, z: -25 }, 0);
        g.debug.setPhase("calm");
      });
      // Its price on Sporewood's water, as the catch card and the tally pay it.
      const price = await session.eval(
        (id) => window.__gw.progression.loop.priceOf({ speciesId: id, z: 0 }),
        PERCH,
      );
      // Its catch card: its name and its ink drawing, drawn from its record's glass skin (spine, ribs, gills).
      await session.eval((id) => window.__gw.debug.instantCatch(id, { z: 0 }), PERCH);
      await session.waitFor("its catch card", 30_000, () => !!document.querySelector(".gw-cc-keep"));
      await session.pause(1200);
      const card = await session.eval((id) => {
        const modal = document.querySelector(".gw-modal.gw-in");
        return {
          text: modal?.textContent.replace(/\s+/g, " ") ?? "",
          art: [...(modal?.querySelectorAll("canvas.gw-fish-ink") ?? [])].some((c) => c.width > 0),
          skin: window.__gw.data.SPECIES_BY_ID[id].model?.skin ?? null,
        };
      }, PERCH);
      check(
        card.text.includes("Glassgill Perch") && card.art && card.skin === "glass",
        `its card: ${JSON.stringify(card).slice(0, 300)}`,
      );
      await session.clickButton(/^\d?Keep\b/);
      await session.pause(600);
      await session.closeGuides(4000);
      const tally = await session.goHomeAndTally();
      const after = await session.eval(() => ({
        list: window.__gw.progression.loop.listCount("sporewood"),
        seals: JSON.stringify(window.__gw.progression.loop.seals()),
        said: window.__gw.progression.loop.state().said?.["at:sporewood:perch"] ?? null,
        line: window.__gw.data.TEXT_LOOP.murk.at.sporewood.perch,
      }));
      check(
        tally.lastTrip?.total === price && price > 1,
        `its price: ${price}, the tally ${tally.lastTrip?.total}`,
      );
      check(
        sameJson(after.list, before.list) && after.seals === before.seals,
        `the list or seal moved: ${JSON.stringify({ before, after })}`,
      );
      check(
        after.said === true && after.line === MURK_PERCH,
        `Murk's line at its first sale: ${JSON.stringify(after)}`,
      );
      await session.closeGuides(4000);
      await backToJetty(session);
      await session.eval(() => window.__gw.ui.openJournal({ zone: "sporewood" }));
      await session.pause(900);
      const row = await session.eval(() =>
        [...(document.querySelector("[data-loop=guests]")?.querySelectorAll(".gw-cat-card") ?? [])].map(
          (c) =>
            `${c.querySelector(".gw-cat-name")?.textContent.trim()}:${!!c.querySelector(".gw-cat-note")}`,
        ),
      );
      check(sameJson(row, ["Glassgill Perch:false"]), `the guests row: ${JSON.stringify(row)}`);
      const listed = await session.eval(() =>
        [...document.querySelectorAll(".gw-cat-list .gw-cat-card")].map(
          (c) => c.querySelector(".gw-cat-name")?.textContent ?? "",
        ),
      );
      check(!listed.some((n) => n.includes("Glassgill")), `on the lake's list: ${listed}`);
      await session.eval(() => window.__gw.ui.closeAll());
      await session.eval((id) => window.__gw.ui.openJournal({ zone: "sporewood", sel: id }), PERCH);
      await session.waitFor("its page", 10_000, () => !!document.querySelector(".gw-jr-where"));
      const where = await visibleText(session, ".gw-jr-where");
      const lore = await visibleText(session, ".gw-modal.gw-in .gw-lore");
      check(where.startsWith(PERCH_WHERE) && lore === PERCH_LORE, `its Journal page: "${where}" "${lore}"`);
      await backToJetty(session);
      // The field guide (the page the Journal opens): its entry, with its lore and portrait, and its 3D model.
      const guide = await session.eval(
        ([id, lore]) => {
          const html = JSON.parse(document.getElementById("gw-spore-guide-template").textContent);
          const at = html.indexOf(`{"id": "${id}"`),
            entry = at < 0 ? "" : html.slice(at, html.indexOf("}", at) + 1);
          return {
            entry: entry.slice(0, 160),
            lore: entry.includes(`"lore": "${lore}"`),
            portrait: /"portrait": "data:image\/webp;base64,[A-Za-z0-9+/=]{2000,}"/.test(entry),
            model: html.includes(`${id}:{form:'perch'`),
          };
        },
        [PERCH, PERCH_LORE],
      );
      check(guide.lore && guide.portrait && guide.model, `its field guide entry: ${JSON.stringify(guide)}`);
      return `sold for ${price} at z 0, as the tally paid; list ${after.list.have}/${after.list.need} as before; guests row ${row}; "${where}"; card, Murk, field guide`;
    },
  },
  {
    name: "Root Keel III: in Sporewood, once Root Keel II is owned, Murk's Raft shelf offers Root Keel III at 6,500; bought, it is fitted, the raft draws more on its keel at once and after a reload, and its pull on bigger fish is Keel III's in Mossmere, whose own shelf is as before",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session, { page, browser }) {
      await session.toHome();
      const look = (want) =>
        session.eval(async (want) => {
          const g = window.__gw;
          let l = null;
          for (let t = 0; t < 30; t++) {
            l = g.actors.raftGear.debug();
            if (l.keel === want) break;
            await new Promise((done) => setTimeout(done, 100));
          }
          return l;
        }, want);
      const keelShelf = () =>
        session.eval(() =>
          window.__gw.progression.loop
            .shelf()
            .tabs.flatMap((t) => t.items || [])
            .filter((i) => i.slot === "keel")
            .map((i) => ({ id: i.id, name: i.name, price: i.price, bought: i.bought })),
        );
      const keelBuff = (s) =>
        s.eval(() => {
          const b = window.__gw.progression.loop
            .sheet({})
            .buffs?.find((x) => x.source?.kind === "raft" && x.source?.id === "keel");
          return b ? { level: b.source.level, value: b.effect?.value ?? null } : null;
        });
      const shelf0 = await keelShelf();
      await buyAtHome(session, ["keel:1", "keel:2"]);
      // Murk's shelf shows what was bought until the next visit, as in Mossmere: come back to see the next step.
      await reloadToHome(session);
      const two = await look(2);
      const shelf2 = await keelShelf();
      check(
        sameJson(shelf2, [{ id: "keel:3", name: "Root Keel III", price: ROOT_KEEL_III, bought: false }]),
        `the shelf after Root Keel II: ${JSON.stringify({ shelf0, shelf2 })}`,
      );
      const buff2 = await keelBuff(session);
      const bought = await session.eval((price) => {
        const loop = window.__gw.progression.loop;
        window.__gw.debug.loop.giveClams(price);
        const before = loop.state().clams;
        const ok = loop.buy("keel:3")?.ok === true;
        return { ok, paid: before - loop.state().clams, keel: loop.state().raft.keel };
      }, ROOT_KEEL_III);
      check(
        bought.ok && bought.paid === ROOT_KEEL_III && bought.keel === 3,
        `buying it: ${JSON.stringify(bought)}`,
      );
      const three = await look(3);
      check(three.keel === 3 && three.parts > two.parts, `the raft draws ${JSON.stringify({ two, three })}`);
      const shelf3 = await keelShelf();
      check(
        sameJson(shelf3, [{ id: "keel:3", name: "Root Keel III", price: ROOT_KEEL_III, bought: true }]),
        `the shelf once bought: ${JSON.stringify(shelf3)}`,
      );
      const buff3 = await keelBuff(session);
      await reloadToHome(session);
      const kept = await look(3);
      check(
        kept.keel === 3 && kept.parts === three.parts,
        `after a reload the raft draws ${JSON.stringify(kept)}`,
      );
      // Mossmere with Keel III (written into the save, as its fourth-tier shelf never offers it): the same pull.
      const save = readFixture("legend-sold");
      save.meta.loop.raft = { ...(save.meta.loop.raft || {}), keel: 3 };
      const moss = await GameSession.open(browser, {
        page,
        save: JSON.stringify(save),
        debug: true,
        viewport: VIEWPORT,
      });
      let mb, mshelf;
      try {
        await moss.boot();
        await moss.toHome();
        mb = await keelBuff(moss);
        mshelf = await moss.eval(() =>
          window.__gw.progression.loop
            .shelf()
            .tabs.flatMap((t) => t.items || [])
            .filter((i) => i.slot === "keel")
            .map((i) => ({ id: i.id, name: i.name, price: i.price, bought: i.bought })),
        );
      } finally {
        await moss.close();
      }
      check(
        buff3?.level === 3 &&
          mb?.level === 3 &&
          near(buff3.value, mb.value, 1e-9) &&
          buff3.value > buff2.value,
        `the keel's pull: Sporewood ${JSON.stringify({ buff2, buff3 })}, Mossmere ${JSON.stringify(mb)}`,
      );
      check(
        sameJson(mshelf, [{ id: "keel:3", name: "Keel III", price: 6000, bought: true }]) ||
          !mshelf.some((i) => i.id === "keel:3" && !i.bought),
        `Mossmere's keel shelf: ${JSON.stringify(mshelf)}`,
      );
      return `shelf ${JSON.stringify(shelf0)} -> Root Keel III at ${ROOT_KEEL_III}; keel parts ${two.parts} -> ${three.parts} tris, kept after a reload; pull ${buff2.value} -> ${buff3.value}, Mossmere's Keel III ${mb.value}; Mossmere's shelf ${JSON.stringify(mshelf)}`;
    },
  },
  {
    name: "Sporewood's economy: every Sporewood price is its Mossmere counterpart's times its own multiplier in economy.prices, at a shopkeeper's amount; the table averages 1.1 within 5%, each item is within 0.85 to 1.4, steps keep their order, the hunt's path is about 1.1 times Mossmere's, and nothing is at exactly 1.1 or ends as 1.1 times would; the home's goods cost the same in both lakes; the treasures vary by grade and the bounty is 1,000; a seeded run's sale is the same fish's Mossmere value times Sporewood's fish factor, as its tally pays, and no fish in both lakes sells at 1.1 times its twin; an old save keeps its clams and what it bought",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    // An old save that bought in Sporewood at the old prices (written into the save) and holds more clams than its
    // next steps now cost.
    editSave: (save) => {
      const l = save.meta.loop;
      Object.assign(l, {
        clams: 4321,
        tackle: { rod: 1, line: 2, reel: 0 },
        holdSlots: 5,
        raft: { oars: 1, keel: 2, lantern: 0 },
        lures: [...(l.lures || []), "spore_moth"],
        parts: [...(l.parts || ["cork_float"]), "burl_hook"],
      });
    },
    async run(session) {
      await session.toHome();
      const old = await session.eval(() => {
        const st = window.__gw.progression.loop.state();
        return JSON.parse(
          JSON.stringify({
            clams: st.clams,
            tackle: st.tackle,
            holdSlots: st.holdSlots,
            raft: st.raft,
            moth: st.lures.includes("spore_moth"),
            hook: st.parts.includes("burl_hook"),
          }),
        );
      });
      check(
        old.clams === 4321 &&
          old.tackle.rod === 1 &&
          old.tackle.line === 2 &&
          old.holdSlots === 5 &&
          old.raft.oars === 1 &&
          old.raft.keel === 2 &&
          old.moth &&
          old.hook,
        `the old save as loaded: ${JSON.stringify(old)}`,
      );
      // Every price Murk's shelf there would ask, each part's steps in turn (each level owned in turn, every lake
      // part shelved, no lure or part owned), with the kit put back as it was.
      const ladder = () =>
        session.eval(() => {
          const g = window.__gw,
            loop = g.progression.loop,
            st = loop.state(),
            L = g.data.LOOP,
            keep = JSON.stringify({
              tackle: st.tackle,
              raft: st.raft,
              holdSlots: st.holdSlots,
              lures: st.lures,
              parts: st.parts,
              arrivals: st.arrivals ?? null,
            }),
            out = {};
          const read = () => {
            for (const t of loop.shelf().tabs)
              for (const i of t.items || [])
                if (!i.bought && i.price != null && !(i.id in out)) out[i.id] = i.price;
          };
          st.arrivals ||= {};
          st.arrivals.shelved = Object.keys(L.rig.parts).filter((id) => L.rig.parts[id].price > 0);
          st.lures = st.lures.filter((id) => L.lures[id]?.start);
          st.parts = st.parts.filter((id) => !(L.rig.parts[id]?.price > 0));
          read();
          for (const slot of ["rod", "line", "reel"])
            for (let k = 0; k < 3; k++) (st.tackle[slot] = k), read();
          for (let n = 3; n < 8; n++) (st.holdSlots = n), read();
          for (const part of ["oars", "keel", "lantern"])
            for (let k = 0; k < 3; k++) (st.raft = { ...st.raft, [part]: k }), read();
          const was = JSON.parse(keep);
          Object.assign(st, {
            tackle: was.tackle,
            raft: was.raft,
            holdSlots: was.holdSlots,
            lures: was.lures,
            parts: was.parts,
          });
          if (was.arrivals) st.arrivals = was.arrivals;
          return { lake: st.barge.water, prices: out };
        });
      const there = await ladder();
      await towKit(session, "mossmere");
      const home = await ladder();
      check(there.lake === "sporewood" && home.lake === "mossmere", `the lakes: ${there.lake}, ${home.lake}`);
      // A counterpart Mossmere's shelf never offers (its creels stop at 6, its Keel III waits for a fourth water
      // and its Bell Pool is found, never sold) is its own price in Mossmere's tables at the cost factor.
      const data = await session.eval(() => {
        const L = window.__gw.data.LOOP;
        return {
          "hold:7": L.hold.ladder.find((c) => c.slots === 7).price * L.cost.factor,
          "keel:3": L.raft.keel.prices[2] * L.cost.factor,
          crown: L.waters.mossmere.prices.crown * L.cost.factor,
        };
      });
      const moss = (id) => home.prices[id] ?? data[id];
      const econ = await session.eval(() =>
        JSON.parse(JSON.stringify(window.__gw.data.LOOP.waters.sporewood.economy)),
      );
      const table = econ.prices || {};
      const rows = SPORE_COUNTERPARTS.map(([spore, mossId]) => {
        const s = there.prices[spore],
          m = mossId === "crown" ? data.crown : moss(mossId);
        return { spore, moss: mossId, s, m, k: s / m, x: table[spore] };
      });
      // Each shelf price is its counterpart's times its own multiplier, at a shopkeeper's amount.
      const unpriced = rows.filter((r) => !(r.s > 0 && r.m > 0 && r.x > 0 && r.s === SHOP_AMOUNT(r.m * r.x)));
      check(!unpriced.length, `not its counterpart's times its own multiplier: ${JSON.stringify(unpriced)}`);
      check(
        rows.every((r) => r.s === SHOP_AMOUNT(r.s)),
        `not a shopkeeper's amount: ${JSON.stringify(rows.filter((r) => r.s !== SHOP_AMOUNT(r.s)))}`,
      );
      // Nothing Sporewood sells is left out of the table.
      const unpaired = Object.keys(there.prices).filter(
        (id) => !id.startsWith("home:") && !rows.some((r) => r.spore === id),
      );
      const homeGoods = (p) =>
        Object.entries(p).filter(([id]) => /^(orders|baitBed|wall|lights|look):/.test(id));
      check(
        unpaired.every((id) => homeGoods(there.prices).some(([h]) => h === id)),
        `Sporewood sells with no counterpart: ${unpaired.join(", ")}`,
      );
      check(
        sameJson(
          homeGoods(there.prices),
          homeGoods(home.prices).filter(([id]) => id in there.prices),
        ),
        `the home's goods: ${JSON.stringify(homeGoods(there.prices))} vs ${JSON.stringify(homeGoods(home.prices))}`,
      );
      // Treasure finds, by grade, and the bounty.
      const money = await session.eval(() => {
        const D = window.__gw.data,
          L = D.LOOP,
          finds = L.finds.items.filter((f) => f.kind === "treasure");
        return {
          finds: finds.map((f) => ({
            id: f.id,
            water: f.water,
            grade: f.grade,
            clams: D.findClams(D, f.id),
          })),
          bounty: [L.hunts.sporewood.bounty, L.hunts.mossmere.bounty],
        };
      });
      const byGrade = (water) =>
        Object.fromEntries(money.finds.filter((f) => f.water === water).map((f) => [f.grade, f.clams]));
      const mossFinds = byGrade("mossmere");
      const sporeFinds = money.finds.filter((f) => f.water === "sporewood");
      const grades = SPORE_GRADES.filter((g) => g in byGrade("sporewood"));
      const valued = [
        ...rows.map((r) => ({ id: r.spore, s: r.s, m: r.m, x: r.x })),
        ...grades.map((g) => ({
          id: `treasure:${g}`,
          s: byGrade("sporewood")[g],
          m: mossFinds[g],
          x: table[`treasure:${g}`],
        })),
        { id: "bounty", s: money.bounty[0], m: money.bounty[1], x: table.bounty },
      ];
      check(
        sporeFinds.length >= 5 &&
          grades.length === SPORE_GRADES.length &&
          sporeFinds.every(
            (f) =>
              mossFinds[f.grade] > 0 &&
              f.clams === SHOP_AMOUNT(mossFinds[f.grade] * table[`treasure:${f.grade}`]),
          ),
        `Sporewood's treasures against Mossmere's of their grade: ${JSON.stringify({ sporeFinds, mossFinds })}`,
      );
      check(sameJson(money.bounty, [1000, 900]), `the bounties: ${JSON.stringify(money.bounty)}`);
      // The table: one multiplier for each thing Sporewood prices, averaging the lake's scale within 5%, each from
      // 0.85 to 1.4 (and the price it gives too).
      const ks = Object.values(table);
      const mean = ks.reduce((a, b) => a + b, 0) / ks.length;
      check(
        valued.every((v) => v.x > 0) && ks.length === valued.length,
        `the table's items: ${JSON.stringify(Object.keys(table))} vs ${JSON.stringify(valued.map((v) => v.id))}`,
      );
      check(Math.abs(mean / econ.scale - 1) <= 0.05, `the table's average ${mean} against ${econ.scale}`);
      const outside = valued.filter(
        (v) => !(v.x >= 0.85 && v.x <= 1.4 && v.s / v.m >= 0.85 && v.s / v.m <= 1.4),
      );
      check(!outside.length, `outside 0.85 to 1.4: ${JSON.stringify(outside)}`);
      // No price is 1.1 times its counterpart, or ends as 1.1 times it would (110, 660, 44, 66, 990).
      const tenth = valued.filter((v) => {
        const t = Math.round(v.m * 1.1);
        return v.s * 10 === v.m * 11 || (t % 100 !== 0 && v.s % 100 === t % 100);
      });
      check(!tenth.length, `at 1.1 times, or ending as it: ${JSON.stringify(tenth)}`);
      // Each part's steps keep their order, and so do the lures, as Mossmere's, and the treasure grades.
      const p = there.prices;
      const steps = [
        ["rod:1", "rod:2"],
        ["line:1", "line:2"],
        ["reel:1", "reel:2"],
        ["hold:4", "hold:5", "hold:6", "hold:7"],
        ["oars:1", "oars:2"],
        ["keel:1", "keel:2", "keel:3"],
        ["lantern:1", "lantern:2"],
        ["lure:spore_moth", "lure:ember_minnow", "lure:root_jig", "lure:sporelamp_fly"],
      ].map((ids) => ids.map((id) => p[id]));
      steps.push(SPORE_GRADES.map((g) => byGrade("sporewood")[g]));
      check(
        steps.every((a) => a.every((v, i) => v > 0 && (i === 0 || v > a[i - 1]))),
        `the steps' order: ${JSON.stringify(steps)}`,
      );
      // The hunt's path (the Burl Hook, both leaders, the Mothsilk) at about 1.1 times Mossmere's (the Turnback Hook,
      // Pike Wire, Chafe Gut, the Waxed Silk), within 5%.
      const path = (ids, prices) => ids.reduce((a, id) => a + prices[id], 0);
      const huntPath = [
        path(["part:burl_hook", "part:brass_trace", "part:mossthread_snood", "line:2"], there.prices),
        path(["part:turnback_hook", "part:pike_wire", "part:chafe_gut", "line:2"], home.prices),
      ];
      check(
        Math.abs(huntPath[0] / huntPath[1] / econ.scale - 1) <= 0.05,
        `the hunt's path: ${JSON.stringify(huntPath)}`,
      );
      // A seeded run in Sporewood: the game's own bites at the Lullaby on Spore Cake, each struck at the game's own
      // size; each sells for the same fish's Mossmere value (Mossmere's tier) times Sporewood's fish factor.
      await towKit(session, "sporewood");
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      const run = await session.eval((n) => {
        const g = window.__gw,
          d = g.debug,
          loop = g.progression.loop,
          D = g.data,
          at = d.loop.at("lullaby"),
          out = [];
        d.setPhase("calm");
        d.fishSeed(20261128);
        g.player.teleport({ x: at.x, z: at.z + 6 }, 0);
        loop.fit("lure", null), loop.fit("bait", "spore_cake");
        for (let k = 0; k < n && out.length < 12; k++) {
          if (g.fishing.state !== "idle") g.fishing.cancel("home");
          if (g.state.run.bait) g.state.run.bait.spore_cake = 20;
          d.castAt(at.x, at.z, 0.6);
          d.forceBite({ natural: true });
          const sp = d.fishing().species;
          if (!sp || !d.fishHook(sp)) continue;
          const z = d.fishing().z,
            rec = D.SPECIES_BY_ID[sp];
          out.push({
            sp,
            z,
            sale: loop.priceOf({ speciesId: sp, z }),
            mossmere: D.fishClams(rec, z, { zone: "mossmere" }),
          });
        }
        if (g.fishing.state !== "idle") g.fishing.cancel("home");
        return out;
      }, 60);
      const factor = SPORE_FISH_VS_MOSSMERE;
      const wrong = run.filter((f) => Math.abs(f.sale - factor * f.mossmere) > factor + 1);
      check(
        run.length >= 6 && !wrong.length,
        `the seeded run: ${JSON.stringify(wrong.length ? wrong : run)}`,
      );
      // Their order is kept: a dearer fish in Mossmere is never cheaper here.
      check(
        run.every((a) => run.every((b) => !(a.mossmere > b.mossmere + 1 && a.sale < b.sale))),
        `the fish's order: ${JSON.stringify(run)}`,
      );
      // A fish in both lakes (a guest in one, at home in the other) never sells at exactly 1.1 times its twin.
      const twins = await session.eval((ids) => {
        const D = window.__gw.data;
        return ids.map((id) => {
          const rec = D.SPECIES_BY_ID[id];
          return {
            id,
            zone: rec?.zone,
            sales: [-1, -0.5, 0, 0.5, 1, 1.5, 2].map((z) => [
              D.fishClams(rec, z, { zone: "sporewood" }),
              D.fishClams(rec, z, { zone: "mossmere" }),
            ]),
          };
        });
      }, SPORE_TWINS);
      check(
        twins.every((t) => t.sales.every(([s, m]) => s > 0 && m > 0 && s * 10 !== m * 11)),
        `the twins: ${JSON.stringify(twins)}`,
      );
      const twinK = twins.flatMap((t) => t.sales.filter(([, m]) => m >= 10).map(([s, m]) => s / m));
      // The tally pays what the card says: two of the run's kinds, kept and sold.
      const kinds = [...new Set(run.map((f) => f.sp))].slice(0, 2);
      for (const id of kinds) await session.catchFish(id);
      const creel = await session.eval(() =>
        window.__gw.state.run.creel.map((c) => ({ sp: c.speciesId, clams: c.clams, z: c.z })),
      );
      const priced = await session.eval(
        (creel) => creel.map((c) => window.__gw.progression.loop.priceOf({ speciesId: c.sp, z: c.z })),
        creel,
      );
      await session.goHomeAndTally();
      const trip = await session.eval(() => window.__gw.progression.loop.state().lastTrip);
      const total = priced.reduce((a, b) => a + b, 0);
      check(
        trip?.total === total && total > 0,
        `the tally ${trip?.total}, the fish ${JSON.stringify(creel)}`,
      );
      return `old save kept 4321 clams and its buys; ${rows.length} shelf prices at ${Math.min(...rows.map((r) => r.k)).toFixed(3)} to ${Math.max(...rows.map((r) => r.k)).toFixed(3)} of Mossmere's, the table's ${ks.length} averaging ${mean.toFixed(3)}; the hunt's path ${huntPath[0]} against ${huntPath[1]}; treasures ${grades.map((g) => byGrade("sporewood")[g]).join(", ")}; bounty ${money.bounty[0]}; ${run.length} seeded fish at ${factor.toFixed(3)} of their Mossmere value; twins at ${Math.min(...twinK).toFixed(2)} to ${Math.max(...twinK).toFixed(2)}; tally ${trip.total}`;
    },
  },
  {
    name: "Sporewood's new fish: old saves load unchanged: the lake lists, the Journal, the finds and the kit are as they were, and no new fish is in them",
    fixture: "sporewood-crossed",
    debug: true,
    async run(session, { fixture, page, browser }) {
      const seen = [];
      for (const name of ["sporewood-crossed", "legend-sold", "mid-mossmere"]) {
        const save = name === "sporewood-crossed" ? fixture : readFixture(name);
        const s =
          name === "sporewood-crossed"
            ? session
            : await GameSession.open(browser, {
                page,
                save: JSON.stringify(save),
                debug: true,
                viewport: VIEWPORT,
              });
        try {
          if (s !== session) await s.boot();
          await s.toHome();
          const now = await s.eval(() => {
            const g = window.__gw,
              loop = g.progression.loop;
            return {
              journal: Object.keys(g.state.meta.journal).sort(),
              finds: JSON.stringify(g.state.meta.loop.finds.got),
              clams: loop.state().clams,
              lists: ["mossmere", "sporewood"].map((w) => loop.listCount(w)),
            };
          });
          check(
            sameJson(now.journal, Object.keys(save.meta.journal).sort()),
            `${name}: the Journal is not the save's: ${JSON.stringify(now.journal)}`,
          );
          check(
            now.finds === JSON.stringify(save.meta.loop.finds?.got ?? {}) &&
              now.clams === save.meta.loop.clams,
            `${name}: the finds or clams moved: ${JSON.stringify(now)}`,
          );
          check(
            now.lists[1].need === 12 && now.lists[0].need === 12,
            `${name}: a lake list's length moved: ${JSON.stringify(now.lists)}`,
          );
          await s.collectGameErrors();
          check(!s.errors.length, `${name}: errors: ${s.errors.join("; ")}`);
          seen.push(`${name} ${now.lists.map((l) => `${l.have}/${l.need}`).join(" ")}`);
        } finally {
          if (s !== session) await s.close();
        }
      }
      return seen.join("; ");
    },
  },

  {
    name: "Drowned Greenhouse: an old save loads it unfound, with no name on the chart, no Odds row, nothing in the Journal and its mist standing; sailing into it finds it with its title and the mist lifting; then it is on the chart, the Odds sheet and the Journal's lake page with its line, and kept after a save and reload; its lamp is lit from evening 2 at dusk and after",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    async run(session) {
      const GH = "drowned_greenhouse";
      // Where it shows at home: the chart's places, the Odds page's places, the Journal's lake page (its group and
      // its fish's card).
      const shown = async () => {
        const chart = await chartPlaces(session);
        const r = await session.eval((GH) => {
          const loop = window.__gw.progression.loop;
          return {
            owned: loop.state().maps.places.includes(GH),
            lifted: loop.lifted().includes(GH),
            odds: loop.sheet({}).picks.choices.map((c) => c.id),
          };
        }, GH);
        await session.eval(() => window.__gw.ui.openJournal({ zone: "sporewood" }));
        await session.waitFor(
          "the lake's page",
          15_000,
          () => !!document.querySelector(".gw-cat-list .gw-cat-card"),
        );
        const journal = await session.eval((GH) => {
          const group = document.querySelector(`.gw-cat-group[data-place="${GH}"]`);
          return {
            group: !!group,
            name: group?.querySelector(".gw-cat-gh b")?.textContent ?? null,
            line: group?.querySelector(".gw-cat-pline")?.textContent ?? null,
            piranha: !!document.querySelector('[data-species="razorpane_piranha"]'),
            piranhaInGroup: !!group?.querySelector('[data-species="razorpane_piranha"]'),
            words: /Drowned Greenhouse|Razorpane/.test(
              document.querySelector(".gw-modal.gw-in")?.textContent ?? "",
            ),
          };
        }, GH);
        await backToJetty(session);
        return { ...r, chart: chart.includes(GH), journal };
      };
      await session.toHome();
      const before = await shown();
      check(
        !before.owned &&
          !before.chart &&
          !before.odds.includes(GH) &&
          !before.journal.group &&
          !before.journal.piranha &&
          !before.journal.words,
        `unfound, it shows: ${JSON.stringify(before)}`,
      );
      await session.sail(SLOW_SAIL);
      await session.eval(() => {
        window.__lifts = [];
        window.__gw.bus.on("place:lift", (e) => window.__lifts.push(`${e.placeId}:${e.phase}:${e.name}`));
      });
      // Its lamp: lit on evening 2 and after, at dusk and at night; dark by day and on evening 1.
      const lamp = await session.eval(() => {
        const g = window.__gw,
          run = g.state.run,
          lantern = g.render.scene.getObjectByName("greenhouseLamp"),
          lit = () => g.data.greenhouseLampLit(g),
          out = { evening: run.evening };
        g.debug.setPhase("calm");
        out.day = lit();
        g.debug.setPhase("dusk");
        out.dusk = lit();
        g.debug.setPhase("gloomtide");
        out.night = lit();
        // (Sporewood's evening 1: the lamp counts the lake's own evenings)
        const was = [run.evening, run.lakeEvening];
        run.evening = 1;
        run.lakeEvening = 1;
        out.first = lit();
        [run.evening, run.lakeEvening] = was;
        g.debug.setPhase("calm");
        out.lantern = !!lantern;
        return out;
      });
      check(
        lamp.evening >= 2 && !lamp.day && lamp.dusk && lamp.night && !lamp.first && lamp.lantern,
        `the lamp: ${JSON.stringify(lamp)}`,
      );
      // Hidden on the water: its mist stands, a cast into it is lost in the mist, and the raft near it finds nothing.
      const hidden = await session.eval((GH) => {
        const g = window.__gw;
        g.player.teleport({ x: 52, z: -16 }, 0);
        return {
          bank: g.world.places().banks.find((b) => b.id === GH),
          water: g.fishing.waterAt({ x: 52, z: -26.7 }),
        };
      }, GH);
      await session.pause(1500);
      const near = await session.eval(
        (GH) => window.__gw.progression.loop.state().maps.places.includes(GH),
        GH,
      );
      check(
        hidden.bank && !hidden.bank.lifted && hidden.bank.op > 0.5 && hidden.water?.mist === true && !near,
        `hidden: ${JSON.stringify({ ...hidden, near })}`,
      );
      // Sailing into its water finds it: its title, then the mist lifts.
      await session.eval(() => window.__gw.player.teleport({ x: 52, z: -25.6 }, 0));
      await session.waitFor(
        "the Greenhouse found and lifted",
        120_000,
        (GH) => window.__gw.progression.loop.lifted().includes(GH),
        GH,
      );
      await session.pause(800);
      const found = await session.eval((GH) => {
        const g = window.__gw,
          s = g.progression.loop.state();
        return {
          lifts: window.__lifts.slice(),
          owned: s.maps.places.includes(GH),
          revealed: s.places.revealed.includes(GH),
          bank: g.world.places().banks.find((b) => b.id === GH),
          water: g.fishing.waterAt({ x: 52, z: -26.7 }),
        };
      }, GH);
      check(
        found.lifts.includes(`${GH}:title:The Drowned Greenhouse`) &&
          found.owned &&
          found.revealed &&
          found.bank?.lifted &&
          found.water?.placeId === GH &&
          !found.water.mist,
        `found: ${JSON.stringify(found)}`,
      );
      await session.goHomeAndTally();
      const after = await shown();
      check(
        after.owned &&
          after.lifted &&
          after.chart &&
          after.odds.includes(GH) &&
          after.journal.name === "The Drowned Greenhouse" &&
          after.journal.line === GREENHOUSE_LINE &&
          after.journal.piranhaInGroup,
        `found, it shows: ${JSON.stringify(after)}`,
      );
      // Saved and reloaded: still found and lifted, and on the chart.
      await reloadToHome(session);
      const kept = await shown();
      check(
        kept.owned && kept.lifted && kept.chart && kept.odds.includes(GH),
        `after a reload: ${JSON.stringify(kept)}`,
      );
      return `hidden (no chart, Odds or Journal; mist; lamp lit from evening 2 at dusk); found by sailing in with its title; on the chart, Odds and Journal with its line; kept after a reload`;
    },
  },
  {
    name: "Razorpane Piranha: it bites only in the Drowned Greenhouse, at dusk and at night, best on Cut Strip and the Ember Minnow; it is toothy on the Brass Trace and the Mossthread Snood and a quick nibbler on the Burl Hook; its catch card, its Journal page and its field guide entry show it, and Murk has a line at its first sale",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    editSave(save) {
      withSporeParts(["brass_trace", "mossthread_snood", "burl_hook"])(save);
      const loop = save.meta.loop;
      loop.lures = [...new Set([...loop.lures, "ember_minnow", "spore_moth"])];
      loop.bait.sporewood = { ...loop.bait.sporewood, spore_cake: 20, cut_strip: 20 };
      for (const list of [loop.maps.places, loop.lifted, loop.places.revealed])
        list.includes("drowned_greenhouse") || list.push("drowned_greenhouse");
    },
    async run(session) {
      const ID = "razorpane_piranha";
      await session.toHome();
      // Not caught yet, its Journal page gives its hint.
      await session.eval((id) => window.__gw.ui.openJournal({ zone: "sporewood", sel: id }), ID);
      await session.waitFor("its page", 10_000, () => !!document.querySelector(".gw-jr-where"));
      const hint = await visibleText(session, ".gw-jr-where");
      check(hint === PIRANHA_HINT, `its hint: "${hint}"`);
      await backToJetty(session);
      await session.sail(SLOW_SAIL);
      // Its niche by the game's own roll: its share at the Greenhouse by hour and rig, never elsewhere.
      const r = await session.eval((id) => {
        const g = window.__gw,
          d = g.debug,
          loop = g.progression.loop,
          share = (light, place, rig) => {
            d.setPhase(light);
            if (rig.bait) loop.fit("lure", null), loop.fit("bait", rig.bait);
            else loop.fit("lure", rig.lure);
            const roll = d.fishPoolRoll(1, { place, bait: rig.bait ?? null });
            return roll.mist ? "mist" : +(roll.shares?.[id] ?? 0).toFixed(3);
          },
          ember = { lure: "ember_minnow" },
          cut = { lure: null, bait: "cut_strip" },
          cake = { lure: null, bait: "spore_cake" },
          moth = { lure: "spore_moth" };
        const out = {
          duskEmber: share("dusk", "drowned_greenhouse", ember),
          nightEmber: share("gloomtide", "drowned_greenhouse", ember),
          duskCut: share("dusk", "drowned_greenhouse", cut),
          nightCake: share("gloomtide", "drowned_greenhouse", cake),
          dayEmber: share("calm", "drowned_greenhouse", ember),
          dayCut: share("calm", "drowned_greenhouse", cut),
          duskMoth: share("dusk", "drowned_greenhouse", moth),
          lullaby: share("dusk", "lullaby", ember),
          harp: share("gloomtide", "gill_harp", ember),
          open: share("dusk", null, ember),
        };
        loop.fit("lure", null), loop.fit("bait", "spore_cake");
        d.setPhase("dusk");
        // Grip on landing (+4 on the Brass Trace, -4 on the Mossthread Snood) and the Burl Hook's strike.
        const parts = (leader) =>
          g.data.catchParts(
            id,
            "keeper",
            { hold: { rod: 5, line: 5, reel: 5 } },
            { strike: "clean", lake: "sporewood", leader },
          );
        out.trace = parts("brass_trace").hold - parts(null).hold;
        out.snood = parts("mossthread_snood").hold - parts(null).hold;
        loop.fitPart("hook", "burl_hook");
        out.burl = d.fishHookSet({ grade: "clean", speciesId: id })?.grade;
        loop.fitPart("hook", "mere_hook");
        return out;
      }, ID);
      check(
        r.duskEmber >= 0.6 &&
          r.nightEmber >= 0.5 &&
          r.duskCut >= 0.1 &&
          r.dayEmber === 0 &&
          r.dayCut === 0 &&
          r.duskMoth === 0 &&
          r.lullaby === 0 &&
          r.harp === 0 &&
          r.open === 0,
        `its shares: ${JSON.stringify(r)}`,
      );
      check(r.trace === 4 && r.snood === -4 && r.burl === "struck", `its tags: ${JSON.stringify(r)}`);
      // Landed: its card names it and draws its portrait.
      await session.eval((id) => window.__gw.debug.instantCatch(id), ID);
      await session.waitFor("its catch card", 30_000, () => !!document.querySelector(".gw-cc-keep"));
      await session.pause(1200);
      const card = await session.eval(() => ({
        text: document.querySelector(".gw-modal.gw-in")?.textContent.replace(/\s+/g, " ") ?? "",
        art: [...document.querySelectorAll(".gw-modal.gw-in canvas")].some((c) => c.width > 0),
      }));
      check(
        card.text.includes("Razorpane Piranha") && card.art,
        `its card: ${JSON.stringify(card).slice(0, 300)}`,
      );
      await session.clickButton(/^\d?Keep\b/);
      await session.pause(600);
      await session.closeGuides(4000);
      // Murk at the tally: his line for the first one sold, in his box (every page his box shows is noted).
      await session.eval(() => {
        window.__murkSaid = [];
        setInterval(() => {
          const t = document.querySelector(
            '.gw-modal.gw-in[data-modal="murktalk"] .gw-murk-text',
          )?.textContent;
          t && !window.__murkSaid.includes(t) && window.__murkSaid.push(t);
        }, 100);
      });
      await session.goHomeAndTally();
      for (
        let i = 0;
        i < 20 && !(await session.eval((t) => window.__murkSaid.includes(t), MURK_PIRANHA));
        i++
      ) {
        await session.eval((b) => document.querySelector(b)?.click(), MURK_BOX_BUTTON);
        await session.pause(700);
      }
      const said = await session.eval(() => ({
        lines: window.__murkSaid.slice(),
        flag: window.__gw.progression.loop.state().said?.["firstSold:razorpane_piranha"] === true,
      }));
      check(said.lines.includes(MURK_PIRANHA) && said.flag, `Murk said: ${JSON.stringify(said)}`);
      await session.closeGuides(4000);
      await backToJetty(session);
      // Its Journal page now: its lore, and the line the game writes for a caught fish.
      await session.eval((id) => window.__gw.ui.openJournal({ zone: "sporewood", sel: id }), ID);
      await session.waitFor("its page", 10_000, () => !!document.querySelector(".gw-jr-where"));
      const page = await visibleText(session, ".gw-modal.gw-in");
      check(
        page.includes("Razorpane Piranha") && page.includes(PIRANHA_LORE),
        `its Journal page: ${page.slice(0, 400)}`,
      );
      await backToJetty(session);
      // The field guide (the page the Journal opens): its entry, with its lore and portrait, and its 3D model.
      const guide = await session.eval((id) => {
        const html = JSON.parse(document.getElementById("gw-spore-guide-template").textContent);
        const at = html.indexOf(`{"id": "${id}"`),
          entry = at < 0 ? "" : html.slice(at, html.indexOf("}", at) + 1);
        return {
          entry: entry.slice(0, 200),
          portrait: /"portrait": "data:image\/webp;base64,[A-Za-z0-9+/=]{2000,}"/.test(entry),
          model: html.includes(`${id}:{form:'deepbarb'`),
        };
      }, ID);
      check(
        guide.entry.includes(PIRANHA_LORE) && guide.portrait && guide.model,
        `its field guide entry: ${JSON.stringify(guide)}`,
      );
      return `at the Greenhouse ${Math.round(100 * r.duskEmber)}% on the Ember Minnow at dusk, ${Math.round(100 * r.nightEmber)}% at night, ${Math.round(100 * r.duskCut)}% on Cut Strip; never by day or elsewhere; Grip +4 / -4; Burl Hook ${r.burl}; card, Murk, Journal and field guide`;
    },
  },
  {
    name: "Glasswater's fish: each of the ten bites in its niche by the game's own roll (its hours, its place, its best bait or lure), the giants at their places; its Journal line names them; the cut fish are gone from the lake, the Journal's records and the field guide; the five suspects carry their marks; landed, the lake's list counts 8",
    fixture: "glasswater-crossed",
    debug: true,
    editSave: glassStock,
    timeoutMs: 900_000,
    async run(session) {
      await glassReady(session);
      // The Journal line of each, before it is caught: its own hint, naming its place and its best bait or lure.
      const lines = await session.eval((ten) => {
        const D = window.__gw.data,
          out = {};
        for (const [id, n] of Object.entries(ten)) {
          const sp = D.SPECIES_BY_ID[id],
            item = n.role === "cut" ? "cut_strip" : D.glassItem(n.role),
            name = D.TEXT_LOOP.gearItems?.[item] || (item === "cut_strip" ? "Cut Strip" : item);
          out[id] = { hint: sp?.hint ?? "", name, place: n.where, zone: sp?.zone, rarity: sp?.rarity };
        }
        return out;
      }, GLASS_TEN);
      for (const [id, l] of Object.entries(lines)) {
        check(l.zone === "glasswater", `${id} is not Glasswater's: ${JSON.stringify(l)}`);
        check(
          l.hint.includes(`${l.name} suit`),
          `${id}: its Journal line "${l.hint}" does not name ${l.name}`,
        );
        check(l.hint.includes(l.place), `${id}: its Journal line "${l.hint}" does not name ${l.place}`);
        check(
          !/Monolith|Shelves|stone|Scrivener/.test(l.hint),
          `${id}: its Journal line "${l.hint}" names an old or hidden place`,
        );
      }
      for (const id of ["prism_dace", "glasseye_zander", "moonmane_taimen"]) {
        await session.eval((id) => window.__gw.ui.openJournal({ zone: "glasswater", sel: id }), id);
        await session.waitFor(`${id}'s page`, 10_000, () => !!document.querySelector(".gw-jr-where"));
        const where = await visibleText(session, ".gw-jr-where");
        check(where === lines[id].hint, `${id}: the Journal says "${where}", expected "${lines[id].hint}"`);
        await session.eval(() => window.__gw.ui.closeAll());
      }
      const seen = [];
      for (const [id, n] of Object.entries(GLASS_TEN)) {
        const r = await session.eval(
          ([id, n, places]) => {
            const g = window.__gw,
              d = g.debug,
              D = g.data,
              loop = g.progression.loop,
              item = (role) => (role === "cut" ? "cut_strip" : D.glassItem(role)),
              rig = (role) =>
                D.LOOP.lures[item(role)] ? { lure: item(role) } : { lure: null, bait: item(role) },
              share = (light, place, role) => {
                const fit = rig(role);
                if (!loop.changeHook(fit)?.ok) throw new Error(`could not fit ${JSON.stringify(fit)}`);
                d.setPhase(light);
                const roll = d.fishPoolRoll(0, { place, bait: fit.bait ?? null });
                const total = Object.values(roll?.shares || {}).reduce((t, p) => t + p, 0);
                return { place: roll?.place ?? null, p: total ? (roll.shares[id] ?? 0) / total : 0 };
              };
            const out = { home: share(n.light, n.place, n.role), off: 0, elsewhere: 0, grades: {} };
            // Its grade on each bait and lure (the hook table): its best takes it most.
            for (const role of ["bare", "bait", "bait2", "cut", "fly", "spoon", "jig", "giant", "starter"])
              out.grades[role] = D.hookGrade(id, { ...rig(role), water: "glasswater" });
            // Out of its hours, at its place on every bait and lure; a giant at every other place.
            if (n.off)
              for (const role of ["bait", "bait2", "cut", "fly", "spoon", "jig", "giant", "starter"])
                out.off = Math.max(out.off, share(n.off, n.place, role).p);
            if (n.giant)
              for (const p of [null, ...places.filter((p) => p !== n.place)])
                out.elsewhere = Math.max(out.elsewhere, share(n.light, p, n.role).p);
            // The game's own roll, cast after cast at its place, until it bites.
            const fit = rig(n.role);
            if (!loop.changeHook(fit)?.ok) throw new Error(`could not fit ${JSON.stringify(fit)}`);
            d.setPhase(n.light);
            d.fishSeed(11);
            for (out.casts = 1; out.casts <= 600; out.casts++)
              if (d.fishPoolRoll(1, { place: n.place, bait: fit.bait ?? null })?.counts?.[id]) break;
            return out;
          },
          [id, n, GLASS_PLACES],
        );
        check(r.home.place === n.place, `${id}: rolled at ${r.home.place}, not ${n.place}`);
        check(
          r.home.p >= n.min,
          `${id}: ${(100 * r.home.p).toFixed(1)}% at ${n.place}, wanted ${100 * n.min}%`,
        );
        check(
          r.grades[n.role] === 3 && Object.values(r.grades).every((g) => g <= 3),
          `${id}: ${n.role} is not its best: ${JSON.stringify(r.grades)}`,
        );
        check(r.off === 0, `${id} bites out of its hours (${n.off}): ${r.off}`);
        check(r.elsewhere === 0, `${id} bites away from ${n.place}: ${r.elsewhere}`);
        check(r.casts <= 600, `${id} never bit in 600 casts at ${n.place}`);
        seen.push(`${id} ${(100 * r.home.p).toFixed(0)}% at ${n.place} (cast ${r.casts})`);
      }
      // The cut fish are gone: no record, no bite row, no portrait, no field guide entry, and none on the list.
      const gone = await session.eval((cut) => {
        const D = window.__gw.data,
          guide = JSON.parse(document.getElementById("gw-glass-guide-template").textContent),
          at = guide.indexOf("const specimens="),
          specimens = JSON.parse(guide.slice(at + 16, guide.indexOf(";</script>", at)));
        return {
          left: cut.filter(
            (id) =>
              D.SPECIES_BY_ID[id] ||
              D.LOOP.localKinds.kinds[id] ||
              D.LOOP.species.glasswater.includes(id) ||
              guide.includes(`"${id}"`),
          ),
          guide: specimens.map((s) => s.id),
          portraits: specimens.filter((s) =>
            /^data:image\/webp;base64,[A-Za-z0-9+/=]{2000,}$/.test(s.portrait),
          ).length,
          guests: D.LOOP.guests.glasswater ?? [],
          marks: D.LOOP.lineupMarks?.glasswater ?? null,
        };
      }, GLASS_CUT);
      check(!gone.left.length, `cut fish still in the game: ${gone.left.join(", ")}`);
      check(
        sameJson([...gone.guide].sort(), [...Object.keys(GLASS_TEN), "rainglass_darter"].sort()) &&
          gone.portraits === 11,
        `the field guide: ${JSON.stringify(gone.guide)}, ${gone.portraits} portraits`,
      );
      check(!gone.guests.length, `Glasswater's guests: ${JSON.stringify(gone.guests)}`);
      check(
        sameJson(Object.entries(gone.marks?.own || {}).sort(), Object.entries(GLASS_SUSPECTS).sort()) &&
          sameJson([...(gone.marks?.lineup || [])].sort(), Object.keys(GLASS_SUSPECTS).sort()),
        `the suspects' marks: ${JSON.stringify(gone.marks)}`,
      );
      // Each is landed: the list's 8 are counted, the giants are not, and each record is Glasswater's.
      const before = await session.eval(() => window.__gw.progression.loop.listCount("glasswater"));
      check(before.need === 8, `Glasswater's list before: ${JSON.stringify(before)}`);
      for (const id of Object.keys(GLASS_TEN)) await session.catchFish(id, { keep: false });
      const after = await session.eval(() => window.__gw.progression.loop.listCount("glasswater"));
      check(after.need === 8 && after.have === 8, `Glasswater's list after: ${JSON.stringify(after)}`);
      return `${seen.join("; ")}; list ${before.have}/8 then ${after.have}/8; guide ${gone.guide.length} with portraits`;
    },
  },
  {
    name: "Glasswater's fish keep to their homes: each of the ten bites only in its niche, never out of its hours, never at a place that is not its home (nor in open water unless that is one), the giants nowhere but their place; each place has a mix of its own",
    fixture: "glasswater-crossed",
    debug: true,
    editSave: glassStock,
    timeoutMs: 600_000,
    async run(session) {
      await glassReady(session);
      // Who is in the game's own pool at each place, and in open water, at each light (its list and its giant), and
      // who has a share of the bites there on each bait and lure.
      const at = await session.eval((places) => {
        const g = window.__gw,
          d = g.debug,
          D = g.data,
          loop = g.progression.loop,
          out = {};
        for (const light of ["calm", "dusk", "gloomtide"])
          for (const place of [null, ...places]) {
            const pool = D.placePool(D.SPECIES, {
                placeId: place,
                phase: light,
                bait: null,
                water: "glasswater",
              }),
              here = pool.place ?? "open",
              who = new Set([...pool.list.map(([sp]) => sp.id), ...(pool.giant ? [pool.giant.sp.id] : [])]);
            for (const rig of [
              { bait: "glass_larva" },
              { bait: "ice_shrimp" },
              { bait: "cut_strip" },
              ...["frost_fly", "prism_spoon", "ledger_jig", "mirror_shard", "glass_chip"].map((lure) => ({
                lure,
              })),
            ]) {
              loop.changeHook(rig.lure ? { lure: rig.lure } : { lure: null, bait: rig.bait });
              d.setPhase(light);
              const roll = d.fishPoolRoll(0, { place, bait: rig.bait ?? null });
              for (const [id, p] of Object.entries(roll?.shares || {})) p > 0 && who.add(id);
            }
            out[`${light}|${place ?? "open"}`] = { here, who: [...who].sort() };
          }
        return out;
      }, GLASS_PLACES);
      const wrong = [],
        missing = [];
      for (const [key, { here, who }] of Object.entries(at)) {
        const light = key.split("|")[0];
        for (const [id, n] of Object.entries(GLASS_TEN)) {
          const niche = n.homes.includes(here) && (n.giant || n.hours.includes(light));
          who.includes(id) && !niche && wrong.push(`${id} at ${key} (${here})`);
          // A giant bites a little out of its hours at its place (the giants' rule); the others always in theirs.
          !n.giant && niche && !who.includes(id) && missing.push(`${id} at ${key}`);
        }
      }
      check(!wrong.length, `out of its niche: ${wrong.join("; ")}`);
      check(!missing.length, `missing from its niche: ${missing.join("; ")}`);
      // Each giant bites most in its hours.
      const giants = await session.eval(() => {
        const g = window.__gw,
          d = g.debug,
          loop = g.progression.loop,
          out = {};
        for (const [id, place, rig] of [
          ["moonmane_taimen", "undercroft", { lure: "mirror_shard" }],
          ["crystalback_kaluga", "nave", { lure: null, bait: "cut_strip" }],
        ]) {
          loop.changeHook(rig);
          out[id] = {};
          for (const light of ["calm", "dusk", "gloomtide"]) {
            d.setPhase(light);
            const roll = d.fishPoolRoll(0, { place, bait: rig.bait ?? null }),
              tot = Object.values(roll?.shares || {}).reduce((t, p) => t + p, 0);
            out[id][light] = tot ? (roll.shares[id] ?? 0) / tot : 0;
          }
        }
        return out;
      });
      for (const [id, by] of Object.entries(giants)) {
        const n = GLASS_TEN[id],
          inHours = Math.min(...n.hours.map((l) => by[l])),
          out = Math.max(
            0,
            ...["calm", "dusk", "gloomtide"].filter((l) => !n.hours.includes(l)).map((l) => by[l]),
          );
        check(inHours > 0 && inHours >= 2 * out, `${id} by the hour: ${JSON.stringify(by)}`);
      }
      // Each place's mix, by light, is its own: no two places (open water among them) have the same.
      const mix = (place) =>
        ["calm", "dusk", "gloomtide"]
          .map((l) => at[`${l}|${place}`].who.filter((id) => GLASS_TEN[id]).join(","))
          .join(" / ");
      const mixes = ["open", ...GLASS_PLACES].map((p) => [p, mix(p)]);
      const same = mixes.filter(([p, m]) => mixes.some(([q, n]) => q !== p && n === m));
      check(!same.length, `places with the same mix: ${JSON.stringify(same)}`);
      return mixes.map(([p, m]) => `${p}: ${m}`).join("; ");
    },
  },
  {
    name: "Glasswater has no local kinds: none is homed in it, none bites at any of its places or in its open water, and its Journal page shows no Local kinds strip",
    fixture: "glasswater-crossed",
    debug: true,
    editSave: glassStock,
    async run(session) {
      await glassReady(session);
      const r = await session.eval((places) => {
        const g = window.__gw,
          D = g.data,
          kinds = Object.entries(D.LOOP.localKinds.kinds).filter(([, k]) => k.water === "glasswater"),
          local = new Set(Object.keys(D.LOOP.localKinds.kinds)),
          bites = [];
        for (const light of ["calm", "dusk", "gloomtide"])
          for (const place of [null, ...places]) {
            g.debug.setPhase(light);
            const roll = g.debug.fishPoolRoll(0, { place, bait: "glass_larva" });
            for (const id of Object.keys(roll?.shares || {}))
              local.has(id) && bites.push(`${id} at ${place}`);
          }
        return { kinds: kinds.map(([id]) => id), bites };
      }, GLASS_PLACES);
      check(!r.kinds.length && !r.bites.length, `Glasswater's local kinds: ${JSON.stringify(r)}`);
      // Every one of its list caught: the Journal's lake page has no Local kinds strip under any of them.
      await session.eval((ids) => {
        const j = window.__gw.state.meta.journal;
        for (const id of ids) j[id] = { ...(j[id] || {}), caught: Math.max(1, j[id]?.caught | 0) };
      }, Object.keys(GLASS_TEN));
      await session.eval(() => window.__gw.ui.openJournal({ zone: "glasswater" }));
      await session.waitFor("the lake's page", 10_000, () => !!document.querySelector(".gw-cat-card"));
      const strip = await session.eval(() => document.querySelectorAll("[data-loop=locals]").length);
      await session.eval(() => window.__gw.ui.closeAll());
      check(strip === 0, `the Journal shows ${strip} Local kinds strips`);
      return "no local kinds: none homed, none bites at its five places or in open water, no strip on its page";
    },
  },
  {
    name: "guide in Sporewood: the first-play card about worms and the spoon does not come up after a cast and a catch there, on a save whose guide is not finished",
    fixture: "sporewood-crossed",
    debug: true,
    // Every other card of the opening guide seen, so only the tackle card could come up.
    editSave(save) {
      Object.assign(save.meta.guide.seen, { bite: true, fight: true, card: true, away: true });
      save.meta.guide.on = true;
      delete save.meta.guide.seen.tackle;
    },
    async run(session) {
      await session.toHome();
      await session.sail({ water: "sporewood", timeoutMs: 200_000 });
      await session.eval(() => {
        const g = window.__gw;
        window.__guidesSeen = [];
        setInterval(() => {
          for (const el of document.querySelectorAll('.gw-modal[data-modal="guide"] .gw-guide'))
            window.__guidesSeen.includes(el.className) || window.__guidesSeen.push(el.className);
        }, 200);
        const p = g.player.position,
          yaw = g.render.getYaw();
        g.debug.castAt(p.x - Math.sin(yaw) * 9, p.z - Math.cos(yaw) * 9, 0.6);
      });
      await session.waitFor("the float out", 15_000, () => window.__gw.fishing.state === "waiting");
      await session.eval(() => window.__gw.fishing.reelInQuiet?.());
      await session.catchFish("netcloud_fry");
      await session.pause(6000);
      const r = await session.eval(() => ({
        seen: window.__guidesSeen,
        tackle: window.__gw.state.meta.guide?.seen?.tackle ?? null,
        on: window.__gw.state.meta.guide?.on,
        fish: window.__gw.fishing.state,
        tin: !!document.querySelector("[data-loop=tin]"),
      }));
      check(r.on === true && r.tin, `the guide is off or there is no tin: ${JSON.stringify(r)}`);
      check(
        !r.seen.some((c) => c.includes("gw-guide--tackle")) && r.tackle !== true,
        `the tackle card came up in Sporewood: ${JSON.stringify(r)}`,
      );
      return `cards seen: ${r.seen.join(", ") || "none"}`;
    },
  },

  {
    name: "home in Sporewood: the barge's menu always comes back, after Escape on the chart and with every screen closed (Escape, P or a tap), and Sail still sets out",
    fixture: "sporewood-crossed",
    debug: true,
    async run(session) {
      await session.toHome();
      return homeMenuComesBack(session, "sporewood");
    },
  },
  {
    name: "home in Mossmere: the barge's menu always comes back, after Escape on the chart and with every screen closed (Escape, P or a tap), and Sail still sets out; the Sheet keeps its Rivals page",
    fixture: "mid-mossmere",
    debug: true,
    async run(session) {
      await session.toHome();
      await session.eval(() => window.__gw.ui.openJournal({ tab: "sheet" }));
      await session.waitFor("the Sheet", 10_000, () => !!document.querySelector(".gw-kit-row"));
      const tabs = await session.eval(() =>
        [...document.querySelectorAll("[data-sheet-page]")].map((b) => b.dataset.sheetPage),
      );
      check(tabs.includes("rivals"), `Mossmere's Sheet has no Rivals page: ${tabs}`);
      await backToJetty(session);
      return homeMenuComesBack(session, "mossmere");
    },
  },

  {
    name: "rig picture: a red notch and a brass tick show on the piece they were made on, on the tackle screen, the Sheet and Murk's Tackle tab, and not once that part is changed",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 360_000,
    editSave: (save) => {
      RIG_PARTS_SAVE(save);
      withParts(["sounding_lead", "pike_wire", "turnback_hook"], {
        depth: "lead",
        leader: "plain_knot",
        hook: "turnback_hook",
      })(save);
      save.meta.loop.rigMarks = {
        notch: ["leader:plain_knot", "depth:cork_float"],
        tick: ["hook:turnback_hook"],
      };
    },
    async run(session) {
      await session.toHome();
      const want = '["hook:turnback_hook:tick","leader:plain_knot:notch"]';
      const screen = await rigScreenMarks(session);
      check(
        JSON.stringify(screen?.labels) === want &&
          JSON.stringify(screen.notch) === '["leader"]' &&
          JSON.stringify(screen.tick) === '["hook"]',
        `the tackle screen: ${JSON.stringify(screen)}`,
      );
      for (const where of ["sheet", "shop"]) {
        await openRigHost(session, where);
        const shown = await rigMarksShown(session, RIG_HOST[where]);
        await backToJetty(session);
        check(JSON.stringify(shown?.labels) === want, `${where}: ${JSON.stringify(shown)}`);
      }
      // A changed part loses its mark: Pike Wire on, then the float back on (the cork carries its own notch).
      await session.eval(() => {
        const loop = window.__gw.progression.loop;
        loop.fitPart("leader", "pike_wire");
        loop.fitDepth("float");
      });
      const changed = await rigScreenMarks(session);
      check(
        JSON.stringify(changed?.labels) === '["depth:cork_float:notch","hook:turnback_hook:tick"]',
        `after the changes: ${JSON.stringify(changed)}`,
      );
      return `${JSON.parse(want).join(", ")} on all three; then ${changed.labels.join(", ")}`;
    },
  },

  {
    name: "rig picture: her losses notch the part that broke and tick the parts that held before it; landing her ticks all three and clears every notch",
    fixture: "legend-sold",
    // Her hunt is not over: she has never been landed in this copy of the save.
    editSave: unsold(),
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      await session.toHome();
      await buyAtHome(session, ["line:1"]);
      await fitHerParts(session, { hook: "mere_hook", leader: "plain_knot", depth: "lead" });
      await session.sail();
      const line = await session.eval(() => window.__gw.progression.loop.state().tackle.line);
      check(line === 1, `the line is tier ${line}, expected Braided Gut (1)`);
      const steps = [
        { rig: { hook: "mere_hook", leader: "plain_knot" }, part: "hook", marks: ["hook:mere_hook:notch"] },
        {
          rig: { hook: "turnback_hook", leader: "plain_knot" },
          part: "leader",
          marks: ["hook:turnback_hook:tick", "leader:plain_knot:notch"],
        },
        {
          rig: { hook: "turnback_hook", leader: "chafe_gut" },
          part: "line",
          marks: ["hook:turnback_hook:tick", "leader:chafe_gut:tick", "line:"],
        },
      ];
      for (const step of steps) {
        await herRig(session, step.rig);
        const hooked = await hookAndPlayOut(session, LEGEND_ID, "land");
        check(
          hooked.escape?.legendLossReason === step.part,
          `${step.part}: ${JSON.stringify({ p: hooked.p, escape: hooked.escape })}`,
        );
        await session.closeGuides(3000);
        const shown = await rigScreenMarks(session);
        const ok =
          shown?.labels.length === step.marks.length &&
          step.marks.every((m, k) =>
            m.endsWith(":")
              ? shown.labels[k].startsWith(m) && shown.labels[k].endsWith(":notch")
              : shown.labels[k] === m,
          );
        check(ok, `after the ${step.part} loss: ${JSON.stringify(shown)}`);
        check(
          shown.notch.includes(step.part),
          `no notch drawn on the ${step.part}: ${JSON.stringify(shown)}`,
        );
      }
      // Waxed Silk on, and she is landed: all three held, so all three are ticked and no notch is left.
      await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        s.tackle.line = 2;
        s.fit && delete s.fit.line;
      });
      const landed = await hookAndPlayOut(session, LEGEND_ID, "land");
      check(landed.landed === LEGEND_ID, `she was not landed: ${JSON.stringify(landed)}`);
      await session.clickButton(/^\d?(Keep|Let go)\b/);
      await session.pause(800);
      await session.closeGuides(5000);
      const end = await rigScreenMarks(session);
      check(
        end?.labels.length === 3 &&
          end.labels.every((l) => l.endsWith(":tick")) &&
          JSON.stringify(end.tick) === '["hook","leader","line"]' &&
          !end.notch.length,
        `after the landing: ${JSON.stringify(end)}`,
      );
      const saved = JSON.parse(await session.saved()).meta.loop.rigMarks;
      check(
        saved?.tick?.length >= 3 && saved.notch.length === 0,
        `the written save: ${JSON.stringify(saved)}`,
      );
      return `notched hook, leader, line in turn; landed: ${end.labels.join(", ")}`;
    },
  },

  // ---- the words pass: the Journal and the Sheet in the house voice (voice.md) ----------------------------------
  {
    name: "words: each caught fish's Journal line says when it bites and where it feeds, in whole sentences that match the game",
    fixture: "mid-mossmere",
    debug: true,
    async run(session) {
      await session.toHome();
      // The game's own rules for each caught Mossmere fish: its hours on the loop and its row in the depth table.
      const fish = await session.eval(() => {
        const g = window.__gw,
          journal = g.state.meta.journal || {};
        return g.data.SPECIES.filter((s) => s.zone === "mossmere" && journal[s.id]?.caught > 0).map((s) => ({
          id: s.id,
          hours: g.data.loopHours(s),
          giant: !!s.giant,
        }));
      });
      check(fish.length >= 8, `only ${fish.length} caught fish in the fixture`);
      // Where each one feeds, as the depth table (mossmere-gear.md B2) puts it.
      const FEEDS = {
        rustfin_sucker: "bottom",
        weeping_carp: "bottom",
        milkeye_perch: "bottom",
        dusk_minnow: "high",
        reedjaw_pike: "high",
      };
      const HOURS = { day: "by day", dusk: "at dusk", night: "at night" };
      const FEED_WORDS = {
        bottom: "It feeds on the bottom.",
        high: "It feeds high in the water.",
        any: "It feeds at any depth.",
      };
      const lines = [];
      for (const f of fish) {
        await session.eval((id) => window.__gw.ui.openJournal({ sel: id }), f.id);
        await session.waitFor(
          `${f.id}'s Journal page`,
          10_000,
          () => !!document.querySelector(".gw-jr-where"),
        );
        const where = await visibleText(session, ".gw-jr-where");
        const named = f.hours.map((h) => HOURS[h]);
        const when =
          f.hours.length >= 3
            ? "at any hour"
            : `${f.giant ? "most" : "only"} ${named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named[0]}`;
        const want = `It bites ${when}. ${FEED_WORDS[FEEDS[f.id] || "any"]}`;
        check(where === want, `${f.id}: the Journal says "${where}", the game's rules say "${want}"`);
        lines.push(where);
      }
      // The fish that bite only by day and at dusk say so (they once read "at any hour").
      check(
        lines.includes("It bites only by day and at dusk. It feeds at any depth."),
        `no day and dusk fish among ${JSON.stringify(lines)}`,
      );
      // The Sheet's Overview and Odds pages: whole sentences, with no "+", "×", "→" or "·" in a line.
      await session.eval(() => window.__gw.ui.openJournal({ tab: "sheet" }));
      await session.waitFor("the Sheet", 10_000, () => !!document.querySelector(".gw-kit-row"));
      const overview = await session.eval(() =>
        [...document.querySelectorAll(".gw-kit-context, .gw-kit-row > span")].map((el) =>
          el.textContent.trim(),
        ),
      );
      for (const line of overview)
        check(
          /^[A-Z].*\.$/.test(line) && !/[+×→·]/.test(line),
          `an Overview line is not a plain sentence: "${line}"`,
        );
      check(
        /^At home, this shows what helps you .+\.$/.test(overview[0]),
        `the Overview's first line: "${overview[0]}"`,
      );
      await session.eval(() => document.querySelector('[data-sheet-page="odds"]')?.click());
      await session.pause(800);
      const odds = await visibleText(session, ".gw-kit-page, .gw-sh-sec");
      check(
        odds.includes("A clean strike helps a little. Too early or too late costs a little.") &&
          !odds.includes("an early or late one"),
        `the Odds page's strike line: ${odds.slice(0, 400)}`,
      );
      check(
        /You have yet to meet \d+ more here\./.test(odds),
        `the Odds page's line for fish not met: ${odds.slice(0, 400)}`,
      );
      return `${fish.length} fish; ${overview.length} Overview lines`;
    },
  },

  // ---- saved rigs (mossmere-gear.md "Saved rigs", B4, B6; mossmere-gear-deeper.md "The rig picture and saved rigs")

  {
    name: "saved rigs: a fresh game has three plain rigs, Rig 1 in use and named from what is on it; an old save loads with Rig 1 as its fitted rig",
    fixture: "mid-mossmere",
    debug: true,
    // An old save (no rigs yet) with its own rig fitted: Lumen Moss, not the plain worms.
    editSave: (save) => {
      delete save.meta.loop.rigs, delete save.meta.loop.activeRig;
      save.meta.loop.fitted = { ...save.meta.loop.fitted, lure: null, bait: "lumen_moss" };
    },
    async run(session) {
      await session.toHome();
      const r = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          meta = window.__gw.state.meta,
          read = () => {
            const s = loop.state();
            return {
              rigs: JSON.parse(JSON.stringify(s.rigs)),
              active: s.activeRig,
              fitted: { ...s.fitted },
              names: loop.savedRigs().rigs.map((rg) => rg.name),
            };
          };
        const old = read();
        // A fresh game: the loader builds a new loop when the save has none.
        const kept = meta.loop;
        delete meta.loop;
        const fresh = read();
        meta.loop = kept;
        return { old, fresh, back: read() };
      });
      const plain = { lure: null, bait: "mireworm", depth: "float", leader: "plain_knot", hook: "mere_hook" };
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      check(
        r.fresh.rigs.length === 3 &&
          r.fresh.rigs.every((rg) => same(rg, plain)) &&
          r.fresh.active === 0 &&
          same(r.fresh.fitted, plain) &&
          same(r.fresh.names, ["Cork · Worms", "Cork · Worms", "Cork · Worms"]),
        `a fresh game's rigs: ${JSON.stringify(r.fresh)}`,
      );
      check(
        r.old.rigs.length === 3 &&
          r.old.active === 0 &&
          same(r.old.rigs[0], { ...plain, bait: "lumen_moss" }) &&
          same(r.old.rigs[1], plain) &&
          same(r.old.rigs[2], plain) &&
          r.old.names[0] === "Cork · Lumen Moss" &&
          same(r.back.rigs, r.old.rigs),
        `the old save's rigs: ${JSON.stringify(r.old)}`,
      );
      // The tackle screen shows them as three tabs, Rig 1 pressed.
      const tabs = await rigTabsShown(session);
      await closeTackle(session);
      check(
        same(
          tabs.map((t) => `${t.label}|${t.name}|${t.on}`),
          ["Rig 1|Cork · Lumen Moss|true", "Rig 2|Cork · Worms|false", "Rig 3|Cork · Worms|false"],
        ),
        `the tabs: ${JSON.stringify(tabs)}`,
      );
      return r.old.names.join(", ");
    },
  },

  {
    name: "saved rigs: a part changed on the picture changes only the rig in use; a tab fits its rig, and the first comes back as it was",
    fixture: "mid-mossmere",
    debug: true,
    editSave: withParts(["sounding_lead", "pike_wire", "turnback_hook"]),
    async run(session) {
      await session.toHome();
      // Rig 1: the lead, Pike Wire and the Turnback Hook with Lumen Moss, fitted part by part.
      const one = await session.eval(() => {
        const loop = window.__gw.progression.loop;
        loop.fitDepth("lead"), loop.fitPart("leader", "pike_wire"), loop.fitPart("hook", "turnback_hook");
        loop.changeHook({ bait: "lumen_moss" });
        const s = loop.state();
        return { rigs: JSON.parse(JSON.stringify(s.rigs.slice(1))), names: loop.savedRigs().rigs };
      });
      check(
        one.rigs.every(
          (rg) => rg.bait === "mireworm" && rg.depth === "float" && rg.leader === "plain_knot",
        ) &&
          one.names[0].name === "Bottom · Lumen Moss" &&
          one.names[0].leader === "pike_wire" &&
          one.names[0].hook === "turnback_hook" &&
          one.names[1].name === "Cork · Worms" &&
          !one.names[1].leader,
        `the other rigs changed: ${JSON.stringify(one)}`,
      );
      // Rig 2's tab: its plain parts are fitted and the picture follows.
      const pressTab = async (n) => {
        await session.eval(() => window.__gw.ui.loop.tackle.openScreen({ from: "rack" }));
        await session.pause(800);
        await session.eval((k) => document.querySelector(`.gw-rig-tab[data-rig="${k}"]`)?.click(), n);
        await session.pause(800);
        const shown = await rigScreen(session);
        const tabs = await session.eval(() =>
          [...document.querySelectorAll(".gw-rig-tab")].map((b) => b.getAttribute("aria-pressed")),
        );
        const fitted = await session.eval(() => ({ ...window.__gw.progression.loop.state().fitted }));
        await closeTackle(session);
        return { shown, tabs, fitted };
      };
      const two = await pressTab(2);
      check(
        JSON.stringify(two.fitted) ===
          '{"lure":null,"bait":"mireworm","depth":"float","leader":"plain_knot","hook":"mere_hook"}' &&
          two.shown.depth === "float" &&
          two.shown.drawn.cork &&
          two.shown.drawn.worm &&
          two.shown.nodes.find((nd) => nd.part === "leader")?.key === "plain_knot" &&
          JSON.stringify(two.tabs) === '["false","true","false"]',
        `Rig 2: ${JSON.stringify(two)}`,
      );
      // A change now goes on Rig 2 only.
      const changed = await session.eval(() => {
        const loop = window.__gw.progression.loop;
        loop.changeHook({ lure: "bent_spoon" });
        return loop.savedRigs().rigs.map((rg) => rg.name);
      });
      check(
        JSON.stringify(changed) === '["Bottom · Lumen Moss","Bent Spoon","Cork · Worms"]',
        `after changing Rig 2: ${JSON.stringify(changed)}`,
      );
      const back = await pressTab(1);
      check(
        JSON.stringify(back.fitted) ===
          '{"lure":null,"bait":"lumen_moss","depth":"lead","leader":"pike_wire","hook":"turnback_hook"}' &&
          back.shown.depth === "lead" &&
          back.shown.drawn.wire &&
          JSON.stringify(back.tabs) === '["true","false","false"]',
        `back on Rig 1: ${JSON.stringify(back)}`,
      );
      const kept = await session.eval(() => window.__gw.progression.loop.state().rigs[1]);
      check(kept.lure === "bent_spoon", `Rig 2 lost its lure: ${JSON.stringify(kept)}`);
      return changed.join(", ");
    },
  },

  {
    name: "saved rigs: the chip on the water shows the rig's name, a tap fits the next rig and the next cast fishes it; it does nothing while a cast is out or a fish is on",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 360_000,
    editSave: (save) => {
      withParts(["sounding_lead"])(save);
      const plain = { lure: null, bait: "mireworm", depth: "float", leader: "plain_knot", hook: "mere_hook" };
      save.meta.loop.rigs = [plain, { ...plain, bait: "lumen_moss", depth: "lead" }, plain];
      save.meta.loop.activeRig = 0;
    },
    async run(session) {
      await session.sail();
      const chip = () =>
        session.eval(() => {
          const el = document.querySelector(".gw-rig-chip");
          return el && !el.hidden && el.getBoundingClientRect().width > 0
            ? { text: el.textContent.trim(), busy: el.classList.contains("gw-busy") }
            : null;
        });
      const tap = () => session.eval(() => document.querySelector(".gw-rig-chip")?.click());
      const rigNow = () =>
        session.eval(() => {
          const g = window.__gw,
            loop = g.progression.loop;
          return {
            active: loop.state().activeRig,
            bait: g.state.run?.equippedBait ?? null,
            lead: loop.leadFishes(),
          };
        });
      const first = await chip();
      check(first?.text === "Cork · Worms" && !first.busy, `the chip: ${JSON.stringify(first)}`);
      await tap();
      await session.pause(500);
      const second = { chip: await chip(), rig: await rigNow() };
      check(
        second.chip?.text === "Bottom · Lumen Moss" &&
          second.rig.active === 1 &&
          second.rig.bait === "lumen_moss" &&
          second.rig.lead === true,
        `after one tap: ${JSON.stringify(second)}`,
      );
      // A cast: it fishes the new rig. While it is out, a tap does nothing.
      const cast = await session.eval(async () => {
        const g = window.__gw,
          p = g.player.position,
          yaw = g.render.getYaw();
        g.debug.castAt(p.x - Math.sin(yaw) * 9, p.z - Math.cos(yaw) * 9, 0.6);
        for (let i = 0; i < 40 && g.fishing.state !== "waiting"; i++)
          await new Promise((r) => setTimeout(r, 250));
        return { state: g.fishing.state, line: g.fishing.hookLine?.() ?? null };
      });
      check(
        cast.state === "waiting" && cast.line?.castBait === "lumen_moss",
        `the cast: ${JSON.stringify(cast)}`,
      );
      const outChip = await chip();
      await tap();
      await session.pause(500);
      const whileOut = await rigNow();
      check(
        outChip?.busy && whileOut.active === 1 && whileOut.bait === "lumen_moss",
        `a tap while the cast is out: ${JSON.stringify({ outChip, whileOut })}`,
      );
      // A fish on (its catch card up): a tap does nothing.
      await session.eval(() => {
        window.__gw.fishing.reelInQuiet?.();
        return window.__gw.debug.instantCatch("dusk_minnow");
      });
      await session.pause(1500);
      const onState = await session.eval(() => window.__gw.progression.loop.canChangeHook());
      await tap();
      await session.pause(500);
      const whileOn = await rigNow();
      check(
        onState === false && whileOn.active === 1,
        `a tap with a fish on: ${JSON.stringify({ onState, whileOn })}`,
      );
      return `${first.text} > ${second.chip.text}; refused with a cast out and with a fish on`;
    },
  },

  {
    name: "saved rigs: the lead's gift goes in the kit, changes no rig and the tally says how to fit it; a bought leader or hook goes on the rig in use and says so",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 480_000,
    async run(session) {
      await session.sail();
      await session.catchFish("dusk_minnow");
      const gift = await tallyAndGift(session);
      const r = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          s = loop.state();
        return {
          rigs: JSON.parse(JSON.stringify(s.rigs)),
          active: s.activeRig,
          names: loop.savedRigs().rigs.map((rg) => rg.name),
          giftRig: s.lastTrip?.giftRig ?? null,
        };
      });
      // The rigs are the player's own: the gift fills none of them, and the tally says where to fit it.
      check(
        gift?.text.includes(GIFT_LINE) &&
          gift.text.includes("To fit it, press the float on the Tackle screen.") &&
          !gift.text.includes("It is on Rig"),
        `the gift block: ${JSON.stringify(gift)}`,
      );
      check(
        r.active === 0 &&
          r.giftRig === null &&
          r.rigs.every((rig) => rig.depth === "float" && rig.bait === "mireworm") &&
          JSON.stringify(r.names) === '["Cork · Worms","Cork · Worms","Cork · Worms"]',
        `the rigs after the gift: ${JSON.stringify(r)}`,
      );
      // Rig 2 in use, Chafe Gut bought in the Leader tray at Murk's: it goes on Rig 2 and the tray says so.
      const bought = await session.eval(async () => {
        const loop = window.__gw.progression.loop,
          s = loop.state();
        s.parts.includes("pike_wire") || s.parts.push("pike_wire");
        s.arrivals.shelved = [...new Set([...s.arrivals.shelved, "chafe_gut", "turnback_hook"])];
        window.__gw.debug.loop.giveClams(500);
        loop.useRig(1);
        window.__gw.ui.loop.tackle.openScreen({ from: "rack" });
        await new Promise((res) => setTimeout(res, 800));
        document.querySelector('.gw-rig-node[data-part="leader"]')?.click();
        await new Promise((res) => setTimeout(res, 800));
        document.querySelector('.gw-rig-tray .gw-rig-shop[data-buy="part:chafe_gut"]')?.click();
        await new Promise((res) => setTimeout(res, 800));
        const notes = [...document.querySelectorAll(".gw-rig-tray .gw-rig-note")].map((n) => n.textContent);
        window.__gw.ui.loop.tackle.closeScreen();
        // The Turnback Hook through the shop's own buy: its answer names the rig.
        const hook = loop.buy("part:turnback_hook");
        return {
          notes,
          hook,
          rigs: JSON.parse(JSON.stringify(loop.state().rigs)),
          fitted: { ...loop.state().fitted },
        };
      });
      check(
        bought.notes.includes("It is on Rig 2 now.") &&
          bought.hook?.ok === true &&
          bought.hook.rig === 2 &&
          bought.fitted.leader === "chafe_gut" &&
          bought.fitted.hook === "turnback_hook" &&
          bought.rigs[1].leader === "chafe_gut" &&
          bought.rigs[0].leader === "plain_knot" &&
          bought.rigs[2].hook === "mere_hook",
        `buying: ${JSON.stringify(bought)}`,
      );
      return `"${gift.text.slice(-40)}"; ${bought.notes.join(" ")}`;
    },
  },

  {
    name: "saved rigs: a rig never stores rod, reel or line; a rig whose bait has run out greys its bait and fishes on a bare hook",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 360_000,
    editSave: (save) => {
      const plain = { lure: null, bait: "mireworm", depth: "float", leader: "plain_knot", hook: "mere_hook" };
      // Rig 2 holds Cut Strip, of which there is none.
      save.meta.loop.rigs = [plain, { ...plain, bait: "cut_strip" }, plain];
      save.meta.loop.activeRig = 0;
      delete save.meta.loop.bait.mossmere.cut_strip;
    },
    async run(session) {
      await session.toHome();
      await buyAtHome(session, ["rod:1", "line:1"]);
      const tabs = await rigTabsShown(session);
      await closeTackle(session);
      check(
        tabs[1].name === "Cork · Cut Strip" &&
          tabs[1].out &&
          tabs[1].greyed &&
          !tabs[0].out &&
          !tabs[0].greyed,
        `the tabs: ${JSON.stringify(tabs)}`,
      );
      const r = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          tackle = () => JSON.stringify(loop.state().tackle),
          before = tackle();
        loop.useRig(1);
        const after = tackle();
        loop.useRig(0);
        return {
          before,
          after,
          back: tackle(),
          keys: loop.state().rigs.map((rg) => Object.keys(rg).sort().join(",")),
        };
      });
      check(
        r.before === r.after &&
          r.after === r.back &&
          r.keys.every((k) => k === "bait,depth,hook,leader,lure"),
        `the rigs touched rod, reel or line: ${JSON.stringify(r)}`,
      );
      // On the water, Rig 2 fishes bare: no bait goes on the hook, and the picture shows the bare hook.
      await session.sail();
      const bare = await session.eval(() => {
        const g = window.__gw,
          loop = g.progression.loop,
          used = loop.useRig(1);
        return { used: used.ok, bait: g.state.run?.equippedBait ?? null, fitted: loop.state().fitted.bait };
      });
      const shown = await rigScreen(session);
      await closeTackle(session);
      check(
        bare.used &&
          bare.bait === null &&
          bare.fitted === "cut_strip" &&
          shown.nodes.find((nd) => nd.part === "bait")?.key === "bare",
        `Rig 2 on the water: ${JSON.stringify({ bare, nodes: shown.nodes })}`,
      );
      return "tackle kept through two switches; Cut Strip greyed and fished bare";
    },
  },

  {
    name: "saved rigs: rigs and the rig in use survive a save and reload, and in Sporewood a rig is named by its bait or lure alone",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 360_000,
    editSave: withParts(["sounding_lead", "pike_wire"], { depth: "lead", leader: "pike_wire" }),
    async run(session, { page, browser }) {
      await session.toHome();
      const r = await session.eval(() => {
        const loop = window.__gw.progression.loop;
        const first = loop.savedRigs().rigs.map((rg) => ({ name: rg.name, leader: rg.leader }));
        loop.useRig(2);
        loop.changeHook({ lure: "seedpod_twirl" });
        return {
          first,
          names: loop.savedRigs().rigs.map((rg) => rg.name),
          rigs: JSON.parse(JSON.stringify(loop.state().rigs)),
          fitted: { ...loop.state().fitted },
        };
      });
      // Sporewood: no depth word and no leader icon; Rig 1 keeps its lead and Pike Wire for Mossmere.
      check(
        r.first[0].name === "Spore Cake" &&
          !r.first[0].leader &&
          r.rigs[0].depth === "lead" &&
          r.rigs[0].leader === "pike_wire" &&
          r.rigs[0].bait === "spore_cake" &&
          r.fitted.lure === "seedpod_twirl" &&
          r.names[2] === "Seedpod Twirl",
        `Sporewood's rigs: ${JSON.stringify(r)}`,
      );
      const tabs = await rigTabsShown(session);
      await closeTackle(session);
      check(
        JSON.stringify(tabs.map((t) => t.on)) === "[false,false,true]" && tabs[2].name === "Seedpod Twirl",
        `Sporewood's tabs: ${JSON.stringify(tabs)}`,
      );
      const saved = await session.saved();
      const again = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await again.boot();
        await again.toHome();
        const back = await again.eval(() => {
          const s = window.__gw.progression.loop.state();
          return { rigs: JSON.parse(JSON.stringify(s.rigs)), active: s.activeRig, fitted: { ...s.fitted } };
        });
        check(
          back.active === 2 &&
            JSON.stringify(back.rigs) === JSON.stringify(r.rigs) &&
            back.fitted.lure === "seedpod_twirl",
          `after the reload: ${JSON.stringify(back)} vs ${JSON.stringify(r.rigs)}`,
        );
        // Sporewood fishes the rig in use: back to Rig 1 and out on the water, the Spore Cake goes on.
        await again.eval(() => window.__gw.progression.loop.useRig(0));
        await again.sail({ water: "sporewood" });
        const run = await again.eval(() => ({
          zone: window.__gw.state.run?.zone,
          bait: window.__gw.state.run?.equippedBait ?? null,
          lure: window.__gw.state.run?.lure ?? null,
        }));
        check(
          run.zone === "sporewood" && run.bait === "spore_cake" && !run.lure,
          `Sporewood's trip: ${JSON.stringify(run)}`,
        );
        await again.collectGameErrors();
        check(!again.errors.length, `errors after reloading: ${again.errors.join("; ")}`);
      } finally {
        await again.close();
      }
      return r.names.join(", ");
    },
  },
  // ---- practice orders on Murk's Order Board (mossmere-review-addendum.md section 3) -----------------------

  {
    name: "practice orders: never without a board; with a board and no part ready, the seeded refills are exactly as before",
    fixture: "mid-mossmere",
    async run(session) {
      await session.boot();
      await practiceKit(session);
      const r = await session.eval((ALL) => {
        const P = window.__practice,
          rng = P.rng(7);
        let posted = 0,
          picked = 0;
        // No board: nothing is posted, though every part is owned and ready; the picker names no practice order.
        for (let k = 0; k < 200; k++) {
          posted += P.refill(P.loop({ board: 0, parts: ALL }), rng).length;
          const one = P.D.pickOrder(P.D, P.loop({ board: 0, parts: ALL }), {
            rng,
            listFor: P.D.orderList,
            water: "mossmere",
          });
          one?.kind === "rig" && picked++;
        }
        // The 40 seeded refills of a two-order board that the build before practice orders drew.
        const board = (parts, ready) => {
          const seeded = P.rng(12345),
            seq = [];
          for (let k = 0; k < 40; k++) {
            const l = P.loop({ board: 2, parts, ready });
            P.refill(l, seeded);
            seq.push(
              l.orders
                .map((o) => [o.speciesId, o.kind, o.n, o.cls ?? null, o.oz ?? null].join(":"))
                .join("|"),
            );
          }
          return P.hash(seq.join("\n"));
        };
        return { posted, picked, none: board([], []), notReady: board(ALL, []) };
      }, PRACTICE_PARTS);
      check(r.posted === 0 && r.picked === 0, `with no board: ${JSON.stringify(r)}`);
      check(
        r.none === BOARD_BEFORE && r.notReady === BOARD_BEFORE,
        `the seeded refills changed: ${r.none} and ${r.notReady}, expected ${BOARD_BEFORE}`,
      );
      return "no board, no order; the refills match the build before, with no part and with parts not yet ready";
    },
  },

  {
    name: "practice orders: a part Murk gives at a tally is not offered at that tally, and is from the next",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 600_000,
    editSave(save) {
      const loop = save.meta.loop;
      loop.parts = ["cork_float", "plain_knot", "mere_hook", "sounding_lead"];
      loop.home.orders = 2;
      loop.orders = [{ id: "ord_kept", speciesId: "likely_chub", kind: "count", n: 3, have: 0, said: true }];
    },
    async run(session) {
      await session.boot();
      await session.sail(SLOW_SAIL);
      await session.catchFish("dusk_minnow");
      await session.goHomeAndTally();
      await practiceKit(session);
      const r = await session.eval(() => {
        const P = window.__practice,
          D = P.D,
          live = window.__gw.progression.loop.state(),
          rng = P.rng(21),
          count = (l, n) => {
            const parts = {};
            for (let k = 0; k < n; k++) {
              const copy = JSON.parse(JSON.stringify(l));
              copy.orders = copy.orders.filter((o) => o.kind !== "rig" && o.id === "ord_kept");
              P.refill(copy, rng);
              for (const o of copy.orders) o.kind === "rig" && (parts[o.part] = (parts[o.part] || 0) + 1);
            }
            return parts;
          };
        const after = {
          parts: [...live.parts],
          ready: [...live.practice.ready],
          board: live.orders.map((o) => o.part ?? o.kind),
        };
        const thisTally = count(live, 400);
        // The next tally: the tin, given at the last one, is ready now.
        const next = JSON.parse(JSON.stringify(live));
        D.notePracticeTally(next, null);
        return { after, thisTally, nextTally: count(next, 400), nextReady: next.practice.ready };
      });
      check(r.after.parts.includes("minnow_tin"), `Murk did not give the tin: ${JSON.stringify(r.after)}`);
      check(
        JSON.stringify(r.after.ready) === '["sounding_lead"]' && !r.after.board.includes("minnow_tin"),
        `after the tally that gave the tin: ${JSON.stringify(r.after)}`,
      );
      check(
        !r.thisTally.minnow_tin && r.thisTally.sounding_lead > 0,
        `refills until the next tally: ${JSON.stringify(r.thisTally)}`,
      );
      check(
        r.nextTally.minnow_tin > 0 && r.nextReady.includes("minnow_tin"),
        `refills from the next tally: ${JSON.stringify(r)}`,
      );
      return `the tin waits a tally (${JSON.stringify(r.thisTally)}), then posts (${JSON.stringify(r.nextTally)})`;
    },
  },

  {
    name: "practice orders: a slot refills with one about 1 time in 2 before its part's order is filled and 1 in 6 after, unfilled parts first",
    fixture: "mid-mossmere",
    async run(session) {
      await session.boot();
      await practiceKit(session);
      const r = await session.eval((ALL) => {
        const P = window.__practice,
          rng = P.rng(99),
          N = 3000,
          rate = (filled) => {
            let rig = 0;
            const parts = {};
            for (let k = 0; k < N; k++) {
              const l = P.loop({ board: 1, parts: ALL, filled });
              P.refill(l, rng);
              const o = l.orders.find((x) => x.kind === "rig");
              o && (rig++, (parts[o.part] = (parts[o.part] || 0) + 1));
            }
            return { rate: rig / N, parts };
          };
        return { before: rate([]), after: rate(ALL), tinFilled: rate(["minnow_tin"]) };
      }, PRACTICE_PARTS);
      const all = (parts) => PRACTICE_PARTS.every((p) => parts[p] > 0);
      check(
        Math.abs(r.before.rate - 0.5) < 0.04 && all(r.before.parts),
        `never filled: ${JSON.stringify(r.before)}`,
      );
      check(
        Math.abs(r.after.rate - 1 / 6) < 0.03 && all(r.after.parts),
        `all filled: ${JSON.stringify(r.after)}`,
      );
      check(
        Math.abs(r.tinFilled.rate - 0.5) < 0.04 && !r.tinFilled.parts.minnow_tin,
        `the tin's filled, the rest not: ${JSON.stringify(r.tinFilled)}`,
      );
      return `before ${r.before.rate.toFixed(3)}, after ${r.after.rate.toFixed(3)}, a filled part waits while others are unfilled`;
    },
  },

  {
    name: "practice orders: never two on the board at once",
    fixture: "mid-mossmere",
    async run(session) {
      await session.boot();
      await practiceKit(session);
      const r = await session.eval((ALL) => {
        const P = window.__practice,
          rng = P.rng(5);
        let most = 0,
          withOne = 0;
        // A three-order board refilled from empty, and one board kept a long while, an order taken off each time.
        for (let k = 0; k < 600; k++) {
          const l = P.loop({ board: 3, parts: ALL });
          P.refill(l, rng);
          const n = l.orders.filter((o) => o.kind === "rig").length;
          (most = Math.max(most, n)), n === 1 && withOne++;
        }
        const l = P.loop({ board: 3, parts: ALL });
        for (let k = 0; k < 600; k++) {
          l.orders.splice(Math.floor(rng() * l.orders.length), 1);
          P.refill(l, rng);
          most = Math.max(most, l.orders.filter((o) => o.kind === "rig").length);
        }
        return { most, withOne, size: l.orders.length };
      }, PRACTICE_PARTS);
      check(
        r.most === 1 && r.withOne > 0 && r.size === 3,
        `practice orders on the board: ${JSON.stringify(r)}`,
      );
      return `at most one (${r.withOne} of 600 fresh boards had one)`;
    },
  },

  {
    name: "practice orders: the right fish taken on the part fills it and pays double; taken the wrong way it pays the ordinary price and the order stays",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 600_000,
    editSave(save) {
      const loop = save.meta.loop;
      loop.parts = ["cork_float", "plain_knot", "mere_hook", "turnback_hook"];
      loop.fitted.hook = "turnback_hook";
      loop.home.orders = 1;
      loop.orders = [PRACTICE_CARP];
      loop.practice = { filled: [], ready: ["turnback_hook"] };
    },
    async run(session) {
      await session.boot();
      // The matcher: any size, only the stated way, and only that fish.
      const matched = await session.eval((order) => {
        const D = window.__gw.data,
          rig = (r) => ({ bait: "mireworm", lead: !1, hook: null, leader: null, ...r }),
          fish = (speciesId, castRig, more = {}) => ({ speciesId, sizeClass: "small", castRig, ...more });
        const pairs = {
          rightSmall: fish("weeping_carp", rig({ hook: "turnback_hook" })),
          wrongHook: fish("weeping_carp", rig()),
          noRecord: fish("weeping_carp", undefined),
          otherFish: fish("overbold_bass", rig({ hook: "turnback_hook" })),
          giant: fish("weeping_carp", rig({ hook: "turnback_hook" }), { giant: true }),
        };
        const out = Object.fromEntries(
          Object.entries(pairs).map(([k, f]) => [k, D.orderMatches(D, order, f)]),
        );
        const way = (r, castRig) =>
          D.orderMatches(D, { ...order, speciesId: "x", rig: r }, fish("x", castRig));
        out.minnow = way({ bait: "live_minnow" }, rig({ bait: "live_minnow", lead: true }));
        out.minnowWrong = way({ bait: "live_minnow" }, rig());
        out.bottom = way({ depth: "bottom" }, rig({ lead: true }));
        out.bottomWrong = way({ depth: "bottom" }, rig());
        out.gut = way({ leader: "chafe_gut" }, rig({ leader: "chafe_gut" }));
        out.gutWrong = way({ leader: "chafe_gut" }, rig({ leader: "pike_wire" }));
        return out;
      }, PRACTICE_CARP);
      const want = {
        rightSmall: true,
        wrongHook: false,
        noRecord: false,
        otherFish: false,
        giant: false,
        minnow: true,
        minnowWrong: false,
        bottom: true,
        bottomWrong: false,
        gut: true,
        gutWrong: false,
      };
      for (const [k, v] of Object.entries(want))
        check(matched[k] === v, `${k}: ${matched[k]}, expected ${v}`);
      // On the water: a carp on the Turnback Hook, then a carp on the Mere Hook, both kept and sold.
      await session.sail(SLOW_SAIL);
      const land = async () => {
        const landed = await hookAndPlayOut(session, "weeping_carp", "land", { z: 0 });
        check(landed.landed === "weeping_carp", `the carp was not landed: ${JSON.stringify(landed)}`);
        check(await session.clickButton(/^\d?Keep\b/), "no Keep on the carp's card");
        await session.pause(800);
        await session.closeGuides(8000);
      };
      await land();
      await session.eval(() => (window.__gw.progression.loop.state().fitted.hook = "mere_hook"));
      await land();
      const creel = await session.eval(() =>
        window.__gw.state.run.creel
          .filter((f) => f.speciesId === "weeping_carp")
          .map((f) => ({ uid: f.uid, castRig: f.castRig ?? null })),
      );
      check(
        creel.length === 2 && creel[0].castRig?.hook === "turnback_hook" && creel[1].castRig?.hook === null,
        `the carps' records: ${JSON.stringify(creel)}`,
      );
      await session.goHomeAndTally();
      const after = await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        return {
          lines: s.lastTrip.lines.map((l) => ({
            uid: l.uid,
            base: l.base,
            clams: l.clams,
            order: !!l.order,
          })),
          filled: [...s.practice.filled],
          board: s.orders.map((o) => o.id),
        };
      });
      const right = after.lines.find((l) => l.uid === creel[0].uid),
        wrong = after.lines.find((l) => l.uid === creel[1].uid);
      check(
        right?.order && right.clams === right.base * 2,
        `the carp on the Turnback: ${JSON.stringify(right)}`,
      );
      check(
        wrong && !wrong.order && wrong.clams === wrong.base,
        `the carp on the Mere Hook: ${JSON.stringify(wrong)}`,
      );
      check(
        JSON.stringify(after.filled) === '["turnback_hook"]' && !after.board.includes(PRACTICE_CARP.id),
        `after the tally: ${JSON.stringify(after)}`,
      );
      // Had only the wrong carp come in, the order would stay: the tally's own matcher.
      const kept = await session.eval(
        ([order, uid]) => {
          const D = window.__gw.data;
          return D.orderMatches(D, order, { speciesId: "weeping_carp", castRig: { hook: null }, uid });
        },
        [PRACTICE_CARP, creel[1].uid],
      );
      check(kept === false, "the wrong carp matched the order");
      return `paid ${right.clams} for ${right.base} on the Turnback, ${wrong.clams} on the Mere Hook; the part is filled`;
    },
  },

  {
    name: "practice orders: the sturgeon is named only with Under the Span owned, and a part with two fish names either",
    fixture: "mid-mossmere",
    async run(session) {
      await session.boot();
      await practiceKit(session);
      const r = await session.eval(() => {
        const P = window.__practice,
          rng = P.rng(13),
          fishFor = (parts, places) => {
            const seen = {};
            for (let k = 0; k < 1500; k++) {
              const l = P.loop({ board: 1, parts, places });
              P.refill(l, rng);
              for (const o of l.orders)
                o.kind === "rig" && (seen[o.speciesId] = (seen[o.speciesId] || 0) + 1);
            }
            return seen;
          };
        return {
          lead: fishFor(["sounding_lead"], ["lily_maze"]),
          leadSpan: fishFor(["sounding_lead"], ["lily_maze", "under_the_span"]),
          tin: fishFor(["minnow_tin"], ["lily_maze"]),
        };
      });
      check(
        JSON.stringify(Object.keys(r.lead)) === '["rustfin_sucker"]',
        `the lead without Under the Span: ${JSON.stringify(r.lead)}`,
      );
      check(
        r.leadSpan.rustfin_sucker > 0 &&
          r.leadSpan.bridgechain_sturgeon > 0 &&
          Object.keys(r.leadSpan).length === 2,
        `the lead with Under the Span: ${JSON.stringify(r.leadSpan)}`,
      );
      check(
        r.tin.mossback_perch > 0 && r.tin.milkeye_perch > 0 && Object.keys(r.tin).length === 2,
        `the tin: ${JSON.stringify(r.tin)}`,
      );
      return `lead ${JSON.stringify(r.lead)}, with the chart ${JSON.stringify(r.leadSpan)}, tin ${JSON.stringify(r.tin)}`;
    },
  },

  {
    name: "practice orders: a posted one survives a save and reload with its part, and an old save loads with none filled",
    fixture: "mid-mossmere",
    debug: true,
    async run(session, { page, browser }) {
      await session.boot();
      await session.toHome();
      await practiceKit(session);
      const posted = await session.eval((ALL) => {
        const P = window.__practice,
          live = window.__gw.progression.loop,
          s = live.state(),
          rng = P.rng(3),
          loaded = JSON.parse(JSON.stringify(s.practice ?? null));
        s.home.orders = 1;
        for (const id of ALL) s.parts.includes(id) || s.parts.push(id);
        s.practice.ready = [...ALL];
        for (let k = 0; k < 50 && !s.orders.some((o) => o.kind === "rig"); k++) {
          s.orders = [];
          P.refill(s, rng);
        }
        const order = s.orders.find((o) => o.kind === "rig") ?? null;
        return {
          loaded,
          order: JSON.parse(JSON.stringify(order)),
          text: live.orders().find((o) => o.id === order?.id)?.text,
        };
      }, PRACTICE_PARTS);
      check(
        JSON.stringify(posted.loaded) === '{"filled":[],"ready":[]}',
        `the old save's practice record: ${JSON.stringify(posted.loaded)}`,
      );
      check(
        posted.order?.part && posted.order.rig,
        `no practice order was posted: ${JSON.stringify(posted)}`,
      );
      const saved = await session.saved();
      const again = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await again.boot();
        await again.toHome();
        const back = await again.eval((id) => {
          const loop = window.__gw.progression.loop,
            s = loop.state();
          return {
            order: JSON.parse(JSON.stringify(s.orders.find((o) => o.id === id) ?? null)),
            text: loop.orders().find((o) => o.id === id)?.text,
            practice: JSON.parse(JSON.stringify(s.practice)),
          };
        }, posted.order.id);
        const same = ["speciesId", "kind", "n", "part"].every((k) => back.order?.[k] === posted.order[k]);
        check(
          same &&
            JSON.stringify(back.order.rig) === JSON.stringify(posted.order.rig) &&
            back.text === posted.text,
          `after the reload: ${JSON.stringify(back)} vs ${JSON.stringify(posted)}`,
        );
        check(
          back.practice.ready.length === PRACTICE_PARTS.length,
          `the ready parts: ${JSON.stringify(back.practice)}`,
        );
        await again.collectGameErrors();
        check(!again.errors.length, `errors after reloading: ${again.errors.join("; ")}`);
      } finally {
        await again.close();
      }
      return `"${posted.text}" kept`;
    },
  },

  {
    name: "practice orders: in Sporewood Mossmere's parts post none, and Murk's two gifts there post theirs, a drift fish caught in the spore drift and a fish taken on a Capseed, each filled only the stated way",
    fixture: "sporewood-crossed",
    async run(session) {
      await session.boot();
      await practiceKit(session);
      const r = await session.eval(
        ([ALL, OWN]) => {
          const P = window.__practice,
            D = P.D,
            board = (parts) => {
              const seeded = P.rng(4242),
                seq = [];
              for (let k = 0; k < 200; k++) {
                const l = P.loop({ board: 2, parts });
                P.refill(l, seeded, "sporewood");
                seq.push(...l.orders);
              }
              return seq;
            },
            none = board([]).map((o) => `${o.speciesId}:${o.kind}`),
            moss = board(ALL).map((o) => `${o.speciesId}:${o.kind}`),
            own = board(OWN).filter((o) => o.kind === "rig"),
            byPart = {};
          for (const o of own) (byPart[o.part] ||= new Set()).add(`${o.speciesId}|${JSON.stringify(o.rig)}`);
          const text = own.slice(0, 40).map((o) => D.orderBoardText(D, o));
          return {
            same: JSON.stringify(none) === JSON.stringify(moss),
            mossRig: moss.some((o) => o.endsWith(":rig")),
            parts: Object.fromEntries(Object.entries(byPart).map(([k, v]) => [k, [...v]])),
            text: [...new Set(text)],
            match: {
              drift: D.castRigMatches({ depth: "drift" }, { drift: true, lead: false, bait: "spore_cake" }),
              float: D.castRigMatches({ depth: "drift" }, { drift: false, lead: false, bait: "spore_cake" }),
              lead: D.castRigMatches({ depth: "drift" }, { drift: false, lead: true, bait: "spore_cake" }),
              seed: D.castRigMatches({ bait: "capseed" }, { drift: false, bait: "capseed" }),
              cake: D.castRigMatches({ bait: "capseed" }, { drift: true, bait: "spore_cake" }),
              bottom: D.castRigMatches({ depth: "bottom" }, { drift: true, lead: false }),
            },
          };
        },
        [PRACTICE_PARTS, [DRIFT_FLOAT, SEED_POUCH]],
      );
      check(r.same && !r.mossRig, `Mossmere's parts moved Sporewood's board: ${JSON.stringify(r)}`);
      const want = {
        drift_float: ["netcloud_fry", "falsesmile_barb", "lostsea_mackerel"],
        seed_pouch: ["sporebelly_puffer", "falsesmile_barb", "velvet_ray"],
      };
      for (const [part, fish] of Object.entries(want)) {
        const seen = r.parts[part] || [];
        check(seen.length > 0, `no ${part} order in 200 refills: ${JSON.stringify(r.parts)}`);
        for (const entry of seen) {
          const [id, rig] = entry.split("|");
          check(fish.includes(id), `${part} named ${id}`);
          check(
            rig === (part === DRIFT_FLOAT ? '{"depth":"drift"}' : '{"bait":"capseed"}'),
            `${part}'s order asks ${rig}`,
          );
        }
      }
      check(
        r.text.some((t) => /^An? .+, caught in the spore drift\.$/.test(t)) &&
          r.text.some((t) => /^An? .+, taken on a Capseed\.$/.test(t)),
        `the board's words: ${JSON.stringify(r.text)}`,
      );
      check(
        sameJson(r.match, { drift: true, float: false, lead: false, seed: true, cake: false, bottom: false }),
        `which catches fill them: ${JSON.stringify(r.match)}`,
      );
      return r.text.slice(0, 2).join(" / ");
    },
  },

  {
    name: 'practice orders: Murk says each of the six table lines, the board shows it without "Bring me", and it is said apart from the other orders',
    fixture: "mid-mossmere",
    async run(session) {
      await session.boot();
      await practiceKit(session);
      const r = await session.eval(
        (table) => {
          const D = window.__practice.D,
            order = ([part, speciesId], k) => ({
              id: `o${k}`,
              speciesId,
              kind: "rig",
              n: 1,
              have: 0,
              part,
              rig: { ...D.LOOP.orders.practice.mossmere.parts[part].rig },
            }),
            orders = table.map(order),
            others = [
              { id: "a", speciesId: "likely_chub", kind: "count", n: 2, have: 0 },
              { id: "b", speciesId: "dusk_minnow", kind: "count", n: 1, have: 0 },
            ];
          return {
            said: orders.map((o) => D.orderLine(D, [o]).line),
            board: orders.map((o) => D.orderBoardText(D, o)),
            plain: D.orderLine(D, others).line,
            mixed: D.orderLine(D, [...others, orders[0]]).line,
          };
        },
        PRACTICE_TABLE.map(([part, fish]) => [part, fish]),
      );
      PRACTICE_TABLE.forEach(([, , line], k) => {
        check(r.said[k] === line, `Murk says "${r.said[k]}", expected "${line}"`);
        const shown = line.replace(/^Could you bring me a(.*), please\?$/, "A$1.");
        check(r.board[k] === shown, `the board shows "${r.board[k]}", expected "${shown}"`);
        // The voice's measures: at most 25 words, plain punctuation.
        check(line.split(/\s+/).length <= 25 && !/[;–—×+]/.test(line), `"${line}" breaks the voice`);
      });
      // With other orders, theirs is said first as it always was, then the practice order's line on its own.
      const mixed = `${r.plain} ${PRACTICE_TABLE[0][2]}`;
      check(
        /^Could you bring me 2 .* and a Dusk Minnow, please\?$/.test(r.plain) && r.mixed === mixed,
        `with other orders: "${r.mixed}", expected "${mixed}"`,
      );
      return r.board.join(" / ");
    },
  },

  {
    name: "lake kits: the first tow sets Mossmere's kit and purse aside whole, and Sporewood starts from a new game's kit and clams",
    fixture: "legend-sold",
    debug: true,
    editSave: withParts(["sounding_lead", "pike_wire"], { depth: "lead", leader: "pike_wire" }),
    async run(session) {
      await session.toHome();
      await fillMossmereKit(session);
      const before = await kitNow(session);
      check(before.water === "mossmere" && sameJson(before.kits, {}), `before: ${JSON.stringify(before)}`);
      await towKit(session, "sporewood");
      const after = await kitNow(session);
      const grip = await shelfAndGrip(session);
      check(
        sameJson(after.kits.mossmere, before.kit),
        `Mossmere's kit was not set aside whole: ${JSON.stringify(after.kits.mossmere)} vs ${JSON.stringify(before.kit)}`,
      );
      const k = after.kit;
      check(
        k.clams === 0 &&
          sameJson(k.tackle, { rod: 0, line: 0, reel: 0 }) &&
          k.holdSlots === 3 &&
          sameJson(k.raft, { oars: 0, keel: 0, lantern: 0 }) &&
          Object.values(k.carry).every((v) => typeof v === "object" || v === 0) &&
          Object.values(k.carry.raft).every((v) => v === 0) &&
          sameJson(k.parts, NEW_GAME_PARTS) &&
          k.activeRig === 0 &&
          k.rigs.every((r) => r.bait === "spore_cake" && !r.lure && r.depth === "float") &&
          k.fitted.bait === "spore_cake" &&
          k.fitted.leader === "plain_knot" &&
          k.fitted.hook === "mere_hook",
        `Sporewood's kit is not a new game's: ${JSON.stringify(k)}`,
      );
      check(
        after.gearWater === "sporewood" &&
          after.bait.sporewood?.spore_cake === 10 &&
          sameJson(after.bait.mossmere, before.bait.mossmere) &&
          !after.kits.sporewood,
        `bait or the gear pointer: ${JSON.stringify(after)}`,
      );
      // Nothing of Mossmere's tackle is carried: no Grip but the Wick's own, and Sporewood's own shelf.
      check(
        grip.grip.rod === 0 && grip.grip.line === 0 && grip.grip.reel === 0,
        `carried Grip in Sporewood: ${JSON.stringify(grip.grip)}`,
      );
      check(
        ["rod:1", "line:1", "reel:1"].every((id) =>
          grip.items.some((i) => i.startsWith(id + ":") && /:(stalkwood|rootthread|capwheel):sale$/.test(i)),
        ),
        `Sporewood's shelf: ${grip.items}`,
      );
      return `set aside ${before.kit.clams} clams and rod ${before.kit.tackle.rod}; Sporewood starts plain`;
    },
  },

  {
    name: "lake kits: tow back and Mossmere's tiers, parts, rigs, fitted, bait, raft, creel and clams are exactly as left; tow again and Sporewood's are",
    fixture: "legend-sold",
    debug: true,
    editSave: withParts(["sounding_lead", "pike_wire"], { depth: "lead", leader: "pike_wire" }),
    async run(session) {
      await session.toHome();
      await fillMossmereKit(session);
      const moss = await kitNow(session);
      await towKit(session, "sporewood");
      // Sporewood's own kit gets something in it too: clams, a rod and a creel, and the lure on Rig 3.
      await buyAtHome(session, ["rod:1", "hold:4"]);
      await session.eval(() => {
        const loop = window.__gw.progression.loop;
        loop.useRig(2);
        loop.changeHook({ lure: "seedpod_twirl" });
      });
      const spore = await kitNow(session);
      check(
        spore.kit.tackle.rod === 1 && spore.kit.holdSlots === 4,
        `Sporewood's buys: ${JSON.stringify(spore.kit)}`,
      );
      await towKit(session, "mossmere");
      const back = await kitNow(session);
      check(
        sameJson(back.kit, moss.kit) &&
          sameJson(back.bait.mossmere, moss.bait.mossmere) &&
          back.gearWater === "mossmere",
        `Mossmere after the trip: ${JSON.stringify(back.kit)} vs ${JSON.stringify(moss.kit)}`,
      );
      check(
        sameJson(back.kits.sporewood, spore.kit),
        `Sporewood set aside: ${JSON.stringify(back.kits.sporewood)}`,
      );
      await towKit(session, "sporewood");
      const again = await kitNow(session);
      check(
        sameJson(again.kit, spore.kit) && sameJson(again.bait.sporewood, spore.bait.sporewood),
        `Sporewood again: ${JSON.stringify(again.kit)} vs ${JSON.stringify(spore.kit)}`,
      );
      check(
        sameJson(again.kits.mossmere, moss.kit),
        `Mossmere set aside again: ${JSON.stringify(again.kits)}`,
      );
      return `Mossmere ${moss.kit.clams} clams, Sporewood ${spore.kit.clams}, both kept`;
    },
  },

  {
    name: "lake kits: Hob's Lamp, the journal, the hunt record, looks, charts, finds and the home are the same before and after tows",
    fixture: "legend-sold",
    debug: true,
    async run(session) {
      await session.toHome();
      const record = () =>
        session.eval(() => {
          const g = window.__gw,
            s = g.progression.loop.state();
          return JSON.stringify({
            relics: s.relics,
            journal: g.state.meta.journal,
            hunt: s.hunt,
            looks: s.looks,
            lakes: s.maps.lakes,
            places: s.maps.places,
            prints: s.prints,
            finds: s.finds,
            found: s.found,
            home: s.home,
            lures: s.lures.filter((id) => id !== "seedpod_twirl"),
          });
        });
      const before = await record();
      check(before.includes("hobs_lamp"), "the save has no Hob's Lamp");
      await towKit(session, "sporewood");
      const there = await record();
      await towKit(session, "mossmere");
      const back = await record();
      check(there === before, `changed by the tow: ${there} vs ${before}`);
      check(back === before, `changed by the tow back: ${back} vs ${before}`);
      return "relics, journal, hunt, looks, charts, finds and home unchanged";
    },
  },

  {
    name: "lake kits: after a Sporewood visit, Murk's Tackle and Raft shelf in Mossmere lists the same items at the same prices, and the fitted tackle's Grip is the same",
    fixture: "legend-sold",
    debug: true,
    async run(session) {
      await session.toHome();
      await buyAtHome(session, ["rod:1", "line:1", "line:2", "hold:4"]);
      // The shelf as Murk lays it out on a later visit, not marking what was just bought (a trip's start
      // empties that list; the trip itself is not started).
      await session.eval(() => void window.__gw.progression.loop.createTrip({ startZone: "mossmere" }));
      const before = await shelfAndGrip(session);
      await towKit(session, "sporewood");
      const there = await shelfAndGrip(session);
      // Buying in Sporewood moves Sporewood's tiers only.
      await buyAtHome(session, ["rod:1", "rod:2", "reel:1", "oars:1"]);
      await towKit(session, "mossmere");
      const after = await shelfAndGrip(session);
      check(!sameJson(there.items, before.items), `Sporewood showed Mossmere's shelf: ${there.items}`);
      check(sameJson(after.items, before.items), `Mossmere's shelf: ${after.items} vs ${before.items}`);
      check(
        sameJson(after.grip, before.grip),
        `Mossmere's Grip: ${JSON.stringify(after.grip)} vs ${JSON.stringify(before.grip)}`,
      );
      return `${after.items.length} shelf rows the same; line Grip ${after.grip.line}`;
    },
  },

  {
    name: "lake kits, old save never towed: it loads unchanged with no stored kits",
    fixture: "mid-mossmere",
    debug: true,
    async run(session, { fixture }) {
      await session.toHome();
      const now = await kitNow(session);
      const was = fixture.meta.loop;
      check(sameJson(now.kits, {}) && now.gearWater === "mossmere", `kits: ${JSON.stringify(now)}`);
      for (const k of ["clams", "tackle", "holdSlots", "raft"])
        check(
          sameJson(now.kit[k], was[k]),
          `${k}: ${JSON.stringify(now.kit[k])} vs ${JSON.stringify(was[k])}`,
        );
      return `clams ${now.kit.clams}, kept`;
    },
  },

  {
    name: "lake kits, old save towed and in Sporewood: it keeps all it holds there, and Mossmere's kit is read back from the tow's record",
    fixture: "sporewood-crossed",
    debug: true,
    async run(session, { fixture }) {
      await session.toHome();
      const now = await kitNow(session);
      const was = fixture.meta.loop;
      check(now.water === "sporewood" && now.gearWater === "sporewood", `where: ${JSON.stringify(now)}`);
      for (const k of ["clams", "tackle", "holdSlots", "raft", "carry"])
        check(
          sameJson(now.kit[k], was[k]),
          `${k}: ${JSON.stringify(now.kit[k])} vs ${JSON.stringify(was[k])}`,
        );
      // The fixture bought the Ashwood rod before its tow, so its record carries a third of the Ashwood's Grip.
      const moss = now.kits.mossmere;
      check(
        moss && moss.tackle.rod === 1 && moss.tackle.line === 0 && moss.clams === 0 && moss.carry.rod === 0,
        `Mossmere's kit: ${JSON.stringify(moss)}`,
      );
      await towKit(session, "mossmere");
      const home = await shelfAndGrip(session);
      check(
        home.items.some((i) => /^rod:2:\d+:-:sale$/.test(i)) &&
          !home.items.some((i) => /stalkwood|amberheart/.test(i)),
        `Mossmere's shelf: ${home.items}`,
      );
      return `Sporewood kept ${now.kit.clams} clams; Mossmere's rod ${moss.tackle.rod}`;
    },
  },

  {
    name: "lake kits, old save towed and back in Mossmere: Sporewood's pieces wait in Sporewood, Mossmere's own come back, clams stay",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: (save) => {
      const loop = save.meta.loop;
      loop.barge.water = "mossmere";
      loop.tackle = { rod: 1, line: 1, reel: 0 };
    },
    async run(session, { fixture }) {
      await session.toHome();
      const now = await kitNow(session);
      const was = fixture.meta.loop;
      check(now.water === "mossmere" && now.gearWater === "mossmere", `where: ${JSON.stringify(now)}`);
      check(now.kit.clams === was.clams, `clams: ${now.kit.clams} vs ${was.clams}`);
      check(
        sameJson(now.kit.tackle, { rod: 1, line: 0, reel: 0 }) && now.kit.carry.rod === 0,
        `Mossmere's tackle: ${JSON.stringify(now.kit)}`,
      );
      const away = now.kits.sporewood;
      check(
        away &&
          sameJson(away.tackle, { rod: 1, line: 1, reel: 0 }) &&
          sameJson(away.carry, was.carry) &&
          away.holdSlots === was.holdSlots &&
          away.clams === 0,
        `Sporewood's kit: ${JSON.stringify(away)}`,
      );
      const home = await shelfAndGrip(session);
      check(
        !home.items.some((i) => /stalkwood|rootthread|capwheel/.test(i)),
        `Mossmere's shelf: ${home.items}`,
      );
      await towKit(session, "sporewood");
      const there = await kitNow(session);
      check(
        sameJson(there.kit.tackle, { rod: 1, line: 1, reel: 0 }),
        `Sporewood again: ${JSON.stringify(there.kit)}`,
      );
      return `Mossmere rod ${now.kit.tackle.rod}, Sporewood rod and line waiting`;
    },
  },

  {
    name: "lake kits: a save and reload in Sporewood keeps both kits",
    fixture: "legend-sold",
    debug: true,
    async run(session, { page, browser }) {
      await session.toHome();
      await fillMossmereKit(session);
      await towKit(session, "sporewood");
      await buyAtHome(session, ["rod:1"]);
      const before = await kitNow(session);
      const saved = await session.saved();
      const again = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await again.boot();
        await again.toHome();
        const after = await kitNow(again);
        check(
          after.water === "sporewood" && sameJson(after.kit, before.kit) && sameJson(after.kits, before.kits),
          `after the reload: ${JSON.stringify(after)} vs ${JSON.stringify(before)}`,
        );
        await again.collectGameErrors();
        check(!again.errors.length, `errors after reloading: ${again.errors.join("; ")}`);
      } finally {
        await again.close();
      }
      return `Sporewood ${before.kit.clams} clams, Mossmere ${before.kits.mossmere.clams} waiting`;
    },
  },

  {
    name: "lake kits: the 900 bounty is paid at Mossmere's tally into Mossmere's purse, and waits there through a tow",
    fixture: "legend-sold",
    debug: true,
    editSave: unsold(),
    async run(session) {
      await session.toHome();
      const r = await session.eval(() => {
        const g = window.__gw,
          loop = g.progression.loop,
          s = loop.state(),
          h = s.hunt.mossmere,
          start = s.clams;
        // She was landed this evening: the tally pays the bounty.
        h.landed = s.evenings + 1;
        h.bountyPaid = false;
        // Her landing lays down Sporewood's chart (layMonsterChart); here it is laid by hand.
        s.maps.lakes.includes("sporewood") || s.maps.lakes.push("sporewood");
        const run = loop.createTrip({ startZone: "mossmere" });
        g.state.run = run;
        loop.endTrip();
        g.state.run = null;
        return { start, paid: s.clams, zone: run?.zone };
      });
      check(r.zone === "mossmere" && r.paid === r.start + 900, `the tally: ${JSON.stringify(r)}`);
      await session.closeGuides(5000);
      await towKit(session, "sporewood");
      const there = await kitNow(session);
      check(
        there.kits.mossmere.clams === r.paid && there.kit.clams === 0,
        `after the tow: ${JSON.stringify({ moss: there.kits.mossmere.clams, here: there.kit.clams })}`,
      );
      return `${r.start} + 900 = ${r.paid}, waiting in Mossmere`;
    },
  },

  // ---- Mossmere's local kinds (the review addendum, section 6) ----------------------------------------------
  {
    name: "local kinds: a seeded run of bites is as before away from their four homes and in her water, and in a home only its base fish's bites change, to its local kind",
    fixture: "legend-sold",
    debug: true,
    timeoutMs: 480_000,
    async run(session) {
      // Hob's Lamp is taken away, as in the build the sequences were recorded on.
      await dropLamp(session);
      await session.sail();
      const want = JSON.parse(readFileSync(join(FIXTURES_DIR, "bite-sequence-homes.json"), "utf8"));
      const seen = {};
      let same = 0;
      for (const [key, letters] of Object.entries(want.sequences)) {
        const [spot, light, bait] = key.split("|");
        const at = want.spots[spot];
        const got = await session.eval(
          ([at, light, bait, n, seed]) => {
            const g = window.__gw,
              d = g.debug;
            if (at && at.x != null) g.player.teleport({ x: at.x, z: at.z }, 0);
            d.setPhase(light);
            d.fishSeed(seed);
            const seq = [];
            for (let k = 0; k < n; k++) {
              const r = d.fishPoolRoll(1, { place: at?.place ?? null, bait });
              seq.push(r?.mist ? `mist:${r.mist}` : Object.keys(r?.counts ?? {})[0]);
            }
            return seq;
          },
          [at, light, bait, letters.length, want.seed],
        );
        // The Buoy Lights are a place only at night: by day they are open water, no home.
        const home = spot === "buoy_lights" && light !== "gloomtide" ? null : LOCAL_HOMES[spot] || null;
        [...letters].forEach((letter, i) => {
          const before = want.kinds[SEQUENCE_LETTERS.indexOf(letter)];
          if (got[i] === before) return void same++;
          check(
            home && got[i] === home && before === LOCAL_BASES[home],
            `${key}: bite ${i} drew ${got[i]}, the build before drew ${before}`,
          );
          seen[home] = (seen[home] || 0) + 1;
        });
      }
      check(
        Object.keys(LOCAL_BASES).every((id) => seen[id] > 0),
        `a local kind never bit in its home: ${JSON.stringify(seen)}`,
      );
      // The exact share: a quarter of the base fish's bites in its home, none anywhere else.
      const shares = await session.eval((spots) => {
        const g = window.__gw,
          d = g.debug,
          out = {};
        for (const [name, at, light, bait] of spots) {
          if (at.x != null) g.player.teleport({ x: at.x, z: at.z }, 0);
          d.setPhase(light);
          out[name] = d.fishPoolRoll(0, { place: at.place ?? null, bait })?.shares ?? null;
        }
        return out;
      }, LOCAL_SHARE_SPOTS);
      for (const [name, s] of Object.entries(shares)) {
        const kinds = Object.keys(LOCAL_BASES).filter((id) => s?.[id] > 0);
        const home = LOCAL_SHARE_SPOTS.find((x) => x[0] === name)[4];
        check(
          JSON.stringify(kinds) === JSON.stringify(home ? [home] : []),
          `${name}: local kinds ${JSON.stringify(kinds)}, expected ${home || "none"}`,
        );
        if (!home) continue;
        const share = s[home] / (s[home] + s[LOCAL_BASES[home]]);
        check(near(share, 0.25, 1e-9), `${name}: ${home} takes ${share} of the ${LOCAL_BASES[home]}'s bites`);
      }
      // Her water: no local kind there, even where a home would reach it (the rule itself).
      const rule = await session.eval(() => {
        const at = window.__gw.data.localKindAt;
        return {
          stones: at("dusk_minnow", { area: "stones", x: 30, z: 30, light: "calm" }),
          stonesInHerWater: at("dusk_minnow", { area: "stones", x: -4, z: -9, light: "calm" }),
          herPlace: at("dusk_minnow", { area: "stones", castPlace: "bell_pool", light: "calm" }),
          span: at("dusk_minnow", { place: "under_the_span", light: "gloomtide" }),
          spanInHerWater: at("dusk_minnow", { place: "under_the_span", x: -6, z: -12, light: "calm" }),
          buoyNight: at("lampsipper", { place: "buoy_lights", light: "gloomtide" }),
          buoyDay: at("lampsipper", { place: "buoy_lights", light: "calm" }),
          sporewood: at("dusk_minnow", { water: "sporewood", area: "stones", light: "calm" }),
        };
      });
      check(
        JSON.stringify(rule) ===
          JSON.stringify({
            stones: "stone_minnow",
            stonesInHerWater: null,
            herPlace: null,
            span: "archshade_minnow",
            spanInHerWater: null,
            buoyNight: "buoy_rudd",
            buoyDay: null,
            sporewood: null,
          }),
        `the rule: ${JSON.stringify(rule)}`,
      );
      return `${same} bites as before; changed in their homes: ${JSON.stringify(seen)}`;
    },
  },

  {
    name: "local kinds: with Hob's Lamp a local kind never caught takes 3 in 8 of its base fish's bites, and 1 in 4 once caught, and the total does not change",
    fixture: "legend-sold",
    debug: true,
    async run(session) {
      await session.sail();
      const roll = () =>
        session.eval(() => {
          const d = window.__gw.debug;
          d.setPhase("calm");
          return d.fishPoolRoll(0, { place: "under_the_span", bait: "mireworm" }).shares;
        });
      const lamp = await session.eval(() =>
        window.__gw.progression.loop.state().relics.includes("hobs_lamp"),
      );
      check(lamp, "the save has no Hob's Lamp");
      const unmet = await roll();
      await session.eval(() => (window.__gw.state.meta.journal.archshade_minnow = { caught: 1 }));
      const met = await roll();
      const share = (s) => s.archshade_minnow / (s.archshade_minnow + s.dusk_minnow);
      check(near(share(unmet), 3 / 8, 1e-9), `never caught: ${share(unmet)}`);
      check(near(share(met), 1 / 4, 1e-9), `caught: ${share(met)}`);
      check(
        near(unmet.archshade_minnow + unmet.dusk_minnow, met.archshade_minnow + met.dusk_minnow, 1e-12) &&
          near(unmet.mossback_perch, met.mossback_perch, 1e-12),
        `the minnows' total or another fish's share moved: ${JSON.stringify({ unmet, met })}`,
      );
      return `${share(unmet).toFixed(3)} never caught, ${share(met).toFixed(3)} caught`;
    },
  },

  {
    name: "local kinds: a small Stone or Archshade Minnow shows Into the tin and goes in as a Live Minnow",
    fixture: "mid-mossmere",
    debug: true,
    editSave: withTin,
    timeoutMs: 360_000,
    async run(session) {
      await session.sail();
      const seen = [];
      for (const [k, id] of ["stone_minnow", "archshade_minnow"].entries()) {
        const card = await catchCard(session, id, -1.5);
        check(card.tin === `Into the tin (${3 - k} left)`, `${id}: the button reads ${card.tin}`);
        await session.clickButton(/^Into the tin/);
        await session.pause(1200);
        await session.closeGuides(4000);
        const live = await liveInRun(session);
        check(live === k + 1, `after the ${id}: ${live} Live Minnows`);
        seen.push(card.tin);
      }
      // The other two never offer it.
      const rule = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          fish = (speciesId) => ({ uid: `t-${speciesId}`, speciesId, sizeClass: "small" });
        return { carp: loop.tinRoom(fish("mirror_carp")), rudd: loop.tinRoom(fish("buoy_rudd")) };
      });
      check(rule.carp === null && rule.rudd === null, `tinRoom: ${JSON.stringify(rule)}`);
      return seen.join(", ");
    },
  },

  {
    name: "local kinds: catching one changes no lake list count, catch seal or order, and leaves no bite mark",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 480_000,
    async run(session) {
      await session.sail();
      const counts = () =>
        session.eval(() => {
          const loop = window.__gw.progression.loop;
          return {
            list: loop.listCount("mossmere"),
            seals: JSON.stringify(loop.seals()),
            page: loop.catalogue("mossmere").head,
          };
        });
      const before = await counts();
      // An order for a Dusk Minnow on the board: a Stone or Archshade Minnow never fills it.
      const orders = await session.eval(() => {
        const loop = window.__gw.progression.loop,
          fish = (speciesId) => ({ uid: `o-${speciesId}`, speciesId, sizeClass: "keeper", length: 20 });
        loop.state().orders.push({ id: "ord-local", speciesId: "dusk_minnow", kind: "count", n: 1, have: 0 });
        const out = {};
        for (const id of ["dusk_minnow", "stone_minnow", "archshade_minnow"])
          out[id] = loop.orderFor(fish(id));
        return out;
      });
      check(
        orders.dusk_minnow === "ord-local" &&
          orders.stone_minnow === null &&
          orders.archshade_minnow === null,
        `orders: ${JSON.stringify(orders)}`,
      );
      for (const id of Object.keys(LOCAL_BASES)) await session.catchFish(id, { keep: false });
      const after = await counts();
      const got = await session.eval(
        (ids) => ids.map((id) => window.__gw.state.meta.journal[id]?.caught ?? 0),
        Object.keys(LOCAL_BASES),
      );
      check(
        got.every((n) => n === 1),
        `the local kinds are not in the Journal: ${JSON.stringify(got)}`,
      );
      check(
        JSON.stringify(after) === JSON.stringify(before),
        `the counts moved: ${JSON.stringify({ before, after })}`,
      );
      // No bite mark: the mark rule gives a Dusk Minnow in the reeds its cuts, never a local kind.
      const marks = await session.eval((ids) => {
        const g = window.__gw.data,
          loop = { hunt: { mossmere: { sketches: { map: 1 } } } },
          run = { zone: "mossmere" },
          mark = (speciesId) =>
            g.catchMarkFor(loop, run, { speciesId, area: "reeds", phase: "dusk" }, () => 0);
        return { dusk: mark("dusk_minnow"), locals: ids.map(mark) };
      }, Object.keys(LOCAL_BASES));
      check(
        marks.dusk === "cuts" && marks.locals.every((m) => m === null),
        `marks: ${JSON.stringify(marks)}`,
      );
      return `list ${after.list.have}/${after.list.need} before and after four local kinds`;
    },
  },

  {
    name: "local kinds: the Journal's Local kinds strip shows under a caught base fish only, a ? until caught, then the picture and name, which opens its entry",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 420_000,
    async run(session) {
      const strips = () =>
        session.eval(() =>
          Object.fromEntries(
            [...document.querySelectorAll("[data-loop=locals]")].map((s) => [
              s.dataset.of,
              {
                head: s.querySelector(".gw-cat-locals-head")?.textContent ?? null,
                items: [...s.querySelectorAll(".gw-cat-local")].map((b) =>
                  b.matches("button")
                    ? `${b.dataset.species}:${b.textContent.trim()}:${!!b.querySelector("canvas")}`
                    : `${b.dataset.species}:${b.textContent.trim()}`,
                ),
              },
            ]),
          ),
        );
      await session.toHome();
      await session.eval(() => window.__gw.ui.openJournal({ zone: "mossmere" }));
      await session.pause(800);
      const before = await strips();
      // Caught in this save: the Dusk Minnow and the Weeping Carp. Not caught: the Lampsipper.
      check(
        JSON.stringify(before) ===
          JSON.stringify({
            dusk_minnow: { head: "Local kinds", items: ["stone_minnow:?", "archshade_minnow:?"] },
            weeping_carp: { head: "Local kinds", items: ["mirror_carp:?"] },
          }),
        `before: ${JSON.stringify(before)}`,
      );
      const names = await session.eval(() => document.querySelector(".gw-cat-scroll")?.textContent ?? "");
      check(
        !/Stone Minnow|Archshade|Mirror Carp|Buoy Rudd/.test(names),
        "a local kind is named before it is caught",
      );
      await backToJetty(session);
      await session.sail();
      await session.catchFish("stone_minnow");
      await session.eval(() => window.__gw.ui.openJournal({ zone: "mossmere" }));
      await session.pause(800);
      const after = await strips();
      check(
        JSON.stringify(after.dusk_minnow?.items) ===
          JSON.stringify(["stone_minnow:Stone Minnow:true", "archshade_minnow:?"]),
        `after: ${JSON.stringify(after)}`,
      );
      await session.eval(() =>
        document.querySelector("button.gw-cat-local[data-species=stone_minnow]").click(),
      );
      await session.pause(800);
      const entry = await session.eval(() => ({
        name: document.querySelector(".gw-cat-species h3")?.textContent ?? null,
        lore: document.querySelector(".gw-cat-species .gw-lore")?.textContent ?? null,
        where: document.querySelector(".gw-cat-species .gw-jr-where")?.textContent ?? null,
      }));
      check(
        entry.name === "Stone Minnow" &&
          entry.lore === LOCAL_LORE.stone_minnow &&
          entry.where?.startsWith("Only in the stony shallows."),
        `the entry: ${JSON.stringify(entry)}`,
      );
      return `${JSON.stringify(after.dusk_minnow.items)}; entry "${entry.where}"`;
    },
  },
  {
    name: "rig picture on the Sheet: its Tackle page is the rig picture with three rig tabs, a tray fits a piece and keeps the old plates' lines, the keys reach it, and the other five pages are as before",
    fixture: "mid-mossmere",
    debug: true,
    async run(session) {
      await session.toHome();
      const shown = await openRigHost(session, "sheet");
      check(
        shown &&
          shown.tabs === 3 &&
          JSON.stringify(shown.nodes.map((n) => n.split(":")[0])) === '["rod","reel","line","bait"]' &&
          shown.nodes[3] === "bait:mireworm" &&
          shown.plates === 0 &&
          !shown.hookRow,
        `the Tackle page: ${JSON.stringify(shown)}`,
      );
      // The other five pages: each still drawn, none with the picture in it.
      const pages = await session.eval(() =>
        ["buffs", "raft", "home", "odds", "rivals"].map((id) => {
          const sec = document.querySelector(`.gw-sh-sec--${id}`);
          return {
            id,
            there: !!sec,
            text: (sec?.textContent || "").trim().length,
            rig: !!sec?.querySelector(".gw-rig-host"),
          };
        }),
      );
      check(
        pages.every((pg) => pg.there && pg.text > 0 && !pg.rig),
        `the other pages: ${JSON.stringify(pages)}`,
      );
      // The bait's tray fits Lumen Moss, as on the tackle screen; the tray closes and the picture shows it.
      const baitTray = await rigHostTray(session, "sheet", "bait");
      check(
        baitTray?.owned.some((o) => o.key === "lumen_moss"),
        `the bait's tray: ${JSON.stringify(baitTray)}`,
      );
      check(
        await rigHostPress(session, "sheet", '.gw-rig-opt[data-key="lumen_moss"]'),
        "no Lumen Moss option",
      );
      await session.pause(900);
      const fitted = await session.eval(() => window.__gw.progression.loop.state().fitted.bait);
      const after = await rigHostShown(session, "sheet");
      check(
        fitted === "lumen_moss" && after?.tray === null && after.nodes.includes("bait:lumen_moss"),
        `after pressing Lumen Moss: ${fitted} ${JSON.stringify(after)}`,
      );
      // The rod's tray keeps what the old plate said: its strike time on the fitted rod, and how much the next one
      // Murk sells helps.
      const rodTray = await rigHostTray(session, "sheet", "rod");
      const fittedRod = rodTray?.owned.find((o) => o.on);
      const nextRod = rodTray?.shop.find((o) => o.id === "rod:1");
      check(
        /longer to strike/.test(fittedRod?.text || "") && /With this, /.test(nextRod?.text || ""),
        `the rod's tray: ${JSON.stringify(rodTray)}`,
      );
      // Escape closes the tray, not the Sheet; Enter on a part opens its tray with the fitted option focused.
      await session.page.keyboard.press("Escape");
      await session.pause(800);
      const escaped = await rigHostShown(session, "sheet");
      check(escaped && escaped.tray === null, `after Escape: ${JSON.stringify(escaped)}`);
      await session.eval(() =>
        document.querySelector('.gw-sh-sec--tackle .gw-rig-node[data-part="reel"]').focus(),
      );
      await session.page.keyboard.press("Enter");
      await session.pause(900);
      const keyed = await session.eval(() => {
        const tray = document.querySelector(".gw-sh-sec--tackle .gw-rig-tray");
        return {
          tray: tray?.dataset.part ?? null,
          fitted: tray?.querySelector(".gw-rig-opt[aria-pressed=true]")?.dataset.key ?? null,
          focus: document.activeElement?.closest?.(".gw-rig-tray")
            ? document.activeElement.dataset.key
            : null,
        };
      });
      check(
        keyed.tray === "reel" && keyed.focus != null && keyed.focus === keyed.fitted,
        `Enter on the Reel: ${JSON.stringify(keyed)}`,
      );
      return `${shown.nodes.join(", ")}; Lumen Moss fitted from the tray; the rod's tray keeps the plate's lines; keys open and close a tray`;
    },
  },

  {
    name: "rig picture at Murk's: his Tackle tab is the rig picture, every piece it sells is offered from a tray at its price and nothing else, the next rod and a leader are bought there as on his shelf",
    fixture: "mid-mossmere",
    debug: true,
    editSave: (save) => {
      RIG_PARTS_SAVE(save);
      // A bait tin with none left: the tackle screen's tray offers it, Murk's Tackle tab must not (it is on his Bait tab).
      save.meta.loop.bait.mossmere.lumen_moss = 0;
    },
    async run(session) {
      await session.toHome();
      await session.eval(() => window.__gw.debug.loop.giveClams(1000));
      const shelf = await session.eval(() =>
        (window.__gw.progression.loop.shelf().tabs.find((t) => t.id === "tackle")?.items || [])
          .filter((c) => c.bought !== true && c.sealed !== true && c.price != null)
          .map((c) => `${c.id}:${c.price}`)
          .sort(),
      );
      const shown = await openRigHost(session, "shop");
      check(shown && shown.tabs === 3, `Murk's Tackle tab: ${JSON.stringify(shown)}`);
      const offered = [];
      for (const node of shown.nodes) {
        const tray = await rigHostTray(session, "shop", node.split(":")[0]);
        check(tray && tray.shop.every((o) => o.button), `the ${node} tray: ${JSON.stringify(tray)}`);
        offered.push(...tray.shop.map((o) => `${o.id}:${o.price}`));
        await rigHostBack(session, "shop");
        await session.pause(600);
      }
      check(
        JSON.stringify([...offered].sort()) === JSON.stringify(shelf),
        `the trays offer ${JSON.stringify(offered.sort())}; the Tackle tab sells ${JSON.stringify(shelf)}`,
      );
      // The next rod step from the Rod's tray, at the shelf's price: owned and fitted after, marked as his shelf does.
      const before = await session.eval(() => window.__gw.progression.loop.state().clams);
      const rodPrice = Number(shelf.find((c) => c.startsWith("rod:1:")).split(":")[2]);
      await rigHostTray(session, "shop", "rod");
      check(await rigHostPress(session, "shop", '[data-buy="rod:1"]'), "no rod:1 in the Rod's tray");
      await session.pause(1000);
      const rod = await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        return { tier: s.tackle.rod, clams: s.clams, fit: s.fit?.rod ?? null };
      });
      const rodTray = await session.eval(() => {
        const tray = document.querySelector(".gw-mb-page--rig .gw-rig-tray");
        const on = tray?.querySelector(".gw-rig-opt[aria-pressed=true]");
        return {
          part: tray?.dataset.part ?? null,
          on: on?.dataset.key ?? null,
          tag: on?.querySelector(".gw-rig-owned")?.textContent ?? null,
          stamped: !!on?.querySelector(".gw-rig-stamp.gw-press"),
          more: [...tray.querySelectorAll(".gw-rig-shop")].map((o) => o.dataset.buy),
        };
      });
      check(
        rod.tier === 1 && rod.clams === before - rodPrice && rod.fit === null,
        `after buying the rod: ${JSON.stringify(rod)} (had ${before}, price ${rodPrice})`,
      );
      check(
        rodTray.part === "rod" && rodTray.on !== "rod_0" && rodTray.tag === "Yours." && rodTray.stamped,
        `the Rod's tray after buying: ${JSON.stringify(rodTray)}`,
      );
      // A leader from the Leader's tray: owned, on the rig in use, and Murk says which rig, as on his shelf.
      await rigHostBack(session, "shop");
      await session.pause(600);
      const leaderTray = await rigHostTray(session, "shop", "leader");
      check(
        leaderTray?.owned.length === 1 && leaderTray.owned[0].key === "plain_knot" && leaderTray.owned[0].on,
        `the Leader's tray: ${JSON.stringify(leaderTray)}`,
      );
      check(
        await rigHostPress(session, "shop", '[data-buy="part:pike_wire"]'),
        "no Pike Wire in the Leader's tray",
      );
      await session.pause(1000);
      const leader = await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        return {
          parts: [...s.parts],
          fitted: s.fitted.leader,
          line: document.querySelector(".gw-book .gw-murk-line")?.textContent ?? "",
        };
      });
      check(
        leader.parts.includes("pike_wire") &&
          leader.fitted === "pike_wire" &&
          leader.line === "It is on Rig 1 now.",
        `after buying Pike Wire: ${JSON.stringify(leader)}`,
      );
      // Escape closes the tray first, then the shop.
      await session.page.keyboard.press("Escape");
      await session.pause(800);
      const escaped = await session.eval(() => ({
        shop: !!document.querySelector(".gw-book"),
        tray: !!document.querySelector(".gw-mb-page--rig .gw-rig-tray"),
      }));
      check(escaped.shop && !escaped.tray, `after Escape: ${JSON.stringify(escaped)}`);
      return `${offered.length} pieces offered from ${shown.nodes.length} trays; rod:1 for ${rodPrice}; Pike Wire on Rig 1`;
    },
  },

  {
    name: "rig picture on the Sheet on the water: with no line out a tray fits a piece, as on the tackle screen; with a cast out the Sheet stays shut (Reel in first) and nothing changes",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 480_000,
    async run(session, { fixture }) {
      await continueToPlay(session, fixture);
      const idle = await openRigHost(session, "sheet");
      check(idle && !idle.busy, `the picture with no line out: ${JSON.stringify(idle)}`);
      await rigHostTray(session, "sheet", "bait");
      check(
        await rigHostPress(session, "sheet", '.gw-rig-opt[data-key="lumen_moss"]'),
        "no Lumen Moss option",
      );
      await session.pause(900);
      const fitted = await session.eval(() => window.__gw.state.run?.equippedBait ?? null);
      check(fitted === "lumen_moss", `with no line out: ${fitted}`);
      for (let i = 0; i < 4 && (await session.eval(() => !!document.querySelector(".gw-m-catalogue"))); i++) {
        await session.page.keyboard.press("Escape");
        await session.pause(600);
      }
      const cast = await session.eval(async () => {
        const g = window.__gw,
          p = g.player.position,
          yaw = g.render.getYaw();
        g.debug.castAt(p.x - Math.sin(yaw) * 9, p.z - Math.cos(yaw) * 9, 0.6);
        for (let i = 0; i < 40 && g.fishing.state !== "waiting"; i++)
          await new Promise((r) => setTimeout(r, 250));
        return g.fishing.state;
      });
      check(cast === "waiting", `the cast: ${cast}`);
      await session.closeGuides(4000); // a first-cast tip
      const rigBefore = await session.eval(() => JSON.stringify(window.__gw.progression.loop.state().fitted));
      const opened = await session.eval(() => window.__gw.ui.openSheet({ from: "rack", section: "tackle" }));
      await session.pause(1500);
      const after = await session.eval(() => ({
        host: !!document.querySelector(".gw-rig-host"),
        bait: window.__gw.state.run?.equippedBait ?? null,
        fitted: JSON.stringify(window.__gw.progression.loop.state().fitted),
        out: window.__gw.fishing.hookLine?.()?.out === true,
      }));
      check(
        opened === false &&
          !after.host &&
          after.bait === "lumen_moss" &&
          after.fitted === rigBefore &&
          after.out,
        `with a cast out: ${JSON.stringify({ opened, ...after })}`,
      );
      return "Lumen Moss fitted from the Sheet's tray with no line out; with a cast out the Sheet is refused and the rig is as it was";
    },
  },

  {
    name: "rig picture in Sporewood: the Sheet and Murk's Tackle tab show the tackle screen's picture, with Sporewood's own Leader and Hook and no Depth; at Murk's a Leader or Hook with goods carries its chip and its tray reaches its last option",
    fixture: "sporewood-crossed",
    debug: true,
    editSave: (save) => {
      RIG_PARTS_SAVE(save);
      withParts(["sounding_lead", "pike_wire", "chafe_gut", "turnback_hook"])(save);
      withSporeParts(["brass_trace", "burl_hook"], { leader: "brass_trace", hook: "burl_hook" })(save);
      save.meta.loop.arrivals.shelved.push("mossthread_snood");
    },
    async run(session) {
      await session.toHome();
      const screen = await rigScreen(session);
      await closeTackle(session);
      await session.pause(500);
      const sheet = await openRigHost(session, "sheet");
      await backToJetty(session);
      const shop = await openRigHost(session, "shop");
      const want = screen.nodes.map((n) => `${n.part}:${n.key}`);
      check(
        sameJson(want, [
          "rod:willow_switch",
          "reel:wooden_winch",
          "line:twine",
          "leader:brass_trace",
          "hook:burl_hook",
          "bait:spore_cake",
        ]) &&
          sameJson(sheet?.nodes, want) &&
          sameJson(shop?.nodes, want),
        `the tackle screen ${JSON.stringify(want)}, the Sheet ${JSON.stringify(sheet?.nodes)}, Murk's ${JSON.stringify(shop?.nodes)}`,
      );
      // At Murk's: the Leader sells the snood ("Leader · 1 for sale"); the Hook has nothing for sale here.
      const chips = await session.eval(
        (sel) =>
          Object.fromEntries(
            [...document.querySelectorAll(`${sel} .gw-rig-node`)].map((b) => [
              b.dataset.part,
              b.querySelector(".gw-rig-sale")?.textContent ?? null,
            ]),
          ),
        RIG_HOST.shop,
      );
      check(
        chips.leader === "Leader · 1 for sale" && chips.hook === null,
        `the chips at Murk's: ${JSON.stringify(chips)}`,
      );
      const tray = await rigHostTray(session, "shop", "leader");
      check(
        // (the owned ones in the save's order: the loader adds the Plain Knot after the bought parts)
        sameJson(tray?.owned.map((o) => `${o.key}:${o.on}`).sort(), [
          "brass_trace:true",
          "plain_knot:false",
        ]) &&
          tray.shop.length === 1 &&
          tray.shop[0].id === "part:mossthread_snood" &&
          tray.shop[0].price === 55,
        `the Leader's tray at Murk's: ${JSON.stringify(tray)}`,
      );
      // The tray's list scrolled to its end shows its last option whole, under the tray's name.
      const last = await session.eval((sel) => {
        const host = document.querySelector(sel),
          list = host?.querySelector(".gw-rig-tray .gw-rig-opts"),
          opts = [...(list?.querySelectorAll(".gw-rig-opt") || [])],
          end = opts[opts.length - 1];
        if (!end) return null;
        list.scrollTop = list.scrollHeight;
        const lr = end.getBoundingClientRect(),
          vr = list.getBoundingClientRect(),
          pr = host.closest(".gw-mb-page").getBoundingClientRect();
        return {
          id: end.dataset.buy ?? null,
          inView: lr.top >= Math.max(vr.top, pr.top) - 1 && lr.bottom <= Math.min(vr.bottom, pr.bottom) + 1,
        };
      }, RIG_HOST.shop);
      check(
        last?.id === "part:mossthread_snood" && last.inView,
        `the tray's last option: ${JSON.stringify(last)}`,
      );
      await rigHostBack(session, "shop");
      return `${want.join(", ")}; ${chips.leader}`;
    },
  },

  {
    name: "Murk's Tackle tab: each part with goods carries a chip with their count, the line over the picture shows until a tray is opened once and stays gone after a reload, and at 844 x 390 the last item of the bait and lure trays scrolls into view by wheel and keys and is bought",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    // A purse below the Tackle tab's cheapest goods (the Stalkwood and the Spore Moth, 90 since "Sporewood's prices,
    // varied"), so that no tray opens by itself.
    editSave: (save) => {
      save.meta.loop.clams = 60;
    },
    async run(session) {
      // A phone held sideways.
      await session.page.setViewportSize({ width: 844, height: 390 });
      await session.toHome();
      const HOST = RIG_HOST.shop;
      const shownNow = () =>
        session.eval((sel) => {
          const host = document.querySelector(sel);
          if (!host) return null;
          return {
            chips: [...host.querySelectorAll(".gw-rig-node")].map(
              (b) =>
                `${b.dataset.part}:${b.dataset.sale ?? "-"}:${b.querySelector(".gw-rig-sale")?.textContent ?? ""}`,
            ),
            hint: host.querySelector(".gw-rig-hint")?.textContent ?? null,
            glow: host.classList.contains("gw-rig-learn"),
            tray: host.querySelector(".gw-rig-tray")?.dataset.part ?? null,
            seen: window.__gw.state.meta.seenTips?.rig_tray === true,
          };
        }, HOST);
      // What his Tackle tab sells for each part: rod, reel and line steps, and lures for the bait.
      const forSale = await session.eval(() => {
        const n = {};
        for (const c of window.__gw.progression.loop.shelf().tabs.find((t) => t.id === "tackle").items)
          if (c.bought !== true && c.sealed !== true && c.price != null) {
            const part = c.slot === "lure" ? "bait" : c.slot;
            n[part] = (n[part] || 0) + 1;
          }
        return n;
      });
      const what = {
        rod: ["Rod", "Rods"],
        reel: ["Reel", "Reels"],
        line: ["Line", "Lines"],
        bait: ["Lure", "Lures"],
      };
      // The chips expected, the bait's part named `last` ("lure" once a lure is on).
      const want = (counts, last = "bait") =>
        ["rod", "reel", "line", "bait"].map((p) =>
          counts[p]
            ? `${p === "bait" ? last : p}:${counts[p]}:${what[p][counts[p] === 1 ? 0 : 1]} · ${counts[p]} for sale`
            : `${p === "bait" ? last : p}:-:`,
        );
      const HINT =
        "Press a part of your rig to see what Murk sells for it. Pick one with the arrow keys or the left stick.";
      // Nothing is affordable yet (60 clams), so no tray opens by itself: the picture, its chips and the line.
      await openRigHost(session, "shop");
      const first = await shownNow();
      check(
        sameJson(first?.chips, want(forSale)) &&
          first.hint === HINT &&
          first.glow &&
          !first.tray &&
          !first.seen,
        `on first open: ${JSON.stringify(first)}; the shelf sells ${JSON.stringify(forSale)}`,
      );
      // A tray opened by the player: the line and the glow go, and stay gone after Back.
      await rigHostTray(session, "shop", "bait");
      await rigHostBack(session, "shop");
      await session.pause(700);
      const after = await shownNow();
      check(
        after && after.hint === null && !after.glow && after.seen && sameJson(after.chips, first.chips),
        `after a tray was opened: ${JSON.stringify(after)}`,
      );
      await backToJetty(session);
      // Saved and loaded again: still gone. Clams for everything, so the first part he can be paid for (the rod)
      // opens by itself.
      await reloadToHome(session);
      await session.closeGuides(4000);
      await session.eval(() => window.__gw.debug.loop.giveClams(5000));
      await openRigHost(session, "shop");
      const reloaded = await shownNow();
      check(
        reloaded && reloaded.hint === null && !reloaded.glow && reloaded.seen && reloaded.tray === "rod",
        `after a reload, with clams: ${JSON.stringify(reloaded)}`,
      );
      await rigHostBack(session, "shop");
      await session.pause(700);
      // The tray's list, its last option and what the page shows of it.
      const lastShown = () =>
        session.eval((sel) => {
          const host = document.querySelector(sel),
            tray = host?.querySelector(".gw-rig-tray"),
            list = tray?.querySelector(".gw-rig-opts"),
            opts = [...(list?.querySelectorAll(".gw-rig-opt") || [])],
            last = opts[opts.length - 1];
          if (!last) return null;
          const lr = last.getBoundingClientRect(),
            vr = list.getBoundingClientRect(),
            pr = host.closest(".gw-mb-page").getBoundingClientRect(),
            x = lr.left + lr.width / 2,
            y = lr.top + Math.min(lr.height / 2, 20);
          return {
            part: tray.dataset.part,
            id: last.dataset.buy ?? null,
            price: Number((last.querySelector(".gw-rig-price")?.textContent || "").replace(/\D/g, "")),
            more: tray.dataset.more ?? "",
            inView: lr.top >= Math.max(vr.top, pr.top) - 1 && lr.bottom <= Math.min(vr.bottom, pr.bottom) + 1,
            hit: document.elementFromPoint(x, y)?.closest(".gw-rig-opt") === last,
            x,
            y,
            list: { top: Math.round(list.scrollTop), height: list.scrollHeight, shown: list.clientHeight },
          };
        }, HOST);
      const lures = () => session.eval(() => [...window.__gw.progression.loop.state().lures]);
      const clams = () => session.eval(() => window.__gw.progression.loop.state().clams);
      // The bait's tray (Spore Cake on): the wheel over its list brings the last lure into view, pressed there.
      await rigHostTray(session, "shop", "bait");
      const before = await lastShown();
      check(
        before && before.id?.startsWith("lure:") && !before.inView && /below/.test(before.more),
        `the bait's tray before scrolling: ${JSON.stringify(before)}`,
      );
      const box = await session.eval(
        (sel) => document.querySelector(`${sel} .gw-rig-opts`).getBoundingClientRect().toJSON(),
        HOST,
      );
      await session.page.mouse.move(box.x + box.width / 2, box.y + Math.min(60, box.height / 2));
      for (let i = 0; i < 16; i++) {
        await session.page.mouse.wheel(0, 240);
        await session.pause(150);
      }
      await session.pause(800);
      const wheeled = await lastShown();
      check(
        wheeled?.inView && wheeled.hit && !/below/.test(wheeled.more),
        `the bait's tray after the wheel: ${JSON.stringify(wheeled)}`,
      );
      const had = await clams();
      await session.page.mouse.click(wheeled.x, wheeled.y);
      await session.pause(1200);
      const bought1 = { lures: await lures(), clams: await clams() };
      const lure1 = wheeled.id.slice(5);
      check(
        bought1.lures.includes(lure1) && bought1.clams === had - wheeled.price,
        `after pressing ${wheeled.id} (${wheeled.price}): ${JSON.stringify(bought1)} (had ${had})`,
      );
      // The lure bought, fitted from the same tray: the part is now the Lure, and its tray is the same list.
      await session.eval(
        ([sel, id]) => document.querySelector(`${sel} .gw-rig-tray .gw-rig-opt[data-key="${id}"]`)?.click(),
        [HOST, lure1],
      );
      await session.pause(1000);
      const fitted = await session.eval(() => window.__gw.progression.loop.state().fitted.lure);
      check(fitted === lure1, `the lure fitted from the tray: ${fitted}`);
      // The Lure's tray by keys: down to its last option, which comes into view, and Enter buys it.
      await rigHostTray(session, "shop", "lure");
      await session.eval((sel) => document.querySelector(`${sel} .gw-rig-tray .gw-rig-back`)?.focus(), HOST);
      let keyed = null;
      for (let i = 0; i < 30; i++) {
        await session.page.keyboard.press("ArrowDown");
        await session.pause(120);
        keyed = await session.eval((sel) => {
          const opts = [...document.querySelectorAll(`${sel} .gw-rig-tray button.gw-rig-opt`)];
          return { at: opts.indexOf(document.activeElement), of: opts.length };
        }, HOST);
        if (keyed.at === keyed.of - 1) break;
      }
      await session.pause(800);
      const keyLast = await lastShown();
      check(
        keyed?.at === keyed.of - 1 &&
          keyLast?.part === "lure" &&
          keyLast.id?.startsWith("lure:") &&
          keyLast.inView,
        `the Lure's tray by keys: ${JSON.stringify({ keyed, keyLast })}`,
      );
      const had2 = await clams();
      await session.page.keyboard.press("Enter");
      await session.pause(1200);
      const bought2 = { lures: await lures(), clams: await clams() };
      check(
        bought2.lures.includes(keyLast.id.slice(5)) && bought2.clams === had2 - keyLast.price,
        `after Enter on ${keyLast.id} (${keyLast.price}): ${JSON.stringify(bought2)} (had ${had2})`,
      );
      // Escape closes the tray; the Lure's chip counts the two fewer.
      await session.page.keyboard.press("Escape");
      await session.pause(900);
      const left = await shownNow();
      check(
        left && !left.tray && sameJson(left.chips, want({ ...forSale, bait: forSale.bait - 2 }, "lure")),
        `after the two lures were bought: ${JSON.stringify(left)}`,
      );
      return `chips ${first.chips.join(", ")}; ${lure1} bought by wheel and press, ${keyLast.id.slice(5)} by keys and Enter; then ${left.chips[3]}`;
    },
  },

  {
    name: "camera after reeling: once a landed fish's card closes, the camera pulls back once to the resting distance and is still three seconds later",
    fixture: "mid-mossmere",
    debug: true,
    timeoutMs: 480_000,
    async run(session) {
      await session.sail();
      // Every frame: the game's own time (the clamped step the camera gets), the camera and the raft.
      await session.eval(() => {
        const g = window.__gw,
          r = g.render,
          update = r.update.bind(r),
          rec = (window.__camAfterReel = { t: 0, on: false, frames: [] });
        r.update = (dt, ...rest) => {
          const out = update(dt, ...rest);
          rec.t += Math.min(Math.max(Number(dt) || 0, 0), 0.1);
          if (rec.on) {
            const p = r.camera.position,
              raft = g.player.position,
              e = r.camera.matrixWorld.elements;
            rec.frames.push({
              t: rec.t,
              x: p.x,
              y: p.y,
              z: p.z,
              look: [-e[8], -e[9], -e[10]],
              dist: Math.hypot(p.x - raft.x, p.y - raft.y, p.z - raft.z),
            });
          }
          return out;
        };
      });
      const record = (on) =>
        session.eval((v) => {
          const rec = window.__camAfterReel;
          v && (rec.frames = []);
          rec.on = v;
          return rec.t;
        }, on);
      const gameTime = () => session.eval(() => window.__camAfterReel.t);
      const waitGame = async (secs) => {
        const until = (await gameTime()) + secs;
        for (const end = Date.now() + 240_000 * SLOW; Date.now() < end; await session.pause(400))
          if ((await gameTime()) >= until) return;
        throw new Error(`${secs}s of game time did not pass`);
      };
      // The camera at rest on the raft before the cast: the usual fishing distance.
      await waitGame(3);
      await record(true);
      await waitGame(3);
      const restFrames = await session.eval(() => window.__camAfterReel.frames.slice(-20));
      const restDist = restFrames.reduce((s, f) => s + f.dist, 0) / restFrames.length;
      await hookAndPlayOut(session, "dusk_minnow", "land", { z: -1 });
      await session.pause(1500);
      const closedAt = await record(true);
      check(await session.clickButton(/^\d?Keep\b/), "no Keep on the catch card");
      // A guide box that follows the card holds the screen, and the camera waits behind it: the three
      // seconds count from when nothing holds the screen.
      await session.pause(600);
      await session.closeGuides(8000);
      const freeAt = await gameTime();
      await waitGame(3.6);
      const frames = await session.eval(() => window.__camAfterReel.frames);
      await record(false);
      const after = frames.filter((f) => f.t >= closedAt);
      check(after.length > 10, `only ${after.length} frames were drawn after the card closed`);
      // One move away from the raft: the distance never comes back in by more than 2 cm from its furthest.
      let far = after[0].dist,
        back = 0;
      for (const f of after) (far = Math.max(far, f.dist)), (back = Math.max(back, far - f.dist));
      check(
        back <= 0.02,
        `the camera pulled out to ${far.toFixed(2)} m and came back in by ${back.toFixed(2)} m`,
      );
      // Still from three seconds on: no step, bob or turn of the view between frames.
      const late = after.filter((f) => f.t - freeAt >= 3);
      check(late.length >= 2, `only ${late.length} frames from three seconds after the card`);
      let moved = 0,
        turned = 0;
      for (let i = 1; i < late.length; i++) {
        const a = late[i - 1],
          b = late[i];
        moved = Math.max(moved, Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z));
        turned = Math.max(turned, Math.hypot(...b.look.map((v, k) => v - a.look[k])));
      }
      check(
        moved < 0.002 && turned < 0.0005,
        `the camera still moves three seconds after the card: ${moved.toFixed(4)} m, view ${turned.toFixed(5)} a frame`,
      );
      // The usual distance: before the cast the live rig sways and rides the swell a few tenths of a metre
      // about it; the return holds the pose without them.
      const final = after.at(-1).dist;
      check(
        Math.abs(final - restDist) < 0.5,
        `the camera settled at ${final.toFixed(2)} m from the raft, not its resting ${restDist.toFixed(2)} m`,
      );
      return `out from ${after[0].dist.toFixed(2)} m to ${final.toFixed(2)} m (resting ${restDist.toFixed(2)} m) in one move, still after 3 s`;
    },
  },
  {
    name: "lure strike: a take on the Bent Spoon gives about 40% more time to strike than a bite on worms, and a press after a worm bite's time is up, but inside the spoon's, sets the hook",
    fixture: "fresh-first-evening",
    debug: true,
    timeoutMs: 480_000,
    async run(session) {
      await session.sail(SLOW_SAIL);
      // In this page only: every second of the spoon's swim back rolls a take, and no take is a hard take
      // (which sets itself), so a take that needs a press comes at once. Fights end at once as escapes.
      const table = await session.eval(() => {
        const g = window.__gw,
          s = g.data.AUTOFISH.strike;
        g.data.LOOP.lureCast.strike = 1;
        g.data.LOOP.hardTake.chance = 0;
        return { window: { ...s.window }, clamp: [...s.clamp], late: s.lateGrace, comp: s.latencyComp.mouse };
      });
      // One cast (worms, or the spoon), watched frame by frame: the gauge as the bite shows it, then a mouse
      // press `after` s past the time a worm bite of the take's size would end on this rod (`old`: the rod's
      // factor and the table; no press for null), and the strike's grade or the miss.
      const castAndPress = (lure, old) =>
        session.eval(
          ([lure, old]) =>
            new Promise((resolve) => {
              const g = window.__gw,
                rec = { gauge: null, pressedAt: null, grade: null, miss: null, hard: false };
              const oldEnd = (cls) =>
                Math.min(old.table.clamp[1], Math.max(old.table.clamp[0], old.table.window[cls] * old.rodK)) +
                old.table.late;
              let pressAt = null;
              // Fitted as from the tin: the spoon takes the worms off, and worms take the spoon off.
              const loop = g.progression.loop;
              rec.fitted = lure
                ? loop.changeHook({ lure })?.ok === true
                : loop.changeHook({ lure: null, bait: "mireworm" })?.ok === true;
              g.debug.fishOutcome("lose");
              const offs = [
                g.bus.on("fishing:strike", (e) => (rec.grade = e.grade)),
                g.bus.on("fishing:miss", (e) => (rec.miss = e.reason || "miss")),
                g.bus.on("fishing:bite", (e) => ((rec.hard = !!e.hardTake), (rec.cls = e.sizeClass))),
              ];
              const p = g.player.position,
                yaw = g.render.getYaw(),
                t0 = performance.now();
              rec.cast = g.debug.castAt(p.x - Math.sin(yaw) * 11, p.z - Math.cos(yaw) * 11, 0.7);
              let forced = false;
              const tick = () => {
                const st = g.fishing.state,
                  v = g.fishing.view;
                // A guide card (the tin's, at the first lure) holds the game: closed as a player would.
                if (g.ui.isBlocking?.() === true)
                  [...document.querySelectorAll("button")]
                    .find((b) => b.getBoundingClientRect().width > 0 && b.textContent.trim() === "Got it")
                    ?.click();
                // Worms: the bite is brought on 1.2 s after the float settles, nibbles and all.
                if (!lure && st === "waiting" && !forced) forced = g.debug.forceBite({ wait: 1.2 }) !== false;
                if (st === "bite" && v.strikeGauge) {
                  rec.gauge ||= { ...v.strikeGauge };
                  if (old && pressAt == null && rec.cls) pressAt = oldEnd(rec.cls) + old.after;
                  if (pressAt != null && rec.pressedAt == null && v.strikeGauge.t >= pressAt) {
                    rec.pressedAt = v.strikeGauge.t;
                    g.fishing.onPointerDown({ input: "mouse" });
                  }
                }
                // Back in with nothing (the spoon swam home untaken): done as well.
                rec.waited ||= st === "waiting";
                const done = rec.grade || rec.miss || rec.hard || !rec.cast || (rec.waited && st === "idle");
                if (done || performance.now() - t0 > 150_000) {
                  g.fishing.state === "reeling" && g.debug.fishPlayTo(0.995);
                  offs.forEach((off) => off());
                  resolve({ ...rec, state: g.fishing.state });
                  return;
                }
                requestAnimationFrame(tick);
              };
              requestAnimationFrame(tick);
            }),
          [lure, old],
        );
      const settle = async () => {
        for (const end = Date.now() + 60_000 * SLOW; Date.now() < end; ) {
          const st = await session.eval(() => window.__gw.fishing.state);
          if (st === "idle") return;
          st === "reeling" && (await session.eval(() => window.__gw.debug.fishPlayTo(0.995)));
          await session.clickButton(/^Got it$/);
          await session.pause(400);
        }
        throw new Error(`the line did not come back in; ${JSON.stringify(await session.state())}`);
      };
      const clamp = (x) => Math.min(table.clamp[1], Math.max(table.clamp[0], x));
      // A bite on worms keeps the old time: its window is the size's window times the rod's, and after it
      // the late grace. The rod's factor read from it gives the old time for any size.
      let worm = null;
      for (let tries = 0; tries < 3 && !(worm?.gauge && table.window[worm.cls]); tries++) {
        await settle();
        await session.closeGuides(2000);
        worm = await castAndPress(null, null);
      }
      check(
        worm.fitted && worm.gauge && table.window[worm.cls] && worm.miss === "passed",
        `a worm bite left alone did not pass: ${JSON.stringify(worm)}`,
      );
      const rodK = worm.gauge.win / table.window[worm.cls];
      check(
        Math.abs(worm.gauge.end - worm.gauge.win - table.late) < 1e-6 && Math.abs(rodK - 1) < 0.02,
        `a worm bite's time is not the size's window on the Willow Switch plus ${table.late} s: ${JSON.stringify(worm.gauge)} (${worm.cls})`,
      );
      // The spoon: a take shows the gauge, about 40% longer in every part; a press after a worm bite of the
      // same size would have been let go, but before the spoon's late grace ends, sets the hook.
      let spoon = null;
      for (let tries = 0; tries < 4 && !spoon?.gauge; tries++) {
        await settle();
        await session.closeGuides(2000);
        spoon = await castAndPress("bent_spoon", { table, rodK, after: table.comp + 0.08 });
      }
      check(
        spoon?.fitted && spoon.gauge && spoon.cls,
        `no take on the spoon in four casts: ${JSON.stringify(spoon)}`,
      );
      const g = spoon.gauge,
        oldWin = clamp(table.window[spoon.cls] * rodK),
        oldEnd = oldWin + table.late;
      // First what a player meets: the late press sets the hook (on the old time the fish had gone by then).
      check(
        (spoon.grade === "late" || spoon.grade === "struck") && !spoon.miss,
        `the late press did not set the hook: ${JSON.stringify(spoon)}`,
      );
      check(
        spoon.pressedAt - table.comp > oldEnd && spoon.pressedAt < g.end,
        `the press at ${spoon.pressedAt} s was not after the worm bite's end (${oldEnd.toFixed(3)} s) and inside the spoon's (${g.end.toFixed(3)} s)`,
      );
      check(
        g.win / oldWin > 1.35 && g.win / oldWin < 1.45 && g.end / oldEnd > 1.35 && g.end / oldEnd < 1.45,
        `the spoon's ${spoon.cls} take is not about 40% longer than a worm bite's (${oldWin.toFixed(3)} s, ending ${oldEnd.toFixed(3)} s): ${JSON.stringify(g)}`,
      );
      check(
        Math.abs(g.from / g.win - worm.gauge.from / worm.gauge.win) < 1e-6 &&
          Math.abs(g.to / g.win - worm.gauge.to / worm.gauge.win) < 1e-6,
        `the bright notch moved on the gauge: ${JSON.stringify({ spoon: g, worm: worm.gauge })}`,
      );
      return `worms (${worm.cls}): window ${worm.gauge.win.toFixed(2)} s, ends ${worm.gauge.end.toFixed(2)} s; spoon (${spoon.cls}): window ${g.win.toFixed(2)} s, ends ${g.end.toFixed(2)} s; a press at ${spoon.pressedAt.toFixed(2)} s, after ${oldEnd.toFixed(2)} s, is ${spoon.grade}`;
    },
  },
  {
    name: "controller alone at 1280 x 800, ratio 2 (a Legion Go): the sound card on the first press, a Wick, the film, the tow, a cast, a strike, the fight, the card, B for home, the tally, Murk's tabs, the chart, the Journal, Settings and Sail again, every screen with its focus shown and A and B letters",
    fixture: null,
    open: { viewport: { width: 1280, height: 800 }, scale: 2, init: [GAMEPAD_INIT], gesture: false },
    timeoutMs: 900_000,
    async run(session) {
      // The CPU-drawn 3D picture is skipped (seconds a frame at this size here); the game, its screens and the
      // controller all run as they do for a player.
      await session.eval(() => (window.__gw.render.render = () => {}));
      await session.eval(() => window.__padConnect());
      const seen = [];
      let v;
      const look = async () => {
        v = await padView(session);
        const where = `${v.flow}/${v.top ?? "-"}`;
        seen[seen.length - 1] !== where && seen.push(where);
        return v;
      };
      // The focus is drawn within a few frames of a screen opening.
      const shown = async (what) => {
        for (let i = 0; i < 15 && !(await look()).focusShown; i++) await session.pause(200);
        check(v.focusShown, `${what}: no focus shown (${JSON.stringify(v)}); screens ${seen.join(" > ")}`);
      };
      // Presses A (or another button) while a screen is up until `ok` holds: through the tow, the guide's boxes
      // and Murk's tally. With no screen up it only waits: A on the water would cast.
      const pressTo = async (ok, what, button = "A", limit = 40) => {
        for (let i = 0, waits = 0; i < limit && waits < 200; ) {
          if (ok(await look())) return;
          if (v.top) await padPress(session, button), i++;
          else waits++;
          await session.pause(300);
        }
        throw new Error(`did not reach ${what}: ${JSON.stringify(v)}; screens ${seen.join(" > ")}`);
      };
      // A screen and then any guide's box that comes up over it a moment later, closed with A.
      const settle = async (top, what) => {
        await pressTo((x) => x.top === top, what);
        await session.pause(1500);
        await pressTo((x) => x.top === top, what);
      };
      const moveTo = async (label, button, limit = 8) => {
        const path = [];
        for (let i = 0; i < limit && !new RegExp(label).test((await look()).focus ?? ""); i++)
          path.push(v.focus), await padPress(session, button);
        check(
          new RegExp(label).test(v.focus ?? ""),
          `the d-pad did not reach ${label}: ${path.join(" > ")}; ${JSON.stringify(v)}`,
        );
      };

      // The first press: no tap or key yet, so the browser keeps the sound off and the card says so.
      await padPress(session, "DOWN");
      await look();
      check(v.hush && v.sound !== "running", `no sound card on a controller start: ${JSON.stringify(v)}`);
      const card = await visibleText(session, ".gw-hush");
      check(
        /Tap the screen to begin\..*Sound starts when you tap or press a key\..*Press A to play without it\./.test(
          card,
        ),
        `the sound card reads "${card}"`,
      );
      await padPress(session, "A");
      check(
        !(await look()).hush && v.top === "title",
        `A did not play on from the sound card: ${JSON.stringify(v)}`,
      );

      // The title and a Wick: down from the chosen card reaches the buttons under the cards.
      await padPress(session, "A");
      check((await look()).top === "newdescent", `A on the title opened ${v.top}`);
      await padPress(session, "UP");
      await padPress(session, "A");
      await padPress(session, "DOWN");
      check(
        /^(Start|Back)$/.test((await look()).focus ?? ""),
        `down from the chosen Wick went to ${v.focus}`,
      );
      v.focus === "Back" && (await padPress(session, "RIGHT"));
      await look();
      await shown("the Wicks");
      check(
        v.focus === "Start" && v.glyphs.includes("A") && v.glyphs.includes("B"),
        `on the Wicks: focus ${v.focus}, letters ${v.glyphs}`,
      );
      await padPress(session, "A");
      await session.waitFor("the film", 30_000, () => window.__gw.flow !== "title");
      (await look()).flow === "intro" && (await padPress(session, "B"));

      // The tow and the welcome, then the chart's box and Sail.
      // A closes the guide's box over the chart, then waits: A on the chart itself would sail.
      await pressTo((x) => x.top === "chart", "the chart");
      await moveTo("^Sail$", "DOWN", 3);
      await shown("the chart");
      await padPress(session, "A");
      await pressTo((x) => x.flow === "playing" && x.top === "guide", "the cast box on the water");
      const castBox = await visibleText(session, ".gw-m-guide");
      check(
        /Sail with the left stick/.test(castBox) && /press A and let go/.test(castBox),
        `the cast box reads "${castBox}"`,
      );
      await padPress(session, "A");
      await session.waitFor("the cast tip", 30_000, () =>
        document.body.innerText.includes("Press A. Let go to cast."),
      );
      const hints = await session.eval(() =>
        [...document.querySelectorAll("kbd")]
          .filter((k) => k.getBoundingClientRect().width > 0 && getComputedStyle(k).display !== "none")
          .map((k) => getComputedStyle(k, "::after").content.replace(/"/g, "") || k.textContent),
      );
      check(
        hints.includes("X") && hints.includes("B") && hints.length === 2,
        `key hints on the water: ${hints}`,
      );

      // Cast with A, wait for the bite (A closes the guide's boxes), strike with A, and the fight plays.
      let landed = false;
      for (let cast = 0; cast < 6 && !landed; cast++) {
        await pressTo(
          (x) => x.top === null && x.fishing === "idle" && x.mode === "water",
          "the water, free to cast",
        );
        await session.eval(() => window.__padSet(0, true));
        await waitFrames(session, 40);
        await session.eval(() => window.__padSet(0, false));
        for (const end = Date.now() + 240_000 * SLOW; Date.now() < end; await session.pause(25)) {
          await look();
          if (v.top === "guide") await padPress(session, "A");
          else if (v.fishing === "bite") await padPress(session, "A", 1);
          else if (v.top === "catch") break;
          else if (v.fishing === "idle" && v.top === null) break;
        }
        landed = v.top === "catch";
      }
      check(landed, `no fish landed in six casts; screens ${seen.join(" > ")}`);
      await session.pause(1500);
      await pressTo((x) => x.top === "catch", "the catch card, its guide box closed");
      await shown("the catch card");
      check(
        v.glyphs.includes("A") && v.glyphs.includes("B"),
        `the catch card shows ${v.glyphs}, not A and B`,
      );
      const digits = await session.eval(
        () =>
          [...document.querySelectorAll(".gw-modal:not(.gw-out) kbd")].filter(
            (k) => getComputedStyle(k).display !== "none",
          ).length,
      );
      check(digits === 0, `${digits} keyboard keys show on the catch card while the controller is in use`);
      await pressTo((x) => x.top !== "catch", "Keep", "A");
      await pressTo(
        (x) => x.top === null && x.mode === "water" && x.fishing === "idle",
        "the water after the card",
      );

      // Home with B held, then the tally and Murk's boxes with A.
      // A guide box can come up a moment after the card (B then closes it): hold B again once it has gone.
      for (let tries = 0; tries < 8 && (await look()).flow !== "home"; tries++) {
        await session.pause(2000);
        await pressTo(
          (x) => x.top === null && x.mode === "water" && x.fishing === "idle",
          "the water, to go home",
        );
        await session.eval(() => window.__padSet(1, true));
        await session.waitFor("home", 8_000, () => window.__gw.flow === "home").catch(() => null);
        await session.eval(() => window.__padSet(1, false));
        await waitFrames(session, 3);
      }
      check(
        v.flow === "home" || (await look()).flow === "home",
        `B held did not sail home: ${JSON.stringify(v)}`,
      );
      await pressTo((x) => x.top === "tally", "the tally");
      await pressTo((x) => x.top === "jetty", "the barge's menu");
      await session.pause(2000); // Murk's box or the guide's comes a moment after the menu
      await pressTo((x) => x.top === "jetty", "the barge's menu");
      await shown("the barge's menu");

      // Murk: the bumpers turn his book a spread at a time, both ways, and B closes it.
      await moveTo("^Murk$", "RIGHT");
      await padPress(session, "A");
      await pressTo((x) => x.top === "shelf", "Murk's book", "A", 4);
      await session.pause(1500); // the book opens
      const firstTab = (await look()).tab;
      await shown("Murk's book");
      const tabs = [firstTab];
      for (const b of ["RB", "RB", "LB", "LB"]) {
        await padPress(session, b);
        await session.pause(1500); // the page turns
        tabs.push((await look()).tab);
      }
      check(
        tabs[1] !== tabs[0] && tabs[2] !== tabs[1] && tabs[3] === tabs[1] && tabs[4] === tabs[0],
        `Murk's tabs by the bumpers: ${tabs.join(" > ")}`,
      );
      await pressTo((x) => x.top === "jetty", "the barge's menu, Murk's book closed by B", "B", 4);

      // The chart, then the Journal and its tabs.
      await moveTo("^Chart$", "LEFT");
      await padPress(session, "A");
      await settle("chart", "the chart");
      await padPress(session, "UP");
      check((await look()).top === "chart", `the chart did not stay open: ${v.top}`);
      await shown("a place on the chart");
      await pressTo((x) => x.top === "jetty", "the barge's menu, the chart closed by B", "B", 4);
      await moveTo("^Journal$", "RIGHT");
      await padPress(session, "A");
      await settle("journal", "the Journal");
      const page = (await look()).tab;
      await padPress(session, "RB");
      await session.pause(600);
      check((await look()).tab !== page, `RB did not turn the Journal's page from ${page}`);
      await padPress(session, "LB");
      await session.pause(600);
      check((await look()).tab === page, `LB did not turn back to ${page}: ${v.tab}`);
      await shown("the Journal");
      await pressTo((x) => x.top === "jetty", "the barge's menu, the Journal closed by B", "B", 4);

      // Settings from the barge's menu: Full screen, pressed from the controller, asks for a tap.
      await padPress(session, "B");
      check((await look()).top === "homepause", `B on the barge's menu opened ${v.top}`);
      await moveTo("^Settings$", "DOWN");
      await padPress(session, "A");
      await settle("settings", "Settings");
      if (await session.eval(() => !!document.fullscreenEnabled)) {
        // Up from Done reaches the Quality row (the centred button sits under it), then right to High, above the
        // column of switches, and down to Full screen.
        await moveTo("^(Auto|Low|Medium|High)$", "UP", 4);
        await moveTo("^High$", "RIGHT", 4);
        await moveTo("^Full screen$", "DOWN", 3);
        await padPress(session, "A");
        await session.waitFor("the full-screen line", 10_000, () =>
          document.body.innerText.includes("Tap the switch to fill the screen."),
        );
      }
      await padPress(session, "B");
      await padPress(session, "B");

      // And back out on the water.
      await moveTo("^Chart$", "LEFT");
      await padPress(session, "A");
      await pressTo((x) => x.top === "chart" && x.focus === "Sail", "Sail", "DOWN");
      await padPress(session, "A");
      await session.waitFor("the water", 120_000, () => window.__gw.flow === "playing");
      check((await look()).sound !== "running", "the sound started with no tap or key");
      return `screens ${seen.join(" > ")}`;
    },
  },
  {
    name: "controller alone in Murk's Tackle tab, at 1280 x 800 ratio 2 and at 844 x 390: A opens a part's tray, the d-pad keeps to it and stops on its last option with the A ring beside it, B closes it back to its part and the page does not turn, left from Rig 1 stays on the picture, A buys in a tray, and a part's kind is at least 13 px",
    fixture: "mid-mossmere",
    debug: true,
    open: { viewport: { width: 1280, height: 800 }, scale: 2, init: [GAMEPAD_INIT] },
    timeoutMs: 600_000,
    async run(session) {
      // The CPU-drawn 3D picture is skipped, as in "controller alone"; the book and the controller run as they do.
      await session.eval(() => (window.__gw.render.render = () => {}));
      await session.toHome();
      await session.closeGuides(4000);
      await session.eval(() => window.__padConnect());
      const HOST = RIG_HOST.shop;
      // What a controller player sees of the book: its top screen, the pages showing and the chapter lit, the open
      // tray, the focus (a part, a rig tab, or which of the tray's options) and the A ring's box beside it.
      const look = () =>
        session.eval((sel) => {
          const open = [...document.querySelectorAll(".gw-modal-layer > .gw-modal")].filter(
            (m) => !m.classList.contains("gw-out") && !m.dataset.held,
          );
          const host = document.querySelector(sel),
            f = document.querySelector(".gw-padfocus"),
            ring = [...document.querySelectorAll(".gw-padg.gw-on")].find((c) => c.textContent === "A"),
            opts = [...(host?.querySelectorAll(".gw-rig-tray button.gw-rig-opt") ?? [])],
            box = (el) => {
              const r = el?.getBoundingClientRect();
              return r ? { l: r.left, t: r.top, r: r.right, b: r.bottom } : null;
            };
          return {
            top: open.at(-1)?.dataset.modal ?? null,
            pages: [...document.querySelectorAll(".gw-mb-page")]
              .filter((p) => p.getBoundingClientRect().width > 0)
              .map((p) => p.dataset.page)
              .join(","),
            chapter: document.querySelector(".gw-book-tab[aria-selected=true]")?.textContent.trim() ?? null,
            tray: host?.querySelector(".gw-rig-tray")?.dataset.part ?? null,
            focus: f
              ? (f.getAttribute("aria-label") || f.textContent).trim().replace(/\s+/g, " ").slice(0, 40)
              : null,
            node: f?.classList.contains("gw-rig-node") ? f.dataset.part : null,
            inTray: !!f?.closest(".gw-rig-tray"),
            opt: f ? opts.indexOf(f) : -1,
            opts: opts.length,
            fbox: box(f),
            ring: box(ring),
          };
        }, HOST);
      let v;
      const press = async (button) => {
        await padPress(session, button);
        await session.pause(350);
        return (v = await look());
      };
      // Presses `button` until `ok` holds, at most `limit` times.
      const pressTo = async (ok, button, what, limit = 10) => {
        const path = [(v = await look()).focus];
        for (let i = 0; i < limit && !ok(v); i++) path.push((await press(button)).focus);
        check(
          ok(v),
          `the d-pad (${button}) did not reach ${what}: ${path.join(" > ")}; ${JSON.stringify(v)}`,
        );
      };
      const ringBeside = (x) =>
        !!x.ring &&
        !!x.fbox &&
        x.ring.r <= x.fbox.l + 1 &&
        x.ring.l >= 0 &&
        (x.ring.t + x.ring.b) / 2 > x.fbox.t &&
        (x.ring.t + x.ring.b) / 2 < x.fbox.b;
      const results = [];
      for (const size of [
        { width: 1280, height: 800 },
        { width: 844, height: 390 },
      ]) {
        const at = `${size.width} x ${size.height}`;
        await session.page.setViewportSize(size);
        await session.pause(800);
        await session.eval(() => window.__gw.ui.loop.openShelf({ tab: "tackle" }));
        await session.waitFor("Murk's Tackle tab", 15_000, (sel) => !!document.querySelector(sel), HOST);
        await session.pause(1500);
        // Nothing he sells for the tackle is in the purse's reach, so no tray opens by itself: the d-pad goes to
        // the bait's part (the longest tray, its lures) and A opens it at his goods.
        await pressTo((x) => x.node === "bait", "DOWN", `the bait's part (${at})`);
        const spread = { pages: v.pages, chapter: v.chapter };
        check(
          v.top === "shelf" && !v.tray && /^\d/.test(v.pages),
          `Murk's book at ${at}: ${JSON.stringify(v)}`,
        );
        await press("A");
        await session.pause(600);
        check(
          ((v = await look()), v.tray === "bait" && v.inTray && v.opts >= 4),
          `A on the bait's part at ${at}: ${JSON.stringify(v)}`,
        );
        // Down to the last option, and down once more stays there, with the A ring beside it.
        await pressTo((x) => x.opt === x.opts - 1, "DOWN", `the tray's last option (${at})`, 20);
        await press("DOWN");
        await session.pause(400);
        v = await look();
        check(
          v.tray === "bait" && v.opt === v.opts - 1 && ringBeside(v),
          `the tray's last option at ${at}: ${JSON.stringify(v)}`,
        );
        const last = { n: v.opts, gap: Math.round(v.fbox.l - v.ring.r) };
        // Left and right keep to the tray and do not turn the page.
        for (const b of ["LEFT", "RIGHT"]) {
          await press(b);
          check(
            v.tray === "bait" && v.opt === v.opts - 1 && v.pages === spread.pages,
            `${b} in the bait's tray at ${at}: ${JSON.stringify(v)}`,
          );
        }
        // B closes the tray back to its part; the book stays open on the same pages.
        await press("B");
        await session.pause(500);
        v = await look();
        check(
          v.top === "shelf" &&
            !v.tray &&
            v.node === "bait" &&
            v.pages === spread.pages &&
            v.chapter === spread.chapter,
          `B in the bait's tray at ${at}: ${JSON.stringify(v)} (the book showed ${JSON.stringify(spread)})`,
        );
        // Left from Rig 1 stays on it; right steps to Rig 2.
        await pressTo((x) => /^Rig 1\b/.test(x.focus ?? ""), "UP", `Rig 1 (${at})`);
        await press("LEFT");
        check(
          /^Rig 1\b/.test(v.focus ?? "") && v.pages === spread.pages,
          `left from Rig 1 at ${at}: ${JSON.stringify(v)}`,
        );
        await press("RIGHT");
        check(/^Rig 2\b/.test(v.focus ?? ""), `right from Rig 1 at ${at}: ${JSON.stringify(v)}`);
        results.push(`${at}: the bait's tray ends on option ${last.n}, the A ring ${last.gap} px left of it`);
        if (size.width === 844) {
          // A chooses in a tray: the rod's tray, its next rod bought with A. With nothing more for the rod on his
          // shelf, the part shows its kind, at least 13 px and clear of the drawing.
          await pressTo((x) => x.node === "rod", "DOWN", `the rod's part (${at})`);
          await press("A");
          await session.pause(600);
          await pressTo(
            (x) => x.inTray && x.opt === x.opts - 1,
            "DOWN",
            `the rod's tray's last option (${at})`,
          );
          const rod = await session.eval(
            (sel) => document.querySelector(`${sel} .gw-padfocus`)?.dataset.buy ?? null,
            HOST,
          );
          check(rod?.startsWith("rod:"), `the rod's tray ends on ${rod}`);
          await session.eval(() => window.__gw.debug.loop.giveClams(500));
          const had = await session.eval(() => window.__gw.progression.loop.state().clams);
          await press("A");
          await session.pause(1200);
          const bought = await session.eval(
            (id) =>
              window.__gw.progression.loop
                .shelf()
                .tabs.find((t) => t.id === "tackle")
                .items.some((c) => c.id === id && c.bought === true),
            rod,
          );
          const paid = had - (await session.eval(() => window.__gw.progression.loop.state().clams));
          check(bought && paid > 0, `A on ${rod}: bought ${bought}, paid ${paid}`);
          await press("B");
          await session.pause(500);
          const kind = await session.eval((sel) => {
            const b = document.querySelector(`${sel} .gw-rig-node[data-part="rod"]`),
              k = b?.querySelector(".gw-rig-kind"),
              r = k?.getBoundingClientRect();
            if (!r) return null;
            const drawn = new Set();
            for (let x = r.left + 0.5; x < r.right; x += 2)
              for (let y = r.top + 0.5; y < r.bottom; y += 2)
                for (const el of document.elementsFromPoint(x, y))
                  if (el instanceof SVGElement && el.closest(".gw-rig") && el.tagName !== "svg") {
                    const c = el.getAttribute("class") || el.tagName;
                    /gw-rig-(band|bed|hit)/.test(c) || drawn.add(c);
                  }
            return { text: k.textContent, px: parseFloat(getComputedStyle(k).fontSize), drawn: [...drawn] };
          }, HOST);
          check(
            kind && kind.text === "Rod" && kind.px >= 13 && !kind.drawn.length,
            `the rod's kind at ${at}: ${JSON.stringify(kind)}`,
          );
          results.push(`the rod bought by A for ${paid}; its kind ${kind.px} px`);
        }
        await press("B");
        await session.pause(800);
        check((v = await look()).top === "jetty", `B on the picture at ${at} left ${v.top} open`);
      }
      return results.join("; ");
    },
  },
  {
    name: "real time at 144 Hz: on a 144 Hz screen the dusk, a strike window, a fight, its landing and the raft's sailing speed take the same real time as at 60 Hz",
    fixture: "mid-mossmere",
    debug: true,
    open: { init: [[VIRTUAL_CLOCK, 144], GAMEPAD_INIT] },
    timeoutMs: 900_000,
    async run(session, { browser }) {
      const fast = await timeRealPlay(session);
      const other = await GameSession.open(browser, {
        page: PAGE,
        save: readFileSync(join(FIXTURES_DIR, "mid-mossmere.json"), "utf8"),
        debug: true,
        viewport: VIEWPORT,
        init: [[VIRTUAL_CLOCK, 60], GAMEPAD_INIT],
      });
      let slow;
      try {
        await other.boot();
        slow = await timeRealPlay(other);
        await other.collectGameErrors();
        check(!other.errors.length, `the 60 Hz game: ${other.errors.join("; ")}`);
      } finally {
        await other.close();
      }
      check(
        Math.abs(fast.hz - 144) < 1 && Math.abs(slow.hz - 60) < 1,
        `frame rates ${fast.hz} and ${slow.hz}`,
      );
      // Within two frames of the slower screen (a state is seen at the first frame after it changes).
      const frames2 = 2000 / 60;
      for (const k of ["dusk", "window", "fight", "landing"])
        check(
          Math.abs(fast[k] - slow[k]) <= frames2,
          `${k}: ${fast[k].toFixed(1)} ms at 144 Hz against ${slow[k].toFixed(1)} ms at 60 Hz`,
        );
      check(
        Math.abs(fast.sail / slow.sail - 1) < 0.01,
        `sailing ${fast.sail.toFixed(3)} against ${slow.sail.toFixed(3)} m/s`,
      );
      const ms = (x) => `${Math.round(x)}`;
      return `144 against 60 Hz: dusk ${ms(fast.dusk)}/${ms(slow.dusk)} ms, strike window ${ms(fast.window)}/${ms(slow.window)}, fight ${ms(fast.fight)}/${ms(slow.fight)}, landing ${ms(fast.landing)}/${ms(slow.landing)}, sailing ${fast.sail.toFixed(2)}/${slow.sail.toFixed(2)} m/s`;
    },
  },

  // ---- Sporewood's hunt: the wandering island (sporewood-plan.md, its fourteen beats) -----------------------------
  {
    name: "Sporewood hunt, the tale: told at the tally of Sporewood's own evening 2, never its evening 1, every line Murk's in his box; the notepad then opens by itself, blank under Where, Suspects and Gear, and nothing names her",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withSporeHunt({ lake: 0 }),
    async run(session) {
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      const first = await session.eval(() => ({
        lake: window.__gw.state.run.lakeEvening,
        evening: window.__gw.state.run.evening,
      }));
      check(first.lake === 1 && first.evening > 1, `the trip's evenings: ${JSON.stringify(first)}`);
      // Burr's lamp is dark on Sporewood's evening 1, even at dusk.
      await atDusk(session, 3);
      check(
        (await session.eval(() => window.__gw.data.greenhouseLampLit(window.__gw))) === false,
        "Burr's lamp is lit on Sporewood's evening 1",
      );
      const one = await sporeTally(session);
      check(!one.hunt && !one.pad, `Sporewood's evening 1 tally: ${JSON.stringify(one)}`);
      check((await swHunt(session)).taleAt === 0, "the tale was told on evening 1");
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      await atDusk(session, 3);
      check(
        (await session.eval(() => window.__gw.data.greenhouseLampLit(window.__gw))) === true,
        "Burr's lamp is not lit at dusk on Sporewood's evening 2",
      );
      await atNight(session, 5);
      const two = await sporeTally(session);
      check(
        two.hunt.includes(SW_TALE) && two.hunt.includes(SW_TALE_MURK),
        `the tale on the card: ${two.hunt}`,
      );
      const told = two.murk.filter((m) => m.text === SW_TALE || m.text === SW_TALE_MURK);
      check(
        told.length === 2 && told.every((m) => m.tag === "Murk"),
        `the tale in Murk's box: ${JSON.stringify(two.murk)}`,
      );
      const pad = two.pad;
      check(
        pad && pad.places === 5 && pad.blank === 5 && pad.page === "where",
        `the notepad: ${JSON.stringify(pad)}`,
      );
      check(
        JSON.stringify(pad.pages) === '["Where","Suspects","Gear"]' && pad.next === SW_NEXT_BURR,
        `its words: ${JSON.stringify(pad)}`,
      );
      const record = await swHunt(session);
      check(record.taleAt > 0 && record.padDue === false, `the record: ${JSON.stringify(record)}`);
      const shown = JSON.stringify([two.hunt, two.murk, pad]);
      check(!SW_HER_WORDS.test(shown), `her name or kind was shown: ${shown.match(SW_HER_WORDS)}`);
      return `no lamp or tale on Sporewood's evening 1; the tale (two lines, both Murk's) and a blank notepad at its evening 2 tally`;
    },
  },

  {
    name: "Sporewood hunt, old saves: a Sporewood save from before the hunt loads with its hunt record filled in and Mossmere's as it was, and its next tally tells the tale (it is Sporewood's evening 2)",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session, { fixture }) {
      check(!fixture.meta.loop.hunt?.sporewood, "the fixture already has a Sporewood hunt record");
      await session.toHome();
      const loaded = await swHunt(session);
      check(
        loaded &&
          loaded.taleAt === 0 &&
          loaded.found === false &&
          loaded.sketches?.map === 0 &&
          JSON.stringify(Object.keys(loaded.marks)) === '["beak","plates","razor","pads","person"]' &&
          loaded.scenesSeen &&
          loaded.pods === 0,
        `the record: ${JSON.stringify(loaded)}`,
      );
      const moss = await session.eval(() =>
        JSON.parse(JSON.stringify(window.__gw.progression.loop.state().hunt.mossmere)),
      );
      check(
        JSON.stringify(Object.keys(moss.marks)) === '["cuts","holes","ring"]' &&
          !("scenesSeen" in moss) &&
          !("pods" in moss),
        `Mossmere's record: ${JSON.stringify(moss)}`,
      );
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      check(
        (await session.eval(() => window.__gw.state.run.lakeEvening)) === 2,
        "the trip is not Sporewood's evening 2",
      );
      const t = await sporeTally(session);
      check(t.hunt.includes(SW_TALE), `the tale at its next tally: ${t.hunt}`);
      check(t.pad?.blank === 5, `the notepad: ${JSON.stringify(t.pad)}`);
      return "record filled in, Mossmere's unchanged, the tale at the next tally";
    },
  },

  {
    name: "Sporewood hunt, Burr: from Sporewood's evening 2 his lamp is lit at the Greenhouse at dusk and night; within his reach he talks once (four boxes under his name) and draws his almanac page, sketch 1, the leaders' beat, then only greets that night; next night one new line, then his greeting; never by day",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withSporeHunt({ lake: 1, record: SW_TALE_TOLD }),
    async run(session) {
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      // By day: no lamp, and he says nothing.
      await session.eval(() => window.__gw.debug.setPhase("calm"));
      await raftAt(session, NEAR_BURR);
      check((await hearBurr(session, 5000)).length === 0, "Burr spoke by day");
      await raftAt(session, AWAY_FROM_BURR);
      await atDusk(session, 3);
      check(
        (await session.eval(() => window.__gw.progression.loop.hobHere())) === true,
        "Burr is not there at dusk on Sporewood's evening 2",
      );
      await session.pause(1200);
      await raftAt(session, NEAR_BURR);
      const first = await hearBurr(session, 30_000);
      check(
        JSON.stringify(first.map((l) => l.text)) === JSON.stringify(SW_BURR_FIRST) &&
          first.every((l) => l.tag === "Burr"),
        `his first talk: ${JSON.stringify(first)}`,
      );
      let record = await swHunt(session);
      check(
        record.sketches.map > 0 && record.mapBy === "hob",
        `his almanac: ${JSON.stringify(record.sketches)}`,
      );
      const beat = await session.eval(
        () => window.__gw.progression.loop.state().arrivals.beats.sporewood_leaders,
      );
      check(beat > 0, `the leaders' beat: ${beat}`);
      // Away and back the same night: his greeting, as Hob's; then nothing more.
      const words0 = await swWords(session);
      await raftAt(session, AWAY_FROM_BURR);
      await session.pause(1500);
      await raftAt(session, NEAR_BURR);
      const greet = await hearBurr(session, 15_000);
      check(
        greet.length === 1 && greet[0].text === words0.hob.greeting,
        `the same night again: ${JSON.stringify(greet)}`,
      );
      await raftAt(session, AWAY_FROM_BURR);
      await session.pause(1500);
      await raftAt(session, NEAR_BURR);
      check((await hearBurr(session, 6000)).length === 0, "Burr spoke a third time in one night");
      const t = await sporeTally(session);
      check(
        t.pad?.drawn?.includes("map"),
        `the almanac in the notepad at the tally: ${JSON.stringify(t.pad)}`,
      );
      // The next night: one new line, then his greeting.
      const words = await swWords(session);
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      await atDusk(session, 3);
      await raftAt(session, NEAR_BURR);
      const line = await hearBurr(session, 30_000);
      check(
        line.length === 1 && line[0].text === words.hob.nights.seasons,
        `his night line: ${JSON.stringify(line)}`,
      );
      await raftAt(session, AWAY_FROM_BURR);
      await session.pause(1500);
      await raftAt(session, NEAR_BURR);
      const hello = await hearBurr(session, 20_000);
      check(
        hello.length === 1 && hello[0].text === words.hob.greeting,
        `his greeting: ${JSON.stringify(hello)}`,
      );
      record = await swHunt(session);
      check(
        JSON.stringify(record.hobLines) === '["seasons"]',
        `his lines said: ${JSON.stringify(record.hobLines)}`,
      );
      return "dark by day; four boxes and his almanac at dusk; one line the next night, then his greeting";
    },
  },

  {
    name: "Sporewood hunt, Burr missed: after one evening Murk says where Burr's lamp is, after two Murk passes on his almanac page; the line-up comes at the tally after that",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withSporeHunt({ lake: 2, record: SW_TALE_TOLD }),
    async run(session) {
      const words = await swWords(session);
      const said = [];
      for (let k = 0; k < 3; k++) {
        await session.sail({ water: "sporewood", ...SLOW_SAIL });
        const t = await sporeTally(session);
        said.push({ hunt: t.hunt, murk: t.murk.map((m) => m.text), pad: t.pad?.drawn ?? null });
      }
      check(said[0].hunt.includes(words.murk.findHob), `after one evening: ${JSON.stringify(said[0])}`);
      check(
        said[1].hunt.includes(words.murk.mapPassed) && said[1].pad?.includes("map"),
        `after two: ${JSON.stringify(said[1])}`,
      );
      check(
        said[2].hunt.includes(words.murk.lineup) && said[2].pad?.includes("lineup"),
        `the line-up next: ${JSON.stringify(said[2])}`,
      );
      const record = await swHunt(session);
      check(record.mapBy === "murk" && record.sketches.lineup > 0, `the record: ${JSON.stringify(record)}`);
      return "Murk's nudge, then the page passed on, then the line-up";
    },
  },

  {
    name: "Sporewood hunt, line-up and marks: Murk names the five crushers at the first tally after Burr's almanac; each suspect's catch card shows its own mark and line, and its first catch crosses it out with its reason; none before the almanac",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withSporeHunt({ lake: 3, record: SW_ALMANAC }),
    async run(session) {
      const words = await swWords(session);
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      const t = await sporeTally(session);
      check(t.hunt.includes(words.murk.lineup), `the line-up's tally: ${t.hunt}`);
      check(t.pad?.drawn?.includes("lineup"), `sketch 3: ${JSON.stringify(t.pad)}`);
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      await listenSpore(session);
      const want = {
        festival_puffer: "beak",
        sporebelly_puffer: "beak",
        velvet_ray: "plates",
        razorpane_piranha: "razor",
        cindertail_catfish: "pads",
      };
      const cards = {};
      for (const id of Object.keys(want)) cards[id] = await swCatchMark(session, id);
      for (const [id, mark] of Object.entries(want))
        check(
          cards[id].mark === mark && cards[id].line === words.marks.own[mark] && cards[id].art,
          `${id}'s card: ${JSON.stringify({ mark: cards[id].mark, line: cards[id].line })}`,
        );
      // An ordinary fish carries no mark.
      const plain = await swCatchMark(session, "falsesmile_barb");
      check(!plain.line, `a barb's card: ${JSON.stringify(plain)}`);
      const record = await swHunt(session);
      check(
        Object.keys(want).every((id) => record.crossed[id] > 0) &&
          ["beak", "plates", "razor", "pads"].every((m) => record.marks[m] > 0) &&
          record.marks.person === 0,
        `crossed and marks: ${JSON.stringify({ crossed: record.crossed, marks: record.marks })}`,
      );
      const toasts = (await swSeen(session)).toasts;
      check(
        Object.keys(want).every((id) => toasts.includes(words.pad.lineup.fish[id].why)),
        `the reasons: ${JSON.stringify(toasts)}`,
      );
      return `five cards with their marks (${Object.values(want).join(", ")}), five crossed out with their reasons`;
    },
  },

  {
    name: "Sporewood hunt, cracked pods: in her time near the evening's eddy a cast sometimes brings up a pod cracked through, with its lines; the first marks her teeth and brings the Burl Hook with Murk's hunt line; none before the almanac, far off or outside her time",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withSporeHunt({ lake: 3, record: SW_LINEUP }),
    async run(session) {
      const words = await swWords(session);
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      await listenSpore(session);
      // The test the cast makes (crackedPodHere): near her eddy in her time only, and only with the almanac.
      const here = await session.eval(async () => {
        const g = window.__gw,
          D = g.data,
          run = g.state.run,
          loop = g.progression.loop.state(),
          at = D.herWaterAt("sporewood", run.evening),
          test = (dx) => D.crackedPodHere(loop, run, at.x + dx, at.z);
        g.debug.setPhase("dusk");
        run.phaseTime = 10;
        const inTime = { near: test(5), edge: test(15.5), far: test(17) };
        g.debug.setPhase("calm");
        const day = test(5);
        g.debug.setPhase("dusk");
        run.phaseTime = 10;
        const map = loop.hunt.sporewood.sketches.map;
        loop.hunt.sporewood.sketches.map = 0;
        const noMap = test(5);
        loop.hunt.sporewood.sketches.map = map;
        return { inTime, day, noMap };
      });
      check(
        here.inTime.near && here.inTime.edge && !here.inTime.far && !here.day && !here.noMap,
        `where and when a pod can come up: ${JSON.stringify(here)}`,
      );
      // Real casts by her eddy in her time: some bring up a pod, the line comes back, and the first has its lines.
      await raftByEddy(session, 14);
      await atSeedfall(session, 12);
      const at = await swEddy(session);
      let pods = 0,
        casts = 0;
      for (; casts < 14 && pods < 2; casts++) {
        await lineIn(session);
        await atSeedfall(session, 12 + casts);
        const cast = await session.eval((a) => {
          const g = window.__gw;
          g.player.teleport({ x: a.x + 14, z: a.z }, Math.PI / 2);
          return g.debug.castAt(a.x + 8, a.z, 0.6);
        }, at);
        check(
          cast,
          `cast ${casts} was refused: ${JSON.stringify(await session.eval(() => window.__gw.fishing.state))}`,
        );
        // The pod comes 1.2 s of the game's clock after the float lands: wait for it, or for the line to change.
        await session
          .waitFor(
            "a pod or the line waiting on",
            20_000,
            (n) => {
              const g = window.__gw,
                f = g.debug.fishing();
              return (
                window.__sw.pods.length > n ||
                (f?.state === "waiting" && !f.podDue) ||
                (!!f && f.state !== "waiting" && f.state !== "casting")
              );
            },
            pods,
          )
          .catch(() => {});
        pods = (await swSeen(session)).pods.length;
      }
      await lineIn(session);
      const seen = await swSeen(session);
      check(
        seen.pods.length >= 1 && seen.pods[0].first === true,
        `pods in ${casts} casts: ${JSON.stringify(seen.pods)}`,
      );
      check(
        seen.toasts.includes(words.marks.pod) &&
          seen.toasts.includes(words.marks.person) &&
          seen.toasts.filter((t) => t === DRAWN).length === 1,
        `the pod's lines: ${JSON.stringify(seen.toasts)}`,
      );
      const record = await swHunt(session);
      check(
        record.marks.person > 0 && record.pods === seen.pods.length,
        `the record: ${JSON.stringify(record.marks)}`,
      );
      const beats = await session.eval(() => window.__gw.progression.loop.state().arrivals.beats.burl_hook);
      check(beats > 0, `the Burl Hook's beat: ${beats}`);
      const t = await sporeTally(session);
      check(
        t.trip?.gift === "burl_hook" &&
          t.trip.giftSay === "hunt" &&
          t.gift.includes(
            words.murk && (await session.eval(() => window.__gw.data.TEXT_LOOP.arrivals.lines.burlHunt)),
          ),
        `the Burl Hook at the tally: ${JSON.stringify(t.trip)} ${t.gift}`,
      );
      return `${seen.pods.length} pod(s) in ${casts} casts; the Burl Hook with Murk's hunt line`;
    },
  },

  {
    name: "Sporewood hunt, moss rafts: in her time once the almanac is drawn, every 20 to 30 s a clump of moss sets off 12 to 18 m from the evening's eddy and drifts in to it, with a word only within 25 m; none by day, before the almanac or once she is landed",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    editSave: withSporeHunt({ lake: 3, record: SW_LINEUP }),
    async run(session) {
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      await listenSpore(session);
      const words = await swWords(session);
      // 14 m off: near enough to see the rafts, too far for the island to rise.
      const at = await raftByEddy(session, 14);
      // Her time, then two minutes of it in steps.
      await atSeedfall(session, 0.2, { evening: await session.eval(() => window.__gw.state.run.evening) });
      for (let tau = 2; tau <= 122; tau += 4) await atSeedfall(session, tau);
      let seen = await swSeen(session);
      const rafts = seen.rafts;
      check(rafts.length >= 4 && rafts.length <= 7, `${rafts.length} moss rafts in two minutes`);
      for (const r of rafts) {
        const d = Math.hypot(r.x - at.x, r.z - at.z);
        check(
          d >= 11.9 && d <= 18.1 && r.raft && Math.hypot(r.raft.tx - at.x, r.raft.tz - at.z) < 0.01,
          `a raft: ${JSON.stringify(r)} (${d.toFixed(1)} m out)`,
        );
      }
      check(
        rafts.every((r) => !!r.word),
        `a raft seen from 14 m off her eddy had no word: ${JSON.stringify(rafts)}`,
      );
      const said = seen.toasts.filter((t) => /moss and caps/.test(t));
      check(
        said.length === rafts.length &&
          said.every(
            (t) =>
              t === words.water.boilClose ||
              Object.values(words.water.where).some((w) => t === words.water.boil.replace("{where}", w)),
          ),
        `their words: ${JSON.stringify(said)}`,
      );
      // Far off: rafts still come, with no word.
      await session.eval((a) => window.__gw.player.teleport({ x: a.x + 60, z: a.z }, 0), at);
      const before = rafts.length;
      for (let tau = 124; tau <= 176; tau += 4) await atSeedfall(session, tau);
      seen = await swSeen(session);
      const far = seen.rafts.slice(before);
      check(far.length >= 1 && far.every((r) => !r.word), `far off: ${JSON.stringify(far)}`);
      // By day and before the almanac: none.
      await session.eval(() => {
        const g = window.__gw;
        g.progression.loop.state().hunt.sporewood.sketches.map = 0;
      });
      const n = seen.rafts.length;
      await atSeedfall(session, 0.2, {
        evening: (await session.eval(() => window.__gw.state.run.evening)) + 1,
      });
      for (let tau = 4; tau <= 64; tau += 4) await atSeedfall(session, tau);
      check((await swSeen(session)).rafts.length === n, "moss rafts before the almanac");
      return `${rafts.length} rafts in two minutes from 12 to 18 m out, a word within 25 m, none far off or before the almanac`;
    },
  },

  {
    name: "Sporewood hunt, the island rises: the first time the raft comes within 10 m of the evening's eddy in her time once the almanac is drawn, she surfaces: sketch 2, its lines, the island cutscene (a plain title card when its director is missing), and the four eddies on the chart; Murk's word at the tally",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withSporeHunt({ lake: 3, record: SW_LINEUP }),
    async run(session) {
      const words = await swWords(session);
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      await listenSpore(session);
      // Near it by day, and in her time but 12 m off: nothing.
      await session.eval(() => window.__gw.debug.setPhase("calm"));
      await raftByEddy(session, 6);
      await session.pause(1500);
      await raftByEddy(session, 12);
      await atSeedfall(session, 15);
      await session.pause(1500);
      check((await swHunt(session)).found === false, "her water was found by day or from 12 m");
      // Within 10 m in her time: she rises.
      await raftByEddy(session, 7);
      await session.waitFor("the island to rise", 30_000, () => window.__sw.found.length > 0);
      await session.waitFor("the island's scene to end", 120_000, () =>
        window.__sw.scene.some((s) => s.startsWith("island:end")),
      );
      const seen = await swSeen(session);
      const record = await swHunt(session);
      check(
        record.found &&
          record.foundBy === "rise" &&
          record.sketches.taken > 0 &&
          record.scenesSeen.island > 0,
        `the record: ${JSON.stringify(record)}`,
      );
      const plain = seen.scene.includes("island:start:plain");
      check(
        seen.scene[0].startsWith("island:start") &&
          (!plain || seen.titles.includes(`title:${words.scenes.island.title}`)),
        `the scene: ${JSON.stringify(seen)}`,
      );
      check(
        seen.toasts.includes(words.water.rise) &&
          seen.toasts.includes(DRAWN) &&
          seen.toasts.includes(words.scenes.island.after),
        `the lines: ${JSON.stringify(seen.toasts)}`,
      );
      check(!SW_HER_WORDS.test(seen.toasts.join(" ")), "a line named her");
      const eddies = await session.eval(() =>
        window.__gw.data.chartEddiesOf(window.__gw.progression.loop.state()),
      );
      check(eddies.sporewood?.length === 4, `the chart's eddies: ${JSON.stringify(eddies)}`);
      // Once only.
      await raftByEddy(session, 20);
      await session.pause(1000);
      await raftByEddy(session, 5);
      await session.pause(2500);
      check((await swSeen(session)).found.length === 1, "she rose twice");
      const t = await sporeTally(session);
      check(t.hunt.includes(words.murk.found), `Murk's word on the find: ${t.hunt}`);
      check(t.pad?.drawn?.includes("taken"), `sketch 2 at the tally: ${JSON.stringify(t.pad)}`);
      return `she rose once at 7 m in her time (${plain ? "plain title card" : "the art's scene"}); four eddies on the chart; Murk's word`;
    },
  },

  {
    name: "Sporewood hunt, the crunch: it plays once, at the first seedfall after the night she rose, 6 s after the first sigh; never on the night she rose; one press skips it, its line shows once; on later nights a splash marks her eddy instead",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withSporeHunt({ lake: 4, record: SW_RISEN }),
    async run(session) {
      const words = await swWords(session);
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      await listenSpore(session);
      // The night she rose (by the record): none.
      await atSeedfall(session, 0.2, { evening: SW_RISEN.foundEvening });
      await atSeedfall(session, 20);
      await session.pause(2000);
      check(!(await swSeen(session)).scene.length, "the crunch on the night she rose");
      // A later night: it waits until 6 s after the first sigh, then plays; one press skips it.
      const evening = (await session.eval(() => window.__gw.state.run.evening)) + 1;
      await atSeedfall(session, 0.2, { evening });
      await atSeedfall(session, 4);
      await session.pause(1500);
      check(!(await swSeen(session)).scene.length, "it played before 6 s");
      await atSeedfall(session, 8);
      await session.waitFor("the crunch to start", 60_000, () =>
        window.__sw.scene.some((s) => s.startsWith("crunch:start")),
      );
      const clock = await session.eval(() => window.__gw.state.run.phaseTime);
      await session.pause(1500);
      check(
        Math.abs((await session.eval(() => window.__gw.state.run.phaseTime)) - clock) < 0.05,
        "the clock ran while the crunch played",
      );
      // One press skips it.
      await session.page.keyboard.press("Enter");
      await session.waitFor("the crunch to end", 30_000, () =>
        window.__sw.scene.some((s) => s.startsWith("crunch:end")),
      );
      let seen = await swSeen(session);
      check(
        seen.toasts.filter((t) => t === words.scenes.crunch.after).length === 1 &&
          (await swHunt(session)).scenesSeen.crunch > 0,
        `the crunch: ${JSON.stringify(seen)}`,
      );
      // The next night: a splash at her eddy, and no scene.
      await atSeedfall(session, 0.2, { evening: evening + 1 });
      await atSeedfall(session, 12);
      await session.pause(1500);
      seen = await swSeen(session);
      check(
        seen.scene.filter((s) => s.startsWith("crunch:start")).length === 1 && seen.scene.includes("mark"),
        `the next night: ${JSON.stringify(seen.scene)}`,
      );
      return "not the night she rose; once at 6 s, clock still, skipped with its line; then a splash";
    },
  },

  {
    name: "Sporewood hunt, her refusal and her take: at her eddy in her time she noses any bait but a Capseed, a Capseed under a still float and a lure, each with its line once a night and no try; the first draws sketch 4; a Capseed under the Drift Float takes about 1 in 3, only once the Burl Hook and the Brass Trace are shelved or owned; three tries a night",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withSporeHunt({ lake: 4, record: SW_RISEN, ...SW_TAKE_PARTS }),
    async run(session) {
      const words = await swWords(session);
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      await listenSpore(session);
      const ev = await session.eval(() => window.__gw.state.run.evening);
      await atSeedfall(session, 0.2, { evening: ev });
      await atSeedfall(session, 30);
      const at = await raftByEddy(session, 9);
      const cast = (bait, u, depth = "drift", off = 2) =>
        session.eval(
          ([bait, u, depth, at, off]) => {
            const g = window.__gw;
            g.state.run.bait.capseed = 3;
            g.progression.loop.state().fitted.depth = depth;
            return g.debug.fishHerCast({ bait, u, at: { x: at.x + off, z: at.z } });
          },
          [bait, u, depth, at, off],
        );
      // Out of her water (8 m off): she does not answer.
      check((await cast("capseed", 0.01, "drift", 8)) === null, "she answered 8 m from her eddy");
      const cake = await cast("spore_cake", 0.1),
        still = await cast("capseed", 0.1, "float"),
        lure = await session.eval(
          ([at]) => {
            const g = window.__gw;
            g.state.run.lure = "seedpod_twirl";
            const a = g.debug.fishHerCast({ bait: "spore_cake", u: 0.1, at: { x: at.x + 2, z: at.z } });
            g.state.run.lure = null;
            return a;
          },
          [at],
        );
      check(
        cake.part === "bait" && cake.said === words.refusal.drawn && !cake.tried,
        `Spore Cake: ${JSON.stringify(cake)}`,
      );
      check(still.part === "depth" && still.said && !still.tried, `a still float: ${JSON.stringify(still)}`);
      check(
        lure.part === "lure" && lure.said === words.refusal.lure && !lure.tried,
        `a lure: ${JSON.stringify(lure)}`,
      );
      let record = await swHunt(session);
      check(
        record.sketches.swirl > 0 && record.swirlKind === "left",
        `sketch 4: ${JSON.stringify({ k: record.swirlKind, s: record.sketches })}`,
      );
      // Then the part's own line, once a night: the same again says it, and a third time nothing.
      const again = await cast("spore_cake", 0.1),
        third0 = await cast("spore_cake", 0.1);
      check(
        again.part === "bait" &&
          again.said === words.refusal.bait.replace("{your}", "your Spore Cake") &&
          !third0.said,
        `the bait's line once: ${JSON.stringify([again, third0])}`,
      );
      // Her take: a Capseed under the Drift Float, rolled under 1 in 3.
      const take = await cast("capseed", 0.2);
      check(take.take === true && take.tried && take.tries === 1, `a take: ${JSON.stringify(take)}`);
      const miss = await cast("capseed", 0.5);
      check(!miss.take && miss.tried && miss.tries === 2 && !miss.part, `a miss: ${JSON.stringify(miss)}`);
      const third = await cast("capseed", 0.9);
      check(
        third.tries === 3 && third.open === false,
        `three tries close her time: ${JSON.stringify(third)}`,
      );
      // Her chance, by the game's rule.
      const chance = await session.eval(() => {
        const D = window.__gw.data,
          sp = D.SPECIES_BY_ID.drifting_grove;
        const c = (bait, onLead, lure = null) =>
          D.legendBaitChance?.(sp, { bait, onLead, lure, water: "sporewood" });
        return {
          capDrift: c("capseed", true),
          capFloat: c("capseed", false),
          cake: c("spore_cake", true),
          lure: c("capseed", true, "seedpod_twirl"),
        };
      });
      check(
        chance.capDrift == null ||
          (Math.abs(chance.capDrift - 1 / 3) < 1e-9 &&
            chance.capFloat === 0 &&
            chance.cake === 0 &&
            chance.lure === 0),
        `her chance: ${JSON.stringify(chance)}`,
      );
      // The gate: with the Brass Trace neither shelved nor owned, a right rig is no bite and no try.
      await atSeedfall(session, 0.2, { evening: ev + 1 });
      await atSeedfall(session, 30);
      const at2 = await raftByEddy(session, 9);
      await session.eval(() => {
        const L = window.__gw.progression.loop.state();
        L.parts = L.parts.filter((id) => id !== "brass_trace");
        L.arrivals.shelved = L.arrivals.shelved.filter((id) => id !== "brass_trace");
        L.fitted.leader = "plain_knot";
      });
      const gated = await session.eval(
        ([at]) => {
          const g = window.__gw;
          g.state.run.bait.capseed = 3;
          return g.debug.fishHerCast({ bait: "capseed", u: 0.1, at: { x: at.x + 2, z: at.z } });
        },
        [at2],
      );
      check(gated.part === "gate" && !gated.take && !gated.said, `the gate: ${JSON.stringify(gated)}`);
      record = await swHunt(session);
      return `refusals of Spore Cake, a still float and a lure with sketch 4 "${words.pad.swirl.left.replace("{bait}", "the Spore Cake").slice(0, 40)}..."; a take under 1 in 3; three tries; the gate`;
    },
  },

  {
    name: "Sporewood hunt, her losses: the Mere Hook crushed early, the Plain Knot bitten through halfway, a weak line at the end; each named, taught, notched and drawn into sketch 5, with no wound; on the Burl Hook, Brass Trace and Mothsilk a lost fight says everything held",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withSporeHunt({
      lake: 6,
      record: { ...SW_RISEN, sketches: { ...SW_RISEN.sketches, swirl: 5 }, swirlKind: "left" },
      ...SW_TAKE_PARTS,
      line: 1,
    }),
    async run(session) {
      const words = await swWords(session);
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      const away = await session.eval(() => window.__gw.data.TEXT_LOOP.legendAway.drifting_grove);
      const fit = (hook, leader) =>
        session.eval(
          ([hook, leader]) => {
            const f = window.__gw.progression.loop.state().fitted;
            (f.hook = hook), (f.leader = leader), (f.depth = "drift");
          },
          [hook, leader],
        );
      const lose = async (hook, leader) => {
        await fit(hook, leader);
        const r = await hookAndPlayOut(session, "drifting_grove", null);
        await session.pause(1500);
        return { reason: r.escape?.legendLossReason ?? null, text: r.escape?.legendLossText ?? null, p: r.p };
      };
      const hook = await lose("mere_hook", "plain_knot");
      const leader = await lose("burl_hook", "plain_knot");
      const line = await lose("burl_hook", "brass_trace");
      check(
        hook.reason === "hook" && hook.text === away.hook && hook.p === 0,
        `the hook: ${JSON.stringify(hook)}`,
      );
      check(leader.reason === "leader" && leader.text === away.leader, `the knot: ${JSON.stringify(leader)}`);
      check(line.reason === "line" && line.text === away.line, `the line: ${JSON.stringify(line)}`);
      const record = await swHunt(session);
      check(
        JSON.stringify(record.back) === '["hook","leader","line"]' &&
          record.lessons.hook &&
          record.lessons.leader &&
          record.lessons.line &&
          record.sketches.back > 0,
        `taught and drawn: ${JSON.stringify({ back: record.back, lessons: record.lessons })}`,
      );
      const marks = await session.eval(() =>
        JSON.parse(JSON.stringify(window.__gw.progression.loop.state().rigMarks)),
      );
      check(
        ["hook:mere_hook", "leader:plain_knot"].every((k) => marks.notch.includes(k)),
        `the rig picture's notches: ${JSON.stringify(marks)}`,
      );
      const wounds = await session.eval(() => window.__gw.state.meta.legendWounds?.drifting_grove ?? 0);
      check(wounds === 0, `a part's loss wounded her: ${wounds}`);
      // On the Mothsilk (or better) every part holds: a lost fight is the dice, and wounds her.
      await session.eval(() => (window.__gw.progression.loop.state().tackle.line = 2));
      await fit("burl_hook", "brass_trace");
      const held = await hookAndPlayOut(session, "drifting_grove", "lose");
      check(
        held.escape?.legendLossReason === "fight" &&
          String(held.escape?.legendLossText).startsWith(away.fight),
        `on the right rig: ${JSON.stringify(held.escape)}`,
      );
      const parts = await session.eval(() => {
        const D = window.__gw.data;
        const at = (line) =>
          D.catchParts("drifting_grove", "legend", { hold: { rod: 6, line, reel: 6 } }, { strike: "clean" });
        return { root: at(3), moth: at(7) };
      });
      check(
        parts.root.landingBlockedBy === "line" && parts.moth.p > 0 && !parts.moth.landingBlockedBy,
        `the line rule: ${JSON.stringify(parts)}`,
      );
      return `crushed, bitten, snapped, each drawn; on the right rig "${away.fight}"; Rootthread blocked, Mothsilk ${parts.moth.p.toFixed(3)}`;
    },
  },

  {
    name: "Sporewood hunt, the ending: landed, she gets the measuring card as the Meadowback Pacu and one Let go with Burr's seed taken; the tally puts 1,000 into Sporewood's purse with Murk's line first, then Burr's Seed, then his word that Glasswater is not charted; no chart is laid; the notepad is solved; each landing makes her next fight harder",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withSporeHunt({
      lake: 7,
      record: { ...SW_RISEN, sketches: { ...SW_RISEN.sketches, swirl: 5 }, swirlKind: "left" },
      ...SW_TAKE_PARTS,
      line: 2,
    }),
    async run(session) {
      const words = await swWords(session);
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      await listenSpore(session);
      const before = await session.eval(() => ({
        clams: window.__gw.progression.loop.state().clams,
        lakes: window.__gw.progression.loop.state().maps.lakes.slice(),
        growth: window.__gw.data.legendGrowthLandings?.(window.__gw.state.meta, "drifting_grove") ?? null,
      }));
      await session.eval(() => {
        const f = window.__gw.progression.loop.state().fitted;
        (f.hook = "burl_hook"), (f.leader = "brass_trace"), (f.depth = "drift");
      });
      const r = await hookAndPlayOut(session, "drifting_grove", "land");
      check(r.landed === "drifting_grove", `not landed: ${JSON.stringify(r)}`);
      const card = await session.eval(() => ({
        name: document.querySelector(".gw-catch-name")?.textContent ?? "",
        words: [...document.querySelectorAll(".gw-cc-measured-words p")].map((p) => p.textContent),
        keep: !!document.querySelector(".gw-cc-keep"),
        letGo: [...document.querySelectorAll("button")].filter(
          (b) => /Let go/.test(b.textContent) && b.getBoundingClientRect().width > 0,
        ).length,
      }));
      check(
        /Meadowback Pacu/.test(card.name) &&
          JSON.stringify(card.words) === JSON.stringify(words.ending.measured) &&
          !card.keep &&
          card.letGo === 1,
        `the measuring card: ${JSON.stringify(card)}`,
      );
      await session.clickButton(/^\d?Let go\b/);
      await session.pause(1500);
      check((await swSeen(session)).toasts.includes(words.ending.release), "the release line");
      const t = await sporeTally(session);
      const pages = t.murk.map((m) => m.text);
      const iLanded = pages.indexOf(words.ending.murk.landed),
        iSeed = pages.indexOf(words.ending.murk.lamp),
        iNext = pages.indexOf(words.ending.murk.next);
      check(
        iLanded >= 0 && iSeed > iLanded && iNext > iSeed,
        `Murk's pages in order: ${JSON.stringify(pages)}`,
      );
      check(t.trip?.bounty === 1000 && t.trip.gift === "burrs_seed", `the tally: ${JSON.stringify(t.trip)}`);
      const after = await session.eval(() => {
        const g = window.__gw,
          L = g.progression.loop.state();
        return {
          clams: L.clams,
          relics: L.relics.slice(),
          lakes: L.maps.lakes.slice(),
          landed: L.hunt.sporewood.landed,
          bounty: L.hunt.sporewood.bountyPaid,
          next: g.progression.loop.notepad("sporewood")?.next ?? null,
          growth: g.data.legendGrowthLandings?.(g.state.meta, "drifting_grove") ?? null,
          kitClams: L.kits?.mossmere?.clams ?? null,
        };
      });
      check(
        after.clams >= before.clams + 1000 &&
          after.relics.includes("burrs_seed") &&
          after.landed > 0 &&
          after.bounty,
        `after the tally: ${JSON.stringify(after)}`,
      );
      check(
        JSON.stringify(after.lakes) === JSON.stringify(before.lakes),
        `a chart was laid: ${JSON.stringify(after.lakes)}`,
      );
      check(after.next === "solved", `the notepad's foot: ${after.next}`);
      check(after.growth === 1 && before.growth === 0, `her landings: ${before.growth} then ${after.growth}`);
      // Paid once: the next tally pays nothing more.
      await session.sail({ water: "sporewood", ...SLOW_SAIL });
      const again = await sporeTally(session);
      check(
        !again.trip?.bounty && !again.murk.some((m) => m.text === words.ending.murk.landed),
        `paid twice: ${JSON.stringify(again.trip)}`,
      );
      return `measured as the Meadowback Pacu; 1,000 and Burr's Seed after Murk's line; Glasswater not charted; her landings ${after.growth}`;
    },
  },

  {
    name: "Sporewood hunt, she stays hidden: in Sporewood, every screen at home and the field guide show nothing of her name or kind before she is landed, the Mother's Cup is not her card, and the Glowcap Bulb is off Murk's shelf",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    editSave: withSporeHunt({ lake: 3, record: SW_LINEUP }),
    async run(session) {
      await session.toHome();
      let seen = 0;
      await visitEveryScreen(session, async (where) => {
        seen++;
        const text = await session.eval(() => document.body.innerText);
        const hit = text.match(SW_HER_WORDS);
        check(!hit, `${where} shows "${hit?.[0]}"`);
      });
      const shelf = await session.eval(() =>
        window.__gw.progression.loop
          .shelf()
          .tabs.flatMap((t) => t.items.map((i) => ({ id: i.id, fish: i.fish ?? null }))),
      );
      check(
        !shelf.some((i) => i.fish === "drifting_grove" || /glowcap/.test(i.id)),
        `Murk's shelf: ${JSON.stringify(shelf)}`,
      );
      // Sporewood's own field guide, from its lake page.
      await session.eval(() => window.__gw.ui.openJournal({ zone: "sporewood" }));
      await session.pause(800);
      const guide = await fieldGuidePages(session);
      await backToJetty(session);
      check(
        guide.pages.length > 10 && !SW_HER_WORDS.test(JSON.stringify(guide)),
        `the field guide: ${JSON.stringify(guide).match(SW_HER_WORDS)}`,
      );
      return `${seen} screens; no card, bait or name of hers`;
    },
  },

  // ---- Sporewood's hunt art (sporewood-plan.md step 5b; hunt-per-lake.md "Sporewood's pieces"), through the debug
  // hook huntArt, as the hunt's rules that call these pieces are built apart.
  {
    name: "Sporewood's hunt art: Burr, the Pacu, a cracked pod, eight moss rafts and the meadow box build at low, medium and best with no error, run, and are freed whole (built and cleared twice, nothing is left behind)",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session, { fixture }) {
      await continueToPlay(session, fixture);
      const r = await session.eval(async () => {
        const g = window.__gw,
          h = g.debug.huntArt,
          frame = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res))),
          tris = (name) => {
            const o = g.render.scene.getObjectByName(name);
            let n = 0;
            o?.traverse((m) => {
              if (!m.isMesh || !m.geometry) return;
              const c = m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position.count;
              n += (c / 3) * (m.isInstancedMesh ? m.count : 1);
            });
            return Math.round(n);
          },
          out = {};
        for (const q of ["low", "medium", "high"]) {
          g.state.meta.settings.quality = q;
          g.render.setQuality(q);
          // (the art round: on medium and best the lake's creatures are made on the first frames at that setting)
          for (let i = 0; i < 8; i++) await frame();
          const passes = [];
          for (let pass = 0; pass < 2; pass++) {
            const kids = g.render.scene.children.length,
              kidNames = new Set(g.render.scene.children.map((c) => c.name)),
              p = g.player.position,
              shown = [
                h.show("burr"),
                h.show("pacu", { x: p.x + 6, z: p.z, y: 0.5 }),
                h.show("pod", { x: p.x + 3, z: p.z }),
                h.show("mossRafts", { x: p.x - 5, z: p.z, n: 8 }),
                h.show("meadow"),
              ];
            for (let i = 0; i < 6; i++) await frame();
            const counts = {
              burr: tris("Burr"),
              pacu: tris("fish:drifting_grove"),
              pod: tris("Cracked pod"),
              rafts: tris("debug:mossRafts"),
              meadow: tris("relic:burrsSeed"),
            };
            h.clear();
            for (let i = 0; i < 3; i++) await frame();
            passes.push({
              shown,
              counts,
              kidsBack: g.render.scene.children.length === kids,
              added: g.render.scene.children
                .filter((c) => !kidNames.has(c.name))
                .map((c) => c.name || c.type),
              left: [
                "Burr",
                "fish:drifting_grove",
                "Cracked pod",
                "debug:mossRafts",
                "relic:burrsSeed",
              ].filter((n) => g.render.scene.getObjectByName(n)),
              geos: g.render.renderer.info.memory.geometries,
            });
          }
          out[q] = passes;
        }
        return { out, errors: g.errors.slice() };
      });
      const lines = [];
      for (const [q, [a, b]] of Object.entries(r.out)) {
        check(
          a.shown.every(Boolean) && b.shown.every(Boolean),
          `${q}: not all shown: ${JSON.stringify(a.shown)}`,
        );
        check(
          Object.values(a.counts).every((n) => n > 0),
          `${q}: a piece drew nothing: ${JSON.stringify(a.counts)}`,
        );
        check(
          a.kidsBack && b.kidsBack && !a.left.length && !b.left.length,
          `${q}: left in the scene: ${b.left} (added: ${a.added} / ${b.added})`,
        );
        check(b.geos <= a.geos, `${q}: geometries grew from ${a.geos} to ${b.geos} after the second clear`);
        lines.push(
          `${q} ${Object.entries(a.counts)
            .map(([k, n]) => `${k} ${n}`)
            .join(", ")}`,
        );
      }
      const low = r.out.low[0].counts,
        high = r.out.high[0].counts;
      check(
        low.burr < high.burr && low.rafts < high.rafts,
        `low is not lighter: ${JSON.stringify({ low, high })}`,
      );
      check(low.rafts / 8 <= 150, `a moss raft on low is ${low.rafts / 8} triangles`);
      check(!r.errors.length, `game errors: ${r.errors.join("; ")}`);
      return `triangles: ${lines.join("; ")}`;
    },
  },

  {
    name: "Sporewood's scenes: the island and the crunch each play to their end (about 10 and 7 seconds) with the clock stopped and the drift hushed, put away all they built, lift the hush and say so on the bus; skipped they end at once; stopped they leave nothing; neither starts twice",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session, { fixture }) {
      await continueToPlay(session, fixture);
      const r = await session.eval(() => {
        const g = window.__gw,
          h = g.debug.huntArt,
          out = {};
        for (const kind of ["island", "crunch"]) {
          const events = [],
            name = `huntScene:${kind}`;
          g.bus.on(`hunt:${kind}Scene`, (e) => events.push(e.phase + (e.skipped ? ":skipped" : "")));
          const d = h.make(kind),
            ok = d.begin(),
            cin = g.cinematic === true,
            hush = g.sceneHush === 1,
            built = !!g.render.scene.getObjectByName(name),
            twice = d.begin();
          let n = 0;
          while (d.state() && n < 400) d.update(0.05), n++;
          const played = {
            ok,
            cin,
            built,
            twice,
            secs: Math.round(n * 5) / 100,
            left: !!g.render.scene.getObjectByName(name) || !!g.render.scene.getObjectByName(`${name}:pods`),
            cinAfter: g.cinematic === true,
            hush,
            hushAfter: g.sceneHush,
          };
          const ok2 = d.begin();
          d.update(0.5);
          const skipped = d.skip(),
            afterSkip = {
              ok2,
              skipped,
              state: d.state(),
              cin: g.cinematic === true,
              hush: g.sceneHush,
              left: !!g.render.scene.getObjectByName(name),
            };
          const ok3 = d.begin();
          d.update(0.5);
          d.stop();
          const afterStop = {
            ok3,
            state: d.state(),
            cin: g.cinematic === true,
            hush: g.sceneHush,
            left: !!g.render.scene.getObjectByName(name),
          };
          // while another scene holds the camera it does not start
          g.cinematic = !0;
          const busy = d.begin();
          g.cinematic = !1;
          out[kind] = { played, afterSkip, afterStop, busy, events };
        }
        return { out, errors: g.errors.slice() };
      });
      for (const [kind, o] of Object.entries(r.out)) {
        const [lo, hi] = kind === "island" ? [9, 12] : [6, 8];
        check(
          o.played.ok && o.played.cin && o.played.built && !o.played.twice,
          `${kind} begin: ${JSON.stringify(o.played)}`,
        );
        check(o.played.secs >= lo && o.played.secs <= hi, `${kind} ran ${o.played.secs} s`);
        check(
          !o.played.left && !o.played.cinAfter,
          `${kind} left something at its end: ${JSON.stringify(o.played)}`,
        );
        // the spore drift is hushed while it plays, and the hush is lifted at its end, on a skip and on a stop
        check(
          o.played.hush && !o.played.hushAfter && !o.afterSkip.hush && !o.afterStop.hush,
          `${kind} hush: ${JSON.stringify({ during: o.played.hush, after: o.played.hushAfter, skip: o.afterSkip.hush, stop: o.afterStop.hush })}`,
        );
        check(
          o.afterSkip.ok2 &&
            o.afterSkip.skipped &&
            !o.afterSkip.state &&
            !o.afterSkip.cin &&
            !o.afterSkip.left,
          `${kind} skip: ${JSON.stringify(o.afterSkip)}`,
        );
        check(
          o.afterStop.ok3 && !o.afterStop.state && !o.afterStop.cin && !o.afterStop.left,
          `${kind} stop: ${JSON.stringify(o.afterStop)}`,
        );
        check(!o.busy, `${kind} started while another scene held the camera`);
        const want =
          kind === "crunch"
            ? ["start", "crunch", "end", "start", "end:skipped", "start"]
            : ["start", "end", "start", "end:skipped", "start"];
        check(JSON.stringify(o.events) === JSON.stringify(want), `${kind} events ${o.events.join(", ")}`);
      }
      check(!r.errors.length, `game errors: ${r.errors.join("; ")}`);
      return `island ${r.out.island.played.secs} s, crunch ${r.out.crunch.played.secs} s; skip and stop clean`;
    },
  },

  {
    name: "Sporewood's notepad art: its five sketches draw as pencil SVG with their words, the line-up crosses its five crushers out with their reasons and shows the five marks, never naming her; each mark draws on a catch card, and Burr's Seed on the tally",
    fixture: "sporewood-crossed",
    debug: true,
    async run(session) {
      const r = await session.eval(() => {
        const g = window.__gw,
          h = g.debug.huntArt,
          out = {},
          box = () => document.querySelector('[data-hunt-art="overlay"]');
        for (const key of ["map", "taken", "lineup", "swirl", "back", "almanac", "island", "refusal"]) {
          const ok = h.pad(key),
            el = box();
          out[key] = {
            ok,
            svgs: el?.querySelectorAll("svg.gw-pad-sk").length ?? 0,
            paths: el?.querySelectorAll("svg.gw-pad-sk path").length ?? 0,
            caps: [...(el?.querySelectorAll(".gw-pad-cap") || [])].filter((p) => p.textContent.trim()).length,
            crossed: el?.querySelectorAll(".gw-pad-lu-row.gw-out").length ?? 0,
            rows: el?.querySelectorAll(".gw-pad-lu-row").length ?? 0,
            marks: [...(el?.querySelectorAll(".gw-pad-mark") || [])].map((m) => m.dataset.mark),
            names: /pacu|meadowback|drifting|wandering island/i.test(el?.innerHTML || ""),
          };
        }
        for (const mark of ["beak", "plates", "razor", "pads", "person"]) {
          const ok = h.card(mark),
            el = box();
          out[`card-${mark}`] = {
            ok,
            svg: !!el?.querySelector(`svg.gw-cc-mark--${mark} path[stroke="rgb(226,116,94)"]`),
            fish: !!el?.querySelector(".gw-cc-art canvas"),
          };
        }
        const relic = h.relic();
        out.relic = { ok: relic, svg: !!box()?.querySelector("svg.cat-eng path") };
        h.clear();
        return { out, left: !!box(), errors: g.errors.slice() };
      });
      const o = r.out;
      for (const key of ["map", "taken", "lineup", "swirl", "back"])
        check(
          o[key].ok && o[key].svgs > 0 && o[key].paths > 20 && o[key].caps > 0 && !o[key].names,
          `${key}: ${JSON.stringify(o[key])}`,
        );
      for (const [alias, key] of [
        ["almanac", "map"],
        ["island", "taken"],
        ["refusal", "swirl"],
      ])
        check(o[alias].paths === o[key].paths, `${alias} is not ${key}`);
      check(o.back.svgs === 3, `What came back drew ${o.back.svgs} parts`);
      check(
        o.lineup.rows === 6 && o.lineup.crossed === 3,
        `line-up rows ${o.lineup.rows}, crossed ${o.lineup.crossed}`,
      );
      check(o.lineup.marks.join(",") === "person,beak,plates,razor,pads", `marks strip ${o.lineup.marks}`);
      for (const mark of ["beak", "plates", "razor", "pads", "person"])
        check(
          o[`card-${mark}`].ok && o[`card-${mark}`].svg && o[`card-${mark}`].fish,
          `card ${mark}: ${JSON.stringify(o[`card-${mark}`])}`,
        );
      check(o.relic.ok && o.relic.svg && !r.left, `relic: ${JSON.stringify(o.relic)}`);
      check(!r.errors.length, `game errors: ${r.errors.join("; ")}`);
      return `sketch paths: ${["map", "taken", "lineup", "swirl", "back"].map((k) => `${k} ${o[k].paths}`).join(", ")}`;
    },
  },
  // ---- Sporewood's finds, as many as Mossmere's (17), by its mix and its roll -------------------------------------
  {
    name: "Sporewood's finds: 17 as Mossmere has (5 treasures, 3 raft parts, 3 looks, 6 tackle finds); the snag roll gives each kind and grade the same share as Mossmere's with none found, after a treasure, after misses and as they are found, and favours the Pond-Keeper's Notebook after misses as Mossmere's favours the Veil Angler's; Mossmere's own shares are as before",
    fixture: "sporewood-crossed",
    debug: true,
    async run(session) {
      await session.toHome();
      const r = await session.eval(() => {
        const g = window.__gw,
          D = g.data,
          loop = g.progression.loop,
          st = loop.state(),
          keep = JSON.parse(JSON.stringify(st.finds)),
          items = D.LOOP.finds.items,
          out = { lakes: {}, perBite: D.LOOP.finds.snag.perBite };
        for (const water of ["mossmere", "sporewood"]) {
          const mine = items.filter((i) => i.water === water),
            at = (got, share = null, miss = 0) => {
              st.finds.got = Object.fromEntries(got.map((id) => [id, 1]));
              st.finds.share = share == null ? {} : { [water]: share };
              st.finds.tackleMiss = miss ? { [water]: miss } : {};
              const sh = loop.findShares(water),
                by = {};
              for (const i of mine) {
                const k = i.kind === "treasure" ? `treasure:${i.grade}` : i.kind;
                by[k] = Math.round(((by[k] || 0) + (sh[i.id] || 0)) * 1e6) / 1e6;
              }
              return {
                by: Object.fromEntries(Object.entries(by).sort()),
                sh,
                guarantee: sh[water === "mossmere" ? "veil_notebook" : "pond_notebook"],
              };
            },
            of = (kinds) => mine.filter((i) => kinds.includes(i.kind)).map((i) => i.id);
          out.lakes[water] = {
            kinds: mine.reduce((a, i) => ((a[i.kind] = (a[i.kind] || 0) + 1), a), {}),
            slots: mine
              .filter((i) => i.kind === "tackle")
              .map((i) => i.slot)
              .sort(),
            cases: {
              none: at([]),
              afterTreasure: at([], 0.65),
              threeMisses: at([], null, 3),
              partsFound: at(of(["part"])),
              partsAndLooks: at(of(["part", "look"])),
              allButTreasure: at(of(["part", "look", "tackle"])),
            },
          };
        }
        st.finds = keep;
        return out;
      });
      const m = r.lakes.mossmere,
        s = r.lakes.sporewood;
      check(
        sameJson(s.kinds, { treasure: 5, tackle: 6, part: 3, look: 3 }) &&
          sameJson(m.kinds, { treasure: 5, part: 3, look: 3, tackle: 6 }),
        `the mix: ${JSON.stringify([m.kinds, s.kinds])}`,
      );
      check(sameJson(s.slots, m.slots), `the tackle finds' slots: ${JSON.stringify([m.slots, s.slots])}`);
      for (const [name, c] of Object.entries(m.cases)) {
        const sc = s.cases[name];
        check(
          sameJson(sc.by, c.by),
          `${name}: Sporewood ${JSON.stringify(sc.by)}, Mossmere ${JSON.stringify(c.by)}`,
        );
        check(
          near(sc.guarantee, c.guarantee),
          `${name}: the favoured notebook ${sc.guarantee} against ${c.guarantee}`,
        );
        check(
          near(
            Object.values(sc.sh).reduce((a, b) => a + b, 0),
            1,
          ),
          `${name}: Sporewood's shares sum to ${Object.values(sc.sh).reduce((a, b) => a + b, 0)}`,
        );
      }
      check(near(s.cases.threeMisses.guarantee, 0.23), `three misses: ${s.cases.threeMisses.guarantee}`);
      for (const [id, p] of Object.entries(MOSSMERE_SNAG_SHARES))
        check(near(m.cases.none.sh[id], p, 1e-6), `Mossmere's ${id}: ${m.cases.none.sh[id]}, ${p} before`);
      const t = (c) =>
        Object.entries(c.by)
          .filter(([k]) => k.startsWith("treasure"))
          .reduce((a, [, v]) => a + v, 0);
      return `treasures ${t(s.cases.none).toFixed(2)} of snags with none found, ${t(s.cases.partsAndLooks).toFixed(2)} with the parts and looks, 1 at the end, as Mossmere's; one bite in ${Math.round(1 / r.perBite)} is a snag`;
    },
  },
  {
    name: "Sporewood's finds: each is snagged only in Sporewood; one comes up on the card with its name and what it does, is kept, and the tally says Murk's Sporewood line for its kind once (tackle, part, treasure); in Mossmere none of them comes up",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    async run(session, { page, browser }) {
      await session.sail({ water: "sporewood" });
      await session.closeGuides(3000);
      const forced = await session.eval(
        (ids) => {
          const loop = window.__gw.progression.loop;
          return Object.fromEntries(ids.map((id) => [id, loop.snagRoll({ force: id })]));
        },
        [...SPORE_NEW_FINDS, ...SPORE_OLD_FINDS, ...MOSSMERE_FINDS],
      );
      for (const id of [...SPORE_NEW_FINDS, ...SPORE_OLD_FINDS])
        check(forced[id] === id, `${id} cannot be snagged in Sporewood: ${forced[id]}`);
      for (const id of MOSSMERE_FINDS) check(forced[id] === null, `Mossmere's ${id} came up in Sporewood`);
      const words = [];
      for (const [id, kind] of [
        ["plant_tag", "tackle"],
        ["cap_log", "part"],
        ["seed_jar", "treasure"],
      ]) {
        const card = await snagAndKeep(session, id);
        const want = {
          ...SPORE_FIND_WORDS,
          seed_jar: ["Seed Jar", "It is still sealed, and still waiting for spring."],
        }[id];
        check(
          card.find === id && card.name === want[0] && card.text === (want[2] ?? want[1]),
          `${id}'s card: ${JSON.stringify(card)}`,
        );
        await session.goHomeAndTally();
        const after = await session.eval(
          ([id, kind]) => {
            const g = window.__gw,
              st = g.progression.loop.state();
            return {
              got: st.finds.got[id] ?? 0,
              said: st.said?.[`at:sporewood:${kind}`] === true,
              line: g.data.TEXT_LOOP.murk.at.sporewood[kind],
            };
          },
          [id, kind],
        );
        check(after.got === 1, `${id} was not kept: ${JSON.stringify(after)}`);
        check(
          after.said && after.line === MURK_SPORE_FIND_LINES[kind],
          `Murk's ${kind} line: ${JSON.stringify(after)}`,
        );
        words.push(`${card.name}: "${card.text}"`);
        await session.sail({ water: "sporewood" });
        await session.closeGuides(3000);
      }
      // Mossmere: none of Sporewood's comes up, and its own still do.
      const moss = await GameSession.open(browser, {
        page,
        save: JSON.stringify(readFixture("mid-mossmere")),
        debug: true,
        viewport: VIEWPORT,
      });
      try {
        await moss.boot();
        await moss.sail();
        const m = await moss.eval(
          (ids) => {
            const loop = window.__gw.progression.loop;
            return Object.fromEntries(ids.map((id) => [id, loop.snagRoll({ force: id })]));
          },
          [...SPORE_NEW_FINDS, ...SPORE_OLD_FINDS, "tin_spoon", "buoy_bell", "guard_button"],
        );
        for (const id of [...SPORE_NEW_FINDS, ...SPORE_OLD_FINDS])
          check(m[id] === null, `Sporewood's ${id} came up in Mossmere`);
        check(
          m.tin_spoon === "tin_spoon" && m.buoy_bell === "buoy_bell",
          `Mossmere's own: ${JSON.stringify(m)}`,
        );
      } finally {
        await moss.close();
      }
      return words.join("; ");
    },
  },
  {
    name: "Sporewood's finds: each does what it says: the Seed-Shop Bell adds an order, the Glasshouse Pane a good bite on open water and the Cap Log ten Spore Cake an evening, in Sporewood only; the cane casts 24 m with more time to strike, the wheel ends fights sooner, the twine brings bites sooner and lands up to trophy, the plant tag suits shy fish best and never a giant in both lakes, the notebook makes both catfish bite 1.5 times as often; each says so",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave(save) {
      const l = save.meta.loop;
      for (const id of SPORE_NEW_FINDS) l.finds.got[id] = 1;
      (l.lures ||= []).includes("plant_tag") || l.lures.push("plant_tag");
      l.home = { ...(l.home || {}), orders: 1 };
      l.bait = l.bait || {};
      l.bait.sporewood = { ...(l.bait.sporewood || {}), spore_cake: 2 };
    },
    async run(session, { page, browser }) {
      await session.toHome();
      const home = await session.eval(() => {
        const g = window.__gw,
          loop = g.progression.loop,
          st = loop.state(),
          orders = (bell) => {
            bell ? (st.finds.got.shop_bell = 1) : delete st.finds.got.shop_bell;
            st.orders = [];
            return loop.orders().length;
          };
        const r = { without: orders(!1), with: orders(!0) };
        st.orders = [];
        return r;
      });
      check(home.with === home.without + 1, `the Seed-Shop Bell's order: ${JSON.stringify(home)}`);
      await session.sail({ water: "sporewood" });
      await session.closeGuides(3000);
      const r = await session.eval(async () => {
        const g = window.__gw,
          D = g.data,
          d = g.debug,
          loop = g.progression.loop,
          st = loop.state(),
          buffs = () => JSON.parse(JSON.stringify(loop.sheet()?.buffs ?? [])),
          open = (b) => b.find((x) => x.key === "good")?.effect?.list?.find((e) => e.id === null)?.n ?? null;
        const out = { bait: g.state.run?.bait?.spore_cake ?? null, with: buffs() };
        delete st.finds.got.glasshouse_pane;
        out.withoutPane = buffs();
        st.finds.got.glasshouse_pane = 1;
        out.open = [open(out.withoutPane), open(out.with)];
        out.fit = ["rod:bean_cane", "reel:drill_wheel", "line:graft_twine"].map(
          (s) => loop.fitTackle(...s.split(":"))?.ok,
        );
        out.hold = loop.holdOf();
        out.loadout = JSON.parse(JSON.stringify(g.progression.getLoadout()));
        out.hookWindow = g.progression.getStats?.()?.hookWindow ?? null;
        out.lines = Object.fromEntries(
          ["bean_cane", "drill_wheel", "graft_twine", "night_notebook"].map((id) => [
            id,
            D.lostTackleLines(D, id),
          ]),
        );
        out.tag = Object.fromEntries(
          ["sporewood", "mossmere"].map((w) => [
            w,
            Object.keys(D.SPECIES_BY_ID).reduce((a, id) => {
              const v = D.hookGrade(id, { lure: "plant_tag", water: w });
              v !== undefined && (a[id] = v);
              return a;
            }, {}),
          ]),
        );
        // the notebook: both catfish against the rest of the pool, with and without it
        g.player.teleport({ x: 10, z: 20 }, 0);
        d.setPhase("calm");
        loop.changeHook({ lure: null, bait: "spore_cake" });
        const roll = () => d.fishPoolRoll(0, { bait: "spore_cake" })?.shares || {};
        out.book = roll();
        delete st.finds.got.night_notebook;
        out.noBook = roll();
        st.finds.got.night_notebook = 1;
        return out;
      });
      check(r.bait === 10, `the Cap Log's Spore Cake: ${r.bait}`);
      const kinds = (b) => b.map((x) => `${x.key}:${x.effect?.kind}`);
      check(
        kinds(r.with).includes("find:glasshouse_pane:glass") &&
          !kinds(r.withoutPane).includes("find:glasshouse_pane:glass"),
        `the pane on the Sheet: ${JSON.stringify(kinds(r.with))}`,
      );
      check(r.open[1] === r.open[0] + 1, `good bites on open water: ${JSON.stringify(r.open)}`);
      const bed = r.with.find((x) => x.effect?.kind === "bed");
      check(
        bed?.key === "find:cap_log" && bed.effect.value === 10 && bed.effect.baitId === "spore_cake",
        `the Cap Log on the Sheet: ${JSON.stringify(bed)}`,
      );
      check(r.fit.every(Boolean), `fitting the found tackle: ${JSON.stringify(r.fit)}`);
      check(r.hold.cast - (r.hold.carry?.cast || 0) === 24, `the cane casts ${JSON.stringify(r.hold)}`);
      check(near(r.hookWindow, 1.2), `the cane's strike: ${r.hookWindow}`);
      check(
        sameJson(r.loadout.found, { rod: "bean_cane", line: "graft_twine", reel: "drill_wheel" }) &&
          r.loadout.playMult === 0.7 &&
          r.loadout.waitMult === 0.75 &&
          r.loadout.lineCap === "trophy",
        `the loadout: ${JSON.stringify(r.loadout)}`,
      );
      check(sameJson(r.lines, SPORE_TACKLE_LINES), `the lines: ${JSON.stringify(r.lines)}`);
      for (const [w, rows] of Object.entries(PLANT_TAG_GRADES))
        for (const [grade, ids] of Object.entries(rows))
          for (const id of ids)
            check(
              r.tag[w][id] === Number(grade),
              `${w}'s ${id} takes the tag at ${r.tag[w][id]}, not ${grade}`,
            );
      const catfish = ["cindertail_catfish", "downcast_catfish"],
        ratio = (s) =>
          catfish.reduce((a, id) => a + (s[id] || 0), 0) /
          Object.entries(s)
            .filter(([id]) => !catfish.includes(id))
            .reduce((a, [, p]) => a + p, 0);
      check(
        near(ratio(r.book) / ratio(r.noBook), 1.5, 1e-6),
        `the notebook's catfish: ${ratio(r.book) / ratio(r.noBook)}`,
      );
      // Mossmere: Sporewood's parts change nothing there.
      const save = readFixture("mid-mossmere"),
        l = save.meta.loop;
      l.home = { ...(l.home || {}), orders: 1 };
      const moss = await GameSession.open(browser, {
        page,
        save: JSON.stringify(save),
        debug: true,
        viewport: VIEWPORT,
      });
      try {
        await moss.boot();
        await moss.sail();
        const m = await moss.eval(() => {
          const g = window.__gw,
            loop = g.progression.loop,
            st = loop.state(),
            look = () => {
              st.orders = [];
              return JSON.stringify({ orders: loop.orders().length, buffs: loop.sheet()?.buffs ?? null });
            };
          const without = look();
          for (const id of ["shop_bell", "glasshouse_pane", "cap_log"]) st.finds.got[id] = 1;
          const withThem = look();
          st.orders = [];
          return { same: without === withThem, without, withThem };
        });
        check(m.same, `Sporewood's parts in Mossmere: ${m.without} / ${m.withThem}`);
      } finally {
        await moss.close();
      }
      return `orders ${home.without} to ${home.with}, open-water good bites ${r.open.join(" to ")}, ${r.bait} Spore Cake; cast ${r.hold.cast - (r.hold.carry?.cast || 0)} m, strike window x${r.hookWindow}, fights x${r.loadout.playMult}, waits x${r.loadout.waitMult}; catfish x${(ratio(r.book) / ratio(r.noBook)).toFixed(2)}`;
    },
  },
  {
    name: "Sporewood's finds: the barge, the raft and the rod show them: each part, look and tackle find is drawn on the barge as soon as it is found and gone without it, the whirligig on the raft and the rosette on the rod by name; without them the barge and raft are as they were",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      await session.toHome();
      const r = await session.eval(async (ids) => {
        const g = window.__gw,
          st = g.progression.loop.state(),
          sc = g.render.scene,
          frames = async (n = 20) => {
            for (let i = 0; i < n; i++) await new Promise((res) => requestAnimationFrame(res));
          },
          size = () => {
            const t = sc.getObjectByName("home:timber")?.geometry?.attributes?.position?.count ?? 0,
              l = sc.getObjectByName("home:glow")?.geometry?.attributes?.position?.count ?? 0;
            return t + l;
          };
        const keep = { ...st.finds.got };
        await frames();
        const base = size(),
          each = {};
        for (const id of ids) {
          st.finds.got = { ...keep, [id]: 1 };
          await frames();
          each[id] = size() - base;
        }
        st.finds.got = { ...keep };
        await frames();
        return { base, each, back: size() };
      }, SPORE_BARGE_FINDS);
      for (const id of SPORE_BARGE_FINDS)
        check(r.each[id] > 0, `${id} is not drawn on the barge: ${JSON.stringify(r.each)}`);
      check(r.back === r.base, `the barge without them: ${r.back} against ${r.base}`);
      await session.sail({ water: "sporewood" });
      await session.closeGuides(3000);
      const raft = await session.eval(async () => {
        const g = window.__gw,
          st = g.progression.loop.state(),
          sc = g.render.scene,
          wait = () => new Promise((res) => setTimeout(res, 1500)),
          seen = () => ({
            whirligig: !!sc.getObjectByName("find:whirligig"),
            rosette: !!sc.getObjectByName("find:rosette"),
            vane: !!sc.getObjectByName("find:vane"),
            tassel: !!sc.getObjectByName("find:tassel"),
          });
        const before = seen();
        st.finds.got.husk_whirligig = 1;
        st.finds.got.show_rosette = 1;
        await wait();
        const withThem = seen();
        const head = sc.getObjectByName("find:whirligig"),
          turn0 = head?.rotation.x ?? 0;
        await wait();
        const turned = (head?.rotation.x ?? 0) !== turn0;
        delete st.finds.got.husk_whirligig;
        delete st.finds.got.show_rosette;
        await wait();
        return { before, withThem, turned, after: seen() };
      });
      check(
        !raft.before.whirligig && !raft.before.rosette,
        `drawn before they were found: ${JSON.stringify(raft)}`,
      );
      check(
        raft.withThem.whirligig && raft.withThem.rosette && raft.turned,
        `the raft's looks: ${JSON.stringify(raft)}`,
      );
      check(
        !raft.after.whirligig && !raft.after.rosette,
        `still drawn without them: ${JSON.stringify(raft)}`,
      );
      return `barge vertices +${Object.entries(r.each)
        .map(([id, n]) => `${id} ${n}`)
        .join(", +")}; whirligig turns, rosette on the rod`;
    },
  },
  {
    name: "Sporewood's finds: the Journal's Sporewood page lists all 17 in rows of 5 treasures, 3 parts, 3 looks and 6 tackle finds, unnamed with their share until found, then named with their line and what each does; Mossmere's page lists its own 17 as before",
    fixture: "sporewood-crossed",
    debug: true,
    async run(session) {
      await session.toHome();
      const rows = (zone) =>
        session.eval(async (zone) => {
          window.__gw.ui.closeAll?.();
          window.__gw.ui.openJournal({ zone });
          for (let i = 0; i < 40 && !document.querySelector(`[data-finds=${zone}]`); i++)
            await new Promise((r) => setTimeout(r, 100));
          const sec = document.querySelector(`[data-finds=${zone}]`);
          return sec
            ? {
                head: sec.querySelector(".gw-cat-gh")?.textContent.replace(/\s+/g, " ").trim(),
                rows: [...sec.querySelectorAll(".gw-cat-grid")].map((gr) => ({
                  row: gr.dataset.row,
                  cards: [...gr.querySelectorAll(".gw-cat-card")].map((c) => ({
                    id: c.dataset.find,
                    name: c.querySelector(".gw-cat-name")?.textContent.trim(),
                    rate: c.querySelector(".gw-cat-rate")?.textContent.trim(),
                  })),
                })),
              }
            : null;
        }, zone);
      const none = await rows("sporewood");
      check(none, "no finds on Sporewood's Journal page");
      check(
        sameJson(
          none.rows.map((r) => `${r.row}:${r.cards.length}`),
          ["treasure:5", "part:3", "look:3", "tackle:6"],
        ),
        `Sporewood's rows: ${JSON.stringify(none.rows.map((r) => `${r.row}:${r.cards.length}`))}`,
      );
      const unnamed = none.rows.flatMap((r) => r.cards).filter((c) => !/^[·\s]+$/.test(c.name) || !c.rate);
      check(!unnamed.length, `named or with no share before they are found: ${JSON.stringify(unnamed)}`);
      await session.eval((ids) => window.__gw.debug.finds.give(ids), SPORE_NEW_FINDS);
      const found = await rows("sporewood");
      const names = Object.fromEntries(found.rows.flatMap((r) => r.cards).map((c) => [c.id, c.name]));
      for (const id of SPORE_NEW_FINDS)
        check(names[id] === SPORE_FIND_WORDS[id][0], `${id} is named ${names[id]}`);
      // The big view of each: its name, its line and what it does.
      const big = {};
      for (const id of SPORE_NEW_FINDS) {
        big[id] = await session.eval(async (id) => {
          document.querySelector(`[data-finds=sporewood] .gw-cat-card[data-find=${id}]`)?.click();
          await new Promise((r) => setTimeout(r, 300));
          const el = document.querySelector(`[data-finds=sporewood] .gw-fd-big[data-find=${id}]`),
            out = el ? [...el.querySelectorAll("b, p")].map((p) => p.textContent.trim()) : null;
          el?.click();
          await new Promise((r) => setTimeout(r, 200));
          return out;
        }, id);
        const w = SPORE_FIND_WORDS[id];
        check(
          big[id] && big[id][0] === w[0] && big[id][1] === w[1],
          `${id}'s big view: ${JSON.stringify(big[id])}`,
        );
      }
      check(
        sameJson(big.bean_cane.slice(2), SPORE_TACKLE_LINES.bean_cane),
        `the cane: ${JSON.stringify(big.bean_cane)}`,
      );
      check(
        sameJson(big.plant_tag.slice(2), ["It suits 3 of the fish here."]),
        `the tag: ${JSON.stringify(big.plant_tag)}`,
      );
      const moss = await rows("mossmere");
      check(
        sameJson(
          moss.rows.flatMap((r) => r.cards.map((c) => c.id)),
          MOSSMERE_FINDS,
        ),
        `Mossmere's page: ${JSON.stringify(moss.rows.flatMap((r) => r.cards.map((c) => c.id)))}`,
      );
      await session.eval(() => window.__gw.ui.closeAll());
      return `${none.head}; ${found.rows.map((r) => `${r.row} ${r.cards.length}`).join(", ")}`;
    },
  },
  {
    name: "Sporewood's finds: old saves load with their finds unchanged and none of the new ones; a save and reload keeps the new finds, the fitted cane, wheel and twine, the plant tag among the lures, and the raft's looks",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session, { fixture, page, browser }) {
      await session.toHome();
      const loaded = await session.eval(() =>
        JSON.parse(JSON.stringify(window.__gw.progression.loop.state().finds)),
      );
      const want = fixture.meta.loop.finds;
      check(sameJson(loaded.got, want.got ?? {}), `the fixture's finds moved: ${JSON.stringify(loaded)}`);
      // Mossmere's saves too.
      for (const name of ["mid-mossmere", "legend-sold"]) {
        const save = readFixture(name),
          s = await GameSession.open(browser, {
            page,
            save: JSON.stringify(save),
            debug: true,
            viewport: VIEWPORT,
          });
        try {
          await s.boot();
          await s.toHome();
          const f = await s.eval(() =>
            JSON.parse(JSON.stringify(window.__gw.progression.loop.state().finds)),
          );
          check(
            sameJson(f.got, save.meta.loop.finds?.got ?? {}),
            `${name}'s finds moved: ${JSON.stringify(f.got)}`,
          );
        } finally {
          await s.close();
        }
      }
      await session.eval((ids) => window.__gw.debug.finds.give(ids), SPORE_NEW_FINDS);
      await session.sail({ water: "sporewood" });
      await session.closeGuides(3000);
      const fit = await session.eval(() => {
        const loop = window.__gw.progression.loop;
        return ["rod:bean_cane", "reel:drill_wheel", "line:graft_twine"].map(
          (s) => loop.fitTackle(...s.split(":"))?.ok,
        );
      });
      check(fit.every(Boolean), `fitting: ${JSON.stringify(fit)}`);
      await session.goHomeAndTally();
      await reloadToHome(session);
      await session.sail({ water: "sporewood" });
      await session.closeGuides(3000);
      const after = await session.eval(async () => {
        const g = window.__gw,
          st = g.progression.loop.state();
        await new Promise((r) => setTimeout(r, 1500));
        return {
          got: Object.keys(st.finds.got).sort(),
          fit: { ...st.fit },
          lures: st.lures,
          rod: g.actors.rodLook?.()?.rod ?? null,
          whirligig: !!g.render.scene.getObjectByName("find:whirligig"),
          rosette: !!g.render.scene.getObjectByName("find:rosette"),
        };
      });
      for (const id of SPORE_NEW_FINDS)
        check(after.got.includes(id), `${id} was lost: ${JSON.stringify(after.got)}`);
      check(
        after.fit.rod === "bean_cane" && after.fit.reel === "drill_wheel" && after.fit.line === "graft_twine",
        `the fitted found tackle: ${JSON.stringify(after.fit)}`,
      );
      check(
        after.lures.includes("plant_tag"),
        `the plant tag is not among the lures: ${JSON.stringify(after.lures)}`,
      );
      check(
        after.rod === "bean_cane" && after.whirligig && after.rosette,
        `the raft after a reload: ${JSON.stringify(after)}`,
      );
      return `kept ${after.got.length} finds; ${after.rod} fitted and drawn; whirligig and rosette on the raft`;
    },
  },
  // ---- Glasswater's groundwork (decisions.md, "Glasswater's groundwork"), from the debug path's save -------------
  {
    name: "Glasswater's groundwork: from its fixture Glasswater is a fresh lake with its own purse and kit (plain tackle, its own creel, rigs on Glass Larvae, its own shelf of glass names), Mossmere's and Sporewood's kits wait as the save left them, the lake is shipped for this save only, and its list is the plan's eight, the old glass fish retired",
    fixture: "glasswater-crossed",
    debug: true,
    async run(session, { fixture }) {
      await session.toHome();
      const now = await kitNow(session);
      const was = fixture.meta.loop;
      check(now.water === "glasswater" && now.gearWater === "glasswater", `where: ${JSON.stringify(now)}`);
      const k = now.kit;
      check(
        k.clams === was.clams &&
          k.clams > 0 &&
          sameJson(k.tackle, { rod: 0, line: 0, reel: 0 }) &&
          k.holdSlots === 3 &&
          sameJson(k.raft, { oars: 0, keel: 0, lantern: 0 }) &&
          sameJson(k.parts, NEW_GAME_PARTS) &&
          k.rigs.every((r) => r.bait === "glass_larva" && !r.lure && r.depth === "float") &&
          k.fitted.bait === "glass_larva",
        `Glasswater's kit is not a fresh one with its own purse: ${JSON.stringify(k)}`,
      );
      check(
        sameJson(now.kits.mossmere, was.kits.mossmere) && sameJson(now.kits.sporewood, was.kits.sporewood),
        `the other lakes' kits: ${JSON.stringify(now.kits)} vs ${JSON.stringify(was.kits)}`,
      );
      const r = await session.eval(() => {
        const g = window.__gw,
          D = g.data,
          L = D.LOOP,
          loop = g.progression.loop,
          shelf = loop
            .shelf()
            .tabs.filter((t) => t.id === "tackle" || t.id === "raft")
            .flatMap((t) => t.items.map((i) => `${i.id}:${i.itemId ?? "-"}:${i.name ?? ""}`)),
          pool = (phase, place = null) =>
            D.placePool(D.SPECIES, { placeId: place, phase, bait: "glass_larva", water: "glasswater" })
              .list.map(([sp]) => sp.id)
              .sort();
        return {
          shipped: L.shipped,
          species: L.species.glasswater,
          zone: D.SPECIES.filter((sp) => sp.zone === "glasswater").map((sp) => sp.id),
          old: ["prism_minnow", "glassblown_puffer", "chime_jelly", "mirror_pike", "shardspine_eel"].filter(
            (id) => D.SPECIES_BY_ID[id],
          ),
          open: pool("calm"),
          nave: pool("calm", "nave"),
          night: pool("gloomtide"),
          shelf,
          lake: loop
            .shelf()
            .tabs.find((t) => t.id === "bait")
            ?.items.map((i) => i.id),
        };
      });
      check(r.shipped === "glasswater", `shipped for this save: ${r.shipped}`);
      // Its list is the plan's eight (decisions.md, "Glasswater's ten fish and prices, as built": the ten without the
      // giants); the old glass fish stay retired.
      check(
        sameJson(r.species, [
          "prism_dace",
          "glassgill_perch",
          "vault_cod",
          "lampfin_grayling",
          "glasseye_zander",
          "ghost_ratfish",
          "shelf_skate",
          "mirror_musky",
        ]) && !r.old.length,
        `its list and the old fish: ${JSON.stringify(r)}`,
      );
      // Only Glasswater's own fish bite there: none of the old glass fish, and not Mossmere's Rosefleck Trout.
      const OLD = [
        "prism_minnow",
        "glassblown_puffer",
        "chime_jelly",
        "mirror_pike",
        "shardspine_eel",
        "rosefleck_trout",
      ];
      check(
        r.open.length > 0 &&
          r.nave.length > 0 &&
          [...r.open, ...r.nave, ...r.night].every((id) => r.zone.includes(id) && !OLD.includes(id)),
        `who bites there: ${JSON.stringify({ open: r.open, nave: r.nave, night: r.night })}`,
      );
      for (const want of [
        "rod:1:glassreed_rod",
        "line:1:glass_gut",
        "reel:1:whisper_drag",
        "hold:4:rime_creel",
      ])
        check(
          r.shelf.some((i) => i.startsWith(want + ":")),
          `Glasswater's shelf has no ${want}: ${r.shelf.join(", ")}`,
        );
      check(
        r.shelf.some((i) => i.startsWith("oars:1:") && i.endsWith("Quill Oars I")),
        `its raft's names: ${r.shelf.join(", ")}`,
      );
      check(sameJson(r.lake, ["tin:glass_larva", "tin:ice_shrimp"]), `its tins: ${JSON.stringify(r.lake)}`);
      return `${k.clams} clams of its own, plain kit on Glass Larvae; Mossmere ${now.kits.mossmere.clams} and Sporewood ${now.kits.sporewood.clams} waiting; bites: ${r.open.join(", ")} (open), ${r.nave.join(", ")} (the Nave)`;
    },
  },
  {
    name: "Glasswater's economy: every Glasswater shelf price is its Mossmere counterpart's times its own multiplier in economy.prices, at a shopkeeper's amount, and nothing it sells is without one; the home's goods cost the same in both lakes; its treasure grades and the bounty follow the table; a fish there sells for the lake's fish factor times the same fish's Mossmere value",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      await session.toHome();
      const { there, home, data } = await glassPriceLadders(session);
      const table = data.econ.prices;
      const rows = glassPriceRows(there, home, data);
      // Each shelf price is its counterpart's times its own multiplier, at a shopkeeper's amount.
      const unpriced = rows.filter((r) => !(r.s > 0 && r.m > 0 && r.x > 0 && r.s === SHOP_AMOUNT(r.m * r.x)));
      check(!unpriced.length, `not its counterpart's times its own multiplier: ${JSON.stringify(unpriced)}`);
      const homeGoods = (p) =>
        Object.entries(p).filter(([id]) => /^(orders|baitBed|wall|lights|look):/.test(id));
      const unpaired = Object.keys(there.prices).filter(
        (id) => !rows.some((r) => r.glass === id) && !homeGoods(there.prices).some(([h]) => h === id),
      );
      check(!unpaired.length, `Glasswater sells with no counterpart: ${unpaired.join(", ")}`);
      check(
        sameJson(
          homeGoods(there.prices),
          homeGoods(home.prices).filter(([id]) => id in there.prices),
        ),
        `the home's goods: ${JSON.stringify(homeGoods(there.prices))} vs ${JSON.stringify(homeGoods(home.prices))}`,
      );
      // A treasure find of each grade in Glasswater (it has none yet) and the bounty, by the table.
      const money = glassMoneyRows(data);
      const offMoney = money.filter((r) => !(r.x > 0 && r.s === SHOP_AMOUNT(r.m * r.x)));
      check(!offMoney.length, `the treasures and the bounty: ${JSON.stringify(money)}`);
      // The ten and the Rainglass Darter, at several sizes: their sale in Glasswater against their value in Mossmere.
      const fish = await session.eval(
        (ids) => {
          const D = window.__gw.data,
            out = [];
          for (const id of ids)
            for (const z of [-1.5, -0.5, 0, 0.6, 1.4])
              out.push({
                id,
                z,
                glass: D.fishClams(D.SPECIES_BY_ID[id], z, { zone: "glasswater" }),
                moss: D.fishClams(D.SPECIES_BY_ID[id], z, { zone: "mossmere" }),
              });
          return out;
        },
        [...Object.keys(GLASS_TEN), "rainglass_darter"],
      );
      const k = data.econ.value;
      const wrongFish = fish.filter((f) => Math.abs(f.glass - k * f.moss) > k + 0.5);
      check(
        !wrongFish.length,
        `a fish's sale against ${k} times its Mossmere value: ${JSON.stringify(wrongFish)}`,
      );
      return `${rows.length} shelf prices at their own multipliers (${rows
        .slice(0, 4)
        .map((r) => `${r.glass} ${r.s} vs ${r.m}`)
        .join("; ")}, ...); treasures ${money
        .filter((r) => r.id !== "bounty")
        .map((r) => r.s)
        .join(", ")}; bounty ${money.find((r) => r.id === "bounty").s}; fish at ${k} of Mossmere's (${fish
        .filter((f) => f.z === 0)
        .map((f) => `${f.glass}/${f.moss}`)
        .join(" ")})`;
    },
  },
  {
    name: "Glasswater's prices, varied: one multiplier for each thing Glasswater prices, averaging 1.2 within 5%, each from 0.85 to 1.45, never at exactly 1.2 times its counterpart or where 1.2 times would round to; each part's steps, the creels, keels and lures keep their order, and so do the treasure grades",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      await session.toHome();
      const { there, home, data } = await glassPriceLadders(session);
      const econ = data.econ,
        table = econ.prices;
      const valued = [
        ...glassPriceRows(there, home, data).map((r) => ({ id: r.glass, s: r.s, m: r.m, x: r.x })),
        ...glassMoneyRows(data),
      ];
      const ks = Object.values(table);
      const mean = ks.reduce((a, b) => a + b, 0) / ks.length;
      check(
        valued.every((v) => v.x > 0) && ks.length === valued.length,
        `the table's items: ${JSON.stringify(Object.keys(table))} vs ${JSON.stringify(valued.map((v) => v.id))}`,
      );
      check(econ.scale === 1.2, `the lake's scale: ${econ.scale}`);
      check(Math.abs(mean / econ.scale - 1) <= 0.05, `the table's average ${mean} against ${econ.scale}`);
      const realMean = valued.reduce((a, v) => a + v.s / v.m, 0) / valued.length;
      check(
        Math.abs(realMean / econ.scale - 1) <= 0.05,
        `the prices' average ${realMean} against ${econ.scale}`,
      );
      const outside = valued.filter(
        (v) => !(v.x >= 0.85 && v.x <= 1.45 && v.s / v.m >= 0.85 && v.s / v.m <= 1.45),
      );
      check(!outside.length, `outside 0.85 to 1.45: ${JSON.stringify(outside)}`);
      // Varied: at least six different multipliers, none at 1.2, no price at 1.2 times or where 1.2 times rounds to.
      check(new Set(ks).size >= 6 && !ks.includes(1.2), `the multipliers: ${JSON.stringify(ks)}`);
      const fifth = valued.filter((v) => v.s * 10 === v.m * 12 || v.s === SHOP_AMOUNT(v.m * 1.2));
      check(!fifth.length, `at 1.2 times, or where it rounds to: ${JSON.stringify(fifth)}`);
      const p = there.prices,
        grade = Object.fromEntries(glassMoneyRows(data).map((r) => [r.id, r.s]));
      const steps = [
        ["rod:1", "rod:2"],
        ["line:1", "line:2"],
        ["reel:1", "reel:2"],
        ["hold:4", "hold:5", "hold:6", "hold:7"],
        ["oars:1", "oars:2"],
        ["keel:1", "keel:2", "keel:3"],
        ["lantern:1", "lantern:2"],
        ["lure:frost_fly", "lure:prism_spoon", "lure:ledger_jig", "lure:mirror_shard"],
      ].map((ids) => ids.map((id) => p[id]));
      steps.push(SPORE_GRADES.map((g) => grade[`treasure:${g}`]));
      check(
        steps.every((a) => a.every((v, i) => v > 0 && (i === 0 || v > a[i - 1]))),
        `the steps' order: ${JSON.stringify(steps)}`,
      );
      const ratios = valued.map((v) => v.s / v.m);
      return `${ks.length} multipliers from ${Math.min(...ks)} to ${Math.max(...ks)}, averaging ${mean.toFixed(3)} (prices ${realMean.toFixed(3)}, ${Math.min(...ratios).toFixed(3)} to ${Math.max(...ratios).toFixed(3)}); steps ${steps.map((a) => a.join("<")).join(", ")}`;
    },
  },
  {
    name: "Glasswater's places: the Drowned Library's five places stand in its hall where its layout puts them (the Nave under the rose window, the Stacks in the west aisle between its towering cases, the Reading Room in the east aisle's shallows, the Undercroft through the east wall's arch, the Scrivener's Desk on its island in the nave), each on open water; the Nave and the Stacks come with its chart, the Reading Room and the Undercroft are sold as maps, the Desk stays hidden (not on the chart, its map shelf, the Odds sheet or the Journal) until the raft sails to it, then is found with its title and the mist lifting and is on the chart and the Odds sheet; and the Deep Stair, her water, is no fishing place",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    async run(session) {
      const LG = "scriveners_desk";
      const shown = async () => {
        const chart = await chartPlaces(session);
        const r = await session.eval((LG) => {
          const loop = window.__gw.progression.loop;
          return {
            owned: loop.state().maps.places.slice(),
            lifted: loop.lifted().includes(LG),
            odds: loop.sheet({}).picks.choices.map((c) => c.id),
            maps: loop
              .shelf()
              .tabs.find((t) => t.id === "maps")
              ?.items.map((i) => `${i.id}:${i.price}`),
          };
        }, LG);
        await session.eval(() => window.__gw.ui.openJournal({ zone: "glasswater" }));
        await session.waitFor(
          "the lake's page",
          15_000,
          () => !!document.querySelector(".gw-cat-list .gw-cat-card"),
        );
        const journal = await session.eval((LG) => {
          const group = document.querySelector(`.gw-cat-group[data-place="${LG}"]`);
          return {
            group: !!group,
            words: /Scrivener/.test(document.querySelector(".gw-modal.gw-in")?.textContent ?? ""),
          };
        }, LG);
        await backToJetty(session);
        return { ...r, chart, journal };
      };
      await session.toHome();
      // Where each place is, by the hall's layout (GLASSWATER_HALL): its water in the hall, on open water (clear of
      // walls, piers and bookcases), and where the plan puts it.
      const at = await session.eval(() => {
        const D = window.__gw.data,
          H = D.GLASSWATER_HALL,
          zone = D.ZONES.find((z) => z.id === "glasswater"),
          out = {};
        for (const id of ["nave", "stacks", "reading_room", "undercroft", "scriveners_desk"]) {
          const p = D.loopPlace(id),
            a = p?.area,
            c =
              a?.kind === "path"
                ? { x: (a.pts[0][0] + a.pts[1][0]) / 2, z: (a.pts[0][1] + a.pts[1][1]) / 2 }
                : a;
          out[id] = {
            kind: p?.kind,
            price: p?.price ?? null,
            lake: p?.lake === true,
            secret: p?.secret === true,
            name: p?.name,
            x: c?.x,
            z: c?.z,
          };
        }
        return {
          out,
          layout: zone.arena.layout,
          gate: zone.arena.gate,
          desk: zone.arena.islands.find((i) => i.kind === "desk"),
          cases: zone.arena.islands.filter((i) => i.kind === "bookcase" || i.kind === "broken").length,
          hallCases: H.cases.length,
          nave: H.nave,
          reading: H.reading,
          undercroft: { x0: H.undercroft.x0, z0: H.undercroft.z0, z1: H.undercroft.z1 },
          stair: D.GLASSWATER_LOOP.stair,
          stairPlace: !!D.LOOP.places.deep_stair,
          // the groundwork's monolith places (their ids built, so a rename of ids cannot touch them)
          oldIds: [
            ...["hymns", "lamps", "tides", "ledgers"].map((k) => `monolith_${k}`),
            `the_${"shelves"}`,
          ].filter((id) => D.LOOP.places[id]),
        };
      });
      // each place's middle on open water, away from every wall, pier and case (sailed to below, in play)
      const water = {};
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      for (const [id, p] of Object.entries(at.out))
        water[id] = await session.eval(
          ([x, z]) => {
            const w = window.__gw.world;
            return {
              shore: Math.round(w.getFromShore(x, z) * 10) / 10,
              depth: Math.round(w.getDepth(x, z) * 100) / 100,
            };
          },
          [p.x, p.z],
        );
      const o = at.out;
      const where = {
        nave: Math.abs(o.nave.x) < 8 && o.nave.z < -25,
        stacks: o.stacks.x < -at.nave - 4,
        reading_room:
          o.reading_room.x > at.reading.x0 &&
          o.reading_room.x < at.reading.x1 &&
          o.reading_room.z > at.reading.z0 &&
          o.reading_room.z < at.reading.z1 &&
          water.reading_room.depth < 0.35,
        undercroft:
          o.undercroft.x > at.undercroft.x0 &&
          o.undercroft.z > at.undercroft.z0 &&
          o.undercroft.z < at.undercroft.z1,
        scriveners_desk: Math.hypot(o.scriveners_desk.x - at.desk.x, o.scriveners_desk.z - at.desk.z) < 9,
      };
      check(
        Object.values(where).every(Boolean),
        `a place is not where it should be: ${JSON.stringify({ where, at, water })}`,
      );
      check(
        Object.values(water).every((w) => w.shore > 2),
        `a place's water is not open water: ${JSON.stringify(water)}`,
      );
      check(
        o.nave.lake &&
          o.stacks.lake &&
          o.reading_room.price > 0 &&
          o.undercroft.price > 0 &&
          o.scriveners_desk.secret,
        `who is free, sold and hidden: ${JSON.stringify(o)}`,
      );
      check(
        o.nave.kind === "day" &&
          o.stacks.kind === "old" &&
          o.reading_room.kind === "crown" &&
          o.undercroft.kind === "night",
        `the places' kinds: ${JSON.stringify(o)}`,
      );
      check(
        at.layout === "outline" &&
          at.gate === null &&
          at.cases === at.hallCases &&
          !!at.desk &&
          !at.oldIds.length,
        `the hall's arena: ${JSON.stringify(at)}`,
      );
      check(at.stair?.id === "deep_stair" && !at.stairPlace, `the Deep Stair: ${JSON.stringify(at.stair)}`);
      const stairDepth = await session.eval(
        ([x, z]) => window.__gw.world.getDepth(x, z),
        [at.stair.x, at.stair.z],
      );
      check(stairDepth > 0.95, `the Deep Stair is ${stairDepth} deep`);
      await session.goHomeAndTally();
      const before = await shown();
      check(
        before.owned.includes("nave") &&
          before.owned.includes("stacks") &&
          !before.owned.includes(LG) &&
          !before.chart.includes(LG) &&
          !before.odds.includes(LG) &&
          before.maps.some((m) => m.startsWith("place:reading_room:")) &&
          before.maps.some((m) => m.startsWith("place:undercroft:")) &&
          !before.maps.some((m) => m.startsWith(`place:${LG}`)) &&
          !before.journal.group &&
          !before.journal.words,
        `unfound, it shows: ${JSON.stringify(before)}`,
      );
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await session.eval(() => {
        window.__lifts = [];
        window.__gw.bus.on("place:lift", (e) => window.__lifts.push(`${e.placeId}:${e.phase}:${e.name}`));
      });
      const hidden = await session.eval((LG) => {
        const g = window.__gw,
          a = g.data.loopPlace(LG).area;
        g.player.teleport({ x: a.x + 5, z: a.z - 9 }, 0);
        return {
          bank: g.world.places().banks.find((b) => b.id === LG),
          water: g.fishing.waterAt({ x: a.x, z: a.z }),
        };
      }, LG);
      await session.pause(1500);
      const stillHidden = await session.eval(
        (LG) => !window.__gw.progression.loop.state().maps.places.includes(LG),
        LG,
      );
      check(
        hidden.bank && !hidden.bank.lifted && hidden.water?.mist === true && stillHidden,
        `hidden on the water: ${JSON.stringify({ ...hidden, stillHidden })}`,
      );
      await session.eval((LG) => {
        const g = window.__gw,
          a = g.data.loopPlace(LG).area;
        g.player.teleport({ x: a.x, z: a.z }, 0);
      }, LG);
      await session.waitFor(
        "the Desk found and lifted",
        120_000,
        (LG) => window.__gw.progression.loop.lifted().includes(LG),
        LG,
      );
      const found = await session.eval(() => window.__lifts.slice());
      check(
        found.includes(`${LG}:title:The Scrivener's Desk`),
        `found with its title: ${JSON.stringify(found)}`,
      );
      await session.goHomeAndTally();
      const after = await shown();
      check(
        after.owned.includes(LG) && after.lifted && after.chart.includes(LG) && after.odds.includes(LG),
        `found, it shows: ${JSON.stringify(after)}`,
      );
      return `places in the hall (${Object.entries(o)
        .map(([id, p]) => `${id} ${Math.round(p.x)}, ${Math.round(p.z)}`)
        .join("; ")}); the Desk hidden, found by sailing to it, then on the chart and Odds`;
    },
  },
  {
    name: "Glasswater's Drowned Library: from its fixture the lake is the hall (its bookcases, chandeliers, windows and desk drawn, its old open lake's banks and sky gone), the camera never leaves the hall wherever the raft goes and whichever way it faces, the six chandeliers light at night and are out by day, glassChandelier dims one and lights it again, the doors' frost can be set, and each quality setting builds the hall and frees it cleanly",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    async run(session) {
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      const built = await session.eval(() => {
        const g = window.__gw,
          lib = g.world.library?.(),
          names = [];
        g.world.group?.traverse?.((o) => o.name && names.push(o.name));
        g.render.scene.traverse((o) => o.name && names.push(o.name));
        return {
          info: lib?.info?.() ?? null,
          chandeliers: lib?.chandeliers?.() ?? null,
          hall: g.data.GLASSWATER_HALL.chandeliers.map((c) => c.id),
          shown: [
            "libraryStone",
            "libraryWood",
            "libraryWindows",
            "chandelierCrystals",
            "floatingBooks",
          ].filter((n) => names.includes(n)),
          banks: g.render.scene.getObjectByName("banks")?.visible === true,
          vault: g.render.scene.getObjectByName("vault")?.visible === true,
          errors: g.errors.slice(),
        };
      });
      check(!!built.info, "no library drawn");
      check(built.shown.length === 5, `pieces drawn: ${built.shown}`);
      check(!built.banks && !built.vault, `the open lake's banks or sky are shown: ${JSON.stringify(built)}`);
      check(
        built.chandeliers?.length === 6 && built.chandeliers.map((c) => c.id).join() === built.hall.join(),
        `the chandeliers: ${JSON.stringify(built.chandeliers)}`,
      );
      // The camera: the raft at each place, by the walls and in the corners, in the Stacks' aisles, the Undercroft and
      // its arch, facing four ways; and the landmark camera of the Desk's find.
      const spots = [
        [0, -40],
        [-30.6, -10],
        [-22.4, 0],
        [27, -6],
        [51, 30],
        [41, 22],
        [37, 28],
        [0, 12.6],
        [0, 40],
        [-33, -66],
        [33, 56],
        [-33, 56],
        [33, -30],
        [9, -47],
      ];
      const out = [];
      for (const [x, z] of spots)
        for (const yaw of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
          await session.eval(([x, z, yaw]) => window.__gw.player.teleport({ x, z }, yaw), [x, z, yaw]);
          await session.pause(1200);
          const c = await session.eval(() => {
            const g = window.__gw,
              p = g.render.camera.position,
              lib = g.world.library();
            return { x: p.x, y: p.y, z: p.z, inside: lib.inside(p.x, p.y, p.z) };
          });
          c.inside || out.push({ x, z, yaw, cam: c });
        }
      check(!out.length, `the camera left the hall: ${JSON.stringify(out.slice(0, 4))}`);
      await session.eval(() => {
        const g = window.__gw;
        g.player.teleport({ x: 0, z: 2 }, 0);
        g.render.frameLandmark(g.world.placeAnchor("scriveners_desk"), { dur: 600 });
      });
      await session.pause(2500);
      const land = await session.eval(() => {
        const g = window.__gw,
          p = g.render.camera.position;
        g.render.frameLandmark(null);
        return { x: p.x, y: p.y, z: p.z, inside: g.world.library().inside(p.x, p.y, p.z) };
      });
      check(land.inside, `the Desk's landmark camera left the hall: ${JSON.stringify(land)}`);
      // The chandeliers: lit after dark, out by day; one dimmed and lit again.
      const lit = (want) =>
        session.waitFor(
          `the chandeliers ${JSON.stringify(want)}`,
          120_000,
          (want) => {
            const c = window.__gw.world.library().chandeliers();
            return c.every((ch, i) => (want[i] ? ch.k > 0.9 : ch.k < 0.05));
          },
          want,
        );
      // (on Glasswater's evening 1, so the Dimming, which has its own scenario, puts none of them out meanwhile)
      await session.eval(() => {
        window.__gw.state.run.lakeEvening = 1;
        window.__gw.debug.setPhase("gloomtide");
      });
      await lit([1, 1, 1, 1, 1, 1]);
      const dim = await session.eval(() => window.__gw.data.glassChandelier(2, false));
      await lit([1, 1, 0, 1, 1, 1]);
      const byId = await session.eval(() => window.__gw.data.glassChandelier("chandelier_3", true));
      await lit([1, 1, 1, 1, 1, 1]);
      const none = await session.eval(() => [
        window.__gw.data.glassChandelier(9, false),
        window.__gw.data.glassChandelier("x"),
      ]);
      await session.eval(() => window.__gw.debug.setPhase("calm"));
      await lit([0, 0, 0, 0, 0, 0]);
      check(
        dim === false && byId === true && none[0] === null && none[1] === null,
        `glassChandelier: ${JSON.stringify({ dim, byId, none })}`,
      );
      const frost = await session.eval(() => [
        window.__gw.data.glassDoorFrost(0.5),
        window.__gw.data.glassDoorFrost(0),
      ]);
      check(frost.every(Boolean), `the doors' frost: ${frost}`);
      // Each quality setting: the hall built (at that setting's detail) and freed when the lake is left.
      // (Built, left and built again twice: the second time leaves no more behind than the first.)
      const q = await session.eval(async () => {
        const g = window.__gw,
          frame = () => new Promise((r) => requestAnimationFrame(() => r())),
          mem = () => ({ ...g.render.renderer.info.memory }),
          res = {};
        for (const q of ["low", "medium", "high"]) {
          g.state.meta.settings.quality = q;
          g.render.setQuality(q);
          let info = null,
            calls = 0,
            after = [];
          for (let pass = 0; pass < 2; pass++) {
            g.world.setZone("glasswater", { instant: !0 });
            for (let i = 0; i < 6; i++) await frame();
            const lib = g.world.library();
            info = lib?.info?.() ?? null;
            calls = g.render.renderer.info.render.calls;
            g.world.setZone("mossmere", { instant: !0 });
            for (let i = 0; i < 6; i++) await frame();
            after.push(mem());
          }
          res[q] = { info, calls, m0: after[0], m1: after[1], gone: !g.world.library() };
        }
        g.state.meta.settings.quality = "high";
        g.render.setQuality("high");
        g.world.setZone("glasswater", { instant: !0 });
        for (let i = 0; i < 4; i++) await frame();
        return { res, errors: g.errors.slice() };
      });
      for (const [k, r] of Object.entries(q.res)) {
        check(r.info?.tier === k, `${k}: built as ${r.info?.tier}`);
        check(r.gone, `${k}: the library is still there after leaving`);
        check(
          r.m1.geometries <= r.m0.geometries && r.m1.textures <= r.m0.textures,
          `${k}: not freed: ${JSON.stringify({ before: r.m0, after: r.m1 })}`,
        );
      }
      check(
        q.res.low.info.crystals < q.res.medium.info.crystals &&
          q.res.medium.info.crystals < q.res.high.info.crystals &&
          q.res.low.info.floats < q.res.high.info.floats &&
          q.res.low.info.windowsLaid === 0 &&
          q.res.high.info.windowsLaid > q.res.medium.info.windowsLaid,
        `the settings' detail: ${JSON.stringify(Object.fromEntries(Object.entries(q.res).map(([k, r]) => [k, r.info])))}`,
      );
      check(
        !q.errors.length && !built.errors.length,
        `game errors: ${[...built.errors, ...q.errors].join("; ")}`,
      );
      return `camera inside the hall at ${spots.length * 4} spots and the Desk's landmark; chandeliers lit at night, one dimmed and lit again; low, medium and best built and freed (${Object.entries(
        q.res,
      )
        .map(([k, r]) => `${k} ${r.info.crystals} crystals, ${r.info.floats} books afloat`)
        .join("; ")})`;
    },
  },
  {
    name: "Glasswater stays closed to players: from Sporewood the chart shows it coming soon and offers no chart of it, Sporewood's legend opens nothing, her ending tally still says Glasswater is not charted and lays no chart, and a save never towed there leaves it unshipped",
    fixture: "sporewood-crossed",
    debug: true,
    async run(session) {
      await session.toHome();
      const r = await session.eval(() => {
        const g = window.__gw,
          L = g.data.LOOP,
          loop = g.progression.loop,
          s = loop.state();
        return {
          shipped: L.shipped,
          opens: L.hunts.sporewood.opens,
          monster: Object.keys(L.access.monster || {}),
          next: g.data.TEXT_LOOP.hunts.sporewood.ending.murk.next,
          sealed: loop
            .shelf()
            .tabs.flatMap((t) => t.items || [])
            .filter((i) => /glasswater/.test(i.id))
            .map((i) => ({ id: i.id, price: i.price ?? null })),
          lakes: s.maps.lakes.slice(),
        };
      });
      check(
        r.shipped === "sporewood" &&
          r.opens == null &&
          !r.monster.includes("glasswater") &&
          r.sealed.every((i) => i.price == null) &&
          !r.lakes.includes("glasswater"),
        `Glasswater is reachable: ${JSON.stringify(r)}`,
      );
      check(r.next === GLASS_NOT_CHARTED, `Sporewood's ending line: ${JSON.stringify(r.next)}`);
      // The chart from Sporewood: Glasswater is the sealed next water, coming soon, with no price.
      await session.clickButton(/^Chart$/);
      await session.waitFor("the chart", 10_000, () => !!document.querySelector(".gw-chart-hit"));
      await session.pause(800);
      const chart = await session.eval(() =>
        [...document.querySelectorAll(".gw-chart-hit")].map(
          (h) => `${h.dataset.id}|${h.getAttribute("aria-label") || h.textContent.trim()}`,
        ),
      );
      await backToJetty(session);
      check(
        chart.some((h) => h.startsWith("sealed:glasswater|") && /Coming soon/.test(h)) &&
          !chart.some((h) => h.startsWith("water:glasswater") || h.startsWith("sheet:glasswater")),
        `the chart: ${chart.join(" ; ")}`,
      );
      // Her landing and its tally: the bounty and Burr's Seed, the line that Glasswater is not charted, no chart.
      const tally = await session.eval(() => {
        const g = window.__gw,
          loop = g.progression.loop,
          s = loop.state(),
          h = s.hunt.sporewood;
        h.landed = s.evenings + 1;
        h.bountyPaid = false;
        const run = loop.createTrip({ startZone: "sporewood" });
        g.state.run = run;
        const t = loop.endTrip();
        g.state.run = null;
        return {
          lakes: s.maps.lakes.slice(),
          ending: JSON.stringify(t ?? null),
          shipped: g.data.LOOP.shipped,
        };
      });
      check(
        !tally.lakes.includes("glasswater") && tally.shipped === "sporewood",
        `her landing opened Glasswater: ${JSON.stringify(tally)}`,
      );
      return `shipped ${r.shipped}, opens ${r.opens}; ending: "${r.next}"; chart: Glasswater coming soon`;
    },
  },
  {
    name: "Glasswater's kit through tows: from Glasswater to Sporewood, Mossmere and back, each lake's kit, purse and bait come back exactly as left, and Hob's Lamp, the journal, finds and charts are the same",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      await session.toHome();
      // Glasswater's own kit gets something in it: a rod, a creel and the Frost Fly on Rig 3.
      await buyAtHome(session, ["rod:1", "hold:4"]);
      await session.eval(() => {
        const loop = window.__gw.progression.loop;
        window.__gw.debug.loop.giveClams(200);
        loop.buy("lure:frost_fly");
        loop.useRig(2);
        loop.changeHook({ lure: "frost_fly" });
      });
      const record = () =>
        session.eval(() => {
          const g = window.__gw,
            s = g.progression.loop.state();
          return JSON.stringify({
            relics: s.relics,
            journal: g.state.meta.journal,
            lakes: s.maps.lakes,
            places: s.maps.places,
            finds: s.finds,
            home: s.home,
          });
        });
      const glass = await kitNow(session);
      const travel = await record();
      check(
        glass.kit.tackle.rod === 1 && glass.kit.holdSlots === 4 && glass.kit.rigs[2].lure === "frost_fly",
        `Glasswater's buys: ${JSON.stringify(glass.kit)}`,
      );
      await towKit(session, "sporewood");
      const spore = await kitNow(session);
      check(
        sameJson(spore.kits.glasswater, glass.kit) && spore.gearWater === "sporewood",
        `Glasswater set aside: ${JSON.stringify(spore.kits.glasswater)}`,
      );
      await towKit(session, "mossmere");
      const moss = await kitNow(session);
      check(
        sameJson(moss.kits.sporewood, spore.kit) && sameJson(moss.kits.glasswater, glass.kit),
        `set aside in Mossmere: ${JSON.stringify(moss.kits)}`,
      );
      await towKit(session, "glasswater");
      const back = await kitNow(session);
      check(
        sameJson(back.kit, glass.kit) &&
          sameJson(back.bait.glasswater, glass.bait.glasswater) &&
          sameJson(back.kits.mossmere, moss.kit) &&
          sameJson(back.kits.sporewood, spore.kit) &&
          back.gearWater === "glasswater",
        `back in Glasswater: ${JSON.stringify(back)}`,
      );
      check((await record()) === travel, "what travels changed through the tows");
      return `Glasswater ${glass.kit.clams} clams and rod ${glass.kit.tackle.rod}, Sporewood ${spore.kit.clams}, Mossmere ${moss.kit.clams}: each as left`;
    },
  },
  // ---- the art round (Sporewood's parity with Mossmere's graphics passes) --------------------------------------------
  {
    name: "Sporewood's art round, built and freed: at low, medium and best the scenery builds its margin beds at all five places (none on low), the five places' props and the moss on Burr's spot, and builds again with nothing left behind; on low it draws as many calls as without them but one (the caps' gills, since its target pictures)",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    async run(session, { fixture }) {
      await continueToPlay(session, fixture);
      const r = await session.eval(async () => {
        const g = window.__gw,
          R = g.render.renderer,
          frames = async (n) => {
            for (let i = 0; i < n; i++) await new Promise((res) => requestAnimationFrame(res));
          },
          // the scenery's own draws: the meshes the lake's arena group shows, and their triangles (the renderer's own count
          // wanders from frame to frame with the signs, the wildlife and the shadows)
          calls = async () => {
            await frames(3);
            let arena = null,
              n = 0,
              tris = 0;
            g.render.scene.traverse((o) => /^arena:/.test(o.name || "") && (arena = o));
            arena?.traverseVisible((o) => {
              if (!(o.isMesh || o.isPoints) || !o.geometry?.attributes?.position) return;
              const c = o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count;
              n++, (tris += (c / 3) * (o.isInstancedMesh ? o.count : 1));
            });
            return { calls: n, tris: Math.round(tris) };
          },
          art = () => {
            const lush = g.world.debugInfo().lush;
            return {
              margins: lush?.flora?.counts?.margins ?? null,
              rafts: lush?.flora?.counts?.lilyRafts ?? 0,
              redress: lush?.art?.redress ?? null,
              perches: lush?.art?.perches?.length ?? 0,
            };
          },
          out = {};
        g.player.teleport({ x: 42, z: 20 }, 0.9);
        for (const q of ["low", "medium", "high"]) {
          g.state.meta.settings.quality = q;
          g.render.setQuality(q);
          g.data.LOOP.sporeArt = !1;
          g.world.rebuildScenery();
          const without = await calls();
          g.data.LOOP.sporeArt = !0;
          g.world.rebuildScenery();
          const first = await calls(),
            geos1 = R.info.memory.geometries;
          g.world.rebuildScenery();
          const again = await calls(),
            geos2 = R.info.memory.geometries;
          out[q] = { without, first, again, geos1, geos2, art: art() };
        }
        return { out, errors: g.errors.slice() };
      });
      const lines = [];
      const places = ["lullaby", "gill_harp", "veilwater", "mothers_cup", "drowned_greenhouse"];
      for (const [q, o] of Object.entries(r.out)) {
        const m = o.art.margins || {},
          items = Object.entries(m)
            .filter(([k]) => !k.startsWith("beds:"))
            .reduce((a, [, n]) => a + n, 0),
          red = o.art.redress;
        check(o.geos2 <= o.geos1, `${q}: geometries grew from ${o.geos1} to ${o.geos2} on building again`);
        check(
          o.first.calls === o.again.calls && o.first.tris === o.again.tris,
          `${q}: ${JSON.stringify(o.first)}, then ${JSON.stringify(o.again)} built again`,
        );
        check(red && red.pieces > 0, `${q}: no props: ${JSON.stringify(red)}`);
        check(
          places.every((p) => red.places?.[p] > 0),
          `${q}: a place has no props: ${JSON.stringify(red.places)}`,
        );
        if (q === "low") {
          check(items === 0, `low has margin plants: ${JSON.stringify(m)}`);
          // (Sporewood to its target pictures: the caps' gills and spots are one mesh of their own, on every setting)
          check(
            o.first.calls <= o.without.calls + 1,
            `low draws ${o.first.calls} scenery meshes with the art round, ${o.without.calls} without`,
          );
        } else
          check(
            places.every((p) => m[`beds:${p}`] >= 2) && items > (q === "high" ? 250 : 120),
            `${q}: margin beds ${JSON.stringify(m)}`,
          );
        lines.push(
          `${q}: ${items} margin plants, ${red.pieces} props (${Math.round(red.tris)} triangles), ${o.art.rafts} pads; scenery meshes ${o.without.calls} -> ${o.first.calls}, triangles ${o.without.tris} -> ${o.first.tris}`,
        );
      }
      check(r.out.low.art.redress.pieces < r.out.high.art.redress.pieces, "low draws as many props as best");
      check(!r.errors.length, `game errors: ${r.errors.join("; ")}`);
      return lines.join("; ");
    },
  },

  // ---- Sporewood to its target pictures ---------------------------------------------------------------------------
  {
    name: "Sporewood to its target pictures, built and freed: at low, medium and best its banks step in terraces of blocks with plants on them, its canopy of cap trees stands with gills and spots in their own mesh (the Mother Cap's gold its own on medium and best), its lantern floats in the Veilwater (its light on the water on medium and best), and it builds again with nothing left behind; without its art none of it is made; Mossmere has none of it",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 900_000,
    async run(session, { fixture, page, browser }) {
      await continueToPlay(session, fixture);
      const probe = () =>
        session.eval(async () => {
          const g = window.__gw,
            R = g.render.renderer,
            frames = async (n) => {
              for (let i = 0; i < n; i++) await new Promise((res) => requestAnimationFrame(res));
            },
            look = async () => {
              await frames(3);
              let arena = null,
                calls = 0,
                tris = 0;
              const named = {};
              g.render.scene.traverse((o) => /^arena:/.test(o.name || "") && (arena = o));
              arena?.traverseVisible((o) => {
                if (!(o.isMesh || o.isPoints) || !o.geometry?.attributes?.position) return;
                const c = o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count;
                calls++, (tris += (c / 3) * (o.isInstancedMesh ? o.count : 1));
                /^cap(Gills|Gold)$/.test(o.name) && (named[o.name] = Math.round(c / 3));
              });
              const a = g.world.debugInfo().lush?.art || {};
              return {
                calls,
                tris: Math.round(tris),
                named,
                terraces: a.terraces || 0,
                plants: a.terracePlants || 0,
                capTrees: a.capTrees || 0,
                lanterns: a.lanterns || 0,
                lanternLights: (g.world.getLampSpots?.() || []).filter((l) => /^lantern/.test(l.key)).length,
                geos: R.info.memory.geometries,
              };
            },
            out = {};
          g.player.teleport({ x: 42, z: 20 }, 0.9);
          for (const q of ["low", "medium", "high"]) {
            g.state.meta.settings.quality = q;
            g.render.setQuality(q);
            g.data.LOOP.sporeArt = !1;
            g.world.rebuildScenery();
            const without = await look();
            g.data.LOOP.sporeArt = !0;
            g.world.rebuildScenery();
            const first = await look();
            g.world.rebuildScenery();
            const again = await look();
            out[q] = { without, first, again };
          }
          return { out, errors: g.errors.slice() };
        });
      const r = await probe(),
        lines = [];
      for (const [q, o] of Object.entries(r.out)) {
        const { without: w, first: a, again: b } = o;
        check(a.terraces > 100 && a.plants > 0, `${q}: terraces ${a.terraces}, plants ${a.plants}`);
        check(a.named.capGills > 0, `${q}: no caps' gills: ${JSON.stringify(a.named)}`);
        check(
          q === "low" ? !a.named.capGold : a.named.capGold > 0,
          `${q}: the Mother Cap's gold: ${JSON.stringify(a.named)}`,
        );
        check(a.capTrees >= (q === "low" ? 8 : 20), `${q}: only ${a.capTrees} cap trees`);
        check(
          a.lanterns === 1 && a.lanternLights === (q === "low" ? 0 : 1),
          `${q}: ${a.lanterns} floating lanterns, ${a.lanternLights} lights on the water`,
        );
        check(
          !w.named.capGills && !w.named.capGold && !w.terraces && !w.lanterns,
          `${q}: without its art: ${JSON.stringify(w)}`,
        );
        check(
          a.calls === b.calls && a.tris === b.tris,
          `${q}: ${JSON.stringify(a)}, then ${JSON.stringify(b)}`,
        );
        check(b.geos <= a.geos, `${q}: geometries grew from ${a.geos} to ${b.geos} on building again`);
        q === "low" &&
          check(a.calls <= w.calls + 1, `low: ${a.calls} scenery meshes with its art, ${w.calls} without`);
        lines.push(
          `${q}: ${a.terraces} terrace blocks, ${a.plants} plants on them, ${a.capTrees} cap trees, gills ${a.named.capGills} triangles` +
            (a.named.capGold ? ` (gold ${a.named.capGold})` : "") +
            `; scenery meshes ${w.calls} -> ${a.calls}, triangles ${w.tris} -> ${a.tris}`,
        );
      }
      check(!r.errors.length, `game errors: ${r.errors.join("; ")}`);
      // Mossmere: none of it
      const save = readFixture("legend-sold");
      save.meta.settings.quality = "high";
      const m = await GameSession.open(browser, {
        page,
        save: JSON.stringify(save),
        debug: true,
        viewport: VIEWPORT,
      });
      try {
        await m.boot();
        await m.sail();
        const mo = await m.eval(async () => {
          for (let i = 0; i < 4; i++) await new Promise((res) => requestAnimationFrame(res));
          const g = window.__gw,
            found = [];
          g.render.scene.traverse((o) => /^cap(Gills|Gold)$/.test(o.name || "") && found.push(o.name));
          return {
            found,
            lush: !!g.world.debugInfo().lush,
            lanterns: (g.world.getLampSpots?.() || []).filter((l) => /^lantern/.test(l.key)).length,
            errors: g.errors.slice(),
          };
        });
        check(!mo.found.length && !mo.lush && !mo.lanterns, `Mossmere: ${JSON.stringify(mo)}`);
        check(!mo.errors.length, `Mossmere game errors: ${mo.errors.join("; ")}`);
        await m.collectGameErrors();
        check(!m.errors.length, `errors in Mossmere: ${m.errors.join("; ")}`);
      } finally {
        await m.close();
      }
      return lines.join("; ") + "; Mossmere none";
    },
  },

  {
    name: "Sporewood's art round, its creatures and debris: on medium the capcrest stalks the shallows and flies off when the raft comes near, roosting at night; a spore-glider leaves its cap as the raft passes under; seed husks and gill-strings drift and edge out of the raft's way; on low none of them is drawn",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session, { fixture }) {
      await continueToPlay(session, fixture);
      const r = await session.eval(async () => {
        const g = window.__gw,
          frames = async (n) => {
            for (let i = 0; i < n; i++) await new Promise((res) => requestAnimationFrame(res));
          },
          until = async (fn, secs) => {
            const end = performance.now() + secs * 1000;
            while (performance.now() < end) {
              if (fn()) return !0;
              await frames(2);
            }
            return !1;
          },
          wild = () => g.debug.sporeWild?.state?.(),
          deb = () => g.debug.ambient?.()?.debris ?? null,
          dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z),
          out = {};
        g.state.meta.settings.quality = "medium";
        g.render.setQuality("medium");
        g.debug.setPhase("calm");
        await frames(10);
        let w = wild();
        out.start = {
          on: w?.on,
          spots: w?.spots,
          roosts: w?.roosts,
          perches: w?.perches,
          wader: w?.wader,
          gliders: w?.gliders?.length,
        };
        // the capcrest: the raft sails up to it
        out.stalked = await until(
          () => (wild()?.wader?.stabs ?? 0) + (wild()?.wader?.mode === "stalk" ? 1 : 0) > 0,
          40,
        );
        w = wild();
        const at = { x: w.wader.x, z: w.wader.z },
          lifts0 = w.wader.lifts;
        g.player.teleport({ x: at.x + 1.5, z: at.z + 1.5 }, 0);
        out.lifted = await until(() => wild().wader.lifts > lifts0, 10);
        await until(() => wild().wader.mode !== "fly", 20);
        w = wild();
        out.landed = { mode: w.wader.mode, d: +dist(w.wader, g.player.position).toFixed(1) };
        // a glider: the raft under its cap (the glider whose cap the raft can sail nearest, on open water: since the
        // target pictures many caps stand back on the terraces)
        let near = null;
        // (the first four are the ones medium draws and moves)
        wild().gliders.forEach((gl, i) => {
          if (i >= 4 || gl.mode !== "rest") return;
          for (let a = 0; a < 16; a++)
            for (const r of [0.5, 1.5, 2.5, 3.5, 4.5, 5.5]) {
              const x = gl.x + Math.cos(a * 0.39) * r,
                z = gl.z + Math.sin(a * 0.39) * r;
              g.world.getFromShore(x, z) > 1.2 && (!near || r < near.r) && (near = { i, x, z, r });
            }
        });
        g.player.teleport({ x: near.x, z: near.z }, 0);
        out.glided = await until(() => wild().gliders[near.i].flees > 0, 10);
        // the debris
        out.debris = await until(() => {
          const d = deb();
          return d?.seedHusks?.on && d?.gillStrings?.on;
        }, 10);
        const husk = deb().seedHusks.flakes.find((f) => f.mode === "drift") || deb().seedHusks.flakes[0];
        g.player.teleport({ x: husk.x, z: husk.z }, 0);
        await frames(4);
        await until(() => !1, 4);
        const husk2 =
          deb().seedHusks.flakes.find((f) => f.line === husk.line && Math.abs(f.x - husk.x) < 6) || husk;
        out.huskD = +dist(husk2, g.player.position).toFixed(2);
        // at night the capcrest roosts
        g.debug.setPhase("gloomtide");
        out.roosted = await until(() => wild().wader.mode === "roost", 90);
        out.night = { calls: g.debug.sporeWild.calls(), glow: wild().glidersShown };
        // on low nothing of them is drawn
        g.state.meta.settings.quality = "low";
        g.render.setQuality("low");
        await frames(6);
        w = wild();
        out.low = {
          on: w.on,
          calls: g.debug.sporeWild.calls(),
          shown: ["sporeWader", "sporeGliders", "seedHusks", "gillStrings"].filter(
            (n) => g.render.scene.getObjectByName(n)?.visible,
          ),
          debris: [deb()?.seedHusks?.on, deb()?.gillStrings?.on],
        };
        return { out, errors: g.errors.slice() };
      });
      const o = r.out;
      check(
        o.start.on && o.start.spots > 20 && o.start.roosts === 2 && o.start.wader?.shown,
        `start: ${JSON.stringify(o.start)}`,
      );
      check(o.start.perches >= 10 && o.start.gliders >= 4, `gliders: ${JSON.stringify(o.start)}`);
      check(o.stalked, "the capcrest never stalked or stabbed in 40 s");
      check(o.lifted, "the capcrest did not lift with the raft beside it");
      check(o.landed.d >= 9, `it landed ${o.landed.d} m from the raft`);
      check(o.glided, "the glider did not leave its cap with the raft under it");
      check(o.debris, "the husks and gill-strings are not drawn on medium");
      check(o.huskD >= 2.5, `a husk stayed ${o.huskD} m from the raft`);
      check(o.roosted, "the capcrest did not roost at night");
      check(
        !o.low.on && o.low.calls === 0 && !o.low.shown.length && !o.low.debris.some(Boolean),
        `low: ${JSON.stringify(o.low)}`,
      );
      check(!r.errors.length, `game errors: ${r.errors.join("; ")}`);
      return `spots ${o.start.spots}, perches ${o.start.perches}; landed ${o.landed.d} m off; a husk kept ${o.huskD} m off`;
    },
  },

  {
    name: "Sporewood's art round, lamps by the hour and only in Sporewood: its buoy lamps and the Greenhouse lamp are paler and warmer early, full at night, by Mossmere's rule; in Mossmere none of its creatures, debris, plants or props is made and the scenery draws the same with it or without",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session, { fixture, browser, page }) {
      await continueToPlay(session, fixture);
      const r = await session.eval(async () => {
        const g = window.__gw,
          frames = async (n) => {
            for (let i = 0; i < n; i++) await new Promise((res) => requestAnimationFrame(res));
          },
          col = (name) => {
            const m = g.render.scene.getObjectByName(name)?.material;
            return m ? m.color.toArray().map((v) => +v.toFixed(3)) : null;
          },
          out = {};
        g.state.meta.settings.quality = "medium";
        g.render.setQuality("medium");
        g.state.run.evening = Math.max(2, g.state.run.evening || 0);
        for (const [hour, t] of [
          ["calm", 36],
          ["dusk", 1],
          ["gloomtide", 30],
        ]) {
          g.debug.setPhase(hour);
          g.state.run.phaseTime = t;
          await frames(40);
          out[hour] = { buoy: col("buoyLamps"), gh: col("greenhouseLamp") };
        }
        return { out, errors: g.errors.slice() };
      });
      const lum = (c) => c[0] + c[1] + c[2],
        warm = (c) => c[0] / Math.max(1e-3, c[2]);
      const o = r.out;
      check(o.calm.buoy && o.gloomtide.buoy, `no buoy lamps: ${JSON.stringify(o)}`);
      check(
        lum(o.calm.buoy) < lum(o.gloomtide.buoy) * 0.8,
        `buoy glass by day ${o.calm.buoy}, at night ${o.gloomtide.buoy}`,
      );
      check(warm(o.calm.buoy) > warm(o.gloomtide.buoy), "the buoy glass is not warmer by day");
      check(
        o.dusk.gh && lum(o.dusk.gh) < lum(o.gloomtide.gh) * 0.85,
        `Greenhouse lamp at dusk ${o.dusk.gh}, at night ${o.gloomtide.gh}`,
      );
      check(!r.errors.length, `game errors: ${r.errors.join("; ")}`);
      // Mossmere: a second page on her save
      const save = readFixture("legend-sold");
      save.meta.settings.quality = "medium";
      const m = await GameSession.open(browser, {
        page,
        save: JSON.stringify(save),
        debug: true,
        viewport: VIEWPORT,
      });
      try {
        await m.boot();
        await m.sail();
        const mr = await m.eval(async () => {
          const g = window.__gw,
            frames = async (n) => {
              for (let i = 0; i < n; i++) await new Promise((res) => requestAnimationFrame(res));
            },
            // the scenery's own meshes (the arena's and the places') that are shown, and their triangles
            draw = async () => {
              await frames(4);
              let n = 0,
                tris = 0;
              g.render.scene.traverse((root) => {
                if (!/^(arena:|world:places)/.test(root.name || "")) return;
                root.traverseVisible((o) => {
                  if (!(o.isMesh || o.isPoints) || !o.geometry?.attributes?.position) return;
                  const c = o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count;
                  n++, (tris += (c / 3) * (o.isInstancedMesh ? o.count : 1));
                });
              });
              return { calls: n, tris: Math.round(tris) };
            },
            out = {};
          g.state.meta.settings.quality = "medium";
          g.render.setQuality("medium");
          g.world.rebuildScenery();
          out.with = await draw();
          g.data.LOOP.sporeArt = !1;
          g.world.rebuildScenery();
          out.without = await draw();
          g.data.LOOP.sporeArt = !0;
          out.made = ["sporeWader", "sporeGliders"].filter((n) => g.render.scene.getObjectByName(n));
          out.shown = ["seedHusks", "gillStrings", "gillFlakes"].filter(
            (n) => g.render.scene.getObjectByName(n)?.visible,
          );
          out.lush = g.world.debugInfo().lush;
          out.wild = g.debug.sporeWild?.state?.()?.on ?? !1;
          return { out, errors: g.errors.slice() };
        });
        const q = mr.out;
        check(!q.made.length && !q.shown.length && !q.lush && !q.wild, `Mossmere: ${JSON.stringify(q)}`);
        check(
          q.with.calls === q.without.calls && q.with.tris === q.without.tris,
          `Mossmere draws ${JSON.stringify(q.with)} with the art round, ${JSON.stringify(q.without)} without`,
        );
        check(!mr.errors.length, `Mossmere game errors: ${mr.errors.join("; ")}`);
        await m.collectGameErrors();
        check(!m.errors.length, `errors in Mossmere: ${m.errors.join("; ")}`);
      } finally {
        await m.close();
      }
      return `buoy glass ${o.calm.buoy} by day, ${o.gloomtide.buoy} at night; Greenhouse lamp ${o.dusk.gh} at dusk, ${o.gloomtide.gh} at night`;
    },
  },

  // (the art round: the designer's "the water looks terrible", 28 November 2026)
  {
    name: "Sporewood's water: at low, medium and best its water compiles and draws in the hour's light (green-gold by day, amber at dusk, teal at night), its shaft pools are its own (no rings, above the swell) and its lily pads take no rim light; Mossmere's water and pools are as they were",
    fixture: "sporewood-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session, { fixture, browser, page }) {
      await continueToPlay(session, fixture);
      const look = async (s) =>
        s.eval(async () => {
          const g = window.__gw,
            frames = async (n) => {
              for (let i = 0; i < n; i++) await new Promise((res) => requestAnimationFrame(res));
            },
            wm = g.water.material,
            pools = [],
            out = { q: {}, hours: {} };
          g.render.scene.traverse((o) => {
            const m = o.material;
            if (o.geometry?.attributes?.aPhase && o.geometry?.attributes?.aC && m?.uniforms?.uIntensity)
              pools.push({
                y: o.geometry.attributes.aC.array[1],
                own: /spN/.test(m.fragmentShader),
                ring: /ring =/.test(m.fragmentShader),
              });
          });
          out.pools = pools;
          for (const q of ["low", "medium", "high"]) {
            g.state.meta.settings.quality = q;
            g.render.setQuality(q);
            await frames(12);
            const progs = g.render.renderer.info.programs || [];
            out.q[q] = {
              lush: !!wm.defines.GW_LUSH,
              refl: !!wm.defines.GW_REFL,
              broken: progs.filter((pr) => pr.diagnostics && !pr.diagnostics.runnable).length,
            };
          }
          g.state.meta.settings.quality = "medium";
          g.render.setQuality("medium");
          for (const [hour, t] of [
            ["calm", 15],
            ["dusk", 7],
            ["gloomtide", 30],
          ]) {
            g.debug.setPhase(hour);
            g.state.run.phaseTime = t;
            await frames(90);
            out.hours[hour] = wm.uniforms.uLushHour
              ? wm.uniforms.uLushHour.value.toArray().map((v) => +v.toFixed(3))
              : null;
          }
          // the lily pads: every flora vertex that is a pad's carries the pad mark (aSw.z = -1)
          let padVerts = 0;
          g.render.scene.traverse((o) => {
            const a = o.geometry?.attributes?.aSw;
            if (!a || !/^flora:/.test(o.name || "")) return;
            for (let i = 0; i < a.count; i++) if (a.array[i * 3 + 2] < -0.5) padVerts++;
          });
          out.padVerts = padVerts;
          return { out, errors: g.errors.slice() };
        });
      const r = await look(session),
        o = r.out;
      for (const q of ["low", "medium", "high"]) {
        check(o.q[q].lush && !o.q[q].broken, `Sporewood's water at ${q}: ${JSON.stringify(o.q[q])}`);
      }
      check(!o.q.low.refl && o.q.high.refl, `the mirror: ${JSON.stringify(o.q)}`);
      const [d, k, n] = [o.hours.calm, o.hours.dusk, o.hours.gloomtide];
      check(d && k && n, `no hour light on the water: ${JSON.stringify(o.hours)}`);
      check(d[1] >= d[0] * 0.9 && d[0] > d[2] * 2, `by day the water's light is not green-gold: ${d}`);
      check(k[0] > k[1] && k[1] > k[2], `at dusk the water's light is not amber: ${k}`);
      check(n[2] > n[0] && n[1] > n[0], `at night the water's light is not teal: ${n}`);
      check(
        o.pools.length && o.pools.every((p) => p.own && !p.ring && p.y > 0.2),
        `Sporewood's shaft pools: ${JSON.stringify(o.pools)}`,
      );
      check(o.padVerts > 0, "no lily pad carries the pad mark");
      check(!r.errors.length, `game errors: ${r.errors.join("; ")}`);
      // Mossmere: a second page on her save
      const save = readFixture("legend-sold");
      save.meta.settings.quality = "high";
      const m = await GameSession.open(browser, {
        page,
        save: JSON.stringify(save),
        debug: true,
        viewport: VIEWPORT,
      });
      let mo;
      try {
        await m.boot();
        await m.sail();
        const mr = await m.eval(async () => {
          const g = window.__gw,
            wm = g.water.material,
            pools = [];
          await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
          g.render.scene.traverse((o) => {
            const mat = o.material;
            if (o.geometry?.attributes?.aPhase && o.geometry?.attributes?.aC && mat?.uniforms?.uIntensity)
              pools.push({ y: o.geometry.attributes.aC.array[1], ring: /ring =/.test(mat.fragmentShader) });
          });
          return {
            lush: !!wm.defines.GW_LUSH,
            hour: !!wm.uniforms.uLushHour,
            pools,
            errors: g.errors.slice(),
          };
        });
        mo = mr;
        check(!mr.lush && !mr.hour, `Mossmere's water: ${JSON.stringify(mr)}`);
        check(
          mr.pools.length && mr.pools.every((p) => p.ring && Math.abs(p.y - 0.06) < 1e-6),
          `Mossmere's shaft pools: ${JSON.stringify(mr.pools)}`,
        );
        check(!mr.errors.length, `Mossmere game errors: ${mr.errors.join("; ")}`);
        await m.collectGameErrors();
        check(!m.errors.length, `errors in Mossmere: ${m.errors.join("; ")}`);
      } finally {
        await m.close();
      }
      return `water light by day ${d}, at dusk ${k}, at night ${n}; ${o.pools.length} shaft pools of its own (Mossmere ${mo.pools.length} as they were); ${o.padVerts} pad vertices marked`;
    },
  },
  {
    name: "the intro film on a new game: its five lines in order over its six beats (the lantern; Murk's own barge drifting in and his lamp lit; at night a float dragged under and its line snapped, with no fish in sight; the Wick), then a clean skip into the first evening",
    fixture: null,
    open: { init: [[VIRTUAL_CLOCK, 15]] },
    timeoutMs: 900_000,
    async run(session) {
      const film = await session.eval(() => {
        const f = window.__gw.data.INTRO;
        return { length: f.length, text: f.text, beats: f.beats.map((b) => b.id) };
      });
      check(film.length >= 25 && film.length <= 30, `the film is ${film.length} s long`);
      check(sameJson(film.text, INTRO_LINES), `the film's words: ${JSON.stringify(film.text)}`);
      check(sameJson(film.beats, INTRO_BEATS), `the film's beats: ${film.beats}`);
      await recordFilm(session);
      check(await session.clickButton(/^New Game$/), "no New Game on a fresh title");
      await session.waitFor("the Wicks", 60_000, () => document.querySelectorAll(".gw-char").length > 0);
      await session.eval(() =>
        [...document.querySelectorAll(".gw-char")]
          .find((c) => c.textContent.trim().startsWith("Tallow"))
          ?.click(),
      );
      check(await session.clickButton(/^Start$/), "no Start under the Wicks");
      await session.waitFor("the film", 60_000, () => window.__gw.flow === "intro");
      await session.waitFor(
        "the film's last line",
        600_000,
        () => window.__film.lines.some(([i]) => i === 4) || !!window.__film.done,
      );
      check(
        await session.eval(() => {
          const b = document.querySelector(".gw-intro-skip");
          return b ? (b.click(), true) : false;
        }),
        "no Skip word on the film",
      );
      await session.waitFor(
        "the film's end",
        60_000,
        () => !!window.__film.done && window.__gw.flow !== "intro",
      );
      const r = await session.eval(() => ({ ...window.__film, seen: window.__gw.state.meta.intro ?? null }));
      check(
        sameJson(
          r.lines.map(([i]) => i),
          [0, 1, 2, 3, 4],
        ) &&
          sameJson(
            r.lines.map(([, t]) => t),
            INTRO_LINES,
          ),
        `the lines shown: ${JSON.stringify(r.lines)}`,
      );
      check(sameJson(r.beats, INTRO_BEATS), `the beats played: ${r.beats}`);
      const m = r.murk;
      check(
        m && m.home && m.merchant === "moored" && m.d0 - m.d1 > 8 && m.lamp > 0.99,
        `Murk's beat: ${JSON.stringify(m)}`,
      );
      check(
        r.looks > 0 && r.below?.snapped && r.below.under && r.fish.length === 0,
        `the snapped line: ${JSON.stringify(r.below)}, ${r.looks} looks, fish seen: ${r.fish}`,
      );
      check(
        r.skip?.mode === "finish" && r.done?.skipped === true && !r.done.error && !r.done.replay,
        `the skip: ${JSON.stringify(r.skip)}, the end: ${JSON.stringify(r.done)}`,
      );
      // a new game has no barge on the mere yet (the opening tow brings it): after his beat, Murk and his barge are gone
      const a = r.afterMurk;
      check(
        a?.lamp === null && a.merchant === "hidden" && a.home.visible === false && a.barge === false,
        `Murk and his barge after his beat: ${JSON.stringify(a)}`,
      );
      check(r.after?.lamp === null, `Murk's lamp after the film: ${JSON.stringify(r.after)}`);
      check(r.seen?.seen === true && r.seen.skipped === true, `the save's film: ${JSON.stringify(r.seen)}`);
      return `${film.length} s; lines ${r.lines.length}, beats ${r.beats.join(" > ")}; the barge drifted ${(m.d0 - m.d1).toFixed(1)} m; ${r.looks} looks at the snapped line, no fish; skipped at the end (${r.skip.mode})`;
    },
  },
  {
    name: "a save that saw the old film: the title offers Prologue and no film is due; Prologue plays the new film from the start, a skip in Murk's beat goes back to the title with his barge and the save as they were, and Continue goes home with no film",
    fixture: "fresh-first-evening",
    editSave: (save) => {
      save.meta.intro = { seen: true, skipped: false };
    },
    open: { init: [[VIRTUAL_CLOCK, 15]] },
    timeoutMs: 600_000,
    async run(session) {
      await recordFilm(session);
      const keep = (s) => {
        const meta = JSON.parse(s).meta;
        return JSON.stringify({ intro: meta.intro, loop: meta.loop, runs: meta.runs });
      };
      const before = keep(await session.saved());
      const was = await session.eval(() => ({
        due: window.__gw.game.introPending(),
        prologue: !!document.querySelector(".gw-title-replay"),
        merchant: window.__gw.actors.merchant.mode,
        home: (({ visible, x, z, yaw }) => ({ visible, x, z, yaw }))(window.__gw.actors.home.stats()),
      }));
      check(was.prologue && was.due === false, `the title: ${JSON.stringify(was)}`);
      await session.eval(() => document.querySelector(".gw-title-replay").click());
      await session.waitFor("the film", 60_000, () => window.__gw.flow === "intro");
      await session.waitFor(
        "Murk's barge and the film's third line",
        300_000,
        () => !!window.__film.murk && window.__film.lines.some(([i]) => i === 2),
      );
      await session.eval(() => document.querySelector(".gw-intro-skip").click());
      await session.waitFor(
        "the title again",
        60_000,
        () => !!window.__film.done && window.__gw.flow === "title",
      );
      const r = await session.eval(() => ({
        ...window.__film,
        merchant: window.__gw.actors.merchant.mode,
        home: (({ visible, x, z, yaw }) => ({ visible, x, z, yaw }))(window.__gw.actors.home.stats()),
      }));
      check(
        sameJson(
          r.lines.map(([i]) => i),
          [0, 1, 2],
        ) && r.beats.slice(0, 3).join(" ") === "lit fall murk",
        `the replay so far: lines ${JSON.stringify(r.lines)}, beats ${r.beats}`,
      );
      check(
        r.done.replay === true && r.done.skipped === true && r.skip?.mode === "veil",
        `the replay's end: ${JSON.stringify(r.done)}`,
      );
      check(
        r.merchant === was.merchant && sameJson(r.home, was.home) && r.after?.lamp === null,
        `Murk and his barge: before ${JSON.stringify(was)}, after ${JSON.stringify(r)}`,
      );
      check(keep(await session.saved()) === before, "the replay changed the save");
      check(await session.clickButton(/^Continue$/), "no Continue on the title");
      await session.waitFor("home", 90_000, () => window.__gw.flow === "home");
      const after = await session.eval(() => ({
        beats: window.__film.beats.length,
        film: window.__gw.intro.isActive(),
      }));
      check(
        after.beats === r.beats.length && !after.film,
        `Continue played the film: ${JSON.stringify(after)}`,
      );
      return `Prologue replayed ${r.beats.join(" > ")} and was skipped in Murk's beat; the barge back at ${r.home.x}, ${r.home.z}; Continue went home with no film`;
    },
  },
  // ---- Glasswater's light: the Dimming, its tackle and signs (decisions.md, "Glasswater's light, the Dimming and its
  // tackle") -------------------------------------------------------------------------------------------------------
  {
    name: "Glasswater's Dimming: from its evening 2, the six chandeliers go out one by one after nightfall, 8 s apart from 20 s, in an order that changes by evening (her chandelier, the last, never the night before's) and is the same after a reload; her time follows the last one for three minutes, with the Dimming's lines; then they light again; none on its evening 1, and Mossmere's bell and Sporewood's seedfall keep their times",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    async run(session, { page, browser }) {
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await listenForToasts(session);
      const nights = await session.eval(() => {
        const D = window.__gw.data,
          L = D.LOOP;
        return {
          list: Array.from({ length: 30 }, (_, k) => D.glassDimmingOf(k + 1)).map((d) => ({
            order: d.order,
            her: d.her.id,
            out: d.out,
            from: d.from,
            to: d.to,
            relight: d.relight,
          })),
          spans: ["mossmere", "sporewood", "glasswater"].map((w) => D.herTimeSpan(L.hunts[w].time)),
          others: [D.glassDimmingOf(3, "sporewood"), D.glassDimmingOf(3, "mossmere")],
        };
      });
      const list = nights.list;
      check(
        list.every((d) => sameJson([...d.order].sort(), GLASS_CHANDELIERS) && d.order[5] === d.her),
        `each night's order: ${JSON.stringify(list.slice(0, 4))}`,
      );
      check(
        list.every((d, k) => k === 0 || d.her !== list[k - 1].her),
        `her chandelier on two nights running: ${list.map((d) => d.her.slice(-1)).join("")}`,
      );
      check(
        new Set(list.map((d) => d.order.join())).size >= 28 && new Set(list.map((d) => d.her)).size === 6,
        `the orders vary too little: ${list.map((d) => d.order.map((id) => id.slice(-1)).join("")).join(" ")}`,
      );
      const d0 = list[0];
      check(
        sameJson(d0.out, [20, 28, 36, 44, 52, 60]) &&
          d0.from === GLASS_DIM.from &&
          d0.to === GLASS_DIM.to &&
          d0.relight[0] === GLASS_DIM.relight &&
          Math.abs(d0.relight[5] - (GLASS_DIM.relight + 5 * GLASS_DIM.relightGap)) < 1e-9,
        `the Dimming's clock: ${JSON.stringify(d0)}`,
      );
      check(
        sameJson(nights.spans, [
          [60, 240],
          [1, 181],
          [60, 240],
        ]) && nights.others.every((d) => d === null),
        `her time in each lake: ${JSON.stringify(nights)}`,
      );
      // Tonight (its evening 2), by the night's clock: which are out, her time, and lit again.
      const tonight = await session.eval(async () => {
        const g = window.__gw,
          D = g.data,
          run = g.state.run,
          frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        g.debug.setPhase("gloomtide");
        const at = async (t) => {
          run.phaseTime = t;
          await frame();
          const now = D.glassDimmingNow(run),
            hook = D.LOOP.dimming.glasswater(run);
          return {
            t,
            out: now.out.length,
            last: now.out[now.out.length - 1] ?? null,
            going: now.going,
            her: now.herTime,
            relit: now.relit,
            same: sameOut(now, hook),
          };
        };
        const sameOut = (a, b) => !!a && !!b && a.out.join() === b.out.join() && a.her.id === b.her.id;
        const rows = [];
        for (const t of [10, 20.5, 28.5, 36.5, 44.5, 52.5, 60.5, 150, 239.5, 241.5, 249.5])
          rows.push(await at(t));
        return { rows, lake: run.lakeEvening, evening: run.evening, her: D.glassDimmingOf(run.evening).her };
      });
      check(tonight.lake === 2, `the trip is not Glasswater's evening 2: ${JSON.stringify(tonight)}`);
      const want = [
        [0, !1, !1, !1],
        [1, !0, !1, !1],
        [2, !0, !1, !1],
        [3, !0, !1, !1],
        [4, !0, !1, !1],
        [5, !0, !1, !1],
        [6, !1, !0, !1],
        [6, !1, !0, !1],
        [6, !1, !0, !1],
        [5, !1, !1, !1],
        [0, !1, !1, !0],
      ];
      check(
        tonight.rows.every(
          (r, k) =>
            r.out === want[k][0] &&
            r.going === want[k][1] &&
            r.her === want[k][2] &&
            r.relit === want[k][3] &&
            r.same,
        ) && tonight.rows[6].last === tonight.her.id,
        `the night's clock: ${JSON.stringify(tonight.rows)}`,
      );
      // In play: the first line as they begin, the last one's as it goes, all six put out in the hall and the hall
      // darker; then the line and the chandeliers lit again as her time ends.
      const playTo = async (t, until, what) => {
        await session.eval((t) => (window.__gw.state.run.phaseTime = t), t);
        await session.waitFor(what, 240_000, until);
      };
      await session.eval(() => delete window.__gw.state.run.midnight);
      await playTo(
        19.4,
        () => (window.__gw.state.run.midnight?.struck ?? 0) >= 1,
        "the first chandelier out",
      );
      await playTo(59.4, () => (window.__gw.state.run.midnight?.struck ?? 0) >= 6, "the last chandelier out");
      await session.waitFor("the hall dimmed", 240_000, () => {
        const lib = window.__gw.world.library();
        return lib.chandeliers().every((c) => c.dimmed && c.k < 0.05) && lib.hallDim() > 0.6;
      });
      const dark = await session.eval(() => window.__gw.world.library().hallDim());
      await playTo(239.6, () => window.__gw.state.run.midnight?.stillSaid === !0, "her time's end");
      await session.waitFor("the chandeliers lit again", 240_000, () =>
        window.__gw.world
          .library()
          .chandeliers()
          .every((c) => !c.dimmed && c.k > 0.9),
      );
      const toasts = await toastsSeen(session);
      check(
        toasts.includes(GLASS_DIM_LINES.first) &&
          toasts.includes(GLASS_DIM_LINES.last) &&
          toasts.includes(GLASS_DIM_LINES.still) &&
          toasts.indexOf(GLASS_DIM_LINES.first) < toasts.indexOf(GLASS_DIM_LINES.last),
        `the Dimming's lines: ${JSON.stringify(toasts)}`,
      );
      // Its evening 1: no Dimming.
      const one = await session.eval(async () => {
        const g = window.__gw,
          run = g.state.run;
        run.lakeEvening = 1;
        delete run.midnight;
        run.phaseTime = 61;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { now: g.data.glassDimmingNow(run), struck: run.midnight?.struck ?? 0 };
      });
      check(one.now === null && !one.struck, `a Dimming on its evening 1: ${JSON.stringify(one)}`);
      // The same order after a reload of the save.
      const saved = await session.saved();
      const again = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await again.boot();
        const order = await again.eval(
          (n) => Array.from({ length: n }, (_, k) => window.__gw.data.glassDimmingOf(k + 1).order),
          list.length,
        );
        check(
          sameJson(
            order,
            list.map((d) => d.order),
          ),
          `the orders after a reload: ${JSON.stringify(order[0])}`,
        );
        await again.collectGameErrors();
        check(!again.errors.length, `errors after reloading: ${again.errors.join("; ")}`);
      } finally {
        await again.close();
      }
      return `tonight ${tonight.rows[6].last} last; hall dimmed to ${dark}; 30 evenings, ${new Set(list.map((d) => d.order.join())).size} orders`;
    },
  },

  {
    name: "Glasswater's gifts and shelf: with no sale its first tally gives nothing, the Glowbead Float comes at the first tally with a sale and the Bait Cooler at the next, each with Murk's line; a suspect caught brings the Sharkskin Trace sooner, then the Circle Hook and the Ghostline come on quiet tallies, each with Murk's line, at 85, 45 and 65; never another lake's parts, and all kept after a reload",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 1_500_000,
    editSave: (save) => {
      save.meta.loop.sold = save.meta.loop.sold.filter((w) => w !== "glasswater");
    },
    async run(session, { page, browser }) {
      const state = () =>
        session.eval(() => {
          const s = window.__gw.progression.loop.state();
          return {
            parts: [...s.parts],
            shelved: [...(s.arrivals?.shelved ?? [])],
            giftId: s.lastTrip?.gift ?? null,
            shelf: (window.__gw.progression.loop.shelf().tabs.flatMap((t) => t.items || []) || [])
              .filter((i) => i.id.startsWith("part:"))
              .map((i) => `${i.id}:${i.price}`),
          };
        });
      const tallies = [];
      // 1: nothing sold, no gift.
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      tallies.push({ gift: await tallyAndGift(session), ...(await state()) });
      // 2: a sale, the Glowbead Float.
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await session.catchFish("vault_cod");
      tallies.push({ gift: await tallyAndGift(session), ...(await state()) });
      // 3: the Bait Cooler.
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      tallies.push({ gift: await tallyAndGift(session), ...(await state()) });
      // 4: a Shelf Skate landed, the Sharkskin Trace with Murk's line.
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await session.catchFish("shelf_skate");
      tallies.push({ gift: await tallyAndGift(session), ...(await state()) });
      // 5 and 6: quiet tallies, the Circle Hook, then the Ghostline.
      for (let k = 0; k < 2; k++) {
        await session.sail({ water: "glasswater", ...SLOW_SAIL });
        tallies.push({ gift: await tallyAndGift(session), ...(await state()) });
      }
      const [t1, t2, t3, t4, t5, t6] = tallies;
      check(!t1.gift && !t1.parts.includes(GLOWBEAD), `a tally with no sale: ${JSON.stringify(t1)}`);
      check(
        t2.gift?.text.includes("Glowbead Float") &&
          t2.gift.text.includes(GLASS_GIFT_LINES.glowbead_float) &&
          t2.parts.includes(GLOWBEAD) &&
          !t2.parts.includes(COOLER),
        `the Glowbead Float's tally: ${JSON.stringify(t2)}`,
      );
      check(
        t3.gift?.text.includes("Bait Cooler") &&
          t3.gift.text.includes(GLASS_GIFT_LINES.bait_cooler) &&
          t3.parts.filter((id) => id === GLOWBEAD || id === COOLER).length === 2 &&
          !t3.shelved.length,
        `the Bait Cooler's tally: ${JSON.stringify(t3)}`,
      );
      const arrived = (t, id) =>
        t.gift?.text.includes(GLASS_ARRIVAL_LINES[id]) &&
        t.shelved.includes(id) &&
        t.shelf.includes(`part:${id}:${GLASS_PART_PRICES[id]}`);
      check(
        arrived(t4, "sharkskin_trace") && t4.shelved.length === 1,
        `after a suspect: ${JSON.stringify(t4)}`,
      );
      check(
        arrived(t5, "circle_hook") && t5.shelved.length === 2,
        `the first quiet tally: ${JSON.stringify(t5)}`,
      );
      check(
        arrived(t6, "ghostline") && t6.shelved.length === 3,
        `the next quiet tally: ${JSON.stringify(t6)}`,
      );
      check(
        sameJson([...t6.shelved].sort(), [...GLASS_PARTS].sort()) &&
          t6.shelf.length === 3 &&
          t6.parts.every((id) => ["cork_float", "plain_knot", "mere_hook", GLOWBEAD, COOLER].includes(id)),
        `only Glasswater's parts: ${JSON.stringify(t6)}`,
      );
      const saved = await session.saved();
      const again = await GameSession.open(browser, { page, save: saved, debug: true, viewport: VIEWPORT });
      try {
        await again.boot();
        const kept = await again.eval(() => {
          const s = window.__gw.progression.loop.state();
          return { parts: [...s.parts], shelved: [...(s.arrivals?.shelved ?? [])] };
        });
        check(
          sameJson(kept.parts, t6.parts) && sameJson(kept.shelved, t6.shelved),
          `after a reload: ${JSON.stringify(kept)}`,
        );
        await again.collectGameErrors();
        check(!again.errors.length, `errors after reloading: ${again.errors.join("; ")}`);
      } finally {
        await again.close();
      }
      return tallies.map((t, k) => `${k + 1}: ${t.gift?.text.slice(0, 22) ?? "nothing"}`).join("; ");
    },
  },

  {
    name: "Glasswater's tackle does what it says, there only: under the Glowbead Float a night bite comes after 0.8 times the cork's wait and by day and at dusk the same, with the same fish; the Ghostline brings line-shy fish 1.4 times as often and the trace 0.7; the suspects get 4 Grip more on the trace and 4 less on the Ghostline; the Circle Hook adds 4 Grip on rollers and spitters, strikes nibblers and changes no other fish; none of it in Mossmere or Sporewood",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassParts(["ghostline", "sharkskin_trace", "circle_hook"]),
    async run(session) {
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await session.closeGuides(3000);
      // The same seeded rolls for each pair of casts, the cork's and then the Glowbead Float's at once, by the hour:
      // the wait under the float against the cork's. Two other rules can set a wait, and are left out of the
      // comparison: a short wait is lengthened to fit the nibbles before the bite (about 4 s at most), and a cast that
      // lands on a sign or a sighted fish waits by that sign's own rule. A sign hit also draws more of the seeded rolls,
      // so the waits that follow it differ; on a busy machine more signs have come up by the time this runs. So the
      // sighted fish are cleared before each cast, and only pairs clear of any sign, whose cork wait is long enough
      // that neither is lengthened, are compared.
      const waits = await session.eval(() => {
        const g = window.__gw,
          d = g.debug,
          loop = g.progression.loop,
          real = Math.random,
          clear = () => {
            try {
              g.fishing.state !== "idle" && g.fishing.cancel("home");
            } catch {}
          },
          p0 = { x: g.player.position.x, z: g.player.position.z },
          cast = (depth, seed) => {
            let a = seed;
            Math.random = () => {
              a = (a + 0x6d2b79f5) >>> 0;
              let t = Math.imul(a ^ (a >>> 15), a | 1);
              t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
              return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
            };
            try {
              clear();
              loop.fitDepth(depth);
              d.sightClear();
              g.player.teleport(p0, 0);
              g.state.run.bait.glass_larva = 20;
              d.castAt(p0.x, p0.z - 9, 0.6);
              d.forceBite({ natural: true });
              const f = d.fishing();
              return { wait: f.wait, glow: f.glow, species: f.species, sign: f.sign?.kind ?? null };
            } finally {
              Math.random = real;
            }
          },
          out = {};
        try {
          for (const light of ["calm", "dusk", "gloomtide"]) {
            d.setPhase(light);
            out[light] = [];
            for (let k = 0; k < 30; k++) {
              const seed = 7919 * (k + 1);
              out[light].push({ float: cast("float", seed), glow: cast("glow", seed) });
            }
          }
        } finally {
          Math.random = real;
          clear();
          loop.fitDepth("float");
        }
        return out;
      });
      // (a wait the game clamps at 25 s, or lengthens to fit the nibbles, is left out)
      const pairs = (light) =>
        waits[light].filter(
          (p) => !p.float.sign && !p.glow.sign && p.float.wait < 24.9 && p.float.wait * 0.8 > 5,
        );
      const ratios = (light) => pairs(light).map((p) => +(p.glow.wait / p.float.wait).toFixed(4));
      const night = ratios("gloomtide");
      check(
        waits.gloomtide.every((p) => p.glow.glow) &&
          night.length >= 8 &&
          night.every((r) => Math.abs(r - 0.8) < 1e-3),
        `night waits under the Glowbead Float: ${JSON.stringify(waits.gloomtide)}`,
      );
      check(
        ["calm", "dusk"].every(
          (l) => ratios(l).length >= 8 && ratios(l).every((r) => Math.abs(r - 1) < 1e-6),
        ),
        `waits by day and at dusk: ${JSON.stringify({ calm: ratios("calm"), dusk: ratios("dusk") })}`,
      );
      check(
        ["calm", "dusk", "gloomtide"].every((l) => pairs(l).every((p) => p.glow.species === p.float.species)),
        `who bites under the Glowbead Float: ${JSON.stringify(waits.gloomtide)}`,
      );
      // The tables, as the game's own bite and landing rules read them.
      const t = await session.eval(
        ([TEN, SHY, SUS, ROLL, NIB]) => {
          const D = window.__gw.data,
            bite = (id, leader, w = "glasswater") => D.rigBiteMult(id, null, leader, w),
            grip = (id, leader, w = "glasswater") => D.leaderGrip(id, leader, w),
            hook = (id, h, w = "glasswater") => D.hookGrip(id, h, w),
            strike = (g, id, h, w = "glasswater") => D.turnbackStrike(g, id, h, w);
          return {
            ghostBite: TEN.map((id) => [id, bite(id, "ghostline")]),
            traceBite: TEN.map((id) => [id, bite(id, "sharkskin_trace")]),
            ghostGrip: TEN.map((id) => [id, grip(id, "ghostline")]),
            traceGrip: TEN.map((id) => [id, grip(id, "sharkskin_trace")]),
            circleGrip: TEN.map((id) => [id, hook(id, "circle_hook")]),
            circleClean: TEN.map((id) => [id, strike("clean", id, "circle_hook")]),
            circleStruck: TEN.map((id) => [id, strike("struck", id, "circle_hook")]),
            mereGrip: TEN.map((id) => hook(id, "mere_hook")),
            plain: TEN.map((id) => bite(id, null)),
            elsewhere: [
              bite("weeping_carp", "ghostline", "mossmere"),
              bite("hushcap_koi", "sharkskin_trace", "sporewood"),
              grip("reedjaw_pike", "sharkskin_trace", "mossmere"),
              hook("weeping_carp", "circle_hook", "mossmere"),
              hook("cindertail_catfish", "turnback_hook", "sporewood"),
              strike("struck", "weeping_carp", "turnback_hook", "mossmere"),
              strike("clean", "dusk_minnow", "turnback_hook", "mossmere"),
              strike("clean", "netcloud_fry", "circle_hook", "sporewood"),
              D.glowbeadWaitMult("sporewood", "gloomtide"),
              D.glowbeadWaitMult("mossmere", "gloomtide"),
              D.glowbeadWaitMult("glasswater", "gloomtide"),
              D.glowbeadWaitMult("glasswater", "dusk"),
            ],
            parts: Object.fromEntries(
              ["glowbead_float", "bait_cooler", "ghostline", "sharkskin_trace", "circle_hook"].map((id) => [
                id,
                D.LOOP.rig.parts[id].water,
              ]),
            ),
            shy: SHY,
            sus: SUS,
            roll: ROLL,
            nib: NIB,
          };
        },
        [GLASS_LIGHT_TEN, LINE_SHY, SUSPECTS, ROLL_SPIT, NIBBLERS],
      );
      for (const [id, b] of t.ghostBite)
        check(b === (LINE_SHY.includes(id) ? 1.4 : 1), `${id} on the Ghostline bites ${b} times as often`);
      for (const [id, b] of t.traceBite)
        check(Math.abs(b - (LINE_SHY.includes(id) ? 0.7 : 1)) < 1e-9, `${id} on the trace bites ${b} times`);
      for (const [id, g] of t.ghostGrip)
        check(g === (SUSPECTS.includes(id) ? -4 : 0), `${id}'s Grip on the Ghostline: ${g}`);
      for (const [id, g] of t.traceGrip)
        check(g === (SUSPECTS.includes(id) ? 4 : 0), `${id}'s Grip on the trace: ${g}`);
      for (const [id, g] of t.circleGrip)
        check(g === (ROLL_SPIT.includes(id) ? 4 : 0), `${id}'s Grip on the Circle Hook: ${g}`);
      for (const [id, g] of t.circleClean)
        check(
          g === (NIBBLERS.includes(id) ? "struck" : "clean"),
          `${id}'s clean strike on the Circle Hook: ${g}`,
        );
      check(
        t.circleStruck.every(([, g]) => g === "struck"),
        `a struck strike on the Circle Hook: ${JSON.stringify(t.circleStruck)}`,
      );
      check(
        t.mereGrip.every((g) => g === 0) && t.plain.every((b) => b === 1),
        `the Mere Hook and the Plain Knot: ${JSON.stringify(t)}`,
      );
      check(
        sameJson(t.elsewhere, [1, 1, 0, 0, 0, "clean", "struck", "clean", 1, 1, 0.8, 1]),
        `in the other lakes: ${JSON.stringify(t.elsewhere)}`,
      );
      check(
        Object.values(t.parts).every((w) => w === "glasswater"),
        `the parts' lake: ${JSON.stringify(t.parts)}`,
      );
      // A cast's landing chance: a zander on the Circle Hook against the Mere Hook, on bait.
      const odds = await session.eval(() => {
        const D = window.__gw.data,
          sp = D.SPECIES_BY_ID.glasseye_zander,
          base = { lake: "glasswater", strike: "clean" };
        return [
          D.catchChance(sp, "keeper", {}, base),
          D.catchChance(sp, "keeper", {}, { ...base, hook: "circle_hook" }),
        ];
      });
      check(odds[1] > odds[0], `the zander's landing chance on the Circle Hook: ${JSON.stringify(odds)}`);
      return `night waits 0.8 times on ${night.length} pairs clear of signs; the zander lands ${(odds[0] * 100).toFixed(0)}% then ${(odds[1] * 100).toFixed(0)}%`;
    },
  },

  {
    name: "Bait Cooler: a catch card in Glasswater offers Cut for bait with the room left; a Vault Cod becomes a Cod's Head and any other fish a Fresh Strip, three pieces at most, never a giant, with its line the first time; cut bait fits, who bites follows its columns with the giants and the suspects favoured, and it is gone at the tally with a line; without the cooler, or in Sporewood, no card offers it",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassParts(),
    async run(session) {
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await session.closeGuides(3000);
      await listenForToasts(session);
      const cooler = () =>
        session.eval(() => document.querySelector(".gw-cc-cooler")?.textContent.trim() ?? null);
      const cut = async () => {
        const ok = await session.clickButton(/^Cut for bait/);
        await session.pause(800);
        await session.closeGuides(4000);
        return ok;
      };
      const bait = () =>
        session.eval(() => ({ ...window.__gw.state.run.bait, creel: window.__gw.state.run.creel.length }));
      const seen = [];
      for (const id of ["vault_cod", "glassgill_perch", "prism_dace"]) {
        const card = await catchCard(session, id, 0);
        seen.push({ id, offer: await cooler(), creel: card.creel });
        check(await cut(), `no Cut for bait on the ${id}'s card`);
        seen.push({ id, after: await bait() });
      }
      // Full: no button; a giant never.
      await catchCard(session, "prism_dace", 0);
      const full = await cooler();
      await session.clickButton(/^\d?Let go\b/);
      await session.pause(800);
      await session.closeGuides(4000);
      const after = await bait();
      check(
        seen[0].offer === "Cut for bait (3 left)" &&
          seen[2].offer === "Cut for bait (2 left)" &&
          seen[4].offer === "Cut for bait (1 left)" &&
          full === null,
        `the cooler's room: ${JSON.stringify({ seen, full })}`,
      );
      check(
        after.cod_head === 1 && after.fresh_strip === 2 && after.creel === seen[0].creel,
        `cut bait: ${JSON.stringify(after)}`,
      );
      const toasts = await toastsSeen(session);
      check(
        toasts.filter((t) => t === CUT_FIRST).length === 1,
        `the cooler's first line: ${JSON.stringify(toasts)}`,
      );
      const giant = await session.eval(() => {
        const g = window.__gw;
        g.state.run.bait.fresh_strip = 0;
        const fish = { uid: "g1", speciesId: "crystalback_kaluga", giant: !0 },
          plain = { uid: "p1", speciesId: "prism_dace" };
        return [g.progression.loop.coolerRoom(fish), g.progression.loop.coolerRoom(plain)];
      });
      check(giant[0] === null && giant[1] === 2, `a giant's room: ${JSON.stringify(giant)}`);
      await session.eval(() => (window.__gw.state.run.bait.fresh_strip = 2));
      // It fits, and who bites follows its columns: the cod's head for big fish, the strip for meat eaters; the
      // giants and the suspects favoured 1.5 times on both, nothing else and no other lake.
      const t = await session.eval(
        ([TEN, FAV]) => {
          const D = window.__gw.data,
            loop = window.__gw.progression.loop,
            fit = loop.fit("bait", "cod_head");
          return {
            fit: fit?.ok === true && loop.state().fitted.bait === "cod_head",
            strip: TEN.map((id) => [id, D.hookGrade(id, { bait: "fresh_strip", water: "glasswater" })]),
            head: TEN.map((id) => [id, D.hookGrade(id, { bait: "cod_head", water: "glasswater" })]),
            fav: TEN.map((id) => [
              id,
              D.baitFavourMult(id, "fresh_strip", "glasswater"),
              D.baitFavourMult(id, "cod_head", "glasswater"),
              D.baitFavourMult(id, "glass_larva", "glasswater"),
            ]),
            elsewhere: [
              D.baitFavourMult("weeping_carp", "cod_head", "mossmere"),
              D.baitFavourMult("velvet_ray", "fresh_strip", "sporewood"),
            ],
            from: [
              D.coolerBaitOf("vault_cod", D.LOOP.cooler.glasswater),
              D.coolerBaitOf("mirror_musky", D.LOOP.cooler.glasswater),
            ],
          };
        },
        [GLASS_LIGHT_TEN, CUT_FAVOURED],
      );
      const STRIP = {
        prism_dace: 0,
        glassgill_perch: 2,
        vault_cod: 3,
        lampfin_grayling: 0,
        glasseye_zander: 3,
        ghost_ratfish: 3,
        shelf_skate: 3,
        mirror_musky: 3,
        moonmane_taimen: 2,
        crystalback_kaluga: 3,
      };
      const HEAD = {
        prism_dace: 0,
        glassgill_perch: 0,
        vault_cod: 1,
        lampfin_grayling: 0,
        glasseye_zander: 1,
        ghost_ratfish: 1,
        shelf_skate: 3,
        mirror_musky: 2,
        moonmane_taimen: 3,
        crystalback_kaluga: 3,
      };
      check(t.fit, `the Cod's Head does not fit: ${JSON.stringify(t)}`);
      check(
        t.strip.every(([id, g]) => g === STRIP[id]) && t.head.every(([id, g]) => g === HEAD[id]),
        `cut bait's columns: ${JSON.stringify(t)}`,
      );
      check(
        t.fav.every(([id, a, b, c]) => a === (CUT_FAVOURED.includes(id) ? 1.25 : 1) && b === a && c === 1) &&
          sameJson(t.elsewhere, [1, 1]) &&
          sameJson(t.from, ["cod_head", "fresh_strip"]),
        `cut bait's favour: ${JSON.stringify(t)}`,
      );
      // At the tally it is gone, with a line, and the hook goes back to the lake's bait.
      const text = await tallyCardText(session);
      const home = await session.eval(() => {
        const s = window.__gw.progression.loop.state();
        return {
          bait: { ...s.bait.glasswater },
          fitted: s.fitted.bait,
          spoiled: s.lastTrip?.cutSpoiled ?? 0,
        };
      });
      check(
        text.includes(CUT_SPOILED) &&
          !home.bait.cod_head &&
          !home.bait.fresh_strip &&
          home.spoiled === 3 &&
          home.fitted !== "cod_head",
        `the tally: ${JSON.stringify({ text, home })}`,
      );
      // Without the cooler, no offer.
      const none = await session.eval(() => {
        const g = window.__gw,
          s = g.progression.loop.state();
        s.parts = s.parts.filter((id) => id !== "bait_cooler");
        return null;
      });
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await catchCard(session, "vault_cod", 0);
      const without = await cooler();
      check(without === null, `a card without the cooler: ${without}`);
      return `${seen
        .filter((s) => s.offer)
        .map((s) => s.offer)
        .join(", ")}; at the tally "${CUT_SPOILED}"`;
    },
  },

  {
    name: "practice orders in Glasswater: its board posts its four new parts' orders, the Glowbead Float's, the Ghostline's, the Sharkskin Trace's and the Circle Hook's, naming a fish each truly helps, in Murk's words, and each is filled only the stated way",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 600_000,
    editSave(save) {
      withGlassParts(["ghostline", "sharkskin_trace", "circle_hook"])(save);
      for (const id of ["reading_room", "undercroft", "scriveners_desk"])
        for (const list of [
          save.meta.loop.maps.places,
          save.meta.loop.lifted,
          save.meta.loop.places.revealed,
        ])
          list.includes(id) || list.push(id);
      save.meta.loop.home.orders = 1;
    },
    async run(session) {
      await session.boot();
      await practiceKit(session);
      const PARTS = ["glowbead_float", "ghostline", "sharkskin_trace", "circle_hook"];
      const r = await session.eval((PARTS) => {
        const P = window.__practice,
          D = P.D,
          seeded = P.rng(4242),
          posted = {},
          texts = new Set();
        let rig = 0;
        for (let k = 0; k < 400; k++) {
          const l = P.loop({ board: 1, parts: PARTS });
          P.refill(l, seeded, "glasswater");
          for (const o of l.orders.filter((o) => o.kind === "rig")) {
            rig++;
            posted[`${o.part}:${o.speciesId}`] = (posted[`${o.part}:${o.speciesId}`] || 0) + 1;
            texts.add(D.orderLine(D, [o]).line);
          }
        }
        const m = D.castRigMatches;
        return {
          rig,
          posted,
          texts: [...texts].sort(),
          matches: [
            m({ depth: "glow" }, { bait: "glass_larva", glow: !0 }),
            m({ depth: "glow" }, { bait: "glass_larva", glow: !1 }),
            m({ leader: "ghostline" }, { leader: "ghostline" }),
            m({ leader: "sharkskin_trace" }, { leader: "ghostline" }),
            m({ hook: "circle_hook" }, { hook: "circle_hook" }),
            m({ hook: "circle_hook" }, { hook: null }),
          ],
        };
      }, PARTS);
      const allowed = new Set([
        "glowbead_float:vault_cod",
        "glowbead_float:glasseye_zander",
        "ghostline:glassgill_perch",
        "ghostline:prism_dace",
        "sharkskin_trace:shelf_skate",
        "sharkskin_trace:ghost_ratfish",
        "circle_hook:glasseye_zander",
        "circle_hook:lampfin_grayling",
      ]);
      check(
        r.rig > 100 && r.rig < 320 && Object.keys(r.posted).every((k) => allowed.has(k)),
        `Glasswater's practice orders: ${JSON.stringify(r)}`,
      );
      check(
        PARTS.every((p) => Object.keys(r.posted).some((k) => k.startsWith(`${p}:`))),
        `every part posts: ${JSON.stringify(r.posted)}`,
      );
      const WORDS = [
        "Could you bring me a Vault Cod, caught under the Glowbead Float after dark, please?",
        "Could you bring me a Glassgill Perch, caught on the Ghostline, please?",
        "Could you bring me a Shelf Skate, caught on the Sharkskin Trace, please?",
        "Could you bring me a Lampfin Grayling, caught on the Circle Hook, please?",
      ];
      for (const w of WORDS) {
        check(r.texts.includes(w), `"${w}" is not said: ${JSON.stringify(r.texts)}`);
        check(w.split(/\s+/).length <= 25 && !/[;–—×+]/.test(w), `"${w}" breaks the voice`);
      }
      check(
        sameJson(r.matches, [true, false, true, false, true, false]),
        `taken the stated way: ${JSON.stringify(r.matches)}`,
      );
      return `${r.rig} practice orders in 400 refills: ${Object.keys(r.posted).join(", ")}`;
    },
  },

  {
    name: "signs on the water in Glasswater: rises, swirls, nervous water and sighted fish come up by day, at dusk and at night, each made only by a Glasswater fish that bites there and then; in its clear water fish are seen deep and now and then below the raft; by day they show only in shade; and by day the raft's shadow puts line-shy fish off within 5 m",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave(save) {
      for (const id of ["reading_room", "undercroft", "scriveners_desk"])
        for (const list of [
          save.meta.loop.maps.places,
          save.meta.loop.lifted,
          save.meta.loop.places.revealed,
        ])
          list.includes(id) || list.push(id);
    },
    async run(session) {
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await session.closeGuides(3000);
      const r = {};
      for (const phase of ["calm", "dusk", "gloomtide"])
        r[phase] = await session.eval((phase) => {
          const d = window.__gw.debug,
            OURS = new Set(
              window.__gw.data.SPECIES.filter((sp) => sp.zone === "glasswater").map((sp) => sp.id),
            );
          d.setPhase(phase);
          d.fishSeed(1129);
          const out = { forms: {}, makers: {}, sighted: {}, bad: [], n: 0 };
          for (let x = -33; x <= 60; x += 5)
            for (let z = -66; z <= 56; z += 5) {
              const at = d.fishSignPool({ x, z });
              if (!at?.area) continue;
              const s = d.sign(null, { x, z });
              if (s) {
                out.n++;
                const form = `${s.kind}/${s.form}`;
                out.forms[form] = (out.forms[form] || 0) + 1;
                const pre = d.fishSigns().find((f) => f.id === s.id)?.preroll?.speciesId ?? null;
                const live = (s.makers || []).filter((id) => at.pool[id] > 0);
                for (const id of pre ? [pre] : live) out.makers[id] = (out.makers[id] || 0) + 1;
                const notOurs = (s.makers || []).filter((id) => !OURS.has(id));
                if (s.kind !== "gas" && (!live.length || notOurs.length || (pre && !(at.pool[pre] > 0))))
                  out.bad.push({ form, area: at.area, makers: s.makers, pre });
              }
              const f = d.sight(null, { x, z });
              if (f) {
                out.sighted[f.speciesId] = (out.sighted[f.speciesId] || 0) + 1;
                (!OURS.has(f.speciesId) || !(at.pool[f.speciesId] > 0)) &&
                  out.bad.push({ sight: f.speciesId, area: at.area });
              }
              d.sightClear();
            }
          return out;
        }, phase);
      for (const [phase, v] of Object.entries(r))
        check(!v.bad.length, `${phase}: ${JSON.stringify(v.bad.slice(0, 6))}`);
      const has = (phase, ids) => ids.every((id) => r[phase].makers[id] > 0);
      const never = (phase, ids) => ids.every((id) => !r[phase].makers[id] && !r[phase].sighted[id]);
      check(
        has("calm", ["prism_dace", "glassgill_perch", "vault_cod", "mirror_musky"]) &&
          never("calm", [
            "lampfin_grayling",
            "glasseye_zander",
            "ghost_ratfish",
            "moonmane_taimen",
            "crystalback_kaluga",
          ]),
        `by day: ${JSON.stringify(r.calm)}`,
      );
      check(
        has("dusk", ["prism_dace", "lampfin_grayling", "glasseye_zander"]) &&
          never("dusk", ["ghost_ratfish"]),
        `at dusk: ${JSON.stringify(r.dusk)}`,
      );
      check(
        has("gloomtide", ["vault_cod", "glasseye_zander", "ghost_ratfish"]) &&
          never("gloomtide", ["prism_dace", "glassgill_perch", "mirror_musky"]),
        `at night: ${JSON.stringify(r.gloomtide)}`,
      );
      check(
        r.calm.sighted.prism_dace > 0 &&
          r.calm.sighted.glassgill_perch > 0 &&
          r.gloomtide.sighted.glasseye_zander > 0 &&
          !r.calm.sighted.ghost_ratfish &&
          !r.gloomtide.sighted.prism_dace,
        `sighted fish: ${JSON.stringify({ day: r.calm.sighted, night: r.gloomtide.sighted })}`,
      );
      for (const phase of ["calm", "dusk", "gloomtide"])
        check(
          Object.keys(r[phase].forms).length >= 6,
          `${phase}: few kinds of sign: ${JSON.stringify(r[phase].forms)}`,
        );
      // By day a fish is seen only out of the windows' beams: in shade (by a case or a pier, or under a beam's edge)
      // always, in open water now and then (the sighting at a spot, as the game makes one, unforced), never in a beam.
      const shade = await session.eval(() => {
        const g = window.__gw,
          d = g.debug,
          lib = g.world.library(),
          out = { shade: [0, 0], open: [0, 0], beam: [0, 0] };
        d.setPhase("calm");
        g.state.run.phaseTime = 20;
        d.fishSeed(1130);
        for (let x = -33; x <= 33; x += 3)
          for (let z = -66; z <= 56; z += 3) {
            const at = lib.shadeAt(x, z),
              kind = at.beam ? "beam" : at.shade || at.edge ? "shade" : "open",
              f = d.sight(null, { x, z, force: !1 });
            out[kind][0]++;
            f && out[kind][1]++;
            d.sightClear();
          }
        return out;
      });
      const rate = (k) => shade[k][1] / Math.max(1, shade[k][0]);
      check(
        shade.beam[0] > 20 && shade.beam[1] === 0 && rate("shade") > 3 * rate("open") && rate("open") > 0,
        `by day in shade, in open water and in a beam: ${JSON.stringify(shade)}`,
      );
      // Now and then one deep below the raft, as the game spawns them (its clock four times as fast meanwhile).
      const played = await session.eval(async () => {
        const g = window.__gw,
          d = g.debug,
          under = [];
        d.setPhase("calm");
        g.player.teleport({ x: 2, z: -31 }, 0);
        g.bus.on("sign:under", (e) => under.push({ ...e, depth: d.fishSights().at(-1)?.depth ?? null }));
        g.time.timeScale = 4;
        const end = performance.now() + 240_000;
        while (performance.now() < end && under.length < 2) {
          await new Promise((r) => setTimeout(r, 500));
          g.state.run.phaseTime = 20;
        }
        g.time.timeScale = 1;
        return { under, sights: d.fishSights().length };
      });
      check(played.under.length > 0, `none seen below the raft: ${JSON.stringify(played)}`);
      // (in Mossmere and Sporewood no fish is seen in water as deep as 0.45 of the lake's depth)
      check(
        played.under.some((s) => s.depth >= 0.45),
        `none seen deep: ${JSON.stringify(played)}`,
      );
      // The raft's shadow, by the game's own roll at the Stacks on Ice Shrimp: the perch near the raft by day.
      const shadow = await session.eval(() => {
        const g = window.__gw,
          d = g.debug,
          at = d.loop.at("stacks");
        g.player.teleport({ x: at.x, z: at.z }, 0);
        const roll = (light, shadow, bait = "ice_shrimp") => (
          d.setPhase(light), d.fishPoolRoll(1, { place: "stacks", bait, shadow })?.shares ?? {}
        );
        return {
          day: [
            roll("calm", 3).glassgill_perch,
            roll("calm", 7).glassgill_perch,
            roll("calm", null).glassgill_perch,
          ],
          cod: [roll("calm", 3).vault_cod, roll("calm", 7).vault_cod],
          // (at night, on Glass Larvae, which the zander takes)
          night: [
            roll("gloomtide", 3, "glass_larva").glasseye_zander,
            roll("gloomtide", 7, "glass_larva").glasseye_zander,
          ],
        };
      });
      check(
        shadow.day[0] < shadow.day[1] - 0.01 &&
          Math.abs(shadow.day[1] - shadow.day[2]) < 1e-9 &&
          shadow.cod[0] > shadow.cod[1] &&
          shadow.night[0] > 0 &&
          Math.abs(shadow.night[0] - shadow.night[1]) < 1e-9,
        `the raft's shadow: ${JSON.stringify(shadow)}`,
      );
      return `${Object.entries(r)
        .map(
          ([p, v]) =>
            `${p}: ${v.n} signs of ${Object.keys(v.forms).length} kinds, ${Object.keys(v.sighted).length} kinds sighted`,
        )
        .join(
          "; ",
        )}; by day seen at ${Math.round(rate("shade") * 100)}% of shaded spots, ${Math.round(rate("open") * 100)}% of open ones and none of ${shade.beam[0]} in a beam, ${played.under.length} below the raft; the perch near the raft ${(shadow.day[0] * 100).toFixed(0)}% against ${(shadow.day[1] * 100).toFixed(0)}%`;
    },
  },

  {
    name: "rig picture in Glasswater: the tackle screen, the Sheet and Murk's Tackle tab show its Depth (the Cork and the Glowbead Float), Leader (the Plain Knot, the Ghostline and the Sharkskin Trace) and Hook (the Mere and the Circle Hook) with their lines and looks, and cut bait on the hook; at Murk's a part with goods carries its chip",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 600_000,
    editSave(save) {
      withGlassParts(["ghostline", "circle_hook"], {
        depth: "glow",
        leader: "ghostline",
        hook: "circle_hook",
      })(save);
      save.meta.loop.arrivals = {
        ...(save.meta.loop.arrivals || {}),
        shelved: ["ghostline", "circle_hook", "sharkskin_trace"],
      };
    },
    async run(session) {
      await session.toHome();
      const depth = await rigTray(session, "depth");
      await closeTackle(session);
      const leader = await rigTray(session, "leader");
      await closeTackle(session);
      const hook = await rigTray(session, "hook");
      await closeTackle(session);
      check(
        sameJson(depth?.chips, [
          { key: "cork_float", on: false },
          { key: "glowbead_float", on: true },
        ]) &&
          depth.lines.includes(
            "After dark, fish come to its little lit bead, so you get bites more often.",
          ) &&
          depth.lines.includes("By day it is a plain float, just like the cork."),
        `the Depth tray: ${JSON.stringify(depth)}`,
      );
      check(
        sameJson(leader?.chips.map((c) => c.key).sort(), ["ghostline", "plain_knot"]) &&
          leader.chips.find((c) => c.key === "ghostline").on &&
          leader.lines.some((l) => l.startsWith("Line-shy fish can hardly see it")),
        `the Leader tray: ${JSON.stringify(leader)}`,
      );
      check(
        sameJson(hook?.chips.map((c) => c.key).sort(), ["circle_hook", "mere_hook"]) &&
          hook.lines.some((l) => l.startsWith("It sets in the corner of the jaw")),
        `the Hook tray: ${JSON.stringify(hook)}`,
      );
      const screen = await rigScreen(session);
      await closeTackle(session);
      const sheet = await openRigHost(session, "sheet");
      await backToJetty(session);
      const shop = await openRigHost(session, "shop");
      const want = screen.nodes.map((n) => `${n.part}:${n.key}`);
      check(
        want.includes("depth:glowbead_float") &&
          want.includes("leader:ghostline") &&
          want.includes("hook:circle_hook") &&
          sameJson(sheet?.nodes, want) &&
          sameJson(shop?.nodes, want),
        `the tackle screen ${JSON.stringify(want)}, the Sheet ${JSON.stringify(sheet?.nodes)}, Murk's ${JSON.stringify(shop?.nodes)}`,
      );
      const chips = await session.eval(
        (sel) =>
          Object.fromEntries(
            [...document.querySelectorAll(`${sel} .gw-rig-node`)].map((b) => [
              b.dataset.part,
              b.querySelector(".gw-rig-sale")?.textContent ?? null,
            ]),
          ),
        RIG_HOST.shop,
      );
      const tray = await rigHostTray(session, "shop", "leader");
      check(
        chips.leader === "Leader · 1 for sale" &&
          tray?.shop.length === 1 &&
          tray.shop[0].id === "part:sharkskin_trace" &&
          tray.shop[0].price === GLASS_PART_PRICES.sharkskin_trace,
        `at Murk's: ${JSON.stringify({ chips, tray })}`,
      );
      await rigHostBack(session, "shop");
      // On the water, with a Cod's Head in the cooler and on the hook: the picture draws the glowbead, the Ghostline
      // and the head (cut bait keeps only for a trip, so it is fitted out there).
      await backToJetty(session);
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await session.closeGuides(3000);
      await session.eval(() => {
        window.__gw.state.run.bait.cod_head = 1;
        return window.__gw.progression.loop.fit("bait", "cod_head");
      });
      await rigScreen(session);
      const drawn = await session.eval(() => {
        const card = document.querySelector(".gw-rig"),
          has = (sel) => !!card?.querySelector(sel);
        return {
          glow: has(".gw-rig-glowbead") && has(".gw-rig-glowbody"),
          ghost: has(".gw-rig-ghost"),
          cod: has(".gw-rig-codhead"),
          cork: has("ellipse.gw-rig-cork"),
        };
      });
      await closeTackle(session);
      check(drawn.glow && drawn.ghost && drawn.cod && !drawn.cork, `the picture: ${JSON.stringify(drawn)}`);
      return `${want.join(", ")}; ${chips.leader}`;
    },
  },
  {
    name: "Sporewood's film on a first arrival: the tow brings the barge, the film plays in the tow's dark (the neck, the Mother Cap's seedfall, the islet far off and gone) with its three lines in order, a skip at its end hands back to the tow, the barge is home in Sporewood before its first evening, and the next tows there play no film",
    fixture: "legend-sold",
    editSave: (save) => {
      save.meta.loop.maps.lakes.includes("sporewood") || save.meta.loop.maps.lakes.push("sporewood");
    },
    debug: true,
    open: { init: [[VIRTUAL_CLOCK, 15]] },
    timeoutMs: 900_000,
    async run(session, { browser, page }) {
      await session.toHome();
      await recordLakeFilms(session);
      const before = await lakeAfter(session);
      check(before.barge === "mossmere" && !before.films?.sporewood, `before: ${JSON.stringify(before)}`);
      const tow = await towWithFilm(session, "sporewood");
      check(tow.act === "film", `the tow to Sporewood played no film: ${tow.seen}`);
      const due = await session.eval(() => window.__gw.progression.loop.state().films?.sporewood ?? null);
      check(due === "due", `the film is ${due} while it plays`);
      await session.waitFor(
        "the film's last line",
        300_000,
        () => window.__lake.films[0]?.lines.some(([i]) => i === 2) || !!window.__lake.films[0]?.done,
      );
      await session.eval(() => document.querySelector(".gw-intro-skip")?.click());
      await session.waitFor(
        "home in Sporewood",
        120_000,
        () =>
          !!window.__lake.films[0]?.done &&
          window.__gw.flow === "home" &&
          !window.__gw.game.towing?.() &&
          window.__gw.world.getZone?.()?.id === "sporewood",
      );
      const r = await session.eval(() => window.__lake);
      const f = r.films[0];
      const after = await lakeAfter(session);
      check(
        r.films.length === 1 && f.id === "sporewood_seeds",
        `films: ${JSON.stringify(r.films.map((x) => x.id))}`,
      );
      check(
        sameJson(
          f.lines.map(([, t]) => t),
          LAKE_FILM_LINES.sporewood,
        ),
        `its lines: ${JSON.stringify(f.lines)}`,
      );
      check(f.beats.join(" ") === "neck cap islet", `its beats: ${f.beats}`);
      check(f.skip?.mode === "finish" && f.done?.skipped && !f.done.error, `its end: ${JSON.stringify(f)}`);
      check(r.odd.length === 0, `seen in the film: ${r.odd}`);
      check(r.props.seedfall > 0 && r.props.islet > 0, `the film's props shown: ${JSON.stringify(r.props)}`);
      check(
        after.flow === "home" &&
          after.barge === "sporewood" &&
          after.films?.sporewood === "skipped" &&
          after.home.visible &&
          Math.hypot(after.home.x - after.mooring.x, after.home.z - after.mooring.z) < 0.05 &&
          after.evenings?.sporewood === 0,
        `after the film: ${JSON.stringify(after)}`,
      );
      // never again: the sail goes on into Sporewood's first evening; home, back to Mossmere, home again and to
      // Sporewood once more, and a reload at home there
      const evening = async (what) => {
        await session.waitFor(what, 120_000, () => window.__gw.flow === "playing");
        await session.waitUntilFree();
        await session.goHomeAndTally();
      };
      await evening("Sporewood's first evening");
      check(
        (await towWithFilm(session, "mossmere")).act === "home",
        "the tow back to Mossmere played a film",
      );
      await evening("Mossmere's evening");
      check(
        (await towWithFilm(session, "sporewood")).act === "home",
        "the second tow to Sporewood played a film",
      );
      await evening("Sporewood's evening");
      const saved = await session.saved();
      const again = await GameSession.open(browser, { page, save: saved, viewport: VIEWPORT });
      try {
        await again.boot();
        await again.toHome();
        await again.pause(1500);
        const flow = await again.eval(() => ({ flow: window.__gw.flow, film: window.__gw.intro.isActive() }));
        check(flow.flow === "home" && !flow.film, `after a reload: ${JSON.stringify(flow)}`);
        await again.collectGameErrors();
        check(!again.errors.length, `the reload: ${again.errors.join("; ")}`);
      } finally {
        await again.close();
      }
      const films = (await session.eval(() => window.__lake)).films.length;
      check(films === 1, `${films} films played in all`);
      return `${tow.seen}; lines ${f.lines.length}, beats ${f.beats.join(" > ")}, skipped at its end; home in Sporewood; no film on the next tows or a reload`;
    },
  },
  {
    name: "Glasswater's film on a first arrival (the debug path from Sporewood): the doors, the hall, the ledger and the light below, its three lines in order, no Scrivener and no fish shape, a skip in the middle goes home to Glasswater; it never plays again, nor for a save already there",
    fixture: "sporewood-crossed",
    debug: true,
    open: { init: [[VIRTUAL_CLOCK, 15]] },
    timeoutMs: 900_000,
    async run(session, { browser, page }) {
      await session.toHome();
      await recordLakeFilms(session);
      await session.eval(() => window.__gw.debug.loop.glasswater());
      await session.waitFor("Glasswater's film", 30_000, () => window.__gw.flow === "intro");
      // the light below shows in its last beat: let it play to the last line, then skip
      await session.waitFor(
        "the film's last line",
        300_000,
        () => window.__lake.films[0]?.lines.some(([i]) => i === 2) || !!window.__lake.films[0]?.done,
      );
      await session.pause(1500);
      await session.eval(() => document.querySelector(".gw-intro-skip")?.click());
      await session.waitFor(
        "home in Glasswater",
        60_000,
        () => !!window.__lake.films[0]?.done && window.__gw.flow === "home",
      );
      const r = await session.eval(() => window.__lake);
      const f = r.films[0];
      const after = await lakeAfter(session);
      check(
        r.films.length === 1 && f.id === "glasswater_ledger",
        `films: ${JSON.stringify(r.films.map((x) => x.id))}`,
      );
      check(
        sameJson(
          f.lines.map(([, t]) => t),
          LAKE_FILM_LINES.glasswater,
        ),
        `its lines: ${JSON.stringify(f.lines)}`,
      );
      check(f.beats.join(" ") === "doors hall ledger below", `its beats: ${f.beats}`);
      check(f.done?.skipped && !f.done.error, `its end: ${JSON.stringify(f.done)}`);
      check(r.frames > 20 && r.odd.length === 0, `seen in the film (${r.frames} looks): ${r.odd}`);
      check(
        r.props.doors > 0 && r.props.glow > 0 && r.props.hour > 0,
        `the film's props: ${JSON.stringify(r.props)}`,
      );
      check(
        after.flow === "home" && after.zone === "glasswater" && after.films?.glasswater === "skipped",
        `after the film: ${JSON.stringify(after)}`,
      );
      // never again: the debug path again plays nothing
      await session.eval(() => window.__gw.debug.loop.glasswater());
      await session.pause(2000);
      check((await session.eval(() => window.__gw.flow)) === "home", "the film played again");
      // a save already there (the fixture made before the films) never sees it, nor Sporewood's
      for (const name of ["glasswater-crossed", "sporewood-crossed"]) {
        const other = await GameSession.open(browser, {
          page,
          save: JSON.stringify(readFixture(name)),
          viewport: VIEWPORT,
        });
        try {
          await other.boot();
          await other.toHome();
          await other.pause(2000);
          const s = await other.eval(() => ({
            flow: window.__gw.flow,
            film: window.__gw.intro.isActive(),
            films: window.__gw.progression.loop.state().films,
          }));
          check(
            s.flow === "home" && !s.film && !s.films?.glasswater && !s.films?.sporewood,
            `${name}: ${JSON.stringify(s)}`,
          );
        } finally {
          await other.close();
        }
      }
      return `lines ${f.lines.length}, beats ${f.beats.join(" > ")}, ${r.frames} looks with no Scrivener or fish; home in Glasswater; not again, nor for saves already there`;
    },
  },
  // ---- Glasswater's hunt: the lamp that swims (glasswater-plan.md, the hunt's beats 4 to 14; decisions.md,
  // "Glasswater's hunt, its rules, words and flow") --------------------------------------------------------------------
  {
    name: "Glasswater hunt, the tale: told at the tally of Glasswater's own evening 2, never its evening 1, every line Murk's in his box; the notepad then opens by itself, blank under Where, Suspects and Gear; nothing names her; from then the bookcase doors are frosted",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassHunt({ lake: 0 }),
    async run(session) {
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      const first = await session.eval(() => ({
        lake: window.__gw.state.run.lakeEvening,
        evening: window.__gw.state.run.evening,
      }));
      check(first.lake === 1 && first.evening === GWG(1), `the trip's evenings: ${JSON.stringify(first)}`);
      // The Scrivener's lamp is dark on Glasswater's evening 1, even at dusk; the doors are clear.
      await atDusk(session, 3);
      check(
        (await session.eval(() => window.__gw.data.glassDeskLampLit(window.__gw))) === false,
        "the Scrivener's lamp is lit on Glasswater's evening 1",
      );
      const frost0 = await session.eval(() => window.__gw.data.glassFrostNow());
      check(frost0 === 0, `the doors' frost before the tale: ${frost0}`);
      const one = await sporeTally(session);
      check(!one.hunt && !one.pad, `Glasswater's evening 1 tally: ${JSON.stringify(one)}`);
      check((await gwHunt(session)).taleAt === 0, "the tale was told on evening 1");
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await atDusk(session, 3);
      check(
        (await session.eval(() => window.__gw.data.glassDeskLampLit(window.__gw))) === true,
        "the Scrivener's lamp is not lit at dusk on Glasswater's evening 2",
      );
      await atNight(session, 5);
      const two = await sporeTally(session);
      check(
        two.hunt.includes(GW_TALE) && two.hunt.includes(GW_TALE_MURK),
        `the tale on the card: ${two.hunt}`,
      );
      const told = two.murk.filter((m) => m.text === GW_TALE || m.text === GW_TALE_MURK);
      check(
        told.length === 2 && told.every((m) => m.tag === "Murk"),
        `the tale in Murk's box: ${JSON.stringify(two.murk)}`,
      );
      const pad = two.pad;
      check(
        pad && pad.places === 5 && pad.blank === 5 && pad.page === "where",
        `the notepad: ${JSON.stringify(pad)}`,
      );
      check(
        JSON.stringify(pad.pages) === '["Where","Suspects","Gear"]' && pad.next === GW_NEXT_SCRIVENER,
        `its words: ${JSON.stringify(pad)}`,
      );
      const record = await gwHunt(session);
      check(record.taleAt === GWG(2) && record.padDue === false, `the record: ${JSON.stringify(record)}`);
      const shown = JSON.stringify([two.hunt, two.murk, pad]);
      check(!GW_HER_WORDS.test(shown), `her name or kind was shown: ${shown.match(GW_HER_WORDS)}`);
      await session.pause(1500);
      const frost = await session.eval(() => window.__gw.data.glassFrostNow());
      check(frost > 0.3 && frost < 0.5, `the doors' frost after the tale: ${frost}`);
      return `no lamp or tale on Glasswater's evening 1; the tale (two lines, both Murk's), a blank notepad and the doors frosted (${frost}) at its evening 2 tally`;
    },
  },

  {
    name: "Glasswater hunt, old saves: a Glasswater save from before the hunt loads with its hunt record filled in, Mossmere's and Sporewood's as they were, and its next tally tells the tale (it is Glasswater's evening 2)",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session, { fixture }) {
      check(!fixture.meta.loop.hunt?.glasswater, "the fixture already has a Glasswater hunt record");
      await session.toHome();
      const loaded = await gwHunt(session);
      check(
        loaded &&
          loaded.taleAt === 0 &&
          loaded.found === false &&
          loaded.landed === 0 &&
          JSON.stringify(Object.keys(loaded.sketches)) === '["map","taken","lineup","swirl","back"]' &&
          JSON.stringify(Object.keys(loaded.marks)) === '["frost","thorns","teeth","spine","scutes"]' &&
          JSON.stringify(loaded.scenesSeen) === "{}" &&
          loaded.pods === 0 &&
          JSON.stringify(Object.keys(loaded.lessons)) === '["hook","leader","line"]',
        `the record: ${JSON.stringify(loaded)}`,
      );
      const others = await session.eval(() => {
        const h = window.__gw.progression.loop.state().hunt;
        return JSON.parse(JSON.stringify({ moss: h.mossmere, spore: h.sporewood }));
      });
      const want = (lake) => JSON.parse(JSON.stringify(fixture.meta.loop.hunt[lake]));
      for (const [lake, got] of [
        ["mossmere", others.moss],
        ["sporewood", others.spore],
      ])
        for (const [k, v] of Object.entries(want(lake)))
          check(JSON.stringify(got[k]) === JSON.stringify(v), `${lake}'s ${k}: ${JSON.stringify(got[k])}`);
      check(
        JSON.stringify(Object.keys(others.moss.marks)) === '["cuts","holes","ring"]' &&
          JSON.stringify(Object.keys(others.spore.marks)) === '["beak","plates","razor","pads","person"]',
        `the other lakes' marks: ${JSON.stringify([others.moss.marks, others.spore.marks])}`,
      );
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      check(
        (await session.eval(() => window.__gw.state.run.lakeEvening)) === 2,
        "the trip is not Glasswater's evening 2",
      );
      const t = await sporeTally(session);
      check(t.hunt.includes(GW_TALE), `the tale at its next tally: ${t.hunt}`);
      check(t.pad?.blank === 5, `the notepad: ${JSON.stringify(t.pad)}`);
      return "record filled in, Mossmere's and Sporewood's as they were, the tale at the next tally";
    },
  },

  {
    name: "Glasswater hunt, the Scrivener: from Glasswater's evening 2 his green lamp is lit at his desk at dusk and night; within his reach he talks once (four boxes under his name, from his desk, no figure) and draws the open line, sketch 1; then only greets that night; next night one new line, then his greeting; never by day",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassHunt({ lake: 1, record: GW_TALE_TOLD }),
    async run(session) {
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      // By day: no lamp, and he says nothing.
      await session.eval(() => window.__gw.debug.setPhase("calm"));
      await raftAt(session, NEAR_SCRIVENER);
      check((await hearBurr(session, 5000)).length === 0, "the Scrivener spoke by day");
      await raftAt(session, AWAY_FROM_SCRIVENER);
      await atDusk(session, 3);
      check(
        (await session.eval(() => window.__gw.progression.loop.hobHere())) === true &&
          (await session.eval(() => window.__gw.data.glassDeskLampLit(window.__gw))) === true,
        "the Scrivener is not at his desk at dusk on Glasswater's evening 2",
      );
      await session.pause(1200);
      await raftAt(session, NEAR_SCRIVENER);
      const first = await hearBurr(session, 30_000);
      check(
        JSON.stringify(first.map((l) => l.text)) === JSON.stringify(GW_SCRIVENER_FIRST) &&
          first.every((l) => l.tag === "The Scrivener"),
        `his first talk: ${JSON.stringify(first)}`,
      );
      // The stand-in: his box from the desk, his lamp lit, and no figure of him anywhere.
      const desk = await session.eval(() => {
        const g = window.__gw,
          lib = g.world.library();
        let figure = 0;
        g.render.scene.traverse((o) => /scrivener/i.test(o.name || "") && o.visible && figure++);
        return { lamp: lib?.deskLamp?.() ?? null, figure };
      });
      check(desk.lamp > 0.5 && desk.figure === 0, `the desk: ${JSON.stringify(desk)}`);
      let record = await gwHunt(session);
      check(
        record.sketches.map > 0 && record.mapBy === "hob",
        `the open line: ${JSON.stringify(record.sketches)}`,
      );
      // Away and back the same night: his greeting; then nothing more.
      const words0 = await gwWords(session);
      await raftAt(session, AWAY_FROM_SCRIVENER);
      await session.pause(1500);
      await raftAt(session, NEAR_SCRIVENER);
      const greet = await hearBurr(session, 15_000);
      check(
        greet.length === 1 && greet[0].text === words0.hob.greeting,
        `the same night again: ${JSON.stringify(greet)}`,
      );
      await raftAt(session, AWAY_FROM_SCRIVENER);
      await session.pause(1500);
      await raftAt(session, NEAR_SCRIVENER);
      check((await hearBurr(session, 6000)).length === 0, "the Scrivener spoke a third time in one night");
      const t = await sporeTally(session);
      check(
        t.pad?.drawn?.includes("map"),
        `the open line in the notepad at the tally: ${JSON.stringify(t.pad)}`,
      );
      // The next night: one new line, then his greeting.
      const words = await gwWords(session);
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await atDusk(session, 3);
      await raftAt(session, NEAR_SCRIVENER);
      const line = await hearBurr(session, 30_000);
      check(
        line.length === 1 && line[0].text === words.hob.nights.ledger,
        `his night line: ${JSON.stringify(line)}`,
      );
      await raftAt(session, AWAY_FROM_SCRIVENER);
      await session.pause(1500);
      await raftAt(session, NEAR_SCRIVENER);
      const hello = await hearBurr(session, 20_000);
      check(
        hello.length === 1 && hello[0].text === words.hob.greeting,
        `his greeting: ${JSON.stringify(hello)}`,
      );
      record = await gwHunt(session);
      check(
        JSON.stringify(record.hobLines) === '["ledger"]',
        `his lines said: ${JSON.stringify(record.hobLines)}`,
      );
      return "dark by day; four boxes from his desk (no figure) and the open line at dusk; one line the next night, then his greeting";
    },
  },

  {
    name: "Glasswater hunt, the Scrivener missed: after one evening Murk says where his lamp is, after two Murk passes on a copy of the open line; the line-up comes at the tally after that",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassHunt({ lake: 2, record: GW_TALE_TOLD }),
    async run(session) {
      const words = await gwWords(session);
      const said = [];
      for (let k = 0; k < 3; k++) {
        await session.sail({ water: "glasswater", ...SLOW_SAIL });
        const t = await sporeTally(session);
        said.push({ hunt: t.hunt, murk: t.murk.map((m) => m.text), pad: t.pad?.drawn ?? null });
      }
      check(said[0].hunt.includes(words.murk.findHob), `after one evening: ${JSON.stringify(said[0])}`);
      check(
        said[1].hunt.includes(words.murk.mapPassed) && said[1].pad?.includes("map"),
        `after two: ${JSON.stringify(said[1])}`,
      );
      check(
        said[2].hunt.includes(words.murk.lineup) && said[2].pad?.includes("lineup"),
        `the line-up next: ${JSON.stringify(said[2])}`,
      );
      const record = await gwHunt(session);
      check(record.mapBy === "murk" && record.sketches.lineup > 0, `the record: ${JSON.stringify(record)}`);
      return "Murk's nudge, then the copy passed on, then the line-up";
    },
  },

  {
    name: "Glasswater hunt, line-up and frost marks: Murk names the five suspects at the first tally after the open line; each suspect's catch card shows its own mark on glass (thorns, teeth, a spine, scutes) with its line, and its first catch crosses it out with its reason; none before the open line",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassHunt({ lake: 3, record: GW_LEDGER }),
    async run(session) {
      const words = await gwWords(session);
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      // Before the open line is drawn, a suspect's card has no mark.
      const map = await session.eval(() => {
        const r = window.__gw.progression.loop.state().hunt.glasswater,
          m = r.sketches.map;
        return (r.sketches.map = 0), m;
      });
      const bare = await swCatchMark(session, "shelf_skate");
      check(!bare.line && !bare.art, `a skate's card before the open line: ${JSON.stringify(bare)}`);
      await session.eval((m) => (window.__gw.progression.loop.state().hunt.glasswater.sketches.map = m), map);
      const t = await sporeTally(session);
      check(t.hunt.includes(words.murk.lineup), `the line-up's tally: ${t.hunt}`);
      check(t.pad?.drawn?.includes("lineup"), `sketch 3: ${JSON.stringify(t.pad)}`);
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await listenGlass(session);
      const cards = {};
      for (const id of Object.keys(GLASS_SUSPECTS)) cards[id] = await swCatchMark(session, id);
      for (const [id, mark] of Object.entries(GLASS_SUSPECTS))
        check(
          cards[id].mark === mark && cards[id].line === words.marks.own[mark] && cards[id].art,
          `${id}'s card: ${JSON.stringify({ mark: cards[id].mark, line: cards[id].line, art: cards[id].art })}`,
        );
      // An ordinary fish carries no mark.
      const plain = await swCatchMark(session, "vault_cod");
      check(!plain.line, `a cod's card: ${JSON.stringify(plain)}`);
      const record = await gwHunt(session);
      check(
        Object.keys(GLASS_SUSPECTS).every((id) => record.crossed[id] > 0) &&
          ["thorns", "teeth", "spine", "scutes"].every((m) => record.marks[m] > 0) &&
          record.marks.frost === 0,
        `crossed and marks: ${JSON.stringify({ crossed: record.crossed, marks: record.marks })}`,
      );
      // The skate, caught before the line-up was drawn, was crossed out as it was drawn (as the Journal had it); the
      // other four are crossed out on their first catch, each with its reason.
      const toasts = (await swSeen(session)).toasts;
      check(
        Object.keys(GLASS_SUSPECTS)
          .filter((id) => id !== "shelf_skate")
          .every((id) => toasts.includes(words.pad.lineup.fish[id].why)) &&
          record.crossed.shelf_skate === record.sketches.lineup,
        `the reasons: ${JSON.stringify({ toasts, crossed: record.crossed, lineup: record.sketches.lineup })}`,
      );
      return `five cards with their marks on glass (${Object.values(GLASS_SUSPECTS).join(", ")}), five crossed out with their reasons; none before the open line`;
    },
  },

  {
    name: "Glasswater hunt, frosted shards: in her time under the last chandelier a cast sometimes brings up a shard of bookcase glass frosted fine, with its lines; the first marks her frost in the strip; none before the open line, far off or outside her time",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassHunt({ lake: 3, record: GW_LINEUP }),
    async run(session) {
      const words = await gwWords(session);
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await listenGlass(session);
      // The test the cast makes (crackedPodHere): within 10 m of the point under her chandelier in her time only, and
      // only with the open line.
      const here = await session.eval(async () => {
        const g = window.__gw,
          D = g.data,
          run = g.state.run,
          loop = g.progression.loop.state(),
          at = D.herWaterAt("glasswater", run.evening),
          test = (dx) => D.crackedPodHere(loop, run, at.x + dx, at.z);
        g.debug.setPhase("gloomtide");
        run.phaseTime = 70;
        const inTime = { near: test(4), edge: test(9.5), far: test(11) };
        run.phaseTime = 40;
        const before = test(4);
        g.debug.setPhase("calm");
        const day = test(4);
        g.debug.setPhase("gloomtide");
        run.phaseTime = 70;
        const map = loop.hunt.glasswater.sketches.map;
        loop.hunt.glasswater.sketches.map = 0;
        const noMap = test(4);
        loop.hunt.glasswater.sketches.map = map;
        return { inTime, before, day, noMap };
      });
      check(
        here.inTime.near && here.inTime.edge && !here.inTime.far && !here.before && !here.day && !here.noMap,
        `where and when a shard can come up: ${JSON.stringify(here)}`,
      );
      // Real casts by her chandelier in her time (the raft 9 m off, beyond where the light rises): some bring up a
      // shard, the line comes back, and the first has its lines.
      await atDimming(session, 70);
      const at = await raftByHer(session, 9);
      let pods = 0,
        casts = 0;
      for (; casts < 30 && pods < 2; casts++) {
        await lineIn(session);
        await atDimming(session, 70 + casts * 2);
        const cast = await session.eval((a) => {
          const g = window.__gw,
            p = g.player.position;
          g.player.teleport({ x: p.x, z: p.z }, Math.atan2(-(a.x - p.x), -(a.z - p.z)));
          return g.debug.castAt(a.x + 1.5, (a.z + p.z) / 2, 0.6);
        }, at);
        check(
          cast,
          `cast ${casts} was refused: ${JSON.stringify(await session.eval(() => window.__gw.fishing.state))}`,
        );
        await session
          .waitFor(
            "a shard or the line waiting on",
            20_000,
            (n) => {
              const f = window.__gw.debug.fishing();
              return (
                window.__sw.pods.length > n ||
                (f?.state === "waiting" && !f.podDue) ||
                (!!f && f.state !== "waiting" && f.state !== "casting")
              );
            },
            pods,
          )
          .catch(() => {});
        pods = (await swSeen(session)).pods.length;
      }
      await lineIn(session);
      const seen = await swSeen(session);
      check(
        seen.pods.length >= 1 && seen.pods[0].first === true,
        `shards in ${casts} casts: ${JSON.stringify(seen.pods)}`,
      );
      check(
        seen.toasts.includes(words.marks.pod) &&
          seen.toasts.includes(words.marks.frost) &&
          seen.toasts.filter((t) => t === DRAWN).length === 1,
        `the shard's lines: ${JSON.stringify(seen.toasts)}`,
      );
      check(!GW_HER_WORDS.test(seen.toasts.join(" ")), "a line named her");
      const record = await gwHunt(session);
      check(
        record.marks.frost > 0 && record.pods === seen.pods.length && record.found === false,
        `the record: ${JSON.stringify({ marks: record.marks, pods: record.pods, found: record.found })}`,
      );
      const t = await sporeTally(session);
      check(
        t.pad?.drawn?.includes("lineup"),
        `the frost in the strip at the tally: ${JSON.stringify(t.pad)}`,
      );
      return `${seen.pods.length} shard(s) in ${casts} casts, its two lines, the frost in the strip`;
    },
  },

  {
    name: "Glasswater hunt, pale motes: in her time once the open line is drawn, every 20 to 30 s a faint light sets off 10 to 14 m from the last chandelier and drifts up and in to it, with the right word for where it is when within 25 m; none by day, before the open line or before her time",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 600_000,
    editSave: withGlassHunt({ lake: 3, record: GW_LINEUP }),
    async run(session) {
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await listenGlass(session);
      const words = await gwWords(session);
      const evening = await session.eval(() => window.__gw.state.run.evening);
      // Before her time (the chandeliers still going out): none.
      await atDimming(session, 21, { evening });
      for (let tau = 24; tau <= 58; tau += 4) await atDimming(session, tau);
      check((await swSeen(session)).rafts.length === 0, "motes before her time");
      // 14 m off: near enough to see them, too far for the light to rise. Two minutes of her time in steps.
      const at = await raftByHer(session, 14);
      for (let tau = 62; tau <= 182; tau += 4) await atDimming(session, tau);
      let seen = await swSeen(session);
      const motes = seen.rafts;
      check(motes.length >= 4 && motes.length <= 7, `${motes.length} motes in two minutes`);
      for (const r of motes) {
        const d = Math.hypot(r.x - at.x, r.z - at.z);
        check(
          d >= 9.9 && d <= 14.1 && r.mote && Math.hypot(r.mote.tx - at.x, r.mote.tz - at.z) < 0.01 && !r.raft,
          `a mote: ${JSON.stringify(r)} (${d.toFixed(1)} m out)`,
        );
        check(r.word && r.word === r.expect, `a mote's word: ${r.word}, its bearing ${r.expect}`);
      }
      const said = seen.toasts.filter((t) => /faint light/.test(t));
      check(
        said.length === motes.length &&
          said.every(
            (t, i) =>
              t ===
              (motes[i].word === "close"
                ? words.water.boilClose
                : words.water.boil.replace("{where}", words.water.where[motes[i].word])),
          ),
        `their words: ${JSON.stringify(said)}`,
      );
      // Far off: they still come, with no word.
      await session.eval(
        (a) => window.__gw.player.teleport({ x: a.x + 24, z: a.z > 10 ? a.z - 30 : a.z + 30 }, 0),
        at,
      );
      const before = motes.length;
      for (let tau = 186; tau <= 238; tau += 4) await atDimming(session, tau);
      seen = await swSeen(session);
      const far = seen.rafts.slice(before);
      check(far.length >= 1 && far.every((r) => !r.word), `far off: ${JSON.stringify(far)}`);
      // On another evening her chandelier is another, and the motes go to it.
      const next = evening + 1;
      const other = await session.eval((e) => window.__gw.data.herWaterAt("glasswater", e), next);
      check(other.id !== at.id, `the same chandelier two evenings running: ${at.id}`);
      await atDimming(session, 61, { evening: next });
      for (let tau = 64; tau <= 100; tau += 4) await atDimming(session, tau);
      seen = await swSeen(session);
      const there = seen.rafts.slice(before + far.length);
      check(
        there.length >= 1 && there.every((r) => Math.hypot(r.mote.tx - other.x, r.mote.tz - other.z) < 0.01),
        `the next evening's motes: ${JSON.stringify(there)} to ${JSON.stringify(other)}`,
      );
      // Before the open line: none.
      await session.eval(() => (window.__gw.progression.loop.state().hunt.glasswater.sketches.map = 0));
      const n = seen.rafts.length;
      await atDimming(session, 61, { evening: next + 1 });
      for (let tau = 64; tau <= 124; tau += 4) await atDimming(session, tau);
      check((await swSeen(session)).rafts.length === n, "motes before the open line");
      return `${motes.length} motes in two minutes from 10 to 14 m out, each drifting in to ${at.id} with the right word; none far off by word, before her time or before the open line; the next evening's to ${other.id}`;
    },
  },

  {
    name: "Glasswater hunt, the light rises: the first time the raft is within 6 m of the last chandelier in her time once the open line is drawn, a pale light rises under the raft and goes down: sketch 2, its lines, the light's scene (light and motes, no shape of a fish), and the six chandeliers on the chart; Murk's word at the tally",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassHunt({ lake: 3, record: GW_LINEUP }),
    async run(session) {
      const words = await gwWords(session);
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await listenGlass(session);
      // Under it by day, before her time and from 8 m: nothing.
      await session.eval(() => window.__gw.debug.setPhase("calm"));
      await raftByHer(session, 2);
      await session.pause(1500);
      await atDimming(session, 45);
      await session.pause(1500);
      await raftByHer(session, 8);
      await atDimming(session, 70);
      await session.pause(1500);
      check(
        (await gwHunt(session)).found === false,
        "her water was found by day, before her time or from 8 m",
      );
      // Within 6 m in her time: the light rises.
      await raftByHer(session, 4);
      await session.waitFor("the light to rise", 30_000, () => window.__sw.found.length > 0);
      await session.waitFor("the light's scene to start", 60_000, () =>
        window.__sw.scene.some((s) => s.startsWith("light:start")),
      );
      const during = await session.eval(() => {
        const g = window.__gw;
        let parts = 0;
        g.render.scene.traverse((o) => o.name === "huntScene:light" && o.visible && parts++);
        return { parts, cinematic: g.cinematic === true };
      });
      const shapes = await fishShapesShown(session);
      await session.waitFor("the light's scene to end", 120_000, () =>
        window.__sw.scene.some((s) => s.startsWith("light:end")),
      );
      check(
        during.parts === 1 && during.cinematic && !shapes.length,
        `the scene: ${JSON.stringify({ during, shapes })}`,
      );
      const seen = await swSeen(session);
      const record = await gwHunt(session);
      check(
        record.found && record.foundBy === "rise" && record.sketches.taken > 0 && record.scenesSeen.light > 0,
        `the record: ${JSON.stringify(record)}`,
      );
      check(
        seen.scene[0] === "light:start" && !seen.scene.some((s) => s.includes(":plain")),
        `the scene: ${JSON.stringify(seen.scene)}`,
      );
      check(
        seen.toasts.includes(words.water.rise) &&
          seen.toasts.includes(DRAWN) &&
          seen.toasts.includes(words.scenes.light.after),
        `the lines: ${JSON.stringify(seen.toasts)}`,
      );
      check(!GW_HER_WORDS.test(seen.toasts.join(" ")), "a line named her");
      const chart = await session.eval(() =>
        window.__gw.data.chartEddiesOf(window.__gw.progression.loop.state()),
      );
      check(
        chart.glasswater?.length === 6 &&
          chart.glasswater.every((c) => c[2] === "chandelier") &&
          !chart.sporewood,
        `the chart's chandeliers: ${JSON.stringify(chart)}`,
      );
      // Once only.
      await raftByHer(session, 20);
      await session.pause(1000);
      await raftByHer(session, 2);
      await session.pause(2500);
      check((await swSeen(session)).found.length === 1, "the light rose twice");
      const t = await sporeTally(session);
      check(t.hunt.includes(words.murk.found), `Murk's word on the find: ${t.hunt}`);
      check(t.pad?.drawn?.includes("taken"), `sketch 2 at the tally: ${JSON.stringify(t.pad)}`);
      return "it rose once at 4 m in her time, as light and motes only; six chandeliers on the chart; Murk's word";
    },
  },

  {
    name: "Glasswater hunt, the pass: it plays once, at the first Dimming after the night the light rose, 6 s after the last chandelier goes out; never on the night it rose; the clock stands, one press skips it, its line shows once, and it is light and motes with no shape of a fish; on later nights a splash marks her chandelier instead",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassHunt({ lake: 4, record: GW_RISEN }),
    async run(session) {
      const words = await gwWords(session);
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await listenGlass(session);
      // The night it rose (by the record): none.
      await atDimming(session, 21, { evening: GW_RISEN.foundEvening });
      await atDimming(session, 80);
      await session.pause(2000);
      check(
        !(await swSeen(session)).scene.some((s) => s.startsWith("pass")),
        "the pass on the night it rose",
      );
      // A later night: it waits until 6 s after the last chandelier goes out, then plays.
      const evening = (await session.eval(() => window.__gw.state.run.evening)) + 1;
      await atDimming(session, 21, { evening });
      await atDimming(session, 62);
      await session.pause(1500);
      check(!(await swSeen(session)).scene.length, "it played before 66 s");
      await atDimming(session, 67);
      await session.waitFor("the pass to start", 60_000, () =>
        window.__sw.scene.some((s) => s.startsWith("pass:start")),
      );
      const clock = await session.eval(() => window.__gw.state.run.phaseTime);
      await session.pause(1500);
      const shapes = await fishShapesShown(session);
      const parts = await session.eval(() => {
        let n = 0;
        window.__gw.render.scene.traverse((o) => o.name === "huntScene:pass" && o.visible && n++);
        return n;
      });
      check(
        Math.abs((await session.eval(() => window.__gw.state.run.phaseTime)) - clock) < 0.05,
        "the clock ran while the pass played",
      );
      check(parts === 1 && !shapes.length, `the pass's pieces: ${parts}, shapes ${JSON.stringify(shapes)}`);
      // One press skips it.
      await session.page.keyboard.press("Enter");
      await session.waitFor("the pass to end", 30_000, () =>
        window.__sw.scene.some((s) => s.startsWith("pass:end")),
      );
      let seen = await swSeen(session);
      check(
        seen.toasts.filter((t) => t === words.scenes.pass.after).length === 1 &&
          (await gwHunt(session)).scenesSeen.pass === evening &&
          !seen.scene.some((s) => s.includes(":plain")),
        `the pass: ${JSON.stringify(seen)}`,
      );
      // The next night: a splash at her chandelier as the first one goes out, and no scene.
      await atDimming(session, 19.5, { evening: evening + 1 });
      await atDimming(session, 21);
      await atDimming(session, 70);
      await session.pause(1500);
      seen = await swSeen(session);
      check(
        seen.scene.filter((s) => s.startsWith("pass:start")).length === 1 && seen.scene.includes("mark"),
        `the next night: ${JSON.stringify(seen.scene)}`,
      );
      return "not the night it rose; once at 66 s, clock still, light and motes only, skipped with its line; then a splash";
    },
  },

  {
    name: "Glasswater hunt, her refusal and her take: under her chandelier in her time she noses any bait but cut bait, cut bait under the Cork Float and a lure, each with its line once a night and no try; the first draws sketch 4; cut bait under the Glowbead Float takes about 1 in 3, only once the Circle Hook and the Sharkskin Trace are shelved or owned; three tries a night",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassHunt({ lake: 4, record: GW_RISEN, ...GW_TAKE_PARTS }),
    async run(session) {
      const words = await gwWords(session);
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await listenGlass(session);
      const ev = await session.eval(() => window.__gw.state.run.evening);
      await atDimming(session, 21, { evening: ev });
      await atDimming(session, 90);
      const at = await raftByHer(session, 9);
      const cast = (bait, u, depth = "glow", off = 2) =>
        session.eval(
          ([bait, u, depth, at, off]) => {
            const g = window.__gw;
            Object.assign(g.state.run.bait, { fresh_strip: 3, cod_head: 3, glass_larva: 10 });
            g.progression.loop.state().fitted.depth = depth;
            return g.debug.fishHerCast({ bait, u, at: { x: at.x + off, z: at.z } });
          },
          [bait, u, depth, at, off],
        );
      // Out of her water (8 m off): she does not answer.
      check((await cast("fresh_strip", 0.01, "glow", 8)) === null, "she answered 8 m from her chandelier");
      const larva = await cast("glass_larva", 0.1),
        cork = await cast("fresh_strip", 0.1, "float"),
        lure = await session.eval(
          ([at]) => {
            const g = window.__gw;
            g.state.run.lure = "glass_chip";
            const a = g.debug.fishHerCast({ bait: "fresh_strip", u: 0.1, at: { x: at.x + 2, z: at.z } });
            g.state.run.lure = null;
            return a;
          },
          [at],
        );
      check(
        larva.part === "bait" && larva.said === words.refusal.drawn && !larva.tried,
        `Glass Larvae: ${JSON.stringify(larva)}`,
      );
      check(
        cork.part === "depth" && cork.said === words.refusal.floatLive && !cork.tried,
        `cut bait under the cork: ${JSON.stringify(cork)}`,
      );
      check(
        lure.part === "lure" && lure.said === words.refusal.lure && !lure.tried,
        `a lure: ${JSON.stringify(lure)}`,
      );
      let record = await gwHunt(session);
      check(
        record.sketches.swirl > 0 && record.swirlKind === "left" && record.swirlRig.bait === "glass_larva",
        `sketch 4: ${JSON.stringify({ k: record.swirlKind, rig: record.swirlRig, s: record.sketches })}`,
      );
      // Then the part's own line, once a night: the same again says it, and a third time nothing.
      const again = await cast("glass_larva", 0.1),
        third0 = await cast("glass_larva", 0.1);
      check(
        again.part === "bait" &&
          again.said === words.refusal.bait.replace("{your}", "your larvae") &&
          !third0.said,
        `the bait's line once: ${JSON.stringify([again, third0])}`,
      );
      // Her take: cut bait under the Glowbead Float, rolled under 1 in 3 (a Fresh Strip or a Cod's Head).
      const take = await cast("fresh_strip", 0.2);
      check(take.take === true && take.tried && take.tries === 1, `a take: ${JSON.stringify(take)}`);
      const miss = await cast("cod_head", 0.5);
      check(!miss.take && miss.tried && miss.tries === 2 && !miss.part, `a miss: ${JSON.stringify(miss)}`);
      const head = await cast("cod_head", 0.3);
      check(
        head.take === true && head.tries === 3 && head.open === false,
        `three tries close her time: ${JSON.stringify(head)}`,
      );
      // Her chance, by the game's rule.
      const chance = await session.eval(() => {
        const D = window.__gw.data,
          sp = D.SPECIES_BY_ID.lanterneye_sleeper;
        const c = (bait, onLead, lure = null) =>
          D.legendBaitChance(sp, { bait, onLead, lure, water: "glasswater" });
        return {
          strip: c("fresh_strip", true),
          head: c("cod_head", true),
          cork: c("fresh_strip", false),
          larva: c("glass_larva", true),
          lure: c("fresh_strip", true, "glass_chip"),
        };
      });
      check(
        Math.abs(chance.strip - 1 / 3) < 1e-9 &&
          Math.abs(chance.head - 1 / 3) < 1e-9 &&
          chance.cork === 0 &&
          chance.larva === 0 &&
          chance.lure === 0,
        `her chance: ${JSON.stringify(chance)}`,
      );
      // The gate: with the Sharkskin Trace neither shelved nor owned, a right rig is no bite and no try.
      await atDimming(session, 21, { evening: ev + 1 });
      await atDimming(session, 90);
      const at2 = await raftByHer(session, 9);
      await session.eval(() => {
        const L = window.__gw.progression.loop.state();
        L.parts = L.parts.filter((id) => id !== "sharkskin_trace");
        L.arrivals.shelved = L.arrivals.shelved.filter((id) => id !== "sharkskin_trace");
        L.fitted.leader = "plain_knot";
      });
      const gated = await session.eval(
        ([at]) => {
          const g = window.__gw;
          g.state.run.bait.fresh_strip = 3;
          return g.debug.fishHerCast({ bait: "fresh_strip", u: 0.1, at: { x: at.x + 2, z: at.z } });
        },
        [at2],
      );
      check(gated.part === "gate" && !gated.take && !gated.said, `the gate: ${JSON.stringify(gated)}`);
      return `refusals of Glass Larvae, cut bait under the cork and a lure, with sketch 4 "${words.pad.swirl.left.replace("{bait}", "the larvae")}"; takes on a Fresh Strip and a Cod's Head under 1 in 3; three tries; the gate`;
    },
  },

  {
    name: "Glasswater hunt, her losses: the Mere Hook spat out early, the Plain Knot (and the Ghostline) worn through halfway, a weak line parted at the end; each named, taught, notched and drawn into sketch 5, with no wound; on the Circle Hook, Sharkskin Trace and Frostsilk a lost fight says everything held",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassHunt({
      lake: 6,
      record: { ...GW_RISEN, sketches: { ...GW_RISEN.sketches, swirl: GWG(5) }, swirlKind: "left" },
      parts: ["circle_hook", "sharkskin_trace", "ghostline"],
      shelved: ["circle_hook", "sharkskin_trace", "ghostline"],
      line: 1,
    }),
    async run(session) {
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      const away = await session.eval(() => window.__gw.data.TEXT_LOOP.legendAway.lanterneye_sleeper);
      const lose = async (hook, leader) => {
        await gwFit(session, hook, leader);
        const r = await hookAndPlayOut(session, "lanterneye_sleeper", null);
        await session.pause(1500);
        return { reason: r.escape?.legendLossReason ?? null, text: r.escape?.legendLossText ?? null, p: r.p };
      };
      const hook = await lose("mere_hook", "plain_knot");
      const leader = await lose("circle_hook", "plain_knot");
      const ghost = await lose("circle_hook", "ghostline");
      const line = await lose("circle_hook", "sharkskin_trace");
      check(
        hook.reason === "hook" && hook.text === away.hook && hook.p === 0,
        `the hook: ${JSON.stringify(hook)}`,
      );
      check(
        leader.reason === "leader" && leader.text === away.leader && leader.p === 0,
        `the knot: ${JSON.stringify(leader)}`,
      );
      check(ghost.reason === "leader" && ghost.p === 0, `the Ghostline: ${JSON.stringify(ghost)}`);
      check(
        line.reason === "line" && line.text === away.line && line.p === 0,
        `the line: ${JSON.stringify(line)}`,
      );
      const record = await gwHunt(session);
      check(
        JSON.stringify(record.back) === '["hook","leader","line"]' &&
          record.lessons.hook &&
          record.lessons.leader &&
          record.lessons.line &&
          record.sketches.back > 0,
        `taught and drawn: ${JSON.stringify({ back: record.back, lessons: record.lessons })}`,
      );
      const marks = await session.eval(() =>
        JSON.parse(JSON.stringify(window.__gw.progression.loop.state().rigMarks)),
      );
      check(
        ["hook:mere_hook", "leader:plain_knot", "leader:ghostline"].every((k) => marks.notch.includes(k)),
        `the rig picture's notches: ${JSON.stringify(marks)}`,
      );
      const wounds = await session.eval(() => window.__gw.state.meta.legendWounds?.lanterneye_sleeper ?? 0);
      check(wounds === 0, `a part's loss wounded her: ${wounds}`);
      // On the Frostsilk every part holds: a lost fight is the dice, and wounds her.
      await session.eval(() => (window.__gw.progression.loop.state().tackle.line = 2));
      await gwFit(session, "circle_hook", "sharkskin_trace");
      const held = await hookAndPlayOut(session, "lanterneye_sleeper", "lose");
      check(
        held.escape?.legendLossReason === "fight" &&
          String(held.escape?.legendLossText).startsWith(away.fight),
        `on the right rig: ${JSON.stringify(held.escape)}`,
      );
      const parts = await session.eval(() => {
        const D = window.__gw.data;
        const at = (line) =>
          D.catchParts(
            "lanterneye_sleeper",
            "legend",
            { hold: { rod: 6, line, reel: 6 } },
            { strike: "clean" },
          );
        return { gut: at(3), frost: at(7) };
      });
      check(
        parts.gut.landingBlockedBy === "line" && parts.frost.p > 0 && !parts.frost.landingBlockedBy,
        `the line rule: ${JSON.stringify(parts)}`,
      );
      return `spat out, worn through (the knot and the Ghostline), parted, each drawn; on the right rig "${away.fight}"; Glass-Gut blocked, Frostsilk ${parts.frost.p.toFixed(3)}`;
    },
  },

  {
    name: "Glasswater hunt, her landing roll is fair: on the right gear each fight's outcome is its own roll against its chance (the fight's, the Odds page's), a percentage at most the legends' 0.5; on the wrong gear the chance is 0; her fight shows only the line and the water",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassHunt({
      lake: 6,
      record: { ...GW_RISEN, sketches: { ...GW_RISEN.sketches, swirl: GWG(5) }, swirlKind: "left" },
      ...GW_TAKE_PARTS,
      line: 2,
    }),
    async run(session) {
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await gwFit(session, "circle_hook", "sharkskin_trace");
      const fights = [];
      for (let k = 0; k < 4; k++) {
        const hooked = await session.eval(() => {
          const g = window.__gw;
          g.debug.fishOutcome(null);
          const ok = g.debug.fishHook("lanterneye_sleeper");
          const f = g.debug.fishing();
          return { ok, outcome: f.outcome, roll: f.roll, chance: f.chance, p: g.debug.fishChance() };
        });
        check(hooked.ok, `could not hook her: ${JSON.stringify(hooked)}`);
        // Partway in: nothing of her shape on the water.
        await session.eval(() => window.__gw.debug.fishPlayTo(0.4));
        await session.pause(600);
        const shapes = await fishShapesShown(session);
        await session.eval(() => window.__gw.debug.fishPlayTo(0.995));
        let end = null;
        for (const by = Date.now() + 150_000; Date.now() < by && !end; ) {
          end = await session.eval(() => {
            const g = window.__gw,
              f = g.debug.fishing();
            const card = [...document.querySelectorAll("button")].some(
              (b) => /Let go/.test(b.textContent) && b.getBoundingClientRect().width > 0,
            );
            return card ? "land" : f.state === "idle" || f.state === "waiting" ? "lose" : null;
          });
          end || (await session.clickButton(/^Got it$/), await session.pause(400));
        }
        end === "land" && (await session.clickButton(/^\d?Let go\b/), await session.pause(1200));
        await session.closeGuides(4000);
        fights.push({ ...hooked, end, shapes });
      }
      for (const f of fights) {
        check(
          f.chance === f.p &&
            f.chance > 0 &&
            f.chance <= 0.5 &&
            f.outcome === (f.roll < f.chance ? "land" : "lose"),
          `a fight's roll: ${JSON.stringify(f)}`,
        );
        check(f.end === f.outcome, `a fight ended otherwise than its roll: ${JSON.stringify(f)}`);
        check(!f.shapes.length, `her shape was shown: ${JSON.stringify(f.shapes)}`);
      }
      // The Odds page's number is the fight's own, before any landing (her growth counts landings).
      const odds = await session.eval(() => {
        const D = window.__gw.data;
        return {
          starter: D.catchParts(
            "lanterneye_sleeper",
            "legend",
            { hold: { rod: 0, line: 7, reel: 0 } },
            { strike: "struck" },
          ).p,
          best: D.catchParts(
            "lanterneye_sleeper",
            "legend",
            { hold: { rod: 6, line: 7, reel: 6 } },
            { strike: "clean" },
          ).p,
        };
      });
      // On the wrong gear: always lost, at 0.
      await gwFit(session, "mere_hook", "sharkskin_trace");
      const wrong = await session.eval(() => {
        const g = window.__gw;
        g.debug.fishOutcome(null);
        g.debug.fishHook("lanterneye_sleeper");
        return { chance: g.debug.fishing().chance, outcome: g.debug.fishing().outcome };
      });
      await session.eval(() => window.__gw.debug.fishPlayTo(0.995));
      await session.pause(4000);
      check(wrong.chance === 0 && wrong.outcome === "lose", `the wrong gear: ${JSON.stringify(wrong)}`);
      return `${fights.map((f) => `${f.roll.toFixed(2)} against ${f.chance.toFixed(3)}: ${f.outcome}`).join("; ")}; the Frostsilk lands her at ${odds.starter.toFixed(2)} on the starter rod and reel, ${odds.best.toFixed(2)} on the best; 0 on the Mere Hook`;
    },
  },

  {
    name: "Glasswater hunt, the ending: landed, she gets the measuring card as the Lanterneye Sleeper with the Journal's \"?\" for her picture and one Let go; the tally puts 1,050 into Glasswater's purse with Murk's line first, then the Twelfth Lamp, then his word that a fourth water opens when there is one; no chart is laid; the lamp is lit on the raft; the notepad is solved and the Scrivener closes the line",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassHunt({
      lake: 7,
      record: { ...GW_RISEN, sketches: { ...GW_RISEN.sketches, swirl: GWG(5) }, swirlKind: "left" },
      ...GW_TAKE_PARTS,
      line: 2,
    }),
    async run(session) {
      const words = await gwWords(session);
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await listenGlass(session);
      const before = await session.eval(() => {
        const L = window.__gw.progression.loop.state();
        return {
          clams: L.clams,
          lakes: L.maps.lakes.slice(),
          kits: JSON.parse(
            JSON.stringify({ m: L.kits?.mossmere?.clams ?? null, s: L.kits?.sporewood?.clams ?? null }),
          ),
          shipped: window.__gw.data.LOOP.shipped ?? null,
          growth: window.__gw.data.legendGrowthLandings(window.__gw.state.meta, "lanterneye_sleeper"),
        };
      });
      await gwFit(session, "circle_hook", "sharkskin_trace");
      const r = await hookAndPlayOut(session, "lanterneye_sleeper", "land");
      check(r.landed === "lanterneye_sleeper", `not landed: ${JSON.stringify(r)}`);
      const card = await session.eval(() => ({
        name: document.querySelector(".gw-catch-name")?.textContent ?? "",
        words: [...document.querySelectorAll(".gw-cc-measured-words p")].map((p) => p.textContent),
        keep: !!document.querySelector(".gw-cc-keep"),
        mote: !!document.querySelector('.gw-cc-art canvas[data-undrawn="unknown"]'),
        letGo: [...document.querySelectorAll("button")].filter(
          (b) => /Let go/.test(b.textContent) && b.getBoundingClientRect().width > 0,
        ).length,
      }));
      const shapes = await fishShapesShown(session);
      check(
        /Lanterneye Sleeper/.test(card.name) &&
          JSON.stringify(card.words) === JSON.stringify(words.ending.measured) &&
          !card.keep &&
          card.mote &&
          card.letGo === 1 &&
          !shapes.length,
        `the measuring card: ${JSON.stringify({ card, shapes })}`,
      );
      await session.clickButton(/^\d?Let go\b/);
      await session.pause(1500);
      check((await swSeen(session)).toasts.includes(words.ending.release), "the release line");
      const t = await sporeTally(session);
      const pages = t.murk.map((m) => m.text);
      const iLanded = pages.indexOf(words.ending.murk.landed),
        iLamp = pages.indexOf(words.ending.murk.lamp),
        iNext = pages.indexOf(words.ending.murk.next);
      check(
        iLanded >= 0 && iLamp > iLanded && iNext > iLamp,
        `Murk's pages in order: ${JSON.stringify(pages)}`,
      );
      check(
        t.trip?.bounty === GW_BOUNTY &&
          t.trip.gift === "twelfth_lamp" &&
          t.gift.includes(words.ending.lamp.name),
        `the tally: ${JSON.stringify(t.trip)} ${t.gift}`,
      );
      await session.pause(1500);
      const after = await session.eval(() => {
        const g = window.__gw,
          L = g.progression.loop.state();
        let lamp = null;
        g.render.scene.traverse((o) => o.name === "relic:twelfthLamp" && (lamp = o.visible));
        return {
          clams: L.clams,
          relics: L.relics.slice(),
          lakes: L.maps.lakes.slice(),
          kits: { m: L.kits?.mossmere?.clams ?? null, s: L.kits?.sporewood?.clams ?? null },
          landed: L.hunt.glasswater.landed,
          bounty: L.hunt.glasswater.bountyPaid,
          next: g.progression.loop.notepad("glasswater")?.next ?? null,
          growth: g.data.legendGrowthLandings(g.state.meta, "lanterneye_sleeper"),
          lamp,
          shipped: g.data.LOOP.shipped ?? null,
        };
      });
      check(
        after.clams >= before.clams + GW_BOUNTY &&
          after.relics.includes("twelfth_lamp") &&
          after.landed > 0 &&
          after.bounty &&
          JSON.stringify(after.kits) === JSON.stringify(before.kits),
        `after the tally: ${JSON.stringify({ before, after })}`,
      );
      check(
        JSON.stringify(after.lakes) === JSON.stringify(before.lakes),
        `a chart was laid: ${JSON.stringify(after.lakes)}`,
      );
      check(
        after.shipped === before.shipped,
        `Glasswater's lock changed: ${before.shipped} to ${after.shipped}`,
      );
      check(after.next === "solved", `the notepad's foot: ${after.next}`);
      check(after.growth === 1 && before.growth === 0, `her landings: ${before.growth} then ${after.growth}`);
      check(after.lamp === true, `the Twelfth Lamp on the raft: ${after.lamp}`);
      // The Scrivener closes her line: at his desk after the landing.
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      check(
        (await session.eval(() => {
          let lamp = null;
          window.__gw.render.scene.traverse((o) => o.name === "relic:twelfthLamp" && (lamp = o.visible));
          return lamp;
        })) === true,
        "the Twelfth Lamp is not on the raft on the next trip",
      );
      await raftAt(session, AWAY_FROM_SCRIVENER);
      await atDusk(session, 3);
      await session.pause(1200);
      await raftAt(session, NEAR_SCRIVENER);
      const closed = await hearBurr(session, 30_000);
      check(
        closed.map((l) => l.text).includes(words.hob.after.landed),
        `the Scrivener after the landing: ${JSON.stringify(closed)}`,
      );
      // Paid once: the next tally pays nothing more.
      const again = await sporeTally(session);
      check(
        !again.trip?.bounty && !again.murk.some((m) => m.text === words.ending.murk.landed),
        `paid twice: ${JSON.stringify(again.trip)}`,
      );
      return `measured as the Lanterneye Sleeper (the Journal's "?" for her picture); ${GW_BOUNTY} and the Twelfth Lamp after Murk's line; "${words.ending.murk.next}"; no chart; the Scrivener closes the line; her landings ${after.growth}`;
    },
  },

  {
    name: "Glasswater hunt, the Twelfth Lamp: once it is yours, a lure is struck 1.2 times as often after dark, in any lake, never by day or at dusk; with no lamp nothing changes",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 600_000,
    async run(session) {
      await session.toHome();
      const r = await session.eval(() => {
        const g = window.__gw,
          D = g.data,
          meta = g.state.meta,
          none = ["calm", "dusk", "gloomtide"].map((p) => D.lureNightMult(meta, p));
        meta.loop.relics = [...meta.loop.relics, "twelfth_lamp"];
        const lit = ["calm", "dusk", "gloomtide"].map((p) => D.lureNightMult(meta, p));
        const relic = D.LOOP.relics.twelfth_lamp;
        meta.loop.relics = meta.loop.relics.filter((id) => id !== "twelfth_lamp");
        return { none, lit, relic: JSON.parse(JSON.stringify(relic)) };
      });
      check(
        JSON.stringify(r.none) === "[1,1,1]" &&
          JSON.stringify(r.lit) === "[1,1,1.2]" &&
          r.relic.stat.nightLureBite === 1.2,
        `the lamp's lure strikes: ${JSON.stringify(r)}`,
      );
      return `none: ${r.none.join(", ")}; with the lamp (day, dusk, night): ${r.lit.join(", ")}`;
    },
  },

  {
    name: "Glasswater hunt, she stays hidden: before she is landed every screen at home shows nothing of her name or kind, Murk's shelf sells nothing of hers, and the Deep Stair's pool never glimmers for her; landed, her Journal page and the Giants tab show the Journal's \"?\" where her picture will go",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 900_000,
    editSave: withGlassHunt({
      lake: 7,
      record: { ...GW_RISEN, sketches: { ...GW_RISEN.sketches, swirl: GWG(5) }, swirlKind: "left" },
      ...GW_TAKE_PARTS,
      line: 2,
    }),
    async run(session) {
      await session.toHome();
      let seen = 0;
      await visitEveryScreen(session, async (where) => {
        seen++;
        const text = await session.eval(() => document.body.innerText);
        const hit = text.match(GW_HER_WORDS);
        check(!hit, `${where} shows "${hit?.[0]}"`);
      });
      const shelf = await session.eval(() =>
        window.__gw.progression.loop
          .shelf()
          .tabs.flatMap((t) => t.items.map((i) => ({ id: i.id, fish: i.fish ?? null }))),
      );
      check(!shelf.some((i) => i.fish === "lanterneye_sleeper"), `Murk's shelf: ${JSON.stringify(shelf)}`);
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await atDimming(session, 90);
      await raftByHer(session, 9);
      await session.pause(1200);
      const pool = await session.eval(() => window.__gw.fishing.legendPool ?? null);
      check(!pool, `the legend pool glimmers: ${JSON.stringify(pool)}`);
      await gwFit(session, "circle_hook", "sharkskin_trace");
      const r = await hookAndPlayOut(session, "lanterneye_sleeper", "land");
      check(r.landed === "lanterneye_sleeper", `not landed: ${JSON.stringify(r)}`);
      await session.clickButton(/^\d?Let go\b/);
      await session.pause(1200);
      await session.closeGuides(4000);
      await sporeTally(session);
      await session.eval(() => window.__gw.ui.openJournal({ tab: "giants" }));
      await session.pause(1000);
      const giants = {
        ...(await screenContents(session)),
        motes: await session.eval(() => document.querySelectorAll('canvas[data-undrawn="unknown"]').length),
      };
      await session.eval(() => window.__gw.ui.openJournal({ sel: "lanterneye_sleeper" }));
      await session.waitFor("her journal page", 10_000, () => !!document.querySelector(".gw-jr-detail h3"));
      const page = await session.eval(() => ({
        text: document.querySelector(".gw-jr-detail")?.innerText ?? "",
        motes: document.querySelectorAll(".gw-jr-detail .gw-guide-unknown").length,
        drawn: document.querySelectorAll(".gw-jr-detail .gw-jr-art canvas").length,
      }));
      await backToJetty(session);
      check(
        giants.fish.includes("lanterneye_sleeper") &&
          /Lanterneye Sleeper/i.test(giants.text) &&
          giants.motes >= 1,
        `the Giants tab: ${JSON.stringify({ fish: giants.fish, motes: giants.motes })}`,
      );
      check(
        /Lanterneye Sleeper/i.test(page.text) && page.motes >= 1 && page.drawn === 0,
        `her page: ${JSON.stringify({ motes: page.motes, drawn: page.drawn, text: page.text.slice(0, 120) })}`,
      );
      return `${seen} screens with nothing of hers; no glimmer at her pool; landed, the Journal's "?" on the Giants tab and her page`;
    },
  },

  {
    name: "Glasswater hunt, a full scripted run: from a save that has only Murk's two gifts, each beat in order on its own evening and clock: the tale, the Scrivener's open line, the line-up, a frosted shard and the pale motes in her time, the light rising, the pass at the next Dimming, her refusal, three losses on the plain parts and a weak line, the parts bought as they come, and her landing on cut bait under the Glowbead Float, then the ending",
    fixture: "glasswater-crossed",
    debug: true,
    timeoutMs: 1_800_000,
    editSave: withGlassParts([], { depth: "glow" }),
    async run(session) {
      const words = await gwWords(session);
      const log = [];
      const now = () =>
        session.eval(() => {
          const r = window.__gw.state.run;
          return {
            lake: r?.lakeEvening ?? null,
            evening: r?.evening ?? null,
            phase: r?.phase ?? null,
            t: r?.phaseTime ?? null,
          };
        });
      const note = async (beat, extra = {}) => log.push({ beat, ...(await now()), ...extra });
      const tally = async (beat) => {
        const t = await sporeTally(session);
        log.push({
          beat,
          lake: null,
          ...t.trip,
          hunt: t.hunt,
          drawn: t.pad?.drawn ?? null,
          gift: t.trip?.gift ?? null,
        });
        return t;
      };
      const shelved = () => session.eval(() => window.__gw.progression.loop.state().arrivals.shelved.slice());
      // Glasswater's evening 2: the Dimming; the tale at its tally.
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await atDimming(session, 21);
      await atDimming(session, 61);
      check((await atDimming(session, 62)).open === true, "her time is not open on evening 2");
      let t = await tally("tale");
      check(t.hunt.includes(GW_TALE), `the tale: ${t.hunt}`);
      // Evening 3: the Scrivener at dusk, then the line-up at its tally (kept away from her chandelier in her time).
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await raftAt(session, AWAY_FROM_SCRIVENER);
      await atDusk(session, 3);
      await session.pause(1200);
      await raftAt(session, NEAR_SCRIVENER);
      const met = await hearBurr(session, 30_000);
      check(
        met.length === 4 && met.every((l) => l.tag === "The Scrivener"),
        `the Scrivener: ${JSON.stringify(met)}`,
      );
      await note("ledger");
      await raftAt(session, AWAY_FROM_SCRIVENER);
      t = await tally("lineup");
      check(
        t.hunt.includes(words.murk.lineup) && t.pad?.drawn?.includes("lineup"),
        `the line-up: ${JSON.stringify(t.pad)}`,
      );
      // Evening 4: in her time, motes from 14 m off, then casts 9 m off for a shard, then under her chandelier.
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await listenGlass(session);
      await atDimming(session, 21);
      const at = await raftByHer(session, 14);
      for (let tau = 61; tau <= 109 && !(await swSeen(session)).rafts.length; tau += 4)
        await atDimming(session, tau);
      const mote = (await swSeen(session)).rafts[0];
      check(
        mote && mote.mote.tx === at.x && mote.mote.tz === at.z && mote.word === mote.expect,
        `a mote: ${JSON.stringify(mote)}`,
      );
      await note("motes", { word: mote.word });
      await raftByHer(session, 9);
      for (let casts = 0, tau = 112; casts < 30 && !(await swSeen(session)).pods.length; casts++, tau += 2) {
        await lineIn(session);
        await atDimming(session, tau);
        await session.eval((a) => {
          const g = window.__gw,
            p = g.player.position;
          g.player.teleport({ x: p.x, z: p.z }, Math.atan2(-(a.x - p.x), -(a.z - p.z)));
          return g.debug.castAt(a.x + 1.5, (a.z + p.z) / 2, 0.6);
        }, at);
        await session
          .waitFor("a shard or the line on", 20_000, () => {
            const f = window.__gw.debug.fishing();
            return (
              window.__sw.pods.length > 0 ||
              (f?.state === "waiting" && !f.podDue) ||
              (!!f && f.state !== "waiting" && f.state !== "casting")
            );
          })
          .catch(() => {});
      }
      await lineIn(session);
      check((await swSeen(session)).pods.length >= 1, "no shard came up in thirty casts");
      await note("shard");
      await raftByHer(session, 3);
      await session.waitFor("the light to rise", 30_000, () => window.__sw.found.length > 0);
      await note("rise");
      await session.waitFor("the light's scene to end", 120_000, () =>
        window.__sw.scene.some((s) => s.startsWith("light:end")),
      );
      t = await tally("found");
      check(t.hunt.includes(words.murk.found), `Murk's word: ${t.hunt}`);
      // Evening 5: the pass, her refusal, cut bait from the cooler, and her first take, lost on the Mere Hook.
      const buy = (ids) =>
        session.eval((ids) => {
          const loop = window.__gw.progression.loop;
          window.__gw.debug.loop.giveClams(3000);
          return ids.map((id) => [id, loop.buy(id)?.ok === true]);
        }, ids);
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await listenGlass(session);
      await atDimming(session, 21);
      await atDimming(session, 67);
      await session.waitFor("the pass", 60_000, () =>
        window.__sw.scene.some((s) => s.startsWith("pass:start")),
      );
      await note("pass");
      await session.waitFor("the pass to end", 60_000, () =>
        window.__sw.scene.some((s) => s.startsWith("pass:end")),
      );
      const card = await catchCard(session, "vault_cod", 0);
      check(card, "no catch card for the cod");
      check(await session.clickButton(/^Cut for bait/), "no Cut for bait");
      await session.pause(900);
      await session.closeGuides(4000);
      const cut = await session.eval(() => window.__gw.state.run.bait.cod_head ?? 0);
      check(cut === 1, `the cooler's Cod's Head: ${cut}`);
      await atDimming(session, 80);
      await raftByHer(session, 9);
      // (her water tonight, read again for each cast: it moves each evening)
      const herCast = (bait, u) =>
        session.eval(
          ([bait, u]) => {
            const g = window.__gw,
              at = g.data.herWaterAt("glasswater", g.state.run.evening);
            return g.debug.fishHerCast({ bait, u, at: { x: at.x + 2, z: at.z } });
          },
          [bait, u],
        );
      const refused = await herCast("glass_larva", 0.1);
      check(
        refused?.part === "bait" && refused.said === words.refusal.drawn,
        `her refusal: ${JSON.stringify(refused)}`,
      );
      await note("refusal");
      const parts = await shelved();
      check(
        parts.includes("circle_hook") && parts.includes("sharkskin_trace"),
        `on Murk's shelf by evening 5: ${parts}`,
      );
      const losses = [];
      const takeAndFight = async (beat, outcome = null) => {
        const take = await herCast("cod_head", 0.1);

        check(
          take?.take === true,
          `${beat}: no take: ${JSON.stringify(take)} ${JSON.stringify(
            await session.eval(() => {
              const g = window.__gw,
                run = g.state.run,
                f = g.debug.fishing();
              return {
                open: g.data.herTimeOpen(run),
                mid: run.midnight,
                t: run.phaseTime,
                phase: run.phase,
                state: f.state,
                errors: (g.errors || []).slice(-4),
              };
            }),
          )}`,
        );
        await note(`take:${beat}`);
        const r = await hookAndPlayOut(session, "lanterneye_sleeper", outcome);
        await note(beat, { reason: r.escape?.legendLossReason ?? (r.landed ? "landed" : null) });
        return r;
      };
      losses.push(await takeAndFight("loss"));
      t = await tally("tally5");
      // Evening 6: the Circle Hook bought and fitted; the knot is worn through.
      check((await buy(["part:circle_hook"]))[0][1], "could not buy the Circle Hook");
      await gwFit(session, "circle_hook", "plain_knot");
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await session.eval(() => (window.__gw.state.run.bait.cod_head = 1));
      await atDimming(session, 21);
      await atDimming(session, 80);
      await raftByHer(session, 9);
      losses.push(await takeAndFight("loss"));
      t = await tally("tally6");
      // Evening 7: the Sharkskin Trace and Glass-Gut; the line parts.
      check(
        (await buy(["part:sharkskin_trace", "line:1"])).every(([, ok]) => ok),
        "could not buy the trace and Glass-Gut",
      );
      await gwFit(session, "circle_hook", "sharkskin_trace");
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await session.eval(() => (window.__gw.state.run.bait.cod_head = 1));
      await atDimming(session, 21);
      await atDimming(session, 80);
      await raftByHer(session, 9);
      losses.push(await takeAndFight("loss"));
      t = await tally("tally7");
      // Evening 8: the Frostsilk; she is landed, measured and let go.
      check((await buy(["line:2"]))[0][1], "could not buy the Frostsilk");
      await session.sail({ water: "glasswater", ...SLOW_SAIL });
      await session.eval(() => (window.__gw.state.run.bait.cod_head = 1));
      await atDimming(session, 21);
      await atDimming(session, 80);
      await raftByHer(session, 9);
      const landed = await takeAndFight("landing", "land");
      check(landed.landed === "lanterneye_sleeper", `not landed: ${JSON.stringify(landed)}`);
      await session.clickButton(/^\d?Let go\b/);
      await session.pause(1200);
      t = await tally("ending");
      check(
        t.trip?.bounty === GW_BOUNTY && t.trip.gift === "twelfth_lamp",
        `the ending: ${JSON.stringify(t.trip)}`,
      );
      const reasons = losses.map((r) => r.escape?.legendLossReason);
      check(JSON.stringify(reasons) === '["hook","leader","line"]', `the losses: ${JSON.stringify(reasons)}`);
      // The order and the clocks: each beat on its own Glasswater evening, the water's beats in her time (60 to 240
      // s into the night), the pass 6 s after the last chandelier.
      const on = (beat) => log.find((e) => e.beat === beat);
      const inHerTime = (e) => e.phase === "gloomtide" && e.t >= 60 && e.t <= 240;
      check(
        on("ledger").lake === 3 && on("ledger").phase === "dusk",
        `the open line: ${JSON.stringify(on("ledger"))}`,
      );
      check(
        ["motes", "shard", "rise"].every((b) => on(b).lake === 4 && inHerTime(on(b))),
        `evening 4: ${JSON.stringify(["motes", "shard", "rise"].map(on))}`,
      );
      check(
        on("pass").lake === 5 && on("pass").t >= 66 && on("pass").t < 70,
        `the pass: ${JSON.stringify(on("pass"))}`,
      );
      check(
        on("refusal").lake === 5 && inHerTime(on("refusal")),
        `the refusal: ${JSON.stringify(on("refusal"))}`,
      );
      const lakes = log.filter((e) => e.beat === "loss" || e.beat === "landing").map((e) => e.lake);
      check(JSON.stringify(lakes) === "[5,6,7,8]", `her fights' evenings: ${lakes}`);
      const record = await gwHunt(session);
      check(
        Object.values(record.sketches).every((v) => v > 0) && record.landed > 0 && record.bountyPaid,
        `the notepad at the end: ${JSON.stringify(record.sketches)}`,
      );
      return `tale (evening 2), open line (3, dusk), line-up (3), motes (${on("motes").word}), shard and the light rising (4, in her time), the pass (5, at ${on("pass").t.toFixed(1)} s), refusal (5), lost to the hook (5), the knot (6), the line (7), landed (8); ${GW_BOUNTY} and the Twelfth Lamp`;
    },
  },
];

// ---- Sporewood's finds (wo.finds.items), as many as Mossmere's, by its mix and its roll ---------------------------
// Sporewood's eleven new finds, its six old ones, and Mossmere's seventeen in the Journal's order.
const SPORE_NEW_FINDS = [
  "shop_bell",
  "glasshouse_pane",
  "cap_log",
  "show_rosette",
  "husk_whirligig",
  "cap_baskets",
  "bean_cane",
  "drill_wheel",
  "graft_twine",
  "plant_tag",
  "night_notebook",
];
const SPORE_OLD_FINDS = [
  "seed_jar",
  "skep_lid",
  "gardeners_trowel",
  "cloche_handle",
  "seedkeeper_casket",
  "pond_notebook",
];
const MOSSMERE_FINDS = [
  "tin_spoon",
  "door_ring",
  "salt_lens",
  "two_headed_coin",
  "toll_purse",
  "buoy_bell",
  "gate_glass",
  "moat_bollard",
  "rod_tassel",
  "toll_vane",
  "lily_boxes",
  "lamp_pole",
  "belfry_winch",
  "ferry_thread",
  "guard_button",
  "veil_notebook",
  "lily_notebook",
];
// The finds Sporewood draws on the barge (its parts, its cap baskets and its six tackle finds).
const SPORE_BARGE_FINDS = [
  "shop_bell",
  "glasshouse_pane",
  "cap_log",
  "cap_baskets",
  "bean_cane",
  "drill_wheel",
  "graft_twine",
  "plant_tag",
  "night_notebook",
  "pond_notebook",
];
// Mossmere's snag roll with nothing found, as it was before Sporewood's finds were built (loop.findShares).
const MOSSMERE_SNAG_SHARES = {
  tin_spoon: 0.019518,
  door_ring: 0.010482,
  salt_lens: 0.12,
  two_headed_coin: 0.04,
  toll_purse: 0.01,
  buoy_bell: 0.053333,
  gate_glass: 0.053333,
  moat_bollard: 0.053333,
  rod_tassel: 0.053333,
  toll_vane: 0.053333,
  lily_boxes: 0.053333,
  lamp_pole: 0.08,
  belfry_winch: 0.08,
  ferry_thread: 0.08,
  guard_button: 0.08,
  veil_notebook: 0.08,
  lily_notebook: 0.08,
};
// Each new find's name, its line and (tackle) what it does (src/game.js: Ca.finds.items).
const SPORE_FIND_WORDS = {
  shop_bell: ["Seed-Shop Bell", "It rang each time someone came in for seeds."],
  glasshouse_pane: ["Glasshouse Pane", "It roofed a glasshouse once. The light still comes through."],
  cap_log: ["Cap Log", "Caps still grow on it. The gardeners baked them into cake."],
  show_rosette: ["Garden-Show Rosette", "It won first prize for the biggest marrow."],
  husk_whirligig: ["Husk Whirligig", "It spun over the seed beds to keep the birds off."],
  cap_baskets: ["Hanging Cap Baskets", "Small caps still grow in the moss. They glow after dark."],
  bean_cane: [
    "Bean-Row Cane",
    "It held up the beans for fifty summers.",
    "It casts far, and gives you more time to strike.",
  ],
  drill_wheel: [
    "Seed-Drill Wheel",
    "It turned in a seed drill, one seed at a time.",
    "Fights end sooner on it.",
  ],
  graft_twine: [
    "Grafting Twine",
    "Gardeners tied their grafts with it. It never rots.",
    "Fish find your bait sooner on it.",
  ],
  plant_tag: [
    "Copper Plant Tag",
    "It named a rose once. Someone drilled a hole in it.",
    "Shy fish take it best, but never a giant.",
  ],
  night_notebook: [
    "The Night Gardener's Notebook",
    "Its owner tended the beds by lamp light, and fished after.",
    "It has notes on catfish.",
  ],
};
// What the found tackle says it does in the Journal (lostTackleLines).
const SPORE_TACKLE_LINES = {
  bean_cane: ["It casts 24 m.", "It gives you more time to strike."],
  drill_wheel: ["Fights take 0.7 times as long."],
  graft_twine: ["Fish bite 25% sooner.", "Lands up to Trophy."],
  night_notebook: ["Cindertail Catfish bite more often.", "Downcast Catfish bite more often."],
};
// Murk's Sporewood lines at its first tally with each kind of find (Ca.murk.at.sporewood).
const MURK_SPORE_FIND_LINES = {
  treasure:
    "The gardens sank with all their things still in them. Bring me anything you find, and I'll buy it.",
  part: "That's some old garden stuff. I'll fit it to your barge for you by morning.",
  jackpot: "That's a whole store of seeds, and it's worth a fortune now. I'll pay you well for it.",
  tackle: "The gardeners fished here too, and they dropped things over the side. It's yours to use now.",
};
// The Copper Plant Tag's grade for each fish in each lake: shy fish (wary or delicate on its leaders) 3, any other
// that takes some lure 1, and giants, legends and fish that take no lure 0.
const PLANT_TAG_GRADES = {
  sporewood: {
    3: ["netcloud_fry", "falsesmile_barb", "hushcap_koi"],
    1: [
      "capshell_crayfish",
      "sporebelly_puffer",
      "plumgill_perch",
      "cindertail_catfish",
      "velvet_ray",
      "lostsea_mackerel",
      "downcast_catfish",
      "mildew_angler",
      "nightbloom_carp",
      "razorpane_piranha",
      "candlefin_koi",
    ],
    0: ["harpstring_eel", "festival_puffer", "threadling_eel", "sleepspore_jelly", "seedfall_silver_dollar"],
  },
  mossmere: {
    3: [
      "dusk_minnow",
      "likely_chub",
      "lampsipper",
      "milkeye_perch",
      "kissmark_trout",
      "rosefleck_trout",
      "rainglass_darter",
    ],
    1: ["mossback_perch", "overbold_bass", "candlefin_koi", "reedjaw_pike", "nightbloom_carp"],
    0: [
      "thousandcast_pike",
      "hullkiss_lamprey",
      "gloam_eel",
      "belled_matriarch",
      "gutter_crayfish",
      "rustfin_sucker",
    ],
  },
};
// Any Sporewood fish, for the strike that brings a forced find up (the find, not the fish, is on the hook).
const SPORE_STRIKE_FISH = "netcloud_fry";
// Brings up the find `id` on a real cast where the raft is: a cast, the forced snag, the strike and its card (its
// name, and what it does or its line), then Keep. Returns { find, name, text }.
async function snagAndKeep(session, id) {
  const card = await session.eval(
    async ([id, fish]) => {
      const g = window.__gw,
        d = g.debug,
        sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
        guide = () => document.querySelector(".gw-m-guide .gw-guide-ok")?.click();
      g.fishing.reelInQuiet?.();
      for (let i = 0; i < 40 && g.fishing.state !== "idle"; i++) await sleep(250);
      g.player.teleport({ x: 20, z: 30 }, 0);
      d.setPhase("calm");
      d.castAt(20, 22, 0.6);
      for (let i = 0; i < 400 && g.fishing.state !== "waiting"; i++) await sleep(25);
      if (!d.finds.force(id)) return { err: "the snag was refused", state: g.fishing.state };
      // struck as hookAndPlayOut strikes (a find on the hook is a certain catch), and played to its end
      if (!d.fishHook(fish)) return { err: "no strike", state: g.fishing.state };
      d.fishPlayTo(0.995);
      for (let i = 0; i < 1200; i++) {
        const el = document.querySelector('[data-loop="find"]');
        if (el)
          return {
            find: el.dataset.find,
            name: el.querySelector(".gw-fd-name")?.textContent.trim(),
            text: el.querySelector(".gw-fd-does, .gw-fd-line")?.textContent.trim(),
          };
        guide();
        await sleep(100);
      }
      return { err: "no card", state: g.fishing.state };
    },
    [id, SPORE_STRIKE_FISH],
  );
  check(!card.err, `${id}: ${JSON.stringify(card)}`);
  await session.eval(() => window.__gw.debug.finds.keep());
  await session.pause(800);
  await session.closeGuides(4000);
  return card;
}

// The local kinds, their base fish and homes, as in wo.localKinds.
const LOCAL_BASES = {
  stone_minnow: "dusk_minnow",
  archshade_minnow: "dusk_minnow",
  mirror_carp: "weeping_carp",
  buoy_rudd: "lampsipper",
};
const LOCAL_HOMES = {
  stones: "stone_minnow",
  under_the_span: "archshade_minnow",
  lily_maze: "mirror_carp",
  buoy_lights: "buoy_rudd",
};
const LOCAL_LORE = {
  stone_minnow:
    "It is a small olive minnow with dark blotches along its side and a copper belly. It lives over the stones in the shallows.",
};
// tools/fixtures/bite-sequence-homes.json writes each bite as one letter: its place in the fixture's `kinds`.
const SEQUENCE_LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
// Where the shares are read: [name, spot, light, bait, the local kind expected there or null].
const LOCAL_SHARE_SPOTS = [
  ["stones by day", { x: -48, z: 18 }, "calm", "mireworm", "stone_minnow"],
  ["Under the Span at night", { place: "under_the_span" }, "gloomtide", "mireworm", "archshade_minnow"],
  ["the Lily Maze at dusk", { place: "lily_maze" }, "dusk", "lumen_moss", "mirror_carp"],
  // On the Buoy Lights themselves: by day they are open water (a drop-off), no home.
  [
    "the Buoy Lights at night",
    { place: "buoy_lights", x: -48, z: -2 },
    "gloomtide",
    "feather_fly",
    "buoy_rudd",
  ],
  ["the Buoy Lights by day", { place: "buoy_lights", x: -48, z: -2 }, "calm", "feather_fly", null],
  ["her water at night", { place: "bell_pool" }, "gloomtide", "feather_fly", null],
  ["deep water at night", { x: -24, z: -10 }, "gloomtide", "lumen_moss", null],
];

// Sporewood's local kinds (wo.localKinds): each one's base fish, name and Journal line.
const SPORE_LOCAL_BASES = {
  lantern_fry: "netcloud_fry",
  gillstring_barb: "falsesmile_barb",
  dewshell_crayfish: "capshell_crayfish",
  cupwell_catfish: "downcast_catfish",
};
const SPORE_LOCAL_NAMES = {
  lantern_fry: "Lantern Fry",
  gillstring_barb: "Gillstring Barb",
  dewshell_crayfish: "Dewshell Crayfish",
  cupwell_catfish: "Cupwell Catfish",
};
const SPORE_LOCAL_WHERE = {
  lantern_fry: "Only in the Veilwater, at night.",
  gillstring_barb: "Only at the Gill Harp.",
  dewshell_crayfish: "Only in the Lullaby.",
  cupwell_catfish: "Only in the Mother's Cup.",
};
// Where the shares are read: [name, spot, light, bait, the local kind expected there or null].
const SPORE_LOCAL_SPOTS = [
  ["the Veilwater at night", { place: "veilwater", x: -86, z: 42 }, "gloomtide", "spore_cake", "lantern_fry"],
  // By day the Veilwater is open water, no home.
  ["the Veilwater by day", { x: -86, z: 42 }, "calm", "spore_cake", null],
  ["the Gill Harp by day", { place: "gill_harp" }, "calm", "spore_cake", "gillstring_barb"],
  ["the Lullaby at night", { place: "lullaby" }, "gloomtide", "spore_cake", "dewshell_crayfish"],
  ["the Mother's Cup at dusk", { place: "mothers_cup" }, "dusk", "spore_cake", "cupwell_catfish"],
  ["open water by day", { x: 20, z: 30 }, "calm", "spore_cake", null],
  ["the spore drift at dusk", { x: 38, z: 8 }, "dusk", "spore_cake", null],
];
// Each one's home, light and bait for the seeded roll until it bites.
const SPORE_LOCAL_ROLL = {
  lantern_fry: ["veilwater", "gloomtide", "spore_cake"],
  gillstring_barb: ["gill_harp", "calm", "spore_cake"],
  dewshell_crayfish: ["lullaby", "calm", "spore_cake"],
  cupwell_catfish: ["mothers_cup", "calm", "spore_cake"],
};
// The Seedfall Silver Dollar (wo.seedfallGuest): its card's line and its Journal line once caught.
const DOLLAR = "seedfall_silver_dollar";
const DOLLAR_LINE = "Its teeth look like a person's.";
const DOLLAR_WHERE = "Only at the seedfall, along the spore drift and at its eddy.";
// The Pond-Keeper's Notebook's lines, and the Candlefin Koi's own record as Mossmere has always had it.
const KOI_NOTEBOOK_LINES = ["Candlefin Koi bite among the lily rafts by day and at dusk."];
const KOI_MOSSMERE_RECORD = { zone: "mossmere", guestOf: null, depth: [0, 1] };
// Sporewood's third visitor, Glasswater's Glassgill Perch at the Drowned Greenhouse: its own record (Glasswater's,
// as the Koi's stays Mossmere's), its Journal lines, Murk's line at its first sale; and Root Keel III's shelf price.
const PERCH = "glassgill_perch";
const PERCH_RECORD = { zone: "glasswater", guestOf: null, visitor: null, rarity: "common" };
const PERCH_WHERE = "Only in the Drowned Greenhouse, by day.";
const PERCH_LORE =
  "It is a perch you can nearly see through, bones and all. Its gill covers are as clear as glass, so its red gills show.";
const MURK_PERCH = "That's a Glasswater perch, from the old glass. They hide in there by day.";
const ROOT_KEEL_III = 6500; // Mossmere's Keel III (6,000) at its own multiplier in Sporewood's economy.prices, 1.08
// Sporewood's economy (wo.waters.sporewood.economy): each Sporewood shelf item and its Mossmere counterpart ("crown":
// Mossmere's price for a crown water's map, as its Bell Pool is found, never sold); and a Sporewood fish's sale
// against the same fish's Mossmere value: Sporewood's tier (12) at its fish factor (0.4), against Mossmere's tier (7).
const SPORE_COUNTERPARTS = [
  ...["rod", "line", "reel"].flatMap((s) => [1, 2].map((k) => [`${s}:${k}`, `${s}:${k}`])),
  ...[4, 5, 6, 7].map((n) => [`hold:${n}`, `hold:${n}`]),
  ...["oars:1", "oars:2", "keel:1", "keel:2", "keel:3", "lantern:1", "lantern:2"].map((id) => [id, id]),
  ["lure:spore_moth", "lure:feather_fly"],
  ["lure:ember_minnow", "lure:glimmer_spoon"],
  ["lure:root_jig", "lure:bone_jig"],
  ["lure:sporelamp_fly", "lure:bell_spinner"],
  ["part:burl_hook", "part:turnback_hook"],
  ["part:brass_trace", "part:pike_wire"],
  ["part:mossthread_snood", "part:chafe_gut"],
  ["tin:spore_cake", "tin:mireworm"],
  ["tin:amber_larvae", "tin:lumen_moss"],
  ["place:veilwater", "place:buoy_lights"],
  ["place:mothers_cup", "crown"],
];
const SPORE_FISH_VS_MOSSMERE = (12 * 0.4) / 7;
// Glasswater's economy (wo.waters.glasswater.economy, its groundwork): each Glasswater shelf item and its Mossmere
// counterpart ("crown": Mossmere's price for a crown water's map), at Glasswater's scale, 1.2, its rig parts among
// them. Sporewood's ending line, which says Glasswater is not charted.
const GLASS_COUNTERPARTS = [
  ...["rod", "line", "reel"].flatMap((s) => [1, 2].map((k) => [`${s}:${k}`, `${s}:${k}`])),
  ...[4, 5, 6, 7].map((n) => [`hold:${n}`, `hold:${n}`]),
  ...["oars:1", "oars:2", "keel:1", "keel:2", "keel:3", "lantern:1", "lantern:2"].map((id) => [id, id]),
  ["lure:frost_fly", "lure:feather_fly"],
  ["lure:prism_spoon", "lure:glimmer_spoon"],
  ["lure:ledger_jig", "lure:bone_jig"],
  ["lure:mirror_shard", "lure:bell_spinner"],
  ["tin:glass_larva", "tin:mireworm"],
  ["tin:ice_shrimp", "tin:lumen_moss"],
  ["place:undercroft", "place:buoy_lights"],
  ["place:reading_room", "crown"],
  // its rig parts (its light step): the Circle Hook as the Turnback Hook, the Ghostline as Chafe Gut, the Sharkskin
  // Trace as Pike Wire
  ["part:circle_hook", "part:turnback_hook"],
  ["part:ghostline", "part:chafe_gut"],
  ["part:sharkskin_trace", "part:pike_wire"],
];
// Every price Murk's shelf asks in Glasswater and in Mossmere, each part's steps in turn (each level owned in turn,
// every lake part shelved, no lure or part owned), with the kit put back as it was; Glasswater's economy; the
// counterparts Mossmere's shelf never offers (its creels stop at 6, its Keel III waits for a fourth water and its
// Bell Pool is found, never sold), at the cost factor; a treasure find of each grade in each lake (Glasswater has
// none yet, so each is one of its grade there); and Mossmere's bounty.
async function glassPriceLadders(session) {
  await glassFreePlaces(session);
  const ladder = () =>
    session.eval(() => {
      const g = window.__gw,
        loop = g.progression.loop,
        st = loop.state(),
        L = g.data.LOOP,
        keep = JSON.stringify({
          tackle: st.tackle,
          raft: st.raft,
          holdSlots: st.holdSlots,
          lures: st.lures,
          parts: st.parts,
          arrivals: st.arrivals ?? null,
        }),
        out = {};
      const read = () => {
        for (const t of loop.shelf().tabs)
          for (const i of t.items || [])
            if (!i.bought && i.price != null && !(i.id in out)) out[i.id] = i.price;
      };
      st.arrivals ||= {};
      st.arrivals.shelved = Object.keys(L.rig.parts).filter((id) => L.rig.parts[id].price > 0);
      st.lures = st.lures.filter((id) => L.lures[id]?.start);
      st.parts = st.parts.filter((id) => !(L.rig.parts[id]?.price > 0));
      read();
      for (const slot of ["rod", "line", "reel"]) for (let k = 0; k < 3; k++) (st.tackle[slot] = k), read();
      for (let n = 3; n < 8; n++) (st.holdSlots = n), read();
      for (const part of ["oars", "keel", "lantern"])
        for (let k = 0; k < 3; k++) (st.raft = { ...st.raft, [part]: k }), read();
      const was = JSON.parse(keep);
      Object.assign(st, {
        tackle: was.tackle,
        raft: was.raft,
        holdSlots: was.holdSlots,
        lures: was.lures,
        parts: was.parts,
      });
      if (was.arrivals) st.arrivals = was.arrivals;
      return { lake: st.barge.water, prices: out };
    });
  const there = await ladder();
  await towKit(session, "mossmere");
  const home = await ladder();
  await towKit(session, "glasswater");
  check(there.lake === "glasswater" && home.lake === "mossmere", `the lakes: ${there.lake}, ${home.lake}`);
  const data = await session.eval((grades) => {
    const D = window.__gw.data,
      L = D.LOOP,
      find = (water, grade) => D.findClams(D, { kind: "treasure", water, grade });
    return {
      "hold:7": L.hold.ladder.find((c) => c.slots === 7).price * L.cost.factor,
      "keel:3": L.raft.keel.prices[2] * L.cost.factor,
      crown: L.waters.mossmere.prices.crown * L.cost.factor,
      econ: JSON.parse(JSON.stringify(L.waters.glasswater.economy)),
      treasure: Object.fromEntries(grades.map((g) => [g, [find("glasswater", g), find("mossmere", g)]])),
      bounty: L.hunts.mossmere.bounty,
    };
  }, SPORE_GRADES);
  return { there, home, data };
}
// Each Glasswater shelf item against its Mossmere counterpart, with its multiplier.
function glassPriceRows(there, home, data) {
  return GLASS_COUNTERPARTS.map(([glass, mossId]) => {
    const s = there.prices[glass],
      m = mossId === "crown" ? data.crown : (home.prices[mossId] ?? data[mossId]);
    return { glass, moss: mossId, s, m, k: s / m, x: data.econ.prices[glass] };
  });
}
// A treasure of each grade and the bounty for her (when her hunt comes: the table's amount on Mossmere's 900).
function glassMoneyRows(data) {
  const table = data.econ.prices;
  return [
    ...SPORE_GRADES.map((g) => ({
      id: `treasure:${g}`,
      s: data.treasure[g][0],
      m: data.treasure[g][1],
      x: table[`treasure:${g}`],
    })),
    { id: "bounty", s: SHOP_AMOUNT(data.bounty * table.bounty), m: data.bounty, x: table.bounty },
  ];
}
const GLASS_NOT_CHARTED =
  "The next water is Glasswater. Nobody has charted it yet, so this is as far as the barge goes.";

// A shopkeeper's amount, as the game rounds a lake's own prices (lakeShelfRound): whole clams under 30, then fives
// under 100, tens under 500, 25s under 1,000, 50s under 10,000 and hundreds above.
const SHOP_AMOUNT = (v) => {
  const n = v < 30 ? 1 : v < 100 ? 5 : v < 500 ? 10 : v < 1000 ? 25 : v < 10000 ? 50 : 100;
  return Math.round(v / n) * n;
};
// The treasure grades, cheapest first, and the fish in both lakes: Mossmere's Candlefin Koi, a guest in Sporewood,
// and Sporewood's Nightbloom Carp, a guest in Mossmere.
const SPORE_GRADES = ["plain", "fine", "precious", "rare", "jackpot"];
const SPORE_TWINS = ["candlefin_koi", "nightbloom_carp"];

// ---- the runner -----------------------------------------------------------------------------------------

const t0 = Date.now();
const secs = (ms) => (ms / 1000).toFixed(1);

async function runScenario(browser, scenario) {
  const started = Date.now();
  let session = null;
  let timer;
  try {
    let fixture = scenario.fixture
      ? readFileSync(join(FIXTURES_DIR, `${scenario.fixture}.json`), "utf8")
      : null;
    if (fixture && scenario.editSave) {
      const save = JSON.parse(fixture);
      scenario.editSave(save);
      fixture = JSON.stringify(save);
    }
    const context = { fixture: fixture ? JSON.parse(fixture) : null, page: PAGE, browser };
    const work = async () => {
      if (scenario.browser === false) return scenario.run(null, context);
      session = await GameSession.open(browser, {
        page: PAGE,
        save: fixture,
        debug: !!scenario.debug,
        viewport: VIEWPORT,
        ...scenario.open,
      });
      await session.boot();
      const detail = await scenario.run(session, context);
      await session.pause(1000); // a moment more of play, then the error check
      await session.collectGameErrors();
      if (session.errors.length)
        throw new Error(`${session.errors.length} error(s):\n    ${session.errors.join("\n    ")}`);
      return detail;
    };
    const timeout = new Promise((_, reject) => {
      const limit = (scenario.timeoutMs ?? SCENARIO_TIMEOUT_MS) * SLOW;
      timer = setTimeout(() => reject(new Error(`over ${limit / 1000}s`)), limit);
    });
    const detail = await Promise.race([work(), timeout]);
    return {
      ok: true,
      line: `ok    ${scenario.name}${detail ? ` (${detail})` : ""} [${secs(Date.now() - started)}s]`,
    };
  } catch (e) {
    if (session) await session.collectGameErrors().catch(() => {});
    const extra = session?.errors.length ? `\n    errors: ${session.errors.join("\n    ")}` : "";
    return {
      ok: false,
      line: `FAIL  ${scenario.name}: ${e.message}${extra} [${secs(Date.now() - started)}s]`,
    };
  } finally {
    clearTimeout(timer);
    await session?.close().catch(() => {});
  }
}

async function main() {
  const chosen = SCENARIOS.filter((s) => !FILTERS.length || FILTERS.some((f) => s.name.includes(f)));
  if (!chosen.length) throw new Error(`no scenario matches ${FILTERS.join(", ")}`);
  console.log(`scenarios: ${chosen.length} on ${PAGE}, ${JOBS} at a time`);
  const browser = chosen.some((s) => s.browser !== false) ? await launchBrowser() : null;
  const budget = setTimeout(() => {
    console.error(`\nscenarios FAILED: over the ${BUDGET_MS / 1000}s budget`);
    process.exit(1);
  }, BUDGET_MS);
  let failed = 0;
  const queue = [...chosen];
  const worker = async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      const result = await runScenario(browser, s);
      if (!result.ok) failed++;
      console.log(result.line);
    }
  };
  await Promise.all(Array.from({ length: Math.min(JOBS, chosen.length) }, worker));
  clearTimeout(budget);
  await browser?.close();
  console.log(
    `\nscenarios ${failed ? "FAILED" : "passed"}: ${chosen.length - failed} of ${chosen.length} in ${secs(Date.now() - t0)}s`,
  );
  return failed ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(`\nscenarios FAILED: ${e.stack || e}`);
    process.exit(1);
  });
