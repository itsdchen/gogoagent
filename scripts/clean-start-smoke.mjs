#!/usr/bin/env node

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..')

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function reservePort() {
  const server = http.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert(address && typeof address !== 'string', 'could not reserve a local test port')
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  return address.port
}

async function waitForHealth(baseUrl, childOutput) {
  let lastError = 'not ready'
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/health`)
      if (response.ok) return
      lastError = `health returned ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await delay(125)
  }
  throw new Error(`sidecar did not become healthy: ${lastError}\n${childOutput()}`)
}

async function requestJson(baseUrl, authToken, pathName, options = {}) {
  const response = await fetch(`${baseUrl}${pathName}`, {
    method: options.method ?? 'GET',
    headers: {
      authorization: `Bearer ${authToken}`,
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  if (!response.ok) throw new Error(`${pathName} returned ${response.status}: ${await response.text()}`)
  return response.json()
}

async function stop(child) {
  if (!child || child.exitCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    delay(5000),
  ])
  if (child.exitCode === null) {
    child.kill('SIGKILL')
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      delay(2000),
    ])
  }
}

async function verifyLabelJobDedup(testHome) {
  process.env.GOGOAGENT_STATE_DIR = path.join(testHome, 'label-job-state')
  process.env.GOGOAGENT_CACHE_DIR = path.join(testHome, 'label-job-cache')
  const modulePath = path.join(repoRoot, 'services/sidecar/dist/services/sidecar/src/lib/workstreamLabelJobs.js')
  const { startWorkstreamLabelJob } = await import(pathToFileURL(modulePath).href)
  const labelStorePath = path.join(repoRoot, 'services/sidecar/dist/services/sidecar/src/lib/workstreamLabels.js')
  const { applyCachedWorkstreamLabels, putManualWorkstreamLabel } = await import(pathToFileURL(labelStorePath).href)

  const startedAt = '2026-01-02T03:04:05.000Z'
  const workstreamId = 'workstream-label-dedupe'
  const sessionId = 'session-label-dedupe'
  const workstream = {
    id: workstreamId,
    name: 'Fallback name',
    repoRoot: path.join(testHome, 'label-repo'),
    repoId: 'label-repo',
    branch: 'main',
    sessionIds: [sessionId],
    firstStartedAt: startedAt,
    lastUpdatedAt: startedAt,
    sessionCount: 1,
    keptLessonCount: 0,
    touchedPathCount: 0,
  }
  const sessionResult = {
    session: {
      id: sessionId,
      projectId: 'label-repo',
      workstreamId,
      title: 'Fix duplicate naming',
      cwd: workstream.repoRoot,
      transcriptPath: path.join(testHome, 'label.jsonl'),
      status: 'archived',
      startedAt,
      updatedAt: startedAt,
      messageCount: 1,
      toolCallCount: 0,
      tokenCount: 0,
    },
    artifacts: [],
    messages: [{
      id: 'label-message',
      sessionId,
      role: 'user',
      timestamp: startedAt,
      text: 'Fix duplicate background naming jobs.',
    }],
    candidates: [],
  }

  let runnerCalls = 0
  let releaseRunner
  const runnerGate = new Promise((resolve) => { releaseRunner = resolve })
  const runner = async () => {
    runnerCalls += 1
    await runnerGate
    return JSON.stringify({ labels: [{ workstreamId, name: 'Naming Job Deduplication' }] })
  }
  const args = {
    workstreams: [workstream],
    sessionResults: [sessionResult],
    workLocations: [],
    runner,
  }

  const first = await startWorkstreamLabelJob(args)
  const duplicate = await startWorkstreamLabelJob(args)
  assert.equal(duplicate.jobId, first.jobId, 'identical active label requests should share one job')
  releaseRunner()

  for (let attempt = 0; attempt < 100 && first.state !== 'done' && first.state !== 'error'; attempt += 1) {
    await delay(20)
  }
  assert.equal(first.state, 'done', `deduplicated label job did not finish: ${JSON.stringify(first.errors)}`)
  assert.equal(runnerCalls, 1, 'duplicate label requests should invoke the LLM once')
  assert.equal(first.generated, 1, 'deduplicated label job should persist one label')

  const generatedWorkstream = { ...workstream }
  await applyCachedWorkstreamLabels([generatedWorkstream], [sessionResult], [])
  assert.equal(generatedWorkstream.name, 'Naming Job Deduplication', 'generated label should be applied')
  assert.equal(generatedWorkstream.nameSource, 'generated', 'generated label should expose its source')

  await putManualWorkstreamLabel(workstreamId, 'Manual Naming Choice')
  const manualWorkstream = { ...workstream }
  await applyCachedWorkstreamLabels([manualWorkstream], [sessionResult], [])
  assert.equal(manualWorkstream.name, 'Manual Naming Choice', 'manual label should take precedence')
  assert.equal(manualWorkstream.nameSource, 'manual', 'manual label should expose its source')
}

async function verifyNeedsInputDetection() {
  const modulePath = path.join(repoRoot, 'services/sidecar/dist/services/sidecar/src/lib/terminalHost.js')
  const { appendNeedsInputContext, inferNeedsInput } = await import(pathToFileURL(modulePath).href)
  const record = { kind: 'codex', needsInput: undefined }

  let context = appendNeedsInputContext('', 'Do you want to pro')
  record.needsInput = inferNeedsInput(record, 'Do you want to pro', context)
  context = appendNeedsInputContext(context, 'ceed?\r\n› 1. Ye')
  record.needsInput = inferNeedsInput(record, 'ceed?\r\n› 1. Ye', context)
  assert.equal(record.needsInput, true, 'split Codex confirmation prompt should require input')

  record.needsInput = inferNeedsInput(record, 'Esc to interrupt', context)
  assert.equal(record.needsInput, false, 'working indicator should clear an older prompt')

  const footer = 'Esc to cancel · Tab to amend · ctrl+e to explain'
  assert.equal(
    inferNeedsInput({ kind: 'codex', needsInput: undefined }, footer, footer),
    true,
    'Codex confirmation footer should require input',
  )
}

async function verifyTerminalLogCache(testHome) {
  const modulePath = path.join(repoRoot, 'services/sidecar/dist/services/sidecar/src/lib/terminalLogs.js')
  const { loadTerminalLogSessions } = await import(pathToFileURL(modulePath).href)
  const terminalDir = path.join(testHome, 'terminal-cache-fixture')
  const logPath = path.join(terminalDir, 'cached.ansi.log')
  const metadataPath = path.join(terminalDir, 'cached.json')
  await mkdir(terminalDir, { recursive: true })
  await writeFile(logPath, 'first terminal cache line\n')
  await writeFile(metadataPath, JSON.stringify({
    version: 1,
    id: 'terminal-cache-fixture',
    kind: 'shell',
    title: 'Terminal cache fixture',
    command: 'bash',
    cwd: path.join(testHome, 'terminal-cache-repo'),
    startedAt: '2026-01-02T03:04:05.000Z',
    lastActivityAt: '2026-01-02T03:05:05.000Z',
    status: 'exited',
    logPath,
    logBytes: 26,
    userInteracted: true,
  }))
  const deps = {
    resolveProjectRoot: async (cwd) => cwd,
    projectIdForRoot: (cwd) => `project:${cwd}`,
  }

  const first = await loadTerminalLogSessions(terminalDir, deps)
  const cached = await loadTerminalLogSessions(terminalDir, deps)
  assert.equal(first.length, 1, 'terminal cache fixture was not indexed')
  assert.strictEqual(cached[0], first[0], 'unchanged terminal logs should reuse their parsed result')

  await writeFile(logPath, 'first terminal cache line\nsecond line\n')
  const refreshed = await loadTerminalLogSessions(terminalDir, deps)
  assert.notStrictEqual(refreshed[0], first[0], 'changed terminal logs should invalidate their parsed result')
  assert.match(refreshed[0].messages.map((message) => message.text).join('\n'), /second line/)
}

async function main() {
  const testHome = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-clean-start-'))
  let sidecar
  let output = ''

  try {
    // Launching a named task creates the label store. Test migration before that first write.
    const legacyCacheDir = path.join(testHome, '.cache', 'gogoagent')
    await mkdir(legacyCacheDir, { recursive: true })
    await writeFile(path.join(legacyCacheDir, 'workstream-labels.json'), JSON.stringify({
      version: 'v4',
      entries: {
        'migration-sentinel': {
          key: 'manual',
          name: 'Migrated Workstream',
          source: 'manual',
          updatedAt: '2026-01-02T03:06:05.000Z',
          version: 'v4',
        },
      },
    }))
    const fakeAgentShell = path.join(testHome, 'synthetic-agent-shell')
    await writeFile(fakeAgentShell, `#!/bin/sh
case "$2" in
  *"Inspect latency"*|*"Check timing"*) printf '%s\\n' "$2"; sleep 20; exit ;;
  *agy*) stty raw -echo; printf '\\033[?2004hStarting'; sleep 0.1; printf '\\033[?2004l'; sleep 0.45; printf '\\033[?2004hReady'; exec cat ;;
  *claude*) stty raw -echo; printf '\\033[?2004hApproval required. Approve this test command?\\n1. Yes, continue\\n2. No, stop\\nEnter choice: '; exec cat ;;
esac
printf 'Approval required. Approve this test command?\\n1. Yes, continue\\n2. No, stop\\nEnter choice: '
IFS= read -r choice
printf '\\nAgent received: %s\\n' "$choice"
sleep 1
`, { mode: 0o755 })
    const port = await reservePort()
    const baseUrl = `http://127.0.0.1:${port}`
    sidecar = spawn(process.execPath, ['services/sidecar/dist/services/sidecar/src/index.js'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOME: testHome,
        CODEX_HOME: path.join(testHome, '.codex'),
        SHELL: fakeAgentShell,
        GOGOAGENT_PORT: String(port),
        GOGOAGENT_SNAPSHOT_CACHE_MS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    sidecar.stdout.on('data', (chunk) => { output += chunk })
    sidecar.stderr.on('data', (chunk) => { output += chunk })

    await waitForHealth(baseUrl, () => output)
    const token = (await readFile(path.join(testHome, '.gogoagent', `sidecar-${port}.token`), 'utf8')).trim()
    assert(token, 'sidecar did not create an authentication token')

    const staleHealth = await fetch(`${baseUrl}/health`, {
      headers: { authorization: 'Bearer stale-clean-start-token' },
    })
    assert.equal(staleHealth.status, 401, 'health should reject a supplied stale token')
    const authenticatedHealth = await fetch(`${baseUrl}/health`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(authenticatedHealth.status, 200, 'health should accept the current sidecar token')

    const remoteHome = await requestJson(baseUrl, token, '/fs/inspect-directory?input=~')
    assert.equal(remoteHome.path, testHome, 'directory inspection should use the sidecar machine home')
    assert.equal(remoteHome.isDirectory, true)
    const remoteMissing = await requestJson(baseUrl, token, '/fs/inspect-directory?input=missing-project')
    assert.equal(remoteMissing.path, path.join(testHome, 'missing-project'))
    assert.equal(remoteMissing.exists, false)

    const emptySnapshot = await requestJson(baseUrl, token, '/snapshot')
    assert.equal(emptySnapshot.sessions.length, 0, 'a clean home should have no sessions')
    assert.equal(emptySnapshot.workstreams.length, 0, 'a clean home should have no workstreams')

    const fixtureDir = path.join(testHome, '.claude', 'projects', 'clean-start-fixture')
    await mkdir(fixtureDir, { recursive: true })
    await writeFile(path.join(fixtureDir, 'clean-start-session.jsonl'), `${JSON.stringify({
      type: 'user',
      sessionId: 'clean-start-session',
      cwd: path.join(testHome, 'fixture-repo'),
      gitBranch: 'main',
      timestamp: '2026-01-02T03:04:05.000Z',
      message: { content: 'Create the clean-start fixture workstream.' },
    })}\n`)

    const debugState = await requestJson(baseUrl, token, '/debug/rescan', { method: 'POST' })
    assert.equal(debugState.counts.transcriptFiles, 1, 'fixture transcript was not discovered')

    const populatedSnapshot = await requestJson(baseUrl, token, '/snapshot')
    assert.equal(populatedSnapshot.sessions.length, 1, 'fixture did not become a session')
    assert.equal(populatedSnapshot.workstreams.length, 1, 'fixture did not become a workstream')
    assert.match(populatedSnapshot.workstreams[0].name, /clean-start fixture/i)

    const projectId = populatedSnapshot.workstreams[0].id
    const savedState = await requestJson(baseUrl, token, `/workstreams/${encodeURIComponent(projectId)}/state`, {
      method: 'PATCH',
      body: {
        goal: 'Verify shared workstream state.',
        currentState: 'Smoke test is exercising the sidecar API.',
        blocker: 'Review the synthetic blocker.',
        nextAction: 'Clear the blocker after checking attention.',
        lastVerification: 'Discovery smoke fixture loaded.',
      },
    })
    assert.equal(savedState.project.state.goal, 'Verify shared workstream state.')
    const attention = await requestJson(baseUrl, token, '/attention')
    assert.equal(attention.items.length, 1, 'saved blocker should appear in the attention inbox')
    assert.equal(attention.items[0].kind, 'blocked')
    await requestJson(baseUrl, token, `/workstreams/${encodeURIComponent(projectId)}/state`, {
      method: 'PATCH',
      body: { blocker: '' },
    })
    const clearedAttention = await requestJson(baseUrl, token, '/attention')
    assert.equal(clearedAttention.items.length, 0, 'cleared blocker should leave the attention inbox')

    const agentTerminal = await requestJson(baseUrl, token, '/terminals', {
      method: 'POST',
      body: { kind: 'codex', cwd: testHome, workstreamId: projectId, title: 'Synthetic approval agent' },
    })
    let decision
    for (let attempt = 0; attempt < 80; attempt += 1) {
      decision = await requestJson(baseUrl, token, `/terminals/${encodeURIComponent(agentTerminal.id)}/decision`)
      if (decision.waiting && decision.prompt?.choices.length === 2) break
      await delay(50)
    }
    assert.equal(decision?.prompt?.choices.length, 2, 'synthetic agent should present two current choices')
    const questionAttention = await requestJson(baseUrl, token, '/attention')
    assert.equal(questionAttention.items.find((item) => item.terminalId === agentTerminal.id)?.question, 'Approval required. Approve this test command?')
    const staleChoice = await fetch(`${baseUrl}/terminals/${encodeURIComponent(agentTerminal.id)}/respond`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '1', choice: true, decisionId: 'stale-prompt' }),
    })
    assert.equal(staleChoice.status, 409, 'a stale choice must be rejected')
    const staleText = await fetch(`${baseUrl}/terminals/${encodeURIComponent(agentTerminal.id)}/respond`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Wait for me', choice: false, decisionId: 'stale-prompt' }),
    })
    assert.equal(staleText.status, 409, 'a stale custom reply must never be submitted to a replacement prompt')
    const selected = await requestJson(baseUrl, token, `/terminals/${encodeURIComponent(agentTerminal.id)}/respond`, {
      method: 'POST',
      body: { text: '1', choice: true, decisionId: decision.prompt.id },
    })
    assert.equal(selected.receipt.choiceLabel, '1. Yes, continue')
    assert.equal(selected.receipt.choiceValue, '1')
    let receiptStatus
    for (let attempt = 0; attempt < 80; attempt += 1) {
      receiptStatus = await requestJson(baseUrl, token, `/terminals/${encodeURIComponent(agentTerminal.id)}/decision`)
      if (receiptStatus.receipt?.outputAt) break
      await delay(50)
    }
    assert(receiptStatus.receipt.outputAt, 'terminal output should advance the shared receipt')
    let agentLog
    for (let attempt = 0; attempt < 80; attempt += 1) {
      agentLog = await requestJson(baseUrl, token, `/terminals/${encodeURIComponent(agentTerminal.id)}/log`)
      if (/Agent received: 1/.test(agentLog.data)) break
      await delay(50)
    }
    assert.match(agentLog.data, /Agent received: 1/, 'choice should reach the synthetic terminal')
    await requestJson(baseUrl, token, `/terminals/${encodeURIComponent(agentTerminal.id)}/close`, { method: 'POST' })

    const repositoryState = await requestJson(baseUrl, token, `/fs/repository-state?path=${encodeURIComponent(repoRoot)}`)
    assert.equal(repositoryState.isRepository, true, 'repository state endpoint should recognize the gogoagent checkout')
    assert(repositoryState.fingerprint, 'repository state endpoint should return a comparison fingerprint')

    await requestJson(baseUrl, token, `/projects/${encodeURIComponent(projectId)}`)
    const beforeSessionDetail = await requestJson(baseUrl, token, '/debug/state')
    const sessionDetail = await requestJson(baseUrl, token, '/sessions/clean-start-session')
    const afterSessionDetail = await requestJson(baseUrl, token, '/debug/state')
    assert.equal(sessionDetail.session.id, 'clean-start-session')
    assert.equal(sessionDetail.messages.length, 1)
    assert.equal(
      afterSessionDetail.lastScan.startedAt,
      beforeSessionDetail.lastScan.startedAt,
      'session detail should reuse the project snapshot generation instead of rescanning',
    )

    const terminalLogDir = path.join(testHome, '.gogoagent', 'terminal-logs')
    const historicalTerminalId = 'clean-start-historical'
    const historicalLogPath = path.join(terminalLogDir, `${historicalTerminalId}.ansi.log`)
    await mkdir(terminalLogDir, { recursive: true })
    await writeFile(historicalLogPath, 'historical terminal output\n')
    await writeFile(path.join(terminalLogDir, `${historicalTerminalId}.json`), JSON.stringify({
      version: 1,
      id: historicalTerminalId,
      kind: 'shell',
      title: 'Historical terminal',
      command: 'bash',
      cwd: path.join(testHome, 'fixture-repo'),
      startedAt: '2026-01-02T03:04:05.000Z',
      lastActivityAt: '2026-01-02T03:05:05.000Z',
      status: 'running',
      logPath: historicalLogPath,
      logBytes: 27,
      userInteracted: true,
    }))

    await requestJson(baseUrl, token, '/debug/rescan', { method: 'POST' })
    const historicalSnapshot = await requestJson(baseUrl, token, '/snapshot')
    const historicalTerminal = historicalSnapshot.sessions.find(
      (session) => session.id === `terminal-${historicalTerminalId}`,
    )
    assert(historicalTerminal, 'historical terminal log was not discovered')
    assert.equal(historicalTerminal.status, 'archived', 'historical terminal should not look live')

    const directory = path.join(testHome, 'fixture-repo')
    const contextPath = cwd => '/directory-context?path=' + encodeURIComponent(cwd)
    const post = (route, body) => requestJson(baseUrl, token, route, { method: 'POST', body })
    // The transcript exists but the directory is still missing. A spawn failure
    // must undo the link reservation so we can retry the same queued question.
    const queue = '/workstreams/' + encodeURIComponent(projectId) + '/investigations'
    const { item } = await post(queue, { title: 'Retry', question: 'Check the missing directory.' })
    await assert.rejects(post(queue + '/' + item.id + '/start', { kind: 'codex' }), /ENOENT|unavailable/)
    assert.deepEqual((await requestJson(baseUrl, token, queue)).items, [item])
    await post(queue + '/' + item.id + '/remove', {})
    await mkdir(directory, { recursive: true })
    const findingsPath = '/workstreams/' + encodeURIComponent(projectId) + '/directory-findings'
    const finding = { action: 'share', directory, text: 'April exports use milliseconds.', evidence: 'April validation' }
    assert.equal((await fetch(baseUrl + contextPath(directory))).status, 401)
    await assert.rejects(post(findingsPath, { ...finding, directory: testHome }), /409/)
    await assert.rejects(post(findingsPath, { ...finding, text: 'bad\x1b[201~' }), /400/)
    const { findings: [shared] } = await post(findingsPath, finding)
    assert.equal(shared.sourceWorkstreamId, projectId)
    for (const other of [testHome, path.join(directory, 'nested'), path.join(testHome, 'other', 'fixture-repo')]) {
      assert.equal((await requestJson(baseUrl, token, contextPath(other))).prompt, '')
    }
    const start = { kind: 'codex', cwd: directory, task: 'Inspect latency' }
    await assert.rejects(post('/terminals', { ...start, workstreamId: projectId }), /400/)
    await assert.rejects(post('/terminals', { ...start, branchFrom: projectId, cwd: testHome }), /409/)
    const fresh = await post('/terminals', start)
    assert.notEqual(fresh.workstreamId, projectId)
    assert.doesNotMatch(fresh.command, /Inspect latency|milliseconds/)
    const branch = await post('/terminals', { ...start, task: 'Check timing', branchFrom: projectId, handoff: 'Reviewed handoff only' })
    assert.notEqual(fresh.workstreamId, branch.workstreamId)
    const links = id => requestJson(baseUrl, token, '/workstreams/' + encodeURIComponent(id) + '/investigations')
    assert.equal((await links(fresh.workstreamId)).parent, undefined)
    assert.equal((await links(branch.workstreamId)).parent.parentWorkstreamId, projectId)
    const concurrent = await requestJson(baseUrl, token, contextPath(directory))
    assert.equal(concurrent.runningAgents, 2)
    assert.match(concurrent.prompt, /milliseconds.*April validation/)
    assert.doesNotMatch(concurrent.prompt, /Verify shared workstream state|Create the clean-start/)
    // Symlinked path must share the same findings and running-agent count as its target.
    const symlinkDir = path.join(testHome, 'fixture-repo-link')
    await symlink(directory, symlinkDir)
    const symlinkCtx = await requestJson(baseUrl, token, contextPath(symlinkDir))
    assert.equal(symlinkCtx.runningAgents, 2, 'Symlinked directory must report the same running agent count')
    assert.equal(symlinkCtx.prompt, concurrent.prompt, 'Symlinked directory must share the same findings')
    // Corrupted findings file must not brick directory-context reads or terminal launches.
    const corruptDir = path.join(testHome, 'corrupt-findings-repo')
    await mkdir(corruptDir, { recursive: true })
    const corruptKey = createHash('sha256').update(await realpath(corruptDir)).digest('hex')
    const findingsDir = path.join(testHome, '.gogoagent', 'state', 'directory-findings')
    await mkdir(findingsDir, { recursive: true })
    await writeFile(path.join(findingsDir, corruptKey + '.json'), '{not-valid-json', 'utf8')
    const corruptCtx = await requestJson(baseUrl, token, contextPath(corruptDir))
    assert.deepEqual(corruptCtx.findings, [], 'Corrupt findings file should degrade to empty list on read')
    const corruptTerm = await post('/terminals', { kind: 'shell', cwd: '~/corrupt-findings-repo' })
    await post('/terminals/' + corruptTerm.id + '/close', {})
    const malformed = JSON.stringify({ version: 1, findings: [{ text: 'Missing date' }] })
    await writeFile(path.join(findingsDir, corruptKey + '.json'), malformed)
    const unaffected = await post('/terminals', { kind: 'codex', cwd: corruptDir })
    assert.equal(unaffected.contextStatus, undefined, 'Unreadable findings cannot block or prefill a new agent')
    await post('/terminals/' + unaffected.id + '/close', {})
    await assert.rejects(post('/terminals', { kind: 'shell', cwd: path.join(testHome, 'does-not-exist') }), /400/)
    const simultaneous = (await requestJson(baseUrl, token, '/snapshot')).workstreams
    for (const [agent, task] of [[fresh, start.task], [branch, 'Check timing']]) {
      const stream = simultaneous.find(item => item.id === agent.workstreamId)
      assert.equal(stream.state.goal, task)
      assert.deepEqual(stream.activeTerminalIds, [agent.id])
      const log = await requestJson(baseUrl, token, '/terminals/' + agent.id + '/log')
      assert.match(log.data, /April exports use milliseconds/)
      assert.doesNotMatch(log.data, /Verify shared workstream state/)
      assert.equal(log.data.includes('Reviewed handoff only'), agent === branch)
    }
    // The second agent writes its transcript first. Neither launch time nor
    // directory alone is enough to assign these conversations.
    const sessions = path.join(testHome, '.codex', 'sessions')
    await mkdir(sessions, { recursive: true })
    for (const [id, task, offset] of [['second', 'Check timing', 1], ['first', start.task, 2]]) {
      const timestamp = new Date(Date.parse(branch.startedAt) + offset).toISOString()
      const message = ['Task: ' + task, concurrent.prompt, id === 'second' && 'Reviewed handoff:\nReviewed handoff only'].filter(Boolean).join('\n\n')
      await writeFile(path.join(sessions, 'rollout-' + id + '.jsonl'), [
        { type: 'session_meta', timestamp, payload: { id, timestamp, cwd: directory, originator: 'codex_cli_rs' } },
        { type: 'event_msg', timestamp, payload: { type: 'user_message', message } },
      ].map(line => JSON.stringify(line)).join('\n') + '\n')
    }
    const indexed = await requestJson(baseUrl, token, '/snapshot')
    assert.equal(indexed.sessions.find(s => s.id === 'first')?.workstreamId, fresh.workstreamId)
    assert.equal(indexed.sessions.find(s => s.id === 'second')?.workstreamId, branch.workstreamId)
    // With no task, prefill approved text only after bracketed paste is ready.
    const draft = await post('/terminals', { kind: 'agy', cwd: directory })
    let draftLog
    for (let i = 0; i < 40; i++) {
      draftLog = await requestJson(baseUrl, token, '/terminals/' + draft.id + '/log')
      if (draftLog.data.includes('\x1b[201~')) break
      await delay(50)
    }
    assert.ok(draftLog.data.endsWith('\x1b[200~' + concurrent.prompt + '\n\n\x1b[201~'))
    assert.equal(draftLog.data.split('April exports').length, 2, 'Retry paste readiness without duplicating the finding')
    assert.ok(draftLog.data.includes('Ready\x1b[200~'))
    await assert.rejects(post('/terminals/' + draft.id + '/paste-context', { directory: testHome, text: 'Wrong folder' }), /409/)
    await assert.rejects(post('/terminals/' + draft.id + '/paste-context', { directory, text: '   ' }), /400/)
    await post('/terminals/' + draft.id + '/paste-context', { directory: symlinkDir + '/', text: 'Normalized symlink paste' })
    const { findings: [draftFinding] } = await post('/workstreams/' + draft.workstreamId + '/directory-findings',
      { ...finding, text: 'Draft source survives close.' })
    await post('/terminals/' + draft.id + '/close', {})
    const sourcePath = '/projects/' + draftFinding.sourceWorkstreamId
    assert.equal((await requestJson(baseUrl, token, sourcePath)).project.id, draft.workstreamId)

    const gated = await post('/terminals', { kind: 'claude', cwd: directory, directoryContextReviewed: true,
      reviewedContext: 'Reviewed draft', workstreamId: projectId, resumeSessionId: 'clean-start-session' })
    const gatePath = '/terminals/' + gated.id
    await delay(950)
    await assert.rejects(post(gatePath + '/paste-context', { directory, text: 'Manual paste' }), /409/)
    const gateLog = (await requestJson(baseUrl, token, gatePath + '/log')).data
    assert.match(gateLog, /Approval required/)
    assert.doesNotMatch(gateLog, /Reviewed draft|Manual paste|April exports/)
    await post(gatePath + '/close', {})

    const busy = await post('/terminals', { kind: 'agy', cwd: directory })
    await post('/terminals/' + busy.id + '/write', { data: 'User started typing' })
    await delay(1000)
    assert.doesNotMatch((await requestJson(baseUrl, token, '/terminals/' + busy.id + '/log')).data, /April exports/)
    await post('/terminals/' + busy.id + '/close', {})
    const ref = { id: shared.id, directory, verifiedAt: shared.verifiedAt }
    const updated = await post('/workstreams/' + fresh.workstreamId + '/directory-findings',
      { ...ref, action: 'update', text: 'Use microseconds for May.' })
    assert.equal(updated.findings.find(item => item.id === shared.id)?.sourceWorkstreamId, projectId)
    await assert.rejects(post(findingsPath, { ...ref, action: 'retire' }), /409/)
    for (const agent of [fresh, branch]) await post('/terminals/' + agent.id + '/close', {})

    await stop(sidecar)

    const stateDir = path.join(testHome, '.gogoagent', 'state')
    await writeFile(path.join(stateDir, 'linked-investigations.json'), JSON.stringify({
      entries: Array.from({ length: 1000 }, (_, i) => ({ id: String(i), title: 'Full', question: 'Fixture', parentWorkstreamId: projectId })),
    }))
    await writeFile(path.join(legacyCacheDir, 'title-overrides.json'), JSON.stringify({
      version: '1',
      sessions: { 'migration-sentinel': 'Migrated session name' },
      projects: { 'migration-sentinel': 'Migrated project name' },
    }))
    await writeFile(path.join(legacyCacheDir, 'workstream-archive.json'), JSON.stringify({
      version: 'v1',
      entries: { 'migration-sentinel': { archivedAt: '2026-01-02T03:06:05.000Z' } },
    }))
    await writeFile(path.join(legacyCacheDir, 'refined-lessons.json'), JSON.stringify({
      version: 'v1',
      entries: {
        'migration-sentinel': {
          id: 'migration-sentinel',
          sessionId: 'migration-sentinel',
          sourceCandidateId: 'migration-sentinel',
          rule: 'Preserve migrated state.',
          why: 'It is durable user data.',
          scope: 'global',
          keep: true,
          promptVersion: 'v1',
          createdAt: '2026-01-02T03:06:05.000Z',
        },
      },
    }))

    output = ''
    sidecar = spawn(process.execPath, ['services/sidecar/dist/services/sidecar/src/index.js'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOME: testHome,
        CODEX_HOME: path.join(testHome, '.codex'),
        SHELL: fakeAgentShell,
        GOGOAGENT_PORT: String(port),
        GOGOAGENT_SNAPSHOT_CACHE_MS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    sidecar.stdout.on('data', (chunk) => { output += chunk })
    sidecar.stderr.on('data', (chunk) => { output += chunk })
    await waitForHealth(baseUrl, () => output)

    const rotatedToken = (await readFile(path.join(testHome, '.gogoagent', `sidecar-${port}.token`), 'utf8')).trim()
    assert.notEqual(rotatedToken, token, 'sidecar restart should rotate its authentication token')
    const oldTokenHealth = await fetch(`${baseUrl}/health`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(oldTokenHealth.status, 401, 'restarted sidecar should reject the previous token')
    const restartedSnapshot = await requestJson(baseUrl, rotatedToken, '/snapshot')
    const afterRestart = (route, body) => requestJson(baseUrl, rotatedToken, route, { method: 'POST', body })
    assert.equal((await requestJson(baseUrl, rotatedToken, sourcePath)).project.id, draft.workstreamId)
    const beforeBranch = await readFile(path.join(stateDir, 'workstream-state.json'), 'utf8')
    const beforeEvents = await readFile(path.join(terminalLogDir, 'terminal-events.jsonl'), 'utf8')
    await assert.rejects(afterRestart('/terminals', { ...start, branchFrom: projectId }), /Linked investigation limit/)
    assert.equal(await readFile(path.join(stateDir, 'workstream-state.json'), 'utf8'), beforeBranch)
    assert.equal(await readFile(path.join(terminalLogDir, 'terminal-events.jsonl'), 'utf8'), beforeEvents, 'A failed handoff must never spawn a PTY')
    await afterRestart(findingsPath, { directory, action: 'retire', id: draftFinding.id, verifiedAt: draftFinding.verifiedAt })
    // Renaming the source workstream must update sourceName in /directory-context
    await requestJson(baseUrl, rotatedToken, `/workstreams/${encodeURIComponent(projectId)}/name`, {
      method: 'POST',
      body: { name: 'Renamed Clean Start' },
    })
    const persisted = await requestJson(baseUrl, rotatedToken, contextPath(directory))
    assert.match(persisted.prompt, /microseconds for May/)
    assert.equal(persisted.findings[0].sourceName, 'Renamed Clean Start', 'Directory context must reflect live renamed source workstream name')
    // Exporting & importing a workstream handoff must carry authored shared findings idempotently with remapped sourceWorkstreamId
    const exportedBundle = await afterRestart(`/workstreams/${encodeURIComponent(projectId)}/export-handoff`, {})
    assert.equal(exportedBundle.directoryFindings?.length, 1, 'Handoff export must include authored shared findings')
    assert.equal(exportedBundle.directoryFindings[0].text, 'Use microseconds for May.')
    const movedTargetDir = path.join(testHome, 'moved-target-repo')
    await mkdir(movedTargetDir, { recursive: true })
    const handoffBundle = { ...exportedBundle, investigations: [] }
    const imported1 = await afterRestart('/workstreams/import-handoff', { targetRepoRoot: movedTargetDir, bundle: handoffBundle })
    const imported2 = await afterRestart('/workstreams/import-handoff', { targetRepoRoot: movedTargetDir, bundle: handoffBundle })
    assert.equal(imported1.workstreamId, imported2.workstreamId)
    const movedCtx = await requestJson(baseUrl, rotatedToken, contextPath(movedTargetDir))
    assert.equal(movedCtx.findings.length, 1, 'Idempotent handoff re-import must not duplicate directory findings')
    assert.equal(movedCtx.findings[0].sourceWorkstreamId, imported1.workstreamId, 'Imported finding sourceWorkstreamId must remap to imported workstream')
    assert.equal(movedCtx.findings[0].text, 'Use microseconds for May.')
    const nextBundle = async () => ({
      ...await afterRestart('/workstreams/' + projectId + '/export-handoff', {}), investigations: [],
    })
    const send = (bundle, targetRepoRoot = movedTargetDir) =>
      afterRestart('/workstreams/import-handoff', { targetRepoRoot, bundle })
    const movedFindingsPath = '/workstreams/' + imported1.workstreamId + '/directory-findings'
    const movedContext = () => requestJson(baseUrl, rotatedToken, contextPath(movedTargetDir))
    const change = (route, cwd, row, text) => afterRestart(route, {
      directory: cwd, action: text ? 'update' : 'retire', id: row.id, verifiedAt: row.verifiedAt, text,
    })
    await afterRestart(movedFindingsPath, { ...finding, directory: movedTargetDir, text: 'Desktop only.' })
    await afterRestart(findingsPath, { ...finding, text: 'Edit this on desktop.' })
    const { findings: originals } = await afterRestart(findingsPath, { ...finding, text: 'Retire this on desktop.' })
    await send(await nextBundle())
    const desktop = await movedContext()
    await change(movedFindingsPath, movedTargetDir, desktop.findings.find(f => f.text.startsWith('Edit')), 'Desktop correction.')
    await change(movedFindingsPath, movedTargetDir, desktop.findings.find(f => f.text.startsWith('Retire')))
    for (const row of originals) {
      await change(findingsPath, directory, row, row.id === shared.id ? 'Use seconds for May.' : 'Incoming correction.')
    }
    const corrected = await nextBundle()
    await send(corrected)
    const updatedTarget = await movedContext()
    assert.equal(updatedTarget.findings.find(f => f.id === movedCtx.findings[0].id)?.text, 'Use seconds for May.')
    assert.deepEqual(updatedTarget.findings.map(f => f.text).sort(), ['Desktop correction.', 'Desktop only.', 'Use seconds for May.'])
    assert.doesNotMatch(updatedTarget.prompt, /microseconds|Incoming correction/)
    for (const row of corrected.directoryFindings) await change(findingsPath, directory, row)
    assert.equal((await requestJson(baseUrl, rotatedToken, contextPath(directory))).prompt, '')
    const retired = await nextBundle()
    assert.deepEqual(retired.directoryFindings, [])
    await send(retired)
    await send(corrected) // Late retries cannot restore a retired finding.
    await send(handoffBundle)
    assert.deepEqual((await movedContext()).findings.map(f => f.text).sort(), ['Desktop correction.', 'Desktop only.'])
    const handoffIndex = await readFile(imported1.handoffIndexPath, 'utf8')
    assert.match(handoffIndex, /Desktop correction/)
    assert.doesNotMatch(handoffIndex, /microseconds for May|Use seconds for May|Incoming correction/)
    await assert.rejects(send(handoffBundle, corruptDir), /unreadable/)
    assert.equal(await readFile(path.join(findingsDir, corruptKey + '.json'), 'utf8'), malformed)

    const legacyTarget = path.join(testHome, 'legacy-target')
    await mkdir(legacyTarget)
    const legacyBundle = { ...handoffBundle, directoryFindingsRevision: undefined,
      directoryFindings: handoffBundle.directoryFindings.map(({ id, ...row }) => row) }
    await send(legacyBundle, legacyTarget)
    await send(legacyBundle, legacyTarget)
    const legacyContext = () => requestJson(baseUrl, rotatedToken, contextPath(legacyTarget))
    assert.equal((await legacyContext()).findings.length, 1)
    await send(retired, legacyTarget)
    await send(legacyBundle, legacyTarget)
    assert.equal((await legacyContext()).prompt, '', 'Old clients cannot resurrect a retired finding')
    const reordered = path.join(testHome, 'out-of-order')
    await mkdir(reordered)
    await send(retired, reordered)
    await send(handoffBundle, reordered)
    assert.equal((await requestJson(baseUrl, rotatedToken, contextPath(reordered))).prompt, '')
    assert.equal(
      restartedSnapshot.workstreams.find((workstream) => workstream.id === projectId)?.state?.goal,
      'Verify shared workstream state.',
      'workstream state should survive a sidecar restart',
    )
    await requestJson(baseUrl, rotatedToken, '/lessons/refined')

    const migratedTitles = JSON.parse(await readFile(path.join(stateDir, 'title-overrides.json'), 'utf8'))
    const migratedArchive = JSON.parse(await readFile(path.join(stateDir, 'workstream-archive.json'), 'utf8'))
    const migratedLabels = JSON.parse(await readFile(path.join(stateDir, 'workstream-labels.json'), 'utf8'))
    const migratedLessons = JSON.parse(await readFile(path.join(stateDir, 'refined-lessons.json'), 'utf8'))
    assert.equal(migratedTitles.projects['migration-sentinel'], 'Migrated project name')
    assert.equal(migratedArchive.entries['migration-sentinel'].archivedAt, '2026-01-02T03:06:05.000Z')
    assert.equal(migratedLabels.entries['migration-sentinel'].name, 'Migrated Workstream')
    assert.equal(migratedLessons.entries['migration-sentinel'].rule, 'Preserve migrated state.')
    await readFile(path.join(legacyCacheDir, 'title-overrides.json'), 'utf8')

    await verifyLabelJobDedup(testHome)
    await verifyNeedsInputDetection()
    await verifyTerminalLogCache(testHome)

    console.log('Clean-start smoke test passed: same-directory workstreams, reviewed findings, branching, discovery, auth restart, attention, approval question and receipt, stale-choice rejection, workstream state, repository inspection, generation reuse, terminal caching, historical terminals, durable-state migration, label deduplication, and input detection work.')
  } finally {
    await stop(sidecar)
    await rm(testHome, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
