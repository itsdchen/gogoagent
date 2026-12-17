#!/usr/bin/env node

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const crossCheckMod = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/crossCheckAudit.js')
const filesMod = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/workstreamFiles.js')
const termHostMod = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/terminalHost.js')
const hudEngineMod = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/supervisorHudEngine.js')
const hudNarrativeMod = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/hudNarrative.js')
const hudApprovalMod = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/hudApprovalBrief.js')

const {
  auditDirForWorkstream,
  computeWorkstreamAgentUsage,
  parseSupervisorJsonFromText,
  prepareWorkstreamCrossCheckDossier,
  rankCrossCheckReviewers,
  resolveWorkstreamCrossCheckFindings,
} = await import(pathToFileURL(crossCheckMod).href)
const { listWorkstreamReadableFiles, readWorkstreamTextFile } = await import(pathToFileURL(filesMod).href)
const { makeTerminalCommand } = await import(pathToFileURL(termHostMod).href)
const { buildWorkstreamSupervisorHudState, inspectLiveSessionJsonl } = await import(pathToFileURL(hudEngineMod).href)
const {
  clearHudNarrativeCacheForTests,
  groupActivitiesIntoCompactDetails,
  resolveHudNarrative,
  waitForHudNarrativeIdle,
} = await import(pathToFileURL(hudNarrativeMod).href)
const {
  clearApprovalTranslationCacheForTests,
  formatApprovalChoices,
  humanizeShellCommand,
  resolveReadableApprovalBrief,
  waitForApprovalTranslationIdle,
} = await import(pathToFileURL(hudApprovalMod).href)

const base = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-crosscheck-'))

try {
  const repoRoot = path.join(base, 'sample-repo')
  const auditBase = path.join(base, 'audits')
  await mkdir(path.join(repoRoot, 'src'), { recursive: true })
  await writeFile(path.join(repoRoot, 'package.json'), '{"name":"sample"}\n', 'utf8')
  await writeFile(path.join(repoRoot, 'Cargo.toml'), '[package]\nname = "sample"\n', 'utf8')
  await writeFile(
    path.join(repoRoot, 'src', 'bridge.ts'),
    'import { execFile } from "node:child_process"\n// TODO: verify rust binary exit code\nexport function run() {\n  try {\n    execFile("true")\n  } catch {\n    // ignore\n  }\n}\n',
    'utf8',
  )
  await writeFile(path.join(repoRoot, 'src', 'bridge.rs'), 'pub fn run() {}\n', 'utf8')

  const sessions = [
    {
      id: 'codex-1',
      projectId: 'p1',
      agentKind: 'codex',
      title: 'Implement bridge',
      cwd: repoRoot,
      transcriptPath: '/home/user/.codex/sessions/codex-1.jsonl',
      status: 'archived',
      startedAt: '2026-12-11T10:00:00.000Z',
      updatedAt: '2026-12-11T10:15:00.000Z',
      messageCount: 14,
      toolCallCount: 22,
    },
    {
      id: 'claude-1',
      projectId: 'p1',
      title: 'Quick tweak',
      cwd: repoRoot,
      transcriptPath: '/home/user/.claude/projects/sample/claude-1.jsonl',
      status: 'archived',
      startedAt: '2026-12-11T11:00:00.000Z',
      updatedAt: '2026-12-11T11:05:00.000Z',
      messageCount: 4,
      toolCallCount: 3,
    },
  ]

  const usage = computeWorkstreamAgentUsage(sessions, [
    {
      kind: 'agy',
      status: 'exited',
      title: 'Antigravity · Cross-check',
      startedAt: '2026-12-11T11:10:00.000Z',
      endedAt: '2026-12-11T11:12:00.000Z',
      userInteracted: true,
    },
  ])
  const codexUsage = usage.find((u) => u.kind === 'codex')
  const claudeUsage = usage.find((u) => u.kind === 'claude')
  const agyUsage = usage.find((u) => u.kind === 'agy')
  assert.equal(codexUsage?.sessionCount, 1)
  assert.equal(claudeUsage?.sessionCount, 1)
  assert.equal(agyUsage?.sessionCount, 0, 'Cross-check terminal must not pollute builder sessionCount')
  assert.equal(agyUsage?.crossCheckCount, 1, 'Cross-check terminal must increment crossCheckCount')

  const ranked = rankCrossCheckReviewers(usage)
  assert.equal(ranked.primaryBuilder, 'codex')
  assert.equal(ranked.recommendedAgents[0], 'agy', 'Unused harness must rank first as fresh-eye reviewer')
  assert.equal(ranked.recommendedAgents[1], 'claude', 'Least-used harness must rank second')
  assert.equal(ranked.recommendedAgents[2], 'codex', 'Primary builder must rank last')

  // Path traversal characters in workstreamId must stay confined inside auditBase
  const safeAuditDir = auditDirForWorkstream('../../escape/ws', auditBase)
  assert.ok(safeAuditDir.startsWith(auditBase + path.sep))

  const project = {
    id: 'ws-sample-1',
    name: 'Sample Hybrid Bridge',
    repoRoot,
    repoId: 'p1',
    sessionIds: ['codex-1', 'claude-1'],
    firstStartedAt: '2026-12-11T10:00:00.000Z',
    lastUpdatedAt: '2026-12-11T11:05:00.000Z',
    sessionCount: 2,
    keptLessonCount: 0,
    touchedPathCount: 2,
    agentUsage: usage,
    state: {
      workstreamId: 'ws-sample-1',
      goal: 'Wire Rust bridge cleanly',
      lastVerification: 'cargo test passed',
    },
  }

  const sessionResults = [
    {
      session: sessions[0],
      artifacts: [{ id: 'a1', sessionId: 'codex-1', kind: 'file', label: 'bridge.ts', path: path.join(repoRoot, 'src', 'bridge.ts'), evidence: 'touched' }],
      messages: [
        { id: 'm1', sessionId: 'codex-1', role: 'user', timestamp: '2026-12-11T10:00:00.000Z', text: 'Wire the Rust bridge' },
        { id: 'm2', sessionId: 'codex-1', role: 'assistant', timestamp: '2026-12-11T10:15:00.000Z', text: 'Implemented and wired the Rust bridge in src/bridge.ts and verified everything passes.' },
        { id: 'm3', sessionId: 'codex-1', role: 'user', timestamp: '2026-12-11T10:16:00.000Z', text: 'What git branch is active right now?' },
        { id: 'm4', sessionId: 'codex-1', role: 'assistant', timestamp: '2026-12-11T10:16:05.000Z', text: 'Current branch is main.' },
      ],
      candidates: [],
    },
    {
      session: sessions[1],
      artifacts: [],
      messages: [],
      candidates: [],
    },
  ]

  const { preview, prompt, auditDir } = await prepareWorkstreamCrossCheckDossier({
    project,
    sessionResults,
    reviewerKind: 'agy',
    baseAuditDir: auditBase,
  })

  assert.equal(preview.recommendedAgents[0], 'agy')
  assert.equal(preview.manifestCount, 2)
  assert.ok(preview.bridgeCount >= 1)
  assert.ok(preview.hotspotCount >= 2)
  assert.equal(preview.recentClaimCount, 1)
  assert.ok(prompt.length < 2000, 'Prompt must fit within 2000-char limit')
  assert.ok(prompt.includes('supervisor-json'))
  assert.ok(!prompt.includes('```supervisor-json'), 'Prompt must not contain literal fence that could self-match on echo')

  // Verify native read-only/plan CLI launch commands & clean single-line displayCommand
  const codexCmd = makeTerminalCommand('codex', { readOnlyPlan: true, addDirs: [auditDir], initialPrompt: 'Audit line 1\nAudit line 2' })
  assert.match(codexCmd.args[1], /\bcodex -s read-only --add-dir /)
  assert.ok(!codexCmd.displayCommand.includes('\n'), 'displayCommand must remain single-line for .ansi.log headers')
  const claudeCmd = makeTerminalCommand('claude', { readOnlyPlan: true, addDirs: [auditDir], initialPrompt: 'Audit line 1\nAudit line 2' })
  assert.match(claudeCmd.args[1], /\bclaude --permission-mode plan --add-dir /)
  const agyCmd = makeTerminalCommand('agy', { readOnlyPlan: true, addDirs: [auditDir], initialPrompt: 'Audit line 1\nAudit line 2' })
  assert.match(agyCmd.args[1], /\bagy --mode plan --add-dir .* -i /)

  // Verify TUI box-wrapped ANSI Decision Cards parser + persistence
  const wrappedAnsiOutput = [
    '\x1b[36m│\x1b[0m Audited entrypoints. Found 1 unwired bridge. \x1b[36m│\x1b[0m',
    '│ ```supervisor-json │',
    '│ { │',
    '│   "verdict": "issues_found", │',
    '│   "summary": "Verified package.json and src/bridge.ts; Rust binary is never invoked.", │',
    '│   "cards": [ │',
    '│     { │',
    '│       "category": "fake_done", │',
    '│       "severity": "high", │',
    '│       "title": "src/bridge.ts calls execFile(\\"true\\") stub instead of Rust binary", │',
    '│       "location": "src/bridge.ts:5", │',
    '│       "proof": "run() executes /bin/true and swallows errors in an empty catch block.", │',
    '│       "optionA": { │',
    '│         "label": "Wire compiled Rust binary", │',
    '│         "prompt": "In src/bridge.ts:5, replace execFile(\\"true\\") with',
    '│           the compiled Rust binary path and propagate non-zero exit codes." │',
    '│       }, │',
    '│       "optionB": { "label": "Remove unused Rust crate", "prompt": "Delete Cargo.toml and src/bridge.rs." } │',
    '│     } │',
    '│   ] │',
    '│ } │',
    '│ ``` │',
  ].join('\r\n')

  const parsedCards = parseSupervisorJsonFromText(wrappedAnsiOutput)
  assert.ok(parsedCards, 'Must parse TUI-wrapped ANSI supervisor-json block')
  assert.equal(parsedCards.verdict, 'issues_found')
  assert.equal(parsedCards.cards.length, 1)
  assert.match(parsedCards.cards[0].optionA.prompt, /replace execFile\("true"\) with the compiled Rust binary path/)

  const findings = await resolveWorkstreamCrossCheckFindings({
    workstreamId: project.id,
    sessionResults,
    workstreamSessionIds: project.sessionIds,
    latestVerifyTerminal: {
      id: 'term-verify-1',
      kind: 'agy',
      status: 'exited',
      startedAt: '2026-12-11T11:20:00.000Z',
      endedAt: '2026-12-11T11:21:00.000Z',
      rawOutput: wrappedAnsiOutput,
    },
    baseAuditDir: auditBase,
  })
  assert.equal(findings?.status, 'ready')
  assert.equal(findings?.cards.length, 1)
  assert.ok(findings?.reportPath)
  const reportStat = await stat(findings.reportPath)
  assert.equal(reportStat.mode & 0o077, 0, 'Persisted CROSS_CHECK_AGY.md must be owner-only (0600)')

  const dossierStat = await stat(preview.dossierPath)
  assert.equal(dossierStat.mode & 0o077, 0, 'Dossier must be owner-only (0600)')

  // Verify Reader integration: dossier appears in readable files and opens via readWorkstreamTextFile
  const readable = await listWorkstreamReadableFiles({
    workstreamRoot: repoRoot,
    agyBrainRoots: [auditDir],
  })
  assert.ok(readable.some((f) => f.name === 'AUDIT_DOSSIER.md'))
  const readBack = await readWorkstreamTextFile({
    selectedPath: preview.dossierPath,
    workstreamRoot: repoRoot,
    agyBrainRoots: [auditDir],
  })
  assert.match(readBack.content, /Cold-Eye Codebase Audit Dossier: Sample Hybrid Bridge/)
  assert.match(readBack.content, /Duplicate stem `bridge` across languages/)
  assert.match(readBack.content, /Prompt: \*"Wire the Rust bridge"\* → Claimed:/)
  assert.doesNotMatch(readBack.content, /What git branch is active right now/)

  // ---------- Supervisor HUD Engine Tests ----------
  const hudRepo = path.join(base, 'hud-repo')
  await mkdir(path.join(hudRepo, 'src'), { recursive: true })
  await writeFile(path.join(hudRepo, 'package.json'), '{"name":"hud-sample"}\n', 'utf8')
  await writeFile(path.join(hudRepo, 'src', 'index.ts'), 'import { compute } from "./worker.js"\nexport const out = compute()\n', 'utf8')
  await writeFile(
    path.join(hudRepo, 'src', 'worker.ts'),
    '// @ts-ignore\nexport function compute() {\n  try { return JSON.parse("{") } catch {}\n  return 42\n}\n',
    'utf8',
  )
  await writeFile(path.join(hudRepo, 'src', 'worker_v2.ts'), 'export function computeV2() { return 99 }\n', 'utf8')

  // 1) Risky/regressed AGY transcript: passing test -> post-test edit adding @ts-ignore + empty catch + unreferenced worker_v2.ts -> "All tests pass!" claim
  const agyBrainDir = path.join(base, 'brain', '11111111-2222-3333-4444-555555555555')
  await mkdir(path.join(agyBrainDir, '.system_generated', 'logs'), { recursive: true })
  const agyLogPath = path.join(agyBrainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  const agyRows = [
    {
      type: 'USER_INPUT',
      created_at: '2026-12-12T10:00:00.000Z',
      content: '<USER_REQUEST>Optimize worker and run tests</USER_REQUEST>',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-12T10:00:05.000Z',
      tool_calls: [
        {
          name: 'update_steps',
          args: {
            steps: JSON.stringify([
              { title: 'Run baseline tests', status: 'done' },
              { title: 'Patch worker implementation', status: 'in_progress' },
            ]),
          },
        },
        {
          name: 'run_command',
          args: { CommandLine: 'pnpm test', toolSummary: 'Run test suite' },
        },
      ],
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-12T10:00:08.000Z',
      content: 'Command exited with code 0.\n\nCommand output:\nPASS src/worker.test.ts',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-12T10:00:12.000Z',
      tool_calls: [
        {
          name: 'edit_file',
          args: {
            Path: path.join(hudRepo, 'src', 'worker.ts'),
            Target: 'export function compute() { return 42 }',
            Replacement: '// @ts-ignore\nexport function compute() {\n  try { return JSON.parse("{") } catch {}\n  return 42\n}',
          },
        },
        {
          name: 'write_file',
          args: {
            Path: path.join(hudRepo, 'src', 'worker_v2.ts'),
            Content: 'export function computeV2() { return 99 }\n',
          },
        },
      ],
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-12T10:00:13.000Z',
      content: 'Made 1 replacement',
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-12T10:00:14.000Z',
      content: 'Created file.',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-12T10:00:18.000Z',
      tool_calls: [],
      content: 'Completed the worker optimization and verified all tests pass.',
    },
  ]
  await writeFile(agyLogPath, agyRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

  const hudProject = {
    id: 'ws-hud-1',
    name: 'HUD Regression Fixture',
    repoRoot: hudRepo,
    repoId: 'p-hud',
    sessionIds: ['agy-sess-1'],
    firstStartedAt: '2026-12-12T10:00:00.000Z',
    lastUpdatedAt: '2026-12-12T10:00:18.000Z',
    sessionCount: 1,
    keptLessonCount: 0,
    touchedPathCount: 2,
  }
  const hudSessions = [
    {
      session: {
        id: 'agy-sess-1',
        projectId: 'p-hud',
        agentKind: 'agy',
        title: 'Optimize worker',
        cwd: hudRepo,
        transcriptPath: path.join(base, 'conversation_metadata.json'),
        metadataOnly: true,
        status: 'active',
        startedAt: '2026-12-12T10:00:00.000Z',
        updatedAt: '2026-12-12T10:00:18.000Z',
        messageCount: 2,
        toolCallCount: 4,
      },
      artifacts: [],
      messages: [],
      candidates: [],
    },
  ]

  const hudState = await buildWorkstreamSupervisorHudState({
    project: hudProject,
    sessionResults: hudSessions,
    terminals: [],
    agyBrainRoots: [agyBrainDir],
    baseAuditDir: auditBase,
  })

  assert.equal(hudState.whereWeAre.phase, 'claimed_done')
  assert.equal(hudState.whereWeAre.steps.length, 2)
  assert.equal(hudState.whereWeAre.steps[0].status, 'done')
  assert.ok(hudState.whereWeAre.unverifiedEditFiles.includes('src/worker.ts'), 'Post-test edit must be flagged unverified')
  assert.equal(hudState.recommendedVerifier, 'codex', 'Fresh-eye verifier must differ from active AGY builder')

  const alertKinds = new Set(hudState.regressionWatch.alerts.map((a) => a.kind))
  assert.ok(alertKinds.has('dirty_done'), 'Must trigger dirty_done when code edited after last green test')
  assert.ok(alertKinds.has('gate_retreat'), 'Must trigger gate_retreat when @ts-ignore added')
  assert.ok(alertKinds.has('swallow_after_crash'), 'Must trigger swallow_after_crash when empty catch {} added')
  assert.ok(alertKinds.has('orphan_accretion'), 'Must trigger orphan_accretion for unreferenced src/worker_v2.ts')

  const workerV2File = hudState.whatsGoingOn.touchedFiles.find((f) => f.path === 'src/worker_v2.ts')
  assert.equal(workerV2File?.status, 'new_unreferenced')

  // 1b) Fixing the regressions on disk + rejecting a bad edit + running pnpm test must clear ALL 4 alerts to 0!
  await writeFile(path.join(hudRepo, 'src', 'worker.ts'), 'export function compute() { return 42 }\n', 'utf8')
  await rm(path.join(hudRepo, 'src', 'worker_v2.ts'))
  const fixedRows = [
    ...agyRows,
    {
      type: 'USER_INPUT',
      created_at: '2026-12-12T10:02:00.000Z',
      content: '<USER_REQUEST>Fix the suppression, silent catch, and remove worker_v2.ts</USER_REQUEST>',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-12T10:02:04.000Z',
      tool_calls: [
        {
          name: 'write_file',
          args: { Path: path.join(hudRepo, 'src', 'rejected_bad.ts'), Content: 'export const bad = 1\n' },
        },
      ],
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-12T10:02:05.000Z',
      content: 'Tool execution denied by user.',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-12T10:02:08.000Z',
      tool_calls: [
        {
          name: 'edit_file',
          args: {
            Path: path.join(hudRepo, 'src', 'worker.ts'),
            Target: '// @ts-ignore\nexport function compute() {\n  try { return JSON.parse("{") } catch {}\n  return 42\n}',
            Replacement: 'export function compute() { return 42 }',
          },
        },
        {
          name: 'run_command',
          args: { CommandLine: 'pnpm test', toolSummary: 'Re-run unit tests' },
        },
      ],
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-12T10:02:09.000Z',
      content: 'Made 1 replacement',
    },
    {
      type: 'GENERIC',
      created_at: '2026-12-12T10:02:12.000Z',
      content: 'Command exited with code 0.\n\nCommand output:\nPASS src/worker.test.ts',
    },
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-12T10:02:15.000Z',
      tool_calls: [],
      content: 'Removed the suppression, fixed error handling, deleted worker_v2.ts, and verified all tests pass.',
    },
  ]
  await writeFile(agyLogPath, fixedRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

  const clearedHud = await buildWorkstreamSupervisorHudState({
    project: hudProject,
    sessionResults: hudSessions,
    terminals: [],
    agyBrainRoots: [agyBrainDir],
    baseAuditDir: auditBase,
  })
  assert.ok(
    !clearedHud.whatsGoingOn.touchedFiles.some((f) => f.path.includes('rejected_bad.ts')),
    'User-rejected tool call must never appear in touchedFiles',
  )
  assert.equal(clearedHud.whereWeAre.unverifiedEditFiles.length, 0, 'Re-running passing test must clear unverifiedEditFiles')
  assert.equal(
    clearedHud.regressionWatch.alerts.length,
    0,
    `Fixing regressions on disk must clear all stale .jsonl alerts (got: ${clearedHud.regressionWatch.alerts.map((a) => a.kind).join(', ')})`,
  )

  // 2) Live Yes/No Approval Brief when builder terminal is paused on needsInput
  const approvalHud = await buildWorkstreamSupervisorHudState({
    project: hudProject,
    sessionResults: hudSessions,
    terminals: [
      {
        id: 'term-claude-approve',
        kind: 'claude',
        status: 'running',
        title: 'Claude · HUD Regression Fixture',
        cwd: hudRepo,
        workstreamId: hudProject.id,
        needsInput: true,
        startedAt: '2026-12-12T10:01:00.000Z',
        lastActivityAt: '2026-12-12T10:01:05.000Z',
      },
    ],
    readTerminalLogData: () => [
      'Bash(rm -rf dist && git reset --hard HEAD)',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. No',
      'Esc to cancel',
    ].join('\n'),
    agyBrainRoots: [agyBrainDir],
    baseAuditDir: auditBase,
  })
  assert.equal(approvalHud.whereWeAre.phase, 'waiting_approval')
  assert.ok(approvalHud.whatsGoingOn.activeApproval)
  assert.equal(approvalHud.whatsGoingOn.activeApproval.riskLevel, 'high')
  assert.equal(approvalHud.whatsGoingOn.activeApproval.choices.length, 2)

  // 3) Quiet-by-default check: clean verified Claude session with trailing README.md edit must produce ZERO regression alerts
  const cleanRepo = path.join(base, 'clean-repo')
  await mkdir(path.join(cleanRepo, 'src'), { recursive: true })
  await writeFile(path.join(cleanRepo, 'src', 'index.ts'), 'import { add } from "./math.js"\nexport const v = add(1, 2)\n', 'utf8')
  await writeFile(path.join(cleanRepo, 'src', 'math.ts'), 'export function add(a: number, b: number) { return a + b }\n', 'utf8')
  const cleanClaudeJsonl = path.join(base, 'clean-claude.jsonl')
  const cleanClaudeRows = [
    {
      type: 'user',
      timestamp: '2026-12-12T11:00:00.000Z',
      message: { role: 'user', content: 'Add math helper and run tests' },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-12T11:00:04.000Z',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tu-1',
            name: 'TodoWrite',
            input: { todos: [{ content: 'Implement add()', status: 'completed' }, { content: 'Run tests', status: 'in_progress' }] },
          },
          {
            type: 'tool_use',
            id: 'tu-2',
            name: 'Edit',
            input: {
              file_path: path.join(cleanRepo, 'src', 'math.ts'),
              old_string: 'return a',
              new_string: 'return a + b',
            },
          },
          {
            type: 'tool_use',
            id: 'tu-3',
            name: 'Bash',
            input: { command: 'pnpm test', description: 'Run unit tests' },
          },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-12-12T11:00:08.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-1', content: 'Updated todos' },
          { type: 'tool_result', tool_use_id: 'tu-2', content: 'Edited src/math.ts' },
          { type: 'tool_result', tool_use_id: 'tu-3', content: 'PASS 4/4 tests\nExit code 0' },
        ],
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-12T11:00:10.000Z',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tu-4',
            name: 'Write',
            input: { file_path: path.join(cleanRepo, 'AGENTS.md'), content: '# Notes\nUpdated math helper.\n' },
          },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-12-12T11:00:11.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-4', content: 'Wrote AGENTS.md' }] },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-12T11:00:14.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Implemented add() and verified all tests pass.' }] },
    },
  ]
  await writeFile(cleanClaudeJsonl, cleanClaudeRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

  const cleanHud = await buildWorkstreamSupervisorHudState({
    project: {
      id: 'ws-clean-1',
      name: 'Clean Repo',
      repoRoot: cleanRepo,
      repoId: 'p-clean',
      sessionIds: ['claude-clean-1'],
      firstStartedAt: '2026-12-12T11:00:00.000Z',
      lastUpdatedAt: '2026-12-12T11:00:14.000Z',
      sessionCount: 1,
      keptLessonCount: 0,
      touchedPathCount: 2,
    },
    sessionResults: [
      {
        session: {
          id: 'claude-clean-1',
          projectId: 'p-clean',
          agentKind: 'claude',
          title: 'Add math helper',
          cwd: cleanRepo,
          transcriptPath: cleanClaudeJsonl,
          status: 'active',
          startedAt: '2026-12-12T11:00:00.000Z',
          updatedAt: '2026-12-12T11:00:14.000Z',
          messageCount: 2,
          toolCallCount: 4,
        },
        artifacts: [],
        messages: [],
        candidates: [],
      },
    ],
    terminals: [],
    baseAuditDir: auditBase,
  })
  assert.equal(cleanHud.whereWeAre.unverifiedEditFiles.length, 0, 'Trailing doc-only AGENTS.md edit must not dirty code verification')
  assert.equal(cleanHud.regressionWatch.alerts.length, 0, 'Quiet-by-default: clean verified turn must trigger 0 alerts')

  // Codex may return a process session first and the actual exit code on a later poll.
  const processLog = path.join(base, 'codex-process.jsonl')
  const processRows = []
  const indexedMessages = []
  const processHud = async (...payloads) => {
    const at = new Date().toISOString()
    for (const payload of payloads) processRows.push(JSON.stringify({ type: 'response_item', timestamp: at, payload }))
    await writeFile(processLog, processRows.join('\n') + '\n')
    return buildWorkstreamSupervisorHudState({
      project: { ...hudProject, id: 'process-test', repoRoot: cleanRepo, sessionIds: ['process-session'] },
      sessionResults: [{
        session: { id: 'process-session', agentKind: 'codex', transcriptPath: processLog, title: 'Run tests', updatedAt: at },
        messages: indexedMessages, artifacts: [], candidates: [],
      }],
      terminals: [], baseAuditDir: auditBase,
    })
  }
  const command = (call_id, args) => ({
    type: 'function_call', call_id, name: args.cmd ? 'exec_command' : 'write_stdin', arguments: JSON.stringify(args),
  })
  const output = (call_id, output) => ({ type: 'function_call_output', call_id, output })
  const running = await processHud(
    command('first', { cmd: 'pnpm test:reader' }),
    output('first', 'Process running with session ID 123\nOutput:\nFixture {"exit_code":0}'),
    command('second', { cmd: 'pnpm typecheck' }),
    output('second', JSON.stringify({ session_id: 456, exit_code: null })),
    command('poll1', { session_id: 123, chars: '' }),
    output('poll1', 'Process running with session ID 123\nOutput:\nstill running'),
  )
  assert.equal(running.whereWeAre.lastGreenCheck, undefined)
  assert.deepEqual(running.whatsGoingOn.recentChecks.map(c => c.status), ['running', 'running'])
  assert.match(running.narrative.steps[0].details.join(' '), /test:reader \(running\)/)
  const settled = await processHud(
    command('poll2', { session_id: 456, chars: '' }),
    output('poll2', JSON.stringify({ exit_code: 0, output: 'OK' })),
    command('poll3', { session_id: 123, chars: '' }),
    output('poll3', 'Process exited with code 1\nOutput:\nFAIL'),
    { type: 'custom_tool_call', name: 'apply_patch', call_id: 'patch', input: '*** Begin Patch\n*** Update File: src/reader.ts\n@@\n-a\n+b\n*** End Patch' },
  )
  assert.deepEqual(settled.whatsGoingOn.recentChecks.map(c => [c.command, c.status, c.exitCode]), [
    ['pnpm test:reader', 'failed', 1], ['pnpm typecheck', 'passed', 0],
  ])
  assert.equal(settled.whereWeAre.lastGreenCheck.command, 'pnpm typecheck')
  assert.equal(settled.whereWeAre.unresolvedFailures[0].command, 'pnpm test:reader')
  const outcome = settled.narrative.steps[0].details.join(' ')
  assert.match(outcome, /test:reader \(failed\)/)
  assert.match(outcome, /reader.ts \(pending\)/)
  assert.doesNotMatch(outcome, /write_stdin|Edited reader.ts/)

  // Tool-level verify failure without an exit code must settle as failed (not stuck running),
  // and an abandoned backgrounded process followed by assistant_reply must not wedge phase.
  const toolFailed = await processHud(
    command('third', { cmd: 'pnpm test:unit' }),
    output('third', 'exec_command failed: sandbox unavailable'),
  )
  assert.equal(toolFailed.whatsGoingOn.recentChecks[0]?.command, 'pnpm test:unit')
  assert.equal(toolFailed.whatsGoingOn.recentChecks[0]?.status, 'failed')
  assert.ok(!toolFailed.whatsGoingOn.recentChecks.some(c => c.status === 'running'))

  const bgAndDone = await processHud(
    command('bg', { cmd: 'pnpm test:watch' }),
    output('bg', 'Process running with session ID 789\nOutput:\nwatching'),
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'All done and verified.' }] },
  )
  assert.equal(bgAndDone.whereWeAre.phase, 'claimed_done', 'abandoned background command must not wedge phase after assistant_reply')
  assert.ok(!bgAndDone.whatsGoingOn.recentChecks.some(c => c.status === 'running'), 'completed reply must not show orphaned running checks')
  assert.match(bgAndDone.narrative.steps[0].details.join(' '), /test:watch \(outcome unknown\)/)

  const reply = (text, phase) => ({ type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }] })
  const userMessage = text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
  const done = reply('All done and verified.', 'final_answer')
  const passed = id => output(id, 'Process exited with code 0\nOutput:\nOK')
  const failed = id => output(id, 'Process exited with code 1\nOutput:\nFAIL')
  const reader = { cmd: 'pnpm --filter @demo/app test:reader' }
  processRows.length = 0
  const mixed = await processHud(
    command('reader', reader), failed('reader'),
    command('types', { cmd: 'pnpm --filter @demo/app typecheck' }), passed('types'), done,
  )
  assert.equal(mixed.whereWeAre.verification, 'failed')
  assert.deepEqual(mixed.whereWeAre.unresolvedFailures.map(f => f.command), [reader.cmd])
  const rerun = await processHud(command('retry', reader), passed('retry'), done)
  assert.equal(rerun.whereWeAre.verification, 'passed')
  assert.deepEqual(rerun.whereWeAre.unresolvedFailures, [])
  const nextTurn = await processHud(userMessage('Check a different component'), done)
  assert.equal(nextTurn.whereWeAre.verification, undefined, 'previous checks cannot verify a fresh turn')

  processRows.length = 0
  const progressReport = reply('The first step is done.', 'commentary')
  await processHud(command('long', { cmd: 'pnpm test' }), output('long', 'Process running with session ID 12\nOutput:'))
  processRows.push(JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(), payload: {
    type: 'agent_message', message: progressReport.content[0].text,
  } }))
  const progress = await processHud(progressReport)
  assert.equal(progress.whatsGoingOn.recentChecks[0].status, 'running')
  const editedDuringCheck = await processHud(
    { type: 'custom_tool_call', name: 'apply_patch', call_id: 'edit', input: '*** Begin Patch\n*** Update File: src/reader.ts\n@@\n-a\n+b\n*** End Patch' },
    output('edit', 'Success'), command('finish', { session_id: 12, chars: '' }), passed('finish'), done,
  )
  assert.deepEqual(editedDuringCheck.whereWeAre.unverifiedEditFiles, ['src/reader.ts'])
  assert.equal(editedDuringCheck.whereWeAre.verification, 'incomplete')

  processRows.length = 0
  const outOfOrder = await processHud(
    command('old', reader), output('old', 'Process running with session ID 13\nOutput:'),
    command('new', reader), failed('new'),
    command('late', { session_id: 13, chars: '' }), passed('late'), done,
  )
  assert.equal(outOfOrder.whereWeAre.verification, 'failed', 'a late pass cannot override the newer failure')
  assert.equal(outOfOrder.whereWeAre.unresolvedFailures[0].command, reader.cmd)
  processRows.length = 0
  const partial = await processHud(command('partial', reader), output('partial', 'Partial output without a code'), done)
  assert.equal(partial.whatsGoingOn.recentChecks[0].status, 'unknown')
  assert.match(partial.narrative.steps[0].details.join(' '), /outcome unknown/)
  assert.equal(partial.whereWeAre.verification, 'incomplete')
  processRows.length = 0
  const declined = await processHud(command('declined', reader), output('declined', 'exec_command failed: rejected by user'), done)
  assert.equal(declined.whatsGoingOn.recentChecks[0].status, 'declined')
  assert.equal(declined.whatsGoingOn.recentChecks[0].exitCode, undefined)
  assert.deepEqual(declined.whereWeAre.unresolvedFailures, [])
  assert.match(declined.narrative.steps[0].details.join(' '), /declined/)
  assert.equal(declined.whereWeAre.verification, 'incomplete')

  processRows.length = 0
  indexedMessages.push(
    { role: 'user', text: 'Restore position in Reader', timestamp: '2025-01-01T00:00:00Z' },
    { role: 'assistant', text: 'I will try that.', timestamp: '2025-01-01T00:00:01Z' },
  )
  const freshPrompt = await processHud(userMessage('Check the test suite'))
  assert.equal(freshPrompt.narrative.goal, 'Check the test suite', 'indexed history must not displace the live request')
  const followUp = await processHud(userMessage('Focus on the failed tests'))
  assert.equal(followUp.narrative.goal, 'Focus on the failed tests', 'keep consecutive user messages')
  processRows.length = 0
  const continued = await processHud(userMessage('yes'))
  assert.equal(continued.narrative.goal, 'Restore position in Reader', 'keep context for short acknowledgments')

  // 4) Validate compiled Webview HUD srcdoc runtime HTML, script syntax & CSP isolation
  const hudClientMod = path.join(root, 'apps/desktop/dist/renderer/supervisorHud.js')
  const { buildHudSrcdoc, createSupervisorHudController } = await import(pathToFileURL(hudClientMod).href)
  const runtimeSrcdoc = buildHudSrcdoc('test-nonce-1234', 'dark')
  const scriptMatch = runtimeSrcdoc.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(scriptMatch, 'Runtime srcdoc must contain inline Webview <script>')
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'Webview srcdoc inline script must have valid JS syntax')
  assert.ok(runtimeSrcdoc.includes("default-src 'none'"), 'Webview srcdoc must enforce strict default-src none CSP')

  // Exercise the compiled frame's event handlers, including an approval that
  // arrives while normal updates are deferred by a focused question field.
  {
    const handlers = {}
    const posted = []
    const parent = { postMessage: msg => posted.push(msg) }
    const root = {
      addEventListener: (name, handler) => { handlers[name] = handler },
      querySelectorAll: () => [], setAttribute() {}, removeAttribute() {},
    }
    const topGoal = {}
    const topPhase = {}
    const approvalCard = { isConnected: true, dataset: {} }
    let setApprovalVisible
    class ApprovalObserver {
      constructor(callback) { this.callback = callback }
      observe(target) {
        setApprovalVisible = isIntersecting => this.callback([{ target, isIntersecting }])
      }
      disconnect() { setApprovalVisible = undefined }
    }
    const elements = { 'hud-root': root, 'top-goal': topGoal, 'top-phase': topPhase, 'active-approval-card': approvalCard }
    const doc = {
      getElementById: id => elements[id] ?? { ...root },
      querySelector: () => ({ ...root }), querySelectorAll: () => [], addEventListener() {},
    }
    const startFrame = new Function('window', 'document', 'IntersectionObserver', scriptMatch[1])
    startFrame({ parent, addEventListener: root.addEventListener }, doc, ApprovalObserver)
    const notify = data => handlers.message({ source: parent, data: { nonce: 'test-nonce-1234', ...data } })
    const approval = { terminalId: 't1', promptId: 'p1', headline: 'Run tests?', choices: [] }
    const update = activeApproval => notify({ type: 'hud:state', state: {
      workstreamId: 'ws', whereWeAre: { phase: activeApproval ? 'waiting_approval' : 'editing', steps: [] },
      narrative: { goal: 'Fix Reader', steps: [{ id: 'a', title: 'Check Reader', status: 'in_progress' }] },
      whatsGoingOn: { activeApproval },
    } })
    for (const [verification, label] of [['failed', 'Checks failed'], ['incomplete', 'Verification incomplete'], ['passed', ''], [undefined, '']]) {
      notify({ type: 'hud:state', state: {
        workstreamId: 'ws', whereWeAre: { phase: 'claimed_done', verification, steps: [] },
        narrative: { steps: [] }, whatsGoingOn: {},
      } })
      assert.equal(topPhase.textContent, label)
      assert.equal(topPhase.hidden, !label)
      assert.equal(topGoal.hidden, true)
    }
    update(null)
    assert.equal(topGoal.textContent, 'Fix Reader', 'the goal itself is the heading')
    assert.equal(topGoal.hidden, false)
    assert.equal(topPhase.hidden, true, 'routine work needs no status label')
    doc.activeElement = { name: 'question', tagName: 'INPUT', type: 'text', closest: () => ({ dataset: { question: 'a' } }) }
    update(approval)
    assert.match(root.innerHTML, /active-approval-card/, 'Ask focus must not hide a new approval')
    doc.activeElement = null
    const row = {
      matches: selector => selector === '[data-approval-form]',
      querySelector: () => ({ value: 'Wait for me' }),
      getAttribute: name => name === 'data-prompt-id' ? approval.promptId : approval.terminalId,
    }
    handlers.click({ target: { closest: () => ({ parentElement: row }) } })
    assert.equal(posted.at(-1).promptId, approval.promptId)
    assert.match(root.innerHTML, /Sending…/)
    notify({ type: 'hud:approval-error', ...approval, error: 'Send failed' })
    update(approval)
    assert.match(root.innerHTML, /Send failed/)
    assert.match(root.innerHTML, /value="Wait for me"/)
    assert.doesNotMatch(root.innerHTML, /Sending…|disabled/)
    const choicePrompt = { ...approval, promptId: 'p2', choices: [
      { label: 'Approve', value: '1' }, { label: 'Reject', value: '2' },
    ] }
    update(choicePrompt)
    assert.doesNotMatch(root.innerHTML, /Wait for me|Send failed/)
    assert.equal(root.innerHTML.match(/class="approval-choice-btn"/g)?.length, 2, 'choices have equal emphasis')
    setApprovalVisible(true)
    assert.equal(topPhase.hidden, true, 'avoid repeating a visible approval')
    setApprovalVisible(false)
    assert.equal(topPhase.hidden, false, 'restore the waiting status when scrolled away')
    assert.equal(topPhase.textContent, 'Needs approval')
    update({ ...choicePrompt, riskLevel: 'high' })
    setApprovalVisible(true)
    assert.equal(topPhase.hidden, false, 'keep high-risk warnings pinned')
    assert.match(root.innerHTML, /data-risk="high"/)
    setApprovalVisible(false)
    update(null)
    update(choicePrompt)
    assert.equal(topPhase.hidden, true, 'cleared/re-shown approval must not inherit stale offscreen state')
  }

  // The question uses the host snapshot, never the terminal or a frame-supplied description.
  const frameReplies = []
  const questions = []
  const frame = { contentWindow: { postMessage: msg => frameReplies.push(msg) } }
  let receive
  let finishQuestion
  globalThis.window = {
    addEventListener: (_, listener) => { receive = listener },
    removeEventListener: () => {},
    gogoagent: { workstreams: {
      askOverview: async (id, request) => {
        questions.push({ id, ...request })
        return new Promise(resolve => { finishQuestion = resolve })
      },
    } },
  }
  try {
    const controller = createSupervisorHudController(frame, 'dark', {
      onRespondApproval: async () => { throw new Error('Send failed') },
    })
    const nonce = JSON.parse(frame.srcdoc.match(/const NONCE = (".*?")/)[1])
    const send = data => receive({ source: frame.contentWindow, origin: 'null', data: { nonce, ...data } })
    const state = {
      workstreamId: 'reader',
      narrative: { goal: 'Preserve position', steps: [
        { id: 'scroll', title: 'Check scroll restore', summary: 'Resize resets the position.', details: ['Edited reader.ts'], status: 'in_progress' },
      ] },
    }
    controller.updateState(state)
    send({ action: 'hud-ready' })
    const question = { action: 'ask-milestone', workstreamId: 'reader', stepId: 'scroll', question: 'Why?', details: ['untrusted detail'] }
    send({ ...question, workstreamId: 'another' })
    send({ ...question, stepId: 'unknown' })
    assert.equal(questions.length, 0)
    send(question)
    send(question)
    assert.equal(questions.length, 1)
    assert.equal(questions[0].mode, 'answer')
    assert.match(questions[0].question, /Resize resets the position.*\nEdited reader.ts/)
    assert.doesNotMatch(questions[0].question, /untrusted detail/)
    controller.updateState({
      ...state, narrative: { ...state.narrative, steps: [{ id: 'generated', title: 'Investigating lost position', status: 'in_progress' }] },
    })
    finishQuestion({ answer: 'First reply.' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(frameReplies.at(-1).answer, 'First reply.', 'summary replacement must not discard the pending answer')
    assert.equal(frameReplies.at(-1).stepId, 'scroll')
    send({ ...question, question: 'What else?' })
    assert.match(questions[1].question, /Edited reader.ts/, 'follow-ups use the original milestone evidence')
    assert.deepEqual(questions[1].history.map(t => t.text), ['Why?', 'First reply.'])
    controller.updateState(null)
    controller.updateState(state)
    finishQuestion({ answer: 'Stale reply.' })
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(!frameReplies.some(msg => msg.answer === 'Stale reply.'))
    const activeApproval = { terminalId: 'term', promptId: 'approval-1' }
    controller.updateState({ ...state, whatsGoingOn: { activeApproval } })
    send({ action: 'respond-approval', ...activeApproval, value: 'Wait for me', isChoice: false })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(frameReplies.at(-1).type, 'hud:approval-error')
    assert.equal(frameReplies.at(-1).promptId, activeApproval.promptId)
    controller.dispose()
  } finally {
    delete globalThis.window
  }

  // 5) Real monorepo check on gogoagent itself: large (>300KB) renderer.ts importer must prevent false orphan alert on supervisorHud.ts
  const realRepoHud = await buildWorkstreamSupervisorHudState({
    project: {
      id: 'ws-real-gogoagent',
      name: 'gogoagent',
      repoRoot: root,
      repoId: 'p-gogoagent',
      sessionIds: [],
      firstStartedAt: '2026-12-12T10:00:00.000Z',
      lastUpdatedAt: '2026-12-12T12:00:00.000Z',
      sessionCount: 0,
      keptLessonCount: 0,
      touchedPathCount: 0,
    },
    sessionResults: [],
    terminals: [],
    baseAuditDir: auditBase,
  })
  assert.ok(
    !realRepoHud.regressionWatch.alerts.some((a) => a.kind === 'orphan_accretion' && a.location?.includes('supervisorHud.ts')),
    'supervisorHud.ts imported by >300KB renderer.ts must not trigger false-positive orphan_accretion',
  )

  // 6) Hybrid Goal + Steps (Before -> Now) narrator: grouping, dialogue synthesis, caching, goal pivot & approval anchor
  clearHudNarrativeCacheForTests('ws-narrative-smoke')
  const grouped = groupActivitiesIntoCompactDetails([
    { kind: 'read', summary: 'Read a.ts' },
    { kind: 'read', summary: 'Read b.ts' },
    { kind: 'read', summary: 'Read c.ts' },
    { kind: 'mutate', summary: 'Edit apps/desktop/src/renderer/supervisorHud.ts' },
    { kind: 'verify', summary: 'Run HUD cross-check smoke test: pnpm test:cross-check' },
    { kind: 'verify', summary: 'Typecheck gogoagent workspace: pnpm typecheck' },
  ])
  assert.ok(grouped.some((d) => d.includes('supervisorHud.ts')))
  assert.ok(grouped.some((d) => d.includes('Inspected 3 files')))
  assert.ok(grouped.length <= 3, 'Rapid micro-actions must collapse into compact grouped details')

  // File churn should update the open disclosure without calling the narrator.
  const milestonePrompts = []
  let previousId = ''
  const milestoneInput = {
    workstreamId: 'ws-milestones', workstreamName: 'Reader', baseAuditDir: auditBase,
    turns: [{ role: 'user', text: 'Keep my place in Reader' }],
    agentSteps: [], phase: 'exploring', isAgentRunning: true, recentActivities: [],
    enableCodex: true, minIntervalMs: 0,
    codexRunner: async ({ prompt }) => {
      milestonePrompts.push(prompt)
      return JSON.stringify({
        goal: 'Keep my place in Reader', goalChanged: false,
        steps: [{
          previousId, title: previousId ? 'Checking scroll after resize' : 'Investigating lost scroll position',
          status: 'in_progress', details: ['Inspected Reader'],
          summary: previousId ? 'The resize test failed.' : 'Testing whether resizing resets the scroll position.',
        }],
      })
    },
  }
  await resolveHudNarrative(milestoneInput)
  await waitForHudNarrativeIdle(milestoneInput.workstreamId)
  const original = (await resolveHudNarrative(milestoneInput)).steps[0]
  previousId = original.id
  for (let i = 0; i < 20; i++) {
    milestoneInput.recentActivities.push({ kind: 'read', summary: 'Read src/file-' + i + '.ts' })
    const progress = await resolveHudNarrative(milestoneInput)
    assert.equal(progress.steps[0].title, original.title)
  }
  milestoneInput.phase = 'verifying'
  milestoneInput.recentActivities.push({ kind: 'mutate', summary: 'Patch src/reader.ts, src/resize.ts', isError: false })
  const check = { kind: 'verify', summary: 'pnpm test:reader' }
  milestoneInput.recentActivities.push(check)
  const live = await resolveHudNarrative(milestoneInput)
  await waitForHudNarrativeIdle(milestoneInput.workstreamId)
  assert.equal(milestonePrompts.length, 1)
  assert.match(live.steps[0].recentActivity.join(' '), /reader.ts, resize.ts/)
  assert.match(live.steps[0].recentActivity.join(' '), /file-19.ts/)
  assert.deepEqual(live.steps[0].details, ['Inspected Reader'])
  check.isError = true
  await resolveHudNarrative(milestoneInput)
  await waitForHudNarrativeIdle(milestoneInput.workstreamId)
  clearHudNarrativeCacheForTests(milestoneInput.workstreamId)
  const refreshed = (await resolveHudNarrative(milestoneInput)).steps[0]
  assert.equal(milestonePrompts.length, 2)
  assert.match(milestonePrompts[1], /pnpm test:reader \(failed\)/)
  assert.equal(refreshed.id, previousId)
  assert.equal(refreshed.title, original.title)
  assert.equal(refreshed.summary, 'The resize test failed.')

  // Updating savedGoal must be allowed to update the goal even while an in_progress step continues,
  // and pivoting to a new goal must not recycle a previous goal's step ID.
  let recycleMode = 'goal-update'
  const goalAndIdInput = {
    ...milestoneInput,
    savedGoal: 'Preserve scroll position across desktop resizes',
    codexRunner: async () => {
      if (recycleMode === 'goal-update') {
        return JSON.stringify({
          goal: 'Preserve scroll position across desktop resizes', goalChanged: false,
          steps: [{ previousId, title: original.title, status: 'in_progress', summary: 'Updated goal.', details: ['Inspected Reader'] }],
        })
      }
      return JSON.stringify({
        goal: 'Start a fresh goal', goalChanged: true,
        steps: [{ previousId: '', title: original.title, status: 'in_progress', summary: 'Fresh attempt.', details: [] }],
      })
    },
  }
  await resolveHudNarrative(goalAndIdInput)
  await waitForHudNarrativeIdle(goalAndIdInput.workstreamId)
  const withNewGoal = await resolveHudNarrative(goalAndIdInput)
  assert.equal(withNewGoal.goal, 'Preserve scroll position across desktop resizes', 'savedGoal change must not be frozen by continuingGoal')
  recycleMode = 'goal-pivot'
  const replacedInput = {
    ...goalAndIdInput,
    turns: [...goalAndIdInput.turns, { role: 'user', text: 'Start a fresh goal.' }],
  }
  await resolveHudNarrative(replacedInput)
  await waitForHudNarrativeIdle(replacedInput.workstreamId)
  const replaced = await resolveHudNarrative(replacedInput)
  assert.notEqual(replaced.steps[0].id, previousId, 'new goal step with same title must not recycle previous goal step ID')

  // Repeated failed mutations should deduplicate inside grouped compact details.
  const dedupedMutates = groupActivitiesIntoCompactDetails([
    { kind: 'mutate', summary: 'Edit reader.ts', isError: true },
    { kind: 'mutate', summary: 'Edit reader.ts', isError: true },
    { kind: 'mutate', summary: 'Edit resize.ts', isError: undefined },
    { kind: 'mutate', summary: 'Edit resize.ts', isError: undefined },
  ])
  assert.deepEqual(dedupedMutates, ['Edit reader.ts (failed)', 'Edit resize.ts (pending)'])

  let emptyCalls = 0
  const emptyInput = {
    ...milestoneInput, workstreamId: 'ws-empty-steps', recentActivities: [], phase: 'exploring',
    codexRunner: async () => {
      emptyCalls++
      return JSON.stringify({ goal: 'Keep my place in Reader', goalChanged: false, steps: [] })
    },
  }
  await resolveHudNarrative(emptyInput)
  await waitForHudNarrativeIdle(emptyInput.workstreamId)
  const recovered = await resolveHudNarrative({
    ...emptyInput, phase: 'editing', recentActivities: [{ kind: 'mutate', summary: 'Edit reader.ts', isError: false }],
  })
  assert.equal(recovered.steps[0].status, 'in_progress')
  assert.deepEqual(recovered.steps[0].details, ['Edited reader.ts'])
  assert.equal(recovered.updating, undefined)
  assert.equal(emptyCalls, 1, 'recovery must not require another model call')

  const temporary = { ...milestoneInput, workstreamId: 'ws-temporary', enableCodex: false, recentActivities: [], phase: 'editing' }
  const stepId = async overrides => (await resolveHudNarrative({ ...temporary, ...overrides })).steps[0].id
  const firstStep = await stepId({})
  assert.equal(await stepId({ phase: 'exploring', recentActivities: [{ kind: 'read', summary: 'Read reader.ts' }] }), firstStep)
  assert.notEqual(await stepId({ turns: [...temporary.turns, { role: 'user', text: 'Check the test suite' }] }), firstStep)
  const waiting = { phase: 'waiting_approval', activeApprovalHeadline: 'Run tests?' }
  assert.notEqual(await stepId({ ...waiting, activeApprovalId: 't:1' }), await stepId({ ...waiting, activeApprovalId: 't:2' }))

  const seenPrompts = []
  let codexCalls = 0
  const mockCodexRunner = async ({ prompt, schemaPath }) => {
    codexCalls += 1
    seenPrompts.push(prompt)
    const schemaText = await readFile(schemaPath, 'utf8')
    const schema = JSON.parse(schemaText)
    assert.equal(schema.additionalProperties, false, 'Codex output schema must forbid additionalProperties')
    if (codexCalls === 1) {
      return JSON.stringify({
        goal: 'Build a minimal Goal + Steps + Approval HUD',
        goalChanged: false,
        steps: [
          { title: 'Stripped Files, Checks, and Watch tabs', status: 'done', details: [] },
          { title: 'Agreed on Goal, Before->Now steps, and Approval spec', status: 'done', details: [] },
          { title: 'Implement Codex-backed Goal and Steps narrator', status: 'in_progress', details: ['Edited hudNarrative.ts', 'Ran smoke tests'] },
        ],
      })
    }
    return JSON.stringify({
      goal: 'Design cross-agent drift detection',
      goalChanged: true,
      steps: [
        { title: 'Outline semantic drift signals', status: 'in_progress', details: [] },
      ],
    })
  }

  const baseTurns = [
    { role: 'user', text: 'Let us simplify the HUD into Goal + Before->Now steps + approval attached to Now.' },
    { role: 'assistant', text: 'Proposed 2-layer hybrid narrator using codex exec --ephemeral --output-schema.' },
    { role: 'user', text: 'yes' },
  ]
  const firstPass = await resolveHudNarrative({
    workstreamId: 'ws-narrative-smoke',
    workstreamName: 'HUD Cleanup',
    turns: baseTurns,
    recentActivities: [{ kind: 'mutate', summary: 'Edit services/sidecar/src/lib/hudNarrative.ts' }],
    agentSteps: [],
    phase: 'editing',
    isAgentRunning: true,
    baseAuditDir: auditBase,
    enableCodex: true,
    codexRunner: mockCodexRunner,
    minIntervalMs: 0,
    nowMs: 1000,
  })
  assert.equal(firstPass.source, 'heuristic', 'First call must return immediately without blocking on Codex')
  assert.ok(!/^yes$/i.test(firstPass.goal), 'Heuristic goal must skip trivial "yes" acknowledgments')
  await waitForHudNarrativeIdle('ws-narrative-smoke')
  assert.equal(codexCalls, 1)
  assert.match(seenPrompts[0], /USER:.*simplify the HUD/i)
  assert.match(seenPrompts[0], /AGENT:.*codex exec/i, 'Prompt must include agent clarifications/responses as well as user prompts')

  // Second call with same fingerprint must hit cache and NOT re-invoke Codex
  const secondPass = await resolveHudNarrative({
    workstreamId: 'ws-narrative-smoke',
    workstreamName: 'HUD Cleanup',
    turns: baseTurns,
    recentActivities: [{ kind: 'mutate', summary: 'Edit services/sidecar/src/lib/hudNarrative.ts' }],
    agentSteps: [],
    phase: 'editing',
    isAgentRunning: true,
    baseAuditDir: auditBase,
    enableCodex: true,
    codexRunner: mockCodexRunner,
    minIntervalMs: 0,
    nowMs: 2000,
  })
  assert.equal(secondPass.source, 'codex')
  assert.equal(secondPass.goal, 'Build a minimal Goal + Steps + Approval HUD')
  assert.equal(secondPass.steps.length, 3)
  assert.equal(codexCalls, 1, 'Unchanged fingerprint must reuse cached Codex narrative')
  const originalNowStepId = secondPass.steps[2].id

  // Active phase flip (editing -> verifying) with identical turns/activities must NOT re-trigger Codex
  await resolveHudNarrative({
    workstreamId: 'ws-narrative-smoke',
    workstreamName: 'HUD Cleanup',
    turns: baseTurns,
    recentActivities: [{ kind: 'mutate', summary: 'Edit services/sidecar/src/lib/hudNarrative.ts' }],
    agentSteps: [],
    phase: 'verifying',
    isAgentRunning: true,
    baseAuditDir: auditBase,
    enableCodex: true,
    codexRunner: mockCodexRunner,
    minIntervalMs: 0,
    nowMs: 2500,
  })
  assert.equal(codexCalls, 1, 'Active-to-active phase shift alone must not re-invoke Codex')

  // Cold-start concurrent reads against persisted disk cache must share diskLoadPromise and spawn 0 Codex runs
  clearHudNarrativeCacheForTests('ws-narrative-smoke')
  const [coldA, coldB] = await Promise.all([
    resolveHudNarrative({
      workstreamId: 'ws-narrative-smoke',
      workstreamName: 'HUD Cleanup',
      turns: baseTurns,
      recentActivities: [{ kind: 'mutate', summary: 'Edit services/sidecar/src/lib/hudNarrative.ts' }],
      agentSteps: [],
      phase: 'editing',
      isAgentRunning: true,
      baseAuditDir: auditBase,
      enableCodex: true,
      codexRunner: mockCodexRunner,
      minIntervalMs: 0,
      nowMs: 3000,
    }),
    resolveHudNarrative({
      workstreamId: 'ws-narrative-smoke',
      workstreamName: 'HUD Cleanup',
      turns: baseTurns,
      recentActivities: [{ kind: 'mutate', summary: 'Edit services/sidecar/src/lib/hudNarrative.ts' }],
      agentSteps: [],
      phase: 'editing',
      isAgentRunning: true,
      baseAuditDir: auditBase,
      enableCodex: true,
      codexRunner: mockCodexRunner,
      minIntervalMs: 0,
      nowMs: 3000,
    }),
  ])
  assert.equal(coldA.source, 'codex')
  assert.equal(coldB.source, 'codex')
  assert.equal(codexCalls, 1, 'Concurrent cold-start disk cache loads must not spawn duplicate Codex calls')

  // Disk persistence check (0600 permissions)
  const narrativeStat = await stat(path.join(auditDirForWorkstream('ws-narrative-smoke', auditBase), 'HUD_NARRATIVE.json'))
  assert.equal(narrativeStat.mode & 0o077, 0, 'Persisted HUD_NARRATIVE.json must be owner-only (0600)')

  // Deferred cooldown flush + Goal pivot + approval anchor check
  const pivotedDuringCooldown = await resolveHudNarrative({
    workstreamId: 'ws-narrative-smoke',
    workstreamName: 'HUD Cleanup',
    turns: [...baseTurns, { role: 'user', text: 'Done with HUD v1. Now let us design cross-agent drift detection.' }],
    recentActivities: [],
    agentSteps: [],
    phase: 'waiting_approval',
    activeApprovalHeadline: 'Run drift prototype script',
    isAgentRunning: true,
    baseAuditDir: auditBase,
    enableCodex: true,
    codexRunner: mockCodexRunner,
    minIntervalMs: 40,
    nowMs: Date.now(),
  })
  assert.equal(pivotedDuringCooldown.updating, true)
  // Trigger a second update immediately inside the 40ms cooldown window to verify trailing deferral doesn't drop it
  let deferredCalls = 0
  clearHudNarrativeCacheForTests('ws-narrative-cooldown')
  const cooldownRunner = async () => {
    deferredCalls += 1
    return JSON.stringify({
      goal: deferredCalls === 1 ? 'First pass' : 'Final settled goal',
      goalChanged: false,
      steps: [
        ...(deferredCalls === 2 ? [{ title: 'Prepended earlier step', status: 'done', details: [] }] : []),
        { title: 'Implement Codex-backed Goal and Steps narrator', status: 'done', details: [] },
      ],
    })
  }
  const t0 = Date.now()
  await resolveHudNarrative({
    workstreamId: 'ws-narrative-cooldown',
    workstreamName: 'Cooldown Test',
    turns: [{ role: 'user', text: 'Run first pass on cooldown test' }],
    recentActivities: [],
    agentSteps: [],
    phase: 'editing',
    isAgentRunning: true,
    baseAuditDir: auditBase,
    enableCodex: true,
    codexRunner: cooldownRunner,
    minIntervalMs: 50,
    nowMs: t0,
  })
  await waitForHudNarrativeIdle('ws-narrative-cooldown')
  assert.equal(deferredCalls, 1)
  // Now send a settled update 5ms later (inside 50ms cooldown): must defer and flush after cooldown!
  const midCooldown = await resolveHudNarrative({
    workstreamId: 'ws-narrative-cooldown',
    workstreamName: 'Cooldown Test',
    turns: [{ role: 'user', text: 'Run first pass on cooldown test' }, { role: 'assistant', text: 'Finished!' }],
    recentActivities: [],
    agentSteps: [],
    phase: 'claimed_done',
    isAgentRunning: false,
    baseAuditDir: auditBase,
    enableCodex: true,
    codexRunner: cooldownRunner,
    minIntervalMs: 50,
    nowMs: t0 + 5,
  })
  assert.equal(midCooldown.updating, true, 'Update deferred by cooldown must still report updating=true')
  await waitForHudNarrativeIdle('ws-narrative-cooldown')
  assert.equal(deferredCalls, 2, 'Deferred cooldown update must flush after cooldown instead of being dropped')
  const afterCooldown = await resolveHudNarrative({
    workstreamId: 'ws-narrative-cooldown',
    workstreamName: 'Cooldown Test',
    turns: [{ role: 'user', text: 'Run first pass on cooldown test' }, { role: 'assistant', text: 'Finished!' }],
    recentActivities: [],
    agentSteps: [],
    phase: 'claimed_done',
    isAgentRunning: false,
    baseAuditDir: auditBase,
    enableCodex: true,
    codexRunner: cooldownRunner,
    minIntervalMs: 50,
    nowMs: t0 + 200,
  })
  assert.equal(afterCooldown.goal, 'Final settled goal')
  assert.equal(
    afterCooldown.steps[1].id,
    originalNowStepId,
    'Step ID must stay stable by title even when index shifts',
  )

  await waitForHudNarrativeIdle('ws-narrative-smoke')
  assert.equal(codexCalls, 2)
  const pivoted = await resolveHudNarrative({
    workstreamId: 'ws-narrative-smoke',
    workstreamName: 'HUD Cleanup',
    turns: [...baseTurns, { role: 'user', text: 'Done with HUD v1. Now let us design cross-agent drift detection.' }],
    recentActivities: [],
    agentSteps: [],
    phase: 'waiting_approval',
    activeApprovalHeadline: 'Run drift prototype script',
    isAgentRunning: true,
    baseAuditDir: auditBase,
    enableCodex: true,
    codexRunner: mockCodexRunner,
    minIntervalMs: 0,
    nowMs: Date.now() + 1000,
  })
  assert.equal(pivoted.goal, 'Design cross-agent drift detection', 'Goal pivot must roll over cleanly')
  assert.equal(pivoted.steps.length, 1, 'Goal pivot must replace prior goal steps with fresh arc')
  assert.ok(pivoted.steps.some((s) => s.status === 'in_progress'), 'Active approval must always have an in_progress Now step to attach to')

  // Synthetic Now / approval step must insert before any upcoming steps (done -> in_progress -> upcoming)
  clearHudNarrativeCacheForTests('ws-narrative-order')
  const orderCheck = await resolveHudNarrative({
    workstreamId: 'ws-narrative-order',
    workstreamName: 'Order Check',
    turns: [{ role: 'user', text: 'Ship step 1 and then step 2' }],
    recentActivities: [],
    agentSteps: [
      { title: 'Step 1 done', status: 'done' },
      { title: 'Step 2 upcoming', status: 'pending' },
    ],
    phase: 'waiting_approval',
    activeApprovalHeadline: 'Approve build step',
    isAgentRunning: true,
    baseAuditDir: auditBase,
    enableCodex: false,
    nowMs: Date.now(),
  })
  assert.deepEqual(
    orderCheck.steps.map((s) => s.status),
    ['done', 'in_progress', 'upcoming'],
    'Synthetic approval/Now step must appear before upcoming steps',
  )

  // 7) Thinking-trace extraction across AGY, Claude, and Codex + tool metadata (toolSummary, BypassSandbox, justification)
  const agyThinkingPath = path.join(base, 'agy-thinking.jsonl')
  await writeFile(
    agyThinkingPath,
    [
      JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-16T10:00:00.000Z', content: '<USER_REQUEST>Make approvals readable</USER_REQUEST>' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-16T10:00:05.000Z',
        thinking: 'I need to run typecheck across gogoagent outside the sandbox to verify the approval brief compiles.',
        tool_calls: [
          {
            name: 'run_command',
            args: {
              CommandLine: 'corepack pnpm@10.6.0 --dir /home/david/tradefi/gogoagent typecheck',
              toolSummary: 'Run workspace typecheck',
              BypassSandbox: true,
            },
          },
        ],
      }),
    ].join('\n') + '\n',
    'utf8',
  )
  const agyInspect = await inspectLiveSessionJsonl(agyThinkingPath, 'agy', repoRoot)
  assert.ok(agyInspect?.latestThinking?.includes('run typecheck across gogoagent'), 'AGY thinking must be extracted')
  assert.equal(agyInspect?.pendingToolCall?.description, 'Run workspace typecheck')
  assert.equal(agyInspect?.pendingToolCall?.bypassSandbox, true)

  const claudeThinkingPath = path.join(base, 'claude-thinking.jsonl')
  await writeFile(
    claudeThinkingPath,
    [
      JSON.stringify({ type: 'user', timestamp: '2026-12-16T10:01:00.000Z', message: { role: 'user', content: 'Check tests' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-16T10:01:02.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Checking cross-check smoke tests before finishing the approval UI.' },
            { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'pnpm test:cross-check', description: 'Run cross-check smoke test' } },
          ],
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  )
  const claudeInspect = await inspectLiveSessionJsonl(claudeThinkingPath, 'claude', repoRoot)
  assert.ok(claudeInspect?.latestThinking?.includes('cross-check smoke tests'), 'Claude thinking block must be extracted')
  assert.equal(claudeInspect?.pendingToolCall?.description, 'Run cross-check smoke test')

  const codexThinkingPath = path.join(base, 'codex-thinking.jsonl')
  await writeFile(
    codexThinkingPath,
    [
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-16T10:02:00.000Z', payload: { type: 'user_message', message: 'Install webgl addon' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-16T10:02:02.000Z', payload: { type: 'agent_reasoning', text: 'Installing @xterm/addon-webgl requires network access outside the sandbox.' } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-16T10:02:03.000Z',
        payload: {
          type: 'function_call',
          call_id: 'call-1',
          name: 'exec_command',
          arguments: JSON.stringify({
            cmd: 'corepack pnpm@10.6.0 --filter @gogoagent/desktop add @xterm/addon-webgl',
            sandbox_permissions: 'require_escalated',
            justification: 'Download @xterm/addon-webgl from the npm registry.',
          }),
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  )
  const codexInspect = await inspectLiveSessionJsonl(codexThinkingPath, 'codex', repoRoot)
  assert.ok(codexInspect?.latestThinking?.includes('network access outside the sandbox'), 'Codex agent_reasoning must be extracted')
  assert.equal(codexInspect?.pendingToolCall?.justification, 'Download @xterm/addon-webgl from the npm registry.')
  assert.equal(codexInspect?.pendingToolCall?.bypassSandbox, true)

  // 8) Plain-English readable approval briefs + short choice labels + cached Codex translation for complex commands
  clearApprovalTranslationCacheForTests()
  assert.equal(
    humanizeShellCommand('corepack pnpm@10.6.0 --dir /home/david/tradefi/gogoagent typecheck').headline,
    'Run typecheck',
  )
  assert.equal(
    humanizeShellCommand('corepack pnpm@10.6.0 --dir /home/david/tradefi/gogoagent test:cross-check').headline,
    'Run cross check tests',
  )
  const shortened = formatApprovalChoices([
    { value: '1', label: '1. Yes, allow once' },
    { value: '2', label: '2. Yes, allow for this session' },
    { value: '3', label: '3. No, and tell Claude what to do differently' },
  ])
  assert.deepEqual(shortened.map((c) => c.shortLabel), ['Approve', 'Always allow', 'Reject'])
  assert.deepEqual(shortened.map((c) => c.value), ['1', '2', '3'], 'Exact PTY choice values must be preserved')

  const approvalLog = [
    'Do you want to proceed?',
    '1. Allow once',
    '2. Always allow',
    '3. Deny',
  ].join('\n')
  const agyApproval = resolveReadableApprovalBrief({
    terminalId: 'term-agy-1',
    agentKind: 'agy',
    repoRoot,
    rawLog: approvalLog,
    pendingToolCall: agyInspect?.pendingToolCall,
    latestThinking: agyInspect?.latestThinking,
    enableCodex: false,
  })
  assert.ok(agyApproval)
  assert.equal(agyApproval.headline, 'Run workspace typecheck')
  assert.ok(agyApproval.why?.includes('verify the approval brief compiles'), 'Why should distill current-turn thinking')
  assert.ok(agyApproval.impact?.includes('Runs outside sandbox'), 'BypassSandbox must surface Runs outside sandbox impact')
  assert.equal(agyApproval.previewKind, 'command')
  assert.equal(agyApproval.riskLevel, 'medium')
  assert.deepEqual(agyApproval.choices.map((c) => c.shortLabel), ['Approve', 'Always allow', 'Reject'])

  // Complex multi-command approval triggers targeted cached Codex translator
  let approvalCodexCalls = 0
  const mockApprovalCodex = async ({ schemaPath }) => {
    approvalCodexCalls += 1
    const schema = JSON.parse(await readFile(schemaPath, 'utf8'))
    assert.equal(schema.additionalProperties, false)
    return JSON.stringify({
      headline: 'Clean dist artifacts and rebuild desktop bundle',
      why: 'Ensures stale compiled HUD assets are removed before rebuilding.',
      impact: ['Deletes compiled dist/ folders', 'Runs desktop build'],
    })
  }
  const complexPending = {
    toolName: 'Bash',
    commands: ['rm -rf apps/desktop/dist services/sidecar/dist && corepack pnpm@10.6.0 --filter @gogoagent/desktop build'],
  }
  const firstComplex = resolveReadableApprovalBrief({
    terminalId: 'term-claude-1',
    agentKind: 'claude',
    repoRoot,
    rawLog: approvalLog,
    pendingToolCall: complexPending,
    enableCodex: true,
    codexRunner: mockApprovalCodex,
  })
  assert.equal(firstComplex?.riskLevel, 'high', 'rm -rf must stay high risk')
  assert.equal(firstComplex?.translating, true, 'Complex approval must kick off async Codex translation')
  await waitForApprovalTranslationIdle()
  assert.equal(approvalCodexCalls, 1)
  const secondComplex = resolveReadableApprovalBrief({
    terminalId: 'term-claude-1',
    agentKind: 'claude',
    repoRoot,
    rawLog: approvalLog,
    pendingToolCall: complexPending,
    enableCodex: true,
    codexRunner: mockApprovalCodex,
  })
  assert.equal(secondComplex?.headline, 'Clean dist artifacts and rebuild desktop bundle')
  assert.equal(secondComplex?.why, 'Ensures stale compiled HUD assets are removed before rebuilding.')
  assert.equal(secondComplex?.translating, undefined)
  assert.equal(approvalCodexCalls, 1, 'Cached complex approval must not re-invoke Codex')

  // Review regression checks:
  // (a) Routine BypassSandbox approval with toolSummary must NOT spawn Codex translation, and sandbox-block retry must suppress scary red precedingFailure
  let routineBypassCalls = 0
  const routineBypassApproval = resolveReadableApprovalBrief({
    terminalId: 'term-agy-2',
    agentKind: 'agy',
    repoRoot,
    rawLog: approvalLog,
    pendingToolCall: agyInspect?.pendingToolCall,
    recentFailure: {
      label: 'corepack pnpm@10.6.0 --dir /home/david/tradefi/gogoagent typecheck',
      outputSnippet: 'Command exited with code 1. There were sandbox errors that may or may not be related to the failure.',
    },
    latestThinking: '**Step 1.** Verify e.g. `typecheck` compiles cleanly across packages.',
    enableCodex: true,
    codexRunner: async () => {
      routineBypassCalls += 1
      return JSON.stringify({ headline: 'Should not run', why: '', impact: [] })
    },
  })
  assert.equal(routineBypassCalls, 0, 'Routine single-command BypassSandbox approval with toolSummary must not invoke Codex')
  assert.equal(routineBypassApproval?.translating, undefined)
  assert.equal(routineBypassApproval?.precedingFailure, undefined, 'Sandbox retry must not show scary red precedingFailure')
  assert.ok(
    routineBypassApproval?.impact?.includes('Retried outside sandbox after sandbox block'),
    'Sandbox retry must surface clean Retried outside sandbox impact',
  )
  assert.ok(
    routineBypassApproval?.why?.includes('Verify e.g. typecheck compiles cleanly')
      && !routineBypassApproval?.why?.includes('**')
      && !routineBypassApproval?.why?.includes('`'),
    'distillWhyFromText must strip markdown and not split early on Step 1. or e.g.',
  )

  // (b) Read-only `cat package.json` must NOT falsely trigger "Modifies build manifest"
  const readOnlyManifestApproval = resolveReadableApprovalBrief({
    terminalId: 'term-claude-2',
    agentKind: 'claude',
    repoRoot,
    rawLog: approvalLog,
    pendingToolCall: { toolName: 'Bash', commands: ['cat package.json'] },
    enableCodex: false,
  })
  assert.equal(readOnlyManifestApproval?.riskLevel, 'low', 'Read-only cat package.json must stay low risk')
  assert.ok(
    !(readOnlyManifestApproval?.impact ?? []).some((i) => i.includes('Modifies build manifest')),
    'Read-only command must not falsely warn Modifies build manifest',
  )

  // (c) Out-of-order AGY update_steps "OK" result must leave run_command as pendingToolCall
  const agyParallelPath = path.join(base, 'agy-parallel.jsonl')
  await writeFile(
    agyParallelPath,
    [
      JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-16T10:05:00.000Z', content: '<USER_REQUEST>Run build</USER_REQUEST>' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-16T10:05:01.000Z',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'corepack pnpm@10.6.0 build', toolSummary: 'Build workspace' } },
          { name: 'update_steps', args: { steps: [{ title: 'Build workspace', status: 'in_progress' }] } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', created_at: '2026-12-16T10:05:01.500Z', content: 'OK' }),
    ].join('\n') + '\n',
    'utf8',
  )
  const agyParallelInspect = await inspectLiveSessionJsonl(agyParallelPath, 'agy', repoRoot)
  assert.equal(agyParallelInspect?.pendingToolCall?.toolName, 'run_command', 'Out-of-order update_steps OK must not pop pending run_command')
  assert.equal(agyParallelInspect?.pendingToolCall?.description, 'Build workspace')

  process.stdout.write('Cross-check, Supervisor HUD & Regression Watch smoke passed.\n')
} finally {
  await rm(base, { recursive: true, force: true })
}
