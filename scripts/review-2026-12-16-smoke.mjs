#!/usr/bin/env node

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, truncate, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const hudEngineMod = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/supervisorHudEngine.js')
const refineJobsMod = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/refineJobs.js')
const codexMod = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/parseCodexTranscript.js')
const claudeMod = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/parseTranscript.js')
const discoveryMod = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/discovery.js')
const cacheMod = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/transcriptParseCache.js')
const moveMod = path.join(root, 'scripts/project-move.mjs')

const { buildWorkstreamSupervisorHudState } = await import(pathToFileURL(hudEngineMod).href)
const { dryRunRefine, getJob, resolveRefineSessionScope, startRefineJob } = await import(pathToFileURL(refineJobsMod).href)
const { MAX_CODEX_HEADER_LINE_CHARS, parseCodexTranscript, searchCodexTranscriptFile } = await import(pathToFileURL(codexMod).href)
const { compactTranscriptParseResult, parseTranscript, searchClaudeTranscriptFile } = await import(pathToFileURL(claudeMod).href)
const { projectIdForRoot, readJsonlLines, resolveProjectRoot } = await import(pathToFileURL(discoveryMod).href)
const { lookupCachedTranscript, putIgnoredTranscript, stampTranscript } = await import(pathToFileURL(cacheMod).href)
const { inventory, syncFiles, syncPortableGitPack, verifyGitOfflineIntegrity } = await import(pathToFileURL(moveMod).href)

const base = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-review-2026-12-16-'))
const prevCodexHome = process.env.CODEX_HOME

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

try {
  const deps = { readJsonlLines, resolveProjectRoot, projectIdForRoot }

  // =========================================================================
  // 1) HUD session ownership: two workstreams + empty workstream in same repo
  // =========================================================================
  const sharedRepo = path.join(base, 'shared-repo')
  await mkdir(sharedRepo, { recursive: true })
  await writeFile(path.join(sharedRepo, 'index.ts'), 'export const ok = true\n', 'utf8')

  const codexHome = path.join(base, 'codex-home')
  process.env.CODEX_HOME = codexHome
  const now = new Date()
  const dayDir = path.join(
    codexHome,
    'sessions',
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  )
  await mkdir(dayDir, { recursive: true })

  const codexPathA = path.join(dayDir, 'rollout-session-a.jsonl')
  const codexPathB = path.join(dayDir, 'rollout-session-b.jsonl')
  const tsOld = new Date(Date.now() - 120_000).toISOString()
  const tsNew = new Date(Date.now() - 30_000).toISOString()

  await writeFile(
    codexPathA,
    [
      JSON.stringify({ timestamp: tsOld, type: 'session_meta', payload: { id: 'codex-sess-a', timestamp: tsOld, cwd: sharedRepo } }),
      JSON.stringify({ timestamp: tsOld, type: 'event_msg', payload: { type: 'user_message', message: 'Workstream A prompt alpha' } }),
    ].join('\n') + '\n',
    'utf8',
  )
  await writeFile(
    codexPathB,
    [
      JSON.stringify({ timestamp: tsNew, type: 'session_meta', payload: { id: 'codex-sess-b', timestamp: tsNew, cwd: sharedRepo } }),
      JSON.stringify({ timestamp: tsNew, type: 'event_msg', payload: { type: 'user_message', message: 'Workstream B prompt beta' } }),
    ].join('\n') + '\n',
    'utf8',
  )
  // Ensure B is strictly newer than A.
  await utimes(codexPathA, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000))
  await utimes(codexPathB, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000))

  const parsedA = await parseCodexTranscript(codexPathA, deps)
  const parsedB = await parseCodexTranscript(codexPathB, deps)
  assert.ok(parsedA && parsedB)
  const allHudSessions = [parsedA, parsedB]
  const auditDir = path.join(base, 'audits')

  const makeWs = (id, name, sessionIds) => ({
    id,
    name,
    repoRoot: sharedRepo,
    repoId: projectIdForRoot(sharedRepo),
    sessionIds,
    firstStartedAt: tsOld,
    lastUpdatedAt: tsNew,
    sessionCount: sessionIds.length,
    keptLessonCount: 0,
    touchedPathCount: 0,
  })
  const wsA = makeWs('ws-a', 'Workstream A', ['codex-sess-a'])
  const wsB = makeWs('ws-b', 'Workstream B', ['codex-sess-b'])
  const wsEmpty = makeWs('ws-empty', 'Empty Workstream', [])

  const hudA1 = await buildWorkstreamSupervisorHudState({ project: wsA, sessionResults: allHudSessions, terminals: [], baseAuditDir: auditDir })
  const hudB1 = await buildWorkstreamSupervisorHudState({ project: wsB, sessionResults: allHudSessions, terminals: [], baseAuditDir: auditDir })
  const hudE1 = await buildWorkstreamSupervisorHudState({ project: wsEmpty, sessionResults: allHudSessions, terminals: [], baseAuditDir: auditDir })

  assert.equal(hudA1.whereWeAre.currentPrompt, 'Workstream A prompt alpha', 'Workstream A must show A prompt')
  assert.equal(hudB1.whereWeAre.currentPrompt, 'Workstream B prompt beta', 'Workstream B must show B prompt')
  assert.equal(hudE1.whereWeAre.currentPrompt, undefined, 'Empty workstream with no terminals must show no prompt')

  // Repeat after B writes another newer message!
  const tsNewer = new Date().toISOString()
  await writeFile(
    codexPathB,
    [
      JSON.stringify({ timestamp: tsNew, type: 'session_meta', payload: { id: 'codex-sess-b', timestamp: tsNew, cwd: sharedRepo } }),
      JSON.stringify({ timestamp: tsNew, type: 'event_msg', payload: { type: 'user_message', message: 'Workstream B prompt beta' } }),
      JSON.stringify({ timestamp: tsNewer, type: 'event_msg', payload: { type: 'user_message', message: 'Workstream B follow-up gamma' } }),
    ].join('\n') + '\n',
    'utf8',
  )
  const hudA2 = await buildWorkstreamSupervisorHudState({ project: wsA, sessionResults: allHudSessions, terminals: [], baseAuditDir: auditDir })
  const hudB2 = await buildWorkstreamSupervisorHudState({ project: wsB, sessionResults: allHudSessions, terminals: [], baseAuditDir: auditDir })
  const hudE2 = await buildWorkstreamSupervisorHudState({ project: wsEmpty, sessionResults: allHudSessions, terminals: [], baseAuditDir: auditDir })

  assert.equal(hudA2.whereWeAre.currentPrompt, 'Workstream A prompt alpha', 'Workstream A must STILL show A after B writes')
  assert.equal(hudB2.whereWeAre.currentPrompt, 'Workstream B follow-up gamma', 'Workstream B must show its latest prompt')
  assert.equal(hudE2.whereWeAre.currentPrompt, undefined, 'Empty workstream must STILL show no prompt after B writes')

  // Active running builder terminal on wsEmpty CAN pick up its own newly created unindexed rollout, never B's
  const liveStartedAt = new Date(Date.now() - 2_000).toISOString()
  const codexPathC = path.join(dayDir, 'rollout-session-c-live.jsonl')
  await writeFile(
    codexPathC,
    [
      JSON.stringify({ timestamp: liveStartedAt, type: 'session_meta', payload: { id: 'codex-sess-c-live', timestamp: liveStartedAt, cwd: sharedRepo } }),
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'user_message', message: 'Live builder C prompt' } }),
    ].join('\n') + '\n',
    'utf8',
  )
  const hudEWithLive = await buildWorkstreamSupervisorHudState({
    project: wsEmpty,
    sessionResults: allHudSessions,
    terminals: [{
      id: 'term-c',
      kind: 'codex',
      status: 'running',
      title: 'Codex · Empty Workstream',
      cwd: sharedRepo,
      workstreamId: wsEmpty.id,
      startedAt: liveStartedAt,
    }],
    baseAuditDir: auditDir,
  })
  assert.equal(hudEWithLive.whereWeAre.currentPrompt, 'Live builder C prompt', 'Active builder terminal should pick up its own new unindexed rollout')

  // Concurrent unindexed Codex builders started seconds apart in the same repo must NEVER leak each other's prompt
  const concRepo = path.join(base, 'concurrent-repo')
  await mkdir(concRepo, { recursive: true })
  const tStart1 = new Date(Date.now() - 3_000).toISOString()
  const tStart2 = new Date(Date.now() - 1_500).toISOString()
  const rConc1 = path.join(dayDir, 'rollout-conc-1.jsonl')
  const rConc2 = path.join(dayDir, 'rollout-conc-2.jsonl')
  await writeFile(
    rConc1,
    [
      JSON.stringify({ timestamp: new Date(Date.now() - 2_500).toISOString(), type: 'session_meta', payload: { id: '11111111-1111-4111-8111-111111111111', timestamp: new Date(Date.now() - 2_500).toISOString(), cwd: concRepo } }),
      JSON.stringify({ timestamp: new Date(Date.now() - 2_000).toISOString(), type: 'event_msg', payload: { type: 'user_message', message: 'Concurrent builder 1 prompt' } }),
    ].join('\n') + '\n',
    'utf8',
  )
  await writeFile(
    rConc2,
    [
      JSON.stringify({ timestamp: new Date(Date.now() - 1_000).toISOString(), type: 'session_meta', payload: { id: '22222222-2222-4222-8222-222222222222', timestamp: new Date(Date.now() - 1_000).toISOString(), cwd: concRepo } }),
      JSON.stringify({ timestamp: new Date(Date.now() - 500).toISOString(), type: 'event_msg', payload: { type: 'user_message', message: 'Concurrent builder 2 prompt' } }),
    ].join('\n') + '\n',
    'utf8',
  )
  const wsConc1 = { ...makeWs('ws-conc-1', 'Conc 1', []), repoRoot: concRepo, repoId: projectIdForRoot(concRepo) }
  const wsConc2 = { ...makeWs('ws-conc-2', 'Conc 2', []), repoRoot: concRepo, repoId: projectIdForRoot(concRepo) }
  const termConc1 = { id: 'term-conc-1', kind: 'codex', status: 'running', title: 'Codex · Conc 1', cwd: concRepo, workstreamId: wsConc1.id, startedAt: tStart1 }
  const termConc2 = { id: 'term-conc-2', kind: 'codex', status: 'running', title: 'Codex · Conc 2', cwd: concRepo, workstreamId: wsConc2.id, startedAt: tStart2 }
  const bothRunning = [termConc1, termConc2]

  const hudConc1Wait = await buildWorkstreamSupervisorHudState({
    project: wsConc1, sessionResults: [], terminals: [termConc1], allRunningTerminals: bothRunning, baseAuditDir: auditDir,
  })
  const hudConc2Wait = await buildWorkstreamSupervisorHudState({
    project: wsConc2, sessionResults: [], terminals: [termConc2], allRunningTerminals: bothRunning, baseAuditDir: auditDir,
  })
  assert.equal(hudConc1Wait.whereWeAre.currentPrompt, undefined, 'Concurrent unindexed builder 1 must wait rather than steal builder 2 prompt')
  assert.equal(hudConc2Wait.whereWeAre.currentPrompt, undefined, 'Concurrent unindexed builder 2 must wait rather than guess between two fresh rollouts')

  // Quoting or mentioning B's session ID in A's terminal output must NEVER bind A to B!
  const quotedPtyLogs = {
    'term-conc-1': 'User asked: compare with session 22222222-2222-4222-8222-222222222222\nsession id: 22222222-2222-4222-8222-222222222222',
    'term-conc-2': '',
  }
  const hudConc1Quoted = await buildWorkstreamSupervisorHudState({
    project: wsConc1, sessionResults: [], terminals: [termConc1], allRunningTerminals: bothRunning,
    readTerminalLogData: (id) => quotedPtyLogs[id] ?? '', baseAuditDir: auditDir,
  })
  assert.equal(
    hudConc1Quoted.whereWeAre.currentPrompt,
    undefined,
    'Mentioning or quoting B session ID in A terminal text must keep A waiting rather than switching to B prompt',
  )

  // With explicit resumeSessionId (reliable link), each concurrent builder binds strictly to its own rollout
  // even when A terminal text mentions B session ID
  const termConc1Resumed = { ...termConc1, resumeSessionId: '11111111-1111-4111-8111-111111111111' }
  const termConc2Resumed = { ...termConc2, resumeSessionId: '22222222-2222-4222-8222-222222222222' }
  const bothResumed = [termConc1Resumed, termConc2Resumed]
  const hudConc1Bound = await buildWorkstreamSupervisorHudState({
    project: wsConc1, sessionResults: [], terminals: [termConc1Resumed], allRunningTerminals: bothResumed,
    readTerminalLogData: (id) => quotedPtyLogs[id] ?? '', baseAuditDir: auditDir,
  })
  const hudConc2Bound = await buildWorkstreamSupervisorHudState({
    project: wsConc2, sessionResults: [], terminals: [termConc2Resumed], allRunningTerminals: bothResumed,
    readTerminalLogData: (id) => quotedPtyLogs[id] ?? '', baseAuditDir: auditDir,
  })
  assert.equal(hudConc1Bound.whereWeAre.currentPrompt, 'Concurrent builder 1 prompt')
  assert.equal(hudConc2Bound.whereWeAre.currentPrompt, 'Concurrent builder 2 prompt')

  // After indexing and after builder 2 writes again, each HUD stays pinned to its own session
  const parsedConc1 = await parseCodexTranscript(rConc1, deps)
  const parsedConc2 = await parseCodexTranscript(rConc2, deps)
  assert.ok(parsedConc1 && parsedConc2)
  wsConc1.sessionIds = [parsedConc1.session.id]
  wsConc2.sessionIds = [parsedConc2.session.id]
  await writeFile(
    rConc2,
    [
      JSON.stringify({ timestamp: new Date(Date.now() - 1_000).toISOString(), type: 'session_meta', payload: { id: '22222222-2222-4222-8222-222222222222', timestamp: new Date(Date.now() - 1_000).toISOString(), cwd: concRepo } }),
      JSON.stringify({ timestamp: new Date(Date.now() - 500).toISOString(), type: 'event_msg', payload: { type: 'user_message', message: 'Concurrent builder 2 prompt' } }),
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'user_message', message: 'Concurrent builder 2 newer update' } }),
    ].join('\n') + '\n',
    'utf8',
  )
  const hudConc1Indexed = await buildWorkstreamSupervisorHudState({
    project: wsConc1, sessionResults: [parsedConc1, parsedConc2], terminals: [termConc1], allRunningTerminals: bothRunning, baseAuditDir: auditDir,
  })
  const hudConc2Indexed = await buildWorkstreamSupervisorHudState({
    project: wsConc2, sessionResults: [parsedConc1, parsedConc2], terminals: [termConc2], allRunningTerminals: bothRunning, baseAuditDir: auditDir,
  })
  assert.equal(hudConc1Indexed.whereWeAre.currentPrompt, 'Concurrent builder 1 prompt')
  assert.equal(hudConc2Indexed.whereWeAre.currentPrompt, 'Concurrent builder 2 newer update')

  // =========================================================================
  // 2) Lesson refine scoping: empty workstream vs omitted scope vs narrowing
  // =========================================================================
  const makeLessonResult = (id, text) => ({
    session: {
      id,
      projectId: 'p-other',
      agentKind: 'codex',
      title: `Session ${id}`,
      cwd: sharedRepo,
      transcriptPath: codexPathA,
      status: 'archived',
      startedAt: tsOld,
      updatedAt: tsNew,
      messageCount: 1,
      toolCallCount: 0,
      lessonCount: 1,
    },
    artifacts: [],
    messages: [{ id: `msg-${id}`, sessionId: id, role: 'user', timestamp: tsOld, text }],
    candidates: [{ id: `cand-${id}`, sessionId: id, kind: 'lesson', text, sourceMessageId: `msg-${id}` }],
  })
  const otherProjectSessions = [
    makeLessonResult('other-1', 'Never use rm -rf on user datasets.'),
    makeLessonResult('other-2', 'Always verify checksums before rename.'),
  ]

  // Empty workstream scope -> []
  const emptyScope = resolveRefineSessionScope({ projectSessionIds: [] })
  assert.deepEqual(emptyScope, [], 'Empty project must produce [] scope, never undefined')
  const emptyPreview = await dryRunRefine({ sessionResults: otherProjectSessions, sessionIds: emptyScope })
  assert.equal(emptyPreview.length, 0, 'Empty workstream dryRunRefine must yield 0 candidates')

  let emptyRunnerCalls = 0
  const emptyJob = startRefineJob({
    sessionResults: otherProjectSessions,
    sessionIds: emptyScope,
    runner: async () => {
      emptyRunnerCalls += 1
      return JSON.stringify({ lessons: [] })
    },
  })
  await new Promise((r) => setTimeout(r, 30))
  const finishedEmptyJob = getJob(emptyJob.jobId)
  assert.equal(finishedEmptyJob?.total, 0)
  assert.equal(finishedEmptyJob?.state, 'done')
  assert.equal(emptyRunnerCalls, 0, 'Empty workstream live refine job must make 0 runner calls')

  // Explicit sessionIds must ONLY narrow the selected project
  const narrowedScope = resolveRefineSessionScope({
    projectSessionIds: ['other-1'],
    requestedSessionIds: ['other-1', 'other-2'],
  })
  assert.deepEqual(narrowedScope, ['other-1'], 'Explicit sessionIds must only narrow the selected project')
  const narrowedPreview = await dryRunRefine({ sessionResults: otherProjectSessions, sessionIds: narrowedScope })
  assert.deepEqual(narrowedPreview.map((p) => p.sessionId), ['other-1'])

  // Omitted scope still includes all sessions with lessons
  const omittedScope = resolveRefineSessionScope({})
  assert.equal(omittedScope, undefined)
  const omittedPreview = await dryRunRefine({ sessionResults: otherProjectSessions, sessionIds: omittedScope })
  assert.equal(omittedPreview.length, 2)

  // =========================================================================
  // 3) >64 MiB Codex rollout (including 310 KiB first-line session_meta!) + cache invalidation
  // =========================================================================
  const giantRollout = path.join(base, 'giant-codex-rollout.jsonl')
  const giantStart = '2026-12-16T08:00:00.000Z'
  const giantMid = '2026-12-16T09:15:00.000Z'
  const giantEnd = '2026-12-16T10:30:00.000Z'
  const padPayload = 'x'.repeat(100_000)
  // First-line session_meta > 256 KiB (~310 KiB) to verify large headers survive >64 MiB growth!
  const giantMetaLine = JSON.stringify({
    timestamp: giantStart,
    type: 'session_meta',
    payload: {
      id: 'codex-giant-1',
      timestamp: giantStart,
      cwd: sharedRepo,
      git: { branch: 'main' },
      instructions: 'h'.repeat(310_000),
    },
  })
  const giantLines = [
    giantMetaLine,
    JSON.stringify({ timestamp: giantStart, type: 'event_msg', payload: { type: 'user_message', message: 'Build giant rollout resilience' } }),
  ]
  // Push file strictly past 64 MiB (64 * 1024 * 1024 = 67,108,864 bytes), with a unique middle message!
  for (let i = 0; i < 680; i += 1) {
    if (i === 340) {
      giantLines.push(JSON.stringify({
        timestamp: giantMid,
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Oversized middle message GIANT_MIDDLE_NEEDLE_TOKEN here' },
      }))
    }
    giantLines.push(JSON.stringify({
      timestamp: '2026-12-16T09:00:00.000Z',
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: `c-${i}`, output: padPayload },
    }))
  }
  giantLines.push(
    JSON.stringify({ timestamp: giantEnd, type: 'event_msg', payload: { type: 'user_message', message: 'Latest message after 64 MiB threshold' } }),
    JSON.stringify({ timestamp: giantEnd, type: 'event_msg', payload: { type: 'agent_message', message: 'Session is still visible after 64 MiB.' } }),
  )
  await writeFile(giantRollout, giantLines.join('\n') + '\n', 'utf8')

  // Simulate pre-existing stale codex-v2 & codex-v4 ignored cache entries from before the fix
  const oldStampV2 = await stampTranscript(giantRollout, 'codex-v2')
  await putIgnoredTranscript(oldStampV2)
  assert.equal((await lookupCachedTranscript(oldStampV2)).status, 'ignored')
  const newStampV5 = await stampTranscript(giantRollout, 'codex-v5')
  assert.equal((await lookupCachedTranscript(newStampV5)).status, 'miss', 'Bumping to codex-v5 must invalidate stale ignored cache entries')

  const parsedGiant = await parseCodexTranscript(giantRollout, deps)
  assert.ok(parsedGiant, '>64 MiB Codex rollout with 310 KiB session_meta header must NOT return null')
  assert.equal(parsedGiant.session.id, 'codex-giant-1')
  assert.equal(parsedGiant.session.cwd, sharedRepo)
  assert.equal(parsedGiant.session.partialHistory, true, '>64 MiB session must indicate partialHistory')
  assert.equal(parsedGiant.historyGap?.oversized, true)
  assert.ok(parsedGiant.messages.some((m) => m.text.includes('Build giant rollout resilience')), 'Opening message after 310 KiB header must be retained')
  assert.ok(parsedGiant.messages.some((m) => m.text.includes('Latest message after 64 MiB threshold')), 'Recent tail message must be retained')

  // 3 MiB ASCII session_meta header (both before and after crossing 64 MiB, with payload before type too)
  assert.equal(MAX_CODEX_HEADER_LINE_CHARS, 4 * 1024 * 1024)
  const threeMibRollout = path.join(base, 'codex-3mib-header.jsonl')
  const threeMibMeta = JSON.stringify({
    payload: {
      id: 'codex-3mib-header-1',
      timestamp: giantStart,
      cwd: sharedRepo,
      instructions: 'x'.repeat(3 * 1024 * 1024),
    },
    type: 'session_meta',
    timestamp: giantStart,
  })
  const threeMibBaseLines = [
    threeMibMeta,
    JSON.stringify({ timestamp: giantStart, type: 'event_msg', payload: { type: 'user_message', message: 'Prompt after 3 MiB header' } }),
    JSON.stringify({ timestamp: giantEnd, type: 'event_msg', payload: { type: 'agent_message', message: 'Reply after 3 MiB header' } }),
  ]
  await writeFile(threeMibRollout, threeMibBaseLines.join('\n') + '\n', 'utf8')
  const parsedThreeMibBefore = await parseCodexTranscript(threeMibRollout, deps)
  assert.equal(parsedThreeMibBefore?.session.id, 'codex-3mib-header-1', '3 MiB ASCII session_meta header must parse below 64 MiB')
  assert.ok(parsedThreeMibBefore?.messages.some((m) => m.text.includes('Prompt after 3 MiB header')))
  // Grow past 64 MiB
  const grownThreeMibLines = [threeMibMeta, threeMibBaseLines[1]]
  for (let i = 0; i < 660; i += 1) {
    grownThreeMibLines.push(JSON.stringify({
      timestamp: '2026-12-16T09:10:00.000Z',
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: `g-${i}`, output: padPayload },
    }))
  }
  grownThreeMibLines.push(JSON.stringify({ timestamp: giantEnd, type: 'event_msg', payload: { type: 'agent_message', message: 'Latest after 3 MiB header and 64 MiB growth' } }))
  await writeFile(threeMibRollout, grownThreeMibLines.join('\n') + '\n', 'utf8')
  const parsedThreeMibAfter = await parseCodexTranscript(threeMibRollout, deps)
  assert.equal(parsedThreeMibAfter?.session.id, 'codex-3mib-header-1', '3 MiB ASCII session_meta header must parse past 64 MiB')
  assert.ok(parsedThreeMibAfter?.messages.some((m) => m.text.includes('Prompt after 3 MiB header')))
  assert.ok(parsedThreeMibAfter?.messages.some((m) => m.text.includes('Latest after 3 MiB header and 64 MiB growth')))

  // Oversized search + open directly at middle message even when full loading is unavailable
  const giantHits = await searchCodexTranscriptFile(giantRollout, 'codex-giant-1', 'GIANT_MIDDLE_NEEDLE_TOKEN')
  assert.equal(giantHits.length, 1, 'Search must find middle message inside >64 MiB oversized rollout')
  const openedGiantAtHit = await parseCodexTranscript(giantRollout, deps, {
    aroundMessageId: giantHits[0].messageId,
    aroundTimestamp: giantHits[0].timestamp,
  })
  assert.ok(
    openedGiantAtHit?.messages.some((m) => m.id === giantHits[0].messageId && m.text.includes('GIANT_MIDDLE_NEEDLE_TOKEN')),
    'Opening oversized >64 MiB session at search hit must include exact matching message ID',
  )

  // =========================================================================
  // 5) Full-transcript search beyond 1,500-message display window (Codex & Claude)
  // =========================================================================
  const longCodexPath = path.join(base, 'long-1600-codex.jsonl')
  const baseMs = Date.parse('2026-12-16T01:00:00.000Z')
  const longCodexLines = [
    JSON.stringify({ timestamp: new Date(baseMs).toISOString(), type: 'session_meta', payload: { id: 'codex-long-1600', timestamp: new Date(baseMs).toISOString(), cwd: sharedRepo } }),
  ]
  for (let i = 1; i <= 1600; i += 1) {
    const ts = new Date(baseMs + i * 1000).toISOString()
    const isUser = i % 2 === 1
    let msgText = `Routine message #${i}`
    if (i === 36) msgText = 'Middle gap message ALPHA_MSG_36_TOKEN here'
    if (i === 1600) msgText = 'Final message OMEGA_MSG_1600_TOKEN here'
    longCodexLines.push(JSON.stringify({
      timestamp: ts,
      type: 'event_msg',
      payload: { type: isUser ? 'user_message' : 'agent_message', message: msgText },
    }))
  }
  await writeFile(longCodexPath, longCodexLines.join('\n') + '\n', 'utf8')

  const cappedCodex = await parseCodexTranscript(longCodexPath, deps)
  assert.equal(cappedCodex?.messages.length, 1500, 'Default display window stays capped at 1,500 messages')
  assert.equal(cappedCodex?.historyGap?.afterIndex, 20)
  assert.equal(cappedCodex?.historyGap?.omittedCount, 100)
  assert.equal(cappedCodex?.historyGap?.totalCount, 1600)
  assert.equal(cappedCodex?.historyGap?.canLoadFull, true)

  const hitsAlpha = await searchCodexTranscriptFile(longCodexPath, 'codex-long-1600', 'ALPHA_MSG_36_TOKEN')
  const hitsOmega = await searchCodexTranscriptFile(longCodexPath, 'codex-long-1600', 'OMEGA_MSG_1600_TOKEN')
  assert.equal(hitsAlpha.length, 1, 'Search must find message #36 inside the hidden gap')
  assert.equal(hitsAlpha[0].inGap, true)
  assert.equal(hitsOmega.length, 1, 'Search must find message #1600')

  const openedAtAlpha = await parseCodexTranscript(longCodexPath, deps, {
    aroundMessageId: hitsAlpha[0].messageId,
    aroundTimestamp: hitsAlpha[0].timestamp,
  })
  assert.ok(
    openedAtAlpha?.messages.some((m) => m.id === hitsAlpha[0].messageId && m.text.includes('ALPHA_MSG_36_TOKEN')),
    'Opening session at message #36 must include the exact matching message ID',
  )
  const fullCodex = await parseCodexTranscript(longCodexPath, deps, { includeAllMessages: true })
  assert.equal(fullCodex?.messages.length, 1600)
  assert.equal(fullCodex?.historyGap, undefined)

  // Verify Claude 1,600-message search + gap loading as well
  const longClaudePath = path.join(base, 'long-1600-claude.jsonl')
  const longClaudeLines = []
  for (let i = 1; i <= 1600; i += 1) {
    const ts = new Date(baseMs + i * 1000).toISOString()
    const role = i % 2 === 1 ? 'user' : 'assistant'
    const text = i === 36 ? 'Claude gap CLAUDE_GAP_36_TOKEN' : i === 1600 ? 'Claude end CLAUDE_END_1600_TOKEN' : `Claude turn ${i}`
    longClaudeLines.push(JSON.stringify({
      type: role,
      sessionId: 'claude-long-1600',
      cwd: sharedRepo,
      timestamp: ts,
      message: { role, content: text },
    }))
  }
  await writeFile(longClaudePath, longClaudeLines.join('\n') + '\n', 'utf8')
  const cappedClaude = await parseTranscript(longClaudePath, new Map(), new Map(), new Map(), deps)
  assert.equal(cappedClaude?.messages.length, 1500)
  assert.equal(cappedClaude?.historyGap?.omittedCount, 100)
  const claudeHit36 = await searchClaudeTranscriptFile(longClaudePath, 'claude-long-1600', 'CLAUDE_GAP_36_TOKEN')
  assert.equal(claudeHit36.length, 1)
  assert.equal(claudeHit36[0].inGap, true)
  const fullClaude = await parseTranscript(longClaudePath, new Map(), new Map(), new Map(), deps, { includeAllMessages: true })
  assert.equal(fullClaude?.messages.length, 1600)
  assert.ok(fullClaude?.messages.some((m) => m.id === claudeHit36[0].messageId))

  // Verify >32 MiB Claude transcript: marks partialHistory even with only 2 recent messages,
  // AND streams/opens early message before 32 MiB cutoff both before and after adding 1,600 more messages
  const giantClaudePath = path.join(base, 'giant-33mib-claude.jsonl')
  const giantClaudePad = 'z'.repeat(100_000)
  const giantClaudeLines = [
    JSON.stringify({
      type: 'user',
      sessionId: 'claude-giant-33m',
      cwd: sharedRepo,
      timestamp: '2026-12-16T01:00:01.000Z',
      message: { role: 'user', content: 'Early Claude message CLAUDE_EARLY_32M_NEEDLE before 32 MiB output' },
    }),
  ]
  for (let i = 0; i < 345; i += 1) {
    giantClaudeLines.push(JSON.stringify({
      type: 'progress',
      sessionId: 'claude-giant-33m',
      cwd: sharedRepo,
      timestamp: '2026-12-16T02:00:00.000Z',
      data: giantClaudePad,
    }))
  }
  giantClaudeLines.push(
    JSON.stringify({
      type: 'user',
      sessionId: 'claude-giant-33m',
      cwd: sharedRepo,
      timestamp: '2026-12-16T03:00:01.000Z',
      message: { role: 'user', content: 'Recent Claude prompt #1 after 32 MiB' },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId: 'claude-giant-33m',
      cwd: sharedRepo,
      timestamp: '2026-12-16T03:00:02.000Z',
      message: { role: 'assistant', content: 'Recent Claude reply #2 after 32 MiB' },
    }),
  )
  await writeFile(giantClaudePath, giantClaudeLines.join('\n') + '\n', 'utf8')

  const parsedGiantClaude = await parseTranscript(giantClaudePath, new Map(), new Map(), new Map(), deps)
  assert.equal(parsedGiantClaude?.session.partialHistory, true, '>32 MiB Claude transcript with only 2 recent messages must mark partialHistory')
  assert.equal(parsedGiantClaude?.historyGap?.oversized, true)
  assert.equal(parsedGiantClaude?.historyGap?.canLoadFull, false)
  const earlyClaudeHits = await searchClaudeTranscriptFile(giantClaudePath, 'claude-giant-33m', 'CLAUDE_EARLY_32M_NEEDLE')
  assert.equal(earlyClaudeHits.length, 1, 'Search must find early message before 32 MiB cutoff in Claude file')
  assert.equal(earlyClaudeHits[0].inGap, true)
  const openedGiantClaude = await parseTranscript(giantClaudePath, new Map(), new Map(), new Map(), deps, {
    aroundMessageId: earlyClaudeHits[0].messageId,
    aroundTimestamp: earlyClaudeHits[0].timestamp,
  })
  assert.ok(
    openedGiantClaude?.messages.some((m) => m.id === earlyClaudeHits[0].messageId && m.text.includes('CLAUDE_EARLY_32M_NEEDLE')),
    'Open at message must load early Claude passage before 32 MiB cutoff (2-recent-message case)',
  )

  // Append 1,600 more messages to the >32 MiB Claude transcript and verify Open at message still displays the early hit
  for (let i = 1; i <= 1600; i += 1) {
    const ts = new Date(Date.parse('2026-12-16T04:00:00.000Z') + i * 1000).toISOString()
    const role = i % 2 === 1 ? 'user' : 'assistant'
    giantClaudeLines.push(JSON.stringify({
      type: role,
      sessionId: 'claude-giant-33m',
      cwd: sharedRepo,
      timestamp: ts,
      message: { role, content: `Tail Claude message #${i}` },
    }))
  }
  await writeFile(giantClaudePath, giantClaudeLines.join('\n') + '\n', 'utf8')
  const earlyClaudeHitsAfter1600 = await searchClaudeTranscriptFile(giantClaudePath, 'claude-giant-33m', 'CLAUDE_EARLY_32M_NEEDLE')
  assert.equal(earlyClaudeHitsAfter1600.length, 1)
  const openedGiantClaudeAfter1600 = await parseTranscript(giantClaudePath, new Map(), new Map(), new Map(), deps, {
    aroundMessageId: earlyClaudeHitsAfter1600[0].messageId,
    aroundTimestamp: earlyClaudeHitsAfter1600[0].timestamp,
  })
  assert.ok(
    openedGiantClaudeAfter1600?.messages.some((m) => m.id === earlyClaudeHitsAfter1600[0].messageId && m.text.includes('CLAUDE_EARLY_32M_NEEDLE')),
    'Open at message must load early Claude passage even after 1,600 additional tail messages',
  )

  // Verify compiled desktop renderer + preload wire automatic full-transcript search + open-at-message + deduplication
  const compiledRenderer = await readFile(path.join(root, 'apps/desktop/dist/renderer/renderer.js'), 'utf8')
  const compiledPreload = await readFile(path.join(root, 'apps/desktop/dist/electron/preload.cjs'), 'utf8')
  assert.ok(compiledRenderer.includes('runTranscriptFullSearch'), 'Compiled renderer must invoke runTranscriptFullSearch on transcript search input')
  assert.ok(compiledRenderer.includes('remoteSearchScopeKey'), 'Compiled renderer must deduplicate full-transcript search by scope + query')
  const loadAllMatch = compiledRenderer.match(/async function loadAllTranscriptSessionsForSearch\(\) \{[\s\S]*?\n\}/)
  assert.ok(loadAllMatch && !loadAllMatch[0].includes('runTranscriptFullSearch'), 'loadAllTranscriptSessionsForSearch must NOT start a duplicate full search')
  assert.ok(compiledRenderer.includes('transcript-open-search-hit'), 'Compiled renderer must render clickable full-transcript search hits')
  assert.ok(compiledRenderer.includes('aroundMessageId'), 'Compiled renderer must open search hits directly at aroundMessageId')
  assert.ok(compiledPreload.includes('workstreamId') && compiledPreload.includes('aroundMessageId'), 'Compiled preload must forward workstreamId and aroundMessageId')

  // =========================================================================
  // 6) Lesson extraction holds bounded full transcripts across doubling count
  // =========================================================================
  async function measurePeakHydrated(sessionCount, mode) {
    const indexed = Array.from({ length: sessionCount }, (_, idx) => {
      const full = makeLessonResult(`stream-${mode}-${sessionCount}-${idx}`, `Lesson rule #${idx}`)
      return compactTranscriptParseResult(full)
    })
    let inFlight = 0
    let peak = 0
    const hydrateSession = async (entry) => {
      inFlight += 1
      if (inFlight > peak) peak = inFlight
      await new Promise((r) => setTimeout(r, 3))
      const hydrated = makeLessonResult(entry.session.id, `Hydrated lesson for ${entry.session.id}`)
      inFlight -= 1
      return hydrated
    }
    if (mode === 'dry') {
      const res = await dryRunRefine({ sessionResults: indexed, concurrency: 4, hydrateSession })
      assert.equal(res.length, sessionCount)
    } else {
      const job = startRefineJob({
        sessionResults: indexed,
        concurrency: 4,
        force: true,
        hydrateSession,
        runner: async () => JSON.stringify({ lessons: [] }),
      })
      for (let t = 0; t < 200; t += 1) {
        const cur = getJob(job.jobId)
        if (cur?.state === 'done' || cur?.state === 'error') break
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.equal(getJob(job.jobId)?.processed, sessionCount)
    }
    return peak
  }

  const peakDry20 = await measurePeakHydrated(20, 'dry')
  const peakDry40 = await measurePeakHydrated(40, 'dry')
  const peakLive20 = await measurePeakHydrated(20, 'live')
  const peakLive40 = await measurePeakHydrated(40, 'live')
  assert.ok(peakDry20 <= 4 && peakDry40 <= 4, `dryRunRefine peak hydrated must stay <= 4 (got ${peakDry20}, ${peakDry40})`)
  assert.ok(peakLive20 <= 4 && peakLive40 <= 4, `startRefineJob peak hydrated must stay <= 4 (got ${peakLive20}, ${peakLive40})`)

  // =========================================================================
  // 4) Nested Git with staged .env inside datasets/ (ordinary + shared clone)
  // =========================================================================
  const moveProj = path.join(base, 'proj-with-dataset-git')
  const nestedDatasetRepo = path.join(moveProj, 'datasets', 'shared-project')
  await mkdir(path.join(moveProj, 'src'), { recursive: true })
  await mkdir(nestedDatasetRepo, { recursive: true })
  git(moveProj, ['init'])
  await writeFile(path.join(moveProj, 'src', 'main.ts'), 'console.log("hello")\n', 'utf8')
  git(moveProj, ['add', 'src/main.ts'])
  git(moveProj, ['commit', '-m', 'init main'])

  // Ordinary nested git repo in datasets/shared-project with staged .env
  git(nestedDatasetRepo, ['init'])
  await writeFile(path.join(nestedDatasetRepo, 'data.csv'), 'a,b\n1,2\n', 'utf8')
  await writeFile(path.join(nestedDatasetRepo, '.env'), 'SECRET_KEY=do-not-leak\n', 'utf8')
  git(nestedDatasetRepo, ['add', 'data.csv'])
  git(nestedDatasetRepo, ['add', '-f', '.env'])

  // Shared clone inside datasets/shared-clone with staged .env too
  const originForDataset = path.join(base, 'origin-for-dataset')
  await mkdir(originForDataset, { recursive: true })
  git(originForDataset, ['init'])
  await writeFile(path.join(originForDataset, 'README.md'), 'dataset repo\n', 'utf8')
  git(originForDataset, ['add', 'README.md'])
  git(originForDataset, ['commit', '-m', 'init dataset'])
  const nestedSharedClone = path.join(moveProj, 'datasets', 'shared-clone')
  git(path.join(moveProj, 'datasets'), ['clone', '--shared', originForDataset, 'shared-clone'])
  await writeFile(path.join(nestedSharedClone, '.env'), 'SHARED_SECRET=never-copy\n', 'utf8')
  git(nestedSharedClone, ['add', '-f', '.env'])

  const group4 = { root: moveProj, members: [{ id: 'ws-m4', name: 'Move4' }], running: 0 }
  const preview4 = inventory(group4).preview
  assert.ok(
    preview4.omittedGit.some((r) => r.path === 'datasets/shared-project/.git' && r.files.includes('datasets/shared-project/.env')),
    'Preview must report omitted nested Git metadata for ordinary dataset checkout with staged .env',
  )
  assert.ok(
    preview4.omittedGit.some((r) => r.path === 'datasets/shared-clone/.git' && r.files.includes('datasets/shared-clone/.env')),
    'Preview must report omitted nested Git metadata for shared dataset checkout with staged .env',
  )

  // Full move (`scope: 'all'`, even with `selfContainedGit: true`) must NOT copy staged .env or nested .git
  const fullPlan4 = inventory(group4, 'all', undefined, true, { selfContainedGit: true })
  const dest4 = path.join(base, 'dest-4')
  await mkdir(dest4, { recursive: true })
  await syncFiles(null, moveProj, { dir: dest4, published: false }, fullPlan4.paths, false, () => {}, new AbortController().signal, { selfContainedGit: true })
  assert.equal(existsSync(path.join(dest4, 'datasets', 'shared-project', '.env')), false)
  assert.equal(existsSync(path.join(dest4, 'datasets', 'shared-project', '.git')), false)
  assert.equal(existsSync(path.join(dest4, 'datasets', 'shared-clone', '.env')), false)
  assert.equal(existsSync(path.join(dest4, 'datasets', 'shared-clone', '.git')), false)
  assert.throws(
    () => git(path.join(dest4, 'datasets', 'shared-project'), ['show', ':.env']),
    'git show :.env must fail on destination for ordinary dataset repo',
  )
  assert.throws(
    () => git(path.join(dest4, 'datasets', 'shared-clone'), ['show', ':.env']),
    'git show :.env must fail on destination for shared dataset repo',
  )

  // Code-only move (`scope: 'code'`) must still skip dataset data files and nested dataset .git
  const codePlan4 = inventory(group4, 'code', new Map(), true)
  assert.ok(codePlan4.paths.includes('./src/main.ts'))
  assert.ok(
    !codePlan4.paths.some((p) => p.endsWith('data.csv') || (p.startsWith('./datasets/') && p.includes('/.git'))),
    'Code-only move must skip dataset data files and nested dataset .git',
  )

  // =========================================================================
  // 7) Shared Git clone: (7a) exclude origin-only staged .env, (7b) repair/catch truncated objects + offline fsck, (7c) sibling repos under one root
  // =========================================================================
  const sharedOrigin = path.join(base, 'shared-origin')
  await mkdir(sharedOrigin, { recursive: true })
  git(sharedOrigin, ['init'])
  await writeFile(path.join(sharedOrigin, 'README.md'), 'promised git history v1\n', 'utf8')
  git(sharedOrigin, ['add', 'README.md'])
  git(sharedOrigin, ['commit', '-m', 'initial commit in origin'])
  await writeFile(path.join(sharedOrigin, 'app.ts'), 'export const v = 2\n', 'utf8')
  git(sharedOrigin, ['add', 'app.ts'])
  git(sharedOrigin, ['commit', '-m', 'second commit in origin'])

  const sharedClone = path.join(base, 'shared-clone-project')
  git(base, ['clone', '--shared', sharedOrigin, 'shared-clone-project'])
  assert.ok(existsSync(path.join(sharedClone, '.git', 'objects', 'info', 'alternates')))

  // 7a + 7d (space estimate): Stage 5 MiB of unrelated dummy data + .env ONLY in sharedOrigin (NOT in sharedClone!)
  await writeFile(path.join(sharedOrigin, '.env'), 'ORIGIN_ONLY_SECRET=never-leak-into-clone\n', 'utf8')
  await writeFile(path.join(sharedOrigin, 'origin-only-5mib.bin'), Buffer.alloc(5 * 1024 * 1024, 0x61))
  git(sharedOrigin, ['add', '-f', '.env', 'origin-only-5mib.bin'])
  const originSecretBlob = git(sharedOrigin, ['rev-parse', ':.env'])
  assert.match(originSecretBlob, /^[0-9a-f]{40}$/)

  // Create an unused branch on sharedClone to verify resumed-move ref change detection
  git(sharedClone, ['branch', 'unused-branch'])

  const group7 = { root: sharedClone, members: [{ id: 'ws-m7', name: 'SharedClone' }], running: 0 }
  const preview7 = inventory(group7).preview
  assert.equal(preview7.externalGit.length, 1, 'Move preview must flag external object store on git clone --shared')
  assert.equal(preview7.externalGit[0].path, '.git')
  assert.ok(preview7.externalGit[0].bytes > 0)
  assert.ok(
    preview7.externalGit[0].bytes < 64 * 1024,
    `Shared Git space estimate must reflect selected checkout objects (~2 KiB), not 5 MiB origin-only blob (got ${preview7.externalGit[0].bytes})`,
  )
  assert.ok(preview7.omittedGit.some((r) => r.path === '.git' && r.reason === 'alternates'))

  // Self-contained copy must keep fingerprint identical to preview and pack ONLY reachable/indexed objects
  const selfContainedPlan7 = inventory(group7, 'code', new Map(), true, { selfContainedGit: true })
  assert.equal(selfContainedPlan7.preview.workingFingerprint, preview7.workingFingerprint, 'Self-contained toggle must not break preview workingFingerprint')
  assert.equal(selfContainedPlan7.preview.fingerprint, preview7.fingerprint, 'Self-contained toggle must not break preview fingerprint')
  assert.equal(selfContainedPlan7.preview.omittedGit.length, 0)
  assert.equal(selfContainedPlan7.alternateSyncs.length, 1)
  assert.ok(
    selfContainedPlan7.bytes < 128 * 1024,
    `Free-space plan.bytes must exclude 5 MiB origin-only staged blob (got ${selfContainedPlan7.bytes})`,
  )

  const dest7Self = path.join(base, 'dest-7-self-contained')
  await mkdir(dest7Self, { recursive: true })
  const sig7 = new AbortController().signal
  await syncFiles(null, sharedClone, { dir: dest7Self, published: false }, selfContainedPlan7.paths, false, () => {}, sig7, { selfContainedGit: true })
  for (const altSync of selfContainedPlan7.alternateSyncs) {
    const repoFolder = altSync.relative ? path.join(sharedClone, altSync.relative) : sharedClone
    const destObjects = path.join(dest7Self, altSync.relative, '.git', 'objects')
    await syncPortableGitPack(null, repoFolder, destObjects, false, sig7)
  }
  // Verify pass succeeds cleanly
  await syncFiles(null, sharedClone, { dir: dest7Self, published: false }, selfContainedPlan7.paths, true, () => {}, sig7, { selfContainedGit: true })
  for (const altSync of selfContainedPlan7.alternateSyncs) {
    const repoFolder = altSync.relative ? path.join(sharedClone, altSync.relative) : sharedClone
    const destObjects = path.join(dest7Self, altSync.relative, '.git', 'objects')
    await syncPortableGitPack(null, repoFolder, destObjects, true, sig7)
  }

  // 7b: Truncate the copied portable pack to 4 bytes -> verify MUST fail, fsck MUST fail, retry MUST repair!
  const packDir7 = path.join(dest7Self, '.git', 'objects', 'pack')
  const packFiles7 = readdirSync(packDir7).filter((name) => name.endsWith('.pack'))
  assert.equal(packFiles7.length, 1, 'Portable pack must exist in destination .git/objects/pack')
  const targetPackPath = path.join(packDir7, packFiles7[0])
  await chmod(targetPackPath, 0o644)
  await truncate(targetPackPath, 4)
  await chmod(targetPackPath, 0o444)

  await assert.rejects(
    () => syncPortableGitPack(null, sharedClone, path.join(dest7Self, '.git', 'objects'), true, sig7),
    /Verification failed/,
    'Verification must detect truncated pack file',
  )
  assert.throws(
    () => verifyGitOfflineIntegrity(dest7Self, ['']),
    /failed offline integrity check/,
    'Offline integrity check must reject truncated pack before publication',
  )
  // Retry copy -> checksum repair!
  await syncPortableGitPack(null, sharedClone, path.join(dest7Self, '.git', 'objects'), false, sig7)
  await syncPortableGitPack(null, sharedClone, path.join(dest7Self, '.git', 'objects'), true, sig7)
  verifyGitOfflineIntegrity(dest7Self, [''])

  // Also verify a stray truncated 4-byte loose object in destination is caught by verifyGitOfflineIntegrity
  const corruptLooseDir = path.join(dest7Self, '.git', 'objects', 'aa')
  const corruptLoosePath = path.join(corruptLooseDir, 'a'.repeat(38))
  await mkdir(corruptLooseDir, { recursive: true })
  await writeFile(corruptLoosePath, Buffer.from([1, 2, 3, 4]))
  assert.throws(
    () => verifyGitOfflineIntegrity(dest7Self, ['']),
    /failed offline integrity check/,
    'Offline integrity check must catch a truncated loose object',
  )
  await rm(corruptLoosePath, { force: true })

  // Omit-Git mode check (working files only, no broken alternates)
  const omitPlan7 = inventory(group7, 'code', new Map(), true, { selfContainedGit: false })
  const dest7Omit = path.join(base, 'dest-7-omit-git')
  await mkdir(dest7Omit, { recursive: true })
  await syncFiles(null, sharedClone, { dir: dest7Omit, published: false }, omitPlan7.paths, false, () => {}, sig7)
  assert.equal(existsSync(path.join(dest7Omit, '.git')), false, 'Omit mode must leave .git out of destination')
  assert.equal(existsSync(path.join(dest7Omit, 'README.md')), true, 'Omit mode must still copy working files')

  // 7e: Delete unused-branch on laptop after an interrupted copy -> fingerprint MUST change (forcing fresh transfer)
  // AND offline/publish ref verification MUST reject the stale destination that still contains unused-branch!
  git(sharedClone, ['branch', '-D', 'unused-branch'])
  const plan7AfterDelete = inventory(group7, 'code', new Map(), true, { selfContainedGit: true })
  assert.notEqual(
    plan7AfterDelete.preview.fingerprint,
    selfContainedPlan7.preview.fingerprint,
    'Deleting a branch on a shared clone must change preview.fingerprint',
  )
  assert.notEqual(
    plan7AfterDelete.preview.workingFingerprint,
    selfContainedPlan7.preview.workingFingerprint,
    'Deleting a branch on a shared clone must change preview.workingFingerprint',
  )
  assert.notEqual(
    plan7AfterDelete.fingerprint,
    selfContainedPlan7.fingerprint,
    'Deleting a branch on a shared clone must change plan.fingerprint so retry uses a fresh staging dir',
  )
  assert.throws(
    () => verifyGitOfflineIntegrity(dest7Self, [''], plan7AfterDelete.gitRefs),
    /branches or tags/,
    'Offline integrity check must reject a destination that still retains a deleted branch',
  )
  // Sync into a fresh destination with plan7AfterDelete and verify deleted branch is absent
  const dest7Fresh = path.join(base, 'dest-7-fresh-after-branch-delete')
  await mkdir(dest7Fresh, { recursive: true })
  await syncFiles(null, sharedClone, { dir: dest7Fresh, published: false }, plan7AfterDelete.paths, false, () => {}, sig7, { selfContainedGit: true })
  for (const altSync of plan7AfterDelete.alternateSyncs) {
    const repoFolder = altSync.relative ? path.join(sharedClone, altSync.relative) : sharedClone
    const destObjects = path.join(dest7Fresh, altSync.relative, '.git', 'objects')
    await syncPortableGitPack(null, repoFolder, destObjects, false, sig7)
  }

  // Take sharedOrigin completely OFFLINE!
  await rm(sharedOrigin, { recursive: true, force: true })
  assert.equal(existsSync(path.join(dest7Self, '.git', 'objects', 'info', 'alternates')), false, 'Self-contained copy must not retain laptop alternates file')
  const headHash = git(dest7Self, ['rev-parse', 'HEAD'])
  assert.match(headHash, /^[0-9a-f]{40}$/, 'Desktop self-contained repo must read HEAD with source offline')
  const readmeAtHead = git(dest7Self, ['show', 'HEAD:README.md'])
  assert.equal(readmeAtHead, 'promised git history v1')
  verifyGitOfflineIntegrity(dest7Self, [''], selfContainedPlan7.gitRefs)
  verifyGitOfflineIntegrity(dest7Fresh, [''], plan7AfterDelete.gitRefs)
  assert.equal(git(dest7Fresh, ['branch', '--list', 'unused-branch']), '', 'Fresh desktop transfer must not contain deleted unused-branch')
  // 7a assertion: origin-only staged .env blob must NOT exist on destination!
  assert.throws(
    () => git(dest7Self, ['cat-file', '-e', originSecretBlob]),
    'Origin-only staged .env blob must NOT be copied into the desktop shared clone',
  )

  // 7c: Two repositories moving together under one project root (origin + sibling git clone --shared)
  const comboRoot = path.join(base, 'combo-two-repos')
  const comboOrigin = path.join(comboRoot, 'repo-origin')
  const comboSibling = path.join(comboRoot, 'repo-sibling')
  await mkdir(comboOrigin, { recursive: true })
  git(comboOrigin, ['init'])
  await writeFile(path.join(comboOrigin, 'README.md'), 'combo sibling readme\n', 'utf8')
  git(comboOrigin, ['add', 'README.md'])
  git(comboOrigin, ['commit', '-m', 'init combo origin'])
  git(comboRoot, ['clone', '--shared', comboOrigin, 'repo-sibling'])

  const group7c = { root: comboRoot, members: [{ id: 'ws-m7c', name: 'ComboRepos' }], running: 0 }
  const preview7c = inventory(group7c).preview
  assert.ok(
    preview7c.externalGit.some((e) => e.path === 'repo-sibling/.git'),
    'Sibling shared clone inside the same project root must still be flagged in externalGit',
  )
  const plan7c = inventory(group7c, 'code', new Map(), true, { selfContainedGit: true })
  const dest7c = path.join(base, 'dest-7c-combo')
  await mkdir(dest7c, { recursive: true })
  await syncFiles(null, comboRoot, { dir: dest7c, published: false }, plan7c.paths, false, () => {}, sig7, { selfContainedGit: true })
  for (const altSync of plan7c.alternateSyncs) {
    const repoFolder = altSync.relative ? path.join(comboRoot, altSync.relative) : comboRoot
    const destObjects = path.join(dest7c, altSync.relative, '.git', 'objects')
    await syncPortableGitPack(null, repoFolder, destObjects, false, sig7)
  }
  // Delete the entire laptop comboRoot so any absolute laptop path breaks!
  await rm(comboRoot, { recursive: true, force: true })
  verifyGitOfflineIntegrity(dest7c, ['repo-origin', 'repo-sibling'])
  assert.equal(git(path.join(dest7c, 'repo-origin'), ['show', 'HEAD:README.md']), 'combo sibling readme')
  assert.equal(git(path.join(dest7c, 'repo-sibling'), ['show', 'HEAD:README.md']), 'combo sibling readme')

  process.stdout.write('Review 2026-12-16 regression suite (items 1-7) passed.\n')
} finally {
  if (prevCodexHome === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = prevCodexHome
  await rm(base, { recursive: true, force: true })
}
