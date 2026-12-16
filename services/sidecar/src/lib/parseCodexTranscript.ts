import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import type { ArtifactRecord, SessionMessageRecord } from '@gogoagent/shared'
import { extractCandidates } from './extractCandidates.js'
import { inferSessionTitle } from './inferTitle.js'
import type { ParseTranscriptDeps, TranscriptParseResult } from './parseTranscript.js'
import { clampTitle, stableId } from './utils.js'

interface CodexLine {
  timestamp?: string
  type?: string
  payload?: Record<string, unknown>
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

const MAX_CODEX_TRANSCRIPT_BYTES = 64 * 1024 * 1024
const MAX_CODEX_ITEMS = 20_000
const MAX_CODEX_MESSAGE_TEXT_CHARS = 32_000
const MAX_CODEX_SESSION_MESSAGES = 1_500
const CODEX_HEAD_MESSAGES_KEEP = 20
const MAX_CODEX_TOOL_ARTIFACTS = 600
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

function clampCodexMessageText(text: string): string {
  if (text.length <= MAX_CODEX_MESSAGE_TEXT_CHARS) return text
  return `${text.slice(0, MAX_CODEX_MESSAGE_TEXT_CHARS)}\n… [truncated]`
}

function capCodexMessages(messages: SessionMessageRecord[]): SessionMessageRecord[] {
  if (messages.length <= MAX_CODEX_SESSION_MESSAGES) return messages
  const tailCount = MAX_CODEX_SESSION_MESSAGES - CODEX_HEAD_MESSAGES_KEEP
  return [...messages.slice(0, CODEX_HEAD_MESSAGES_KEEP), ...messages.slice(-tailCount)]
}

export async function parseCodexTranscript(
  transcriptPath: string,
  deps: Pick<ParseTranscriptDeps, 'resolveProjectRoot' | 'projectIdForRoot'>,
): Promise<TranscriptParseResult | null> {
  const fileStat = await stat(transcriptPath).catch(() => null)
  if (!fileStat || !fileStat.isFile() || fileStat.size > MAX_CODEX_TRANSCRIPT_BYTES) return null

  const eventMessages: Array<{ role: 'user' | 'assistant'; timestamp: string; text: string }> = []
  const responseMessages: typeof eventMessages = []
  const toolCalls: Array<{ timestamp: string; name: string; detail: string }> = []
  let metadata: Record<string, unknown> | undefined
  let lastTimestamp = ''
  let lastTimestampMs = -Infinity
  const stream = createReadStream(transcriptPath, { encoding: 'utf8' })
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const rawLine of reader) {
      if (rawLine.length > 2 * 1024 * 1024) continue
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
      if (line.type === 'event_msg' && eventMessages.length < MAX_CODEX_ITEMS) {
        if (payload.type === 'user_message' && typeof payload.message === 'string') {
          eventMessages.push({ role: 'user', timestamp, text: clampCodexMessageText(payload.message.trim()) })
        } else if (payload.type === 'agent_message' && typeof payload.message === 'string') {
          eventMessages.push({ role: 'assistant', timestamp, text: clampCodexMessageText(payload.message.trim()) })
        }
      } else if (line.type === 'response_item') {
        if (payload.type === 'message' && (payload.role === 'user' || payload.role === 'assistant') && responseMessages.length < MAX_CODEX_ITEMS) {
          responseMessages.push({ role: payload.role, timestamp, text: clampCodexMessageText(textContent(payload.content)) })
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
  if (!sessionId || !path.isAbsolute(cwd) || isInternalGogoagentTempCwd(cwd)) return null

  const git = metadata?.git && typeof metadata.git === 'object'
    ? metadata.git as Record<string, unknown>
    : undefined
  const gitBranch = typeof git?.branch === 'string' ? git.branch : undefined
  const startedAt = typeof metadata?.timestamp === 'string' ? metadata.timestamp : lastTimestamp
  const startedAtMs = startedAt ? Date.parse(startedAt) : NaN
  if (!startedAt || !Number.isFinite(startedAtMs)) return null

  const updatedAt = lastTimestampMs > startedAtMs ? lastTimestamp : startedAt
  let firstUserText = ''
  const messageSource = (['user', 'assistant'] as const)
    .flatMap((role) => {
      const events = eventMessages.filter((message) => message.role === role)
      return events.length ? events : responseMessages.filter((message) => message.role === role)
    })
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
  const allMessages: SessionMessageRecord[] = messageSource
    .filter(({ role, text }) => Boolean(text) && !(role === 'user' && isSetupMessage(text)))
    .map(({ role, text, timestamp }, index) => {
      if (role === 'user' && !firstUserText) firstUserText = text.slice(0, 2_000).replace(/\s+/g, ' ').trim()
      return { id: stableId('message', `${sessionId}:${timestamp}:${index}`), sessionId, role, timestamp, text }
    })
  const totalMessageCount = allMessages.length
  const messages = capCodexMessages(allMessages)
  if (!totalMessageCount && !toolCalls.length) return null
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
  const artifacts: ArtifactRecord[] = [...toolArtifactMap.values()]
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
  }
}
