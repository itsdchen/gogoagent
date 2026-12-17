import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import type {
  ArtifactRecord,
  MessageSearchResult,
  SessionHistoryGap,
  SessionMessageRecord,
} from '@gogoagent/shared'
import { extractCandidates } from './extractCandidates.js'
import { helperTimeBucket, type LegacyHelperTime } from './buildWorkstreams.js'
import { inferSessionTitle } from './inferTitle.js'
import type { ParseTranscriptDeps, TranscriptParseResult } from './parseTranscript.js'
import { clampTitle, stableId } from './utils.js'

interface CodexLine {
  timestamp?: string
  type?: string
  payload?: Record<string, unknown>
}

interface RawCodexMessage {
  role: 'user' | 'assistant'
  timestamp: string
  text: string
}

export interface ParseCodexOptions {
  onLegacyHelper?: (time: LegacyHelperTime) => void
  includeAllMessages?: boolean
  maxFullScanBytes?: number
  aroundMessageId?: string
  aroundTimestamp?: string
}

function textContent(value: unknown) {
  if (!Array.isArray(value)) return ''
  return value
    .filter((block): block is Record<string, unknown> => Boolean(block) && typeof block === 'object')
    .filter((block) => block.type === 'input_text' || block.type === 'output_text')
    .map((block) => typeof block.text === 'string' ? block.text : '')
    .filter(Boolean)
    .join('\n')
    .trim()
}

function isSetupMessage(text: string) {
  return text.startsWith('<environment_context>') || text.startsWith('# AGENTS.md instructions')
}

function toolDetail(payload: Record<string, unknown>) {
  const raw = payload.arguments ?? payload.input
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        const input = parsed as Record<string, unknown>
        for (const key of ['cmd', 'command', 'path', 'file_path']) {
          if (typeof input[key] === 'string') return input[key] as string
        }
      }
    } catch {
      return raw
    }
    return raw
  }
  return ''
}

export const MAX_CODEX_TRANSCRIPT_BYTES = 64 * 1024 * 1024
/** Maximum supported character length for a Codex `session_meta` header line (4 MiB). */
export const MAX_CODEX_HEADER_LINE_CHARS = 4 * 1024 * 1024
const OVERSIZED_HEAD_MIN_BYTES = 256 * 1024
const OVERSIZED_HEAD_MAX_BYTES = MAX_CODEX_HEADER_LINE_CHARS + OVERSIZED_HEAD_MIN_BYTES
const OVERSIZED_TAIL_BYTES = 8 * 1024 * 1024
const MAX_CODEX_ITEMS = 20_000
const MAX_CODEX_MESSAGE_TEXT_CHARS = 32_000
const MAX_CODEX_SESSION_MESSAGES = 1_500
const CODEX_HEAD_MESSAGES_KEEP = 20
const MAX_CODEX_TOOL_ARTIFACTS = 600
const MAX_CODEX_LINE_CHARS = 2 * 1024 * 1024

function isCodexSessionMetaLine(rawLine: string): boolean {
  return rawLine.includes('"session_meta"')
}
const INTERNAL_TEMP_RUN_DIR_RE = /^gogoagent-(?:codex|schema|workstream-(?:labels|document|chat))-/

export function isInternalGogoagentTempCwd(cwd: string): boolean {
  if (!cwd || !path.isAbsolute(cwd)) return false
  const normalized = path.resolve(cwd)
  const tmpRoot = path.resolve(os.tmpdir())
  const isTempDir = normalized.startsWith(`${tmpRoot}${path.sep}`)
    || normalized.startsWith('/tmp/')
    || normalized.startsWith('/private/tmp/')
  if (!isTempDir) return false
  return INTERNAL_TEMP_RUN_DIR_RE.test(path.basename(normalized))
}

// Older versions ran Codex in the user's project before switching to
// temporary directories and --ephemeral. Match the actual helper templates,
// never generated titles, directory names or ordinary interactive sessions.
const LEGACY_HELPER_PROMPTS = [
  ['Write a concise living reference article highlighting what has been accomplished and what matters now for this coding workstream.', '\nSections: overview'],
  ['You are labeling developer workstreams from local Claude Code / Codex history.', '\nInput workstreams:'],
  ['Based on the first few prompts a user sent to Claude Code, describe what they were trying to accomplish.', '\nFirst user prompts:'],
  ['You are refining candidate "lessons" extracted from a Claude Code session transcript.', '\nSession cwd:'],
] as const

function isLegacyHelperRun(metadata: Record<string, unknown> | undefined, ...buckets: RawCodexMessage[][]) {
  if (metadata?.source !== 'exec') return false
  let prompt = ''
  for (const messages of buckets) {
    for (const { role, text } of messages) {
      if (role !== 'user' || !text || isSetupMessage(text) || text.startsWith('<recommended_plugins>')) continue
      // A single request may be recorded as both a response item and an event.
      // Preserve the conversation if it gained a different user turn later.
      if (prompt && text !== prompt) return false
      prompt = text
    }
  }
  return LEGACY_HELPER_PROMPTS.some(([opening, section]) => prompt.startsWith(opening) && prompt.includes(section))
}

function clampCodexMessageText(text: string): string {
  if (text.length <= MAX_CODEX_MESSAGE_TEXT_CHARS) return text
  return `${text.slice(0, MAX_CODEX_MESSAGE_TEXT_CHARS)}\n… [truncated]`
}

function capCodexMessages(messages: SessionMessageRecord[]): SessionMessageRecord[] {
  if (messages.length <= MAX_CODEX_SESSION_MESSAGES) return messages
  const tailCount = MAX_CODEX_SESSION_MESSAGES - CODEX_HEAD_MESSAGES_KEEP
  return [...messages.slice(0, CODEX_HEAD_MESSAGES_KEEP), ...messages.slice(-tailCount)]
}

function makeSearchSnippet(text: string, query: string, radius = 80): string {
  const lowerText = text.toLowerCase()
  const lowerQuery = query.toLowerCase()
  const index = lowerText.indexOf(lowerQuery)
  if (index === -1) return clampTitle(text.replace(/\s+/g, ' '), 180)
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + query.length + radius)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end).replace(/\s+/g, ' ')}${suffix}`
}

function extractMessagesFromCodexLine(line: CodexLine): {
  kind: 'event' | 'response'
  message: RawCodexMessage
} | null {
  const payload = line.payload
  const validPayload = Boolean(payload && typeof payload === 'object' && !Array.isArray(payload))
  const timestamp = line.timestamp
  const tsMs = typeof timestamp === 'string' && timestamp ? Date.parse(timestamp) : NaN
  if (!validPayload || !payload || !Number.isFinite(tsMs) || typeof timestamp !== 'string') return null

  if (line.type === 'event_msg') {
    if (payload.type === 'user_message' && typeof payload.message === 'string') {
      const text = clampCodexMessageText(payload.message.trim())
      if (text && !isSetupMessage(text)) {
        return { kind: 'event', message: { role: 'user', timestamp, text } }
      }
    } else if (payload.type === 'agent_message' && typeof payload.message === 'string') {
      const text = clampCodexMessageText(payload.message.trim())
      if (text) {
        return { kind: 'event', message: { role: 'assistant', timestamp, text } }
      }
    }
  } else if (line.type === 'response_item') {
    if (payload.type === 'message' && (payload.role === 'user' || payload.role === 'assistant')) {
      const text = clampCodexMessageText(textContent(payload.content))
      if (text && !(payload.role === 'user' && isSetupMessage(text))) {
        return { kind: 'response', message: { role: payload.role, timestamp, text } }
      }
    }
  }
  return null
}

function selectCodexMessagesByRole(
  eventMessages: RawCodexMessage[],
  responseMessages: RawCodexMessage[],
): RawCodexMessage[] {
  return (['user', 'assistant'] as const)
    .flatMap((role) => {
      const events = eventMessages.filter((message) => message.role === role)
      return events.length ? events : responseMessages.filter((message) => message.role === role)
    })
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
}

function buildToolArtifacts(
  sessionId: string,
  toolCalls: Array<{ timestamp: string; name: string; detail: string }>,
): ArtifactRecord[] {
  const toolArtifactMap = new Map<string, ArtifactRecord>()
  for (const { timestamp, name, detail } of toolCalls) {
    const clippedDetail = clampTitle(detail || name, 140)
    const key = `${name}:${clippedDetail}`
    const existing = toolArtifactMap.get(key)
    if (existing) {
      existing.occurrenceCount = (existing.occurrenceCount ?? 1) + 1
      if (!existing.firstSeenAt || timestamp < existing.firstSeenAt) existing.firstSeenAt = timestamp
      if (!existing.lastSeenAt || timestamp > existing.lastSeenAt) existing.lastSeenAt = timestamp
      if (existing.eventTimestamps) {
        if (existing.eventTimestamps.length < 64) existing.eventTimestamps.push(timestamp)
        else existing.eventTimestamps[63] = timestamp
      }
      continue
    }
    if (toolArtifactMap.size >= MAX_CODEX_TOOL_ARTIFACTS) continue
    toolArtifactMap.set(key, {
      id: stableId('artifact', `${sessionId}:tool:${key}`),
      sessionId,
      kind: 'tool_call',
      label: `${name} tool call`,
      detail: clippedDetail,
      evidence: 'mentioned',
      occurrenceCount: 1,
      firstSeenAt: timestamp,
      lastSeenAt: timestamp,
      eventTimestamps: [timestamp],
    })
  }
  return [...toolArtifactMap.values()]
}

async function parseOversizedCodexTranscript(
  transcriptPath: string,
  fileSize: number,
  fileMtimeMs: number,
  deps: Pick<ParseTranscriptDeps, 'resolveProjectRoot' | 'projectIdForRoot'>,
  options: ParseCodexOptions,
): Promise<TranscriptParseResult | null> {
  let metadata: Record<string, unknown> | undefined
  let lastTimestamp = ''
  let lastTimestampMs = -Infinity
  const headEventMessages: RawCodexMessage[] = []
  const headResponseMessages: RawCodexMessage[] = []
  const toolCalls: Array<{ timestamp: string; name: string; detail: string }> = []

  let skippedOversizedHeader = false
  const ingestLine = (
    rawLine: string,
    eventBucket: RawCodexMessage[],
    responseBucket: RawCodexMessage[],
    maxBucket: number,
    keepTailOnly: boolean,
  ) => {
    if (!rawLine) return
    const mayBeHeader = !metadata && isCodexSessionMetaLine(rawLine)
    const maxAllowed = mayBeHeader ? MAX_CODEX_HEADER_LINE_CHARS : MAX_CODEX_LINE_CHARS
    if (rawLine.length > maxAllowed) {
      if (mayBeHeader) skippedOversizedHeader = true
      return
    }
    let line: CodexLine
    try {
      line = JSON.parse(rawLine) as CodexLine
    } catch {
      return
    }
    if (!line || typeof line !== 'object') return
    const payload = line.payload
    const validPayload = Boolean(payload && typeof payload === 'object' && !Array.isArray(payload))
    if (line.type === 'session_meta' && !metadata && validPayload && payload) {
      metadata = payload
    }
    const timestamp = line.timestamp
    const tsMs = typeof timestamp === 'string' && timestamp ? Date.parse(timestamp) : NaN
    if (Number.isFinite(tsMs) && typeof timestamp === 'string' && tsMs > lastTimestampMs) {
      lastTimestampMs = tsMs
      lastTimestamp = timestamp
    }
    const extracted = extractMessagesFromCodexLine(line)
    if (extracted) {
      const target = extracted.kind === 'event' ? eventBucket : responseBucket
      if (keepTailOnly) {
        target.push(extracted.message)
        if (target.length > maxBucket * 2) {
          target.splice(0, target.length - maxBucket)
        }
      } else if (target.length < maxBucket) {
        target.push(extracted.message)
      }
    } else if (
      validPayload
      && payload
      && line.type === 'response_item'
      && (payload.type === 'function_call' || payload.type === 'custom_tool_call')
      && Number.isFinite(tsMs)
      && typeof timestamp === 'string'
    ) {
      toolCalls.push({
        timestamp,
        name: typeof payload.name === 'string' ? payload.name : 'tool',
        detail: clampTitle(toolDetail(payload), 140),
      })
      if (toolCalls.length > MAX_CODEX_TOOL_ARTIFACTS * 2) {
        toolCalls.splice(0, toolCalls.length - MAX_CODEX_TOOL_ARTIFACTS)
      }
    }
  }

  // Stream a complete bounded head (up to 4 MiB so large first-line session_meta headers
  // up to MAX_CODEX_LINE_CHARS are never truncated) and stop early once metadata + opening
  // messages have been captured past 256 KiB.
  const headEnd = Math.max(0, Math.min(fileSize, OVERSIZED_HEAD_MAX_BYTES) - 1)
  const headStream = createReadStream(transcriptPath, { start: 0, end: headEnd, encoding: 'utf8' })
  const headReader = createInterface({ input: headStream, crlfDelay: Infinity })
  let headCharsRead = 0
  let metadataFoundAtChars = -1
  try {
    for await (const rawLine of headReader) {
      headCharsRead += rawLine.length + 1
      ingestLine(rawLine, headEventMessages, headResponseMessages, CODEX_HEAD_MESSAGES_KEEP * 2, false)
      if (metadata) {
        if (metadataFoundAtChars < 0) metadataFoundAtChars = headCharsRead
        const haveOpeningMessages =
          headEventMessages.length >= CODEX_HEAD_MESSAGES_KEEP
          || headResponseMessages.length >= CODEX_HEAD_MESSAGES_KEEP
        if (haveOpeningMessages || headCharsRead - metadataFoundAtChars >= OVERSIZED_HEAD_MIN_BYTES) {
          break
        }
      }
    }
  } finally {
    headReader.close()
    headStream.destroy()
  }

  const sessionId = typeof metadata?.id === 'string' ? metadata.id : ''
  const cwd = typeof metadata?.cwd === 'string' ? metadata.cwd : ''
  if (!sessionId || !path.isAbsolute(cwd) || isInternalGogoagentTempCwd(cwd)) {
    if (!metadata && skippedOversizedHeader) {
      console.warn(
        `[gogoagent] Skipping Codex rollout whose session_meta header exceeds the ${MAX_CODEX_HEADER_LINE_CHARS}-byte supported limit: ${transcriptPath}`,
      )
    }
    return null
  }

  const git = metadata?.git && typeof metadata.git === 'object'
    ? metadata.git as Record<string, unknown>
    : undefined
  const gitBranch = typeof git?.branch === 'string' ? git.branch : undefined
  const startedAt = typeof metadata?.timestamp === 'string' ? metadata.timestamp : lastTimestamp
  const startedAtMs = startedAt ? Date.parse(startedAt) : NaN
  if (!startedAt || !Number.isFinite(startedAtMs)) return null

  // Stream bounded tail window (last 8 MiB) without loading the full file into memory.
  const tailStart = Math.max(0, fileSize - OVERSIZED_TAIL_BYTES)
  const tailEventMessages: RawCodexMessage[] = []
  const tailResponseMessages: RawCodexMessage[] = []
  const tailLimit = MAX_CODEX_SESSION_MESSAGES - CODEX_HEAD_MESSAGES_KEEP
  const tailStream = createReadStream(transcriptPath, { start: tailStart, encoding: 'utf8' })
  const tailReader = createInterface({ input: tailStream, crlfDelay: Infinity })
  let skippedPartialFirstLine = tailStart === 0
  try {
    for await (const rawLine of tailReader) {
      if (!skippedPartialFirstLine) {
        skippedPartialFirstLine = true
        continue
      }
      ingestLine(rawLine, tailEventMessages, tailResponseMessages, tailLimit, true)
    }
  } finally {
    tailReader.close()
    tailStream.destroy()
  }

  // An unseen middle section can contain real follow-ups. Only classify
  // historical helpers in the full parser below.
  const headSelected = selectCodexMessagesByRole(headEventMessages, headResponseMessages).slice(0, CODEX_HEAD_MESSAGES_KEEP)
  const tailSelected = selectCodexMessagesByRole(tailEventMessages, tailResponseMessages).slice(-tailLimit)

  // If caller asked to open a search match around a specific message/timestamp inside the gap,
  // stream-extract a small bounded context window around it preserving deterministic search IDs.
  const aroundMessages: Array<RawCodexMessage & { deterministicId?: string }> = []
  if (options.aroundTimestamp || options.aroundMessageId) {
    const targetMs = options.aroundTimestamp ? Date.parse(options.aroundTimestamp) : Number.NaN
    const preBuffer: Array<RawCodexMessage & { deterministicId: string }> = []
    const postBuffer: Array<RawCodexMessage & { deterministicId: string }> = []
    let hitTarget = false
    let streamIdx = 0
    const scanStream = createReadStream(transcriptPath, { encoding: 'utf8' })
    const scanReader = createInterface({ input: scanStream, crlfDelay: Infinity })
    const preferEvent = headEventMessages.length > 0 || tailEventMessages.length > 0
    try {
      for await (const rawLine of scanReader) {
        if (!rawLine || rawLine.length > MAX_CODEX_LINE_CHARS) continue
        let line: CodexLine
        try {
          line = JSON.parse(rawLine) as CodexLine
        } catch {
          continue
        }
        const extracted = extractMessagesFromCodexLine(line)
        if (!extracted) continue
        if (preferEvent && extracted.kind !== 'event') continue
        if (!preferEvent && extracted.kind !== 'response') continue
        const idx = streamIdx++
        const deterministicId = stableId('message', `${sessionId}:${extracted.message.timestamp}:${idx}`)
        const entry = { ...extracted.message, deterministicId }
        const msgMs = Date.parse(extracted.message.timestamp)
        if (!hitTarget) {
          preBuffer.push(entry)
          if (preBuffer.length > 25) preBuffer.shift()
          const matchedById = Boolean(options.aroundMessageId && deterministicId === options.aroundMessageId)
          const matchedByTs = Boolean(
            !options.aroundMessageId
            && options.aroundTimestamp
            && (extracted.message.timestamp === options.aroundTimestamp || (Number.isFinite(targetMs) && Number.isFinite(msgMs) && msgMs >= targetMs)),
          )
          if (matchedById || matchedByTs) {
            hitTarget = true
          }
        } else {
          postBuffer.push(entry)
          if (postBuffer.length >= 25) break
        }
      }
    } finally {
      scanReader.close()
      scanStream.destroy()
    }
    if (hitTarget) aroundMessages.push(...preBuffer, ...postBuffer)
  }

  const seenKeys = new Set<string>()
  const combinedRaw: Array<RawCodexMessage & { deterministicId?: string }> = []
  // Put aroundMessages first in dedup priority so their deterministic search IDs win.
  for (const msg of [...aroundMessages, ...headSelected, ...tailSelected]) {
    const key = `${msg.timestamp}|${msg.role}|${msg.text.slice(0, 120)}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    combinedRaw.push(msg)
  }
  combinedRaw.sort((a, b) => a.timestamp.localeCompare(b.timestamp))

  let firstUserText = ''
  const messages: SessionMessageRecord[] = combinedRaw.map((msg, index) => {
    if (msg.role === 'user' && !firstUserText) {
      firstUserText = msg.text.slice(0, 2_000).replace(/\s+/g, ' ').trim()
    }
    return {
      id: msg.deterministicId ?? stableId('message', `${sessionId}:oversized:${msg.timestamp}:${index}`),
      sessionId,
      role: msg.role,
      timestamp: msg.timestamp,
      text: msg.text,
    }
  })

  const fallbackUpdatedAt = Number.isFinite(fileMtimeMs) && fileMtimeMs > startedAtMs
    ? new Date(fileMtimeMs).toISOString()
    : startedAt
  const updatedAt = lastTimestampMs > startedAtMs ? lastTimestamp : fallbackUpdatedAt

  const artifacts = buildToolArtifacts(sessionId, toolCalls)
  const projectRoot = await deps.resolveProjectRoot(cwd)
  const projectId = deps.projectIdForRoot(projectRoot)
  artifacts.push({
    id: stableId('artifact', `${sessionId}:cwd:${cwd}`),
    sessionId,
    kind: 'cwd',
    label: 'Working directory',
    path: cwd,
    evidence: 'workspace_root',
    firstSeenAt: startedAt,
    lastSeenAt: updatedAt,
    eventTimestamps: [startedAt, updatedAt],
  })
  if (projectRoot !== cwd) {
    artifacts.push({
      id: stableId('artifact', `${sessionId}:root:${projectRoot}`),
      sessionId,
      kind: 'directory',
      label: 'Inferred project root',
      path: projectRoot,
      evidence: 'workspace_root',
      firstSeenAt: startedAt,
      lastSeenAt: updatedAt,
      eventTimestamps: [startedAt, updatedAt],
    })
  }

  const candidates = extractCandidates(sessionId, messages)
  const historyGap: SessionHistoryGap = {
    afterIndex: headSelected.length,
    omittedCount: 0,
    totalCount: messages.length,
    oversized: true,
    canLoadFull: false,
  }

  return {
    session: {
      id: sessionId,
      projectId,
      agentKind: 'codex',
      title: inferSessionTitle(firstUserText, { repoRoot: projectRoot, branch: gitBranch, startedAt }),
      cwd,
      transcriptPath,
      partialHistory: true,
      status: 'archived',
      startedAt,
      updatedAt,
      messageCount: messages.length,
      toolCallCount: toolCalls.length,
      lessonCount: candidates.filter((candidate) => candidate.kind === 'lesson').length,
      gitBranch,
    },
    artifacts,
    messages,
    candidates,
    historyGap,
  }
}

export async function parseCodexTranscript(
  transcriptPath: string,
  deps: Pick<ParseTranscriptDeps, 'resolveProjectRoot' | 'projectIdForRoot'>,
  options: ParseCodexOptions = {},
): Promise<TranscriptParseResult | null> {
  const fileStat = await stat(transcriptPath).catch(() => null)
  if (!fileStat || !fileStat.isFile()) return null

  const maxFullBytes = options.maxFullScanBytes ?? MAX_CODEX_TRANSCRIPT_BYTES
  if (fileStat.size > maxFullBytes) {
    return parseOversizedCodexTranscript(transcriptPath, fileStat.size, fileStat.mtimeMs, deps, options)
  }

  const eventMessages: RawCodexMessage[] = []
  const responseMessages: RawCodexMessage[] = []
  const toolCalls: Array<{ timestamp: string; name: string; detail: string }> = []
  let metadata: Record<string, unknown> | undefined
  let lastTimestamp = ''
  let lastTimestampMs = -Infinity
  const maxItems = options.includeAllMessages ? 200_000 : MAX_CODEX_ITEMS
  let truncatedByItemCap = false
  let skippedOversizedHeader = false
  let skippedLongLine = false

  const stream = createReadStream(transcriptPath, { encoding: 'utf8' })
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const rawLine of reader) {
      const mayBeHeader = !metadata && isCodexSessionMetaLine(rawLine)
      const maxAllowed = mayBeHeader ? MAX_CODEX_HEADER_LINE_CHARS : MAX_CODEX_LINE_CHARS
      if (rawLine.length > maxAllowed) {
        if (mayBeHeader) skippedOversizedHeader = true
        skippedLongLine = true
        continue
      }
      let line: CodexLine
      try {
        line = JSON.parse(rawLine) as CodexLine
      } catch {
        continue
      }
      if (!line || typeof line !== 'object') continue
      const payload = line.payload
      const validPayload = Boolean(payload && typeof payload === 'object' && !Array.isArray(payload))
      if (line.type === 'session_meta' && !metadata && validPayload && payload) {
        metadata = payload
        const metaCwd = typeof payload.cwd === 'string' ? payload.cwd : ''
        if (isInternalGogoagentTempCwd(metaCwd)) return null
      }
      const timestamp = line.timestamp
      const tsMs = typeof timestamp === 'string' && timestamp ? Date.parse(timestamp) : NaN
      if (!Number.isFinite(tsMs) || typeof timestamp !== 'string') continue
      if (tsMs > lastTimestampMs) {
        lastTimestampMs = tsMs
        lastTimestamp = timestamp
      }
      if (!validPayload || !payload) continue
      if (line.type === 'event_msg') {
        if (payload.type === 'user_message' && typeof payload.message === 'string') {
          if (eventMessages.length < maxItems) {
            eventMessages.push({ role: 'user', timestamp, text: clampCodexMessageText(payload.message.trim()) })
          } else {
            truncatedByItemCap = true
          }
        } else if (payload.type === 'agent_message' && typeof payload.message === 'string') {
          if (eventMessages.length < maxItems) {
            eventMessages.push({ role: 'assistant', timestamp, text: clampCodexMessageText(payload.message.trim()) })
          } else {
            truncatedByItemCap = true
          }
        }
      } else if (line.type === 'response_item') {
        if (payload.type === 'message' && (payload.role === 'user' || payload.role === 'assistant')) {
          if (responseMessages.length < maxItems) {
            responseMessages.push({ role: payload.role, timestamp, text: clampCodexMessageText(textContent(payload.content)) })
          } else {
            truncatedByItemCap = true
          }
        } else if ((payload.type === 'function_call' || payload.type === 'custom_tool_call') && toolCalls.length < MAX_CODEX_ITEMS) {
          toolCalls.push({
            timestamp,
            name: typeof payload.name === 'string' ? payload.name : 'tool',
            detail: clampTitle(toolDetail(payload), 140),
          })
        }
      }
    }
  } finally {
    reader.close()
    stream.destroy()
  }
  const sessionId = typeof metadata?.id === 'string' ? metadata.id : ''
  const cwd = typeof metadata?.cwd === 'string' ? metadata.cwd : ''
  if (!sessionId || !path.isAbsolute(cwd) || isInternalGogoagentTempCwd(cwd)) {
    if (!metadata && skippedOversizedHeader) {
      console.warn(
        `[gogoagent] Skipping Codex rollout whose session_meta header exceeds the ${MAX_CODEX_HEADER_LINE_CHARS}-byte supported limit: ${transcriptPath}`,
      )
    }
    return null
  }

  const git = metadata?.git && typeof metadata.git === 'object'
    ? metadata.git as Record<string, unknown>
    : undefined
  const gitBranch = typeof git?.branch === 'string' ? git.branch : undefined
  const startedAt = typeof metadata?.timestamp === 'string' ? metadata.timestamp : lastTimestamp
  const startedAtMs = startedAt ? Date.parse(startedAt) : NaN
  if (!startedAt || !Number.isFinite(startedAtMs)) return null

  const updatedAt = lastTimestampMs > startedAtMs ? lastTimestamp : startedAt
  if (!truncatedByItemCap && !skippedLongLine && isLegacyHelperRun(metadata, eventMessages, responseMessages)) {
    options.onLegacyHelper?.({ bucket: helperTimeBucket({ cwd, gitBranch }), startedAt, updatedAt })
    return null
  }
  let firstUserText = ''
  const messageSource = selectCodexMessagesByRole(eventMessages, responseMessages)
  const allMessages: SessionMessageRecord[] = messageSource
    .filter(({ role, text }) => Boolean(text) && !(role === 'user' && isSetupMessage(text)))
    .map(({ role, text, timestamp }, index) => {
      if (role === 'user' && !firstUserText) firstUserText = text.slice(0, 2_000).replace(/\s+/g, ' ').trim()
      return { id: stableId('message', `${sessionId}:${timestamp}:${index}`), sessionId, role, timestamp, text }
    })
  const totalMessageCount = allMessages.length
  if (!totalMessageCount && !toolCalls.length) return null

  const returnAll = Boolean(options.includeAllMessages) || (
    Boolean(options.aroundMessageId || options.aroundTimestamp) && allMessages.length <= 5_000
  )
  let messages: SessionMessageRecord[]
  if (returnAll) {
    messages = allMessages
  } else if (options.aroundMessageId || options.aroundTimestamp) {
    const baseWindow = capCodexMessages(allMessages)
    const targetIdx = allMessages.findIndex(
      (m) =>
        (options.aroundMessageId && m.id === options.aroundMessageId)
        || (options.aroundTimestamp && m.timestamp === options.aroundTimestamp),
    )
    if (targetIdx >= 0 && !baseWindow.some((m) => m.id === allMessages[targetIdx].id)) {
      const aroundSlice = allMessages.slice(Math.max(0, targetIdx - 30), Math.min(allMessages.length, targetIdx + 31))
      const byId = new Map<string, SessionMessageRecord>()
      for (const m of [...baseWindow.slice(0, CODEX_HEAD_MESSAGES_KEEP), ...aroundSlice, ...baseWindow.slice(CODEX_HEAD_MESSAGES_KEEP)]) {
        byId.set(m.id, m)
      }
      messages = [...byId.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    } else {
      messages = baseWindow
    }
  } else {
    messages = capCodexMessages(allMessages)
  }
  const omittedCount = Math.max(0, totalMessageCount - messages.length)
  const historyGap: SessionHistoryGap | undefined =
    omittedCount > 0 || truncatedByItemCap
      ? {
          afterIndex: CODEX_HEAD_MESSAGES_KEEP,
          omittedCount,
          totalCount: totalMessageCount,
          canLoadFull: !options.includeAllMessages,
        }
      : undefined

  const artifacts = buildToolArtifacts(sessionId, toolCalls)
  const projectRoot = await deps.resolveProjectRoot(cwd)
  const projectId = deps.projectIdForRoot(projectRoot)
  artifacts.push({
    id: stableId('artifact', `${sessionId}:cwd:${cwd}`),
    sessionId,
    kind: 'cwd',
    label: 'Working directory',
    path: cwd,
    evidence: 'workspace_root',
    firstSeenAt: startedAt,
    lastSeenAt: updatedAt,
    eventTimestamps: [startedAt, updatedAt],
  })
  if (projectRoot !== cwd) {
    artifacts.push({
      id: stableId('artifact', `${sessionId}:root:${projectRoot}`),
      sessionId,
      kind: 'directory',
      label: 'Inferred project root',
      path: projectRoot,
      evidence: 'workspace_root',
      firstSeenAt: startedAt,
      lastSeenAt: updatedAt,
      eventTimestamps: [startedAt, updatedAt],
    })
  }
  const candidates = extractCandidates(sessionId, messages)
  return {
    session: {
      id: sessionId,
      projectId,
      agentKind: 'codex',
      title: inferSessionTitle(firstUserText, { repoRoot: projectRoot, branch: gitBranch, startedAt }),
      cwd,
      transcriptPath,
      ...(historyGap ? { partialHistory: true, omittedMessageCount: omittedCount } : {}),
      status: 'archived',
      startedAt,
      updatedAt,
      messageCount: totalMessageCount,
      toolCallCount: toolCalls.length,
      lessonCount: candidates.filter((candidate) => candidate.kind === 'lesson').length,
      gitBranch,
    },
    artifacts,
    messages,
    candidates,
    ...(historyGap ? { historyGap } : {}),
  }
}

export async function searchCodexTranscriptFile(
  transcriptPath: string,
  sessionId: string,
  query: string,
  maxMatches = 40,
): Promise<MessageSearchResult[]> {
  const lowerQuery = query.toLowerCase()
  if (!lowerQuery) return []

  const eventMatches: Array<{ role: 'user' | 'assistant'; timestamp: string; text: string; index: number }> = []
  const responseMatches: Array<{ role: 'user' | 'assistant'; timestamp: string; text: string; index: number }> = []
  let hasEventUser = false
  let hasEventAssistant = false
  let eventCount = 0
  let responseCount = 0

  const stream = createReadStream(transcriptPath, { encoding: 'utf8' })
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const rawLine of reader) {
      if (!rawLine || rawLine.length > MAX_CODEX_LINE_CHARS) continue
      let line: CodexLine
      try {
        line = JSON.parse(rawLine) as CodexLine
      } catch {
        continue
      }
      const extracted = extractMessagesFromCodexLine(line)
      if (!extracted) continue
      const { kind, message } = extracted
      if (kind === 'event') {
        if (message.role === 'user') hasEventUser = true
        else hasEventAssistant = true
        const idx = eventCount++
        if (message.text.toLowerCase().includes(lowerQuery) && eventMatches.length < maxMatches * 2) {
          eventMatches.push({ ...message, index: idx })
        }
      } else {
        const idx = responseCount++
        if (message.text.toLowerCase().includes(lowerQuery) && responseMatches.length < maxMatches * 2) {
          responseMatches.push({ ...message, index: idx })
        }
      }
    }
  } catch {
    return []
  } finally {
    reader.close()
    stream.destroy()
  }

  const totalSelected = (hasEventUser && hasEventAssistant)
    ? eventCount
    : (!hasEventUser && !hasEventAssistant)
      ? responseCount
      : Math.max(eventCount, responseCount)
  const tailStartIndex = totalSelected > MAX_CODEX_SESSION_MESSAGES
    ? totalSelected - (MAX_CODEX_SESSION_MESSAGES - CODEX_HEAD_MESSAGES_KEEP)
    : totalSelected

  const chosen = [
    ...(hasEventUser
      ? eventMatches.filter((m) => m.role === 'user')
      : responseMatches.filter((m) => m.role === 'user')),
    ...(hasEventAssistant
      ? eventMatches.filter((m) => m.role === 'assistant')
      : responseMatches.filter((m) => m.role === 'assistant')),
  ].sort((a, b) => b.timestamp.localeCompare(a.timestamp))

  return chosen.slice(0, maxMatches).map((m) => ({
    sessionId,
    messageId: stableId('message', `${sessionId}:${m.timestamp}:${m.index}`),
    role: m.role,
    timestamp: m.timestamp,
    snippet: makeSearchSnippet(m.text, query),
    ...(m.index >= CODEX_HEAD_MESSAGES_KEEP && m.index < tailStartIndex ? { inGap: true } : {}),
  }))
}
