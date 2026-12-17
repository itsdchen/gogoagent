import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { compactTranscriptParseResult, type TranscriptParseResult } from './parseTranscript.js'
import type { LegacyHelperTime } from './buildWorkstreams.js'
import { safeJsonParse } from './utils.js'

const CACHE_VERSION = 5
const CACHE_PATH = path.join(os.homedir(), '.gogoagent', 'cache', 'transcripts-v3.json')
const MAX_CACHE_LOAD_BYTES = 128 * 1024 * 1024
const FLUSH_MIN_INTERVAL_MS = 15_000

interface CacheEntry {
  path: string
  size: number
  mtimeMs: number
  contextKey: string
  ignored?: boolean
  legacyHelper?: LegacyHelperTime
  result?: TranscriptParseResult
}

export type CachedTranscriptLookup =
  | { status: 'hit'; result: TranscriptParseResult }
  | { status: 'ignored'; legacyHelper?: LegacyHelperTime }
  | { status: 'miss' }

interface CacheFile {
  version: number
  entries: CacheEntry[]
}

let loadPromise: Promise<void> | null = null
let mutationVersion = 0
let flushedVersion = 0
let lastFlushAtMs = 0
let flushPromise: Promise<void> | null = null
let entries = new Map<string, CacheEntry>()

async function ensureLoaded() {
  if (!loadPromise) {
    loadPromise = (async () => {
      try {
        const info = await stat(CACHE_PATH)
        if (!info.isFile() || info.size <= 0 || info.size > MAX_CACHE_LOAD_BYTES) {
          entries = new Map()
          return
        }
        const parsed = safeJsonParse<CacheFile>(await readFile(CACHE_PATH, 'utf8'))
        if (!parsed || parsed.version !== CACHE_VERSION || !Array.isArray(parsed.entries)) {
          entries = new Map()
          return
        }
        entries = new Map(
          parsed.entries
            .filter((entry): entry is CacheEntry => Boolean(
              entry
              && typeof entry.path === 'string'
              && (entry.ignored === true || entry.result?.session?.id),
            ))
            .map((entry) => [entry.path, entry]),
        )
      } catch {
        entries = new Map()
      }
    })()
  }
  await loadPromise
}

export interface TranscriptFileStamp {
  path: string
  size: number
  mtimeMs: number
  contextKey: string
}

export async function stampTranscript(filePath: string, contextKey: string): Promise<TranscriptFileStamp> {
  const info = await stat(filePath)
  return { path: filePath, size: info.size, mtimeMs: info.mtimeMs, contextKey }
}

export async function lookupCachedTranscript(stamp: TranscriptFileStamp): Promise<CachedTranscriptLookup> {
  await ensureLoaded()
  const entry = entries.get(stamp.path)
  if (!entry) return { status: 'miss' }
  if (entry.size !== stamp.size || entry.mtimeMs !== stamp.mtimeMs || entry.contextKey !== stamp.contextKey) {
    return { status: 'miss' }
  }
  if (entry.ignored) return { status: 'ignored', legacyHelper: entry.legacyHelper }
  return entry.result ? { status: 'hit', result: entry.result } : { status: 'miss' }
}

export async function getCachedTranscript(stamp: TranscriptFileStamp) {
  const found = await lookupCachedTranscript(stamp)
  return found.status === 'hit' ? found.result : null
}

export async function lookupCachedTranscriptMatching(
  filePath: string,
  size: number,
  mtimeMs: number,
  resolveContextKey: (sessionId: string) => string,
): Promise<CachedTranscriptLookup> {
  await ensureLoaded()
  const entry = entries.get(filePath)
  if (!entry) return { status: 'miss' }
  if (entry.size !== size || entry.mtimeMs !== mtimeMs) return { status: 'miss' }
  if (entry.ignored) return { status: 'ignored' }
  if (!entry.result) return { status: 'miss' }
  const expectedKey = resolveContextKey(entry.result.session.id)
  if (entry.contextKey !== expectedKey) return { status: 'miss' }
  return { status: 'hit', result: entry.result }
}

export async function getCachedTranscriptMatching(
  filePath: string,
  size: number,
  mtimeMs: number,
  resolveContextKey: (sessionId: string) => string,
): Promise<TranscriptParseResult | null> {
  const found = await lookupCachedTranscriptMatching(filePath, size, mtimeMs, resolveContextKey)
  return found.status === 'hit' ? found.result : null
}

export async function putCachedTranscript(stamp: TranscriptFileStamp, result: TranscriptParseResult): Promise<TranscriptParseResult> {
  await ensureLoaded()
  const compact = compactTranscriptParseResult(result)
  entries.set(stamp.path, { ...stamp, result: compact })
  mutationVersion += 1
  return compact
}

export async function putIgnoredTranscript(stamp: TranscriptFileStamp, legacyHelper?: LegacyHelperTime): Promise<void> {
  await ensureLoaded()
  entries.set(stamp.path, { ...stamp, ignored: true, legacyHelper })
  mutationVersion += 1
}

export async function pruneTranscriptCache(validPaths: Set<string>) {
  await ensureLoaded()
  for (const key of entries.keys()) {
    if (!validPaths.has(key)) {
      entries.delete(key)
      mutationVersion += 1
    }
  }
}

async function writeCacheStreamed(targetPath: string, snapshotEntries: CacheEntry[]) {
  await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 })
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(tmpPath, 'w', 0o600)
    await handle.write(`{"version":${CACHE_VERSION},"entries":[`, null, 'utf8')
    for (let i = 0; i < snapshotEntries.length; i += 1) {
      const prefix = i === 0 ? '' : ','
      const encoded = Buffer.from(`${prefix}${JSON.stringify(snapshotEntries[i])}`, 'utf8')
      let written = 0
      while (written < encoded.length) {
        const res = await handle.write(encoded, written, encoded.length - written)
        if (res.bytesWritten <= 0) throw new Error('Short write while flushing transcript cache')
        written += res.bytesWritten
      }
    }
    await handle.write(']}\n', null, 'utf8')
    await handle.close()
    handle = null
    await rename(tmpPath, targetPath)
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined)
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function flushTranscriptCache(options: { force?: boolean } = {}) {
  await ensureLoaded()
  if (mutationVersion <= flushedVersion) return
  const now = Date.now()
  if (!options.force && lastFlushAtMs > 0 && now - lastFlushAtMs < FLUSH_MIN_INTERVAL_MS) {
    return
  }
  if (flushPromise) {
    if (!options.force) return
    await flushPromise.catch(() => undefined)
    if (mutationVersion <= flushedVersion) return
  }

  const run = (async () => {
    const targetVersion = mutationVersion
    const snapshotEntries = [...entries.values()]
    await writeCacheStreamed(CACHE_PATH, snapshotEntries)
    if (targetVersion > flushedVersion) flushedVersion = targetVersion
    lastFlushAtMs = Date.now()
  })()

  flushPromise = run
  try {
    await run
  } finally {
    if (flushPromise === run) flushPromise = null
  }
}
