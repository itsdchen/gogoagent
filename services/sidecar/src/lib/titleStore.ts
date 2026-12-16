import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const STATE_DIR =
  process.env.GOGOAGENT_STATE_DIR ?? path.join(os.homedir(), '.gogoagent', 'state')
const STORE_FILE = path.join(STATE_DIR, 'title-overrides.json')
const LEGACY_STORE_FILE = path.join(
  process.env.GOGOAGENT_CACHE_DIR ?? path.join(os.homedir(), '.cache', 'gogoagent'),
  'title-overrides.json',
)
const MAX_TITLE_ENTRIES = 2000
const MAX_TITLE_LENGTH = 240
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

interface StoreFile {
  version: string
  sessions: Record<string, string>
  projects: Record<string, string>
}

let memory: StoreFile | null = null
let loadPromise: Promise<StoreFile> | null = null
let persistQueue = Promise.resolve()

function sanitizeRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = Object.create(null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  let count = 0
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key) || !key.trim() || key.length > 256) continue
    if (typeof value !== 'string' || !value.trim()) continue
    out[key] = value.trim().slice(0, MAX_TITLE_LENGTH)
    count += 1
    if (count >= MAX_TITLE_ENTRIES) break
  }
  return out
}

async function load(): Promise<StoreFile> {
  if (memory) return memory
  if (loadPromise) return loadPromise
  loadPromise = (async () => {
    let migratedFromCache = false
    try {
      let text: string
      try {
        text = await readFile(STORE_FILE, 'utf8')
      } catch {
        text = await readFile(LEGACY_STORE_FILE, 'utf8')
        migratedFromCache = true
      }
      const parsed = JSON.parse(text) as Partial<StoreFile>
      memory = {
        version: typeof parsed.version === 'string' ? parsed.version : '1',
        sessions: sanitizeRecord(parsed.sessions),
        projects: sanitizeRecord(parsed.projects),
      }
      if (migratedFromCache) await persist().catch(() => undefined)
      return memory
    } catch {
      memory = { version: '1', sessions: Object.create(null), projects: Object.create(null) }
      return memory
    } finally {
      loadPromise = null
    }
  })()
  return loadPromise
}

async function persist() {
  if (!memory) return
  const payload = JSON.stringify(memory, null, 2)
  const operation = persistQueue.then(async () => {
    await mkdir(STATE_DIR, { recursive: true, mode: 0o700 })
    const tmp = `${STORE_FILE}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, STORE_FILE)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
  })
  persistQueue = operation.catch(() => undefined)
  await operation
}

export async function getAllOverrides(): Promise<{
  sessions: Record<string, string>
  projects: Record<string, string>
}> {
  const store = await load()
  return { sessions: { ...store.sessions }, projects: { ...store.projects } }
}

function assertValidKey(key: string, label: string) {
  if (!key || !key.trim() || key.length > 256 || FORBIDDEN_KEYS.has(key)) {
    throw new Error(`Invalid ${label} id`)
  }
}

export async function setSessionTitle(sessionId: string, title: string | null): Promise<void> {
  assertValidKey(sessionId, 'session')
  const store = await load()
  const trimmed = title?.trim().slice(0, MAX_TITLE_LENGTH)
  if (trimmed) {
    if (!(sessionId in store.sessions) && Object.keys(store.sessions).length >= MAX_TITLE_ENTRIES) {
      throw new Error('Title override limit reached')
    }
    store.sessions[sessionId] = trimmed
  } else {
    delete store.sessions[sessionId]
  }
  await persist()
}

export async function setProjectTitle(projectId: string, title: string | null): Promise<void> {
  assertValidKey(projectId, 'project')
  const store = await load()
  const trimmed = title?.trim().slice(0, MAX_TITLE_LENGTH)
  if (trimmed) {
    if (!(projectId in store.projects) && Object.keys(store.projects).length >= MAX_TITLE_ENTRIES) {
      throw new Error('Title override limit reached')
    }
    store.projects[projectId] = trimmed
  } else {
    delete store.projects[projectId]
  }
  await persist()
}
