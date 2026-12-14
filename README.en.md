<div align="center">

# dsh-agy-bridge

**Peer-to-Peer Dual-Master Hybrid Bridge for Google Antigravity ↔ DeepSeek Harness**

No account pools · No unauthorized reverse proxies · No stripped native toolchains  
Both sides keep their full native agent loops—sustaining all-day heavy refactoring on **1 legitimate subscription account**.

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Runtime Deps: 0](https://img.shields.io/badge/runtime_deps-0-blue.svg)](#system-architecture)
[![Tests: 367 passing](https://img.shields.io/badge/tests-367_passing-brightgreen.svg)](#install-details-and-troubleshooting)
[![CI](https://github.com/HaGemi-11233/dsh-agy-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/HaGemi-11233/dsh-agy-bridge/actions/workflows/ci.yml)
[![GitHub Release](https://img.shields.io/github/v/release/HaGemi-11233/dsh-agy-bridge?label=release)](https://github.com/HaGemi-11233/dsh-agy-bridge/releases)
[![ToS-Safe: Dual Native Loops](https://img.shields.io/badge/ToS--safe-dual_native_loops-informational.svg)](#compliance-and-security-armor)

[**Positioning**](#core-positioning) · [**Quick Install**](#one-line-install) · [**Architecture**](#system-architecture) · [**4 Core Differences**](#how-dsh-agy-bridge-differs) · [**Workflows**](#two-everyday-workflows) · [**Under the Hood**](#under-the-hood-six-engineering-pillars) · [**Measured Numbers**](#single-account-measured-numbers) · [**ToS Attestation**](#tos-boundary-self-attestation) · **中文 →** [README.md](./README.md)

</div>

---

> **Disambiguation**: Maintained independently by **[HaGemi-11233](https://github.com/HaGemi-11233)**. Several similarly named DSH × AGY repositories exist on GitHub (mostly provider adapters, one-way wrappers, or multi-account pools)—**they are unrelated implementations**. Please verify the repository URL and author above.

## Core Positioning

| Pillar | How it works |
|:--|:--|
| **Single-account peer-to-peer dual master** | Either side can lead: DSH invokes `agy_run` for architecture and reviews; AGY uses **12 native MCP tools** to offload heavy execution to DSH and pulls raw results back with a single `@[Quote]` click |
| **`dsh_exec` zero-tax offloading** | Script pointers execute directly on the local interpreter (**0 AGY model calls**), bypassing the cloud Stage 2/3 audit tax triggered by repeated shell calls |
| **Routing and public progress** | Rules only by default. Model classification and provider fallback require separate opt-ins. Built-in progress rules defer to the standalone plugin. |
| **433B verbatim rotation** | Every 4 turns, the bridge persists a **~433-byte verbatim snapshot** and mounts it for the fresh session—**model-written summaries are forbidden**, cutting off secondary hallucination by design |

## Separate installation and consent

The installer is optional. Use the [DSH index](https://deepseek-harness.github.io/deepseek-harness/guide/plugin-market) with a pinned commit and path `dsh-plugin` once listed. For [AGY](https://antigravity.google/docs/plugins/), select the extracted plugin directory containing `plugin.json`. Match versions on the same computer and user account. Restart DSH, reload AGY and check `dsh_context`. Only local packages have been verified. Neither marketplace listing is implied.

Review the project, data sent to the peer and write access before delegation. The installer asks for YES. For unattended use, pass `--acknowledge`. Global permissions are preserved. Keep DSH on `workspace-write` plus `ask`, and AGY on the `workspace` profile. Only bridge queries are preapproved. Native tools, other MCP servers and sensitive calls follow host policy. The optional `--apply-perms` requires GLOBAL or `--acknowledge` and grants broad commands, reads, URLs and MCP access across projects. Use `--uninstall --restore-perms` to remove recorded additions while retaining denies and backups.

`routerLlm=true` enables model classification of task excerpts, sample filenames and counts. The advice tool also requires `useLlm:true`. `routerLlmAllowDefaultFallback=true` separately permits a fallback provider. Both may incur fees. AGY wait defaults to 120 seconds, capped at 150. Running previews expose up to 512 public text units. Check deliverables after the turn stops.

## One-Line Install

> **Prerequisites**: Node.js ≥ 20 · DeepSeek Harness installed · Google Antigravity signed in (`agy --version` works). Windows / macOS / Linux are supported, and **no `npm install` is ever needed** (0 runtime dependencies; the sidebar panel ships prebuilt).

```bash
git clone https://github.com/HaGemi-11233/dsh-agy-bridge.git && node dsh-agy-bridge/scripts/install.mjs
```

The installer backs up and idempotently writes the DSH profile registration (Windows `junction` / macOS·Linux symlink), merges high-sensitivity deny rules, and syncs the AGY-side plugin assets. Afterwards, **restart DSH first, then reload the Antigravity window** to complete the handshake. Troubleshooting commands and manual steps live in [Install Details and Troubleshooting](#install-details-and-troubleshooting).

## System Architecture

One ironclad rule governs the entire stack: **both ends keep their complete official native tool loops; the bridge only orchestrates hot-resume dispatch and zero-tax script offloading, never touching account credentials.**

```text
┌────────────────────── Terminal Side: DeepSeek Harness (DSH) ───────────────────────┐
│  Native fast loop (high-freq edits · parallel disk writes · free web search)       │
│  Plugin @local/dsh-agy-bridge (7 tools: agy_run / agy_route / bridge_plan_chunks…) │
│  Loopback 127.0.0.1:47821 (timingSafeEqual X-Bridge-Secret + Host/Origin checks)   │
│  Local audit ledger ~/.dsh/dsh-agy-bridge-audit.jsonl                              │
└──────────────────┬──────────────────────────────────────────────▲──────────────────┘
                   │ (1) DSH dispatches brainwork to AGY          │ (2) AGY offloads grunt work to DSH
                   │  • Resident agy acp (NDJSON JSON-RPC)        │  • stdio MCP -> loopback :47821
                   │  • 300s hot-window delta resume (-91% input) │  • dsh_exec runs scripts locally
                   │  • 433B verbatim handoff rotation @ turn 4   │    (0 AGY model calls, 0 audit tax)
                   │  • Stateless fallback: agy -p stream-json    │  • Auto-approved edits + late reply
┌──────────────────▼──────────────────────────────────────────────┴──────────────────┐
│  Native Desktop/IDE loop (architecture · UI taste · code & security sign-off)      │
│  Plugin ~/.gemini/config/plugins/dsh-agy-bridge/                                   │
│   ├─ MCP Server (12 tools: dsh_exec / dsh_create_session / dsh_cancel_turn / dsh_wait…)│
│   ├─ Rules & Hooks (>3 files / 150 lines auto-offload; PreToolUse; PreInvocation)  │
│   └─ Native sidebar "CLI Sessions (DSH)" (cache rate · 5h/7d quota bars · @[Quote])│
└────────────────────── Desktop Side: Google Antigravity (AGY) ──────────────────────┘
```

## Highlights: Measured −91% Input

| Metric | Cold start / full replay | Hot window / this project | Change |
|:--|--:|--:|--:|
| Input tokens per turn (measured locally) | 24,250 | **2,162** | **−91%** |
| Cross-engine handoff payload | Full history replay | **~433 B verbatim snapshot** | Orders of magnitude smaller |
| `dsh_exec` execution cost | AGY model calls + cloud audit | **0 model calls** | Audit tax eliminated |

> Numbers come from real single-account runs; methodology and reproduction commands are in [Single-Account Measured Numbers](#single-account-measured-numbers).

---

<details>
<summary>Background: From an Impossible Choice to the Dec 1 ToS Shift (click to expand)</summary>

Antigravity quota inside a Google AI subscription is a classic love-hate affair:

- **Gemini is one of the smoothest frontier daily-driver models available**: as the community saying goes, *Claude for frontend, GPT for backend, Gemini for human taste and aesthetics*. With cross-region risk controls tightening, access hurdles rising across top coding models, and Google officially opening Antigravity in regions such as Hong Kong, Gemini has become a go-to first-line official model for many developers.

- **Yet running Antigravity solo has painful quota economics**: official Orchestrator sub-agents suffer from context bloat, switching models mid-session cannot share the KV cache, custom agents bill at a **4× rate**, and unfamiliar shell commands or sensitive keywords readily trigger full-context cloud security audits. Heavy users are routinely forced into a bleak binary choice:

  - Let top-tier Carbon fix typos, retry lints ten times, run `npm test` twenty times, and scrape a dozen web pages — burning through quota at breakneck speed until people drift toward multi-account pools under constant risk of suspension; or

  - Act as a human SuperAgent — reserving the frontier model strictly for planning and analysis while manually copy-pasting tasks back and forth to a low-cost model.

Pairing AGY with low-cost **DeepSeek Harness (DSH)** is the natural answer. That ecosystem, however, went through a sharp inflection around **December 1**:

- **Before December 1 (the reverse-proxy ban wave & hand-rolled GUI survival era)**:

  - The riskiest early pattern was *"extract OAuth credentials + protocol reverse proxy + multi-account pool"* (disguising AGY as an OpenAI / Anthropic API endpoint for external harnesses). Late November brought widespread service suspensions—even reverse-proxy projects added account-suspension warnings to their own READMEs—alongside a broad sweep of grey-market subscription perks. Power users urgently needed a genuinely compliant way to conserve tokens.
  - Automating unexposed channels carried enforcement precedent too. That is why v1 of this project (`engine="hub"` in earlier code) steered clear of grey zones and built session sync solely against AGY's public desktop surface.

- **After December 1 (Google officially opens `agy acp`, putting everyone on the same starting line)**:

  - When Google updated its Terms of Service and officially opened the standard `agy acp` (Agent Client Protocol) channel to external harnesses, the compliant front door swung wide open. In v2, we retired our legacy `hub` channel and moved squarely onto the official **`agy acp` + native plugin MCP/Hooks** stack.

Yet once every multi-AI orchestrator plugs into `agy acp`, **the real engineering divide only begins**: under sustained heavy workloads, why does a single account's quota still evaporate, cross-engine context still drift, and concurrent multi-file edits still collide?

</details>

---

## How dsh-agy-bridge Differs

Compared with existing AGY bridges and multi-agent orchestrators, `dsh-agy-bridge` takes the opposite path across four fundamental dimensions:

### 1. "Bare Model Provider" vs. "Dual Native Agents with Preserved Agency"

Most plugins downgrade AGY into an oversized text-generation backend ("Model Provider"): an external harness stitches together second-hand context, feeds it over, and only wants plain text back—ignoring or deliberately disabling AGY's own native toolchain (`read_file`, `edit_file`, native symbol search).

- Not only does this **neutralize AGY's most valuable asset—its native agentic agency** (its instinct to slice files on demand and trace dependency chains disappears), it also **steps into a grey zone by disabling official tools to use a subscription client as a raw model proxy**—a boundary any serious implementation should respect.
- **`dsh-agy-bridge` never strips either side's tool loop**: AGY runs its authentic official loop; DSH runs its fast local loop. They are not "driver and fuel," but **peer collaborators—Principal Architect and Local Engineering Squad**. The compliance boundary is baked into the architecture, requiring zero obfuscation tricks.

### 2. "External One-Way Master → Worker" vs. "Full-Duplex Peer-to-Peer Co-Lead"

Most external orchestrators follow a **one-way master** model: the orchestrator spawns AGY, collects output, and exits. When *you* are sitting inside the Antigravity Desktop GUI/IDE reading code and tuning UI, that kind of orchestration feels disconnected or invisible.

- **`dsh-agy-bridge` is genuinely reversible**: from the terminal inside DSH, you call `agy_run` to ask AGY for a blueprint; **conversely, while driving from Antigravity Desktop**, AGY uses **12 native MCP tools** to offload an 8-file refactor and a 200-test suite to background DSH—and once DSH finishes, one click on **`@[Quote]`** in AGY's native right-hand sidebar pulls the raw output straight into your active chat for final sign-off.

### 3. "Model-Paraphrased Telephone Game (Secondary Hallucination)" vs. "433B Verbatim Pointer Handoff"

The stealthiest slow poison in cross-agent collaboration is **secondary hallucination**: the user states a requirement → a small local model "summarizes and expands" it into a prompt for AGY → AGY replies with nuanced details → the local model "summarizes" again into history. Two hops later, function signatures have drifted, edge cases have vanished, and a small model's invented assumptions are treated as gospel.

- **`dsh-agy-bridge` eliminates telephone-game distortion**: cross-engine delegation passes **ground-truth file path pointers and static JSON contracts** so the receiving agent reads primary source files with its own native tools; every 4-turn workspace rotation **strictly forbids model-written summaries**, persisting only a **~433-byte verbatim snapshot** mounted for direct reading in the new session; and sidebar `@[Quote]` injects raw transcripts without middleman rewriting.

### 4. "Billing Gemini Quota on Every Utterance" vs. "Token-Pinched Single-Account Hybrid Economics"

Treating AGY as a base model or replaying full conversation history every turn inevitably forces users onto multi-account pools. Our sole economic premise is **saving scarce frontier quota wherever possible**: combining **5-minute hot ACP resume (−91% input tokens) + 4-turn anti-snowball workspace rotation + 0-model-call `dsh_exec` (bypassing cloud command-audit tax) + low-quota auto-downgrade** stretches a single subscription account **3×–5×** further.

| Dimension                  | Multi-account pool / reverse proxy                         | One-way Provider orchestrator<br>*(e.g. `dsh-agy-link`, `t3code`)*          | **`dsh-agy-bridge` (This Project)**                                               |
|:-------------------------- |:---------------------------------------------------------- |:---------------------------------------------------------------------------- |:--------------------------------------------------------------------------------- |
| **Architecture Archetype** | Extract & rotate credentials; spoof OpenAI / Anthropic API | Wrap AGY as an underlying provider, spawned one-way from outside             | **Two native agents in a peer-to-peer dual-master loop**                          |
| **Control Direction**      | External tools only                                        | Single external master (invisible when working inside AGY Desktop)           | **Reversible dual-master: either DSH or AGY can lead**                            |
| **AGY Toolchain**          | Stripped down to a bare text model                         | Often reduced to a passive Q&A node                                          | **Full native toolchains active on both sides; intact agent instincts**           |
| **Cross-Engine Context**   | Replays full conversation history                          | Commonly model-paraphrased/summarized                                        | **File pointers + 433B verbatim snapshot + `@[Quote]` raw citation**              |
| **Cloud Audit Tax**        | Host-dependent                                             | Native AGY shell calls still trigger staged cloud audits                     | **`dsh_exec` runs single scripts locally (0 AGY model calls)**                    |
| **Quota Model**            | Burns multiple accounts in parallel                        | Bills full context every turn on one account                                 | **Single-account precision hybrid (auto workload split + hot-cache delta input)** |
| **ToS Boundary**           | Explicitly banned (several peer READMEs carry ban warnings)| Depends on whether native loops and credential isolation are preserved (this table does not judge third-party implementations) | **Official `agy acp` + native plugin MCP; credential extraction = 0, pools = 0** |

---

## Two Everyday Workflows

No need to change your muscle memory after installing — whether you primarily live in **Antigravity Desktop** or the **DSH Terminal**, the other side automatically becomes your hybrid secondary engine:

### Workflow A: Leading from Antigravity Desktop (Architecture Up Front, Grunt Work in the Background)

1. **Keep brainwork in the foreground**: discuss architecture and review UI inside AGY, having AGY produce a read-only modification plan or a multi-chunk JSON contract.
2. **Offload heavy lifting to the background**:
   - Facing builds, full unit-test suites, or bulk log scans? AGY writes a script and passes its absolute path to **`dsh_exec`**, executed directly by the local interpreter — **a single tool call that completely bypasses the latency and full-context replay of cloud Stage 2/3 risk audits triggered by repeated `run_command` calls**.
   - Facing tedious multi-file edits? AGY calls `dsh_create_session` / `dsh_send_message` to delegate closed-loop execution to low-cost background DSH (subject to workspace approval, hard-sandboxed outside it).

> **Zero-prompt automatic volume routing**: Once enabled, the built-in always-on rule (`rules/AGENTS.md`) handles small quick edits meeting `≤ 3 files`, `≤ 150 lines`, and `no new modules` directly in place; as soon as a task spans more files, adds new modules, or needs complex scripts / full test gates, **AGY automatically wakes background DSH to take over even if you never mention DSH in chat** (to force delegation explicitly, just add *"run via DSH"*).

### Workflow B: Leading from DSH in the Terminal (Fast Local Coding, Senior Counsel at Key Forks)

1. **Zero-network deterministic routing**: `agy_route` evaluates **11 local deterministic rules** (0 latency, 0 API cost) up front—routine edits, test runs, and free web searches stay local for instant replies; complex planning, security audits, and UI aesthetics route to AGY.
2. **Automatic context resume within 5 minutes**: `agy_run` rides a resident `agy acp` channel, sending only incremental deltas inside a 5-minute hot window (measured input drops from `24,250` cold-start tokens straight down to **`2,162` tokens—saving 91%**).
3. **Static-lock parallel execution**: For sweeping 10+-file refactors—where running every edit on a frontier model burns through quota while uncoordinated parallel edits invite collisions—have AGY emit a chunk contract first, run **`bridge_plan_chunks`** locally to catch path conflicts and schedule serial/parallel waves before touching disk, then let DSH execute each wave concurrently.

---

## Pain Points and Core Capabilities

If you have hit any of these walls during heavy coding sessions, here is why each module in this bridge exists:

| Pain Point | How the Bridge Solves It |
|:--|:--|
| **Frontier quota burns too fast**—fixing typos, chasing lint errors, and running tests all bill AGY's `5h / 7d` pools, pushing people toward quota timers or multi-account pools | **Light/heavy hybrid split + hot-cache resume (~9% incremental input) + low-quota alert & downgrade**: architecture and audits stay on AGY; high-frequency edits and free search stay on local DSH |
| **Manual copy-paste across apps breaks flow**—either you can only invoke AGY one-way from a terminal, or you cannot dispatch background work while coding inside Antigravity Desktop | **Peer-to-peer dual master + native sidebar one-click `@[Quote]`**: AGY and DSH act as each other's co-engine; pull raw background results straight into chat from the sidebar |
| **Chaining shell commands inside AGY is slow and costly**—repeated cloud Stage 2/3 audit pauses, swallowed logs on non-zero exits, and orphan processes left behind on timeouts | **0-model-call `dsh_exec` direct runner**: hands script pointers straight to the local interpreter (0 audit tax), preserves full error diagnostics, and reaps entire timed-out process trees |
| **Long-session token snowball vs. fresh-session amnesia**—long chats replay 100k+ stale tokens per turn, while asking a small model to summarize before switching causes secondary hallucination | **Automatic verbatim workspace rotation every 4 turns**: writes a 433B raw-text snapshot and auto-mounts read access—cutting off context bloat with 0 model-summary distortion |
| **Parallel multi-file edits overwrite each other**—spawning cloud sub-agents is both expensive and prone to breaking repos over path casing or unspoken ordering dependencies | **`bridge_plan_chunks` static anti-collision lock**: catches exact, case-insensitive, slash/backslash, parent/child directory overlaps, and implicit read-after-write hazards before disk writes, scheduling clean waves |
| **Blocking asks expire into thin air / drifting or stalled runs waste minutes**—once a wait times out the answer is lost; stalled or off-track runs leave you waiting out the full timeout | **10-minute late-reply recovery + bilateral cancel/steer + stall early-exit**: late answers reclaim in-turn; `agy_steer` / `dsh_cancel_turn` / `interrupt` redirect or abort on demand, and `dsh_wait` exits early on stalls |
| **Fewer approval prompts** | Keep project boundaries and approve only routine bridge queries automatically. |

---

## Under the Hood: Six Engineering Pillars

If an agent is an engine, **AGY is a high-revving V12** and **DSH is a high-torque electric drive**. The six mechanisms below form the transmission and Battery Management System (BMS) between them:

### 1. Hot-Window Resume + Verbatim Workspace Rotation at Turn > 4

- **Hot-window resume**: ACP processes stay resident; whenever four guardrails align (`cwd`, model tier, resume flag, and turn count `< 4`), the bridge automatically reuses the warm session—delivering an **88.6%** measured cache hit rate and cutting per-turn latency from `25.7s` down to `3.0s`.
- **Lossless gear-shifting**: once a conversation hits 4 turns (even if a caller explicitly passes a stale `conversationId`, a budget guard fires), the bridge steers into a fresh workspace and mounts a verbatim `handoff-*.md` snapshot via `mergeAddDirs`. In live testing, Turn 5 not only recalled the exact function names modified across Turns 1–4, it still captured a **79.4% (`17,414` tokens)** cache read rate.

### 2. Diagnostics Engineering in `dsh_exec` (No Swallowed Errors, No Mojibake, Zero Orphan Processes)

- Strictly separates *"rejected before spawn"* (`EXEC_DENIED` / `EXEC_BAD_REQUEST`) from *"failed or timed out after spawn"* (`EXEC_FAILED` / `EXEC_TIMEOUT` / `EXEC_INTERPRETER_MISSING`)—if a process ran at all, even on a non-zero exit, you always get complete `stdout/stderr`, `signal`, `spawnErrorCode`, and a plain-language diagnostic `hint`.
- Purpose-built hardening for notorious Windows edge cases: timeouts invoke `taskkill /T /F` first to wipe the entire child/grandchild process tree at the root (**0** surviving grandchildren in tests), normalize `TerminateProcess`'s misleading exit code `1` to `null`, and automatically detect and losslessly decode Chinese Windows console CP936/GBK byte streams. Ships with `gate-and-sync.mjs` and `report-economics.mjs` single-entry scripts to collapse ten trivial commands into one zero-tax call.

### 3. `bridge_plan_chunks` Static DAG Conflict Lock

- The main AGY session spends just 1 frontier turn emitting a static contract (`ownedFiles` / `readOnlyRefs` / `verifyCmd` / `dependsOn`), never blindly fanning out heavy cloud sub-agents (saving quota while sidestepping legacy CLI `--agent` Issue #1890 multi-rate billing pitfalls).
- The planner normalizes paths cross-platform to statically reject exact-match, case-collision (`Foo.ts` vs `foo.ts`), forward/backslash, and parent/child directory overlaps before a single byte changes; if chunk B's `readOnlyRefs` touches chunk A's `ownedFiles`, it automatically inserts a serial dependency edge and emits an `IMPLICIT_READ_AFTER_WRITE_DEP` warning.

### 4. Precision Upstream Fault Tolerance + 10-Minute Late-Reply Recovery + Single-Source Amber Downgrade

- **Smart retry discipline**: upstream `429` (rate/quota limit) is **never retried**; `502/503/504` retries once with backoff **only when zero stream chunks were emitted (`!hasStream`) and elapsed time is `< 60s`** — mid-stream drops are never re-billed, and failure paths always book fallback usage via `extractPartialUsage`.
- **Late-reply recovery**: if a blocking `dsh_ask` wait expires, answers submitted on the DSH side within the next 10 minutes stay buffered so AGY can reclaim them immediately via `dsh_wait(askId)` (dual-actor verified: 5s timeout → 8s reply recovered losslessly in the same turn).
- **Transparent downgrade**: `agy_route` hard-wires pay-as-you-go API providers into `DEFAULT_DENY_PROVIDERS`; when quota drops below `5h < 35%` or `7d < 20%`, both the router and the sidebar UI trigger model downgrade from the exact same threshold source and light up the amber **`⚠ Quota-protection downgrade active`** indicator.

### 5. Native Sidebar `CLI Sessions (DSH)` + Unrestarted ESM Staleness Self-Check

- Registered natively in Antigravity's sidebar and auxiliary pane: supports offline direct inspection of local CLI session stores inside the GUI, `ACP / CLI·Bridge / CLI` channel badges, per-turn token & cache-hit telemetry, and one-click `@[Quote]`.
- Built-in `code-freshness` timestamp verification: because DSH does not hot-reload plugins, modifying bridge source code without restarting the host immediately surfaces a prominent `⚠ Code updated — host restart required` banner at the top of `agy_bridge_status`.

### 6. Dual-End Dialogue Library + Sparse-by-Default Responses + Workspace Authorization

- **Read-only dialogue search**: `dsh_dialogue_library` covers both `dsh` and `agy` session archives through `action: "list" | "search" | "status"`; result rows are field-identical to `dsh_quote_session` inputs, forming a `list → search → quote` **zero-conversion loop** (pass the hit row's `sessionId` / `provider` through verbatim), with `cursor` as the only pagination handle—no need to read raw session logs first and filter afterwards.
- **Async incremental sync**: `dsh_dialogue_sync` starts a background incremental job and immediately returns `202 + jobId`, then converge with `dsh_dialogue_library({ action: "status", jobId })`. The MCP surface **never exposes `force`**; full rebuilds are offline-only.
- **Sparse by default**: every bridge tool and HTTP response omits zero values, empty arrays and redundant diagnostics and emits compact JSON, directly cutting cross-engine token cost; pass `verbose: true` (or set `DSH_BRIDGE_VERBOSE_RESPONSE=1`) only when you actually need the full payload—never leave it on just to "see the shape".
- **Workspace authorization**: `scope: "current" | "allowed" | "all"` (default `current`); the visible surface is service allow-list ∩ caller grant ∩ `scope`, and `all` requires both switches to be true—otherwise it fails closed with **zero local absolute paths leaked**. Allow-list env var `DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS`; dual-end indexes stay isolated at `indexes/dual/library-index.json`.
- **Offline build & degradation**: `node scripts/sync-dialogue-library.mjs [--check-capabilities] [--dry-run] [--providers dsh,agy] [--limit N] [--since 7d] [--force] [--json]`; without a zstd decoder (the Node 20 compatibility path) it explicitly returns `degraded` + `ZSTD_DECODER_UNAVAILABLE` + `retryable: true`—neither an empty library nor a permanent failure, and incremental sync retries automatically once the capability returns.

---

## Install Details and Troubleshooting

> **Prerequisites**: Node.js ≥ 20; DeepSeek Harness installed locally; Google Antigravity installed and signed in (`agy --version` runnable in your terminal). Supports Windows / macOS / Linux (with built-in automatic normalization for Windows drive-letter casing and backslash permission rules).

The one-liner on the first screen expands to two steps:

```bash
git clone https://github.com/HaGemi-11233/dsh-agy-bridge.git
node dsh-agy-bridge/scripts/install.mjs   # if multiple DSH profiles exist locally, pass e.g. --profile=desktop as prompted
```

**No `npm install` is needed at any point** (the sidebar UI panel ships prebuilt, and every installer script uses Node.js built-in modules only):

- Automatically backs up and idempotently updates your DSH profile registration, creating an offline directory link directly (`junction` on Windows without admin privileges, `dir` symlink on macOS/Linux);
- Preserve global AGY settings and copy assets into `~/.gemini/config/plugins/dsh-agy-bridge`.
- Follow the prompt to **restart DSH first → then reload your Antigravity window** to complete the bilateral handshake.

Common maintenance & troubleshooting commands:

```bash
node scripts/install.mjs --dry-run        # preview files and links to be modified, zero disk writes
node scripts/install.mjs --agy-mode=mount # mount repo in place via plugins.json on AGY side (no sync copy)
node scripts/doctor.mjs                   # 5 read-only connectivity health checks (with one-liner fix hints)
node scripts/sync-dialogue-library.mjs --check-capabilities # dual-end dialogue library capability probe (explicit `degraded` instead of an empty library when no zstd decoder)
node scripts/install.mjs --uninstall      # clean symmetric uninstall (preserves *.bak-* backups & safety deny rules)
```

<details>
<summary>Manual step-by-step configuration (for security audit & custom setups)</summary>

### 1. Register the DSH-Side Plugin (Start the Loopback Server First)

Edit `~/.dsh/profiles/<profile>/package.json` (back it up first; see [`snippets/dsh-package.snippet.json`](snippets/dsh-package.snippet.json)), replacing `<path-to-dsh-agy-bridge>` with the absolute path to your clone using forward slashes (`/`):

```json
{
  "dependencies": {
    "@local/dsh-agy-bridge": "link:<path-to-dsh-agy-bridge>/dsh-plugin"
  },
  "dsh": {
    "profile": {
      "bundles_append": [
        "@local/dsh-agy-bridge"
      ]
    }
  }
}
```

Create a directory link at `<profile>/node_modules/@local/dsh-agy-bridge` pointing to `<repo>/dsh-plugin` (Windows `junction` / POSIX `symlink`), then **restart DSH first** so it generates `~/.dsh/dsh-agy-bridge.json` and listens on `127.0.0.1:47821`.

### 2. Install and Configure the Antigravity-Side Plugin

```bash
node scripts/apply-global-permissions.mjs --dry-run   # optional broad grants, preview only
node scripts/sync-installed-agy-plugin.mjs --install # create plugin directory on first run and copy assets
```

(If you prefer mounting the repository in place, configure `~/.gemini/config/plugins.json` following [`snippets/agy-plugins.snippet.json`](snippets/agy-plugins.snippet.json) instead.) Then **reload the Antigravity window**.

### 3. Rebuild the Frontend Panel (UI Contributors Only)

```bash
npm install
npm run build:ui
```

</details>

### 10-Second Self-Check and Gate Verification

```bash
node scripts/doctor.mjs         # verify runtime env, symlinks, loopback handshake, and plugin health
npm test                               # run the full offline automated test suite (367 passing, incl. T24 privacy gate, T25 drift check, T27–T30 wait/context tax-cut & T31 progress-rules)
node scripts/gate-and-sync.mjs --json  # one-shot pipeline: unit tests → risk-control scan → incremental plugin sync (supports --json, --snapshot-id & --skip-sync)
node scripts/install.mjs --dry-run     # preview install plan and run read-only SHA-256 AGY client drift check (safely skips tri-bridge installs)
```

---

## Single-Account Measured Numbers

All figures below were recorded on the author's machine (2026-12-04) using a single official subscription account, alongside the reproducible unit test files covering each path:

| Metric                                              | Measured Result                                             | Code & Test Provenance                                                  |
|:--------------------------------------------------- |:----------------------------------------------------------- |:----------------------------------------------------------------------- |
| **First turn → hot-resumed turn input tokens**      | `24,250 → 2,162` (**−91%**)                                 | ACP resume pipeline, `tests/t8-acp-driver.test.mjs`                     |
| **Hot-resumed turn prompt cache hit rate**          | **88.6%** (latency `25.7s → 3.0s`)                          | Same measured session                                                   |
| **4-turn workspace rotation snapshot size**         | **433 bytes** (verbatim text, 0 model rewriting)            | `turn-cap=4`, `tests/bridge-store.test.mjs`                             |
| **Turn 5 cache read rate after workspace rotation** | **79.4%** (`17,414` cached tokens read)                     | Cross-session handoff run (accurately recalled modified function names) |
| **AGY model calls consumed by `dsh_exec`**          | **0 calls** (0 cloud command-audit tax)                     | Direct local interpreter execution, `tests/t12-exec-delegate.test.mjs`  |
| **Low-quota auto-downgrade thresholds**             | `5h < 35%` or `7d < 20%` → downgrade + amber alert          | `ROUTING_QUOTA_THRESHOLDS`, `tests/t11-routing.test.mjs`                |
| **Async late-reply recovery window**                | **10 minutes** (5s timeout → 8s reply reclaimed in-turn)    | `DEFAULT_LATE_REPLY_WINDOW_MS`, `tests/t9` / `tests/t22`                |
| **Core package third-party runtime dependencies**   | **0**                                                       | `dsh-plugin/package.json`                                               |
| **Automated unit test coverage**                    | **367 passing**                                             | `npm test` (includes `t24` privacy gate, `t25` drift check, `t27–t30` & `t31`) |
| **Network listener exposure**                       | **Loopback `127.0.0.1` only** (with `Host`/`Origin` checks) | `dsh-plugin/lib/bridge-server.mjs`                                      |

---

## Bilateral Tool Reference

### DSH → AGY (7 Tools)

| Tool                 | Description                                                                                                                                                     |
|:-------------------- |:--------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agy_run`            | Execute a task in Antigravity. Defaults to `engine="acp"` (resident 300s hot resume guarded by cwd / model / turn-cap checks), with stateless `"cli"` fallback. |
| `agy_route`          | Read-only router: combines 11 zero-network local deterministic rules with live `5h/7d` quota to keep work local, send to AGY, or split into plan + execute.     |
| `agy_steer`          | Enqueue a mid-turn course correction into an active AGY run (automatically injected on AGY's next `PreInvocation`).                                             |
| `agy_bridge_inbox`   | Read incoming questions, approval requests, and progress notifications sent from AGY.                                                                           |
| `agy_bridge_reply`   | Reply to an `ask_*` question or issue an allow/deny decision on an `apr_*` approval request.                                                                    |
| `agy_bridge_status`  | Inspect bridge health, active channels, PIDs, live quota, and unrestarted ESM code-staleness alerts.                                                            |
| `bridge_plan_chunks` | Statically validate multi-file chunk contracts, block path collisions and implicit read-after-write hazards, and output parallel execution waves.               |

### AGY → DSH (12 MCP Tools + 2 Native Hooks)

| Tool / Hook                    | Description                                                                                                                                                                            |
|:------------------------------ |:-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dsh_exec`                     | **Zero-tax runner**: executes script files (`.mjs`/`.ps1`/`.sh`) directly via the local interpreter with 0 AGY model calls, full process-tree cleanup, and complete error diagnostics. |
| `dsh_create_session`           | Create and bind a DSH session: 3-tier path auto-grouping (no more "Ungrouped" clutter), defaulting to `workspace-write` + `ask`; supports optional `runId` / `chunkId` to record pre-dispatch `RunStore` baselines for lossless recovery across rotations. |
| `dsh_send_message`             | Send follow-up instructions into a target DSH session (`text` primary field, with `message` / `prompt` aliases in `text > message > prompt` precedence; supports `auto` / `steer` / `queue`); pass `interrupt: true` to cancel an active turn first (gracefully falls back to `steer` if host cancel is unsupported). |
| `dsh_cancel_turn`              | Cancel the currently running turn in a target DSH session (probes host `sessionController.cancel`; returns `501 / CANCEL_UNSUPPORTED` when unavailable).                               |
| `dsh_context`                  | Incrementally inspect DSH session context on demand (supports `sinceSeq` cursors and role filters; LRU-256 cursor dedupe returns compact `unchanged: true` when idle; optional `maxMessageChars` summary truncation and `full: true` expansion). |
| `dsh_ask` / `dsh_approve`      | Issue blocking questions or sensitive-action approval requests to DSH (wakes idle sessions; timeouts transition seamlessly into the 10-minute late-reply window).                      |
| `dsh_wait`                     | Wait for a DSH turn to finish and fetch replies directly, or reclaim timed-out late replies by `ask_*` / `apr_*` ID; supports bounded batch waits via `targets` (`mode: "all"`, `POST /bridge/wait-batch`, shared deadline & disconnect cleanup), `waitMode: "turn_end"` (keeps waiting while progress advances, stalls only when frozen), `compactUnsettled` envelope slimming, `timeoutSec: 0` instant snapshots, `runId` / `_timing` traces, and `stallTimeoutSec` (default `90`, `0` disables) stall early-exit. |
| `dsh_notify`                   | Push non-blocking milestone updates or artifact paths to DSH.                                                                                                                          |
| `dsh_cli_sessions`             | Power the native Antigravity sidebar panel `"CLI Sessions (DSH)"` for offline history browsing, token economics telemetry, and one-click `@[Quote]`; also carries an authorization-filtered, lightweight `hostSessionsSummary` (read-only index that **never implicitly triggers a full sync**).                                   |
| `dsh_dialogue_library`         | **Read-only dual-end dialogue search**: `action` is `list` / `search` / `status`, covering both `dsh` and `agy` session archives; rows are field-identical to `dsh_quote_session` inputs so `list → search → quote` is a **zero-conversion loop** (`cursor` is the only pagination handle); `scope` bounds the visible workspaces and `verbose: true` expands the full payload. |
| `dsh_dialogue_sync`            | **Async incremental sync**: starts a background job and immediately returns `202 + jobId`, then converge via `dsh_dialogue_library({ action: "status", jobId })`; the MCP surface **never exposes `force`**—full rebuilds stay on the offline CLI `node scripts/sync-dialogue-library.mjs --force`. |
| `PreToolUse` / `PreInvocation` | Native plugin hooks: `PreToolUse` auto-approves only bridge context, wait and session queries and injects structured `runId` handoff prompts at 80%/100% budget thresholds; `PreInvocation` seamlessly injects queued DSH steering instructions between turns. |

---

## Compliance and Security Armor

### Explicit Compliance Boundaries

- **What we do**: invoke the unmodified official `agy` CLI over the public `agy acp` protocol; extend AGY through official native plugin and MCP specifications; preserve complete native tool loops on both sides; lock all communication strictly to local loopback with zero telemetry and zero cloud relays.
- **What we never do**: never extract or share OAuth credentials, never patch the `agy` binary, never rotate multi-account pools, never reverse-proxy AGY as an OpenAI/Anthropic API endpoint, and never disable AGY's tools to downgrade it into a bare model proxy.

### ToS Boundary Self-Attestation

> Every row below can be checked against the repository directly — not just asserted in prose.

| Boundary | What this project actually does | Where to verify |
|:--|:--|:--|
| **Transport** | Official `agy acp` (NDJSON JSON-RPC) plus native AGY plugin MCP / hooks only; no private interfaces | `dsh-plugin/lib/acp-driver.mjs`, `agy-plugin/plugin.json` |
| **Private API calls** | **0** — no undocumented channels, no ad-hoc private endpoints | repository-wide search finds no private endpoint calls |
| **Credential extraction** | **0** — never reads OAuth tokens, never writes keyrings, never reverse-proxies | credential paths are read+write denied in `permission-policy.mjs` |
| **Multi-account pools** | **0** — single account, no rotation, no pool directory | no pool/account-switching implementation exists |
| **Pay-per-use environment variables** | Stripped **before every `agy` spawn**: `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `AGY_ADC_AUTH` / `DSH_AGY_LOCAL_KEY` (case-insensitive) | `sanitizeAgySpawnEnv()`, wired into ACP / CLI / usage probe / sidebar |
| **Network exposure** | Binds to `127.0.0.1:47821` only; validates `Host` / `Origin` against DNS rebinding; `X-Bridge-Secret` compared via `timingSafeEqual` | `bridge-server.mjs` |
| **Windows path guard** | UNC (`\\server\share`, `\\?\UNC\`) and cross-drive paths are **fail-closed**: rejected as cwd / script path / permission target / chunk `ownedFiles` | `isUncPath()` / `isCrossDrivePath()`, `tests/t26-boundary-hardening.test.mjs` |

### Five-Layer Local Defense in Depth

1. **Network layer**: binds strictly to `127.0.0.1`, validates `Host` and `Origin` headers to block browser DNS rebinding attacks, and compares `X-Bridge-Secret` via constant-time `timingSafeEqual` against timing side channels.
2. **High-sensitivity credential layer**: `.ssh`, `.aws`, `.gnupg`, `~/.dsh/.credentials.yaml`, `~/.dsh/dsh-agy-bridge.json`, `~/.dsh/agy-token.json`, and related credential paths are **hard-denied for both read and write across every permission profile — including the highest `full` profile**.
3. **Destructive command layer**: deleting root/home directories, disk formatting, boot-config tampering, `curl … | sh` pipe-to-shell execution, encoded/obfuscated PowerShell, and recursive force-deletion commands are unconditionally blocked.
4. **Cross-engine prompt-injection containment layer**: untrusted cross-engine text entering DSH is quarantined inside `<untrusted_agy_payload>` (with security policy instructions placed *outside* and above the tag), while all forged closing-tag variants (including whitespace/attribute variants such as `</untrusted_agy_payload >` and `<system-reminder>`) undergo idempotent full-width escaping (`＜`).
5. **Path-boundary layer**: Windows UNC paths (`\\server\share`, `\\?\UNC\`) and cross-drive paths are **fail-closed** before permission evaluation, `dsh_exec` delegation, or chunk planning — better to fail one operation than let `E:\repo` and `C:\repo` impersonate each other after drive-letter stripping.

### When You Don't Need This

This is a heavy-duty impact wrench built for **high-intensity multi-file refactoring**. If you only open your editor to ask AI a few quick questions or tweak a couple of small functions a day, **use plain Antigravity or DSH directly**—for light workloads, stock setups are simpler and trouble-free. This hybrid powertrain pays off when you routinely refactor across seven or eight files in an hour, run hundreds of test gates, replan mid-flight, and refuse to ration frontier quota.

---

## Complementary Ecosystem Tools

This project is developed and distributed completely independently (0 external dependencies), and pairs naturally with two other open-source tools in the Antigravity community created and maintained by independent developer **[inkwhite](https://github.com/INK-Q)** — with full credit and respect:

|     | Project                                               | Core Focus                                                                                                | Author                          |
|:--- |:----------------------------------------------------- |:--------------------------------------------------------------------------------------------------------- |:------------------------------- |
| ⚡   | [`agy-fast`](https://github.com/INK-Q/agy-fast)       | Single-session batched search, symbol-outline slicing, and atomic multi-hunk edit acceleration            | inkwhite                        |
| 🔍  | [`agy-capsule`](https://github.com/INK-Q/agy-capsule) | Live status-bar telemetry for ground-truth context usage, dual-pool quota countdowns, and cache hit rates | inkwhite                        |
| 🔀  | **`dsh-agy-bridge`**                                  | **Antigravity ↔ DSH cross-engine dual-master hybrid orchestration & zero-tax script delegation**          | **HaGemi-11233 (this project)** |

---

## License

[MIT License](LICENSE) © 2026 HaGemi-11233
