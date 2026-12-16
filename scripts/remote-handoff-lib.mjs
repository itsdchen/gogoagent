import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const VALID_SSH_TARGET = /^[\w.@:-]+$/

function assertValidPort(rawPort, label = 'remote port') {
  const port = Number(rawPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${label}: ${String(rawPort)}`)
  }
  return port
}

function assertValidSshTarget(target) {
  if (typeof target !== 'string' || !target || target.startsWith('-') || target.length > 160 || !VALID_SSH_TARGET.test(target)) {
    throw new Error(`Invalid SSH host: ${String(target)}`)
  }
  return target
}

export async function localSidecarRequest(localPort, routePath, init = {}) {
  const port = assertValidPort(localPort, 'local port')
  const tokenFile = process.env.GOGOAGENT_AUTH_TOKEN_FILE
    ?? path.join(os.homedir(), '.gogoagent', `sidecar-${port}.token`)
  const token = (await readFile(tokenFile, 'utf8')).trim()
  if (!token) throw new Error(`Local sidecar auth token is empty: ${tokenFile}`)
  const response = await fetch(`http://127.0.0.1:${port}${routePath}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) {
    let detail = ''
    try {
      const err = await response.json()
      detail = err.detail ?? err.error ?? ''
    } catch {
      detail = ''
    }
    throw new Error(detail ? `${routePath} -> ${response.status}: ${detail}` : `${routePath} -> ${response.status}`)
  }
  return response.json()
}

function buildEnsureSidecarScript(remotePort, remoteDir) {
  const port = assertValidPort(remotePort)
  if (remoteDir && /[\0\r\n]/.test(remoteDir)) {
    throw new Error('Remote gogoagent directory contains invalid characters.')
  }
  const escapedDir = remoteDir ? `'${remoteDir.replace(/'/g, `'\\''`)}'` : `''`
  return [
    'set -e',
    `PORT=${port}`,
    'TOKEN_FILE="$HOME/.gogoagent/sidecar-${PORT}.token"',
    'is_healthy() {',
    '  if command -v curl >/dev/null 2>&1; then',
    '    curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/health" 2>/dev/null | grep -q "gogoagent-sidecar"',
    '  elif command -v node >/dev/null 2>&1; then',
    '    node -e "fetch(process.argv[1]).then(r=>r.json()).then(d=>process.exit(d&&d.service===\'gogoagent-sidecar\'?0:1)).catch(()=>process.exit(1))" "http://127.0.0.1:${PORT}/health" 2>/dev/null',
    '  else',
    '    return 1',
    '  fi',
    '}',
    'if is_healthy && [ -r "$TOKEN_FILE" ]; then exit 0; fi',
    'CANDIDATES=()',
    `CUSTOM_DIR=${escapedDir}`,
    'if [ -n "$CUSTOM_DIR" ]; then',
    '  case "$CUSTOM_DIR" in',
    '    "~") CUSTOM_DIR="$HOME" ;;',
    '    "~/"*) CUSTOM_DIR="$HOME/${CUSTOM_DIR#~/}" ;;',
    '  esac',
    '  CANDIDATES+=("$CUSTOM_DIR")',
    'fi',
    'CANDIDATES+=("$HOME/gogoagent" "$HOME/dev/gogoagent" "$HOME/src/gogoagent" "$HOME/projects/gogoagent" "$HOME/code/gogoagent")',
    'REPO_DIR=""',
    'for dir in "${CANDIDATES[@]}"; do',
    '  if [ -f "$dir/services/sidecar/package.json" ]; then REPO_DIR="$dir"; break; fi',
    'done',
    'if [ -z "$REPO_DIR" ]; then',
    '  echo "Remote sidecar is not running and gogoagent repo was not found. Pass --remote-dir PATH." >&2',
    '  exit 2',
    'fi',
    'cd "$REPO_DIR"',
    'if command -v tmux >/dev/null 2>&1; then',
    '  if tmux has-session -t "=gogoagent-sidecar-${PORT}" 2>/dev/null; then',
    '    echo "A sidecar session already exists. Check the desktop before retrying." >&2',
    '    exit 3',
    '  fi',
    '  tmux new-session -d -s "gogoagent-sidecar-${PORT}" -c "$REPO_DIR" env "GOGOAGENT_PORT=${PORT}" corepack pnpm --filter @gogoagent/sidecar dev',
    'else',
    '  mkdir -p -m 700 "$HOME/.gogoagent"',
    '  (umask 077 && cd "$REPO_DIR" && GOGOAGENT_PORT="${PORT}" nohup corepack pnpm --filter @gogoagent/sidecar dev >"$HOME/.gogoagent/sidecar-${PORT}.log" 2>&1 </dev/null &)',
    'fi',
    'for _i in $(seq 1 40); do',
    '  if is_healthy && [ -r "$TOKEN_FILE" ]; then exit 0; fi',
    '  sleep 0.5',
    'done',
    'echo "Started remote sidecar in $REPO_DIR, but port ${PORT} did not become healthy in time." >&2',
    'exit 3',
  ].join('\n')
}

function buildRemoteImportNodeScript() {
  return `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
(async () => {
  const port = Number(process.argv[2] || 43111);
  const tokenFile = process.env.GOGOAGENT_REMOTE_TOKEN_FILE || path.join(os.homedir(), '.gogoagent', 'sidecar-' + port + '.token');
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const payload = Buffer.concat(chunks).toString('utf8');
  const res = await fetch('http://127.0.0.1:' + port + '/workstreams/import-handoff', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: payload,
  });
  const text = await res.text();
  if (!res.ok) {
    process.stderr.write(text || ('HTTP ' + res.status));
    process.exit(1);
  }
  process.stdout.write(text);
})().catch((err) => {
  process.stderr.write(err && err.message ? err.message : String(err));
  process.exit(1);
});
`
}

export function runSshCommand(target, remoteCommand, { stdinText, timeoutMs = 45_000 } = {}) {
  const safeTarget = assertValidSshTarget(target)
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=15',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '--',
      safeTarget,
      remoteCommand,
    ], {
      stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const MAX_SSH_OUTPUT = 2 * 1024 * 1024
    let settled = false
    let killEscalationTimer = null
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      killEscalationTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }, 2000)
      killEscalationTimer.unref()
      reject(new Error(`SSH command timed out after ${Math.round(timeoutMs / 1000)}s.`))
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_SSH_OUTPUT) stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_SSH_OUTPUT) stderr += chunk.toString('utf8')
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      if (killEscalationTimer) clearTimeout(killEscalationTimer)
      if (settled) return
      settled = true
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (killEscalationTimer) clearTimeout(killEscalationTimer)
      if (settled) return
      settled = true
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(stderr.trim() || stdout.trim() || `SSH exited with code ${code}`))
    })
    if (stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined)
      child.stdin.end(stdinText)
    }
  })
}

export async function ensureRemoteSidecar(remoteTarget, remotePort, remoteDir) {
  const safeTarget = assertValidSshTarget(remoteTarget)
  const port = assertValidPort(remotePort)
  const ensureB64 = Buffer.from(buildEnsureSidecarScript(port, remoteDir), 'utf8').toString('base64')
  await runSshCommand(safeTarget, `sh -c "printf %s ${ensureB64} | base64 -d | bash -l"`, { timeoutMs: 35_000 })
}

export async function importRemoteHandoff(remoteTarget, remotePort, targetDir, bundle) {
  const safeTarget = assertValidSshTarget(remoteTarget)
  const port = assertValidPort(remotePort)
  const importScriptB64 = Buffer.from(buildRemoteImportNodeScript(), 'utf8').toString('base64')
  const remoteImportCmd = `sh -c 'exec bash -lc "node -e \\"eval(Buffer.from(process.argv[1],process.argv[3]).toString())\\" ${importScriptB64} ${port} base64"'`
  const payload = JSON.stringify({ bundle, targetRepoRoot: targetDir })
  const { stdout } = await runSshCommand(safeTarget, remoteImportCmd, {
    stdinText: payload,
    timeoutMs: 45_000,
  })

  let result
  try {
    result = JSON.parse(stdout.trim())
  } catch {
    throw new Error(`Unexpected response from remote sidecar: ${stdout.trim()}`)
  }
  return result
}
