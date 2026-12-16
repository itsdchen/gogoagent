import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createInterface } from 'node:readline'
import type {
  ArtifactEvidence,
  ArtifactKind,
  ArtifactRecord,
  ExtractionCandidate,
  MessageSearchResult,
  SessionHistoryGap,
  SessionMessageRecord,
  SessionRecord,
  SessionStatus,
} from '@gogoagent/shared'
import { extractCandidates } from './extractCandidates.js'
import { inferSessionTitle } from './inferTitle.js'
import { clampTitle, roleForLine, stableId } from './utils.js'

export interface HistoryEntry {
  display?: string
  timestamp?: number
  project?: string
  sessionId?: string
}

export interface SessionMeta {
  pid?: number
  sessionId?: string
  cwd?: string
  startedAt?: number
}

export interface TranscriptCandidateCounts {
  decision: number
  rule: number
  todo: number
  lesson: number
}

export interface TranscriptParseResult {
  session: SessionRecord
  artifacts: ArtifactRecord[]
  messages: SessionMessageRecord[]
  candidates: ExtractionCandidate[]
  candidateCounts?: TranscriptCandidateCounts
  contentMode?: 'full' | 'index'
  historyGap?: SessionHistoryGap
  mentionedUuids?: string[]
  terminalMetadataPath?: string
  terminalResumeSessionId?: string
  terminalEndedAt?: string
}

const INDEX_OPENER_LIMIT = 5
const INDEX_OPENER_CHARS = 400
const INDEX_MAX_ARTIFACTS = 200
const INDEX_MAX_MENTIONED_UUIDS = 64
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi

function clipIndexOpenerText(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= INDEX_OPENER_CHARS) return normalized
  return `${normalized.slice(0, INDEX_OPENER_CHARS - 1).trimEnd()}…`
}

export function extractMentionedUuidsFromText(text: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  UUID_RE.lastIndex = 0
  for (const match of text.matchAll(UUID_RE)) {
    const id = match[0].toLowerCase()
    if (seen.has(id)) continue
    seen.add(id)
    found.push(id)
    if (found.length >= INDEX_MAX_MENTIONED_UUIDS) break
  }
  return found
}

export function computeCandidateCounts(candidates: ExtractionCandidate[]): TranscriptCandidateCounts {
  const counts: TranscriptCandidateCounts = { decision: 0, rule: 0, todo: 0, lesson: 0 }
  for (const candidate of candidates) {
    if (candidate.kind === 'decision') counts.decision += 1
    else if (candidate.kind === 'rule') counts.rule += 1
    else if (candidate.kind === 'todo') counts.todo += 1
    else if (candidate.kind === 'lesson') counts.lesson += 1
  }
  return counts
}

/**
 * Strips bulky per-session message bodies, noisy `mentioned` path artifacts, and
 * extraction candidates so the global in-memory & disk index stays a few KB per
 * session. Full content is hydrated on demand from the durable transcript/log file.
 */
export function compactTranscriptParseResult(full: TranscriptParseResult): TranscriptParseResult {
  if (full.contentMode === 'index') return full

  const candidateCounts = full.candidateCounts ?? computeCandidateCounts(full.candidates)
  const indexArtifacts = full.artifacts
    .filter((artifact) => (
      artifact.evidence === 'workspace_root'
      || artifact.evidence === 'touched'
      || artifact.evidence === 'inspected'
      || artifact.kind === 'terminal_log'
    ))
    .slice(0, INDEX_MAX_ARTIFACTS)

  // Retain the exact opener slice needed by workstream label hashing & fallback titles.
  const openerCandidates = full.messages.filter((message) => message.role === 'user' || message.role === 'terminal')
  const indexMessages: SessionMessageRecord[] = openerCandidates
    .slice(0, INDEX_OPENER_LIMIT)
    .map((message) => ({
      ...message,
      text: clipIndexOpenerText(message.text),
    }))
  const hasNonCaveatUser = indexMessages.some(
    (message) => message.role === 'user' && message.text && !message.text.startsWith('<local-command-caveat>'),
  )
  if (!hasNonCaveatUser) {
    const firstRealUser = openerCandidates
      .slice(INDEX_OPENER_LIMIT)
      .find((message) => message.role === 'user' && message.text && !message.text.startsWith('<local-command-caveat>'))
    if (firstRealUser) {
      indexMessages.push({
        ...firstRealUser,
        text: clipIndexOpenerText(firstRealUser.text),
      })
    }
  }

  return {
    session: full.session,
    artifacts: indexArtifacts,
    messages: indexMessages,
    candidates: [],
    candidateCounts,
    contentMode: 'index',
    ...(full.mentionedUuids?.length ? { mentionedUuids: full.mentionedUuids } : {}),
    ...(full.terminalMetadataPath ? { terminalMetadataPath: full.terminalMetadataPath } : {}),
    ...(full.terminalResumeSessionId ? { terminalResumeSessionId: full.terminalResumeSessionId } : {}),
    ...(full.terminalEndedAt ? { terminalEndedAt: full.terminalEndedAt } : {}),
  }
}

function sumUsage(usage: Record<string, unknown> | undefined) {
  if (!usage) return 0
  const keys = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']
  return keys.reduce((total, key) => total + (typeof usage[key] === 'number' ? (usage[key] as number) : 0), 0)
}

function artifactKey(sessionId: string, kind: ArtifactKind, value: string) {
  return `${sessionId}::${kind}::${value}`
}

const MAX_MESSAGE_TEXT_CHARS = 32_000
const MAX_SESSION_MESSAGES = 1_500
const HEAD_MESSAGES_KEEP = 20
const MAX_MENTIONED_ARTIFACTS = 400
const MAX_CLAUDE_TAIL_READ_BYTES = 32 * 1024 * 1024
const MAX_TOTAL_ARTIFACTS = 2_000

function clampMessageText(text: string): string {
  if (text.length <= MAX_MESSAGE_TEXT_CHARS) return text
  return `${text.slice(0, MAX_MESSAGE_TEXT_CHARS)}\n… [truncated]`
}

function capSessionMessages(messages: SessionMessageRecord[]): SessionMessageRecord[] {
  if (messages.length <= MAX_SESSION_MESSAGES) return messages
  const tailCount = MAX_SESSION_MESSAGES - HEAD_MESSAGES_KEEP
  return [...messages.slice(0, HEAD_MESSAGES_KEEP), ...messages.slice(-tailCount)]
}

const evidenceRank: Record<ArtifactEvidence, number> = {
  mentioned: 1,
  inspected: 2,
  touched: 3,
  workspace_root: 4,
}

function withArtifactEvent<T extends ArtifactRecord>(artifact: T, timestamp?: string): T {
  artifact.occurrenceCount = artifact.occurrenceCount ?? 1
  if (timestamp) {
    artifact.firstSeenAt = artifact.firstSeenAt ?? timestamp
    artifact.lastSeenAt = artifact.lastSeenAt && artifact.lastSeenAt > timestamp ? artifact.lastSeenAt : timestamp
    artifact.eventTimestamps = [...(artifact.eventTimestamps ?? []), timestamp]
  }
  return artifact
}

function upsertArtifact(
  artifactMap: Map<string, ArtifactRecord>,
  artifact: ArtifactRecord,
  counters?: { mentioned: number },
) {
  const key = artifactKey(
    artifact.sessionId,
    artifact.kind,
    `${artifact.path ?? artifact.detail ?? artifact.label}:${artifact.evidence ?? 'mentioned'}`,
  )
  const existing = artifactMap.get(key)
  if (!existing) {
    const evidence = artifact.evidence ?? 'mentioned'
    if (evidence !== 'workspace_root') {
      if (artifactMap.size >= MAX_TOTAL_ARTIFACTS) return
      if (evidence === 'mentioned' && counters && counters.mentioned >= MAX_MENTIONED_ARTIFACTS) return
    }
    if (evidence === 'mentioned' && counters) counters.mentioned += 1
    artifactMap.set(key, {
      ...artifact,
      occurrenceCount: artifact.occurrenceCount ?? Math.max(1, artifact.eventTimestamps?.length ?? 0),
    })
    return
  }

  existing.occurrenceCount = (existing.occurrenceCount ?? 1) + (artifact.occurrenceCount ?? Math.max(1, artifact.eventTimestamps?.length ?? 0))
  if (artifact.eventTimestamps?.length) {
    if (!existing.eventTimestamps) existing.eventTimestamps = []
    for (const ts of artifact.eventTimestamps) {
      if (existing.eventTimestamps.length < 64) {
        existing.eventTimestamps.push(ts)
      } else {
        existing.eventTimestamps[63] = ts
      }
    }
  }
  if (artifact.firstSeenAt && (!existing.firstSeenAt || artifact.firstSeenAt < existing.firstSeenAt)) {
    existing.firstSeenAt = artifact.firstSeenAt
  }
  if (artifact.lastSeenAt && (!existing.lastSeenAt || artifact.lastSeenAt > existing.lastSeenAt)) {
    existing.lastSeenAt = artifact.lastSeenAt
  }
  const incomingEvidence = artifact.evidence ?? 'mentioned'
  const existingEvidence = existing.evidence ?? 'mentioned'
  if (evidenceRank[incomingEvidence] > evidenceRank[existingEvidence]) {
    existing.evidence = incomingEvidence
    existing.label = artifact.label
    existing.detail = artifact.detail ?? existing.detail
  }
}

function collectPathArtifacts(
  sessionId: string,
  content: string,
  artifactMap: Map<string, ArtifactRecord>,
  evidence: ArtifactEvidence = 'mentioned',
  timestamp?: string,
  counters?: { mentioned: number },
) {
  if (evidence === 'mentioned' && counters && counters.mentioned >= MAX_MENTIONED_ARTIFACTS) return
  const matches = content.match(/\/[A-Za-z0-9._\-\/]+/g) ?? []
  for (const rawPath of matches) {
    if (evidence === 'mentioned' && counters && counters.mentioned >= MAX_MENTIONED_ARTIFACTS) break
    const cleaned = rawPath.replace(/[.,;:!?]+$/, '')
    if (!cleaned.startsWith('/')) continue
    const kind: ArtifactKind = path.extname(cleaned) ? 'file' : 'directory'
    upsertArtifact(artifactMap, withArtifactEvent({
      id: stableId('artifact', artifactKey(sessionId, kind, `${cleaned}:${evidence}`)),
      sessionId,
      kind,
      label: kind === 'file' ? 'Referenced file path' : 'Referenced directory path',
      path: cleaned,
      evidence,
    }, timestamp), counters)
  }
}

function collectMessageText(message: Record<string, unknown> | undefined) {
  if (!message) return ''
  if (typeof message.content === 'string') return message.content
  if (Array.isArray(message.content)) {
    return message.content
      .map((block) => {
        if (!block || typeof block !== 'object') return ''
        const typedBlock = block as Record<string, unknown>
        if (typedBlock.type === 'text' && typeof typedBlock.text === 'string') return typedBlock.text
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function classifyCommandEvidence(command: string): ArtifactEvidence {
  const normalized = command.toLowerCase()
  if (/\b(cat|less|head|tail|grep|rg|find|ls|tree|stat|file|sed -n|awk|git status|git diff|git show)\b/.test(normalized)) return 'inspected'
  if (/\b(mv|cp|touch|mkdir|tee|echo\s+.*>|printf\s+.*>|sed -i|perl -pi|apply_patch|patch|git apply|git commit|chmod|chown)\b/.test(normalized)) return 'touched'
  return 'mentioned'
}

function classifyToolEvidence(toolName: string, input: Record<string, unknown> | undefined): ArtifactEvidence {
  const normalized = toolName.toLowerCase()
  if (/(write|edit|patch|multiedit)/.test(normalized)) return 'touched'
  if (/(read|view|grep|glob|search|find|bash)/.test(normalized)) {
    const command = typeof input?.command === 'string' ? input.command : ''
    return command ? classifyCommandEvidence(command) : 'inspected'
  }
  return 'mentioned'
}

function collectToolInputArtifacts(
  sessionId: string,
  toolName: string,
  input: Record<string, unknown> | undefined,
  artifactMap: Map<string, ArtifactRecord>,
  timestamp?: string,
  counters?: { mentioned: number },
) {
  if (!input) return
  const evidence = classifyToolEvidence(toolName, input)
  const candidateKeys = ['path', 'file_path', 'target_file', 'cwd', 'directory']

  for (const key of candidateKeys) {
    const value = input[key]
    if (typeof value === 'string' && value.startsWith('/')) {
      const kind: ArtifactKind = path.extname(value) ? 'file' : 'directory'
      upsertArtifact(artifactMap, withArtifactEvent({
        id: stableId('artifact', artifactKey(sessionId, kind, `${value}:${evidence}`)),
        sessionId,
        kind,
        label: evidence === 'touched' ? 'Touched path from tool input' : 'Tool input path',
        path: value,
        evidence,
      }, timestamp), counters)
    }
  }

  const command = typeof input.command === 'string' ? input.command : undefined
  if (command) collectPathArtifacts(sessionId, command, artifactMap, classifyCommandEvidence(command), timestamp, counters)
}

export interface ParseTranscriptDeps {
  readJsonlLines: <T>(filePath: string) => Promise<T[]>
  resolveProjectRoot: (cwd: string) => Promise<string>
  projectIdForRoot: (rootPath: string) => string
}

export interface ParseTranscriptOptions {
  includeAllMessages?: boolean
  aroundMessageId?: string
  aroundTimestamp?: string
}

export async function parseTranscript(
  transcriptPath: string,
  historyIndex: Map<string, HistoryEntry[]>,
  sessionMeta: Map<string, SessionMeta>,
  todoCounts: Map<string, number>,
  deps: ParseTranscriptDeps,
  options: ParseTranscriptOptions = {},
): Promise<TranscriptParseResult | null> {
  const fileStat = await stat(transcriptPath).catch(() => null)
  const truncatedByByteLimit = Boolean(fileStat && fileStat.isFile() && fileStat.size > MAX_CLAUDE_TAIL_READ_BYTES)
  const lines = await deps.readJsonlLines<Record<string, unknown>>(transcriptPath)
  if (!lines.length && !truncatedByByteLimit) return null

  let sessionId = ''
  let cwd = ''
  let startedAt = ''
  let updatedAt = ''
  let firstUserText = ''
  let messageCount = 0
  let toolCallCount = 0
  let tokenCount = 0
  let gitBranch = ''
  let sawActiveSessionMeta = false

  const artifactMap = new Map<string, ArtifactRecord>()
  const artifactCounters = { mentioned: 0 }
  const messages: SessionMessageRecord[] = []

  for (const line of lines) {
    const lineSessionId = typeof line.sessionId === 'string' ? line.sessionId : undefined
    const lineCwd = typeof line.cwd === 'string' ? line.cwd : undefined
    const lineTimestamp = typeof line.timestamp === 'string' ? line.timestamp : undefined
    const lineType = typeof line.type === 'string' ? line.type : undefined
    const lineGitBranch = typeof line.gitBranch === 'string' ? line.gitBranch : undefined
    const message = line.message as Record<string, unknown> | undefined

    if (!gitBranch && lineGitBranch) gitBranch = lineGitBranch
    if (!sessionId && lineSessionId) sessionId = lineSessionId
    if (!cwd && lineCwd) cwd = lineCwd
    if (!startedAt && lineTimestamp) startedAt = lineTimestamp
    if (lineTimestamp) updatedAt = lineTimestamp

    const rawText = collectMessageText(message).trim()
    if (rawText && lineTimestamp) {
      const boundedText = clampMessageText(rawText)
      messages.push({
        id: stableId('message', `${lineTimestamp}:${sessionId}:${messages.length}`),
        sessionId: sessionId || 'pending',
        role: roleForLine(lineType),
        timestamp: lineTimestamp,
        text: boundedText,
      })
      collectPathArtifacts(sessionId || 'pending', boundedText, artifactMap, 'mentioned', lineTimestamp, artifactCounters)
    }

    if (lineType === 'user' || lineType === 'assistant') messageCount += 1
    if (!firstUserText && lineType === 'user' && rawText && !rawText.startsWith('<local-command-caveat>')) {
      firstUserText = rawText.slice(0, 2_000).replace(/\s+/g, ' ').trim()
    }

    if (lineType === 'assistant' && message) {
      const usage = message.usage as Record<string, unknown> | undefined
      tokenCount += sumUsage(usage)
      const content = Array.isArray(message.content) ? message.content : []
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const typedBlock = block as Record<string, unknown>
        if (typedBlock.type === 'tool_use') {
          toolCallCount += 1
          const toolName = typeof typedBlock.name === 'string' ? typedBlock.name : 'tool'
          const input = typedBlock.input as Record<string, unknown> | undefined
          const command = typeof input?.command === 'string' ? input.command : undefined
          const description = typeof input?.description === 'string' ? input.description : undefined
          const toolEvidence = classifyToolEvidence(toolName, input)
          upsertArtifact(artifactMap, withArtifactEvent({
            id: stableId('artifact', artifactKey(sessionId || 'pending', 'tool_call', `${toolName}:${command ?? description ?? ''}:${toolEvidence}`)),
            sessionId: sessionId || 'pending',
            kind: 'tool_call',
            label: toolEvidence === 'touched' ? `${toolName} mutating tool call` : `${toolName} tool call`,
            detail: clampTitle(command ?? description ?? toolName, 140),
            evidence: toolEvidence,
          }, lineTimestamp), artifactCounters)
          collectToolInputArtifacts(sessionId || 'pending', toolName, input, artifactMap, lineTimestamp, artifactCounters)
          if (command) {
            const evidence = classifyCommandEvidence(command)
            upsertArtifact(artifactMap, withArtifactEvent({
              id: stableId('artifact', artifactKey(sessionId || 'pending', 'command', `${command}:${evidence}`)),
              sessionId: sessionId || 'pending',
              kind: 'command',
              label: evidence === 'touched' ? 'Mutating command' : 'Command',
              detail: clampTitle(command, 140),
              evidence,
            }, lineTimestamp), artifactCounters)
          }
        }
      }
    }
  }

  if (!sessionId) sessionId = path.basename(transcriptPath, '.jsonl')
  const meta = sessionMeta.get(sessionId)
  if (meta?.startedAt && !startedAt) {
    const parsedMetaStart = new Date(meta.startedAt)
    if (Number.isFinite(parsedMetaStart.getTime())) startedAt = parsedMetaStart.toISOString()
  }
  if (meta?.cwd && !cwd) cwd = meta.cwd
  sawActiveSessionMeta = Boolean(meta)

  const history = historyIndex.get(sessionId) ?? []
  if (!firstUserText) {
    const fromHistory = history.find((entry) => entry.display && entry.display.trim())?.display?.trim()
    if (fromHistory) firstUserText = fromHistory
  }

  if (!cwd) cwd = os.homedir()
  if (!startedAt) startedAt = new Date(0).toISOString()
  if (!updatedAt) updatedAt = startedAt

  const projectRoot = await deps.resolveProjectRoot(cwd)
  const projectId = deps.projectIdForRoot(projectRoot)
  const title = inferSessionTitle(firstUserText, {
    repoRoot: projectRoot,
    branch: gitBranch || undefined,
    startedAt,
  })

  upsertArtifact(artifactMap, withArtifactEvent({
    id: stableId('artifact', artifactKey(sessionId, 'cwd', cwd)),
    sessionId,
    kind: 'cwd',
    label: 'Working directory',
    path: cwd,
    evidence: 'workspace_root',
  }, updatedAt))

  if (projectRoot !== cwd) {
    upsertArtifact(artifactMap, withArtifactEvent({
      id: stableId('artifact', artifactKey(sessionId, 'directory', projectRoot)),
      sessionId,
      kind: 'directory',
      label: 'Inferred project root',
      path: projectRoot,
      evidence: 'workspace_root',
    }, updatedAt))
  }

  const todoCount = todoCounts.get(sessionId) ?? 0
  if (todoCount > 0) {
    upsertArtifact(artifactMap, {
      id: stableId('artifact', artifactKey(sessionId, 'todo', String(todoCount))),
      sessionId,
      kind: 'todo',
      label: 'Todo artifact',
      detail: `${todoCount} todo items captured by Claude Code`,
    })
  }

  const status: SessionStatus = sawActiveSessionMeta ? 'active' : 'archived'
  const allNormalizedMessages = messages.map((message) => (
    message.sessionId === 'pending' ? { ...message, sessionId } : message
  ))
  const returnAll = !truncatedByByteLimit && (
    Boolean(options.includeAllMessages)
    || (Boolean(options.aroundMessageId || options.aroundTimestamp) && allNormalizedMessages.length <= 5_000)
  )
  let normalizedMessages: SessionMessageRecord[]
  if (returnAll) {
    normalizedMessages = allNormalizedMessages
  } else if (options.aroundMessageId || options.aroundTimestamp) {
    const baseWindow = capSessionMessages(allNormalizedMessages)
    if (truncatedByByteLimit) {
      const aroundMessages = await extractClaudeMessagesAroundTarget(transcriptPath, sessionId, {
        aroundMessageId: options.aroundMessageId,
        aroundTimestamp: options.aroundTimestamp,
      })
      if (aroundMessages.length > 0) {
        const seenKeys = new Set<string>()
        const merged: SessionMessageRecord[] = []
        // Put streamed aroundMessages first so deterministic search IDs win over tail-relative IDs.
        for (const m of [...aroundMessages, ...baseWindow]) {
          const key = `${m.timestamp}|${m.role}|${m.text.slice(0, 120)}`
          if (seenKeys.has(key)) continue
          seenKeys.add(key)
          merged.push(m)
        }
        normalizedMessages = merged.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
      } else {
        normalizedMessages = baseWindow
      }
    } else {
      const targetIdx = allNormalizedMessages.findIndex(
        (m) =>
          (options.aroundMessageId && m.id === options.aroundMessageId)
          || (options.aroundTimestamp && m.timestamp === options.aroundTimestamp),
      )
      if (targetIdx >= 0 && !baseWindow.some((m) => m.id === allNormalizedMessages[targetIdx].id)) {
        const aroundSlice = allNormalizedMessages.slice(Math.max(0, targetIdx - 30), Math.min(allNormalizedMessages.length, targetIdx + 31))
        const byId = new Map<string, SessionMessageRecord>()
        for (const m of [...baseWindow.slice(0, HEAD_MESSAGES_KEEP), ...aroundSlice, ...baseWindow.slice(HEAD_MESSAGES_KEEP)]) {
          byId.set(m.id, m)
        }
        normalizedMessages = [...byId.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp))
      } else {
        normalizedMessages = baseWindow
      }
    }
  } else {
    normalizedMessages = capSessionMessages(allNormalizedMessages)
  }
  const omittedCount = Math.max(0, allNormalizedMessages.length - normalizedMessages.length)
  const historyGap: SessionHistoryGap | undefined =
    truncatedByByteLimit
      ? {
          afterIndex: allNormalizedMessages.length > MAX_SESSION_MESSAGES ? HEAD_MESSAGES_KEEP : 0,
          omittedCount,
          totalCount: allNormalizedMessages.length,
          oversized: true,
          canLoadFull: false,
        }
      : omittedCount > 0
        ? {
            afterIndex: HEAD_MESSAGES_KEEP,
            omittedCount,
            totalCount: allNormalizedMessages.length,
            canLoadFull: !options.includeAllMessages,
          }
        : undefined
  const candidates = extractCandidates(sessionId, normalizedMessages)
  const lessonCount = candidates.filter((candidate) => candidate.kind === 'lesson').length

  return {
    session: {
      id: sessionId,
      projectId,
      agentKind: 'claude',
      title,
      cwd,
      transcriptPath,
      ...(historyGap ? { partialHistory: true, omittedMessageCount: omittedCount } : {}),
      status,
      startedAt,
      updatedAt,
      messageCount,
      toolCallCount,
      tokenCount,
      lessonCount,
      gitBranch: gitBranch || undefined,
    },
    artifacts: [...artifactMap.values()].map((artifact) => artifact.sessionId === 'pending' ? { ...artifact, sessionId } : artifact),
    messages: normalizedMessages,
    candidates,
    ...(historyGap ? { historyGap } : {}),
  }
}

const SKIP_CLAUDE_SEARCH_LINE_RE = /"type"\s*:\s*"(?:progress|file-history-snapshot)"/

async function extractClaudeMessagesAroundTarget(
  transcriptPath: string,
  expectedSessionId: string,
  options: { aroundMessageId?: string; aroundTimestamp?: string },
): Promise<SessionMessageRecord[]> {
  const targetMs = options.aroundTimestamp ? Date.parse(options.aroundTimestamp) : Number.NaN
  const preBuffer: SessionMessageRecord[] = []
  const postBuffer: SessionMessageRecord[] = []
  let hitTarget = false
  let lineSessionId = ''
  let messageIndex = 0

  const stream = createReadStream(transcriptPath, { encoding: 'utf8' })
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const rawLine of reader) {
      const trimmed = rawLine.trim()
      if (!trimmed || trimmed.length > 2 * 1024 * 1024 || SKIP_CLAUDE_SEARCH_LINE_RE.test(trimmed)) continue
      let line: Record<string, unknown>
      try {
        line = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        continue
      }
      if (!lineSessionId && typeof line.sessionId === 'string') lineSessionId = line.sessionId
      const lineTimestamp = typeof line.timestamp === 'string' ? line.timestamp : undefined
      const lineType = typeof line.type === 'string' ? line.type : undefined
      const message = line.message as Record<string, unknown> | undefined
      const rawText = collectMessageText(message).trim()
      if (!rawText || !lineTimestamp) continue
      const idx = messageIndex++
      const deterministicId = stableId('message', `${lineTimestamp}:${lineSessionId}:${idx}`)
      const record: SessionMessageRecord = {
        id: deterministicId,
        sessionId: expectedSessionId || lineSessionId || path.basename(transcriptPath, '.jsonl'),
        role: roleForLine(lineType),
        timestamp: lineTimestamp,
        text: clampMessageText(rawText),
      }
      const msgMs = Date.parse(lineTimestamp)
      if (!hitTarget) {
        preBuffer.push(record)
        if (preBuffer.length > 25) preBuffer.shift()
        const matchedById = Boolean(options.aroundMessageId && deterministicId === options.aroundMessageId)
        const matchedByTs = Boolean(
          !options.aroundMessageId
          && options.aroundTimestamp
          && (lineTimestamp === options.aroundTimestamp || (Number.isFinite(targetMs) && Number.isFinite(msgMs) && msgMs >= targetMs)),
        )
        if (matchedById || matchedByTs) {
          hitTarget = true
        }
      } else {
        postBuffer.push(record)
        if (postBuffer.length >= 25) break
      }
    }
  } catch {
    return []
  } finally {
    reader.close()
    stream.destroy()
  }

  return hitTarget ? [...preBuffer, ...postBuffer] : []
}

function makeClaudeSearchSnippet(text: string, query: string, radius = 80): string {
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

export async function searchClaudeTranscriptFile(
  transcriptPath: string,
  expectedSessionId: string,
  query: string,
  maxMatches = 40,
): Promise<MessageSearchResult[]> {
  const lowerQuery = query.toLowerCase()
  if (!lowerQuery) return []

  const found: Array<{ id: string; role: SessionMessageRecord['role']; timestamp: string; text: string; index: number }> = []
  let lineSessionId = ''
  let messageIndex = 0
  const stream = createReadStream(transcriptPath, { encoding: 'utf8' })
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const rawLine of reader) {
      const trimmed = rawLine.trim()
      if (!trimmed || trimmed.length > 2 * 1024 * 1024 || SKIP_CLAUDE_SEARCH_LINE_RE.test(trimmed)) continue
      let line: Record<string, unknown>
      try {
        line = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        continue
      }
      if (!lineSessionId && typeof line.sessionId === 'string') lineSessionId = line.sessionId
      const lineTimestamp = typeof line.timestamp === 'string' ? line.timestamp : undefined
      const lineType = typeof line.type === 'string' ? line.type : undefined
      const message = line.message as Record<string, unknown> | undefined
      const rawText = collectMessageText(message).trim()
      if (!rawText || !lineTimestamp) continue
      const idx = messageIndex++
      if (rawText.toLowerCase().includes(lowerQuery) && found.length < maxMatches * 2) {
        const bounded = clampMessageText(rawText)
        found.push({
          id: stableId('message', `${lineTimestamp}:${lineSessionId}:${idx}`),
          role: roleForLine(lineType),
          timestamp: lineTimestamp,
          text: bounded,
          index: idx,
        })
      }
    }
  } catch {
    return []
  } finally {
    reader.close()
    stream.destroy()
  }

  const fileStat = await stat(transcriptPath).catch(() => null)
  const truncatedByByteLimit = Boolean(fileStat && fileStat.isFile() && fileStat.size > MAX_CLAUDE_TAIL_READ_BYTES)
  const tailStartIndex = messageIndex > MAX_SESSION_MESSAGES
    ? messageIndex - (MAX_SESSION_MESSAGES - HEAD_MESSAGES_KEEP)
    : messageIndex

  return found
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    .slice(0, maxMatches)
    .map((m) => ({
      sessionId: expectedSessionId,
      messageId: m.id,
      role: m.role,
      timestamp: m.timestamp,
      snippet: makeClaudeSearchSnippet(m.text, query),
      ...((truncatedByByteLimit || (m.index >= HEAD_MESSAGES_KEEP && m.index < tailStartIndex)) ? { inGap: true } : {}),
    }))
}
