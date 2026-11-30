import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { EXAMPLES } from "../local/fixtures.mjs";
import { createWatchServer, listenWatch, resetWatchWorkspace } from "./adapter.mjs";

const testRoot = fileURLToPath(new URL("../.shaper-tests", import.meta.url));

async function setup(t) {
  await fs.mkdir(testRoot, { recursive: true });
  assert.equal(await fs.realpath(testRoot), path.resolve(testRoot));
  const project = await fs.mkdtemp(path.join(testRoot, "watch-"));
  const workspace = path.join(project, ".shaper-watch");
  const servers = [];
  t.after(async () => {
    for (const server of servers) {
      if (server.listening) {
        await new Promise((resolve) => server.close(resolve));
      }
    }
    await fs.rm(project, { recursive: true, force: true });
  });

  return {
    project,
    workspace,
    async start(options) {
      const server = createWatchServer({ workspace, waitForDelivery: async () => {}, ...options });
      servers.push(server);
      const base = await listenWatch(server, 0);
      assert.equal(server.address().address, "127.0.0.1");
      const close = () => new Promise((resolve) => server.close(resolve));
      const fetchLocal = (route, init) => fetch(base + route, { ...init, signal: AbortSignal.timeout(3_000) });
      const post = (request_id, command, slot = "03:59") => fetchLocal("/shaper", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request_id, command, slot }),
      });
      const reply = async (id) => (await fetchLocal("/shaper/reply/" + encodeURIComponent(id))).json();
      async function received(id, status = "received") {
        for (let attempt = 0; attempt < 150; attempt += 1) {
          const data = await reply(id);
          assert.equal(data.request_id, id);
          if (!["accepted", "pending"].includes(data.status)) {
            assert.equal(data.status, status);
            return data;
          }
          await delay(10);
        }
        assert.fail("No terminal reply for " + id);
      }
      async function send(id, text, slot) {
        const accepted = await post(id, text, slot);
        assert.equal(accepted.status, 202);
        const ack = await accepted.json();
        assert.equal(ack.status, "accepted");
        assert.equal(ack.request_id, id);
        assert.equal(ack.command, text);
        assert.equal(ack.reply_text, null);
        return received(id);
      }
      return { base, fetchLocal, close, post, reply, received, send };
    },
    read: (name) => fs.readFile(path.join(workspace, name), "utf8"),
  };
}

test("synthetic watch walkthrough uses L1 and closes the intended tracking day", async (t) => {
  const { start, read } = await setup(t);
  const watch = await start();
  assert.match((await watch.send("s:1", "S")).reply_text, /Bugun 1/);
  assert.match((await watch.send("weight-1", "kilo 75,4")).reply_text, /75\.4 kg/);
  assert.match((await watch.send("weight-2", "kilo 75.2")).reply_text, /75\.2 kg/);
  assert.match((await watch.send("meal-1", EXAMPLES.soupMeal)).reply_text, /~96 kcal/);
  assert.match((await watch.send("meal-2", EXAMPLES.crackerMeal)).reply_text, /~64 kcal/);
  const short = (await watch.send("report", "RAPOR")).reply_text;
  assert.match(short, /Sigara: 1\/10/);
  assert.match(short, /Kalori: 160\/2100 kcal/);
  assert.match((await watch.send("detail", "D-RAPOR")).reply_text, /Detayli rapor[\s\S]*Son: 75\.2 kg/);
  const eventPath = "data/events/2026-11-29.jsonl";
  const beforeQuestion = await read(eventPath);
  assert.match((await watch.send("question", EXAMPLES.soupQuestion)).reply_text, /~144 kcal/);
  assert.equal(await read(eventPath), beforeQuestion);
  await assert.rejects(read("data/daily/2026-11-29.json"), { code: "ENOENT" });

  assert.match((await watch.send("close-1", "SHAPER_GUNU_BITIR", "04:00")).reply_text, /kapandi: 2026-11-29/);
  assert.match((await watch.send("close-2", "SHAPER_GUNU_BITIR", "04:00")).reply_text, /zaten kapali/);
  const snapshot = JSON.parse(await read("data/daily/2026-11-29.json"));
  const events = (await read(eventPath)).trim().split("\n").map((line) => JSON.parse(line));
  const bridge = await read("bridge/SHAPER_DAILY_BRIDGE.md");
  assert.equal(snapshot.closed, true);
  assert.deepEqual(snapshot.summary, { cigarettes: 1, caloriesIn: 160, caloriesOut: null, netCalories: null });
  assert.equal(snapshot.meals.length, 2);
  assert.equal(events.filter((event) => event.type === "day_closed").length, 1);
  assert.match(bridge, /closing_date: 2026-11-29\nnext_tracking_date: 2026-11-30/);
  assert.match(bridge, /latest_weight_kg: 75\.2/);
  assert.match(bridge, /daily_snapshot: \.shaper-watch\/data\/daily\/2026-11-29\.json/);
  const today = JSON.parse(await read("data/today.json"));
  assert.equal(today.date, "2026-11-30");
  assert.equal(today.cigarettes, 0);
  assert.deepEqual(today.meals, []);
});

test("pending, out-of-order and expired replies stay with their own request", async (t) => {
  const { start, read } = await setup(t);
  let now = Date.UTC(2026, 10, 30);
  const gates = new Map(["slow", "late"].map((id) => [id, Promise.withResolvers()]));
  t.after(() => { for (const gate of gates.values()) gate.resolve(); });
  const watch = await start({ now: () => now, ttlMs: 500, waitForDelivery: (id) => gates.get(id)?.promise });

  assert.equal((await watch.post("slow", "S")).status, 202);
  const second = await watch.send("new-report", "RAPOR");
  assert.match(second.reply_text, /Sigara: 1\/10/);
  const pending = await watch.reply("slow");
  assert.equal(pending.status, "pending");
  assert.equal(pending.reply_text, null);
  gates.get("slow").resolve();
  assert.match((await watch.received("slow")).reply_text, /Bugun 1/);
  assert.deepEqual(await watch.reply("new-report"), second);

  assert.equal((await watch.post("late", "S")).status, 202);
  now += 100;
  const fresh = await watch.send("latest-report", "RAPOR");
  assert.match(fresh.reply_text, /Sigara: 2\/10/);
  now += 401;
  const expired = await watch.reply("late");
  assert.equal(expired.error, "reply_expired");
  assert.equal(expired.status, "failure");
  assert.equal(expired.reply_text, null);
  gates.get("late").resolve();
  await delay(20);
  assert.deepEqual(await watch.reply("late"), expired);
  assert.deepEqual(await watch.reply("latest-report"), fresh);
  assert.equal((await watch.reply("unknown")).error, "unknown_request");
  assert.equal((await (await watch.post("late", "S")).json()).error, "reply_expired");
  assert.equal(JSON.parse(await read("data/today.json")).cigarettes, 2);
});

test("distinct IDs count separately; same IDs survive restart and reset is isolated", async (t) => {
  const { project, start, read } = await setup(t);
  await fs.mkdir(path.join(project, ".shaper-local"));
  await fs.writeFile(path.join(project, ".shaper-local", "keep"), "L1 sentinel");
  const first = await start();
  const [a, repeat, b] = await Promise.all([first.post("one", "S"), first.post("one", "S"), first.post("two", "S")]);
  assert.deepEqual([a.status, repeat.status].sort(), [200, 202]);
  assert.equal(b.status, 202);
  const reply = await first.received("one");
  await first.received("two");
  assert.equal((await first.post("one", "RAPOR")).status, 409);
  assert.equal(JSON.parse(await read("data/today.json")).cigarettes, 2);
  await first.close();

  const restarted = await start();
  assert.equal((await restarted.send("one", "S")).reply_text, reply.reply_text);
  assert.equal(JSON.parse(await read("data/today.json")).cigarettes, 2);
  assert.equal((await restarted.post("one", "sigara")).status, 409);
  assert.equal((await restarted.post("unrecognized", "merhaba")).status, 202);
  assert.equal((await restarted.received("unrecognized", "failure")).error, "unrecognized_command");
  await restarted.close();
  await resetWatchWorkspace(project);
  await assert.rejects(read("data/today.json"), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(project, ".shaper-local", "keep"), "utf8"), "L1 sentinel");
  const clean = await start();
  assert.match((await clean.send("one", "S")).reply_text, /Bugun 1/);
});

test("loopback server only exposes known assets and rejects foreign origins and invalid requests", async (t) => {
  const { start, read } = await setup(t);
  const watch = await start();
  const health = await watch.fetchLocal("/health");
  assert.deepEqual(await health.json(), { status: "ok", service: "shaper-watch", transport: "simulated-loopback" });
  const page = await watch.fetchLocal("/");
  assert.match(page.headers.get("content-security-policy"), /connect-src 'self'/);
  assert.match(await page.text(), /Yuvarlak saat ekranı/);
  for (const route of ["/.git/config", "/.env", "/.shaper-watch/requests.sqlite", "/../README.md", "/shaper/last-reply"]) {
    assert.equal((await watch.fetchLocal(route)).status, 404);
  }
  const foreign = await watch.fetchLocal("/shaper", {
    method: "POST", headers: { "Origin": "http://example.invalid", "Content-Type": "application/json" },
    body: JSON.stringify({ request_id: "foreign", command: "S", slot: "03:59" }),
  });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get("access-control-allow-origin"), null);
  const foreignHost = await new Promise((resolve, reject) => {
    const outgoing = request(watch.base + "/health", { headers: { Host: "example.invalid" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
  assert.equal(foreignHost, 403);
  assert.equal((await watch.post("", "S")).status, 400);
  assert.equal((await watch.post("bad-slot", "S", "12:00")).status, 400);
  assert.equal((await watch.fetchLocal("/shaper", { method: "POST", body: "S" })).status, 415);
  assert.equal((await watch.post("too-large", "a".repeat(5_000))).status, 413);
  await assert.rejects(read("data/today.json"), { code: "ENOENT" });
});
