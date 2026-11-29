import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { dispatchLocal } from "./engine.mjs";
import { EXAMPLES } from "./fixtures.mjs";

const releaseDir = fileURLToPath(new URL("../", import.meta.url));
const workspaceDir = path.join(releaseDir, ".shaper-local");

function showHelp() {
  console.log(`SHAPER yerel takip — sentetik kayitlar ve sinirli ornek cumleler

  node local/cli.mjs [--at ISO-8601] [--id ISTEK_KIMLIGI] "KOMUT"
  node local/cli.mjs --reset

Komutlar
  S | s | sigara | kilo 75,4 | RAPOR | drapor | detayli rapor | D-RAPOR
  SHAPER_GUNU_BITIR

Ornek cumleler
  ${Object.values(EXAMPLES).join("\n  ")}

Saat: Europe/Istanbul, tracking gunu 04:00'te degisir.
Bir istegi tekrarlamak icin ayni komutla ayni --id degerini kullan.
--reset diger SHAPER komutlari bittikten sonra sentetik kayitlari temizler.
Yerel dosyalar: .shaper-local/`);
}

async function resetWorkspace() {
  const expectedPath = path.join(await fs.realpath(releaseDir), ".shaper-local");
  const entry = await fs.lstat(workspaceDir).catch((error) => {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (entry) {
    if (!entry.isDirectory() || await fs.realpath(workspaceDir) !== expectedPath) {
      throw new Error("Yerel calisma dizini dogrulanamadi.");
    }
    await fs.rm(expectedPath, { recursive: true, force: true });
  }
  console.log("Sentetik SHAPER kayitlari temizlendi.");
}

let requestId;
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean" },
      at: { type: "string" },
      id: { type: "string" },
      reset: { type: "boolean" },
    },
  });
  if (values.reset) {
    if (positionals.length || values.at !== undefined || values.id !== undefined) {
      throw new Error("--reset tek basina kullanilir.");
    }
    await resetWorkspace();
  } else if (values.help || !positionals.length) {
    showHelp();
  } else {
    if (positionals.length !== 1) {
      throw new Error("Komutu tirnak icinde tek parca olarak yaz.");
    }
    const time = values.at && new Date(values.at);
    if (values.at !== undefined && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(values.at) ||
        !Number.isFinite(time.getTime()))) {
      throw new Error("--at icin saat dilimi olan bir ISO-8601 degeri gerekli.");
    }

    requestId = values.id ?? randomUUID();
    const reply = await dispatchLocal({
      workspaceDir, requestId, text: positionals[0], clock: time ? () => time : undefined,
    });
    console.log(reply.handled ? reply.text : "Komut anlasilmadi. Yerel ornekleri --help ile gor.");
    console.log(`Istek: ${reply.requestId}`);
  }
} catch (error) {
  console.error(error.message);
  if (requestId) {
    console.error(`Istek: ${requestId}`);
  }
  process.exitCode = 1;
}
