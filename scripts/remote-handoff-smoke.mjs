#!/usr/bin/env node

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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
      const response = await fetch(`http://127.0.0.1:${port}/health`)
      if (response.ok) return
    } catch { /* startup in progress */ }
    await new Promise((resolve) => setTimeout(resolve, 125))
  }
  throw new Error(`Test sidecar on port ${port} did not start.`)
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

async function api(port, tokenFile, route, init = {}) {
  const token = (await readFile(tokenFile, 'utf8')).trim()
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const text = await res.text()
  assert.equal(res.status, init.expectStatus ?? 200, `${route} failed (${res.status}): ${text}`)
  return JSON.parse(text)
}

const base = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-handoff-smoke-'))
const sourceHome = path.join(base, 'source-home')
const destHome = path.join(base, 'dest-home')
const sourceRepo = path.join(sourceHome, 'my-repo')
const destRepo = path.join(destHome, 'my-repo')
const fakeBin = path.join(base, 'bin')
let sourceSidecar
let destSidecar

try {
  await mkdir(sourceRepo, { recursive: true })
  await mkdir(destRepo, { recursive: true })
  await mkdir(fakeBin, { recursive: true })

  // Set up a git repo on source with an uncommitted change + an external homedir note.
  execFileSync('git', ['init', '-q'], { cwd: sourceRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: sourceRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: sourceRepo })
  await writeFile(path.join(sourceRepo, 'README.md'), '# Demo Repo\n\nv1\n')
  execFileSync('git', ['add', 'README.md'], { cwd: sourceRepo })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: sourceRepo })
  await writeFile(path.join(sourceRepo, 'README.md'), '# Demo Repo\n\nv2 uncommitted change\n')

  const homedirDoc = path.join(sourceHome, 'outside-notes.md')
  await writeFile(homedirDoc, '# External Homedir Note\n\nCarried over cleanly!\n')

  // Seed a Claude transcript on source so a real workstream is discovered.
  const encodedProject = sourceRepo.replace(/[/.]/g, '-')
  const claudeDir = path.join(sourceHome, '.claude', 'projects', encodedProject)
  await mkdir(claudeDir, { recursive: true })
  const now = new Date().toISOString()
  await writeFile(path.join(claudeDir, 'session-1.jsonl'), [
    JSON.stringify({
      type: 'user',
      timestamp: now,
      cwd: sourceRepo,
      gitBranch: 'main',
      message: { role: 'user', content: 'Help me design the persistent home desktop workflow' },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: now,
      cwd: sourceRepo,
      gitBranch: 'main',
      message: { role: 'assistant', content: [{ type: 'text', text: 'We should pack docs, transcripts, and state into a handoff bundle.' }] },
    }),
  ].join('\n') + '\n')

  const sourcePort = await freePort()
  const destPort = await freePort()
  const sourceTokenFile = path.join(sourceHome, '.gogoagent', `sidecar-${sourcePort}.token`)
  const destTokenFile = path.join(destHome, '.gogoagent', `sidecar-${destPort}.token`)

  sourceSidecar = spawn(process.execPath, ['services/sidecar/dist/services/sidecar/src/index.js'], {
    cwd: repoRoot,
    env: { ...process.env, HOME: sourceHome, GOGOAGENT_PORT: String(sourcePort) },
    stdio: 'ignore',
  })
  destSidecar = spawn(process.execPath, ['services/sidecar/dist/services/sidecar/src/index.js'], {
    cwd: repoRoot,
    env: { ...process.env, HOME: destHome, GOGOAGENT_PORT: String(destPort) },
    stdio: 'ignore',
  })
  await Promise.all([waitForHealth(sourcePort), waitForHealth(destPort)])

  // Populate workstream state, document, scratchpad, reading list, and investigation on source.
  const sourceSnap = await api(sourcePort, sourceTokenFile, '/snapshot')
  assert.equal(sourceSnap.workstreams.length, 1, 'expected one discovered workstream on source')
  const ws = sourceSnap.workstreams[0]

  await api(sourcePort, sourceTokenFile, `/workstreams/${encodeURIComponent(ws.id)}/name`, {
    method: 'POST',
    body: { name: 'Persistent Desktop Migration' },
  })
  await api(sourcePort, sourceTokenFile, `/workstreams/${encodeURIComponent(ws.id)}/state`, {
    method: 'PATCH',
    body: {
      goal: 'Move active research to home desktop',
      currentState: 'Draft complete',
      nextAction: 'Run final benchmarks on desktop GPU',
    },
  })
  await api(sourcePort, sourceTokenFile, `/workstreams/${encodeURIComponent(ws.id)}/document`, {
    method: 'PATCH',
    body: {
      revision: 0,
      sections: {
        overview: 'Migrating this workstream cleanly to desktop.',
        currentStatus: 'Ready for handoff.',
        findings: 'Handoff bundles preserve context without hacking --resume.',
        decisions: 'Inspect HANDOFF.md from a fresh AGY session.',
        openQuestions: '',
        nextSteps: 'Run benchmarks.',
      },
      sourceSessionIds: ws.sessionIds,
    },
  })
  await api(sourcePort, sourceTokenFile, '/workspace-ui-state', {
    method: 'PATCH',
    body: {
      pinnedWorkstreamIds: [ws.id],
      scratchpad: { workstreamId: ws.id, text: '- [ ] Check desktop GPU driver' },
      statusNote: { workstreamId: ws.id, note: 'Moving to home desktop' },
      readingFiles: { workstreamId: ws.id, paths: [path.join(sourceRepo, 'README.md'), homedirDoc] },
    },
  })
  await api(sourcePort, sourceTokenFile, `/workstreams/${encodeURIComponent(ws.id)}/investigations`, {
    method: 'POST',
    expectStatus: 201,
    body: { title: 'Profile latency', question: 'Measure p99 latency on desktop' },
  })

  // Create a fake ssh binary that runs the exact remote command with HOME=destHome.
  await writeFile(path.join(fakeBin, 'ssh'), `#!/usr/bin/env node
const { spawn } = require('node:child_process')
const args = process.argv.slice(2)
const remoteCmd = args[args.length - 1]
const child = spawn('sh', ['-c', remoteCmd], {
  env: { ...process.env, HOME: process.env.TEST_DEST_HOME },
  stdio: ['pipe', 'inherit', 'inherit'],
})
process.stdin.pipe(child.stdin)
child.once('exit', (code) => process.exit(code ?? 1))
`)
  await chmod(path.join(fakeBin, 'ssh'), 0o755)

  // Transfer via ./remote_copy.sh (exercising the real SSH command quoting + stdin streaming!).
  const copyOutput = execFileSync('./remote_copy.sh', [
    '--workstream', ws.id,
    '--host', 'mock-desktop',
    '--port', String(destPort),
    '--local-port', String(sourcePort),
    '--target-dir', '~/my-repo',
    '--no-ensure-sidecar',
    '--include-patch',
    '--json',
  ], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: sourceHome,
      PATH: `${fakeBin}:${process.env.PATH}`,
      TEST_DEST_HOME: destHome,
    },
    encoding: 'utf8',
  })
  const imported = JSON.parse(copyOutput.trim())
  assert.equal(imported.name, 'Persistent Desktop Migration')
  assert.equal(imported.targetRepoRoot, destRepo)
  assert.equal(imported.hasUncommittedPatch, true)
  assert.ok(imported.filesWritten >= 4, `expected HANDOFF.md + homedir doc + transcript + patch, got ${imported.filesWritten}`)

  // Verify destination snapshot, state, doc, UI state, investigations, and Reader access!
  const destSnap = await api(destPort, destTokenFile, '/snapshot')
  const importedWs = destSnap.workstreams.find((entry) => entry.id === imported.workstreamId)
  assert(importedWs, 'imported workstream must appear in destination snapshot immediately')
  assert.equal(importedWs.name, 'Persistent Desktop Migration')
  assert.equal(importedWs.handoffDir, imported.handoffDir)
  assert.equal(importedWs.handoffHasPatch, true)
  assert.equal(importedWs.state?.goal, 'Move active research to home desktop')
  assert.equal(importedWs.state?.nextAction, 'Run final benchmarks on desktop GPU')

  const destDoc = await api(destPort, destTokenFile, `/workstreams/${encodeURIComponent(imported.workstreamId)}/document`)
  assert.match(destDoc.sections.overview, /Migrating this workstream/)

  const destUi = await api(destPort, destTokenFile, '/workspace-ui-state')
  assert.ok(destUi.pinnedWorkstreamIds.includes(imported.workstreamId))
  assert.equal(destUi.scratchpadByWorkstream[imported.workstreamId], '- [ ] Check desktop GPU driver')
  assert.equal(destUi.statusNotesByWorkstream[imported.workstreamId], 'Moving to home desktop')

  const destInv = await api(destPort, destTokenFile, `/workstreams/${encodeURIComponent(imported.workstreamId)}/investigations`)
  assert.equal(destInv.items.length, 1)
  assert.equal(destInv.items[0].title, 'Profile latency')

  const readable = await api(destPort, destTokenFile, `/workstreams/${encodeURIComponent(imported.workstreamId)}/readable-files`)
  const names = readable.files.map((f) => f.name)
  assert.ok(names.includes('HANDOFF.md'), 'HANDOFF.md must be listed in readable-files')
  assert.ok(names.includes('outside-notes.md'), 'copied homedir doc must be listed in readable-files')
  assert.ok(names.includes('uncommitted.patch'), 'uncommitted.patch must be listed in readable-files')
  assert.ok(names.some((name) => name.includes('claude')), 'exported transcript must be listed in readable-files')

  const handoffText = await api(destPort, destTokenFile, `/workstreams/${encodeURIComponent(imported.workstreamId)}/read-file`, {
    method: 'POST',
    body: { path: imported.handoffIndexPath },
  })
  assert.match(handoffText.content, /Persistent Desktop Migration/)
  assert.match(handoffText.content, /git apply/)

  const patchText = await api(destPort, destTokenFile, `/workstreams/${encodeURIComponent(imported.workstreamId)}/read-file`, {
    method: 'POST',
    body: { path: path.join(imported.handoffDir, 'uncommitted.patch') },
  })
  assert.match(patchText.content, /v2 uncommitted change/)

  // Re-sending the same workstream must update in place without duplicating workstreams or investigations.
  const copyAgain = execFileSync('./remote_copy.sh', [
    '--workstream', ws.id,
    '--host', 'mock-desktop',
    '--port', String(destPort),
    '--local-port', String(sourcePort),
    '--target-dir', '~/my-repo',
    '--no-ensure-sidecar',
    '--json',
  ], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: sourceHome,
      PATH: `${fakeBin}:${process.env.PATH}`,
      TEST_DEST_HOME: destHome,
    },
    encoding: 'utf8',
  })
  const reimported = JSON.parse(copyAgain.trim())
  assert.equal(reimported.workstreamId, imported.workstreamId)
  const destInvAfter = await api(destPort, destTokenFile, `/workstreams/${encodeURIComponent(imported.workstreamId)}/investigations`)
  assert.equal(destInvAfter.items.length, 1, 're-import must not duplicate investigations')

  console.log('Remote handoff smoke test passed: export, SSH stream, import, docs/transcripts/patch, Reader access, and idempotent re-send.')
} finally {
  await stop(sourceSidecar)
  await stop(destSidecar)
  await rm(base, { recursive: true, force: true })
}
