import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { HostSessionInfo, RemoteHostProfile } from '@gogoagent/shared'

const hostsDir = process.env.GOGOAGENT_STATE_DIR
  ? process.env.GOGOAGENT_STATE_DIR
  : path.join(os.homedir(), '.gogoagent')
const hostsFile = path.join(hostsDir, 'hosts.json')
const MAX_HOSTS = 32
const VALID_SSH_TARGET = /^[\w.@:-]+$/
let hostWrites: Promise<void> = Promise.resolve()

function cleanProfile(raw: unknown): RemoteHostProfile | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim().slice(0, 80) : ''
  const target = typeof value.target === 'string' ? value.target.trim() : ''
  if (!id || !target || target.startsWith('-') || target.length > 160 || !VALID_SSH_TARGET.test(target)) return null
  const label = typeof value.label === 'string' && value.label.trim() ? value.label.trim().slice(0, 80) : target
  const parsedPort = typeof value.port === 'number' ? value.port : Number(value.port ?? 43111)
  const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 43111
  const remoteDir = typeof value.remoteDir === 'string' && value.remoteDir.trim() && !/[\0\r\n]/.test(value.remoteDir)
    ? value.remoteDir.trim().slice(0, 512)
    : undefined
  return {
    id,
    label,
    target,
    port,
    remoteDir,
    ensureSidecar: value.ensureSidecar !== false,
    lastOpenedAt: typeof value.lastOpenedAt === 'string' ? value.lastOpenedAt : undefined,
  }
}

export async function listRemoteHostProfiles(): Promise<RemoteHostProfile[]> {
  try {
    const parsed = JSON.parse(await readFile(hostsFile, 'utf8')) as { profiles?: unknown[] }
    if (!Array.isArray(parsed.profiles)) return []
    const out: RemoteHostProfile[] = []
    const seen = new Set<string>()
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

async function writeProfiles(profiles: RemoteHostProfile[]) {
  await mkdir(hostsDir, { recursive: true, mode: 0o700 })
  const temporary = `${hostsFile}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify({ version: 1, profiles }, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, hostsFile)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

function enqueueHostMutation<T>(fn: () => Promise<T>): Promise<T> {
  const op = hostWrites.then(fn)
  hostWrites = op.then(() => undefined, () => undefined)
  return op
}

export async function saveRemoteHostProfile(input: {
  id?: string
  label?: string
  target: string
  port?: number
  remoteDir?: string
  ensureSidecar?: boolean
}): Promise<RemoteHostProfile> {
  const target = typeof input.target === 'string' ? input.target.trim() : ''
  if (!target || target.startsWith('-') || target.length > 160 || !VALID_SSH_TARGET.test(target)) {
    throw new Error('Enter a valid SSH host or ~/.ssh/config alias (letters, digits, ., _, @, :, -).')
  }
  const port = input.port === undefined ? 43111 : Number(input.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Port must be a number from 1 to 65535.')
  }
  const remoteDir = typeof input.remoteDir === 'string' && input.remoteDir.trim()
    ? input.remoteDir.trim().slice(0, 512)
    : undefined
  if (remoteDir && /[\0\r\n]/.test(remoteDir)) {
    throw new Error('Remote gogoagent directory contains invalid characters.')
  }
  return enqueueHostMutation(async () => {
    const profiles = await listRemoteHostProfiles()
    const existingIndex = input.id
      ? profiles.findIndex((entry) => entry.id === input.id)
      : profiles.findIndex((entry) => entry.target === target && entry.port === port)
    const existing = existingIndex >= 0 ? profiles[existingIndex] : undefined
    const profile: RemoteHostProfile = {
      id: existing?.id ?? randomUUID(),
      label: (typeof input.label === 'string' && input.label.trim() ? input.label.trim() : target).slice(0, 80),
      target,
      port,
      remoteDir,
      ensureSidecar: input.ensureSidecar !== false,
      lastOpenedAt: existing?.lastOpenedAt,
    }
    if (existingIndex >= 0) profiles[existingIndex] = profile
    else profiles.unshift(profile)
    await writeProfiles(profiles.slice(0, MAX_HOSTS))
    return profile
  })
}

export async function removeRemoteHostProfile(id: string): Promise<void> {
  await enqueueHostMutation(async () => {
    const profiles = await listRemoteHostProfiles()
    const next = profiles.filter((entry) => entry.id !== id)
    if (next.length !== profiles.length) await writeProfiles(next)
  })
}

export async function markRemoteHostOpened(id: string): Promise<void> {
  await enqueueHostMutation(async () => {
    const profiles = await listRemoteHostProfiles()
    const entry = profiles.find((item) => item.id === id)
    if (!entry) return
    entry.lastOpenedAt = new Date().toISOString()
    await writeProfiles(profiles)
  })
}

function compactHomePath(targetPath: string): string {
  const home = os.homedir()
  if (!home) return targetPath
  const normalizedHome = home.endsWith(path.sep) ? home.slice(0, -1) : home
  if (targetPath === normalizedHome) return '~'
  if (targetPath.startsWith(`${normalizedHome}${path.sep}`)) {
    return `~/${targetPath.slice(normalizedHome.length + 1)}`
  }
  return targetPath
}

function buildLocalConnectHint(repoRoot: string | undefined, port: number) {
  let username = ''
  try {
    username = os.userInfo().username
  } catch {
    username = process.env.USER || process.env.USERNAME || ''
  }
  const hostname = os.hostname().trim() || 'your-desktop'
  const sshTarget = username ? `${username}@${hostname}` : hostname
  const repoPath = repoRoot ? compactHomePath(repoRoot) : '~/gogoagent'
  return { sshTarget, repoPath, port }
}

export async function getCurrentHostSessionInfo(repoRoot?: string): Promise<HostSessionInfo> {
  const profiles = await listRemoteHostProfiles()
  const isRemote = process.env.GOGOAGENT_REMOTE_ATTACH === '1'
  const target = isRemote ? process.env.GOGOAGENT_REMOTE_TARGET?.trim() : undefined
  const port = isRemote
    ? Number(process.env.GOGOAGENT_REMOTE_PORT ?? 43111)
    : Number(process.env.GOGOAGENT_PORT ?? 43111)
  const resolvedPort = Number.isInteger(port) && port > 0 ? port : 43111
  const localPortRaw = Number(
    isRemote
      ? (process.env.GOGOAGENT_LOCAL_PORT ?? 43111)
      : (process.env.GOGOAGENT_PORT ?? 43111),
  )
  const localPort = Number.isInteger(localPortRaw) && localPortRaw > 0 ? localPortRaw : 43111
  const matchedProfile = target ? profiles.find((entry) => entry.target === target && entry.port === resolvedPort) : undefined
  return {
    mode: isRemote ? 'remote' : 'local',
    label: isRemote ? (matchedProfile?.label || target || 'Remote host') : 'Local',
    target,
    port: resolvedPort,
    profiles,
    localConnectHint: buildLocalConnectHint(repoRoot, localPort),
  }
}
