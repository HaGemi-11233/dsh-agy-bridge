# DSH-AGY-Bridge

[Teaser](https://www.bilibili.com/video/BV1efCBzbEqP) · Official video (coming soon)
<!-- EP1_VIDEO_URL Replace the placeholder above with [Official video](URL) -->

**Let Gemini make design decisions and DeepSeek carry them out. Start from either side.**

Connect **Google Antigravity (AGY)** and **DeepSeek Harness (DSH)**. When renaming an API, let Gemini decide which old calls must still work. DeepSeek finds callers, updates the code and runs tests. Gemini checks for omissions. Give the instructions in one window.

**What can you save?** Delegating searches and test runs can stretch your Gemini quota. In the author's heavy development sample, the same AGY quota could cover [an estimated 3–5 times as much comparable work](#quota-estimate). DeepSeek charges are separate. For quick questions or one-line edits, staying in one session may be faster.

[Install with AI](#install) · [First task](#first-task) · [Reduce usage](#reduce-usage) · [Plugin settings](#plugin-settings) · [Manual installation](#manual-installation) · [Troubleshooting](#troubleshooting) · [中文](README.md)

Experienced agent users can jump to [both directions](#both-directions), [permissions](#permissions), [session history](#resume-a-conversation), [tools](#tools-and-protocols) or [release history](#release-history).

## Install

Open AGY and DSH and make sure both can respond. **Paste this into either one, once.** Prefer the terminal? See [manual installation](#manual-installation).

```text
Install this bridge using “Manual installation” in README.en.md. Check prerequisites, preview the plan, keep default permissions and existing global settings, then tell me how to restart and verify. https://github.com/HaGemi-11233/dsh-agy-bridge
```

Confirm when prompted. **Restart DSH first, then reload AGY** and try a new chat.

> The bridge runs locally, but either host can send prompts, code and tool output to its model provider.

## First task

Choose a familiar project and try one of these read-only prompts.

**From AGY**

> Ask DSH to find the test entry point and the smallest relevant test command in this workspace. Cite the source paths. Do not edit files or run tests. Verify the result and recommend the first test to run after an API change.

**From DSH**

> Find one public interface and ask Gemini through the bridge which callers a rename would affect. Read only. Separate findings verified in the repository from decisions that need my input.

Verify that both sides used the same project and that the paths and commands exist. Before enabling writes, specify allowed files, acceptance tests and when to stop. Check concurrent edits with `bridge_plan_chunks` before dispatch.
## Reduce usage

Add this to a development request in AGY.

> Set the scope and acceptance criteria. Ask DSH to inspect the code, make the changes and run relevant tests. Return only the change list, test results and open decisions. Include the key error on failure and keep full logs locally for review.

- Continue in the same execution session to avoid repeating context.
- Compare **AGY quota, DeepSeek charges and retries** for the same task. A fixed subscription can cost the same even when your quota lasts longer.

## Both directions

Each host keeps its own sessions, tools and permissions.

| Starting point | How the task moves |
| --- | --- |
| AGY → DSH (MCP) | Gemini sets compatibility requirements → DeepSeek updates callers and runs tests → Gemini verifies the result |
| DSH → AGY (ACP or CLI) | DeepSeek finds affected callers → Gemini reviews compatibility risks → DeepSeek implements the changes |

## Plugin settings

**Tell your AI what to change.** For example, “Group sessions by project, keep automatic refresh on, and disable quota and usage queries. Leave permissions unchanged.” See the [settings, defaults and available options (Chinese)](docs/settings.md).

The panel groups sessions by time and enables automatic refresh and usage queries by default. To change these preferences in AGY, open **CLI 会话 (DSH) → 插件设置** and click **保存** to save.

## Permissions

New DSH sessions default to `workspace-write` and `ask`. AGY hooks preapprove selected bridge queries only. Other operations follow host policy, including existing global grants. Review scripts before execution. Routing uses rules by default. Opting into model classification may transmit excerpts and file names and incur charges. See [routing](docs/routing-rules.md) and [permissions](docs/install-channels.md).

## Quota estimate

The estimated 3–5× workload per AGY quota depends on what can be delegated and how much work AGY would need to perform the delegated tasks itself.

The following weights are an analytical assumption, independent of provider billing rules. A and D are in millions of weighted tokens.

```text
Weighted usage = uncached input + 0.1 × cache reads + 5 × output
A = 22.94 on AGY
D = 105.65 delegated to DSH
Estimated workload multiplier = (A + D × k) / A
```

Here `k` is the fraction of D that AGY would consume to do the same work. At 50%, the calculation assumes AGY could finish the delegated portion with half the weighted usage.

| Assumed k | Estimated AGY-only usage (millions) | Work per AGY quota |
| --- | ---: | ---: |
| 50% | 75.8 | 3.30× |
| 65% | 91.6 | 3.99× |
| 80% | 107.5 | 4.68× |

These are three scenarios for one sample. To test your own workload, start both runs at the same commit with identical instructions and acceptance tests. Track usage on both sides, elapsed time and retries.

<details>
<summary>A separate observation about the 91% input reduction</summary>

In a separate ACP session, the author observed 24,250 input tokens on the first turn and 2,162 on a warm follow-up, about 91% less. This comparison covers two turns only and is excluded from the quota calculation.

</details>

## Resume a conversation

Paste the old session ID into a new chat and try this prompt.

> Here is a DSH session ID. Find my last request, compare it with the current code and tell me what is done and what still needs verification.

If you don't have the ID, search by project and keyword first. Ask for the specific turn if a command failed. Open linked images and videos separately.

<details>
<summary>Turn ranges, continuation and index sync</summary>

1. Find DSH or AGY sessions with `dsh_dialogue_library` using `list` or `search`. The current workspace is the default. Page with `cursor`.
2. Pass the returned `provider` and `sessionId` to `dsh_quote_session` with `view="dialogue"`. Limit the slice with `fromTurn` and `toTurn`. Text appears once in `content`. Resume truncated output with `nextTurn` or read the archive from `nextLine`.
3. Verify current behavior in source. For one turn's commands and outputs, use `view="evidence"` and `turn`. Open referenced images and videos separately.
4. For missing entries, authorize `dsh_dialogue_sync` and check its `jobId` with the library's `status` action. Opening the sidebar does not rebuild the archive.

</details>

## Manual installation

AGY App, IDE and CLI [share local credentials](https://antigravity.google/docs/install/?tab=ide). A separate CLI sign-in is usually unnecessary. If the CLI reports that you are signed out, run `agy login` under the same OS account. The installer and `doctor` only check the CLI version.

Use the same OS account for both apps. Prepare Git, Node.js 20+, DSH and a signed-in Antigravity installation. Calls from DSH to AGY need the `agy` CLI. Keep the checkout in place because DSH links to it. The bundled UI is prebuilt and installation needs no `npm install`.

```sh
node --version
agy --version
git clone https://github.com/HaGemi-11233/dsh-agy-bridge.git
cd dsh-agy-bridge
node scripts/install.mjs --dry-run
```

Check the target DSH profile, AGY plugin directory and permissions. With multiple profiles, append `--profile=NAME` to both preview and installation commands. Run `node scripts/install.mjs` and confirm the proposed changes.

**Restart DSH first, reload the Antigravity window, then start a new chat.** Run `npm run doctor` in the checkout to check links and connectivity. See [installation channels and permissions](docs/install-channels.md) for standalone packages and permission changes.

## Troubleshooting

- **Disconnected hosts** — Run `npm run doctor`, check the profile and plugin versions, restart DSH and reload AGY in a new session.
- **Old behavior after updating** — Run `node scripts/install.mjs --dry-run` from the updated checkout, check for drift, reinstall and restart both hosts.
- **Missing history** — Check the provider, workspace grants and sync status. Run `node scripts/sync-dialogue-library.mjs --check-capabilities`. If you see `ZSTD_DECODER_UNAVAILABLE`, restore decoder support and retry incremental sync.
- **Missing zero values or empty lists** — Request `verbose: true` for diagnostics.
- **Uninstall** — Preview `node scripts/install.mjs --uninstall --dry-run`, then remove `--dry-run` to proceed. Global settings remain by default. If you enabled broad permissions, review [the restoration scope](docs/install-channels.md) before adding `--restore-perms`.

## Tools and protocols

<details>
<summary>Show all 23 tools and long-running tasks</summary>

The DSH plugin listens on `127.0.0.1`. AGY connects through MCP. In the other direction DSH uses ACP or the CLI. ACP can reuse a session when directory, model and turn limits allow. On rollover it carries forward excerpts. Cache reuse across models is not guaranteed.

| Start in | Purpose | Tools |
| --- | --- | --- |
| DSH | Route tasks and validate parallel edits | `agy_route`, `bridge_plan_chunks` |
| DSH | Dispatch and steer | `agy_run`, `agy_steer` |
| DSH | Manage background jobs | `agy_status`, `agy_wait`, `agy_cancel` |
| DSH | Inspect connection, read and answer requests | `agy_bridge_status`, `agy_bridge_inbox`, `agy_bridge_reply` |
| AGY | Create sessions, send tasks and cancel turns | `dsh_create_session`, `dsh_send_message`, `dsh_cancel_turn` |
| AGY | Read updates, wait and browse sessions | `dsh_context`, `dsh_wait`, `dsh_cli_sessions` |
| AGY | Search, quote and sync | `dsh_dialogue_library`, `dsh_quote_session`, `dsh_dialogue_sync` |
| AGY | Notify, ask and request approval | `dsh_notify`, `dsh_ask`, `dsh_approve` |
| AGY | Run a reviewed script locally | `dsh_exec` |

For long tasks, keep the `jobId` from `agy_run` with `async: true`. Check both `waitStatus` and `taskStatus`. If the wait expires while the task is running, wait again on the same ID. In AGY, use `dsh_wait` with `targets` for batch waits or `waitMode: "turn_end"` for one full turn. Pass `sinceSeq` to `dsh_context` for updates.

</details>

## Release history

<details>
<summary>Show 12 versions from v0.2.0 through v0.3.0</summary>

| Version | Changes |
| --- | --- |
| v0.2.0–v0.2.1 | Initial two-way delegation, Windows packaging fixes and Chinese default README. |
| v0.2.2 | Steering, cancellation, stall detection, quota UI and cross-platform release checks. |
| v0.2.3 | IDE host adapter, panel updates and doctor checks. |
| v0.2.4 | Smaller tool schemas and discovery responses, cleaner replay UI. |
| v0.2.5 | Persistent task progress, test summaries, batch waits and budget handoff. |
| v0.2.6 | Compatible PreToolUse responses for AGY. |
| v0.2.7 | Turn-end waits, incremental deduplication, public progress, session targeting and installation drift checks. |
| v0.2.8 | Turn-level quotes, background jobs, separate wait and task states and conditional early returns. |
| v0.2.9 | Fixed early wait timer exit on Node 20. |
| v0.2.99 | Searchable dual-host library, incremental sync, compact responses and resumable single-copy quotes. |
| v0.3.0 | Set or reset session grouping, automatic refresh and usage queries in the panel. |

[Tags](https://github.com/HaGemi-11233/dsh-agy-bridge/tags) · [DSH definitions](dsh-plugin/lib/dsh-tools.mjs) · [AGY definitions](agy-plugin/bin/dsh-bridge-mcp.mjs)

</details>

<details>
<summary>Optional three-host preview</summary>

The dual bridge works independently. To try Codex, prepare a sibling `dsh-agy-codex` checkout, Node.js 22+ and the Codex CLI. Preview with `npm run upgrade:tri -- --dry-run` in this checkout. Check backup and destination paths, then switch with `npm run upgrade:tri`. Avoid loading both bridges together. Run `node scripts/install.mjs --rollback-legacy` in the three-host checkout to restore the dual bridge. The Codex client remains installed.

</details>

<details>
<summary>Development</summary>

Run `npm test`, `npm run risk:scan` and `node scripts/pack-release.mjs --dry-run --skip-tests`. For UI changes, run `npm ci` and `npm run build:ui`. See [ACP notes](docs/acp-protocol-notes.md) and [workspace layout](docs/colab-workspace.md).

</details>

A tribute to [inkwite](https://github.com/INK-Q) for [agy-fast](https://github.com/INK-Q/agy-fast) and [agy-capsule](https://github.com/INK-Q/agy-capsule) projects.

[MIT License](LICENSE) © 2026 HaGemi-11233

[![CI](https://github.com/HaGemi-11233/dsh-agy-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/HaGemi-11233/dsh-agy-bridge/actions/workflows/ci.yml)
[MIT](LICENSE) · [Releases](https://github.com/HaGemi-11233/dsh-agy-bridge/releases)
