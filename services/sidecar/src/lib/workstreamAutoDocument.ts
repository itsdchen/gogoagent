import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AutoDocumentSettings, Project, WorkstreamDocument } from '@gogoagent/shared'
import type { TranscriptParseResult } from './parseTranscript.js'
import type { CodexRunner } from './refineLessons.js'
import {
  applyAutoDraftWorkstreamDocument,
  draftWorkstreamDocument,
  getWorkstreamDocument,
} from './workstreamDocuments.js'

function parsePositiveIntEnv(name: string, fallback: number, min: number, max: number) {
  const raw = process.env[name]
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, parsed))
}

export const AUTO_DOCUMENT_DEFAULTS = {
  minActiveMinutes: parsePositiveIntEnv('GOGOAGENT_AUTO_DOCUMENT_MIN_ACTIVE_MINUTES', 60, 1, 24 * 60),
  minOutputBytes: parsePositiveIntEnv('GOGOAGENT_AUTO_DOCUMENT_MIN_BYTES', 18_000, 1_000, 5_000_000),
  idleGapMinutes: parsePositiveIntEnv('GOGOAGENT_AUTO_DOCUMENT_IDLE_GAP_MINUTES', 10, 1, 60),
} as const

const FAILURE_COOLDOWN_MS = 15 * 60 * 1000
const MISSING_CLI_COOLDOWN_MS = 30 * 60 * 1000
const MIN_MEANINGFUL_OUTPUT_BYTES = 12
const PERSIST_DEBOUNCE_MS = 60_000
const MAX_LEDGER_ENTRIES = 500

export interface WorkstreamActivityLedgerEntry {
  activeMs: number
  outputBytes: number
  lastEventAtMs: number
  lastTranscriptAtMs?: number
  lastAutoDraftAtMs?: number
  lastFailureAtMs?: number
  lastFailureMessage?: string
}

interface AutoDocumentStoreData {
  version: 'v1'
  enabled: boolean
  lastRunAt?: string
  lastError?: string
  globalPauseUntilMs?: number
  entries: Record<string, WorkstreamActivityLedgerEntry>
}

export interface AutoDocumentConfig {
  minActiveMs: number
  minOutputBytes: number
  idleGapMs: number
}

function defaultEnabledFromEnv() {
  const raw = process.env.GOGOAGENT_AUTO_DOCUMENT?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'off') return false
  return true
}

function defaultConfig(): AutoDocumentConfig {
  return {
    minActiveMs: AUTO_DOCUMENT_DEFAULTS.minActiveMinutes * 60 * 1000,
    minOutputBytes: AUTO_DOCUMENT_DEFAULTS.minOutputBytes,
    idleGapMs: AUTO_DOCUMENT_DEFAULTS.idleGapMinutes * 60 * 1000,
  }
}

const directory = process.env.GOGOAGENT_STATE_DIR ?? path.join(os.homedir(), '.gogoagent', 'state')
const file = path.join(directory, 'workstream-auto-document.json')

const FORBIDDEN_AUTO_DOC_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
let store: AutoDocumentStoreData | null = null
let loadPromise: Promise<AutoDocumentStoreData> | null = null
let writes = Promise.resolve()
let dirtyVersion = 0
let persistedVersion = 0
let lastPersistAtMs = 0
let runningWorkstreamId: string | null = null
let tickInFlight = false

function emptyStore(): AutoDocumentStoreData {
  return {
    version: 'v1',
    enabled: defaultEnabledFromEnv(),
    entries: Object.create(null),
  }
}

function emptyEntry(): WorkstreamActivityLedgerEntry {
  return {
    activeMs: 0,
    outputBytes: 0,
    lastEventAtMs: 0,
  }
}

function cleanEntry(raw: unknown): WorkstreamActivityLedgerEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const finite = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0
  return {
    activeMs: finite(value.activeMs) ? Math.round(value.activeMs as number) : 0,
    outputBytes: finite(value.outputBytes) ? Math.round(value.outputBytes as number) : 0,
    lastEventAtMs: finite(value.lastEventAtMs) ? Math.round(value.lastEventAtMs as number) : 0,
    lastTranscriptAtMs: finite(value.lastTranscriptAtMs) ? Math.round(value.lastTranscriptAtMs as number) : undefined,
    lastAutoDraftAtMs: finite(value.lastAutoDraftAtMs) ? Math.round(value.lastAutoDraftAtMs as number) : undefined,
    lastFailureAtMs: finite(value.lastFailureAtMs) ? Math.round(value.lastFailureAtMs as number) : undefined,
    lastFailureMessage: typeof value.lastFailureMessage === 'string' ? value.lastFailureMessage.slice(0, 300) : undefined,
  }
}

async function loadStore(): Promise<AutoDocumentStoreData> {
  if (store) return store
  if (loadPromise) return loadPromise
  loadPromise = (async () => {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<AutoDocumentStoreData>
      const entries: Record<string, WorkstreamActivityLedgerEntry> = Object.create(null)
      for (const [id, raw] of Object.entries(parsed.entries ?? {})) {
        if (FORBIDDEN_AUTO_DOC_KEYS.has(id)) continue
        const cleaned = cleanEntry(raw)
        if (cleaned) entries[id] = cleaned
      }
      store = {
        version: 'v1',
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : defaultEnabledFromEnv(),
        lastRunAt: typeof parsed.lastRunAt === 'string' ? parsed.lastRunAt : undefined,
        lastError: typeof parsed.lastError === 'string' ? parsed.lastError : undefined,
        globalPauseUntilMs: typeof parsed.globalPauseUntilMs === 'number' && Number.isFinite(parsed.globalPauseUntilMs)
          ? parsed.globalPauseUntilMs
          : undefined,
        entries,
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        console.error(`[gogoagent/sidecar] failed to read ${file}: ${error instanceof Error ? error.message : String(error)}`)
        await copyFile(file, `${file}.corrupt.${Date.now()}`).catch(() => undefined)
      }
      store = emptyStore()
    }
    return store
  })().finally(() => {
    loadPromise = null
  })
  return loadPromise
}

function pruneEntries(entries: Record<string, WorkstreamActivityLedgerEntry>) {
  const keys = Object.keys(entries)
  if (keys.length <= MAX_LEDGER_ENTRIES) return
  keys.sort((a, b) => {
    const left = Math.max(entries[a].lastEventAtMs, entries[a].lastAutoDraftAtMs ?? 0)
    const right = Math.max(entries[b].lastEventAtMs, entries[b].lastAutoDraftAtMs ?? 0)
    return right - left
  })
  for (const key of keys.slice(MAX_LEDGER_ENTRIES)) delete entries[key]
}

async function persistStoreNow(data: AutoDocumentStoreData) {
  pruneEntries(data.entries)
  const targetVersion = dirtyVersion
  const snapshot: AutoDocumentStoreData = {
    version: 'v1',
    enabled: data.enabled,
    lastRunAt: data.lastRunAt,
    lastError: data.lastError,
    globalPauseUntilMs: data.globalPauseUntilMs,
    entries: Object.fromEntries(Object.entries(data.entries).map(([id, entry]) => [id, { ...entry }])),
  }
  const operation = writes.then(async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(snapshot, null, 2), { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, file)
      if (targetVersion > persistedVersion) persistedVersion = targetVersion
      lastPersistAtMs = Date.now()
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  })
  writes = operation.catch(() => undefined)
  await operation
}

export function measureVisibleTerminalBytes(raw: string): number {
  if (!raw) return 0
  const cleaned = raw
    .replace(/\x1b\](?:[^\x07\x1b]|\x1b(?!\\)){0,4096}(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[PX^_].*?\x1b\\/gs, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n+/g, '\n')
    .trim()
  if (!cleaned) return 0
  // Ignore single-character spinner/progress redraws.
  if (cleaned.length <= 2 && /^[|/\\\-⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏•.…]+$/u.test(cleaned)) return 0
  return Buffer.byteLength(cleaned, 'utf8')
}

/**
 * Accumulates active work time and output volume for a workstream.
 * Only gaps <= idleGapMs count toward activeMs, so an isolated burst followed
 * by an hour of idleness cannot coast into the 60-minute threshold.
 */
export function applyActivitySample(
  entry: WorkstreamActivityLedgerEntry,
  eventAtMs: number,
  bytes: number,
  idleGapMs: number,
  options?: { allowSameTimestamp?: boolean },
) {
  if (!Number.isFinite(eventAtMs) || eventAtMs <= 0) return
  const safeBytes = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0
  if (entry.lastEventAtMs <= 0) {
    entry.lastEventAtMs = eventAtMs
    entry.outputBytes += safeBytes
    return
  }
  if (eventAtMs < entry.lastEventAtMs) return
  if (eventAtMs === entry.lastEventAtMs) {
    if (options?.allowSameTimestamp) entry.outputBytes += safeBytes
    return
  }
  const gap = eventAtMs - entry.lastEventAtMs
  if (gap > 0 && gap <= idleGapMs) {
    entry.activeMs += gap
  }
  entry.lastEventAtMs = eventAtMs
  entry.outputBytes += safeBytes
}

export function isWorkstreamReadyForAutoDocument(
  entry: WorkstreamActivityLedgerEntry,
  config: AutoDocumentConfig = defaultConfig(),
): boolean {
  return entry.activeMs >= config.minActiveMs && entry.outputBytes >= config.minOutputBytes
}

export async function syncTranscriptActivityIntoLedger(args: {
  entry: WorkstreamActivityLedgerEntry
  project: Project
  sessionResults: TranscriptParseResult[]
  document: WorkstreamDocument
  idleGapMs: number
  hydrateSession?: (result: TranscriptParseResult) => Promise<TranscriptParseResult>
}): Promise<boolean> {
  const { entry, project, sessionResults, document, idleGapMs, hydrateSession } = args
  const docTimestamps = [
    document.updatedAt,
    document.evidenceThrough,
    document.pendingAutoDraft?.generatedAt,
    document.pendingAutoDraft?.evidenceThrough,
  ]
    .map((iso) => (iso ? Date.parse(iso) : 0))
    .filter((ms) => Number.isFinite(ms) && ms > 0)
  const baselineMs = Math.max(
    entry.lastTranscriptAtMs ?? 0,
    entry.lastAutoDraftAtMs ?? 0,
    entry.lastEventAtMs,
    ...docTimestamps,
    0,
  )

  const events: Array<{ atMs: number; bytes: number }> = []
  let maxSeenMs = entry.lastTranscriptAtMs ?? 0
  for (const rawResult of sessionResults) {
    if (!project.sessionIds.includes(rawResult.session.id)) continue
    // Terminal log chunks share the terminal's latest updatedAt rather than per-chunk
    // timestamps; live PTY output is tracked directly via recordLiveWorkstreamActivity.
    if (rawResult.session.id.startsWith('terminal-')) continue
    // Skip hydrating historical sessions that have no activity newer than the ledger baseline.
    const sessionUpdatedMs = Date.parse(rawResult.session.updatedAt)
    if (Number.isFinite(sessionUpdatedMs) && sessionUpdatedMs <= baselineMs) continue
    const result = hydrateSession && rawResult.contentMode === 'index'
      ? await hydrateSession(rawResult)
      : rawResult
    for (const message of result.messages) {
      if (message.role !== 'user' && message.role !== 'assistant') continue
      const atMs = Date.parse(message.timestamp || result.session.updatedAt)
      if (!Number.isFinite(atMs) || atMs <= baselineMs) continue
      if (atMs > maxSeenMs) maxSeenMs = atMs
      const bytes = measureVisibleTerminalBytes(message.text)
      if (bytes <= 0) continue
      events.push({ atMs, bytes })
    }
  }
  events.sort((a, b) => a.atMs - b.atMs)
  let changed = false
  for (const event of events) {
    applyActivitySample(entry, event.atMs, event.bytes, idleGapMs, { allowSameTimestamp: true })
    changed = true
  }
  if (maxSeenMs > (entry.lastTranscriptAtMs ?? 0)) {
    entry.lastTranscriptAtMs = maxSeenMs
    changed = true
  }
  return changed
}

export function recordLiveWorkstreamActivity(args: {
  workstreamId?: string
  rawOutput?: string
  isUserInput?: boolean
  atMs?: number
}) {
  if (!args.workstreamId || FORBIDDEN_AUTO_DOC_KEYS.has(args.workstreamId)) return
  const bytes = args.rawOutput ? measureVisibleTerminalBytes(args.rawOutput) : 0
  if (!args.isUserInput && bytes < MIN_MEANINGFUL_OUTPUT_BYTES) return
  const atMs = args.atMs ?? Date.now()
  const config = defaultConfig()
  const applyTo = (data: AutoDocumentStoreData) => {
    const entry = Object.hasOwn(data.entries, args.workstreamId!) ? data.entries[args.workstreamId!] : emptyEntry()
    data.entries[args.workstreamId!] = entry
    applyActivitySample(entry, atMs, bytes, config.idleGapMs, { allowSameTimestamp: true })
    dirtyVersion += 1
    if (atMs - lastPersistAtMs >= PERSIST_DEBOUNCE_MS) {
      lastPersistAtMs = atMs
      void persistStoreNow(data).catch(() => undefined)
    }
  }
  if (store) {
    applyTo(store)
  } else {
    void loadStore().then(applyTo).catch(() => undefined)
  }
}

export async function resetWorkstreamAutoDocumentLedger(workstreamId: string, evidenceThrough?: string) {
  const data = await loadStore()
  const now = Date.now()
  const evidenceMs = evidenceThrough ? Date.parse(evidenceThrough) : 0
  const transcriptFloor = Number.isFinite(evidenceMs) && evidenceMs > now ? evidenceMs : now
  data.entries[workstreamId] = {
    activeMs: 0,
    outputBytes: 0,
    lastEventAtMs: 0,
    lastTranscriptAtMs: transcriptFloor,
    lastAutoDraftAtMs: now,
  }
  await persistStoreNow(data)
}

export async function getAutoDocumentSettings(): Promise<AutoDocumentSettings> {
  const data = await loadStore()
  return {
    enabled: data.enabled,
    minActiveMinutes: AUTO_DOCUMENT_DEFAULTS.minActiveMinutes,
    minOutputBytes: AUTO_DOCUMENT_DEFAULTS.minOutputBytes,
    idleGapMinutes: AUTO_DOCUMENT_DEFAULTS.idleGapMinutes,
    runningWorkstreamId,
    lastRunAt: data.lastRunAt,
    lastError: data.lastError,
  }
}

export async function setAutoDocumentEnabled(enabled: boolean): Promise<AutoDocumentSettings> {
  const data = await loadStore()
  data.enabled = Boolean(enabled)
  if (data.enabled) {
    data.globalPauseUntilMs = undefined
    data.lastError = undefined
  }
  await persistStoreNow(data)
  return getAutoDocumentSettings()
}

export async function flushAutoDocumentStore() {
  if (!store || dirtyVersion <= persistedVersion) return
  await persistStoreNow(store).catch(() => undefined)
}

export async function runAutoDocumentPass(args: {
  workstreams: Project[]
  sessionResults: TranscriptParseResult[]
  nowMs?: number
  config?: Partial<AutoDocumentConfig>
  runner?: CodexRunner
  hydrateSession?: (result: TranscriptParseResult) => Promise<TranscriptParseResult>
  onActivity?: (message: string) => void
}): Promise<{ draftedWorkstreamId?: string; outcome?: 'saved' | 'staged' | 'conflict' | 'skipped' | 'error'; error?: string }> {
  if (tickInFlight) return { outcome: 'skipped' }
  tickInFlight = true
  try {
    const data = await loadStore()
    const nowMs = args.nowMs ?? Date.now()
    const baseConfig = defaultConfig()
    const config: AutoDocumentConfig = {
      minActiveMs: args.config?.minActiveMs ?? baseConfig.minActiveMs,
      minOutputBytes: args.config?.minOutputBytes ?? baseConfig.minOutputBytes,
      idleGapMs: args.config?.idleGapMs ?? baseConfig.idleGapMs,
    }
    if (!data.enabled) return { outcome: 'skipped' }
    if (data.globalPauseUntilMs && nowMs < data.globalPauseUntilMs) return { outcome: 'skipped' }

    const candidates: Array<{ project: Project; document: WorkstreamDocument; entry: WorkstreamActivityLedgerEntry }> = []
    for (const project of args.workstreams) {
      if (project.archivedAt || project.draft || project.sessionIds.length === 0 || FORBIDDEN_AUTO_DOC_KEYS.has(project.id)) continue
      const entry = Object.hasOwn(data.entries, project.id) ? data.entries[project.id] : emptyEntry()
      data.entries[project.id] = entry
      const document = await getWorkstreamDocument(project.id)
      const changed = await syncTranscriptActivityIntoLedger({
        entry,
        project,
        sessionResults: args.sessionResults,
        document,
        idleGapMs: config.idleGapMs,
        hydrateSession: args.hydrateSession,
      })
      if (changed) dirtyVersion += 1
      if (entry.lastFailureAtMs && nowMs - entry.lastFailureAtMs < FAILURE_COOLDOWN_MS) continue
      if (isWorkstreamReadyForAutoDocument(entry, config)) {
        candidates.push({ project, document, entry })
      }
    }

    if (candidates.length === 0) {
      if (dirtyVersion > persistedVersion) await persistStoreNow(data).catch(() => undefined)
      return { outcome: 'skipped' }
    }

    // Prioritize the workstream with the most accumulated active work.
    candidates.sort((a, b) => b.entry.activeMs - a.entry.activeMs || b.entry.outputBytes - a.entry.outputBytes)
    const chosen = candidates[0]
    const preDraftActiveMs = chosen.entry.activeMs
    const preDraftOutputBytes = chosen.entry.outputBytes
    const activeMinutes = Math.round(preDraftActiveMs / 60_000)
    const outputBytes = preDraftOutputBytes
    runningWorkstreamId = chosen.project.id
    try {
      const chosenSessions = args.sessionResults.filter((entry) => chosen.project.sessionIds.includes(entry.session.id))
      const hydratedChosenSessions = args.hydrateSession
        ? await Promise.all(
            chosenSessions
              .slice()
              .sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt))
              .slice(0, 22)
              .map((entry) => (entry.contentMode === 'index' ? args.hydrateSession!(entry) : Promise.resolve(entry))),
          )
        : chosenSessions
      const draft = await draftWorkstreamDocument({
        project: chosen.project,
        sessionResults: hydratedChosenSessions,
        current: chosen.document,
        runner: args.runner,
      })
      if (!data.enabled) {
        return { outcome: 'skipped' }
      }
      const applied = await applyAutoDraftWorkstreamDocument({
        workstreamId: chosen.project.id,
        expectedRevision: chosen.document.revision,
        sections: draft.sections,
        sourceSessionIds: draft.sourceSessionIds,
        evidenceThrough: draft.evidenceThrough,
        activeMinutes,
        outputBytes,
      })
      if (applied.outcome !== 'conflict') {
        const evidenceMs = draft.evidenceThrough ? Date.parse(draft.evidenceThrough) : 0
        const currentEntry = data.entries[chosen.project.id]
        data.entries[chosen.project.id] = {
          activeMs: Math.max(0, (currentEntry?.activeMs ?? 0) - preDraftActiveMs),
          outputBytes: Math.max(0, (currentEntry?.outputBytes ?? 0) - preDraftOutputBytes),
          lastEventAtMs: currentEntry?.lastEventAtMs && currentEntry.lastEventAtMs > nowMs ? currentEntry.lastEventAtMs : 0,
          lastTranscriptAtMs: Number.isFinite(evidenceMs) && evidenceMs > nowMs ? evidenceMs : nowMs,
          lastAutoDraftAtMs: nowMs,
        }
        data.lastRunAt = new Date(nowMs).toISOString()
        data.lastError = undefined
        dirtyVersion += 1
        await persistStoreNow(data)
      }
      if (applied.outcome === 'saved') {
        args.onActivity?.(`Auto-updated working document for ${chosen.project.name}`)
      } else if (applied.outcome === 'staged') {
        args.onActivity?.(`Staged auto-draft review for ${chosen.project.name}`)
      }
      return { draftedWorkstreamId: chosen.project.id, outcome: applied.outcome }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      chosen.entry.lastFailureAtMs = nowMs
      chosen.entry.lastFailureMessage = message.slice(0, 300)
      data.lastError = message.slice(0, 300)
      if (/not found on PATH|ENOENT/i.test(message)) {
        data.globalPauseUntilMs = nowMs + MISSING_CLI_COOLDOWN_MS
      }
      await persistStoreNow(data).catch(() => undefined)
      return { draftedWorkstreamId: chosen.project.id, outcome: 'error', error: message }
    } finally {
      runningWorkstreamId = null
    }
  } finally {
    tickInFlight = false
  }
}
