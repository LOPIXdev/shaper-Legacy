<p align="center">
  <!-- [GÖRSEL 1: AI üretimi MINDER karakter/logosunu buraya ekle] -->
  <img src="https://github.com/user-attachments/assets/9dbce780-734a-42d5-be05-7e0196b2b145" alt="MINDER Avatar" width="130" />
</p>
# SHAPER — From a Wrist Tap to a Reliable Record

> **A wearable-first experiment in semantic input and deterministic tracking.**

SHAPER started as a low-friction personal tracking assistant tested on a physical **Galaxy Watch 8**—designed so a single wrist tap or short Turkish voice note could log daily habits, meals, and weight without opening a form. Real device use quickly exposed a deeper systems problem: **a fast interface means little if the backend cannot reliably distinguish a sent command, a committed record, and a returned response.**

What began as a prompt-driven OpenClaw agent evolved into a hybrid tracking engine (semantic input, deterministic state, explicit `04:00` day boundaries) and was later recovered as a self-contained **Node.js + SQLite journal** prototype with a browser-based round-watch simulator.

<p align="center">
  <img src="https://github.com/user-attachments/assets/1cb67e57-aa40-4e12-8e61-09469506b961" alt="Historical Wear OS prototype running on a physical Galaxy Watch 8" width="340" />
</p>
<p align="center"><em>April–May 2026: Early Wear OS prototype running on a physical Galaxy Watch 8, connected to the VPS relay.</em></p>

---

## The Story: Why One Tap Needed a System Contract

### 1. Beyond the Screen: Physical Wear OS & Relay Reality (April–May 2026)

I built an early Kotlin / Jetpack Compose Wear OS interface and deployed it to my Galaxy Watch 8 over wireless ADB. Instead of running an agent on the watch, the client sent quick commands (`S`, `RAPOR`, `D-RAPOR`, voice input) to a **Flask + Telethon** relay on a VPS, which forwarded them to Telegram and OpenClaw.

Real usage immediately broke naive assumptions:
* **Timeout ≠ No Write:** A voice-transcribed meal reached Telegram and triggered an agent reply while the watch displayed an **HTTP 503** error.
* **Reply ≠ Record:** In the early prompt-only version, the model could return a convincing confirmation while failing to write to `MEMORY.md`.
* **Designing for a Small Screen:** I stripped out secondary habit shortcuts, prioritized the primary counter at the top, separated `LAST SENT MESSAGE` from `SHAPER RESPONSE`, and kept long detailed reports (`D-RAPOR`) off the wrist with a short handoff.

<p align="center">
  <img src="https://github.com/user-attachments/assets/42ae95df-69d7-49d9-93cb-17c4ad14892c" alt="Wear OS main control screen" width="210" />
  <img src="https://github.com/user-attachments/assets/6633cceb-2871-4336-ae7d-291a6bcd5ad4" alt="Wear OS syncing and response state" width="210" />
  <img src="https://github.com/user-attachments/assets/fb02942e-2ef7-4b17-bb4c-e43c6c3688d5" alt="Wear OS daily summary response" width="210" />
</p>
<p align="center"><em>Historical Wear OS UI: quick-action hierarchy (left), explicit syncing state (center), and compact daily summary card (right).</em></p>

<p align="center">
  <img src="https://github.com/user-attachments/assets/d422b360-0783-4249-bbc0-77812ccfa746" width="280" alt="Historical SHAPER Telegram output showing short (rapor) and detailed (Drapor) reports" />
</p>
<p align="center">
  <sub><em>Historical Telegram output (May 2026) — short <code>rapor</code> summary and detailed <code>Drapor</code> breakdown routed off the small watch display.</em></sub>
</p>

### 2. Separating Understanding from Authority (V0.5–V0.6)

After hitting a frustrating patch loop with prompt-only fixes, I stopped patching and rebuilt the core around an OpenClaw `before_dispatch` plugin with a clear rule: **the LLM interprets ambiguous language; deterministic code owns validation, math, and persistence.**

* **Rejecting Both Extremes:** I moved exact commands (`S`, weight, reports) off the LLM entirely, but rejected forcing natural meal descriptions into a rigid command list.
* **Generic Rules Over Food-Specific Patches:** When an implausible portion estimate appeared, I pushed back against hardcoding exceptions for a single food item and moved toward a data-driven reference table, arithmetic sanity checks, and strict **query vs. write separation** (asking *"how many calories?"* never logs a meal).
* **Cutting Scope to Protect Reliability:** I built and tested an early nutrition RAG prototype (local `all-MiniLM-L6-v2` embeddings + ChromaDB + FastAPI), then deliberately removed it from the main flow because retrieval could not fix core record integrity.
* **Domain Time & Close Boundaries:** I introduced a `04:00 Europe/Istanbul` tracking-day boundary, canonical JSON/JSONL records, and an explicit day-close command (`SHAPER_GUNU_BITIR`) with a derived bridge for the central coordinator. A 9 May live check showed that a fresh morning state alone did not prove the explicit close event and bridge had completed—reinforcing that snapshot, event, and downstream consumption are separate acceptance gates.

### 3. Honest Recovery: Local Journal & Watch Simulator (Late 2026)

When revisiting the archive months later, the V0.6 tracking core and relay source were intact, but a complete buildable native Android project was not. Rather than claiming a restored native release, I recovered the surviving domain logic as an offline **Node.js + SQLite journal** engine paired with a **browser-based round-watch simulator**.

---

## Architecture Comparison

```text
[Historical Wearable Track · April–May 2026]
Galaxy Watch 8 (Wear OS) ──> Flask / Telethon VPS Relay ──> Telegram ──> OpenClaw (before_dispatch)
                                                                            ├── Exact commands ──> Canonical JSON/JSONL
                                                                            └── Meal text ──> Embedded LLM ──> Validator/Commit

[Recovered Local Track · Late 2026]
Turkish CLI / Round-Watch Browser Sim ──> Local Engine ──> SQLite Journal (serialized writes & dedupe)
(controlled clock & synthetic fixtures)                     ├── Canonical JSON / JSONL
                                                            ├── Daily Snapshots & Derived Bridge
                                                            └── Request-Correlated Replies / Transcript
```

---

## Try the Local Demonstrator

Requires a Node.js version supporting the built-in SQLite API (previously validated on **Node.js v26.13.1**). All demonstration records and food-reference values are **synthetic fixtures**.

### 1. Run the Automated Suite & Round-Watch Simulator

From the recovered runtime directory (`portfolio-release`):

```bash
node --test local/engine.test.mjs watch/adapter.test.mjs
node watch/adapter.mjs
```

Open `http://127.0.0.1:4173/` in a local browser (loopback-only). To reset the synthetic workspace, stop the server and run:

```bash
node watch/adapter.mjs --reset
node watch/adapter.mjs
```

*(Note: The simulator's microphone control accepts scripted text to demonstrate the original input affordance; it does not perform native speech recognition.)*

### 2. Reproducible CLI Scenario (`04:00` Rollover, Dedupe & Query Separation)

```powershell
node local/cli.mjs --reset
$before = '2026-11-28T03:59:00+03:00'
$after  = '2026-11-28T04:00:00+03:00'

node local/cli.mjs --at $before --id tap-1 'S'
node local/cli.mjs --at $before --id tap-1 'S'
node local/cli.mjs --at $before 'kilo 75,4'
node local/cli.mjs --at $before 'kilo 75.2'
node local/cli.mjs --at $before '100 g ornek corbasi yedim'
node local/cli.mjs --at $before '2 adet deneme krakeri yedim'
node local/cli.mjs --at $before '1 porsiyon ornek corbasi kac kalori?'
node local/cli.mjs --at $before 'RAPOR'
node local/cli.mjs --at $after 'SHAPER_GUNU_BITIR'
node local/cli.mjs --at $after 'SHAPER_GUNU_BITIR'
node local/cli.mjs --at $after 'D-RAPOR'
```

**What this verifies:**
* Replaying `--id tap-1` returns the existing result without creating a duplicate counter event.
* `kilo 75.2` replaces `75,4` for the same tracking day (date-keyed upsert).
* The two fixture meals total `160 kcal`; the nutrition question returns a `144 kcal` estimate **without** adding a meal.
* Advancing across `04:00` and running `SHAPER_GUNU_BITIR` closes the previous tracking day and emits a derived bridge without duplicating on repeat close.

*(Final recovery recorded **14 passing combined automated tests**—covering write interruption recovery, deduplication, query/write separation, rollover, repeat close, and delayed reply correlation—plus a 320 px browser walkthrough.)*

---

## Scope, Limitations & My Role

* **Historical vs. current boundary:** The physical Galaxy Watch 8 prototype is historical evidence from April–May 2026; the full native Android source was not recovered. The current repository demonstrates the recovered tracking engine via CLI and a **browser-based watch simulator** (no live Telegram, no live LLM API, no automatic biometric sensors).
* **Not a medical or nutritional product:** All calorie values are structural estimates using synthetic fixtures, intended solely to demonstrate software architecture and state integrity.
* **AI-assisted engineering:** I defined the product and interaction goals, deployed and tested the historical Wear OS build on my watch, challenged unsuitable architectural patches, and directed the local recovery and acceptance with AI coding tools.
