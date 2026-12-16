# gogoagent Agent Guide

Use this file when working on gogoagent. It contains repository-operating
context only; private roadmap, strategy, and planning notes intentionally live
outside this repository.

## Current Agent — Update This Section

Every agent that edits this repository must update this section when it starts
work, and leave it accurate when it hands off. Keep it short and never include
tokens, private transcript contents, personal paths, or customer data.

- Agent: Codex (project move)
- Task: Guard sensitive files in Git and preserve move recovery until shortcuts are saved.
- Started: 2026-12-12
- Status / next step: Complete. Restart Electron to use the new move safeguards.
- Last verification: Typecheck, desktop build, browser tests, simulated SSH moves with real rsync, disconnect and save failures, and `git diff --check` passed.

- Agent: Antigravity CLI (sidecar OOM fix, 2-tier lightweight index, O(N²) & runaway Codex temp-workstream fixes)
- Task: Eliminated sidecar V8 heap OOM (~4 GB), refactored transcript/terminal caching into a 2-tier model (lightweight global v5 index + 32-session on-demand hydration LRU with in-flight deduplication), removed HUD `referenceCorpus` RAM retention, fixed the permanent `session.id !== sessionKey` cache-miss loop and 3s `checkHealth` `"Scanned ..."` loop, eliminated workstream-switching latency (in-place `/view` update, 30s warm detail cache, file-stamp caching for `history.jsonl` and AGY metadata, fast-skip of Claude `progress`/`file-history-snapshot` lines, parallelized HUD bridge scan, HTTP keep-alive in preload), fixed two O(N²) bottlenecks in `buildSnapshotModel` cluster linking and `workstreamLabels` lookup, added `--ephemeral` to `defaultCodexRunner` (`refineLessons.ts`), and filtered/cached internal `/tmp/gogoagent-*` Codex helper rollouts (`codex-v2` ignored entries) to stop self-multiplying fake workstreams.
- Started: 2026-12-14
- Status / next step: Complete — stop the running sidecar and restart (`./start.sh`) so the new sidecar replaces the old process (remember `./start.sh` reuses an existing sidecar unless stopped).
- Last verification: `corepack pnpm typecheck`, `corepack pnpm build`, `git diff --check`, 9 smoke tests (`cross-check`, `workstream-files`, `clean-start`, `codex-sessions`, `claude-session-link`, `agy-sessions`, `workstream-document`, `decision-prompt`, `mobile`), HUD 8-repo/64 MB anatomy heap test (0.8 MB delta), 60-session/10 MB v5 index test (185 KB disk cache, 1.1 MB heap delta), live workstream-switch latency test (9 ms / 0 rescans), and 6,000-session `buildSnapshotModel` + ignored-temp-rollout benchmark (106 ms vs 6,517 ms) all passed.

- Agent: Antigravity CLI (security, bug-fix & UX passes)
- Task: Completed two security/correctness passes (Electron CSP + `gogoagent-sandbox://` frames, remote/project-move scripts, sidecar PTY/files/stores/parsers/Codex runner, Supervisor HUD / Cross-Check, mobile gateway) and a UX polish pass across the desktop shell, light/dark themes, Supervisor HUD, and mobile phone UI.
- Started: 2026-12-13
- Status / next step: Complete — restart sidecar and Electron (`./start.sh`) to pick up all sidecar, Electron protocol/CSP, HUD, mobile UI, and desktop UX changes.
- Last verification: `corepack pnpm typecheck`, `corepack pnpm build`, `node --check services/mobile/public/app.js`, live `preload.cjs` `node:http` GET/POST/401-retry test, `git diff --check`, and smoke tests (`cross-check`, `workstream-files`, `clean-start`, `mobile`, `mobile-lifecycle`, plus earlier full 14-test sweep) passed. `mobile-workspace-smoke` skipped in this environment (`google-chrome` not installed).

- Agent: Antigravity CLI (Supervisor HUD thinking-trace ingestion + readable approvals)
- Task: Added live thinking-trace extraction across AGY (`PLANNER_RESPONSE.thinking`), Claude (`type: "thinking"` blocks), and Codex (`agent_reasoning` / `reasoning.summary`), plus tool metadata (`toolSummary`, `description`, `justification`, `BypassSandbox` / `require_escalated`) feeding both the HUD narrator (`hudNarrative.ts`) and a new plain-English approval translator (`hudApprovalBrief.ts`). Upgraded the HUD Approval card (`supervisorHud.ts`, `renderer.ts`) to lead with a plain-English headline, concise `why` line, noteworthy `impact` bullets (`Runs outside sandbox`, etc.), a collapsed-by-default command/diff toggle (auto-expanded only for `high` risk), and shortened choice buttons (`Approve`, `Always allow`, `Reject`, with full terminal wording on hover).
- Started: 2026-12-16
- Status / next step: Complete — stop any running sidecar and run `./start.sh` so both the updated sidecar and desktop HUD load cleanly.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `corepack pnpm@10.6.0 test:cross-check` (incl. AGY/Claude/Codex thinking-trace extraction, readable approval briefs, cached Codex translation, and compiled HUD srcdoc syntax/CSP), `corepack pnpm@10.6.0 test:decision-prompt`, and `git diff --check` passed.

- Agent: Antigravity CLI (Supervisor HUD v1 + xterm.js TUI rendering fixes)
- Task: Built and reviewed HUD v1 (`Goal` + `Before → Now` Steps + Approval attached to `Now`) using `defaultCodexRunner` (`codex exec --ephemeral --output-schema`) with shared disk-load deduplication, active/settled phase bucketing, deferred cooldown flushing, current-turn activity scoping, title-stable step IDs, and closed-HUD polling suppression. Also fixed xterm.js TUI rendering corruption (especially for `agy`, plus `claude`/`codex`): disabled `convertEol` on live PTYs, added `@xterm/addon-unicode11` + active-only `@xterm/addon-webgl` (with DOM fallback on context loss), tightened `lineHeight` to `1.1` with a Linux monospace stack, preserved fresh `agy` startup ANSI sequences, and added `altScreenMode` tracking + 1-col `SIGWINCH` bounce (`forceRedraw`) in `terminalHost.ts` for clean re-attaches.
- Started: 2026-12-15
- Status / next step: Complete — stop any running sidecar and run `./start.sh` so both the updated sidecar (`hudNarrative.ts`, `terminalHost.ts`) and desktop (`supervisorHud.ts`, `renderer.ts`, new xterm vendor addons) load cleanly.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `corepack pnpm@10.6.0 test:cross-check`, `corepack pnpm@10.6.0 test:decision-prompt`, and `git diff --check` passed.

- Agent: Antigravity CLI (previous session)
- Task: Build resizable sandboxed Webview Supervisor HUD (`<iframe sandbox="allow-scripts">` + nonce `postMessage` bridge) beside the Terminal with live `.jsonl` telemetry (`Where We Are`, `What's Going On`, plain-English `Yes/No` approval briefs, expandable inline diffs) and quiet-by-default Two-Tier `Regression Watch` (Tier-1 live `.jsonl`/git detectors + Tier-2 headless background orthogonal verifier).
- Started: 2026-12-11
- Status / next step: Complete — restart sidecar + Electron so `/workstreams/:id/hud`, `/workstreams/:id/hud/deep-check`, and the resizable Webview HUD load.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `corepack pnpm@10.6.0 build`, `corepack pnpm@10.6.0 test:cross-check`, `corepack pnpm@10.6.0 test:workstream-files`, and `git diff --check` passed.

## Product

gogoagent is a local-first operations console for long-running AI coding
workstreams. Its core job is to help a user see what needs attention,
understand a workstream, and safely continue or hand it off.

Prioritize attention, context recovery, safe terminal lifecycle, and local
trust. Do not turn it into a general task manager, visual editor, hosted team
workspace, or generic agent launcher without explicit direction.

## Repository Map

- `apps/desktop/`: Electron main process, preload bridge, and renderer.
- `services/sidecar/`: loopback service that owns PTYs, terminal logs,
  transcript indexing, and workstream state.
- `packages/shared/`: shared TypeScript types.
- `scripts/`: developer utilities.

Read `README.md` and `DEVELOPMENT.md` before making non-trivial changes.

## Naming and Data Rules

- Product name: `gogoagent`.
- Packages: `@gogoagent/*`.
- Renderer bridge: `window.gogoagent`.
- Environment variables: `GOGOAGENT_*`.
- Runtime data: `~/.gogoagent` and `~/.cache/gogoagent`.
- The remaining `spool.*` LocalStorage code is an intentional migration. Do
  not remove it without an explicit data-migration decision.

Do not commit terminal logs, transcript caches, secrets, personal paths, or
generated `dist/` and `node_modules/` content.

## Lifecycle and Security Invariants

- The sidecar owns live PTYs. Renderer-only restart should preserve them;
  sidecar exit intentionally ends them.
- The sidecar owns the opt-in phone gateway. Closing the desktop leaves phone
  access available; explicit Stop or sidecar exit ends the gateway.
- Use `./start.sh` for the full app. `./start.sh --frontend` only works with a
  running gogoagent sidecar.
- The sidecar is loopback-only and authenticates every route except `/health`
  with a per-run token held by preload.
- Do not expose that token to the renderer, add permissive CORS, or restore a
  generic renderer-to-sidecar request bridge.
- New sidecar actions should receive a narrow named preload method and an
  explicit renderer type, not an arbitrary path/method escape hatch.

## Development Workflow

From the repository root:

```bash
corepack pnpm install
corepack pnpm typecheck
corepack pnpm --filter @gogoagent/desktop build
git diff --check
```

Before handoff, report the checks that passed and any lifecycle, migration, or
environment caveats. Preserve unrelated working-tree changes; do not reset or
delete them.
