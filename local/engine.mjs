import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { dispatchShaper, replaceFileAtomic } from "../shaper-core/index.js";
import { fixtureModel } from "./fixtures.mjs";

const nutritionReferencePath = fileURLToPath(new URL("./food_reference.json", import.meta.url));

function stageFiles() {
  const writes = new Map();
  return {
    writes,
    async readFile(filePath, encoding) {
      return writes.get(filePath) ?? fs.readFile(filePath, encoding);
    },
    writeFile(filePath, value) {
      writes.set(filePath, value);
    },
    async appendFile(filePath, value) {
      const prior = await this.readFile(filePath, "utf8").catch((error) => {
        if (error.code === "ENOENT") {
          return "";
        }
        throw error;
      });
      const separator = prior && !prior.endsWith("\n") ? "\n" : "";
      writes.set(filePath, prior + separator + value);
    },
    async readdir(dirPath) {
      const names = await fs.readdir(dirPath).catch((error) => {
        if (error.code === "ENOENT") {
          return [];
        }
        throw error;
      });
      const staged = [...writes.keys()].filter((filePath) => path.dirname(filePath) === dirPath);
      return [...new Set([...names, ...staged.map((filePath) => path.basename(filePath))])];
    },
  };
}

async function withWriter(db, work) {
  const deadline = performance.now() + 10_000;
  while (true) {
    try {
      db.exec("BEGIN IMMEDIATE");
      break;
    } catch (error) {
      // SQLITE_BUSY: yield so other calls in this process can finish their writes too.
      if ((error.errcode & 0xff) !== 5 || performance.now() >= deadline) {
        throw error;
      }
      await setTimeout(25);
    }
  }

  try {
    const result = await work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // SQLite may have rolled back on its own. Keep the original failure.
    }
    throw error;
  }
}

async function publishPending(db, workspaceDir, afterPersistFile, requestId) {
  const pending = db.prepare("SELECT id, writes FROM requests WHERE writes IS NOT NULL").get();
  if (!pending || (requestId && pending.id !== requestId)) {
    return;
  }

  // Apply exact file contents so an interrupted append can be replayed without duplicating an event.
  for (const [relativePath, value] of JSON.parse(pending.writes)) {
    if (!/^(?:data|bridge)[\\/]/.test(relativePath) || relativePath.split(/[\\/]/).includes("..")) {
      throw new Error("Gecersiz yerel gunluk dosya yolu.");
    }
    await replaceFileAtomic(path.join(workspaceDir, relativePath), value);
    await afterPersistFile?.(relativePath);
  }
  db.prepare("UPDATE requests SET writes = NULL WHERE id = ?").run(pending.id);
}

export async function dispatchLocal({
  workspaceDir,
  text,
  requestId = randomUUID(),
  clock = () => new Date(),
  timezone = "Europe/Istanbul",
  model = fixtureModel,
  afterPersistFile,
}) {
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("Bir SHAPER komutu gerekli.");
  }
  if (typeof requestId !== "string" || !/^[a-z0-9._:-]{1,128}$/i.test(requestId)) {
    throw new Error("Gecersiz istek kimligi.");
  }
  if (typeof model?.parseMeal !== "function" || typeof model?.estimateNutrition !== "function") {
    throw new Error("Yerel calisma icin iki yapiya uygun ornek yanit islevi gerekli.");
  }

  const input = text.trim();
  const fingerprint = createHash("sha256").update(input, "utf8").digest("hex");
  workspaceDir = path.resolve(workspaceDir);
  await fs.mkdir(workspaceDir, { recursive: true });
  const db = new DatabaseSync(path.join(workspaceDir, "requests.sqlite"));
  try {
    const result = await withWriter(db, async () => {
      db.exec(`CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, reply TEXT NOT NULL, writes TEXT
      )`);
      await publishPending(db, workspaceDir, afterPersistFile);

      const prior = db.prepare("SELECT fingerprint, reply FROM requests WHERE id = ?").get(requestId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) {
          throw new Error("Bu istek kimligi baska bir komut icin kullanildi.");
        }
        return { reply: JSON.parse(prior.reply), hasWrites: false };
      }

      const files = stageFiles();
      const reply = await dispatchShaper({}, {
        workspaceDir, timezone, now: new Date(clock()), requestId, files, model,
        nutritionReferencePath, bridgeWorkspaceName: path.basename(workspaceDir),
      }, input);
      const writes = [...files.writes].map(([filePath, contents]) => [path.relative(workspaceDir, filePath), contents]);
      db.prepare("INSERT INTO requests (id, fingerprint, reply, writes) VALUES (?, ?, ?, ?)")
        .run(requestId, fingerprint, JSON.stringify(reply), writes.length ? JSON.stringify(writes) : null);
      return { reply, hasWrites: Boolean(writes.length) };
    });

    if (result.hasWrites) {
      await withWriter(db, () => publishPending(db, workspaceDir, afterPersistFile, requestId));
    }
    return { requestId, ...result.reply };
  } finally {
    db.close();
  }
}
