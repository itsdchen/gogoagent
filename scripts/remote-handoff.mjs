#!/usr/bin/env node

import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline/promises'

const VALID_SSH_TARGET = /^[\w.@:-]+$/
const hostsDir = process.env.GOGOAGENT_STATE_DIR
  ? process.env.GOGOAGENT_STATE_DIR
  : path.join(os.homedir(), '.gogoagent')
const hostsFile = path.join(hostsDir, 'hosts.json')

function usage() {
  process.stdout.write(`Usage:
  ./remote_copy.sh [options]
  ./remote_copy.sh --workstream <id> --host <user@host | saved-label> --target-dir <remote-repo-path> [options]

Copies a local workstream (Overview doc, state, scratchpad notes, Files to read,
linked AGY docs, readable previous transcripts/terminal logs, and optional
uncommitted git patch) to a remote gogoagent sidecar over SSH.

Options:
  --workstream <id>       Local workstream ID (prompts interactively if omitted)
  --host <target|label>   SSH host or saved host label from ~/.gogoagent/hosts.json
  --target-dir <path>     Target repository directory on the remote host
  --port <port>           Remote sidecar port (default: 43111 or saved host port)
  --remote-dir <path>     Remote gogoagent repo path for --ensure-sidecar
  --local-port <port>     Local sidecar port (default: GOGOAGENT_PORT or 43111)
  --include-patch         Include uncommitted local git diff as uncommitted.patch
  --no-ensure-sidecar     Do not auto-start the remote sidecar if stopped
  --json                  Print only the JSON import result on stdout
  -h, --help              Show this help
`)
}

function fail(message, code = 1) {
  process.stderr.write(`[gogoagent/handoff] ${message}\n`)
  process.exit(code)
}

function parsePort(raw, label) {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`Invalid ${label}: ${raw} (expected 1-65535).`, 2)
  }
  return port
}

function parseArgs(argv) {
  const options = {
    workstreamId: '',
    host: '',
    targetDir: '',
    port: undefined,
    remoteDir: undefined,
    localPort: parsePort(process.env.GOGOAGENT_PORT ?? '43111', 'local port'),
    includePatch: false,
    ensureSidecar: undefined,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      options.help = true
    } else if (arg === '--workstream') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) fail('--workstream requires a workstream ID.', 2)
      options.workstreamId = value.trim()
      i += 1
    } else if (arg === '--host') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) fail('--host requires an SSH target or saved label.', 2)
      options.host = value.trim()
      i += 1
    } else if (arg === '--target-dir') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) fail('--target-dir requires a directory path.', 2)
      options.targetDir = value.trim()
      i += 1
    } else if (arg === '--port') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) fail('--port requires a port number.', 2)
      options.port = parsePort(value, 'remote port')
      i += 1
    } else if (arg === '--local-port') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) fail('--local-port requires a port number.', 2)
      options.localPort = parsePort(value, 'local port')
      i += 1
    } else if (arg === '--remote-dir') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) fail('--remote-dir requires a path.', 2)
      if (/[\0\r\n]/.test(value)) fail('Remote directory contains invalid characters.', 2)
      options.remoteDir = value.trim()
      i += 1
    } else if (arg === '--include-patch') {
      options.includePatch = true
    } else if (arg === '--ensure-sidecar') {
      options.ensureSidecar = true
    } else if (arg === '--no-ensure-sidecar') {
      options.ensureSidecar = false
    } else if (arg === '--json') {
      options.json = true
    } else if (arg.startsWith('-')) {
      fail(`Unknown option: ${arg}`, 2)
    } else if (!options.workstreamId) {
      options.workstreamId = arg.trim()
    } else if (!options.host) {
      options.host = arg.trim()
    } else {
      fail(`Unexpected extra argument: ${arg}`, 2)
    }
  }
  return options
}

async function loadSavedProfiles() {
  try {
    const parsed = JSON.parse(await readFile(hostsFile, 'utf8'))
    return Array.isArray(parsed.profiles) ? parsed.profiles : []
  } catch {
    return []
  }
}

function compactHome(targetPath) {
  const home = os.homedir()
  if (!home) return targetPath
  const normalized = home.endsWith(path.sep) ? home.slice(0, -1) : home
  if (targetPath === normalized) return '~'
  if (targetPath.startsWith(`${normalized}${path.sep}`)) {
    return `~/${targetPath.slice(normalized.length + 1)}`
  }
  return targetPath
}

async function localSidecarRequest(localPort, routePath, init = {}) {
  const tokenFile = process.env.GOGOAGENT_AUTH_TOKEN_FILE
    ?? path.join(os.homedir(), '.gogoagent', `sidecar-${localPort}.token`)
  const token = (await readFile(tokenFile, 'utf8')).trim()
  if (!token) throw new Error(`Local sidecar auth token is empty: ${tokenFile}`)
  const response = await fetch(`http://127.0.0.1:${localPort}${routePath}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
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
  const escapedDir = remoteDir ? `'${remoteDir.replace(/'/g, `'\\''`)}'` : `''`
  return [
    'set -e',
    `PORT=${remotePort}`,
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
    '  tmux kill-session -t "gogoagent-sidecar-${PORT}" >/dev/null 2>&1 || true',
    '  tmux new-session -d -s "gogoagent-sidecar-${PORT}" "GOGOAGENT_PORT=${PORT} corepack pnpm --filter @gogoagent/sidecar start"',
    'else',
    '  mkdir -p -m 700 "$HOME/.gogoagent"',
    '  (umask 077 && GOGOAGENT_PORT="${PORT}" nohup corepack pnpm --filter @gogoagent/sidecar start >"$HOME/.gogoagent/sidecar-${PORT}.log" 2>&1 </dev/null &)',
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

function runSshCommand(target, remoteCommand, { stdinText, timeoutMs = 45_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=15',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      target,
      remoteCommand,
    ], {
      stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      reject(new Error(`SSH command timed out after ${Math.round(timeoutMs / 1000)}s.`))
    }, timeoutMs)

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.once('error', (error) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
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

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    usage()
    return
  }

  const profiles = await loadSavedProfiles()
  let workstreamId = options.workstreamId
  let hostInput = options.host
  let targetDir = options.targetDir
  let includePatch = options.includePatch

  let selectedWorkstream = null
  if (!workstreamId || !targetDir) {
    const snapshot = await localSidecarRequest(options.localPort, '/snapshot')
    const workstreams = (snapshot.workstreams ?? []).filter((ws) => !ws.archivedAt && !ws.draft)
    if (workstreamId) {
      selectedWorkstream = workstreams.find((ws) => ws.id === workstreamId)
        ?? (snapshot.workstreams ?? []).find((ws) => ws.id === workstreamId)
      if (!selectedWorkstream) fail(`Workstream not found on local sidecar: ${workstreamId}`)
    } else if (process.stdin.isTTY && process.stdout.isTTY) {
      if (!workstreams.length) fail('No active local workstreams found.')
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
      try {
        const shown = workstreams.slice(0, 15)
        process.stdout.write('\nLocal workstreams:\n')
        shown.forEach((ws, idx) => {
          process.stdout.write(`  ${idx + 1}. ${ws.name} (${compactHome(ws.repoRoot)})\n`)
        })
        const wsAnswer = (await rl.question('\nPick a workstream [1]: ')).trim()
        const wsIdx = wsAnswer ? Number(wsAnswer) - 1 : 0
        if (!Number.isInteger(wsIdx) || wsIdx < 0 || wsIdx >= shown.length) {
          fail(`Invalid selection: ${wsAnswer}`, 2)
        }
        selectedWorkstream = shown[wsIdx]
        workstreamId = selectedWorkstream.id

        if (!hostInput) {
          if (profiles.length > 0) {
            process.stdout.write('\nSaved remote hosts:\n')
            profiles.forEach((p, idx) => {
              process.stdout.write(`  ${idx + 1}. ${p.label} (${p.target}:${p.port})\n`)
            })
            const hostAnswer = (await rl.question('\nPick a remote host [1], or enter user@host: ')).trim()
            if (!hostAnswer) hostInput = profiles[0].id
            else if (/^\d+$/.test(hostAnswer) && Number(hostAnswer) >= 1 && Number(hostAnswer) <= profiles.length) {
              hostInput = profiles[Number(hostAnswer) - 1].id
            } else {
              hostInput = hostAnswer
            }
          } else {
            hostInput = (await rl.question('\nRemote SSH host (e.g. user@desktop): ')).trim()
          }
        }

        if (!targetDir) {
          const suggested = compactHome(selectedWorkstream.repoRoot)
          const dirAnswer = (await rl.question(`Remote repo directory [${suggested}]: `)).trim()
          targetDir = dirAnswer || suggested
        }

        if (!includePatch) {
          const patchAnswer = (await rl.question('Include uncommitted git diff as uncommitted.patch? [y/N]: ')).trim().toLowerCase()
          includePatch = patchAnswer === 'y' || patchAnswer === 'yes'
        }
      } finally {
        rl.close()
      }
    } else {
      fail('Pass --workstream, --host, and --target-dir when running non-interactively.', 2)
    }
  }

  if (!hostInput) fail('Remote host is required (--host user@host or saved label).', 2)
  const loweredHost = hostInput.toLowerCase()
  const matchedProfile = profiles.find((p) => p.id === hostInput)
    ?? profiles.find((p) => p.target === hostInput)
    ?? profiles.find((p) => (p.label ?? '').toLowerCase() === loweredHost)
    ?? null

  const remoteTarget = matchedProfile ? matchedProfile.target : hostInput
  if (!remoteTarget || remoteTarget.startsWith('-') || remoteTarget.length > 160 || !VALID_SSH_TARGET.test(remoteTarget)) {
    fail(`Invalid SSH host: ${remoteTarget}`, 2)
  }
  const remotePort = options.port ?? matchedProfile?.port ?? 43111
  const remoteDir = options.remoteDir ?? matchedProfile?.remoteDir
  const ensureSidecar = options.ensureSidecar ?? (matchedProfile ? matchedProfile.ensureSidecar !== false : true)

  if (!targetDir && selectedWorkstream) {
    targetDir = compactHome(selectedWorkstream.repoRoot)
  }
  if (!targetDir) fail('Remote target repository directory is required (--target-dir PATH).', 2)

  if (!options.json) {
    process.stderr.write(`[gogoagent/handoff] Exporting workstream ${workstreamId} from local sidecar...\n`)
  }
  const bundle = await localSidecarRequest(
    options.localPort,
    `/workstreams/${encodeURIComponent(workstreamId)}/export-handoff`,
    { method: 'POST', body: { includeUncommittedPatch: includePatch } },
  )

  if (ensureSidecar) {
    if (!options.json) {
      process.stderr.write(`[gogoagent/handoff] Checking remote sidecar on ${remoteTarget}:${remotePort}...\n`)
    }
    const ensureB64 = Buffer.from(buildEnsureSidecarScript(remotePort, remoteDir), 'utf8').toString('base64')
    await runSshCommand(remoteTarget, `sh -c "printf %s ${ensureB64} | base64 -d | bash -l"`, { timeoutMs: 35_000 })
  }

  if (!options.json) {
    process.stderr.write(`[gogoagent/handoff] Sending "${bundle.workstream.name}" (${bundle.files.length} files) to ${remoteTarget}...\n`)
  }
  const importScriptB64 = Buffer.from(buildRemoteImportNodeScript(), 'utf8').toString('base64')
  const remoteImportCmd = `sh -c 'exec bash -lc "node -e \\"eval(Buffer.from(process.argv[1],process.argv[3]).toString())\\" ${importScriptB64} ${remotePort} base64"'`
  const payload = JSON.stringify({ bundle, targetRepoRoot: targetDir })
  const { stdout } = await runSshCommand(remoteTarget, remoteImportCmd, {
    stdinText: payload,
    timeoutMs: 45_000,
  })

  let result
  try {
    result = JSON.parse(stdout.trim())
  } catch {
    throw new Error(`Unexpected response from remote sidecar: ${stdout.trim()}`)
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } else {
    process.stdout.write(`Copied "${result.name}" to ${remoteTarget}\n`)
    process.stdout.write(`  Workstream ID: ${result.workstreamId}\n`)
    process.stdout.write(`  Target repo:   ${result.targetRepoRoot}\n`)
    process.stdout.write(`  Handoff index: ${result.handoffIndexPath}\n`)
    process.stdout.write(`  Files written: ${result.filesWritten}${result.hasUncommittedPatch ? ' (includes uncommitted.patch)' : ''}\n`)
    process.stdout.write(`\nOpen it with: ./remote_start.sh ${remoteTarget}\n`)
  }
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error))
})
