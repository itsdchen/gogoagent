import type { SessionDetail, SessionMessageRecord, SessionRecord } from '@gogoagent/shared'

export const DEFAULT_SESSION_CACHE_TTL_MS = 60_000
export const DEFAULT_SESSION_CACHE_MAX_BYTES = 32 * 1024 * 1024
export const DEFAULT_DIGEST_SUMMARY_MAX_ENTRIES = 128

const CHECK_MENTION_PATTERN = /\b(?:typecheck|tests?|build|lint|verification)\b/i
const VERIFICATION_TOPIC_PATTERN = /\b(?:typecheck|tests?|build|lint|verification|git diff --check)\b/i
const VERIFICATION_PASS_PATTERN = /\b(?:pass(?:ed|es)?|succeed(?:ed|s)?|complete(?:d)?|clean|green|ok)\b/i

const timelineNoiseCache = new WeakMap<SessionMessageRecord, boolean>()
const usefulDigestMessageCache = new WeakMap<SessionMessageRecord, boolean>()
const usefulRequestMessageCache = new WeakMap<SessionMessageRecord, boolean>()
const checkMentionMessageCache = new WeakMap<SessionMessageRecord, boolean>()
const verificationMentionMessageCache = new WeakMap<SessionMessageRecord, boolean>()
const parsedTimestampMsCache = new WeakMap<SessionMessageRecord, number>()
const sessionDigestSummaryByDetail = new WeakMap<SessionDetail, SessionDigestSummary>()

export interface DigestExcerpt {
  value: string
  timestamp: string
  sessionId: string
  sessionTitle: string
}

export interface SessionDigestSummary {
  sessionId: string
  sessionTitle: string
  sessionUpdatedAt: string
  latestUpdate?: DigestExcerpt
  latestRequest?: DigestExcerpt
  latestVerification?: DigestExcerpt
}

export interface ChangeMessageExcerpt {
  value: string
  when: string
  sessionId: string
}

export interface WorkstreamChangeDigest {
  check?: ChangeMessageExcerpt
  latestUpdate?: ChangeMessageExcerpt
  hasMessages: boolean
}

export function stripAnsi(text: string): string {
  if (!text.includes('\x1b')) return text
  return text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
}

export function clampText(text: string, max = 260): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= max) return normalized
  return `${normalized.slice(0, max - 1).trim()}…`
}

export function digestText(text: string, max = 180): string {
  if (text.length > 4096) {
    let sliceEnd = Math.min(text.length, Math.max(max * 4, 4096))
    const lastEsc = text.lastIndexOf('\x1b', sliceEnd - 1)
    if (lastEsc >= 0 && sliceEnd - lastEsc < 64) {
      sliceEnd = Math.min(text.length, sliceEnd + 64)
    }
    const prefix = stripAnsi(text.slice(0, sliceEnd)).replace(/\s+/g, ' ').trim()
    if (prefix.length > max) {
      return `${prefix.slice(0, max - 1).trim()}…`
    }
  }
  return clampText(stripAnsi(text).replace(/\s+/g, ' ').trim(), max)
}

export function isTimelineNoiseMessage(message: SessionMessageRecord): boolean {
  const cached = timelineNoiseCache.get(message)
  if (cached !== undefined) return cached

  let noise = false
  if (message.text.length > 512) {
    const leading = message.text.trimStart()
    if (!leading) {
      noise = true
    } else if (
      leading.startsWith('[')
      || leading.startsWith('<')
      || leading.startsWith('g')
      || leading.startsWith('G')
    ) {
      const head = leading.slice(0, 256).replace(/\s+/g, ' ').trim()
      if (
        /^\[(?:earlier|older) terminal (?:output|log) omitted/i.test(head)
        || /^<local-command-(?:caveat|stdout|stderr)>/i.test(head)
        || /^gogoagent terminal log title\b/i.test(head)
      ) {
        noise = true
      } else if (/^<command-name>/i.test(head)) {
        noise = /^<command-name>.*<\/command-name>/i.test(message.text.replace(/\s+/g, ' ').trim())
      }
    }
  } else {
    const text = message.text.replace(/\s+/g, ' ').trim()
    noise = !text
      || text === '[Request interrupted by user]'
      || /^\[(?:earlier|older) terminal (?:output|log) omitted/i.test(text)
      || /^\[terminal log is empty\]/i.test(text)
      || /^<local-command-(?:caveat|stdout|stderr)>/i.test(text)
      || /^<command-name>.*<\/command-name>/i.test(text)
      || /^gogoagent terminal log title\b/i.test(text)
      || (message.role === 'assistant' && /^login expired\s*[·.]\s*please run \/login\.?$/i.test(text))
  }

  timelineNoiseCache.set(message, noise)
  return noise
}

export function isUsefulDigestMessage(message: SessionMessageRecord): boolean {
  if (message.role !== 'assistant') return false
  const cached = usefulDigestMessageCache.get(message)
  if (cached !== undefined) return cached

  let useful = false
  if (!isTimelineNoiseMessage(message)) {
    const text = digestText(message.text, 600)
    useful = text.length >= 8
      && !/^\[(?:earlier|older) terminal (?:output|log) omitted/i.test(text)
      && !/<local-command-/i.test(text)
      && !/^\[request interrupted by user\]/i.test(text)
      && !/^\[terminal log is empty\]/i.test(text)
      && !/^(ran \d+ shell command|baked for|cogitated for)\b/i.test(text)
      && !/^gogoagent terminal log title\b/i.test(text)
  }

  usefulDigestMessageCache.set(message, useful)
  return useful
}

export function isUsefulRequestMessage(message: SessionMessageRecord): boolean {
  if (message.role !== 'user') return false
  const cached = usefulRequestMessageCache.get(message)
  if (cached !== undefined) return cached

  const useful = !isTimelineNoiseMessage(message) && digestText(message.text).length >= 8
  usefulRequestMessageCache.set(message, useful)
  return useful
}

export function isCheckMentionMessage(message: SessionMessageRecord): boolean {
  const cached = checkMentionMessageCache.get(message)
  if (cached !== undefined) return cached

  const matches = CHECK_MENTION_PATTERN.test(message.text)
  checkMentionMessageCache.set(message, matches)
  return matches
}

export function isVerificationMentionMessage(message: SessionMessageRecord): boolean {
  if (message.role !== 'assistant' && message.role !== 'terminal') return false
  const cached = verificationMentionMessageCache.get(message)
  if (cached !== undefined) return cached

  const matches = VERIFICATION_TOPIC_PATTERN.test(message.text) && VERIFICATION_PASS_PATTERN.test(message.text)
  verificationMentionMessageCache.set(message, matches)
  return matches
}

function parsedTimestampMs(message: SessionMessageRecord): number {
  const cached = parsedTimestampMsCache.get(message)
  if (cached !== undefined) return cached
  const parsed = Date.parse(message.timestamp)
  parsedTimestampMsCache.set(message, parsed)
  return parsed
}

interface IndexedMessageCandidate {
  session: SessionRecord
  message: SessionMessageRecord
  sessionIndex: number
  messageIndex: number
}

function compareDescCandidate(
  timestamp: string,
  sessionIndex: number,
  messageIndex: number,
  other: IndexedMessageCandidate,
): number {
  const timeCmp = other.message.timestamp.localeCompare(timestamp)
  if (timeCmp !== 0) return timeCmp
  if (sessionIndex !== other.sessionIndex) return sessionIndex - other.sessionIndex
  return messageIndex - other.messageIndex
}

export function extractSessionDigestSummary(detail: SessionDetail): SessionDigestSummary {
  const cached = sessionDigestSummaryByDetail.get(detail)
  if (cached) return cached

  let bestUpdate: { message: SessionMessageRecord; index: number } | undefined
  let bestRequest: { message: SessionMessageRecord; index: number } | undefined
  let bestVerification: { message: SessionMessageRecord; index: number } | undefined

  const messages = detail.messages
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message.role === 'assistant') {
      const canBeatUpdate = !bestUpdate || message.timestamp.localeCompare(bestUpdate.message.timestamp) >= 0
      if (canBeatUpdate && isUsefulDigestMessage(message)) {
        bestUpdate = { message, index: i }
      }
      const canBeatVerification = !bestVerification || message.timestamp.localeCompare(bestVerification.message.timestamp) >= 0
      if (canBeatVerification && isVerificationMentionMessage(message)) {
        bestVerification = { message, index: i }
      }
    } else if (message.role === 'terminal') {
      const canBeatVerification = !bestVerification || message.timestamp.localeCompare(bestVerification.message.timestamp) >= 0
      if (canBeatVerification && isVerificationMentionMessage(message)) {
        bestVerification = { message, index: i }
      }
    } else if (message.role === 'user') {
      if (bestRequest) {
        const cmp = message.timestamp.localeCompare(bestRequest.message.timestamp)
        if (cmp < 0) continue
      }
      if (isUsefulRequestMessage(message)) {
        bestRequest = { message, index: i }
      }
    }
  }

  const sessionTitle = detail.session.title || detail.session.id
  const summary: SessionDigestSummary = {
    sessionId: detail.session.id,
    sessionTitle,
    sessionUpdatedAt: detail.session.updatedAt,
    latestUpdate: bestUpdate
      ? {
          value: digestText(bestUpdate.message.text),
          timestamp: bestUpdate.message.timestamp,
          sessionId: detail.session.id,
          sessionTitle,
        }
      : undefined,
    latestRequest: bestRequest
      ? {
          value: digestText(bestRequest.message.text),
          timestamp: bestRequest.message.timestamp,
          sessionId: detail.session.id,
          sessionTitle,
        }
      : undefined,
    latestVerification: bestVerification
      ? {
          value: digestText(bestVerification.message.text, 220),
          timestamp: bestVerification.message.timestamp,
          sessionId: detail.session.id,
          sessionTitle,
        }
      : undefined,
  }

  sessionDigestSummaryByDetail.set(detail, summary)
  return summary
}

export function selectLatestDigestExcerpt(
  summaries: SessionDigestSummary[],
  kind: 'latestUpdate' | 'latestRequest' | 'latestVerification',
): DigestExcerpt | undefined {
  let best: DigestExcerpt | undefined
  for (const summary of summaries) {
    const candidate = summary[kind]
    if (!candidate) continue
    if (!best || candidate.timestamp.localeCompare(best.timestamp) > 0) {
      best = candidate
    }
  }
  return best
}

export function extractWorkstreamChangeDigest(
  sessionDetails: SessionDetail[],
  baseline?: string,
): WorkstreamChangeDigest {
  const hasBaseline = Boolean(baseline)
  const baselineMs = baseline ? Date.parse(baseline) : Number.NaN
  if (hasBaseline && !Number.isFinite(baselineMs)) {
    return { hasMessages: false }
  }

  let newestUseful: IndexedMessageCandidate | undefined
  let secondNewestUseful: IndexedMessageCandidate | undefined
  let newestCheck: IndexedMessageCandidate | undefined

  for (let sessionIndex = 0; sessionIndex < sessionDetails.length; sessionIndex += 1) {
    const sessionDetail = sessionDetails[sessionIndex]
    const messages = sessionDetail.messages
    for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
      const message = messages[messageIndex]
      if (message.role !== 'assistant') continue
      if (hasBaseline) {
        const tsMs = parsedTimestampMs(message)
        if (!Number.isFinite(tsMs) || tsMs <= baselineMs) continue
      }

      const couldBeatTop2 = !newestUseful
        || !secondNewestUseful
        || compareDescCandidate(message.timestamp, sessionIndex, messageIndex, secondNewestUseful) < 0
      const couldBeatCheck = !newestCheck
        || compareDescCandidate(message.timestamp, sessionIndex, messageIndex, newestCheck) < 0

      if (!couldBeatTop2 && !couldBeatCheck) continue

      // When the message can only improve the check slot, test the cheaper regex first.
      let checkMatched: boolean | undefined
      if (!couldBeatTop2) {
        checkMatched = isCheckMentionMessage(message)
        if (!checkMatched) continue
      }

      if (!isUsefulDigestMessage(message)) continue

      const candidate: IndexedMessageCandidate = {
        session: sessionDetail.session,
        message,
        sessionIndex,
        messageIndex,
      }

      if (couldBeatTop2) {
        if (!newestUseful || compareDescCandidate(message.timestamp, sessionIndex, messageIndex, newestUseful) < 0) {
          if (newestUseful && newestUseful.message.id !== message.id) {
            if (
              !secondNewestUseful
              || compareDescCandidate(
                newestUseful.message.timestamp,
                newestUseful.sessionIndex,
                newestUseful.messageIndex,
                secondNewestUseful,
              ) < 0
            ) {
              secondNewestUseful = newestUseful
            }
          }
          newestUseful = candidate
        } else if (
          message.id !== newestUseful.message.id
          && (!secondNewestUseful || compareDescCandidate(message.timestamp, sessionIndex, messageIndex, secondNewestUseful) < 0)
        ) {
          secondNewestUseful = candidate
        }
      }

      if (couldBeatCheck) {
        if (checkMatched === undefined) checkMatched = isCheckMentionMessage(message)
        if (checkMatched) newestCheck = candidate
      }
    }
  }

  const latestUpdateCandidate = !newestUseful
    ? undefined
    : newestCheck && newestCheck.message.id === newestUseful.message.id
      ? secondNewestUseful
      : newestUseful

  return {
    check: newestCheck
      ? {
          value: digestText(newestCheck.message.text, 170),
          when: newestCheck.message.timestamp,
          sessionId: newestCheck.session.id,
        }
      : undefined,
    latestUpdate: latestUpdateCandidate
      ? {
          value: digestText(latestUpdateCandidate.message.text, 170),
          when: latestUpdateCandidate.message.timestamp,
          sessionId: latestUpdateCandidate.session.id,
        }
      : undefined,
    hasMessages: Boolean(newestUseful),
  }
}

export function estimateSessionDetailBytes(detail: SessionDetail): number {
  let bytes = 512
    + ((detail.session.id?.length ?? 0) + (detail.session.title?.length ?? 0) + (detail.session.cwd?.length ?? 0)) * 2
  for (const message of detail.messages) {
    bytes += message.text.length * 2 + 160
  }
  for (const artifact of detail.artifacts) {
    bytes += ((artifact.label?.length ?? 0) + (artifact.detail?.length ?? 0)) * 2 + 96
  }
  for (const candidate of detail.candidates) {
    bytes += (candidate.text?.length ?? 0) * 2 + 128
  }
  return bytes
}

interface BoundedSessionEntry {
  value: SessionDetail
  cachedAt: number
  bytes: number
}

export class BoundedSessionCache {
  private readonly entries = new Map<string, BoundedSessionEntry>()
  private totalBytes = 0
  readonly ttlMs: number
  readonly maxBytes: number

  constructor(options: { ttlMs?: number; maxBytes?: number } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_SESSION_CACHE_TTL_MS
    this.maxBytes = options.maxBytes ?? DEFAULT_SESSION_CACHE_MAX_BYTES
  }

  get(key: string, now = Date.now()): SessionDetail | null {
    const entry = this.entries.get(key)
    if (!entry) return null
    if (now - entry.cachedAt > this.ttlMs) {
      this.entries.delete(key)
      this.totalBytes = Math.max(0, this.totalBytes - entry.bytes)
      return null
    }
    // Refresh LRU order on hit.
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: SessionDetail, now = Date.now()): { cached: boolean; estimatedBytes: number } {
    this.delete(key)
    this.pruneExpired(now)

    const estimatedBytes = estimateSessionDetailBytes(value)
    if (estimatedBytes > this.maxBytes) {
      return { cached: false, estimatedBytes }
    }

    while (this.totalBytes + estimatedBytes > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.delete(oldestKey)
    }

    this.entries.set(key, { value, cachedAt: now, bytes: estimatedBytes })
    this.totalBytes += estimatedBytes
    return { cached: true, estimatedBytes }
  }

  delete(key: string): boolean {
    const existing = this.entries.get(key)
    if (!existing) return false
    this.entries.delete(key)
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes)
    return true
  }

  pruneExpired(now = Date.now()): number {
    let removed = 0
    for (const [key, entry] of this.entries) {
      if (now - entry.cachedAt > this.ttlMs) {
        this.entries.delete(key)
        this.totalBytes = Math.max(0, this.totalBytes - entry.bytes)
        removed += 1
      }
    }
    return removed
  }

  clear(): void {
    this.entries.clear()
    this.totalBytes = 0
  }

  stats(now = Date.now()): { entries: number; estimatedBytes: number; expiredEntries: number } {
    let expiredEntries = 0
    for (const entry of this.entries.values()) {
      if (now - entry.cachedAt > this.ttlMs) expiredEntries += 1
    }
    return {
      entries: this.entries.size,
      estimatedBytes: this.totalBytes,
      expiredEntries,
    }
  }
}

interface SummaryCacheEntry {
  value: SessionDigestSummary
  cachedAt: number
}

export class SessionDigestSummaryCache {
  private readonly entries = new Map<string, SummaryCacheEntry>()
  readonly ttlMs: number
  readonly maxEntries: number

  constructor(options: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_SESSION_CACHE_TTL_MS
    this.maxEntries = options.maxEntries ?? DEFAULT_DIGEST_SUMMARY_MAX_ENTRIES
  }

  get(key: string, now = Date.now()): SessionDigestSummary | null {
    const entry = this.entries.get(key)
    if (!entry) return null
    if (now - entry.cachedAt > this.ttlMs) {
      this.entries.delete(key)
      return null
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key: string, value: SessionDigestSummary, now = Date.now()): void {
    this.entries.delete(key)
    this.pruneExpired(now)
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
    this.entries.set(key, { value, cachedAt: now })
  }

  pruneExpired(now = Date.now()): number {
    let removed = 0
    for (const [key, entry] of this.entries) {
      if (now - entry.cachedAt > this.ttlMs) {
        this.entries.delete(key)
        removed += 1
      }
    }
    return removed
  }

  size(): number {
    return this.entries.size
  }
}
