import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { dispatchLocal } from "./engine.mjs";
import { EXAMPLES } from "./fixtures.mjs";

const execNode = promisify(execFile);
const releaseDir = fileURLToPath(new URL("../", import.meta.url));
const testRoot = path.join(releaseDir, ".shaper-tests");
const beforeBoundary = "2026-11-28T03:59:00+03:00";
const atBoundary = "2026-11-28T04:00:00+03:00";
const previousDay = "2026-11-27";
const currentDay = "2026-11-28";
const bridgePath = "bridge/SHAPER_DAILY_BRIDGE.md";

async function setup(t) {
  await fs.mkdir(testRoot, { recursive: true });
  assert.equal(await fs.realpath(testRoot), path.resolve(testRoot));
  const workspaceDir = await fs.mkdtemp(path.join(testRoot, "case-"));
  t.after(() => fs.rm(workspaceDir, { recursive: true, force: true }));

  const read = (name) => fs.readFile(path.join(workspaceDir, name), "utf8");
  return {
    workspaceDir,
    read,
    json: async (name) => JSON.parse(await read(name)),
    events: async (date = previousDay) => (await read(`data/events/${date}.jsonl`))
      .trim().split("\n").map((line) => JSON.parse(line)),
    send: (text, options = {}) => dispatchLocal({
      workspaceDir, text, clock: () => new Date(beforeBoundary), ...options,
    }),
  };
}

test("exact cigarette commands, duplicate dispatch and conflicting IDs", async (t) => {
  const { send, json, events } = await setup(t);
  const [first, repeat] = await Promise.all([
    send("s", { requestId: "tap-1" }),
    send("s", { requestId: "tap-1" }),
  ]);
  assert.deepEqual(repeat, first);
  assert.equal(first.text, "Bugun 1. Limit: 10. Devam.");
  await assert.rejects(send("S", { requestId: "tap-1" }), /baska bir komut/);
  await send("S");
  await send("sigara");
  assert.equal((await send("Sigara")).handled, false);
  assert.equal((await send("s s")).handled, false);
  assert.equal((await json("data/today.json")).cigarettes, 3);
  assert.deepEqual((await events()).map((event) => [event.type, event.countAfter]), [
    ["cigarette_logged", 1], ["cigarette_logged", 2], ["cigarette_logged", 3],
  ]);
});

test("invalid weights are rejected and comma/point weights replace same-day state", async (t) => {
  const { send, read, json, events } = await setup(t);
  for (const input of ["kilo -75", "kilo 250", "kilo 7500", "kilo 75 veya 76"]) {
    assert.match((await send(input)).text, /Kilo degerini anlayamadim/);
  }
  await assert.rejects(read("data/weight.json"), { code: "ENOENT" });
  assert.match((await send("kilo 75,4")).text, /75[.,]4 kg/);
  assert.match((await send("kilo 75.2")).text, /75[.,]2 kg/);
  const { entries } = await json("data/weight.json");
  assert.deepEqual(entries.map(({ date, weightKg }) => [date, weightKg]), [[previousDay, 75.2]]);
  assert.deepEqual((await events()).map(({ type, weightKg }) => [type, weightKg]), [
    ["weight_logged", 75.4], ["weight_logged", 75.2],
  ]);
});

test("reference values and arithmetic guards correct meals and report totals", async (t) => {
  const { send, json, events } = await setup(t);
  await send("S");
  assert.match((await send(EXAMPLES.soupMeal)).text, /~96 kcal/);
  assert.match((await send(EXAMPLES.crackerMeal)).text, /~64 kcal/);

  const { meals, caloriesIn } = await json("data/today.json");
  assert.equal(caloriesIn, 160);
  assert.deepEqual(meals.map(({ items }) => [items[0].calculationBasis, items[0].estimatedCalories]), [
    ["reference_table", 96], ["per_unit", 64],
  ]);
  assert.equal(meals[1].confidence, "medium");
  assert.notEqual(meals[0].id, meals[1].id);
  const loggedMeals = (await events()).filter(({ type }) => type === "meal_logged");
  assert.deepEqual(loggedMeals.map(({ mealId }) => mealId), meals.map(({ id }) => id));

  const short = await send("RAPOR");
  assert.match(short.text, /Sigara: 1\/10 limit/);
  assert.match(short.text, /Kalori: 160\/2100 kcal/);
  const detailed = (await send("drapor")).text;
  assert.match(detailed, /160/);
  assert.match(detailed, /krakeri/);
  assert.equal((await send("detaylı rapor")).text, detailed);
  assert.equal((await send("D-RAPOR")).text, detailed);
});

test("clarification, unknown inputs and nutrition questions never add meals", async (t) => {
  const { send, json, read } = await setup(t);
  await send("rapor");
  const before = await json("data/today.json");
  assert.match((await send(EXAMPLES.unclearMeal)).text, /Ne yedin ve ne kadar/);
  assert.match((await send("bir sey yedim")).text, /Ne yedin ve ne kadar/);
  assert.equal((await send("merhaba")).handled, false);
  assert.match((await send(EXAMPLES.soupQuestion)).text, /1 porsiyon ornek corbasi.*144 kcal/);
  assert.match((await send(EXAMPLES.crackerQuestion)).text, /64 kcal/);
  assert.match((await send("10 veya 20 g ornek corbasi kac kalori?")).text, /miktar ve birim/);
  assert.deepEqual(await json("data/today.json"), before);
  await assert.rejects(read(`data/events/${previousDay}.jsonl`), { code: "ENOENT" });
});

test("the injected parser and timezone still use the original confidence gate", async (t) => {
  const { send, read, json } = await setup(t);
  const now = "2026-11-28T03:59:00Z";
  await send("RAPOR", { timezone: "UTC", clock: () => new Date(now) });
  let parsedText;
  const model = {
    parseMeal(text) {
      parsedText = text;
      return { intent: "meal_log", confidence: "low", totalCalories: 99 };
    },
    estimateNutrition: () => null,
  };
  const reply = await send("deneme ogunu", { model, timezone: "UTC", clock: () => new Date(now) });
  assert.equal(parsedText, "deneme ogunu");
  assert.match(reply.text, /Yemegi net anlayamadim/);
  const today = await json("data/today.json");
  assert.equal(today.date, previousDay);
  assert.deepEqual(today.meals, []);
  await assert.rejects(read(`data/events/${previousDay}.jsonl`), { code: "ENOENT" });
});

test("03:59–04:00 explicit close keeps snapshot, event and bridge consistent", async (t) => {
  const { workspaceDir, send, json, events, read } = await setup(t);
  await send("S");
  await send("kilo 75,4");
  await send(EXAMPLES.soupMeal);
  assert.equal((await json("data/today.json")).date, previousDay);
  assert.match((await send("SHAPER_GUNU_BITIR")).text, /kapanacak onceki tracking gunu yok/);

  const clock = () => new Date(atBoundary);
  const first = await send("SHAPER_GUNU_BITIR", { clock, requestId: "close-1" });
  assert.match(first.text, /gunu kapandi: 2026-11-27/);
  const bridgeBefore = await read(bridgePath);
  assert.deepEqual(await send("SHAPER_GUNU_BITIR", { clock, requestId: "close-1" }), first);
  assert.match((await send("SHAPER_GUNU_BITIR", { clock })).text, /zaten kapali: 2026-11-27/);
  assert.equal(await read(bridgePath), bridgeBefore);

  const archived = await json(`data/daily/${previousDay}.json`);
  assert.deepEqual(archived.summary, { cigarettes: 1, caloriesIn: 96, caloriesOut: null, netCalories: null });
  assert.equal(archived.closed, true);
  assert.equal(archived.meals.length, 1);
  assert.deepEqual((await events()).filter((event) => event.type === "day_closed"), [{
    ts: new Date(atBoundary).toISOString(), type: "day_closed", closingDate: previousDay,
    nextTrackingDate: currentDay, boundaryHour: 4,
  }]);
  assert.match(bridgeBefore, /closing_date: 2026-11-27\nnext_tracking_date: 2026-11-28/);
  assert.match(bridgeBefore, /latest_weight_kg: 75\.4/);
  assert.ok(bridgeBefore.includes(`daily_snapshot: ${path.basename(workspaceDir)}/data/daily/${previousDay}.json`));
  const today = await json("data/today.json");
  assert.equal(today.date, currentDay);
  assert.equal(today.cigarettes, 0);
  assert.deepEqual(today.meals, []);
});

test("lazy rollover archives the active day once across a skipped day", async (t) => {
  const { send, json, events, read } = await setup(t);
  await send("s");
  const afterGap = { clock: () => new Date("2026-11-29T04:00:00+03:00") };
  assert.match((await send("drapor", afterGap)).text, /Sigara: 1 toplam/);
  await send("s", afterGap);
  assert.match((await send("SHAPER_GUNU_BITIR", afterGap)).text, /zaten kapali: 2026-11-27/);
  assert.deepEqual((await events()).map(({ type }) => type), ["cigarette_logged", "day_closed"]);
  assert.equal((await json("data/daily/2026-11-27.json")).summary.cigarettes, 1);
  await assert.rejects(read("data/daily/2026-11-28.json"), { code: "ENOENT" });
  assert.equal((await json("data/today.json")).date, "2026-11-29");
  assert.equal((await json("data/today.json")).cigarettes, 1);
  assert.match(await read(bridgePath), /closing_date: 2026-11-27\nnext_tracking_date: 2026-11-29/);
  await assert.rejects(send("S"), /ahead of the clock/);
});

test("partial write is replayed once with the original reply and tracking date", async (t) => {
  const { send, json, read, events } = await setup(t);
  const requestId = "interrupted-s";
  await assert.rejects(send("S", {
    requestId,
    afterPersistFile(filePath) {
      if (path.basename(filePath) === "today.json") {
        throw new Error("simulated interruption after today");
      }
    },
  }), /simulated interruption/);
  assert.equal((await json("data/today.json")).cigarettes, 1);
  await assert.rejects(read(`data/events/${previousDay}.jsonl`), { code: "ENOENT" });

  const clock = () => new Date(atBoundary);
  assert.match((await send("S", { requestId, clock })).text, /Bugun 1/);
  assert.match((await send("rapor", { clock })).text, /Sigara: 0\/10/);
  assert.deepEqual((await events()).map(({ type }) => type), ["cigarette_logged", "day_closed"]);
  assert.equal((await json(`data/daily/${previousDay}.json`)).summary.cigarettes, 1);
});

test("a new process recovers an interrupted close", async (t) => {
  const { workspaceDir, send, read, json, events } = await setup(t);
  await send("S");
  await assert.rejects(execNode(process.execPath, ["--input-type=module", "-e", `
    import { dispatchLocal } from './local/engine.mjs';
    await dispatchLocal({
      workspaceDir: process.argv[1], text: 'SHAPER_GUNU_BITIR', requestId: 'crash-close',
      clock: () => new Date(process.argv[2]), afterPersistFile: () => process.exit(73),
    });
  `, workspaceDir, atBoundary], { cwd: releaseDir }), { code: 73 });
  assert.equal((await json(`data/daily/${previousDay}.json`)).closed, true);
  await assert.rejects(read(bridgePath), { code: "ENOENT" });
  const clock = () => new Date(atBoundary);
  assert.match((await send("SHAPER_GUNU_BITIR", { requestId: "crash-close", clock })).text, /gunu kapandi/);
  assert.equal((await events()).filter(({ type }) => type === "day_closed").length, 1);
  assert.equal((await json("data/today.json")).date, currentDay);
  assert.match(await read(bridgePath), /closing_date: 2026-11-27/);
});

test("independent processes share one serialized write boundary", async (t) => {
  const { workspaceDir, json, events } = await setup(t);
  const run = (id) => execNode(process.execPath, ["--input-type=module", "-e", `
    import { dispatchLocal } from './local/engine.mjs';
    await dispatchLocal({ workspaceDir: process.argv[1], text: 's', requestId: process.argv[2],
      clock: () => new Date(process.argv[3]) });
  `, workspaceDir, id, beforeBoundary], { cwd: releaseDir });
  const results = await Promise.allSettled([run("a"), run("b"), run("a"), run("c")]);
  for (const result of results) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
  assert.equal((await json("data/today.json")).cigarettes, 3);
  assert.deepEqual((await events()).map(({ countAfter }) => countAfter), [1, 2, 3]);
});
