#!/usr/bin/env node

import assert from 'node:assert/strict'
import { execFileSync, fork, spawn } from 'node:child_process'
import { readdirSync, writeFileSync } from 'node:fs'
import { chmod, mkdtemp, mkdir, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Run discovery and transfers only against the synthetic homes below.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('GOGOAGENT_') || key === 'CODEX_HOME' || key === 'CLAUDE_CONFIG_DIR') delete process.env[key]
}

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
const fs = require('node:fs')
const receipts = () => fs.readdirSync(process.env.TEST_DEST_HOME).filter(name =>
  name.startsWith('.gogoagent-move-') && fs.existsSync(process.env.TEST_DEST_HOME + '/' + name + '/published.json')).length
const before = process.env.TEST_DROP_FINAL_REPLY && receipts()
const args = process.argv.slice(2)
const remoteCmd = args.slice(args.indexOf('mock-desktop') + 1).join(' ')
if (!args.includes('mock-desktop')) process.exit(2)
const child = spawn('sh', ['-c', remoteCmd], {
  env: { ...process.env, HOME: process.env.TEST_DEST_HOME },
  stdio: ['pipe', 'inherit', 'inherit'],
})
process.stdin.pipe(child.stdin)
child.once('exit', code => {
  if (!code && process.env.TEST_DROP_IMPORT_REPLY && remoteCmd.startsWith('sh -c')) {
    process.stderr.write('simulated lost import reply')
    process.exit(1)
  }
  if (before && receipts() < before) {
    fs.writeFileSync(process.env.TEST_DROP_FINAL_REPLY, 'dropped')
    process.exit(1)
  }
  process.exit(code ?? 1)
})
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

  if (process.argv.includes('--move')) {
    const host = { target: 'mock-desktop', port: destPort, ensureSidecar: false }
    const run = (input, progress = () => {}, saved = true) => new Promise((resolve, reject) => {
      let completed
      const child = fork('scripts/project-move.mjs', [], {
        cwd: repoRoot,
        env: { ...process.env, HOME: sourceHome, GOGOAGENT_PORT: String(sourcePort), GOGOAGENT_AUTH_TOKEN_FILE: sourceTokenFile,
          TEST_DEST_HOME: destHome, PATH: fakeBin + ':' + process.env.PATH },
      })
      child.on('message', message => {
        if (message.progress) progress(message.progress, child)
        else if (message.error) reject(Error(message.error))
        else if (message.result.receiptId) {
          completed = message.result
          if (saved === 'disconnect') child.disconnect()
          else child.send({ receiptId: completed.receiptId, saved })
        } else resolve(message.result)
      })
      child.on('error', reject)
      child.on('exit', code => {
        if (completed && code === 0) resolve(completed)
        else reject(Error('Move worker exited with ' + code))
      })
      child.send({ workstreamId: ws.id, ...input })
    })
    await mkdir(path.join(sourceRepo, 'datasets'))
    await writeFile(path.join(sourceRepo, 'datasets', 'demo.csv'), 'x,y\n1,2\n')
    await writeFile(path.join(sourceRepo, '.env'), 'EXAMPLE=test')
    await writeFile(path.join(sourceRepo, '.env.local'), 'EXAMPLE=local')
    await writeFile(path.join(sourceRepo, '.env.example'), 'EXAMPLE=')
    await mkdir(path.join(sourceRepo, 'src/data'), { recursive: true })
    await writeFile(path.join(sourceRepo, 'src/data/model.ts'), 'export const model = 1')
    await writeFile(path.join(sourceRepo, 'src/data/settings.json'), '{"message":"hello"}')
    await writeFile(path.join(sourceRepo, 'src/data/client.cjs'), 'console.log(require("./settings.json").message)')
    await writeFile(path.join(sourceRepo, 'tracked.csv'), 'data')
    execFileSync('git', ['add', '.env.example', 'src/data', 'tracked.csv'], { cwd: sourceRepo })
    execFileSync('git', ['commit', '-qm', 'Add source and template'], { cwd: sourceRepo })
    await writeFile(path.join(sourceRepo, 'src/data/new.ts'), 'export const draft = 2')
    await writeFile(path.join(sourceRepo, 'src/data/example.csv'), 'a,b')
    await symlink(homedirDoc, path.join(sourceRepo, 'outside'))
    await symlink('README.md', path.join(sourceRepo, 'readme-link'))
    const other = await api(sourcePort, sourceTokenFile, '/workstreams/import-handoff', {
      method: 'POST',
      body: { targetRepoRoot: sourceRepo, bundle: {
        version: 1, sourceHost: 'another-host', exportedAt: now, workstream: { id: 'related', name: 'Shared folder', sourceRepoRoot: sourceRepo }, files: [],
      } },
    })
    const first = await run({})
    assert.equal(first.members.length, 2)
    assert.deepEqual(first.omittedGit, [])
    assert.equal(first.data, 34)
    const defaults = first.choices.filter(choice => choice.tracked)
    assert.deepEqual(defaults.map(item => item.path), ['src/data/settings.json', 'tracked.csv'])
    const nested = await api(sourcePort, sourceTokenFile, '/workstreams/import-handoff', {
      method: 'POST',
      body: { targetRepoRoot: path.join(sourceRepo, 'src'), bundle: {
        version: 1, sourceHost: 'another-host', exportedAt: now, workstream: { id: 'nested', name: 'Subfolder', sourceRepoRoot: sourceRepo }, files: [],
      } },
    })
    const subfolder = await run({ workstreamId: nested.workstreamId })
    assert.ok(subfolder.choices.some(item => item.path === 'data/settings.json' && item.tracked))
    assert.equal(subfolder.git, 0)
    const optional = first.choices.filter(choice => !choice.tracked)
    assert.deepEqual(optional.map(item => item.path), ['datasets/', 'src/data/example.csv'])
    assert.ok(first.git > 0)
    for (const name of ['.env', '.env.local', 'outside']) assert.ok(first.excluded.includes(name))
    const input = { host, target: "~/new folder's copy", scope: 'code', fingerprint: first.workingFingerprint, include: defaults }
    await writeFile(path.join(sourceRepo, 'new file.txt'), 'local changes')
    await assert.rejects(run(input), /changed/i)
    input.fingerprint = (await run({})).workingFingerprint
    await assert.rejects(run({ ...input, target: '~/my-repo' }), /already exists/)
    for (const path of ['.env', '../outside', 'src/data/']) {
      await assert.rejects(run({ ...input, include: [{ path, fingerprint: 'invalid' }] }), /file selections/)
    }
    await assert.rejects(run({ ...input, target: '~/../bad' }), /absolute desktop path/)
    await assert.rejects(run(input, (update, worker) => {
      if (update.message === 'Checking the desktop') worker.send('stop')
    }), /stopped/)
    await assert.rejects(run(input, update => {
      if (update.message === 'Verifying file checksums') {
        const stage = readdirSync(destHome).find(entry => entry.startsWith('.gogoagent-move-'))
        writeFileSync(path.join(destHome, stage, 'files', 'README.md'), 'corrupted')
      }
    }), /Verification failed/)
    await assert.rejects(readFile(path.join(destHome, "new folder's copy", 'README.md')), { code: 'ENOENT' })
    const token = await readFile(destTokenFile)
    try {
      await assert.rejects(run(input, update => {
        if (update.message === 'Moving workstream 2 of 2') writeFileSync(destTokenFile, 'simulated-interruption')
      }), /Transferred 1 of 2.*Retry/)
    } finally {
      await writeFile(destTokenFile, token)
    }
    const published = path.join(destHome, "new folder's copy")
    await assert.rejects(run({ ...input, include: [...defaults, optional[0]] }), /already exists/)
    await rename(published, published + '.saved')
    await assert.rejects(run(input), /desktop folder has been moved/)
    await mkdir(published)
    await assert.rejects(run(input), /already exists/)
    await rename(published + '.saved', published)
    await rename(path.join(published, 'new file.txt'), path.join(published, 'original.txt'))
    await writeFile(path.join(published, 'new file.txt'), 'desktop edit')
    await assert.rejects(run(input), /desktop copy differs/)
    assert.equal(await readFile(path.join(published, 'new file.txt'), 'utf8'), 'desktop edit')
    await rename(path.join(published, 'original.txt'), path.join(published, 'new file.txt'))
    const indexPath = path.join(published, '.git/index')
    const originalIndex = await readFile(indexPath)
    execFileSync('git', ['add', 'README.md'], { cwd: published })
    await assert.rejects(run(input), /Staged changes/)
    await writeFile(indexPath, originalIndex)
    execFileSync('git', ['status', '--short'], { cwd: published })
    assert.notDeepEqual(await readFile(indexPath), originalIndex)
    execFileSync('git', ['status', '--short'], { cwd: sourceRepo })
    await writeFile(path.join(sourceRepo, 'datasets/demo.csv'), 'x,y\n1,2\n3,4\n')
    await assert.rejects(run({ ...input, include: [...defaults, optional[0]] }), /file selections/)
    const resumed = []
    process.env.TEST_DROP_IMPORT_REPLY = '1'
    try {
      await assert.rejects(run(input, update => resumed.push(update.message)), /simulated lost import reply/)
    } finally { delete process.env.TEST_DROP_IMPORT_REPLY }
    assert.ok(!resumed.includes('Copying project files') && !resumed.includes('Moving workstream 1 of 2'))
    assert.ok(resumed.includes('Moving workstream 2 of 2'))
    const afterLostReply = []
    const code = await run(input, update => afterLostReply.push(update.message))
    assert.ok(!afterLostReply.some(message => /Copying project files|Moving workstream/.test(message)))
    assert.equal(code.target, path.join(destHome, "new folder's copy"))
    assert.deepEqual(code.moved.map(m => m.id).sort(), [ws.id, other.workstreamId].sort())
    const moved = (await api(destPort, destTokenFile, '/projects')).projects.find(p => p.id === code.moved.find(m => m.id === ws.id).remoteId)
    assert.equal(moved.repoRoot, code.target)
    assert.equal(moved.state.nextAction, 'Run final benchmarks on desktop GPU')
    const head = cwd => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' })
    assert.equal(head(code.target), head(sourceRepo))
    assert.equal(execFileSync(process.execPath, ['src/data/client.cjs'], { cwd: code.target, encoding: 'utf8' }).trim(), 'hello')
    assert.equal(execFileSync('git', ['ls-files', '--deleted'], { cwd: code.target, encoding: 'utf8' }), '')
    assert.match(await readFile(path.join(code.target, 'README.md'), 'utf8'), /v2 uncommitted/)
    assert.equal(await readFile(path.join(code.target, 'new file.txt'), 'utf8'), 'local changes')
    assert.equal(await readlink(path.join(code.target, 'readme-link')), 'README.md')
    for (const file of ['src/data/model.ts', 'src/data/new.ts', '.env.example']) {
      assert.deepEqual(await readFile(path.join(code.target, file)), await readFile(path.join(sourceRepo, file)))
    }
    for (const file of ['datasets/demo.csv', 'src/data/example.csv', '.env', '.env.local', 'outside']) {
      await assert.rejects(readFile(path.join(code.target, file)), { code: 'ENOENT' })
    }
    const custom = await run({ ...input, target: '~/custom', include: [defaults[0], optional[1]] })
    await assert.rejects(readFile(path.join(custom.target, 'tracked.csv')), { code: 'ENOENT' })
    assert.equal(await readFile(path.join(custom.target, 'src/data/example.csv'), 'utf8'), 'a,b')
    await assert.rejects(readFile(path.join(custom.target, 'datasets/demo.csv')), { code: 'ENOENT' })
    const rescanned = await run({})
    const folder = await run({ ...input, target: '~/with-data', include: [...defaults, rescanned.choices.find(c => c.path === 'datasets/')] })
    assert.equal(await readFile(path.join(folder.target, 'datasets/demo.csv'), 'utf8'), 'x,y\n1,2\n3,4\n')
    await assert.rejects(readFile(path.join(folder.target, 'src/data/example.csv')), { code: 'ENOENT' })
    const dropMarker = path.join(destHome, 'final-reply')
    process.env.TEST_DROP_FINAL_REPLY = dropMarker
    let all
    try {
      all = await run({ host, target: '~/complete', scope: 'all', fingerprint: rescanned.fingerprint })
    } finally { delete process.env.TEST_DROP_FINAL_REPLY }
    assert.equal(await readFile(dropMarker, 'utf8'), 'dropped')
    assert.equal(all.moved.length, 2)
    assert.equal(await readFile(path.join(all.target, '.env.example'), 'utf8'), 'EXAMPLE=')
    await assert.rejects(readFile(path.join(all.target, '.env')), { code: 'ENOENT' })
    assert.equal(await readFile(path.join(all.target, 'datasets/demo.csv'), 'utf8'), 'x,y\n1,2\n3,4\n')
    assert.equal(await readFile(path.join(sourceRepo, 'datasets/demo.csv'), 'utf8'), 'x,y\n1,2\n3,4\n')
    await assert.rejects(run(input), /already exists/)
    const interrupted = { ...input, target: '~/lost-client' }
    await assert.rejects(run(interrupted, (update, worker) => {
      if (update.message === 'Moving workstream 2 of 2') worker.disconnect()
    }), /Move worker exited with 0/)
    const recovered = []
    const record = update => recovered.push(update.message)
    const closedBeforeSave = await run(interrupted, record, 'disconnect')
    const failedSave = await run(interrupted, record, false)
    const restored = await run(interrupted, record)
    assert.deepEqual(restored.moved, closedBeforeSave.moved)
    assert.deepEqual(restored.moved, failedSave.moved)
    assert.equal(restored.moved.length, 2)
    assert.ok(!recovered.some(message => /Copying project files|Moving workstream/.test(message)))
    await assert.rejects(run(interrupted), /already exists/)

    const shell = await api(sourcePort, sourceTokenFile, '/terminals', {
      method: 'POST', expectStatus: 201, body: { kind: 'shell', cwd: sourceRepo, workstreamId: ws.id },
    })
    assert.equal((await run({})).running, 1)
    await assert.rejects(run({ ...input, target: '~/busy' }), /running terminals/)
    await api(sourcePort, sourceTokenFile, '/terminals/' + shell.id + '/close', { method: 'POST' })
    // Git can contain sensitive paths that have never been committed.
    await mkdir(path.join(sourceRepo, '.ssh'))
    await writeFile(path.join(sourceRepo, '.ssh/config'), 'synthetic fixture')
    execFileSync('git', ['add', '-f', '.env', '.ssh/config'], { cwd: sourceRepo })
    const sensitive = await run({})
    await assert.rejects(run({ ...input, target: '~/stale-before-staging' }), /sensitive paths/)
    assert.deepEqual(sensitive.omittedGit, [{ path: '.git', files: ['.env', '.ssh/config'] }])
    assert.equal(sensitive.git, 0)
    assert.ok(!JSON.stringify(sensitive).includes('synthetic fixture'))
    for (const scope of ['code', 'all']) {
      const fingerprint = scope === 'all' ? sensitive.fingerprint : sensitive.workingFingerprint
      const attempt = { ...input, target: '~/safe-' + scope, scope, fingerprint }
      await assert.rejects(run(attempt), /sensitive paths/)
      const safe = await run({ ...attempt, acceptOmittedGit: true })
      for (const file of ['.git', '.env', '.ssh']) assert.ok(!readdirSync(safe.target).includes(file))
      assert.equal(await readFile(path.join(safe.target, '.env.example'), 'utf8'), 'EXAMPLE=')
    }
    assert.equal(execFileSync('git', ['show', ':.env'], { cwd: sourceRepo, encoding: 'utf8' }), 'EXAMPLE=test')
    console.log('Project move passed for both scopes, tracked defaults, sensitive Git entries, client disconnects, shortcut save failures, active PTYs, stale files, Git refresh, lost replies, checksums and collisions.')
  }

  console.log('Remote handoff smoke test passed: export, SSH stream, import, docs/transcripts/patch, Reader access, and idempotent re-send.')
} finally {
  await stop(sourceSidecar)
  await stop(destSidecar)
  await rm(base, { recursive: true, force: true })
}
