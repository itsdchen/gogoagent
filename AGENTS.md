# gogoagent Agent Guide

Use this file when working on gogoagent. It contains repository-operating
context only; private roadmap, strategy, and planning notes intentionally live
outside this repository.

## Current Agent — Update This Section

Every agent that edits this repository must update this section when it starts
work, and leave it accurate when it hands off. Keep it short and never include
tokens, private transcript contents, personal paths, or customer data.

- Agent: Antigravity CLI (Runtime + dev/build speed pass & IDE/Reader/sidebar review fixes)
- Task: (A) Fixed four review issues in Codex's IDE launcher, Reader image preview, and sidebar changes (`openLocalEditor` 1.5 s post-spawn grace window so foregrounded IDEs don't hang IPC, `mif1`/`msf1` AVIF compatible-brand sniffing, subdirectory markdown image repo-root fallback, zero-dimension image & moved-project `#terminal-editor` guards). (B) Implemented app runtime + build/test speedups: (1) TypeScript `"incremental": true` with `.tsbuildinfo` in `node_modules/.cache/gogoagent/` plus `scripts/ensure-workspace-build.mjs` (parallel `--typecheck` and fingerprint-cached incremental builds across all `package.json` `test:*` scripts, eliminating redundant `corepack pnpm` + `@gogoagent/shared` rebuilds), (2) bounded `GET /workstreams/:id/overview-excerpts` (`services/sidecar/src/lib/overviewExcerpts.ts`, cached 60 s in `renderer.ts` with 404 fallback) so Overview transfers ~1–2 KB instead of tens of MB of full session JSON, (3) raw binary image streaming on `POST /workstreams/:id/read-file?binary=1` -> `Uint8Array` + `Blob`/`URL.createObjectURL` with deterministic `URL.revokeObjectURL` cleanup, (4) sidecar state-key-cached `GET /mobile/dashboard` with `ETag`/`304` proxied by `services/mobile` (404 fallback preserved), and (5) lightweight `GET /projects/:id/root` for instant IDE launches.
- Started: 2026-12-18
- Status / next step: Complete — restart sidecar + Electron (`./start.sh`) when ready.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `test:performance`, `test:workstream-files`, `test:cross-check`, `test:workstream-document`, `test:clean-start`, `test:remote-attach`, `test:mobile`, `test:mobile-lifecycle`, `test:launcher-port`, `test:decision-prompt`, and `git diff --check` passed.

- Agent: Codex (desktop editor shortcuts)
- Task: Rename the launcher beside + Terminal to IDE.
- Started: 2026-12-18
- Status / next step: Complete. Reload the desktop window to see the label.
- Last verification: Desktop build, built HTML label check, and `git diff --check` passed.

- Agent: Codex (Reader images)
- Task: Preview workstream images through the existing scoped file reader.
- Started: 2026-12-18
- Status / next step: Complete. Restart the sidecar and Electron after finishing live terminal sessions.
- Last verification: Typecheck, desktop and sidecar builds, Reader, AGY and cross-check smoke tests, `git diff --check` and Linux Electron previews of seven formats at four window sizes passed.

- Agent: Codex (sidebar controls)
- Task: Add quick archive and undo, then replace pin order buttons with drag-to-reorder.
- Started: 2026-12-18
- Status / next step: Complete. Reopen Electron with `./start.sh --frontend` while the sidecar runs.
- Last verification: Typecheck, desktop build, `git diff --check` and 38 synthetic Electron checks passed, including native drag, keyboard ordering, saved pins, archive and undo.

- Agent: Antigravity CLI (Performance pass + review rounds 1 & 2 fixes)
- Task: Implemented the performance plan and resolved all 6 first-pass findings plus all 3 second-pass timing findings from `performance-review.md`: (1) shared verified UI build cache (`scripts/ensure-ui-build.mjs`) with single `@gogoagent/shared` compile, parallel desktop/mobile builds, `AbortController` + `Promise.allSettled` + `SIGTERM`/`SIGKILL` sibling cleanup on failure, live-PID lock preservation (never stealing while owner PID is alive, dead-PID/corrupt-lock recovery, and `{ pid, token }` ownership verification before releasing), (2) streaming NUL-delimited `git status` in `services/sidecar/src/lib/workstreamFiles.ts` with `SIGKILL` timer kept armed until child `close` and `partial` propagated through `preload.cts` into Reader UI, (3) `apps/desktop/src/renderer/sessionCache.ts` (`WeakMap` predicates, reverse-scan Overview digests, 32 MiB LRU `BoundedSessionCache`, 30 s idle sweeps), (4) `apps/desktop/src/renderer/desktopSync.ts` (`WorkstreamViewWriter` queuing latest terminal + acknowledging document-only updates only after `changeVisit.ready` so delayed detail fetches never lose the previous-visit baseline, and `HealthPollTracker` + starting the 3 s health poll in `boot()`'s `finally` block so slow startups never double-load projects/terminals), (5) mobile conditional `ETag`/`304` dashboard + incremental `offset`/`logId` terminal log reads with UTF-8 holdback and split ANSI stitching, and (6) disposable-workspace `scripts/performance-smoke.mjs` covering all regressions without touching the real checkout.
- Started: 2026-12-17
- Status / next step: Complete — restart sidecar + Electron (`./start.sh`) to pick up the updated sidecar, mobile gateway, and desktop UI. Untested in this environment: `test:mobile-workspace` (`google-chrome` not installed), physical macOS launch/interaction timings, and sustained 15-terminal interactive soak.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `test:performance`, `test:workstream-files`, `test:workstream-document`, `test:cross-check`, `test:clean-start`, `test:remote-attach`, `test:launcher-port`, `test:mobile`, `test:mobile-lifecycle`, and `git diff --check` passed.

- Agent: Antigravity CLI (Overview/sidebar/HUD/legacy-helper review fixes)
- Task: Reviewed the latest Overview/sidebar/HUD/legacy-helper changes and fixed three edge cases: (1) auto-expanded `sidebarPages[scope]` in `renderProjectsList` when `selectedProjectId` sits past the current page so Quick Switcher / Follow-up investigation jumps reveal the selected card, (2) made `legacyStartTimes` in `buildWorkstreams.ts` track `Math.max(previousEnd, itemEnd)` with `Number.isFinite` guards so overlapping short legacy helpers can't move `previousEnd` backwards, and (3) cleared `offscreenApprovalId` in `supervisorHud.ts` on workstream/approval transitions so stale offscreen state never flashes `Needs approval` (with regression test in `cross-check-smoke.mjs`).
- Started: 2026-12-17
- Status / next step: Complete — restart sidecar + Electron (`./start.sh`) when ready.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `test:codex-sessions`, `test:cross-check`, and `git diff --check` passed.

- Agent: Antigravity CLI (REVIEW-2026-12-16 round-3 retest fixes)
- Task: Resolved all 6 second-retest findings in `docs/REVIEW-2026-12-16.md`: (7a) hashed Git references (`readGitRefsDigest` via `git for-each-ref` + `HEAD`) into move fingerprints and verified final branch/tag/HEAD parity before desktop publish so deleting a branch after an interrupted shared-clone move forces a fresh transfer and never restores deleted branches, (7b) computed shared-Git space estimates from ONLY the selected checkout's reachable/indexed objects (`estimatePortableGitPackBytes` via `git cat-file --batch-check=%(objectsize:disk)`) for both preview and desktop free-space checks, (1) removed free-form PTY text UUID matching from `resolveLatestBuilderJsonl` so quoting another session's ID in terminal text never switches HUD ownership (requiring indexed ownership, explicit `resumeSessionId`, or unambiguous single builder), (5a) marked >32 MiB Claude transcripts as `partialHistory`/`oversized` (`transcript-context-v3`) and added byte-0 streaming `extractClaudeMessagesAroundTarget` so **Open at message** opens early passages anywhere in >32 MiB files both before and after +1,600 messages, (5b) removed duplicate `runTranscriptFullSearch` call from `loadAllTranscriptSessionsForSearch` and deduplicated by `(scopeKey, query)`, and (3) extended Codex `session_meta` header line support to `MAX_CODEX_HEADER_LINE_CHARS` (4 MiB, `codex-v5` cache stamp) with explicit warning when exceeded.
- Started: 2026-12-16
- Status / next step: Complete — stop any running sidecar and run `./start.sh` so both the updated sidecar and Electron desktop load cleanly.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `test:review-2026-12-16` (all 7 original + 12 retest regression cases), `test:cross-check`, `test:codex-sessions`, `test:project-move`, and `git diff --check` passed.

- Agent: Antigravity CLI (REVIEW-2026-12-16 round-2 retest fixes)
- Task: Resolved all 6 remaining retest findings in `docs/REVIEW-2026-12-16.md`: (7a) replaced raw alternate object rsync with reachable/indexed portable Git packs (`collectCheckoutObjectIds` + `buildPortableGitPack` + `syncPortableGitPack`) so origin-only staged files never leak into moved shared clones, (7b) removed `--ignore-existing` and enforced `--checksum` pack repair + offline `git fsck --full` integrity verification before publication (`verifyGitOfflineIntegrity` + desktop staging publish gate), (7c) flagged all `.git/objects/info/alternates` including sibling shared clones inside the same root so moving two repos together stays self-contained offline, (1) prevented concurrent unindexed Codex/Claude builders in the same repo from cross-binding prompts in `supervisorHudEngine.ts` (unique PTY-log session ID binding or wait cleanly), (3) replaced fixed 256 KiB oversized Codex head read with a bounded streaming head reader (up to 4 MiB) + `codex-v4` cache invalidation, (5) wired automatic workstream/session-scoped full-transcript search (`GET /search/messages?workstreamId=...&sessionId=...`) into the desktop Transcript dialog before manual gap loading with direct open-at-message (`aroundMessageId` / `aroundTimestamp`), including >64 MiB rollouts, and skipped caching single hydrated entries exceeding the 48 MiB budget.
- Started: 2026-12-16
- Status / next step: Complete — stop any running sidecar and run `./start.sh` so both the updated sidecar and Electron desktop load cleanly.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `test:review-2026-12-16` (all 7 items + all 6 retest regression cases), `test:cross-check`, `test:codex-sessions`, `test:project-move`, and `git diff --check` passed.

- Agent: Codex (desktop visuals)
- Task: Put recent activity first in Overview, simplify the working document, unify Ask and condense secondary sections.
- Started: 2026-12-16
- Status / next step: Complete. Reopen Electron with `./start.sh --frontend` while the sidecar runs.
- Last verification: Desktop build, typecheck, working document and cross-check smoke tests, isolated Electron Overview checks in both themes across three widths, and `git diff --check` passed.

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

- Agent: Antigravity CLI (REVIEW-2026-12-16 fixes #1–#7 + HUD thinking/approvals)
- Task: Resolved all 7 findings from `docs/REVIEW-2026-12-16.md` plus added byte-budget eviction to `hydratedSessionCache` (48 MiB alongside 32-session cap): (1) strict HUD session ownership & active-builder scoping in `supervisorHudEngine.ts` and `resolveWorkstreamAgyBrainRoots`, (2) distinct omitted vs empty scope + project narrowing in `/lessons/refine` and `refineJobs.ts`, (3) bounded head+tail parsing for >64 MiB Codex rollouts with `partialHistory` and `codex-v3` cache invalidation, (4) nested Git inspection & omission inside `datasets/` in `project-move.mjs`, (5) full-transcript streaming search (`searchCodexTranscriptFile` / `searchClaudeTranscriptFile`), `?full=1` / `?aroundMessageId` / `?aroundTimestamp` session detail loading, and inline transcript gap UI, (6) worker-level on-demand hydration/release in `dryRunRefine` & `startRefineJob`, and (7) external Git alternates detection + self-contained object copy (or explicit Git omission) in `project-move.mjs` and desktop move UI. Also includes live thinking-trace extraction and plain-English Approval cards in HUD v1.
- Started: 2026-12-16
- Status / next step: Complete — stop any running sidecar and run `./start.sh` so both the updated sidecar and Electron desktop load cleanly.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `test:review-2026-12-16` (all 7 review regressions), `test:cross-check`, `test:codex-sessions`, `test:project-move`, `test:decision-prompt`, and `git diff --check` passed.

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
