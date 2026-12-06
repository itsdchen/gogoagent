import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { WorkspaceUiState, WorkspaceUiStatePatch } from '@gogoagent/shared'

const directory = process.env.GOGOAGENT_STATE_DIR ?? path.join(os.homedir(), '.gogoagent', 'state')
const file = path.join(directory, 'workspace-ui-state.json')

const MAX_PINNED = 200
const MAX_MAP_ENTRIES = 500
const MAX_SCRATCHPAD_CHARS = 100_000
const MAX_READING_FILES_PER_WORKSTREAM = 30
const MAX_READING_FILE_PATH_CHARS = 2048
const MAX_STATUS_NOTE_CHARS = 2000
const MAX_WORKSTREAM_ID_CHARS = 240
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

let state: WorkspaceUiState | null = null
let loadPromise: Promise<WorkspaceUiState> | null = null
let writes = Promise.resolve()

function emptyState(): WorkspaceUiState {
  return {
    version: 1,
    pinnedWorkstreamIds: [],
    scratchpadByWorkstream: {},
    readingFilesByWorkstream: {},
    statusNotesByWorkstream: {},
  }
}

function cleanId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_WORKSTREAM_ID_CHARS || FORBIDDEN_KEYS.has(trimmed)) return null
  return trimmed
}

function cleanPinned(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    const id = cleanId(item)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= MAX_PINNED) break
  }
  return out
}

function cleanStringMap(value: unknown, maxChars: number): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  let count = 0
  for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
    if (count >= MAX_MAP_ENTRIES) break
    const key = cleanId(rawKey)
    if (!key || typeof rawVal !== 'string') continue
    const normalized = rawVal.replace(/\r\n?/g, '\n').slice(0, maxChars)
    if (!normalized.trim()) continue
    out[key] = normalized
    count += 1
  }
  return out
}

function cleanReadingPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.length > MAX_READING_FILE_PATH_CHARS || trimmed.includes('\0') || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= MAX_READING_FILES_PER_WORKSTREAM) break
  }
  return out
}

function cleanReadingMap(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, string[]> = {}
  let count = 0
  for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
    if (count >= MAX_MAP_ENTRIES) break
    const key = cleanId(rawKey)
    if (!key) continue
    const paths = cleanReadingPaths(rawVal)
    if (!paths.length) continue
    out[key] = paths
    count += 1
  }
  return out
}

function cloneState(current: WorkspaceUiState): WorkspaceUiState {
  const scratchpadByWorkstream: Record<string, string> = {}
  for (const [id, text] of Object.entries(current.scratchpadByWorkstream)) scratchpadByWorkstream[id] = text
  const readingFilesByWorkstream: Record<string, string[]> = {}
  for (const [id, paths] of Object.entries(current.readingFilesByWorkstream)) readingFilesByWorkstream[id] = [...paths]
  const statusNotesByWorkstream: Record<string, string> = {}
  for (const [id, note] of Object.entries(current.statusNotesByWorkstream)) statusNotesByWorkstream[id] = note
  return {
    version: 1,
    updatedAt: current.updatedAt,
    pinnedWorkstreamIds: [...current.pinnedWorkstreamIds],
    scratchpadByWorkstream,
    readingFilesByWorkstream,
    statusNotesByWorkstream,
  }
}

function setLruEntry<T>(map: Record<string, T>, id: string, value: T) {
  if (Object.hasOwn(map, id)) delete map[id]
  map[id] = value
}

function trimMap<T>(map: Record<string, T>, pinned: Set<string>) {
  const keys = Object.keys(map)
  if (keys.length <= MAX_MAP_ENTRIES) return
  let overflow = keys.length - MAX_MAP_ENTRIES
  // Evict oldest unpinned entries first.
  for (const key of keys) {
    if (overflow <= 0) break
    if (pinned.has(key)) continue
    delete map[key]
    overflow -= 1
  }
  if (overflow > 0) {
    for (const key of Object.keys(map).slice(0, overflow)) delete map[key]
  }
}

async function persist(next: WorkspaceUiState) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

async function load(): Promise<WorkspaceUiState> {
  if (state) return state
  if (loadPromise) return loadPromise
  loadPromise = (async () => {
    let raw: string
    try {
      raw = await readFile(file, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        state = emptyState()
        return state
      }
      throw error
    }
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new SyntaxError('Workspace UI state root must be a JSON object')
      }
      const record = parsed as Partial<WorkspaceUiState>
      state = {
        version: 1,
        updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : undefined,
        pinnedWorkstreamIds: cleanPinned(record.pinnedWorkstreamIds),
        scratchpadByWorkstream: cleanStringMap(record.scratchpadByWorkstream, MAX_SCRATCHPAD_CHARS),
        readingFilesByWorkstream: cleanReadingMap(record.readingFilesByWorkstream),
        statusNotesByWorkstream: cleanStringMap(record.statusNotesByWorkstream, MAX_STATUS_NOTE_CHARS),
      }
      return state
    } catch (error) {
      console.error(`[gogoagent/sidecar] corrupt ${file}, backing up and resetting: ${error instanceof Error ? error.message : String(error)}`)
      await copyFile(file, `${file}.corrupt.${Date.now()}`).catch(() => undefined)
      state = emptyState()
      return state
    }
  })().finally(() => {
    loadPromise = null
  })
  return loadPromise
}

export async function getWorkspaceUiState(): Promise<WorkspaceUiState> {
  return cloneState(await load())
}

export async function patchWorkspaceUiState(patch: WorkspaceUiStatePatch): Promise<WorkspaceUiState> {
  let result: WorkspaceUiState | null = null
  const operation = writes.then(async () => {
    const current = await load()
    const next = cloneState(current)
    let changed = false

    // Non-destructive one-time migration: only fills missing entries up to MAX_MAP_ENTRIES
    // so migrated entries can never evict existing sidecar state.
    if (patch.migrate && typeof patch.migrate === 'object') {
      if (next.pinnedWorkstreamIds.length === 0 && Array.isArray(patch.migrate.pinnedWorkstreamIds)) {
        const cleaned = cleanPinned(patch.migrate.pinnedWorkstreamIds)
        if (cleaned.length > 0) {
          next.pinnedWorkstreamIds = cleaned
          changed = true
        }
      }
      if (patch.migrate.scratchpadByWorkstream) {
        let count = Object.keys(next.scratchpadByWorkstream).length
        for (const [id, text] of Object.entries(cleanStringMap(patch.migrate.scratchpadByWorkstream, MAX_SCRATCHPAD_CHARS))) {
          if (count >= MAX_MAP_ENTRIES) break
          if (!Object.hasOwn(next.scratchpadByWorkstream, id)) {
            next.scratchpadByWorkstream[id] = text
            count += 1
            changed = true
          }
        }
      }
      if (patch.migrate.readingFilesByWorkstream) {
        let count = Object.keys(next.readingFilesByWorkstream).length
        for (const [id, paths] of Object.entries(cleanReadingMap(patch.migrate.readingFilesByWorkstream))) {
          if (count >= MAX_MAP_ENTRIES) break
          if (!Object.hasOwn(next.readingFilesByWorkstream, id)) {
            next.readingFilesByWorkstream[id] = paths
            count += 1
            changed = true
          }
        }
      }
      if (patch.migrate.statusNotesByWorkstream) {
        let count = Object.keys(next.statusNotesByWorkstream).length
        for (const [id, note] of Object.entries(cleanStringMap(patch.migrate.statusNotesByWorkstream, MAX_STATUS_NOTE_CHARS))) {
          if (count >= MAX_MAP_ENTRIES) break
          if (!Object.hasOwn(next.statusNotesByWorkstream, id)) {
            next.statusNotesByWorkstream[id] = note
            count += 1
            changed = true
          }
        }
      }
    }

    if (Array.isArray(patch.pinnedWorkstreamIds)) {
      next.pinnedWorkstreamIds = cleanPinned(patch.pinnedWorkstreamIds)
      changed = true
    }

    if (patch.scratchpad && typeof patch.scratchpad === 'object') {
      const id = cleanId(patch.scratchpad.workstreamId)
      if (id && typeof patch.scratchpad.text === 'string') {
        const text = patch.scratchpad.text.replace(/\r\n?/g, '\n').slice(0, MAX_SCRATCHPAD_CHARS)
        if (text.trim()) setLruEntry(next.scratchpadByWorkstream, id, text)
        else delete next.scratchpadByWorkstream[id]
        changed = true
      }
    }

    if (patch.readingFiles && typeof patch.readingFiles === 'object') {
      const id = cleanId(patch.readingFiles.workstreamId)
      if (id && Array.isArray(patch.readingFiles.paths)) {
        const paths = cleanReadingPaths(patch.readingFiles.paths)
        if (paths.length) setLruEntry(next.readingFilesByWorkstream, id, paths)
        else delete next.readingFilesByWorkstream[id]
        changed = true
      }
    }

    if (patch.statusNote && typeof patch.statusNote === 'object') {
      const id = cleanId(patch.statusNote.workstreamId)
      if (id && typeof patch.statusNote.note === 'string') {
        const note = patch.statusNote.note.replace(/\r\n?/g, '\n').trim().slice(0, MAX_STATUS_NOTE_CHARS)
        if (note) setLruEntry(next.statusNotesByWorkstream, id, note)
        else delete next.statusNotesByWorkstream[id]
        changed = true
      }
    }

    if (changed) {
      const pinnedSet = new Set(next.pinnedWorkstreamIds)
      trimMap(next.scratchpadByWorkstream, pinnedSet)
      trimMap(next.readingFilesByWorkstream, pinnedSet)
      trimMap(next.statusNotesByWorkstream, pinnedSet)
      next.updatedAt = new Date().toISOString()
      await persist(next)
      state = next
    }
    result = state ?? next
  })
  writes = operation.catch(() => undefined)
  await operation
  return cloneState(result!)
}
