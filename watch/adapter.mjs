import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dispatchLocal } from "../local/engine.mjs";

const loopback = "127.0.0.1";
const releaseDir = fileURLToPath(new URL("../", import.meta.url));
const workspaceName = ".shaper-watch";
const workspaceDir = path.join(releaseDir, workspaceName);
const slots = new Map([
  ["03:59", "2026-11-30T03:59:00+03:00"],
  ["04:00", "2026-11-30T04:00:00+03:00"],
]);
const idPattern = /^[a-z0-9._:-]{1,128}$/i;
const replyPrefix = "/shaper/reply/";
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/watch.css", ["watch.css", "text/css; charset=utf-8"]],
  ["/watch.mjs", ["watch.mjs", "text/javascript; charset=utf-8"]],
]);

function send(res, code, payload, type = "application/json; charset=utf-8") {
  res.writeHead(code, { "Content-Type": type });
  res.end(type.startsWith("application/json") ? JSON.stringify(payload) : payload);
}

function errorReply(error, requestId = null, command = null) {
  return { status: "failure", request_id: requestId, command, reply_text: null, received_at: null, error };
}

async function readCommand(req) {
  const limit = 4096;
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    req.resume();
    return { code: 415, error: "json_required" };
  }
  if (Number(req.headers["content-length"]) > limit) {
    req.resume();
    return { code: 413, error: "body_too_large" };
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      return { code: 413, error: "body_too_large" };
    }
    chunks.push(chunk);
  }

  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return { code: 400, error: "invalid_json" };
  }
  const command = typeof input?.command === "string" ? input.command.trim() : "";
  const requestId = input?.request_id;
  const slot = input?.slot;
  if (!command || command.length > 500 || typeof requestId !== "string" ||
      !idPattern.test(requestId) || !slots.has(slot)) {
    return { code: 400, error: "invalid_request" };
  }
  return { command, requestId, slot };
}

export function createWatchServer({
  workspace = workspaceDir,
  now = Date.now,
  ttlMs = 6_000,
  waitForDelivery = () => delay(320),
} = {}) {
  const jobs = new Map();
  let engineQueue = Promise.resolve();

  function expire(job) {
    if (now() >= job.deadline) {
      job.status = "failure";
      job.error = "reply_expired";
      job.reply = null;
      job.receivedAt = null;
    }
  }

  function envelope(job) {
    expire(job);
    return {
      status: job.status,
      request_id: job.requestId,
      command: job.command,
      accepted_at: new Date(job.acceptedAt).toISOString(),
      expires_at: new Date(job.deadline).toISOString(),
      reply_text: job.reply,
      received_at: job.receivedAt,
      error: job.error,
    };
  }

  function start(job) {
    // Preserve tap order in the L1 engine. Delivery is independent so replies may arrive out of order.
    const run = engineQueue.then(() => {
      expire(job);
      if (job.status === "accepted") {
        job.status = "pending";
      }
      return dispatchLocal({
        workspaceDir: workspace,
        text: job.command,
        requestId: job.requestId,
        clock: () => new Date(slots.get(job.slot)),
      });
    });
    engineQueue = run.catch(() => {});

    void run.then(async (result) => {
      await waitForDelivery(job.requestId);
      expire(job);
      if (job.status === "pending") {
        job.status = result.handled ? "received" : "failure";
        job.reply = result.handled ? result.text : null;
        job.receivedAt = result.handled ? new Date(now()).toISOString() : null;
        job.error = result.handled ? null : "unrecognized_command";
      }
    }).catch(() => {
      expire(job);
      if (job.status !== "failure") {
        job.status = "failure";
        job.error = "engine_failed";
      }
    }).finally(() => { job.settled = true; });
  }

  async function route(req, res) {
    const host = loopback + ":" + server.address().port;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host)) {
      req.resume();
      return send(res, 403, errorReply("local_origin_required"));
    }

    if (req.method === "GET" && assets.has(req.url)) {
      const [name, type] = assets.get(req.url);
      return send(res, 200, await fs.readFile(new URL(name, import.meta.url)), type);
    }
    if (req.method === "GET" && req.url === "/health") {
      return send(res, 200, { status: "ok", service: "shaper-watch", transport: "simulated-loopback" });
    }
    if (req.method === "POST" && req.url === "/shaper") {
      const input = await readCommand(req);
      if (input.error) {
        return send(res, input.code, errorReply(input.error));
      }
      const { requestId, command, slot } = input;
      const existing = jobs.get(requestId);
      if (existing) {
        if (existing.command !== command || existing.slot !== slot) {
          return send(res, 409, errorReply("request_id_conflict", requestId, command));
        }
        return send(res, 200, envelope(existing));
      }
      if (jobs.size >= 128) {
        const discardable = [...jobs.values()].find((job) => job.settled && now() >= job.deadline);
        if (!discardable) {
          return send(res, 503, errorReply("queue_full", requestId, command));
        }
        jobs.delete(discardable.requestId);
      }

      const acceptedAt = now();
      const job = {
        ...input, acceptedAt, deadline: acceptedAt + ttlMs,
        status: "accepted", reply: null, receivedAt: null, error: null, settled: false,
      };
      jobs.set(requestId, job);
      send(res, 202, envelope(job));
      start(job);
      return;
    }

    if (req.method === "GET" && req.url.startsWith(replyPrefix)) {
      let requestId;
      try {
        requestId = decodeURIComponent(req.url.slice(replyPrefix.length));
      } catch {
        return send(res, 400, errorReply("invalid_request"));
      }
      if (!idPattern.test(requestId)) {
        return send(res, 400, errorReply("invalid_request"));
      }
      const job = jobs.get(requestId);
      return job
        ? send(res, 200, envelope(job))
        : send(res, 404, errorReply("unknown_request", requestId));
    }
    req.resume();
    return send(res, 404, errorReply("not_found"));
  }

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    void route(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) {
        send(res, 500, errorReply("adapter_failed"));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });
  return server;
}

export async function listenWatch(server, port = 4173) {
  server.listen({ host: loopback, port });
  await once(server, "listening");
  return `http://${loopback}:${server.address().port}`;
}

export async function resetWatchWorkspace(projectDir = releaseDir) {
  const root = await fs.realpath(projectDir);
  const target = path.join(root, workspaceName);
  const entry = await fs.lstat(target).catch((error) => {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (entry) {
    if (!entry.isDirectory() || await fs.realpath(target) !== target) {
      throw new Error("Saat calisma dizini dogrulanamadi.");
    }
    await fs.rm(target, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--reset") {
      await resetWatchWorkspace();
      console.log("Sentetik saat kayitlari temizlendi.");
    } else if (args.length === 0) {
      console.log("SHAPER saat simulatoru: " + await listenWatch(createWatchServer()));
    } else {
      throw new Error("Kullanim: node watch/adapter.mjs [--reset]");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
