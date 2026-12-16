import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  Project,
  WorkstreamChatResponse,
  WorkstreamDocument,
  WorkstreamDocumentPendingDraft,
  WorkstreamDocumentSections,
} from '@gogoagent/shared'
import type { TranscriptParseResult } from './parseTranscript.js'
import { type CodexRunner, defaultCodexRunner } from './refineLessons.js'

const directory = process.env.GOGOAGENT_STATE_DIR ?? path.join(os.homedir(), '.gogoagent', 'state')
const file = path.join(directory, 'workstream-documents.json')
const sectionNames = ['overview', 'currentStatus', 'findings', 'decisions', 'openQuestions', 'nextSteps'] as const
const sectionLimit = 12_000
const MAX_DOCUMENT_SOURCES = 22
let documents: Record<string, WorkstreamDocument> | null = null
let loadPromise: Promise<Record<string, WorkstreamDocument>> | null = null
let writes = Promise.resolve()

const outputSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    sections: {
      type: 'object', additionalProperties: false,
      properties: Object.fromEntries(sectionNames.map((name) => [name, { type: 'string' }])),
      required: [...sectionNames],
    },
  },
  required: ['sections'],
}
const chatOutputSchema = {
  type: 'object', additionalProperties: false,
  properties: { answer: { type: 'string' }, replacement: { type: 'string' } },
  required: ['answer', 'replacement'],
}

function clean(value: unknown) {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim().slice(0, sectionLimit) : ''
}

function cleanSections(value: unknown): WorkstreamDocumentSections {
  const source = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  return Object.fromEntries(sectionNames.map((name) => [name, clean(source[name])])) as unknown as WorkstreamDocumentSections
}

function emptyDocument(workstreamId: string): WorkstreamDocument {
  return { workstreamId, revision: 0, sections: cleanSections({}), sourceSessionIds: [] }
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const parsed = JSON.parse(cleaned) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Model response did not return a JSON object.')
  }
  return parsed as Record<string, unknown>
}

function cleanPendingDraft(value: unknown): WorkstreamDocumentPendingDraft | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.generatedAt !== 'string' || !raw.sections || typeof raw.sections !== 'object') return undefined
  return {
    generatedAt: raw.generatedAt,
    evidenceThrough: typeof raw.evidenceThrough === 'string' ? raw.evidenceThrough : undefined,
    sections: cleanSections(raw.sections),
    sourceSessionIds: Array.isArray(raw.sourceSessionIds)
      ? raw.sourceSessionIds.filter((entry): entry is string => typeof entry === 'string').slice(0, MAX_DOCUMENT_SOURCES)
      : [],
    activeMinutes: typeof raw.activeMinutes === 'number' && Number.isFinite(raw.activeMinutes) ? Math.max(0, Math.round(raw.activeMinutes)) : undefined,
    outputBytes: typeof raw.outputBytes === 'number' && Number.isFinite(raw.outputBytes) ? Math.max(0, Math.round(raw.outputBytes)) : undefined,
  }
}

function cloneDocument(doc: WorkstreamDocument): WorkstreamDocument {
  return {
    ...doc,
    sections: { ...doc.sections },
    sourceSessionIds: [...doc.sourceSessionIds],
    pendingAutoDraft: doc.pendingAutoDraft
      ? {
          ...doc.pendingAutoDraft,
          sections: { ...doc.pendingAutoDraft.sections },
          sourceSessionIds: [...doc.pendingAutoDraft.sourceSessionIds],
        }
      : undefined,
  }
}

async function persistStore(nextStore: Record<string, WorkstreamDocument>) {
  const payload = JSON.stringify({ version: 'v1', entries: nextStore }, null, 2)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temporary, payload, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

const FORBIDDEN_DOC_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

async function load() {
  if (documents) return documents
  if (loadPromise) return loadPromise
  loadPromise = (async () => {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as { entries?: Record<string, WorkstreamDocument> }
      const loaded: Record<string, WorkstreamDocument> = Object.create(null)
      for (const [id, raw] of Object.entries(parsed.entries ?? {})) {
        if (FORBIDDEN_DOC_KEYS.has(id) || !raw || typeof raw !== 'object') continue
        const revision = Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0
        const updatedBy = raw.updatedBy === 'auto' || raw.updatedBy === 'manual' ? raw.updatedBy : undefined
        const hasManualEdits = typeof raw.hasManualEdits === 'boolean'
          ? raw.hasManualEdits
          : (revision > 0 && updatedBy !== 'auto')
        loaded[id] = {
          workstreamId: id,
          revision,
          updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined,
          evidenceThrough: typeof raw.evidenceThrough === 'string' ? raw.evidenceThrough : undefined,
          updatedBy,
          hasManualEdits,
          sections: cleanSections(raw.sections),
          sourceSessionIds: Array.isArray(raw.sourceSessionIds)
            ? raw.sourceSessionIds.filter((value): value is string => typeof value === 'string').slice(0, MAX_DOCUMENT_SOURCES)
            : [],
          pendingAutoDraft: cleanPendingDraft(raw.pendingAutoDraft),
        }
      }
      documents = loaded
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        console.error(`[gogoagent/sidecar] failed to read ${file}: ${error instanceof Error ? error.message : String(error)}`)
        await copyFile(file, `${file}.corrupt.${Date.now()}`).catch(() => undefined)
      }
      documents = Object.create(null)
    }
    return documents!
  })().finally(() => {
    loadPromise = null
  })
  return loadPromise
}

export async function getWorkstreamDocument(workstreamId: string) {
  const store = await load()
  const stored = Object.hasOwn(store, workstreamId) ? store[workstreamId] : undefined
  return stored ? cloneDocument(stored) : emptyDocument(workstreamId)
}

export class DocumentConflictError extends Error {}

export async function saveWorkstreamDocument(
  workstreamId: string,
  expectedRevision: number,
  sections: WorkstreamDocumentSections,
  sourceSessionIds: string[],
  evidenceThrough?: string,
) {
  if (FORBIDDEN_DOC_KEYS.has(workstreamId)) throw new Error('Invalid workstream id.')
  let saved: WorkstreamDocument | null = null
  const operation = writes.then(async () => {
    const store = await load()
    const previous = Object.hasOwn(store, workstreamId) ? store[workstreamId] : emptyDocument(workstreamId)
    if (previous.revision !== expectedRevision) throw new DocumentConflictError('The document changed. Reload it before saving.')
    const next: WorkstreamDocument = {
      workstreamId,
      revision: previous.revision + 1,
      updatedAt: new Date().toISOString(),
      evidenceThrough: evidenceThrough || previous.evidenceThrough,
      updatedBy: 'manual',
      hasManualEdits: true,
      sections: cleanSections(sections),
      sourceSessionIds: [...new Set(sourceSessionIds)].slice(0, MAX_DOCUMENT_SOURCES),
      pendingAutoDraft: undefined,
    }
    const nextStore = { ...store, [workstreamId]: next }
    await persistStore(nextStore)
    store[workstreamId] = next
    saved = next
  })
  writes = operation.catch(() => undefined)
  await operation
  return cloneDocument(saved!)
}

export async function applyAutoDraftWorkstreamDocument(args: {
  workstreamId: string
  expectedRevision: number
  sections: WorkstreamDocumentSections
  sourceSessionIds: string[]
  evidenceThrough?: string
  activeMinutes?: number
  outputBytes?: number
}): Promise<{ outcome: 'saved' | 'staged' | 'conflict'; document: WorkstreamDocument }> {
  let result: { outcome: 'saved' | 'staged' | 'conflict'; document: WorkstreamDocument } | null = null
  const operation = writes.then(async () => {
    const store = await load()
    const previous = store[args.workstreamId] ?? emptyDocument(args.workstreamId)
    if (previous.revision !== args.expectedRevision) {
      result = { outcome: 'conflict', document: cloneDocument(previous) }
      return
    }
    const now = new Date().toISOString()
    const cleanedSections = cleanSections(args.sections)
    const uniqueSources = [...new Set(args.sourceSessionIds)].slice(0, MAX_DOCUMENT_SOURCES)
    const protectedByManualEdits = Boolean(previous.hasManualEdits || (previous.revision > 0 && previous.updatedBy !== 'auto'))
    if (!protectedByManualEdits) {
      const next: WorkstreamDocument = {
        workstreamId: args.workstreamId,
        revision: previous.revision + 1,
        updatedAt: now,
        evidenceThrough: args.evidenceThrough || previous.evidenceThrough,
        updatedBy: 'auto',
        hasManualEdits: false,
        sections: cleanedSections,
        sourceSessionIds: uniqueSources,
        pendingAutoDraft: undefined,
      }
      const nextStore = { ...store, [args.workstreamId]: next }
      await persistStore(nextStore)
      store[args.workstreamId] = next
      result = { outcome: 'saved', document: cloneDocument(next) }
      return
    }
    const next: WorkstreamDocument = {
      ...previous,
      pendingAutoDraft: {
        generatedAt: now,
        evidenceThrough: args.evidenceThrough || previous.evidenceThrough,
        sections: cleanedSections,
        sourceSessionIds: uniqueSources,
        activeMinutes: args.activeMinutes !== undefined ? Math.max(0, Math.round(args.activeMinutes)) : undefined,
        outputBytes: args.outputBytes !== undefined ? Math.max(0, Math.round(args.outputBytes)) : undefined,
      },
    }
    const nextStore = { ...store, [args.workstreamId]: next }
    await persistStore(nextStore)
    store[args.workstreamId] = next
    result = { outcome: 'staged', document: cloneDocument(next) }
  })
  writes = operation.catch(() => undefined)
  await operation
  return result!
}

export async function dismissPendingAutoDraft(workstreamId: string): Promise<WorkstreamDocument> {
  let updated: WorkstreamDocument | null = null
  const operation = writes.then(async () => {
    const store = await load()
    const previous = store[workstreamId] ?? emptyDocument(workstreamId)
    if (!previous.pendingAutoDraft) {
      updated = previous
      return
    }
    const next: WorkstreamDocument = {
      ...previous,
      pendingAutoDraft: undefined,
    }
    const nextStore = { ...store, [workstreamId]: next }
    await persistStore(nextStore)
    store[workstreamId] = next
    updated = next
  })
  writes = operation.catch(() => undefined)
  await operation
  return cloneDocument(updated!)
}

function clip(text: string, limit: number) {
  const value = text.replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}

function sessionExcerptLines(result: TranscriptParseResult, maxConversationMessages: number, maxChars: number) {
  const conversation = result.messages
    .filter((message) => message.role === 'user' || message.role === 'assistant')
    .slice(-maxConversationMessages)
    .map((message) => `${message.role}: ${clip(message.text, maxChars)}`)
  if (conversation.length > 0) return conversation
  const terminalChunks = result.messages
    .filter((message) => message.role === 'terminal')
    .slice(-Math.min(maxConversationMessages, 6))
    .map((message) => clip(message.text, maxChars))
    .filter(Boolean)
    .map((text) => `terminal: ${text}`)
  return terminalChunks
}

export async function draftWorkstreamDocument(args: {
  project: Project
  sessionResults: TranscriptParseResult[]
  current: WorkstreamDocument
  runner?: CodexRunner
}) {
  const available = args.sessionResults
    .filter((result) => args.project.sessionIds.includes(result.session.id))
    .sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt))
  const recent = available.slice(0, 6)
  if (!recent.length) throw new Error('No recorded sessions are available to draft from. You can write the document manually.')
  const byId = new Map(available.map((result) => [result.session.id, result]))
  const recentIds = recent.map((result) => result.session.id)
  const existing = args.current.sourceSessionIds.filter((id) => byId.has(id))
  const newRecent = recentIds.filter((id) => !existing.includes(id))
  const sourceIds = [...existing.slice(0, Math.max(0, MAX_DOCUMENT_SOURCES - newRecent.length)), ...newRecent]
  const sources = sourceIds.map((id) => byId.get(id)!)
  const evidenceThrough = recent[0].session.updatedAt
  const sourceText = sources.map((result, index) => {
    const messages = sessionExcerptLines(result, 10, 650)
    return [`[${index + 1}] ${result.session.title} · ${result.session.updatedAt}`, ...messages].join('\n')
  }).join('\n\n')
  const current = sectionNames.map((name) => `${name}: ${clip(args.current.sections[name], 3_000) || '(empty)'}`).join('\n')
  const state = args.project.state
  const prompt = [
    'Write a concise living reference article highlighting what has been accomplished and what matters now for this coding workstream. Return JSON matching the schema.',
    'Use synthesis, not a chronological recap or copied agent output. Separate established facts from uncertainty.',
    'Sections: overview (purpose and scope), currentStatus (highlights of what has been done, what exists, and what is verified), findings (important technical facts), decisions (choices and reasons), openQuestions (unknowns and blockers), nextSteps (concrete remaining work).',
    'Preserve useful existing article content unless newer evidence supersedes it. Do not invent completion, tests, or decisions.',
    'Cite the numbered source sessions inline as [1], [2], etc. Existing source numbers retain their meanings; remove unsupported old citations.',
    `Workstream: ${args.project.name}`,
    `Repo: ${args.project.repoRoot}`,
    args.project.branch ? `Branch: ${args.project.branch}` : '',
    `Saved goal: ${state?.goal ?? ''}`,
    `Saved current state: ${state?.currentState ?? ''}`,
    `Saved blocker: ${state?.blocker ?? ''}`,
    `Saved next action: ${state?.nextAction ?? ''}`,
    `Saved verification: ${state?.lastVerification ?? ''}`,
    'Current article:', current,
    'Source sessions:', sourceText,
  ].join('\n\n')
  const schemaDir = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-workstream-document-'))
  const schemaPath = path.join(schemaDir, 'schema.json')
  try {
    await writeFile(schemaPath, JSON.stringify(outputSchema), 'utf8')
    const raw = await (args.runner ?? defaultCodexRunner)({ prompt, schemaPath })
    const parsed = parseJsonObject(raw) as { sections?: unknown }
    if (!parsed.sections || typeof parsed.sections !== 'object') throw new Error('Draft did not contain article sections.')
    return {
      ...args.current,
      sections: cleanSections(parsed.sections),
      sourceSessionIds: sourceIds,
      evidenceThrough,
    } satisfies WorkstreamDocument
  } finally {
    await rm(schemaDir, { recursive: true, force: true }).catch(() => {})
  }
}

// Keep the evidence budget small, but include the exchange where the question
// was discussed even if the agent has moved on to a different task.
function chatEvidence(result: TranscriptParseResult, terms: string[]) {
  const conversation = result.messages.filter(m => m.role === 'user' || m.role === 'assistant')
  const messages = conversation.length ? conversation : result.messages.filter(m => m.role === 'terminal')
  const title = result.session.title.toLowerCase()
  let best = -1
  let bestScore = 0
  let offset = 0
  if (terms.length > 0) {
    for (let i = 0; i < messages.length; i++) {
      const text = messages[i].text.toLowerCase()
      // Overlap the windows so a match near a boundary has surrounding context.
      for (let start = 0; start < text.length; start += 300) {
        const passage = text.slice(start, start + 400)
        const score = terms.reduce((sum, term) => sum + Number(passage.includes(term)), 0)
        if (score > 0 && (score > bestScore || (score === bestScore && i > best))) {
          best = i
          bestScore = score
          offset = start
        }
        if (start + 400 >= text.length) break
      }
    }
  }
  const indices = new Set<number>()
  if (best >= 0) {
    for (let i = Math.max(0, best - 1); i <= Math.min(best + 2, messages.length - 1); i++) indices.add(i)
  }
  for (let i = messages.length - 1; i >= 0 && indices.size < 6; i--) indices.add(i)
  const lines = [...indices].sort((a, b) => a - b).map((i) => {
    const { role, text } = messages[i]
    const excerpt = i === best && offset ? '…' + text.slice(offset) : text
    return role + ': ' + clip(excerpt.slice(0, 401), 400)
  })
  return { lines, score: bestScore + terms.reduce((sum, term) => sum + (title.includes(term) ? 4 : 0), 0) }
}

export async function askWorkstreamDocument(args: {
  project: Project
  sessionResults: TranscriptParseResult[]
  current: WorkstreamDocument
  question: string
  mode: 'answer' | 'rewrite'
  section?: keyof WorkstreamDocumentSections
  history?: Array<{ role: 'user' | 'assistant'; text: string }>
  runner?: CodexRunner
}): Promise<WorkstreamChatResponse> {
  const available = args.sessionResults
    .filter((result) => args.project.sessionIds.includes(result.session.id))
    .sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt))
  const ignoredTerms = new Set(['what', 'where', 'when', 'which', 'would', 'could', 'should', 'have', 'with', 'from', 'this', 'that', 'there', 'about', 'been', 'were', 'does', 'workstream', 'article', 'rewrite', 'section',
    'the', 'was', 'are', 'for', 'and', 'did', 'why', 'how', 'selected', 'milestone', 'progress', 'done', 'upcoming', 'goal'])
  // Exclude HUD-injected prompt instructions from retrieval terms so short
  // questions like "Why?" match milestone facts rather than instruction prose.
  const searchQuestion = args.question
    .replace(/\nAnswer briefly about this milestone\.[^\n]*$/i, '')
    .replace(/\bRecent activity across this turn, possibly other steps:/gi, '')
  const terms = [...new Set((searchQuestion.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((term) => !ignoredTerms.has(term)))].slice(0, 12)
  const evidence = new Map(available.map(result => [result.session.id, chatEvidence(result, terms)]))
  const scored = available.map(result => ({ result, score: evidence.get(result.session.id)!.score }))
    .filter(({ score }) => score > 0).sort((a, b) => b.score - a.score || b.result.session.updatedAt.localeCompare(a.result.session.updatedAt))
  const selected = [...new Map([
    ...available.slice(0, 3),
    ...scored.map(({ result }) => result),
    ...available,
  ].map((result) => [result.session.id, result] as const)).values()].slice(0, 10)
  const byId = new Map(available.map((result) => [result.session.id, result]))
  const existing = args.current.sourceSessionIds.filter((id) => byId.has(id))
  const newSelected = selected.map((result) => result.session.id).filter((id) => !existing.includes(id))
  const sourceSessionIds = [
    ...existing.slice(0, Math.max(0, MAX_DOCUMENT_SOURCES - newSelected.length)),
    ...newSelected,
  ].slice(0, MAX_DOCUMENT_SOURCES)
  const sources = sourceSessionIds.map((id, index) => {
    const result = byId.get(id)!
    const messages = evidence.get(id)!.lines
    return [`[${index + 1}] ${result.session.title} · ${result.session.updatedAt}`, ...messages].join('\n')
  }).join('\n\n')
  const article = sectionNames.map((name) => `${name}: ${clip(args.current.sections[name], 5_000) || '(empty)'}`).join('\n\n')
  const history = (args.history ?? []).slice(-6).map((turn) => `${turn.role}: ${clip(turn.text, 1_000)}`).join('\n')
  const prompt = [
    'You are the knowledge assistant for one coding workstream. Answer from the supplied article, saved state, and recorded sessions. This is a read-only question: do not propose terminal commands as though they have been run.',
    'Return JSON with answer and replacement. Cite source sessions inline as [1], [2], etc when making factual claims. Say when evidence is missing or uncertain. Do not invent completion or verification.',
    `You have excerpts from ${sourceSessionIds.length} of ${available.length} recorded sessions. Do not imply that omitted sessions were reviewed. If the article is empty or stale, state the evidence limit when relevant.`,
    args.mode === 'rewrite'
      ? `The user requests a proposed rewrite of the ${args.section} section. Put the replacement section text in replacement. Explain the proposed change in answer. Preserve useful facts and existing citation numbers.`
      : 'This is a question. Put an empty string in replacement.',
    `Workstream: ${args.project.name}`,
    `Saved state: ${JSON.stringify(args.project.state ?? {})}`,
    `Article evidence through: ${args.current.evidenceThrough ?? '(not recorded)'}`,
    `Latest recorded session: ${available[0]?.session.updatedAt ?? '(none)'}`,
    `Current article:\n${article}`,
    `Source sessions:\n${sources || '(none)'}`,
    history ? `Recent chat:\n${history}` : '',
    `User request: ${clip(args.question, 2_000)}`,
  ].filter(Boolean).join('\n\n')
  const schemaDir = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-workstream-chat-'))
  const schemaPath = path.join(schemaDir, 'schema.json')
  try {
    await writeFile(schemaPath, JSON.stringify(chatOutputSchema), 'utf8')
    const raw = await (args.runner ?? defaultCodexRunner)({ prompt, schemaPath })
    const parsed = parseJsonObject(raw) as { answer?: unknown; replacement?: unknown }
    if (typeof parsed.answer !== 'string' || typeof parsed.replacement !== 'string') throw new Error('The knowledge assistant returned an invalid answer.')
    return {
      answer: clean(parsed.answer),
      replacement: args.mode === 'rewrite' ? clean(parsed.replacement) : undefined,
      section: args.mode === 'rewrite' ? args.section : undefined,
      sourceSessionIds,
      evidenceThrough: available[0]?.session.updatedAt,
      evidenceSessionsUsed: sourceSessionIds.length,
      evidenceSessionsTotal: available.length,
    }
  } finally {
    await rm(schemaDir, { recursive: true, force: true }).catch(() => {})
  }
}
