#!/usr/bin/env node

import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { chmod, mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cliId = '11111111-2222-4333-8444-555555555555'
const appId = '66666666-7777-4888-8999-000000000000'
const mapOnlyId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const currentId = '12345678-1234-4234-8234-123456789abc'
const unrelatedId = 'abcdefab-cdef-4def-8def-abcdefabcdef'
const laterId = 'fedcba98-7654-4321-8765-abcdefabcdef'
const testHome = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-agy-sessions-'))
const workdir = path.join(testHome, 'demo-repo')
const mapOnlyWorkdir = path.join(testHome, 'map-only-repo')
const idleWorkdir = path.join(testHome, 'idle-repo')
const cacheDir = path.join(testHome, '.gemini', 'antigravity-cli', 'cache')
const binDir = path.join(testHome, 'bin')
let sidecar

async function freePort() {
  const server = http.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert(address && typeof address !== 'string')
  await new Promise((resolve) => server.close(resolve))
  return address.port
}

async function waitForHealth(port) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return
    } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 125))
  }
  throw new Error('Test sidecar did not start.')
}

async function stop(child) {
  if (!child || child.exitCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 2000)),
  ])
  if (child.exitCode === null) child.kill('SIGKILL')
}

try {
  await mkdir(path.join(workdir, '.git'), { recursive: true })
  await mkdir(path.join(mapOnlyWorkdir, '.git'), { recursive: true })
  await mkdir(path.join(idleWorkdir, '.git'), { recursive: true })
  await mkdir(cacheDir, { recursive: true })
  await mkdir(binDir)
  const summary = (id, appDataDir) => ({
    ID: id,
    Title: id === cliId ? 'Fix the build race' : 'Antigravity app conversation',
    UpdatedAt: '2026-11-14T12:00:00.000Z',
    WorkspaceURIs: [pathToFileURL(workdir).href],
    AppDataDir: appDataDir,
    Cloud: false,
  })
  const parallel = path.join(testHome, 'parallel')
  await mkdir(parallel)
  const concurrentIds = [randomUUID(), randomUUID()]
  const parallelEntry = id => ({ summary: {
    ...summary(id, path.dirname(cacheDir)), WorkspaceURIs: [pathToFileURL(parallel).href],
  } })
  await writeFile(path.join(cacheDir, 'conversation_metadata.json'), JSON.stringify({ conversations: {
    [cliId]: { summary: summary(cliId, path.join(testHome, '.gemini', 'antigravity-cli')) },
    [appId]: { summary: summary(appId, path.join(testHome, '.gemini', 'antigravity')) },
    [unrelatedId]: { summary: { ...summary(unrelatedId, path.dirname(cacheDir)), UpdatedAt: '2026-11-14T09:00:00.000Z' } },
    [concurrentIds[0]]: parallelEntry(concurrentIds[0]),
  } }))
  const resumeMapPath = path.join(cacheDir, 'last_conversations.json')
  await writeFile(resumeMapPath, JSON.stringify({ [workdir]: cliId, [mapOnlyWorkdir]: mapOnlyId }))
  await utimes(resumeMapPath, new Date('2026-11-14T13:00:00.000Z'), new Date('2026-11-14T13:00:00.000Z'))
  const terminalLogDir = path.join(testHome, '.gogoagent', 'terminal-logs')
  await mkdir(terminalLogDir, { recursive: true })
  const logPath = path.join(terminalLogDir, 'map-only.ansi.log')
  await writeFile(logPath, `Antigravity conversation ${mapOnlyId}\r\n`)
  await writeFile(path.join(terminalLogDir, 'map-only.json'), JSON.stringify({
    id: 'term-map-only', kind: 'agy', title: 'Antigravity · Exploration', cwd: mapOnlyWorkdir,
    workstreamId: 'terminal-workstream-term-map-only', status: 'exited', userInteracted: true,
    startedAt: '2026-11-14T11:00:00.000Z', lastActivityAt: '2026-11-14T11:10:00.000Z',
    endedAt: '2026-11-14T11:20:00.000Z', logPath,
  }))
  const lateLogPath = path.join(terminalLogDir, 'late-metadata.ansi.log')
  await writeFile(lateLogPath, `Compare this work with the older conversation ${unrelatedId}\r\n`)
  await writeFile(path.join(terminalLogDir, 'late-metadata.json'), JSON.stringify({
    id: 'term-late-metadata', kind: 'agy', title: 'Antigravity · Build race', cwd: workdir,
    workstreamId: 'terminal-workstream-term-late-metadata', status: 'exited', userInteracted: true,
    startedAt: '2026-11-14T11:00:00.000Z', lastActivityAt: '2026-11-14T12:05:00.000Z',
    endedAt: '2026-11-14T12:05:00.000Z', logPath: lateLogPath,
  }))
  for (const task of ['research', 'testing']) {
    const logPath = path.join(terminalLogDir, task + '.ansi.log')
    await writeFile(logPath, 'Antigravity CLI session\r\n')
    await writeFile(path.join(terminalLogDir, task + '.json'), JSON.stringify({
      id: task, kind: 'agy', cwd: parallel, userInteracted: true, workstreamId: 'task-' + task,
      promptKey: createHash('sha256').update('Task: ' + task).digest('hex'), logPath,
      startedAt: '2026-11-14T11:00:00.000Z', endedAt: '2026-11-14T12:05:00.000Z',
    }))
  }
  const fakeAgy = path.join(binDir, 'agy')
  await writeFile(fakeAgy, `#!/bin/sh
echo "Compare with $HOME/.gemini/antigravity-cli/brain/${unrelatedId}/private.md"
printf "%s\\n" "$@" > "$GOGOAGENT_TEST_AGY_ARGS"
sleep 30
`)
  await chmod(fakeAgy, 0o755)

  const port = await freePort()
  sidecar = spawn(process.execPath, ['services/sidecar/dist/services/sidecar/src/index.js'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: testHome,
      PATH: `${binDir}:${process.env.PATH}`,
      GOGOAGENT_AGY_CACHE_DIR: cacheDir,
      GOGOAGENT_TEST_AGY_ARGS: path.join(testHome, 'agy-args.txt'),
      GOGOAGENT_PORT: String(port),
      GOGOAGENT_SNAPSHOT_CACHE_MS: '60000',
    },
    stdio: 'ignore',
  })
  await waitForHealth(port)
  const token = (await readFile(path.join(testHome, '.gogoagent', `sidecar-${port}.token`), 'utf8')).trim()
  const request = async (route, options = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      ...options,
      headers: { authorization: `Bearer ${token}`, ...(options.headers ?? {}) },
    })
    if (!response.ok) throw new Error(`${route} returned ${response.status}: ${await response.text()}`)
    return response.json()
  }

  const firstScan = await request('/snapshot')
  const owner = (model, id) => model.workstreams.find(ws => ws.sessionIds.includes(id)).id
  assert(!owner(firstScan, concurrentIds[0]).startsWith('task-'), 'Neither simultaneous task can claim the first update')
  assert.notEqual(owner(firstScan, mapOnlyId), 'terminal-workstream-term-map-only',
    'Quoting an ID cannot claim a resume-map entry updated well after exit')
  const metadataPath = path.join(cacheDir, 'conversation_metadata.json')
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'))
  metadata.conversations[concurrentIds[1]] = parallelEntry(concurrentIds[1])
  await writeFile(metadataPath, JSON.stringify(metadata))
  const duringLaunch = new Date('2026-11-14T11:05:00.000Z')
  await utimes(resumeMapPath, duringLaunch, duringLaunch)
  await request('/debug/rescan', { method: 'POST' })
  const snapshot = await request('/snapshot')
  assert.equal(owner(firstScan, concurrentIds[0]), owner(snapshot, concurrentIds[0]))
  assert.notEqual(owner(snapshot, concurrentIds[0]), owner(snapshot, concurrentIds[1]),
    'Overlapping named AGY tasks must never merge through directory and time grouping')
  assert.notEqual(owner(snapshot, unrelatedId), 'terminal-workstream-term-late-metadata',
    'An older conversation quoted in the terminal must stay separate')
  const session = snapshot.sessions.find((entry) => entry.id === cliId)
  assert(session, 'Antigravity CLI conversation should be discovered')
  assert.equal(session.agentKind, 'agy')
  assert.equal(session.metadataOnly, true)
  assert.equal(session.title, 'Fix the build race')
  assert.equal(snapshot.sessions.some((entry) => entry.id === appId), false,
    'App conversations should not be presented as directly resumable CLI sessions')
  const mapOnlySession = snapshot.sessions.find((entry) => entry.id === mapOnlyId)
  assert(mapOnlySession, 'A CLI resume-map entry should be discovered without conversation metadata')
  assert.equal(mapOnlySession.agentKind, 'agy')
  assert.equal(mapOnlySession.metadataOnly, true)
  const mapOnlyWorkstream = snapshot.workstreams.find((entry) => entry.sessionIds.includes(mapOnlyId))
  assert.equal(mapOnlyWorkstream?.id, 'terminal-workstream-term-map-only',
    'A single map-only conversation updated during one terminal should attach to that workstream')
  const mapOnlyReview = await request(`/workstreams/${encodeURIComponent(mapOnlyWorkstream.id)}/continuation`)
  assert(mapOnlyReview.sessions.some((entry) => entry.id === mapOnlyId))
  const workstream = snapshot.workstreams.find((entry) => entry.sessionIds.includes(cliId))
  assert(workstream)
  assert.equal(workstream.id, 'terminal-workstream-term-late-metadata',
    'AGY metadata updated after terminal launch should attach to its terminal workstream')
  const review = await request(`/workstreams/${encodeURIComponent(workstream.id)}/continuation`)
  assert.deepEqual(review.sessions.map((entry) => entry.id), [cliId])
  const resumed = await request(`/workstreams/${encodeURIComponent(workstream.id)}/continuation`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: cliId, repositoryFingerprint: review.repository.fingerprint ?? 'unavailable' }),
  })
  assert.equal(resumed.terminal.kind, 'agy')
  assert.equal(resumed.terminal.resumeSessionId, cliId)
  assert.match(resumed.terminal.command, new RegExp(`agy --conversation ${cliId}`))
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      if ((await readFile(path.join(testHome, 'agy-args.txt'), 'utf8')).trim() === `--conversation\n${cliId}`) break
    } catch { /* CLI has not started yet. */ }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.equal((await readFile(path.join(testHome, 'agy-args.txt'), 'utf8')).trim(), `--conversation\n${cliId}`)

  // The workspace resume map can identify the live conversation before the
  // next snapshot has indexed it. Reader should admit that folder alone.
  await request('/snapshot')
  const brainBase = path.join(testHome, '.gemini', 'antigravity-cli', 'brain')
  const currentDoc = path.join(brainBase, currentId, 'plan.md')
  const unrelatedDoc = path.join(brainBase, unrelatedId, 'private.md')
  await mkdir(path.dirname(currentDoc), { recursive: true })
  await mkdir(path.dirname(unrelatedDoc), { recursive: true })
  await writeFile(currentDoc, '# Current plan\n')
  await writeFile(unrelatedDoc, '# Unrelated\n')
  await writeFile(resumeMapPath, JSON.stringify({ [workdir]: currentId, [mapOnlyWorkdir]: mapOnlyId }))
  const readerRoute = `/workstreams/${encodeURIComponent(workstream.id)}/read-file`
  const readerInput = (selectedPath) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: selectedPath, terminalId: resumed.terminal.id }),
  })
  const currentRead = await request(readerRoute, readerInput(currentDoc))
  assert.equal(currentRead.content, '# Current plan\n')
  const unrelatedRead = await fetch(`http://127.0.0.1:${port}${readerRoute}`, {
    ...readerInput(unrelatedDoc),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  })
  assert.equal(unrelatedRead.status, 400, 'Reader must not admit another AGY conversation folder')

  // A running but idle AGY terminal must not claim a conversation whose
  // metadata appears later in the same workspace.
  const idleTerminal = await request('/terminals', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'agy', cwd: idleWorkdir, title: 'Antigravity · Idle' }),
  })
  await request(`/terminals/${encodeURIComponent(idleTerminal.id)}/write`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: 'hello\r' }),
  })
  const laterSummary = {
    ID: laterId, Title: 'Later conversation',
    UpdatedAt: new Date(Date.now() + 60_000).toISOString(),
    WorkspaceURIs: [pathToFileURL(idleWorkdir).href],
    AppDataDir: path.join(testHome, '.gemini', 'antigravity-cli'),
    Cloud: false,
  }
  metadata.conversations[laterId] = { summary: laterSummary }
  await writeFile(metadataPath, JSON.stringify(metadata))
  await request('/debug/rescan', { method: 'POST' })
  const afterRescan = await request('/snapshot')
  const idleWorkstream = afterRescan.workstreams.find((entry) => entry.id === idleTerminal.workstreamId)
  assert(idleWorkstream, 'Idle AGY terminal should remain a workstream')
  assert.equal(idleWorkstream.sessionIds.includes(laterId), false,
    'A later AGY conversation must not attach to an idle terminal')
  console.log('Antigravity sessions smoke test passed: discovery, terminal attachment, scoped Reader access, idle-terminal bounds, and agy --conversation launch.')
} finally {
  await stop(sidecar)
  await rm(testHome, { recursive: true, force: true })
}
