# gogoagent Agent Guide

Use this file when working on gogoagent. It contains repository-operating
context only; private roadmap, strategy, and planning notes intentionally live
outside this repository.

## Current Agent — Update This Section

Every agent that edits this repository must update this section when it starts
work, and leave it accurate when it hands off. Keep it short and never include
tokens, private transcript contents, personal paths, or customer data.

- Agent: Codex (direct desktop resume)
- Task: Reopen saved agent conversations without a repository review or automatic context. Keep manual context available.
- Started: 2026-12-19
- Status / next step: Complete. Reopen the desktop with `./start.sh --frontend` while the sidecar runs. New launches and phone review are unchanged.
- Last verification: Typecheck, desktop build, desktop review (stub Antigravity in a dirty Git repo), Antigravity and Codex session tests, Claude session linking, clean start, workstream switching and `git diff --check` passed.

- Agent: Codex (Cursor and launch availability)
- Task: Add Cursor to IDE choices and disable undetected IDEs and terminal agents.
- Started: 2026-12-19
- Status / next step: Complete. Restart the sidecar and Electron when live terminals can end. Agent detection uses the terminal host's login shell at startup and reconnect.
- Last verification: Typecheck, workspace build, desktop review, workstream switching, document search, workstream files, cross-check, clean start, remote attach, launcher port, performance and `git diff --check` passed. Cursor launches used stubs and the macOS bundle check was simulated.

- Agent: Antigravity CLI (December 19 follow-up fixes for remaining picker, Reader, gitignore, and concurrency review findings)
- Task: Resolved all 5 remaining review findings from `docs/WORKSTREAM_DOCUMENT_SEARCH.md` and `docs/WORKSTREAM_SWITCHING.md`: (1) `Ctrl/Cmd+Shift+L` `Enter` now flushes and waits for pending sidecar file searches when selection has not been moved manually (`switcherPendingEnter` / `switcherFileSearchFlush`), cancelling cleanly on query/arrow/picker/workstream changes (`apps/desktop/src/renderer/renderer.ts`); (2) Reader recent file rows bind directly to `data-recent-file-path` instead of array indices, and pruning deleted recent entries redraws `#reader-recent-list` immediately (`apps/desktop/src/renderer/renderer.ts`); (3) sidecar partial-index fallback only runs the direct filesystem path probe in non-Git directories (`isGitRepo: false`), keeping `.gitignore` behavior identical across small and >60k-file Git repos while preserving explicitly saved files (`services/sidecar/src/lib/workstreamFiles.ts`); (4) HTTP 409 document save conflicts clear the in-flight save marker and rebase the latest server document into the form (merging unrelated external sections like `Findings` before retry and preserving `sourceKey`/`initialProposal` on review conflicts); (5) `rebaseManualDraftOntoDocument` retains unresolved `conflictSections` (and their pre-conflict base) across subsequent unrelated external updates until resolved or matching; and (6) added automated regressions in `scripts/workstream-files-smoke.mjs`, `scripts/workstream-document-search-smoke.mjs`, and `scripts/workstream-switching-smoke.mjs`.
- Started: 2026-12-19
- Status / next step: Complete — restart sidecar + Electron (`./start.sh`) to pick up the updated sidecar search and desktop UI.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `test:workstream-files`, `test:document-search`, `test:workstream-switching`, `test:desktop-review`, `test:performance`, `test:workstream-document`, `test:cross-check`, and `git diff --check` passed.

- Agent: Antigravity CLI (December 19 retest follow-up fixes across `WORKSTREAM_DOCUMENT_SEARCH.md`, `WORKSTREAM_SWITCHING.md`, and `REVIEW-2026-12-18.md`)
- Task: Resolved all 8 remaining review findings: (1) `Ctrl/Cmd+Shift+L` picker tracks `switcherUserMovedSelection` so async results jump highlight to the #1 best match unless the user moved selection with arrows, stops re-merging stale `readerSuggestedFiles` once an authoritative sidecar search completes (pruning deleted recents), and displays a distinct partial-scan empty state when zero matches return from an incomplete index (`apps/desktop/src/renderer/renderer.ts`); (2) sidecar `searchWorkstreamFiles` probes exact relative paths + targeted `git ls-files` matches whenever `index.partial` is true and validates candidates in batches up to 1,000 items instead of stopping at 90 (`services/sidecar/src/lib/workstreamFiles.ts`); (3) manual working-document drafts record `baseSections` and run a three-way rebase (`rebaseManualDraftOntoDocument`) on external updates, delayed suggestion saves, and Cancel restores—preserving external `Findings` edits and accepted `Overview` changes while showing inline conflict comparisons when the same section changed in both places (`apps/desktop/src/renderer/desktopSync.ts`, `apps/desktop/src/renderer/renderer.ts`); (4) Ask suggestion reviews carry `sourceKey` + `initialProposal` so clicking `Review article edit` on the same reply reopens user edits intact and clicking another reply while edited warns instead of overwriting; (5) enforced the sidecar's 2,000-char Ask budget in the desktop composer with live remaining-space status and safe Reader note trimming/guarding (`openReaderInKnowledgeDesk`); (6) waited for the preferred IDE toolbar label update in `scripts/desktop-review-smoke.mjs` and added automated regressions in `scripts/workstream-files-smoke.mjs`, `scripts/workstream-document-search-smoke.mjs`, and `scripts/workstream-switching-smoke.mjs`.
- Started: 2026-12-19
- Status / next step: Complete — restart sidecar + Electron (`./start.sh`) to load the updated sidecar search and desktop UI.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `test:workstream-files`, `test:document-search`, `test:workstream-switching`, `test:desktop-review`, `test:performance`, `test:workstream-document`, `test:cross-check`, and `git diff --check` passed.

- Agent: Antigravity CLI (`WORKSTREAM_DOCUMENT_SEARCH.md` implementation & Electron acceptance suite)
- Task: Implemented `docs/WORKSTREAM_DOCUMENT_SEARCH.md`: (1) added lightweight cached per-root filename index and `searchWorkstreamFiles` in `services/sidecar/src/lib/workstreamFiles.ts` (streaming `git ls-files -z --cached --others --exclude-standard` respecting `.gitignore` with bounded non-Git recursive walk fallback, `.git/index`+`.git/HEAD`+root mtime invalidation, on-demand miss refresh, canonical `realpath`+`stat`+sensitive-file+root-scope validation before returning, exact-filename/path-first ranking with saved/recency tie-breaks, and deduplication), (2) added `GET /workstreams/:id/search-files` in `services/sidecar/src/index.ts` merging persisted `readingFilesByWorkstream` + recent suggestions + index, (3) exposed `workstreams.searchFiles` in `apps/desktop/src/electron/preload.cts` and `apps/desktop/src/renderer/global.d.ts`, (4) wired debounced async file search into `Ctrl/Cmd+Shift+L` in `apps/desktop/src/renderer/renderer.ts` (preserving views/terminals/8 recent docs on empty query, showing relative paths, distinguishing unfinished search from `No matches`, keeping selection steady as results arrive, discarding stale mid-switch responses, and falling back cleanly on older sidecars), and (5) added unit tests in `scripts/workstream-files-smoke.mjs` and headless Electron acceptance suite `scripts/workstream-document-search-smoke.mjs` (`test:document-search`).
- Started: 2026-12-19
- Status / next step: Complete — restart sidecar + Electron (`./start.sh`) to pick up `/workstreams/:id/search-files` and the updated picker.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `test:document-search`, `test:workstream-files`, `test:workstream-switching`, `test:desktop-review`, `test:performance`, `test:cross-check`, and `git diff --check` passed.

- Agent: Codex (desktop follow-up review)
- Task: Retest the five outstanding picker, Reader and concurrent save cases in isolated Electron sessions.
- Started: 2026-12-19
- Status / next step: All five cases passed. A failed search can still open the provisional match on Enter. See `docs/WORKSTREAM_DOCUMENT_SEARCH.md`. Documentation only.
- Last verification: Linux typecheck, workspace build, seven smoke suites, independent Electron retests and diff checks passed for the five cases. Physical macOS and real IDE launches untested.

- Agent: Antigravity CLI (`WORKSTREAM_SWITCHING.md` review fixes + `REVIEW-2026-12-18.md` retest follow-ups)
- Task: Resolved all 5 desktop review findings in `docs/WORKSTREAM_SWITCHING.md` plus the 2 follow-ups in `docs/REVIEW-2026-12-18.md`: (1) single-section review saves merge only the reviewed section onto the latest server document and display both versions side-by-side if the same section changed externally, (2) per-workstream `documentDraftVersionByWorkstream` + `documentSavesInFlight` keep newer typing during delayed saves, advance `baseRevision` without falsely flagging your own in-flight save, and refresh Save/Cancel controls in `finally` regardless of `selectionVersion`, (3) suspended manual document drafts (`suspendedManualDraft` in `DocumentDraftState`) stay separate when opening an Ask/parent suggestion so Cancel restores them and Save merges the accepted section while keeping edits to other sections, (4) `settleTerminalAtBottom` checks active terminal/view/dialog state independently of `scrollGeneration` so `fitTerminalView` scrolling never cancels focus when jumping from sidebar search or Ask, (5) Reader `Send notes -> Ask read-only` appends notes alongside any existing unsent Ask question instead of replacing it, (6) `openTerminalOnlyView` / `showEmptyDetail` call `updateTerminalEditorVisibility(null)` (+ `.detail-stack.terminal-only #terminal-editor-group { display: none; }`) so draft terminals never show a dead IDE button, and (7) added `GOGOAGENT_TEST_PATH_ONLY_EDITORS=1` macOS bundle isolation in `localEditors.ts` + exact `scrollLeft`/`scrollTop` assertions in `scripts/desktop-review-smoke.mjs` and 5 dedicated Electron regressions in `scripts/workstream-switching-smoke.mjs`.
- Started: 2026-12-19
- Status / next step: Complete — restart Electron (`./start.sh --frontend` or `./start.sh`) to load the updated desktop build.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `test:workstream-switching` (3 acceptance + 5 review regressions), `test:desktop-review` (11 checks incl. draft IDE + scroll offsets + macOS PATH isolation), `test:performance`, `test:workstream-document`, `test:cross-check`, `test:workstream-files`, and `git diff --check` passed.

- Agent: Antigravity CLI (`WORKSTREAM_SWITCHING.md` implementation & headless Electron acceptance suite)
- Task: Implemented `docs/WORKSTREAM_SWITCHING.md`: (1) host+workstream-keyed in-memory Ask and working-document draft preservation (`WorkstreamDraftStore` in `apps/desktop/src/renderer/desktopSync.ts`, restoring open editor/drawer, cursor selection, scroll, and focus across switches, with external-change revision conflict review, per-workstream Ask busy state + generation-guarded late-reply safety, and off-screen draft protection in `editingAnyProject`), (2) `Previous workstream` (`Ctrl/Cmd+Shift+B`) toggling between the two most recently visited eligible workstreams while restoring view, terminal (falling back without spawning if closed), scroll, and focus, (3) `Next waiting` (`Ctrl/Cmd+Shift+J`) cycling amber waiting prompts in full unpaginated active sidebar order and terminal tab order without sending keystrokes, (4) recent-first empty-query Quick switch (`Ctrl/Cmd+Shift+P`) with steady frozen order while open, (5) shortcut wiring across global capture `keydown`, xterm `attachCustomKeyEventHandler`, sandboxed HUD iframe (`supervisorHud.ts`), cross-origin HUD iframe blur on view/workstream transitions (`releaseHudIframeFocus`), and `F1` help (`index.html`), and (6) automated unit + headless Electron acceptance coverage (`scripts/workstream-switching-smoke.mjs` / `test:workstream-switching` and `scripts/performance-smoke.mjs`).
- Started: 2026-12-19
- Status / next step: Complete — restart Electron (`./start.sh --frontend` or `./start.sh`) to load the updated desktop UI.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `test:workstream-switching`, `test:desktop-review`, `test:performance`, `test:cross-check`, `test:workstream-files`, and `git diff --check` passed.

- Agent: Codex (workstream switching proposal)
- Task: Write up draft recovery, previous workstream, next waiting terminal, and recent visits in Quick switch.
- Started: 2026-12-19
- Status / next step: Proposal complete in `docs/WORKSTREAM_SWITCHING.md`, linked from the workstream guide. Shortcut choices are provisional. No application changes.

- Agent: Codex (December 19 desktop retest)
- Task: Recheck the five desktop findings and refresh `docs/REVIEW-2026-12-18.md`.
- Started: 2026-12-19
- Status / next step: All five original cases passed. Documented draft IDE visibility and macOS test isolation follow-ups. No application changes.
- Last verification: Typecheck, desktop review, workstream files, performance, independent Linux Electron fixtures, and `git diff --check` passed.

- Agent: Antigravity CLI (`REVIEW-2026-12-18.md` fixes, UX follow-ups & headless Electron regressions)
- Task: Resolved the blocker and all four findings plus three UX follow-ups from `docs/REVIEW-2026-12-18.md`: (0) allowed `blob:` only in desktop `img-src` (`apps/desktop/src/renderer/index.html`, leaving isolated HTML/HUD sandbox CSPs untouched), (1) prevented rename/status/working-document edits while a workstream archive is pending (`pendingArchives`) while keeping other workstreams editable, (2) added `ArchiveUndoTracker` (`apps/desktop/src/renderer/desktopSync.ts`) so Undo follows user-action order (`Archived <name> · Undo`, restores the newest initiated archive regardless of response arrival order, and keeps prior completed archives undoable if a newer request fails), (3) validated `readerTerminalId` via `resolveWorkstreamTerminalId` (with closed-terminal fallback) before restoring or refreshing Reader previews while preserving workstream root checks, (4) raised bounded Git image candidates to 160 (`MAX_STAT_CANDIDATES = 240`) and set `partial: true` whenever doc/image caps overflow in `services/sidecar/src/lib/workstreamFiles.ts`, (5) reserved sidebar Archive button space (`pointer-events: none` instead of `display: none`) so long titles keep identical truncation on hover/focus, (6) remembered the last successful IDE (`gogoagent.preferredEditor.v1`) with direct click reopen, a dropdown switcher (`#terminal-editor-switch`), fallback when the preferred IDE disappears, and live `#terminal-editor-group` hiding on cross-window moved-project storage updates, (7) remembered Reader image fit/actual-size and scroll position per `(workstreamId, file.path)` in memory (view settings only, reset on file change), and (8) added automated regressions in `scripts/desktop-review-smoke.mjs` (`test:desktop-review`), `scripts/workstream-files-smoke.mjs`, and `scripts/performance-smoke.mjs`.
- Started: 2026-12-18
- Status / next step: Complete — restart sidecar + Electron (`./start.sh`) to pick up the updated sidecar and desktop UI.
- Last verification: `corepack pnpm@10.6.0 typecheck`, `test:desktop-review` (11 headless Electron checks), `test:workstream-files`, `test:performance`, `test:cross-check`, `test:workstream-document`, `test:clean-start`, `test:remote-attach`, `test:mobile`, `test:mobile-lifecycle`, and `git diff --check` passed.

- Agent: Codex (desktop review write-up)
- Task: Document sidebar, Reader, and IDE findings in `docs/REVIEW-2026-12-18.md`.
- Started: 2026-12-18
- Status / next step: Write-up complete for `3fcf450`. Five open findings. No application changes.
- Last verification: Isolated Linux Electron reproductions, PNG policy comparison, file and cross-check smoke tests, document links, and `git diff --check`.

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
