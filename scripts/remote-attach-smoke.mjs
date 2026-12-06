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

const testHome = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-remote-smoke-'))
const binDir = path.join(testHome, 'bin')
const fakeElectron = path.join(testHome, 'fake-electron.cjs')
let sidecar
let launcher

try {
  await mkdir(binDir)
  const remotePort = await freePort()
  const remoteTokenFile = path.join(testHome, '.gogoagent', `sidecar-${remotePort}.token`)
  const tunnelPidFile = path.join(testHome, 'tunnel.pid')
  const tunnelCountFile = path.join(testHome, 'tunnel.count')
  await writeFile(path.join(binDir, 'ssh'), `#!/usr/bin/env node
const fs = require('node:fs')
const net = require('node:net')
const args = process.argv.slice(2)
if (!args.includes('-N')) {
  process.stdout.write(process.env.TEST_REMOTE_HOME + '\\n' + fs.readFileSync(process.env.TEST_REMOTE_TOKEN_FILE, 'utf8'))
} else {
  const count = fs.existsSync(process.env.TEST_TUNNEL_COUNT_FILE)
    ? Number(fs.readFileSync(process.env.TEST_TUNNEL_COUNT_FILE, 'utf8')) + 1
    : 1
  fs.writeFileSync(process.env.TEST_TUNNEL_COUNT_FILE, String(count))
  fs.writeFileSync(process.env.TEST_TUNNEL_PID_FILE, String(process.pid))
  const bind = args[args.indexOf('-L') + 1].split(':')
  const localPort = Number(bind[1])
  const remotePort = Number(bind[3])
  const server = net.createServer((client) => {
    const upstream = net.connect(remotePort, '127.0.0.1')
    client.pipe(upstream).pipe(client)
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
  })
  server.listen(localPort, '127.0.0.1')
  process.on('SIGTERM', () => { server.close(); process.exit(0) })
}
`)
  await chmod(path.join(binDir, 'ssh'), 0o755)
  await writeFile(path.join(binDir, 'node'), `#!/bin/sh
case "$1" in
  */electron/cli.js) exec "$TEST_REAL_NODE" "$TEST_FAKE_ELECTRON" ;;
  *) exec "$TEST_REAL_NODE" "$@" ;;
esac
`)
  await chmod(path.join(binDir, 'node'), 0o755)
  await writeFile(fakeElectron, `const assert = require('node:assert/strict')
const fs = require('node:fs')
;(async () => {
  assert.equal(process.env.GOGOAGENT_REMOTE_ATTACH, '1')
  assert.equal(process.env.GOGOAGENT_REMOTE_TARGET, 'mock-host')
  assert.equal(process.env.GOGOAGENT_REMOTE_HOME, process.env.TEST_REMOTE_HOME)
  assert.notEqual(process.env.GOGOAGENT_PORT, process.env.TEST_REMOTE_PORT)
  const baseUrl = 'http://127.0.0.1:' + process.env.GOGOAGENT_PORT
  const readToken = () => fs.readFileSync(process.env.GOGOAGENT_AUTH_TOKEN_FILE, 'utf8').trim()
  const authHeaders = () => ({ authorization: 'Bearer ' + readToken(), 'content-type': 'application/json' })

  const response = await fetch(baseUrl + '/fs/inspect-directory?input=~', { headers: authHeaders() })
  assert.equal(response.status, 200)
  const directory = await response.json()
  assert.equal(directory.path, process.env.TEST_REMOTE_HOME)
  assert.equal(directory.isDirectory, true)

  // Verify sidecar-backed workspace UI state (pins, scratchpad, reading list, non-destructive migrate).
  const patched = await fetch(baseUrl + '/workspace-ui-state', {
    method: 'PATCH',
    headers: authHeaders(),
    body: JSON.stringify({
      pinnedWorkstreamIds: ['ws-1'],
      scratchpad: { workstreamId: 'ws-1', text: '- [ ] Check cross-machine sync' },
      readingFiles: { workstreamId: 'ws-1', paths: ['README.md'] },
      statusNote: { workstreamId: 'ws-1', note: 'Ready for review' },
    }),
  })
  assert.equal(patched.status, 200)
  const migrated = await fetch(baseUrl + '/workspace-ui-state', {
    method: 'PATCH',
    headers: authHeaders(),
    body: JSON.stringify({
      migrate: {
        pinnedWorkstreamIds: ['ws-stale'],
        scratchpadByWorkstream: { 'ws-1': 'stale overwrite attempt', 'ws-2': 'migrated note' },
      },
    }),
  })
  assert.equal(migrated.status, 200)
  const uiState = await migrated.json()
  assert.deepEqual(uiState.pinnedWorkstreamIds, ['ws-1'], 'migrate must not clobber existing sidecar pins')
  assert.equal(uiState.scratchpadByWorkstream['ws-1'], '- [ ] Check cross-machine sync')
  assert.equal(uiState.scratchpadByWorkstream['ws-2'], 'migrated note')
  assert.deepEqual(uiState.readingFilesByWorkstream['ws-1'], ['README.md'])
  assert.equal(uiState.statusNotesByWorkstream['ws-1'], 'Ready for review')

  // Verify dangerous object keys cannot pollute or persist in workspace UI state.
  const protoPatch = await fetch(baseUrl + '/workspace-ui-state', {
    method: 'PATCH',
    headers: authHeaders(),
    body: JSON.stringify({
      scratchpad: { workstreamId: '__proto__', text: 'polluted' },
      statusNote: { workstreamId: 'constructor', note: 'polluted' },
    }),
  })
  assert.equal(protoPatch.status, 200)
  const afterProto = await protoPatch.json()
  assert.equal(Object.hasOwn(afterProto.scratchpadByWorkstream, '__proto__'), false)
  assert.equal(Object.hasOwn(afterProto.statusNotesByWorkstream, 'constructor'), false)

  // Simulate an SSH tunnel drop and verify automatic reconnection on the same local port.
  const firstTunnelPid = Number(fs.readFileSync(process.env.TEST_TUNNEL_PID_FILE, 'utf8').trim())
  process.kill(firstTunnelPid, 'SIGKILL')
  let reconnected = false
  for (let i = 0; i < 60; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 150))
    const count = Number(fs.readFileSync(process.env.TEST_TUNNEL_COUNT_FILE, 'utf8').trim())
    if (count < 2) continue
    try {
      const check = await fetch(baseUrl + '/workspace-ui-state', { headers: authHeaders() })
      if (check.ok) {
        const synced = await check.json()
        assert.equal(synced.scratchpadByWorkstream['ws-1'], '- [ ] Check cross-machine sync')
        reconnected = true
        break
      }
    } catch { /* reconnecting */ }
  }
  assert.equal(reconnected, true, 'SSH tunnel must auto-reconnect without closing Electron')
  process.stdout.write('remote-attach-ok\\n')
})().catch((error) => { console.error(error); process.exitCode = 1 })
`)

  sidecar = spawn(process.execPath, ['services/sidecar/dist/services/sidecar/src/index.js'], {
    cwd: repoRoot,
    env: { ...process.env, HOME: testHome, GOGOAGENT_PORT: String(remotePort) },
    stdio: 'ignore',
  })
  await waitForHealth(remotePort)
  assert((await readFile(remoteTokenFile, 'utf8')).trim())

  launcher = spawn('./start.sh', ['--remote', 'mock-host'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      GOGOAGENT_REMOTE_PORT: String(remotePort),
      GOGOAGENT_REMOTE_RECONNECT_BASE_MS: '150',
      TEST_REAL_NODE: process.execPath,
      TEST_FAKE_ELECTRON: fakeElectron,
      TEST_REMOTE_HOME: testHome,
      TEST_REMOTE_PORT: String(remotePort),
      TEST_REMOTE_TOKEN_FILE: remoteTokenFile,
      TEST_TUNNEL_PID_FILE: tunnelPidFile,
      TEST_TUNNEL_COUNT_FILE: tunnelCountFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  launcher.stdout.on('data', (chunk) => { output += chunk })
  launcher.stderr.on('data', (chunk) => { output += chunk })
  let timeout
  const result = await Promise.race([
    new Promise((resolve) => launcher.once('exit', (code) => resolve({ code }))),
    new Promise((resolve) => { timeout = setTimeout(() => resolve({ timeout: true }), 45000) }),
  ])
  clearTimeout(timeout)
  assert(!result.timeout, `remote launcher timed out:\n${output}`)
  assert.equal(result.code, 0, `remote launcher failed:\n${output}`)
  assert.match(output, /remote-attach-ok/, `frontend did not reach the remote sidecar:\n${output}`)
  const stillRunning = await fetch(`http://127.0.0.1:${remotePort}/health`)
  assert.equal(stillRunning.status, 200, 'closing the frontend should leave the sidecar running')

  // Verify ./remote_start.sh resolves saved hosts by label, defaults --ensure-sidecar on, and handles zero-arg auto-pick.
  const stateDir = path.join(testHome, '.gogoagent')
  await writeFile(path.join(stateDir, 'hosts.json'), JSON.stringify({
    version: 1,
    profiles: [
      {
        id: 'desktop-1',
        label: 'My Desktop',
        target: 'alice@workstation',
        port: 43120,
        remoteDir: '~/code/gogoagent',
        ensureSidecar: true,
        lastOpenedAt: '2026-12-06T12:00:00.000Z',
      },
    ],
  }), 'utf8')
  const remoteStartEnv = { ...process.env, GOGOAGENT_STATE_DIR: stateDir }
  const autoPicked = execFileSync('./remote_start.sh', ['--print-command'], { cwd: repoRoot, env: remoteStartEnv, encoding: 'utf8' })
  assert.match(autoPicked, /\.\/start\.sh --remote alice@workstation --ensure-sidecar --port 43120 --remote-dir ~\/code\/gogoagent/)
  const byLabel = execFileSync('./remote_start.sh', ['my desktop', '--no-ensure-sidecar', '--print-command'], { cwd: repoRoot, env: remoteStartEnv, encoding: 'utf8' })
  assert.match(byLabel, /\.\/start\.sh --remote alice@workstation --port 43120 --remote-dir ~\/code\/gogoagent/)
  assert.doesNotMatch(byLabel, /--ensure-sidecar/)
  const adHoc = execFileSync('./remote_start.sh', ['bob@box', '--print-command'], { cwd: repoRoot, env: remoteStartEnv, encoding: 'utf8' })
  assert.equal(adHoc.trim(), './start.sh --remote bob@box --ensure-sidecar')

  console.log('Remote attach smoke test passed: SSH tunnel, auto-reconnect, token, workspace UI sync, remote directory, remote_start.sh, and sidecar lifecycle.')
} finally {
  await stop(launcher)
  await stop(sidecar)
  await rm(testHome, { recursive: true, force: true })
}
