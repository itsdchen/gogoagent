#!/usr/bin/env node

import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const hostsDir = process.env.GOGOAGENT_STATE_DIR
  ? process.env.GOGOAGENT_STATE_DIR
  : path.join(os.homedir(), '.gogoagent')
const hostsFile = path.join(hostsDir, 'hosts.json')
const VALID_SSH_TARGET = /^[\w.@:-]+$/
const MAX_HOSTS = 32

function usage() {
  process.stdout.write(`Usage:
  ./remote_start.sh
      Connect to your saved remote host (picks automatically if one is saved,
      or prompts to pick/add one).

  ./remote_start.sh <user@host | saved-label> [options]
      Attach Electron here to a remote gogoagent sidecar over SSH.
      Auto-starts the remote sidecar by default if it is not already running.

Options:
  --remote-dir <path>    Remote gogoagent repo path (auto-detected if omitted)
  --port <port>          Remote sidecar port (default: 43111)
  --no-ensure-sidecar    Do not auto-start the remote sidecar if stopped
  --skip-build           Skip rebuilding the local frontend before attaching
  --save                 Save this host to ~/.gogoagent/hosts.json
  --list                 List saved remote hosts and exit
  --print-command        Print the resolved ./start.sh command without running
  -h, --help             Show this help

Examples:
  ./remote_start.sh
  ./remote_start.sh user@my-desktop
  ./remote_start.sh user@my-desktop --remote-dir ~/code/gogoagent
  ./remote_start.sh desktop
`)
}

function fail(message, code = 1) {
  process.stderr.write(`[gogoagent/remote] ${message}\n`)
  process.exit(code)
}

function isValidTarget(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 160
    && !value.startsWith('-')
    && VALID_SSH_TARGET.test(value)
}

function parsePort(raw) {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`Invalid port: ${raw} (expected 1-65535).`, 2)
  }
  return port
}

function cleanProfile(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 80) : ''
  const target = typeof raw.target === 'string' ? raw.target.trim() : ''
  if (!id || !isValidTarget(target)) return null
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 80) : target
  const parsedPort = typeof raw.port === 'number' ? raw.port : Number(raw.port ?? 43111)
  const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 43111
  const remoteDir = typeof raw.remoteDir === 'string' && raw.remoteDir.trim() && !/[\0\r\n]/.test(raw.remoteDir)
    ? raw.remoteDir.trim().slice(0, 512)
    : undefined
  return {
    id,
    label,
    target,
    port,
    remoteDir,
    ensureSidecar: raw.ensureSidecar !== false,
    lastOpenedAt: typeof raw.lastOpenedAt === 'string' ? raw.lastOpenedAt : undefined,
  }
}

async function loadProfiles() {
  try {
    const parsed = JSON.parse(await readFile(hostsFile, 'utf8'))
    if (!Array.isArray(parsed.profiles)) return []
    const out = []
    const seen = new Set()
    for (const raw of parsed.profiles) {
      const cleaned = cleanProfile(raw)
      if (!cleaned || seen.has(cleaned.id)) continue
      seen.add(cleaned.id)
      out.push(cleaned)
      if (out.length >= MAX_HOSTS) break
    }
    return out
  } catch {
    return []
  }
}

function sortByRecent(profiles) {
  return [...profiles].sort((a, b) => {
    const aTime = a.lastOpenedAt ? Date.parse(a.lastOpenedAt) : 0
    const bTime = b.lastOpenedAt ? Date.parse(b.lastOpenedAt) : 0
    return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0)
  })
}

async function writeProfiles(profiles) {
  await mkdir(hostsDir, { recursive: true, mode: 0o700 })
  const temporary = `${hostsFile}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify({ version: 1, profiles: profiles.slice(0, MAX_HOSTS) }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    })
    await rename(temporary, hostsFile)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

async function upsertProfile(entry, { touchOpened = false } = {}) {
  const profiles = await loadProfiles()
  const idx = entry.id
    ? profiles.findIndex((p) => p.id === entry.id)
    : profiles.findIndex((p) => p.target === entry.target && p.port === entry.port)
  const existing = idx >= 0 ? profiles[idx] : undefined
  const profile = {
    id: existing?.id ?? randomUUID(),
    label: (entry.label?.trim() || existing?.label || entry.target).slice(0, 80),
    target: entry.target,
    port: entry.port,
    remoteDir: entry.remoteDir ?? existing?.remoteDir,
    ensureSidecar: entry.ensureSidecar !== false,
    lastOpenedAt: touchOpened ? new Date().toISOString() : existing?.lastOpenedAt,
  }
  if (idx >= 0) profiles[idx] = profile
  else profiles.unshift(profile)
  await writeProfiles(profiles)
  return profile
}

function parseCliArgs(argv) {
  const options = {
    hostArg: '',
    port: undefined,
    remoteDir: undefined,
    ensureSidecar: undefined,
    skipBuild: false,
    save: false,
    list: false,
    printCommand: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      options.help = true
    } else if (arg === '--list') {
      options.list = true
    } else if (arg === '--ensure-sidecar') {
      options.ensureSidecar = true
    } else if (arg === '--no-ensure-sidecar') {
      options.ensureSidecar = false
    } else if (arg === '--skip-build') {
      options.skipBuild = true
    } else if (arg === '--save') {
      options.save = true
    } else if (arg === '--print-command') {
      options.printCommand = true
    } else if (arg === '--port') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) fail('--port requires a port number.', 2)
      options.port = parsePort(value)
      i += 1
    } else if (arg.startsWith('--port=')) {
      options.port = parsePort(arg.slice('--port='.length))
    } else if (arg === '--remote-dir') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) fail('--remote-dir requires a path.', 2)
      if (/[\0\r\n]/.test(value)) fail('Remote directory contains invalid characters.', 2)
      options.remoteDir = value.trim()
      i += 1
    } else if (arg.startsWith('--remote-dir=')) {
      const value = arg.slice('--remote-dir='.length).trim()
      if (!value || /[\0\r\n]/.test(value)) fail('Remote directory is empty or invalid.', 2)
      options.remoteDir = value
    } else if (arg.startsWith('-')) {
      fail(`Unknown option: ${arg}. Run ./remote_start.sh --help for usage.`, 2)
    } else if (!options.hostArg) {
      options.hostArg = arg.trim()
    } else {
      fail(`Unexpected extra argument: ${arg}. Run ./remote_start.sh --help for usage.`, 2)
    }
  }
  return options
}

function findMatchingProfile(profiles, query) {
  const lowered = query.toLowerCase()
  return profiles.find((p) => p.id === query)
    ?? profiles.find((p) => p.target === query)
    ?? profiles.find((p) => p.label.toLowerCase() === lowered)
    ?? null
}

async function promptForHost(sortedProfiles) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    if (sortedProfiles.length > 0) {
      process.stdout.write('\nSaved remote hosts:\n')
      sortedProfiles.forEach((profile, index) => {
        const suffix = [
          `${profile.target}:${profile.port}`,
          profile.remoteDir ? profile.remoteDir : null,
          index === 0 ? 'default' : null,
        ].filter(Boolean).join(' · ')
        process.stdout.write(`  ${index + 1}. ${profile.label} (${suffix})\n`)
      })
      process.stdout.write('\n')
      const answer = (await rl.question('Pick a host [1], or enter a new user@host: ')).trim()
      if (!answer) return { matched: sortedProfiles[0], createdNew: false }
      if (/^\d+$/.test(answer)) {
        const idx = Number(answer) - 1
        if (idx >= 0 && idx < sortedProfiles.length) {
          return { matched: sortedProfiles[idx], createdNew: false }
        }
        fail(`Selection out of range: ${answer}`, 2)
      }
      const matched = findMatchingProfile(sortedProfiles, answer)
      if (matched) return { matched, createdNew: false }
      if (!isValidTarget(answer)) {
        fail(`Invalid SSH host: "${answer}". Use user@host or an ~/.ssh/config alias.`, 2)
      }
      const label = (await rl.question(`Label for ${answer} (optional, press Enter to skip): `)).trim()
      const remoteDir = (await rl.question('Remote gogoagent repo path (optional, press Enter to auto-detect): ')).trim()
      return {
        matched: {
          label: label || answer,
          target: answer,
          port: 43111,
          remoteDir: remoteDir || undefined,
          ensureSidecar: true,
        },
        createdNew: true,
      }
    }

    process.stdout.write('No saved remote hosts yet. Let\'s set one up (saved to ~/.gogoagent/hosts.json):\n')
    const target = (await rl.question('SSH host (e.g. user@desktop or ~/.ssh/config alias): ')).trim()
    if (!isValidTarget(target)) {
      fail('Enter a valid SSH host or ~/.ssh/config alias (letters, digits, ., _, @, :, -).', 2)
    }
    const label = (await rl.question(`Friendly label (optional, default "${target}"): `)).trim()
    const remoteDir = (await rl.question('Remote gogoagent repo path (optional, press Enter to auto-detect): ')).trim()
    return {
      matched: {
        label: label || target,
        target,
        port: 43111,
        remoteDir: remoteDir || undefined,
        ensureSidecar: true,
      },
      createdNew: true,
    }
  } finally {
    rl.close()
  }
}

function shellQuote(value) {
  return /^[A-Za-z0-9_./:@~=-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2))
  if (options.help) {
    usage()
    return
  }

  const profiles = await loadProfiles()
  const sortedProfiles = sortByRecent(profiles)

  if (options.list) {
    if (!sortedProfiles.length) {
      process.stdout.write('No saved remote hosts in ~/.gogoagent/hosts.json.\n')
      return
    }
    for (const profile of sortedProfiles) {
      const dirPart = profile.remoteDir ? ` --remote-dir ${shellQuote(profile.remoteDir)}` : ''
      const portPart = profile.port !== 43111 ? ` --port ${profile.port}` : ''
      const ensurePart = profile.ensureSidecar === false ? ' --no-ensure-sidecar' : ''
      process.stdout.write(`${profile.label}\t${profile.target}:${profile.port}\t./remote_start.sh ${shellQuote(profile.target)}${portPart}${dirPart}${ensurePart}\n`)
    }
    return
  }

  let resolved
  let shouldSave = options.save

  if (options.hostArg) {
    const matched = findMatchingProfile(sortedProfiles, options.hostArg)
    if (matched) {
      resolved = {
        id: matched.id,
        label: matched.label,
        target: matched.target,
        port: options.port ?? matched.port,
        remoteDir: options.remoteDir ?? matched.remoteDir,
        ensureSidecar: options.ensureSidecar ?? (matched.ensureSidecar !== false),
      }
    } else {
      if (!isValidTarget(options.hostArg)) {
        fail(`Invalid SSH host or unknown saved label: "${options.hostArg}".`, 2)
      }
      resolved = {
        label: options.hostArg,
        target: options.hostArg,
        port: options.port ?? 43111,
        remoteDir: options.remoteDir,
        ensureSidecar: options.ensureSidecar ?? true,
      }
    }
  } else if (sortedProfiles.length === 1) {
    const only = sortedProfiles[0]
    resolved = {
      id: only.id,
      label: only.label,
      target: only.target,
      port: options.port ?? only.port,
      remoteDir: options.remoteDir ?? only.remoteDir,
      ensureSidecar: options.ensureSidecar ?? (only.ensureSidecar !== false),
    }
    process.stdout.write(`[gogoagent/remote] Connecting to saved host "${resolved.label}" (${resolved.target})...\n`)
  } else if (process.stdin.isTTY && process.stdout.isTTY) {
    const picked = await promptForHost(sortedProfiles)
    resolved = {
      id: picked.matched.id,
      label: picked.matched.label,
      target: picked.matched.target,
      port: options.port ?? picked.matched.port,
      remoteDir: options.remoteDir ?? picked.matched.remoteDir,
      ensureSidecar: options.ensureSidecar ?? (picked.matched.ensureSidecar !== false),
    }
    if (picked.createdNew) shouldSave = true
  } else if (sortedProfiles.length > 0) {
    const recent = sortedProfiles[0]
    resolved = {
      id: recent.id,
      label: recent.label,
      target: recent.target,
      port: options.port ?? recent.port,
      remoteDir: options.remoteDir ?? recent.remoteDir,
      ensureSidecar: options.ensureSidecar ?? (recent.ensureSidecar !== false),
    }
    process.stdout.write(`[gogoagent/remote] Connecting to most recent saved host "${resolved.label}" (${resolved.target})...\n`)
  } else {
    usage()
    fail('No saved remote hosts found. Pass <user@host> or run interactively in a terminal.', 2)
  }

  const startArgs = ['--remote', resolved.target]
  if (resolved.ensureSidecar) startArgs.push('--ensure-sidecar')
  if (resolved.port !== 43111) startArgs.push('--port', String(resolved.port))
  if (resolved.remoteDir) startArgs.push('--remote-dir', resolved.remoteDir)
  if (options.skipBuild) startArgs.push('--skip-build')

  if (options.printCommand) {
    process.stdout.write(`./start.sh ${startArgs.map(shellQuote).join(' ')}\n`)
    return
  }

  if (shouldSave || resolved.id) {
    try {
      await upsertProfile(resolved, { touchOpened: true })
    } catch (error) {
      process.stderr.write(`[gogoagent/remote] warning: could not update saved hosts: ${error.message}\n`)
    }
  }

  const startScript = path.join(repoRoot, 'start.sh')
  const child = spawn(startScript, startArgs, {
    cwd: repoRoot,
    env: process.env,
    stdio: 'inherit',
  })

  const forwardSignal = (signal) => {
    if (child.exitCode === null) child.kill(signal)
  }
  process.on('SIGINT', () => forwardSignal('SIGINT'))
  process.on('SIGTERM', () => forwardSignal('SIGTERM'))

  child.once('error', (error) => {
    fail(`Could not run ${startScript}: ${error.message}`)
  })
  child.once('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal)
      return
    }
    process.exit(code ?? 0)
  })
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error))
})
