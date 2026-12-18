import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureUiBuild } from './ensure-ui-build.mjs'

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const desktopRoot = path.join(workspaceRoot, 'apps/desktop')

function usageError(message) {
  if (message) console.error(message)
  console.error('Usage: ./start.sh --remote <ssh-host-or-user@host> [--port PORT] [--ensure-sidecar] [--remote-dir PATH]')
  process.exit(2)
}

function parseArgs(argv) {
  let target = ''
  let remotePort = Number(process.env.GOGOAGENT_REMOTE_PORT ?? process.env.GOGOAGENT_PORT ?? 43111)
  let ensureSidecar = process.env.GOGOAGENT_REMOTE_ENSURE_SIDECAR === '1'
  let remoteDir = process.env.GOGOAGENT_REMOTE_DIR?.trim() || ''
  let skipBuild = process.env.GOGOAGENT_REMOTE_SKIP_BUILD === '1'
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--ensure-sidecar') {
      ensureSidecar = true
    } else if (arg === '--skip-build') {
      skipBuild = true
    } else if (arg === '--port') {
      const next = argv[i + 1]
      if (!next || next.startsWith('-')) usageError('--port requires a numeric port value.')
      remotePort = Number(next)
      i += 1
    } else if (arg === '--remote-dir') {
      const next = argv[i + 1]
      if (!next || next.startsWith('-')) usageError('--remote-dir requires a path value.')
      remoteDir = next.trim()
      i += 1
    } else if (arg.startsWith('-')) {
      usageError(`Unknown remote option: ${arg}`)
    } else if (!target) {
      target = arg
    } else {
      usageError(`Unexpected argument: ${arg}`)
    }
  }
  if (!target || target.startsWith('-') || !/^[\w.@:-]+$/.test(target)) {
    usageError()
  }
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    usageError('GOGOAGENT_REMOTE_PORT must be a TCP port from 1 to 65535.')
  }
  if (remoteDir && /[\0\r\n]/.test(remoteDir)) {
    usageError('Remote directory path contains invalid control characters.')
  }
  return { target, remotePort, ensureSidecar, remoteDir, skipBuild }
}

const { target, remotePort, ensureSidecar, remoteDir, skipBuild } = parseArgs(process.argv.slice(2))
const reconnectBaseMs = Math.max(100, Number(process.env.GOGOAGENT_REMOTE_RECONNECT_BASE_MS ?? 1000) || 1000)
const healthCheckMs = Math.max(250, Number(process.env.GOGOAGENT_REMOTE_HEALTH_MS ?? 10_000) || 10_000)

function shellQuote(value) {
  return `'${value.replace(/'/g, "'\\''")}'`
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function childExit(child) {
  return new Promise((resolve) => {
    child.once('error', (error) => resolve({ code: 1, error }))
    child.once('exit', (code, signal) => resolve({ code: code ?? (signal ? 1 : 0), signal }))
  })
}

const activeHelpers = new Map()

function trackHelper(child) {
  const exit = childExit(child)
  activeHelpers.set(child, exit)
  void exit.finally(() => activeHelpers.delete(child))
  return exit
}

function killActiveHelpers() {
  for (const child of activeHelpers.keys()) {
    try { child.kill('SIGTERM') } catch { /* ignore */ }
  }
}

async function run(command, args, cwd) {
  if (stopping) throw new Error('Remote attachment was stopped.')
  const child = spawn(command, args, { cwd, stdio: 'inherit' })
  const exit = trackHelper(child)
  const result = await exit
  if (result.code !== 0) throw new Error(`${command} exited with code ${result.code}${result.error ? `: ${result.error.message}` : ''}`)
}

async function readRemoteIdentity({ batchMode = false } = {}) {
  if (stopping) throw new Error('Remote attachment was stopped.')
  const command = `printf '%s\\n' "$HOME"; cat "$HOME/.gogoagent/sidecar-${remotePort}.token"`
  const sshArgs = [
    '-o', 'ConnectTimeout=15',
    ...(batchMode ? ['-o', 'BatchMode=yes'] : []),
    target,
    command,
  ]
  const child = spawn('ssh', sshArgs, { stdio: [batchMode ? 'ignore' : 'inherit', 'pipe', 'inherit'] })
  const exit = trackHelper(child)
  let output = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { output += chunk })
  const result = await exit
  if (stopping) throw new Error('Remote attachment was stopped.')
  if (result.code !== 0) {
    throw new Error(
      `SSH could not read the remote sidecar token (exit ${result.code}). Is the sidecar running under this SSH user?${ensureSidecar ? '' : ' Tip: pass --ensure-sidecar to start it automatically.'}`,
    )
  }
  const newline = output.indexOf('\n')
  const home = output.slice(0, newline).trim()
  const token = output.slice(newline + 1).trim()
  if (newline < 1 || !home.startsWith('/') || !/^[A-Za-z0-9_-]{40,}$/.test(token)) {
    throw new Error('The remote sidecar identity was invalid. Check the SSH login and sidecar token file.')
  }
  return { home, token }
}

async function bootstrapRemoteSidecar({ batchMode = false } = {}) {
  if (stopping) throw new Error('Remote attachment was stopped.')
  const explicitDirLine = remoteDir
    ? `CANDIDATES=(${shellQuote(remoteDir)})`
    : 'CANDIDATES=("$HOME/gogoagent" "$HOME/code/gogoagent" "$HOME/src/gogoagent")'
  const remoteScript = [
    'set -euo pipefail',
    `PORT=${remotePort}`,
    'HEALTH_URL="http://127.0.0.1:${PORT}/health"',
    'is_healthy() {',
    '  if command -v curl >/dev/null 2>&1; then',
    '    curl -fsS --max-time 2 "$HEALTH_URL" 2>/dev/null | grep -q gogoagent-sidecar',
    '  elif command -v node >/dev/null 2>&1; then',
    '    node -e "fetch(process.argv[1]).then(r=>r.json()).then(j=>process.exit(j&&j.service===\'gogoagent-sidecar\'?0:1)).catch(()=>process.exit(1))" "$HEALTH_URL" >/dev/null 2>&1',
    '  else',
    '    return 1',
    '  fi',
    '}',
    'if is_healthy; then exit 0; fi',
    explicitDirLine,
    'REPO_DIR=""',
    'for dir in "${CANDIDATES[@]}"; do',
    '  case "$dir" in',
    '    "~") expanded="$HOME" ;;',
    '    "~/"*) expanded="$HOME/${dir#~/}" ;;',
    '    *) expanded="$dir" ;;',
    '  esac',
    '  if [ -f "$expanded/services/sidecar/package.json" ]; then REPO_DIR="$expanded"; break; fi',
    'done',
    'if [ -z "$REPO_DIR" ]; then echo "Could not find remote gogoagent checkout. Pass --remote-dir PATH." >&2; exit 3; fi',
    'mkdir -p -m 700 "$HOME/.gogoagent"',
    'LOG_FILE="$HOME/.gogoagent/sidecar-${PORT}.log"',
    'SESSION="gogoagent-sidecar-${PORT}"',
    'if command -v tmux >/dev/null 2>&1 && tmux has-session -t "=$SESSION" 2>/dev/null; then',
    '  echo "A sidecar session already exists. Check the desktop before retrying." >&2',
    '  exit 3',
    'fi',
    'if [ -f "$REPO_DIR/services/sidecar/dist/services/sidecar/src/index.js" ]; then',
    '  if command -v tmux >/dev/null 2>&1; then',
    '    tmux new-session -d -s "$SESSION" -c "$REPO_DIR" env "GOGOAGENT_PORT=$PORT" node services/sidecar/dist/services/sidecar/src/index.js',
    '  else',
    '    (umask 077; cd "$REPO_DIR" && GOGOAGENT_PORT="$PORT" nohup node services/sidecar/dist/services/sidecar/src/index.js >>"$LOG_FILE" 2>&1 </dev/null &)',
    '  fi',
    'else',
    '  if command -v tmux >/dev/null 2>&1; then',
    '    tmux new-session -d -s "$SESSION" -c "$REPO_DIR" env "GOGOAGENT_PORT=$PORT" corepack pnpm --filter @gogoagent/sidecar dev',
    '  else',
    '    (umask 077; cd "$REPO_DIR" && GOGOAGENT_PORT="$PORT" nohup corepack pnpm --filter @gogoagent/sidecar dev >>"$LOG_FILE" 2>&1 </dev/null &)',
    '  fi',
    'fi',
    'for _ in $(seq 1 80); do',
    '  if [ -s "$HOME/.gogoagent/sidecar-${PORT}.token" ] && is_healthy; then exit 0; fi',
    '  sleep 0.25',
    'done',
    'echo "Remote sidecar did not become healthy on port $PORT within 20s." >&2',
    'exit 4',
  ].join('\n')
  const encodedScript = Buffer.from(remoteScript, 'utf8').toString('base64')
  const sshArgs = [
    '-o', 'ConnectTimeout=15',
    ...(batchMode ? ['-o', 'BatchMode=yes'] : []),
    '--',
    target,
    `sh -c "printf %s ${encodedScript} | base64 -d | bash -l"`,
  ]
  console.log(`[gogoagent/remote] Ensuring sidecar is running on ${target}:${remotePort}…`)
  const child = spawn('ssh', sshArgs, { stdio: [batchMode ? 'ignore' : 'inherit', 'inherit', 'inherit'] })
  const exit = trackHelper(child)
  const result = await exit
  if (stopping) throw new Error('Remote attachment was stopped.')
  if (result.code !== 0) {
    throw new Error(`Could not start remote sidecar on ${target} (exit ${result.code}).`)
  }
}

async function writeTokenAtomically(tokenFilePath, token) {
  const tmp = `${tokenFilePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, `${token}\n`, { mode: 0o600 })
    await rename(tmp, tokenFilePath)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

async function reserveLocalPort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise((resolve) => server.close(resolve))
  if (!port) throw new Error('Could not select a local tunnel port.')
  return port
}

function spawnTunnel(localPort, { batchMode = false } = {}) {
  const child = spawn('ssh', [
    '-o', 'ConnectTimeout=15',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    ...(batchMode ? ['-o', 'BatchMode=yes'] : []),
    '-N', '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    target,
  ], { stdio: [batchMode ? 'ignore' : 'inherit', 'inherit', 'inherit'] })
  return { child, exit: childExit(child) }
}

async function waitForSidecar(localPort, token, tunnelExit, abortSignalPromise) {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline && !stopping) {
    const racers = [
      tunnelExit.then((exit) => ({ exit })),
      fetch(`http://127.0.0.1:${localPort}/health`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(2000),
      }).then(async (response) => ({ response, body: response.ok ? await response.json() : null }))
        .catch(() => ({})),
    ]
    if (abortSignalPromise) racers.push(abortSignalPromise.then(() => ({ aborted: true })))
    const result = await Promise.race(racers)
    if ('aborted' in result || stopping) throw new Error('Remote attachment was stopped.')
    if ('exit' in result) throw new Error(`SSH tunnel exited before the sidecar was reachable (code ${result.exit.code}).`)
    if (result.response?.status === 401) {
      const error = new Error('The remote sidecar rejected its token.')
      error.code = 'TOKEN_MISMATCH'
      throw error
    }
    if (result.response?.ok && result.body?.service === 'gogoagent-sidecar') return
    await sleep(250)
  }
  throw new Error('The SSH tunnel opened, but the remote gogoagent sidecar did not respond.')
}

let tunnel
let electron
let tunnelExited
let electronExited
let temporaryDirectory
let stopping = false
let currentToken = ''
let tokenFile = ''
let localPort = 0
let tokenRefreshInFlight = false
let consecutiveHealthFailures = 0

function stopChildren() {
  stopping = true
  killActiveHelpers()
  try { electron?.kill('SIGTERM') } catch { /* ignore */ }
  try { tunnel?.kill('SIGTERM') } catch { /* ignore */ }
}

async function finishChild(child, exit) {
  if (!exit) return
  let timeout
  await Promise.race([
    exit,
    new Promise((resolve) => { timeout = setTimeout(resolve, 2000) }),
  ])
  clearTimeout(timeout)
  if (child?.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL') } catch { /* ignore */ }
  }
}

async function raceWithElectronExit(promise) {
  if (!electronExited) return { done: true, value: await promise }
  const settled = await Promise.race([
    electronExited.then((exit) => ({ done: false, electronExit: exit })),
    promise.then(
      (value) => ({ done: true, value }),
      (error) => ({ done: true, error }),
    ),
  ])
  if (!settled.done) {
    killActiveHelpers()
    return settled
  }
  if ('error' in settled) throw settled.error
  return settled
}

async function refreshRemoteToken({ batchMode = true } = {}) {
  if (tokenRefreshInFlight || stopping) return false
  tokenRefreshInFlight = true
  try {
    const identity = await readRemoteIdentity({ batchMode })
    if (identity.token && identity.token !== currentToken) {
      currentToken = identity.token
      await writeTokenAtomically(tokenFile, currentToken)
      console.log(`[gogoagent/remote] Refreshed remote sidecar token for ${target}.`)
      return true
    }
    return false
  } catch (error) {
    if (!stopping) {
      console.warn(`[gogoagent/remote] Token refresh check failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return false
  } finally {
    tokenRefreshInFlight = false
  }
}

async function superviseTunnelUntilElectronExits() {
  let attempt = 0
  while (!stopping) {
    const outcome = await Promise.race([
      electronExited.then((exit) => ({ kind: 'electron', exit })),
      tunnelExited.then((exit) => ({ kind: 'tunnel', exit })),
    ])
    if (outcome.kind === 'electron' || stopping) {
      return outcome
    }
    attempt += 1
    const delayMs = Math.min(15_000, reconnectBaseMs * (2 ** Math.min(attempt - 1, 4)))
    console.warn(`[gogoagent/remote] SSH tunnel closed (code ${outcome.exit.code}). Reconnecting in ${Math.round(delayMs / 1000 * 10) / 10}s…`)
    const duringWait = await Promise.race([
      electronExited.then((exit) => ({ kind: 'electron', exit })),
      sleep(delayMs).then(() => ({ kind: 'retry' })),
    ])
    if (duringWait.kind === 'electron' || stopping) return duringWait

    try {
      tokenRefreshInFlight = true
      const idStep = await raceWithElectronExit((async () => {
        try {
          return await readRemoteIdentity({ batchMode: true })
        } catch (error) {
          if (stopping || !ensureSidecar) throw error
          await bootstrapRemoteSidecar({ batchMode: true })
          return await readRemoteIdentity({ batchMode: true })
        }
      })())
      if (!idStep.done) return { kind: 'electron', exit: idStep.electronExit }
      let identity = idStep.value
      if (stopping) return { kind: 'electron', exit: { code: 0 } }
      if (identity.token !== currentToken) {
        currentToken = identity.token
        await writeTokenAtomically(tokenFile, currentToken)
      }
      let next = spawnTunnel(localPort, { batchMode: true })
      tunnel = next.child
      tunnelExited = next.exit
      try {
        await waitForSidecar(localPort, currentToken, tunnelExited, electronExited)
      } catch (error) {
        if (stopping || !ensureSidecar) throw error
        // Stale token file from a dead sidecar: bootstrap and retry once.
        if (tunnel && tunnel.exitCode === null) {
          tunnel.kill('SIGTERM')
          await finishChild(tunnel, tunnelExited)
        }
        const bootStep = await raceWithElectronExit((async () => {
          await bootstrapRemoteSidecar({ batchMode: true })
          return await readRemoteIdentity({ batchMode: true })
        })())
        if (!bootStep.done) return { kind: 'electron', exit: bootStep.electronExit }
        identity = bootStep.value
        currentToken = identity.token
        await writeTokenAtomically(tokenFile, currentToken)
        next = spawnTunnel(localPort, { batchMode: true })
        tunnel = next.child
        tunnelExited = next.exit
        await waitForSidecar(localPort, currentToken, tunnelExited, electronExited)
      }
      attempt = 0
      consecutiveHealthFailures = 0
      console.log(`[gogoagent/remote] Reconnected SSH tunnel to ${target}.`)
    } catch (error) {
      if (stopping) return { kind: 'electron', exit: { code: 0 } }
      console.warn(`[gogoagent/remote] Reconnect attempt ${attempt} failed: ${error instanceof Error ? error.message : String(error)}`)
      if (tunnel && tunnel.exitCode === null) {
        tunnel.kill('SIGTERM')
        await finishChild(tunnel, tunnelExited)
      }
      tunnelExited = Promise.resolve({ code: 1 })
    } finally {
      tokenRefreshInFlight = false
    }
  }
  return { kind: 'electron', exit: { code: 0 } }
}

process.on('SIGINT', stopChildren)
process.on('SIGTERM', stopChildren)

let healthProbeTimer = null

try {
  if (!skipBuild) {
    await ensureUiBuild(workspaceRoot)
    if (stopping) throw new Error('Remote attachment was stopped.')
  }

  let identity
  try {
    identity = await readRemoteIdentity()
  } catch (error) {
    if (stopping || !ensureSidecar) throw error
    await bootstrapRemoteSidecar()
    identity = await readRemoteIdentity()
  }
  if (stopping) throw new Error('Remote attachment was stopped.')

  currentToken = identity.token
  temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-remote-'))
  tokenFile = path.join(temporaryDirectory, 'sidecar.token')
  await writeTokenAtomically(tokenFile, currentToken)
  localPort = await reserveLocalPort()

  let initial = spawnTunnel(localPort)
  tunnel = initial.child
  tunnelExited = initial.exit
  try {
    await waitForSidecar(localPort, currentToken, tunnelExited)
  } catch (error) {
    if (stopping || !ensureSidecar) throw error
    tunnel.kill('SIGTERM')
    await finishChild(tunnel, tunnelExited)
    await bootstrapRemoteSidecar()
    identity = await readRemoteIdentity()
    currentToken = identity.token
    await writeTokenAtomically(tokenFile, currentToken)
    initial = spawnTunnel(localPort)
    tunnel = initial.child
    tunnelExited = initial.exit
    await waitForSidecar(localPort, currentToken, tunnelExited)
  }
  if (stopping) throw new Error('Remote attachment was stopped.')

  console.log(`[gogoagent/remote] Attached to ${target} (port ${remotePort}). Project files and terminals stay on the remote machine.`)
  const electronEnv = {
    ...process.env,
    GOGOAGENT_PORT: String(localPort),
    GOGOAGENT_AUTH_TOKEN_FILE: tokenFile,
    GOGOAGENT_REMOTE_ATTACH: '1',
    GOGOAGENT_REMOTE_HOME: identity.home,
    GOGOAGENT_REMOTE_TARGET: target,
    GOGOAGENT_REMOTE_PORT: String(remotePort),
  }
  delete electronEnv.ELECTRON_RUN_AS_NODE
  const isElectronBinary = Boolean(process.versions.electron)
  electron = isElectronBinary
    ? spawn(process.execPath, ['.'], { cwd: desktopRoot, stdio: 'inherit', env: electronEnv })
    : spawn('node', [path.join(desktopRoot, 'node_modules/electron/cli.js'), '.'], { cwd: desktopRoot, stdio: 'inherit', env: electronEnv })
  electronExited = childExit(electron)

  // Periodically detect remote sidecar restarts (401) or crashes while SSH stays up.
  healthProbeTimer = setInterval(async () => {
    if (stopping || tokenRefreshInFlight) return
    try {
      const response = await fetch(`http://127.0.0.1:${localPort}/health`, {
        headers: { authorization: `Bearer ${currentToken}` },
        signal: AbortSignal.timeout(2000),
      })
      if (response.status === 401) {
        consecutiveHealthFailures = 0
        await refreshRemoteToken({ batchMode: true })
      } else if (response.ok) {
        consecutiveHealthFailures = 0
      }
    } catch {
      consecutiveHealthFailures += 1
      if (ensureSidecar && consecutiveHealthFailures >= 2 && tunnel && tunnel.exitCode === null) {
        consecutiveHealthFailures = 0
        tokenRefreshInFlight = true
        try {
          await bootstrapRemoteSidecar({ batchMode: true })
          const fresh = await readRemoteIdentity({ batchMode: true })
          if (fresh.token && fresh.token !== currentToken) {
            currentToken = fresh.token
            await writeTokenAtomically(tokenFile, currentToken)
            console.log(`[gogoagent/remote] Restarted remote sidecar and refreshed token for ${target}.`)
          }
        } catch {
          // Next probe or tunnel reconnect will retry.
        } finally {
          tokenRefreshInFlight = false
        }
      }
    }
  }, healthCheckMs)
  healthProbeTimer.unref()

  const outcome = await superviseTunnelUntilElectronExits()
  if (outcome.kind === 'electron') {
    process.exitCode = stopping ? 0 : outcome.exit.code
  }
} catch (error) {
  if (!stopping) {
    console.error(`[gogoagent/remote] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
} finally {
  if (healthProbeTimer) clearInterval(healthProbeTimer)
  stopChildren()
  await Promise.all([
    finishChild(electron, electronExited),
    finishChild(tunnel, tunnelExited),
    ...[...activeHelpers.entries()].map(([child, exit]) => finishChild(child, exit)),
  ])
  if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true })
}
