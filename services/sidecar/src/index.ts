import http from 'node:http'
import path from 'node:path'
import os from 'node:os'
import { readdir, stat, unlink } from 'node:fs/promises'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { buildSnapshotModel } from './lib/buildSnapshotModel.js'
import type { LegacyHelperTime } from './lib/buildWorkstreams.js'
import { canonicalDirectory, changeDirectoryFinding, directoryFindings, directoryPrompt, FindingError } from './lib/directoryFindings.js'
import {
  loadHistoryIndex,
  loadSessionMeta,
  loadTodoCounts,
  projectIdForRoot,
  readJsonlLines,
  resolveProjectRoot,
  walkFiles,
} from './lib/discovery.js'
import {
  type ParseTranscriptDeps,
  type TranscriptParseResult,
  parseTranscript,
  searchClaudeTranscriptFile,
} from './lib/parseTranscript.js'
import { parseCodexTranscript, searchCodexTranscriptFile } from './lib/parseCodexTranscript.js'
import { loadAgyConversationSessions, loadAgyWorkspaceResume } from './lib/agyConversations.js'
import {
  extractTerminalReaderPaths,
  listWorkstreamReadableFilesWithMeta,
  readWorkstreamFileRaw,
  searchWorkstreamFiles,
} from './lib/workstreamFiles.js'
import { extractOverviewChangeDigest, extractOverviewSessionSummary } from './lib/overviewExcerpts.js'
import { decisionPromptFromLog, decisionQuestion } from './lib/decisionPrompt.js'
import { getAllAutoTitles } from './lib/autoTitleStore.js'
import { getAllRefined, getRefinedForSession } from './lib/refineCache.js'
import { dryRunRefine, getJob, resolveRefineSessionScope, startRefineJob } from './lib/refineJobs.js'
import { shutdownAllCodexRunners } from './lib/refineLessons.js'
import { suggestProjectTitle, type SessionOpener } from './lib/refineTitles.js'
import { beginScan, endScan, getLastActivity, getState, recordActivity, recordError, runStep, setCount, setPaths } from './lib/state.js'
import {
  addTerminalEventListener,
  closeTerminal,
  availableTerminalAgents,
  createTerminal,
  hasTerminal,
  killTerminal,
  pasteReviewedContext,
  readTerminalLog,
  retainDraftSource,
  resizeTerminal,
  shutdownAllTerminals,
  terminalRecords,
  writeTerminal,
  type CreateTerminalInput,
  type TerminalSessionRecord,
} from './lib/terminalHost.js'
import { hydrateTerminalLogSession, loadTerminalLogSessions } from './lib/terminalLogs.js'
import {
  flushTranscriptCache,
  lookupCachedTranscript,
  lookupCachedTranscriptMatching,
  pruneTranscriptCache,
  putCachedTranscript,
  putIgnoredTranscript,
  stampTranscript,
} from './lib/transcriptParseCache.js'
import { clampTitle, compactHomePath, launchPromptKey, stableId } from './lib/utils.js'
import { applyArchivedWorkstreamState, archiveWorkstream, restoreWorkstream } from './lib/workstreamArchive.js'
import { getWorkstreamLabelJob, startWorkstreamLabelJob } from './lib/workstreamLabelJobs.js'
import {
  buildWorkstreamLabelInput,
  getStoredWorkstreamLabelIds,
  discardUnstartedLabel,
  putManualWorkstreamLabel,
  putSuggestedWorkstreamLabel,
} from './lib/workstreamLabels.js'
import { getAllOverrides, setProjectTitle, setSessionTitle } from './lib/titleStore.js'
import { migrateLegacyClauderatorState } from './lib/legacyClauderatorMigration.js'
import { applyWorkstreamStates, discardUnstartedState, setWorkstreamState } from './lib/workstreamState.js'
import {
  askWorkstreamDocument,
  dismissPendingAutoDraft,
  DocumentConflictError,
  draftWorkstreamDocument,
  getWorkstreamDocument,
  saveWorkstreamDocument,
} from './lib/workstreamDocuments.js'
import {
  flushAutoDocumentStore,
  getAutoDocumentSettings,
  recordLiveWorkstreamActivity,
  resetWorkstreamAutoDocumentLedger,
  runAutoDocumentPass,
  setAutoDocumentEnabled,
} from './lib/workstreamAutoDocument.js'
import { addInvestigation, getInvestigation, listInvestigations, markInvestigationStarted, removeInvestigation, rollbackInvestigationStart } from './lib/linkedInvestigations.js'
import { applyWorkstreamViews, getWorkstreamViewRevision, markWorkstreamViewed } from './lib/workstreamViews.js'
import { getWorkspaceUiState, patchWorkspaceUiState } from './lib/workspaceUiState.js'
import {
  applyHandoffWorkstreams,
  buildWorkstreamHandoffBundle,
  getHandoffRecord,
  importWorkstreamHandoffBundle,
} from './lib/workstreamHandoff.js'
import { getMobileGatewayStatus, startMobileGateway, stopMobileGateway, stopMobileGatewayOnExit } from './lib/mobileGateway.js'
import {
  auditDirForWorkstream,
  computeWorkstreamAgentUsage,
  harnessDisplayName,
  isCrossCheckSessionTitle,
  prepareWorkstreamCrossCheckDossier,
  resolveWorkstreamCrossCheckFindings,
} from './lib/crossCheckAudit.js'
import {
  buildWorkstreamSupervisorHudState,
  getWorkstreamDeepCheckState,
  shutdownAllHeadlessDeepChecks,
  startHeadlessWorkstreamDeepCheck,
} from './lib/supervisorHudEngine.js'
import type {
  AgentHarnessKind,
  AttentionItem,
  ArtifactEvidence,
  MessageSearchResponse,
  Project,
  ProjectDetail,
  SessionDetail,
  SidecarSnapshot,
  TerminalDecisionReceipt,
  WorkLocationRecord,
  WorkstreamState,
  WorkstreamDocumentSections,
  WorkstreamHandoffBundle,
} from '@gogoagent/shared'

const execFileAsync = promisify(execFile)

const port = Number(process.env.GOGOAGENT_PORT ?? 43111)
const startingInvestigations = new Set<string>()
const authToken = randomBytes(32).toString('base64url')
const authTokenPath = process.env.GOGOAGENT_AUTH_TOKEN_FILE
  ?? path.join(os.homedir(), '.gogoagent', `sidecar-${port}.token`)
const claudeDir = path.join(os.homedir(), '.claude')
const codexSessionsDir = path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'sessions')
const agyCacheDir = process.env.GOGOAGENT_AGY_CACHE_DIR ?? path.join(os.homedir(), '.gemini', 'antigravity-cli', 'cache')
const historyPath = path.join(claudeDir, 'history.jsonl')
const projectsDir = path.join(claudeDir, 'projects')
const sessionsDir = path.join(claudeDir, 'sessions')
const todosDir = path.join(claudeDir, 'todos')
const terminalLogDir = process.env.GOGOAGENT_TERMINAL_LOG_DIR ?? path.join(os.homedir(), '.gogoagent', 'terminal-logs')
const cacheDir = process.env.GOGOAGENT_CACHE_DIR ?? path.join(os.homedir(), '.cache', 'gogoagent')
const stateDir = process.env.GOGOAGENT_STATE_DIR ?? path.join(os.homedir(), '.gogoagent', 'state')

const parseTranscriptDeps: ParseTranscriptDeps = {
  readJsonlLines,
  resolveProjectRoot,
  projectIdForRoot,
}

function writeAuthTokenFile() {
  mkdirSync(path.dirname(authTokenPath), { recursive: true, mode: 0o700 })
  writeFileSync(authTokenPath, authToken, { encoding: 'utf8', mode: 0o600 })
  // writeFile preserves an existing file's mode, so correct it on every run.
  chmodSync(authTokenPath, 0o600)
}

function tokenMatches(value: string | undefined) {
  if (!value) return false
  const expected = Buffer.from(authToken)
  const received = Buffer.from(value)
  return expected.length === received.length && timingSafeEqual(expected, received)
}

function requestIsAuthorized(req: http.IncomingMessage, url: URL) {
  const authorization = req.headers.authorization
  if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
    return tokenMatches(authorization.slice('Bearer '.length))
  }
  // EventSource does not support request headers. Its token remains confined to
  // preload, which constructs this URL and never exposes it to the renderer.
  return url.pathname === '/terminals/events' && tokenMatches(url.searchParams.get('token') ?? undefined)
}

function setRendererCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse) {
  // Electron's file-backed renderer can serialize its origin as either value.
  // Never use `*`: authentication is the primary boundary, and this keeps the
  // browser contract deliberately narrow as well.
  const origin = req.headers.origin
  if (origin === 'file://' || origin === 'null') {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS')
    res.setHeader('Vary', 'Origin')
  }
}

function makeTranscriptCacheContextForSession(
  sessionId: string,
  historyIndex: Awaited<ReturnType<typeof loadHistoryIndex>>,
  sessionMeta: Awaited<ReturnType<typeof loadSessionMeta>>,
  todoCounts: Awaited<ReturnType<typeof loadTodoCounts>>,
) {
  const entries = historyIndex.get(sessionId)
  const latest = entries?.at(-1)
  const historyPart = entries
    ? ['history', sessionId, entries.length, latest?.timestamp ?? '', latest?.display ?? '', latest?.project ?? ''].join('\t')
    : ''
  const meta = sessionMeta.get(sessionId)
  const sessionPart = meta
    ? ['session', sessionId, meta.pid ?? '', meta.cwd ?? '', meta.startedAt ?? ''].join('\t')
    : ''
  const todoCount = todoCounts.get(sessionId)
  const todoPart = todoCount !== undefined ? ['todo', sessionId, todoCount].join('\t') : ''
  return stableId('transcript-context-v3', [historyPart, sessionPart, todoPart].join('\n'))
}

// Wraps the lib discovery helpers with runStep instrumentation so /debug/state
// shows per-phase counts and timings. The lib helpers themselves are
// instrumentation-free so they can be reused in tests.
async function loadTranscripts(): Promise<{ results: TranscriptParseResult[]; files: string[] }> {
  const [historyIndex, sessionMeta, todoCounts] = await Promise.all([
    runStep('history', () => loadHistoryIndex(historyPath), (value) => ({ count: value.size })),
    runStep('sessionMeta', () => loadSessionMeta(sessionsDir), (value) => ({ count: value.size })),
    runStep('todoCounts', () => loadTodoCounts(todosDir), (value) => ({ count: value.size })),
  ])

  const transcriptFiles = await runStep(
    'walkTranscripts',
    // Skip `<sessionId>/subagents/*.jsonl` — those are subagent transcripts
    // that share the parent session's id and would produce duplicate sessions.
    () =>
      walkFiles(
        projectsDir,
        (entryPath) => entryPath.endsWith('.jsonl') && !entryPath.includes('/subagents/'),
      ),
    (value) => ({ count: value.length, detail: `under ${projectsDir}` }),
  )
  setCount('transcriptFiles', transcriptFiles.length)

  let cacheHits = 0
  let cacheMisses = 0
  const results = await runStep(
    'parseTranscripts',
    async () => {
      const parsed: Array<TranscriptParseResult | null> = []
      for (let start = 0; start < transcriptFiles.length; start += 16) {
        const batch = await Promise.all(
          transcriptFiles.slice(start, start + 16).map(async (filePath) => {
            try {
              const info = await stat(filePath)
              const cached = await lookupCachedTranscriptMatching(
                filePath,
                info.size,
                info.mtimeMs,
                (sessionId) => makeTranscriptCacheContextForSession(sessionId, historyIndex, sessionMeta, todoCounts),
              )
              if (cached.status === 'hit') {
                cacheHits += 1
                return cached.result
              }
              if (cached.status === 'ignored') {
                cacheHits += 1
                return null
              }

              cacheMisses += 1
              const result = await parseTranscript(
                filePath,
                historyIndex,
                sessionMeta,
                todoCounts,
                parseTranscriptDeps,
              )
              if (result) {
                const actualContext = makeTranscriptCacheContextForSession(result.session.id, historyIndex, sessionMeta, todoCounts)
                return await putCachedTranscript({
                  path: filePath,
                  size: info.size,
                  mtimeMs: info.mtimeMs,
                  contextKey: actualContext,
                }, result)
              }
              await putIgnoredTranscript({
                path: filePath,
                size: info.size,
                mtimeMs: info.mtimeMs,
                contextKey: 'ignored',
              })
              return null
            } catch (error) {
              recordError('parseTranscript', error instanceof Error ? error.message : String(error), filePath)
              return null
            }
          }),
        )
        parsed.push(...batch)
      }
      return parsed.filter((result): result is TranscriptParseResult => result !== null)
    },
    (value) => ({ count: value.length, detail: `${cacheHits} cached, ${cacheMisses} parsed` }),
  )
  return { results, files: transcriptFiles }
}

async function loadCodexTranscripts() {
  const legacyHelpers: LegacyHelperTime[] = []
  const files = await runStep(
    'walkCodexTranscripts',
    () => walkFiles(codexSessionsDir, (entryPath) => entryPath.endsWith('.jsonl')),
    (value) => ({ count: value.length, detail: `under ${codexSessionsDir}` }),
  )
  let cacheHits = 0
  let cacheMisses = 0
  const results = await runStep('parseCodexTranscripts', async () => {
    const parsed: Array<TranscriptParseResult | null> = []
    // Rollouts can be large. Keep the number of simultaneous reads bounded.
    for (let start = 0; start < files.length; start += 16) {
      parsed.push(...await Promise.all(files.slice(start, start + 16).map(async (filePath) => {
        try {
          const stamp = await stampTranscript(filePath, 'codex-v6')
          const cached = await lookupCachedTranscript(stamp)
          if (cached.status === 'hit') {
            cacheHits += 1
            return cached.result
          }
          if (cached.status === 'ignored') {
            cacheHits += 1
            if (cached.legacyHelper) legacyHelpers.push(cached.legacyHelper)
            return null
          }
          cacheMisses += 1
          let legacyHelper: LegacyHelperTime | undefined
          const result = await parseCodexTranscript(filePath, parseTranscriptDeps, {
            onLegacyHelper: time => { legacyHelper = time },
          })
          if (result) return await putCachedTranscript(stamp, result)
          if (legacyHelper) legacyHelpers.push(legacyHelper)
          await putIgnoredTranscript(stamp, legacyHelper)
          return null
        } catch (error) {
          recordError('parseCodexTranscript', error instanceof Error ? error.message : String(error), filePath)
          return null
        }
      })))
    }
    return parsed.filter((result): result is TranscriptParseResult => result !== null)
  }, (value) => ({ count: value.length, detail: `${cacheHits} cached, ${cacheMisses} parsed` }))
  return { results, files, legacyHelpers }
}

async function loadTerminalLogs(): Promise<TranscriptParseResult[]> {
  return runStep(
    'terminalLogs',
    async () => {
      const results = await loadTerminalLogSessions(terminalLogDir, parseTranscriptDeps)
      const activeSessionIds = new Set(
        terminalRecords()
          .filter((terminal) => terminal.status === 'running')
          .map((terminal) => `terminal-${terminal.id}`),
      )
      for (const result of results) {
        result.session.status = activeSessionIds.has(result.session.id) ? 'active' : 'archived'
      }
      setCount('terminalLogFiles', results.length)
      return results
    },
    (value) => ({ count: value.length, detail: `under ${terminalLogDir}` }),
  )
}

function normalizedPathKey(value: string) {
  return path.resolve(value).replace(/\/+$/, '')
}

function isAgentTerminalLog(result: TranscriptParseResult) {
  return !result.terminalDraft && result.session.id.startsWith('terminal-')
    && (result.session.agentKind === 'claude' || result.session.agentKind === 'codex' || result.session.agentKind === 'agy')
}

function findNativeTranscriptForTerminal(
  terminalResult: TranscriptParseResult,
  nativeResults: TranscriptParseResult[],
  usedNativeSessionIds: Set<string>,
  workstreamIdByNativeSessionId: Map<string, string>,
  options: { peers?: Set<TranscriptParseResult>; ambiguous: Set<string>; liveActivity: Map<string, string> },
) {
  const resumeSessionId = terminalResult.terminalResumeSessionId?.trim()
  if (resumeSessionId) {
    const existingWorkstreamId = workstreamIdByNativeSessionId.get(resumeSessionId)
    if (!existingWorkstreamId || existingWorkstreamId === terminalResult.session.workstreamId) {
      const resumedResult = nativeResults.find((candidate) => candidate.session.id === resumeSessionId)
      if (resumedResult) return resumedResult
    }
    return undefined
  }

  const terminalStarted = Date.parse(terminalResult.session.startedAt)
  const terminalCwd = normalizedPathKey(terminalResult.session.cwd)
  if (!Number.isFinite(terminalStarted)) return undefined

  const sameWorkspace = nativeResults
    .filter((candidate) => !usedNativeSessionIds.has(candidate.session.id))
    .filter((candidate) => !workstreamIdByNativeSessionId.has(candidate.session.id)
      || workstreamIdByNativeSessionId.get(candidate.session.id) === terminalResult.session.workstreamId)
    .filter((candidate) => candidate.session.projectId === terminalResult.session.projectId)
    .filter((candidate) => normalizedPathKey(candidate.session.cwd) === terminalCwd)

  if (terminalResult.session.agentKind === 'agy') {
    // AGY supplies last-update times and no user messages. Check ownership
    // in both directions, independent of prompt hashes or quoted terminal text.
    const overlaps = (terminal: TranscriptParseResult, updated: number) =>
      updated >= Date.parse(terminal.session.startedAt)
      && updated <= Date.parse(options.liveActivity.get(terminal.session.id) ?? terminal.session.updatedAt) + 25_000
    const matches = sameWorkspace.filter(candidate => overlaps(terminalResult, Date.parse(candidate.session.updatedAt)))
    if (!matches.length) return undefined
    const reserved = matches.find(candidate =>
      workstreamIdByNativeSessionId.get(candidate.session.id) === terminalResult.session.workstreamId)
    if (reserved) return reserved
    if (matches.length === 1) {
      const updated = Date.parse(matches[0].session.updatedAt)
      const competing = [...(options.peers ?? [])].some(peer => !peer.terminalResumeSessionId
        && peer.session.workstreamId !== terminalResult.session.workstreamId && overlaps(peer, updated))
      if (!competing) return matches[0]
    }
    for (const match of matches) options.ambiguous.add(match.session.id)
    return undefined
  }

  const nearLaunch = sameWorkspace
    .map((candidate) => ({ candidate, deltaMs: Date.parse(candidate.session.startedAt) - terminalStarted }))
    .filter(({ deltaMs }) => (
      Number.isFinite(deltaMs)
      && deltaMs >= 0
      && deltaMs <= 30 * 60 * 1000
      // A launch that already exited cannot own a conversation started minutes later.
      && (!terminalResult.terminalEndedAt
        || Date.parse(terminalResult.terminalEndedAt) + 10_000 >= terminalStarted + deltaMs)
    ))
    .sort((a, b) => a.deltaMs - b.deltaMs)
  const key = terminalResult.terminalPromptKey
  const candidates = nearLaunch.filter(({ candidate }) => !key ||
    candidate.messages.some(m => m.role === 'user' && launchPromptKey(m.text) === key))
  // A resume reserves the conversation for its owner. The original terminal
  // must still match it so it cannot compete for a sibling's next session.
  const reserved = candidates.find(({ candidate }) =>
    workstreamIdByNativeSessionId.get(candidate.session.id) === terminalResult.session.workstreamId)
  if (reserved) return reserved.candidate
  if (candidates.length) {
    const first = candidates[0].candidate
    const start = Date.parse(first.session.startedAt)
    for (const other of options.peers ?? []) {
      if (other.session.workstreamId === terminalResult.session.workstreamId || other.terminalResumeSessionId
        || (key && other.terminalPromptKey !== key)) continue
      const delta = start - Date.parse(other.session.startedAt)
      if (delta >= 0 && delta <= 30 * 60 * 1000
        && (!other.terminalEndedAt || Date.parse(other.terminalEndedAt) + 10_000 >= start)) {
        // Leaving these unowned would let the normal repository/time grouping
        // combine both private conversations into the same workstream.
        for (const { candidate } of candidates) options.ambiguous.add(candidate.session.id)
        return undefined
      }
    }
    return first
  }

  return undefined
}

function attachTerminalWorkstreamsToNativeTranscripts(
  nativeSessions: TranscriptParseResult[],
  terminalSessions: TranscriptParseResult[],
) {
  const usedNativeSessionIds = new Set<string>()
  const ambiguous = new Set<string>()
  const workstreamIdByNativeSessionId = new Map<string, string>()
  const workstreamTitleByNativeSessionId = new Map<string, string>()
  const keptTerminalSessions: TranscriptParseResult[] = []
  const liveActivity = new Map(terminalRecords().map(record =>
    [`terminal-${record.id}`, record.lastActivityAt ?? record.startedAt]))
  const workspaceKey = (t: TranscriptParseResult) => t.session.agentKind + ':' + normalizedPathKey(t.session.cwd)
  const peers = new Map<string, Set<TranscriptParseResult>>()

  const recordMatch = (terminalResult: TranscriptParseResult, nativeResult: TranscriptParseResult) => {
    if (!terminalResult.session.workstreamId) return
    peers.get(workspaceKey(terminalResult))?.delete(terminalResult)
    workstreamIdByNativeSessionId.set(nativeResult.session.id, terminalResult.session.workstreamId)
    const terminalTitle = terminalResult.session.title
      .replace(/^(?:claude|codex|antigravity|agy|shell) terminal:\s*/i, '')
      .replace(/^(?:claude|codex|antigravity|agy|shell)\s*[·:]\s*/i, '')
      .trim()
    if (terminalTitle) workstreamTitleByNativeSessionId.set(nativeResult.session.id, terminalTitle)
    if (!terminalResult.terminalResumeSessionId) usedNativeSessionIds.add(nativeResult.session.id)
  }

  // Resolve explicit resumes and matching task prompts before timing guesses.
  const priority = (t: TranscriptParseResult) => t.terminalResumeSessionId ? 0 : t.terminalPromptKey ? 1 : 2
  for (const terminal of terminalSessions) {
    if (!isAgentTerminalLog(terminal)) continue
    const key = workspaceKey(terminal)
    const group = peers.get(key) ?? new Set<TranscriptParseResult>()
    group.add(terminal)
    peers.set(key, group)
  }
  const ordered = terminalSessions.slice().sort((a, b) => priority(a) - priority(b)
    || a.session.startedAt.localeCompare(b.session.startedAt))
  for (const terminalResult of ordered) {
    if (!isAgentTerminalLog(terminalResult) || !terminalResult.session.workstreamId) {
      keptTerminalSessions.push(terminalResult)
      continue
    }

    const nativeResult = findNativeTranscriptForTerminal(
      terminalResult,
      nativeSessions.filter((candidate) => candidate.session.agentKind === terminalResult.session.agentKind),
      usedNativeSessionIds,
      workstreamIdByNativeSessionId,
      { peers: peers.get(workspaceKey(terminalResult)), ambiguous, liveActivity },
    )
    if (!nativeResult) {
      keptTerminalSessions.push(terminalResult)
      continue
    }
    recordMatch(terminalResult, nativeResult)
  }

  const attachedNativeSessions = nativeSessions.map((result) => {
    const workstreamId = workstreamIdByNativeSessionId.get(result.session.id)
      ?? (ambiguous.has(result.session.id) ? stableId('workstream', `isolated:${result.session.agentKind}:${result.session.id}`) : undefined)
    const terminalTitle = workstreamTitleByNativeSessionId.get(result.session.id)
    return workstreamId
      ? { ...result, session: {
          ...result.session,
          workstreamId,
          title: result.session.agentKind === 'claude' ? terminalTitle ?? result.session.title : result.session.title,
        } }
      : result
  })

  return [...attachedNativeSessions, ...keptTerminalSessions]
}

async function loadIndexedSessions() {
  const [claude, codex, agy, terminalSessions] = await Promise.all([
    loadTranscripts(),
    loadCodexTranscripts(),
    runStep('agyConversations', () => loadAgyConversationSessions(agyCacheDir, parseTranscriptDeps),
      (value) => ({ count: value.length, detail: 'CLI conversation metadata' })),
    loadTerminalLogs(),
  ])
  try {
    await pruneTranscriptCache(new Set([...claude.files, ...codex.files]))
    await flushTranscriptCache()
  } catch (error) {
    recordError('transcriptCache', error instanceof Error ? error.message : String(error))
  }
  const sessionResults = attachTerminalWorkstreamsToNativeTranscripts([...claude.results, ...codex.results, ...agy], terminalSessions)
  return { sessionResults, legacyHelpers: codex.legacyHelpers }
}

interface SnapshotGeneration {
  snapshot: SidecarSnapshot
  sessionResults: TranscriptParseResult[]
  sessionResultById: Map<string, TranscriptParseResult>
  builtAt: number
}

let scanInFlight: Promise<SnapshotGeneration> | null = null
let scanInFlightSeq = -1
let snapshotCache: SnapshotGeneration | null = null
let snapshotInvalidationSeq = 0
let mobileDashboardCache: { stateKey: string; etag: string; body: string } | null = null
const deepCheckRouteReservations = new Set<string>()
function invalidateSnapshotCache() {
  snapshotInvalidationSeq += 1
  snapshotCache = null
}

function ifNoneMatchMatches(headerValue: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue
  if (!raw) return false
  for (const part of raw.split(',')) {
    const token = part.trim()
    if (!token) continue
    if (token === '*') return true
    const normalized = token.startsWith('W/') ? token.slice(2).trim() : token
    if (normalized === etag) return true
  }
  return false
}
const decisionReceipts = new Map<string, Omit<TerminalDecisionReceipt, 'terminalStatus'>>()
const SNAPSHOT_CACHE_MS = Number(process.env.GOGOAGENT_SNAPSHOT_CACHE_MS ?? 5000)
const DETAIL_SNAPSHOT_CACHE_MS = SNAPSHOT_CACHE_MS > 0 ? Math.max(SNAPSHOT_CACHE_MS, 30_000) : 0
const HUD_SNAPSHOT_CACHE_MS = SNAPSHOT_CACHE_MS > 0 ? Math.max(SNAPSHOT_CACHE_MS, 30_000) : 0

function terminalKindLabel(kind: TerminalSessionRecord['kind']) {
  if (kind === 'claude') return 'Claude'
  if (kind === 'codex') return 'Codex'
  if (kind === 'agy') return 'Antigravity'
  return 'Shell'
}

// Commit the link and the child state before an agent can act on its task.
// Only this function owns the fresh child ID, so rollback cannot affect a sibling.
async function launchNamedWorkstream(
  input: CreateTerminalInput,
  title: string,
  goal: string,
  parentId?: string,
  queuedId?: string,
) {
  const id = (queuedId ? 'investigation-' : 'terminal-workstream-') + randomUUID()
  const link = parentId ? (queuedId
    ? await markInvestigationStarted(parentId, queuedId, id)
    : await addInvestigation(parentId, title, goal, id)) : undefined
  try {
    await setWorkstreamState(id, { goal, nextAction: queuedId ? 'Investigate this question and report findings to the parent workstream.' : undefined })
    await putManualWorkstreamLabel(id, title)
    const terminal = createTerminal({ ...input, workstreamId: id, indexImmediately: true })
    return { link, terminal }
  } catch (error) {
    const cleanup = await Promise.allSettled([
      discardUnstartedState(id), discardUnstartedLabel(id),
      link && rollbackInvestigationStart(id, !!queuedId),
    ])
    for (const result of cleanup) {
      if (result.status === 'rejected') recordError('launchRollback', String(result.reason))
    }
    throw error
  }
}

function latestTerminalTime(record: TerminalSessionRecord) {
  return record.endedAt ?? record.lastActivityAt ?? record.startedAt
}

function latestIso(values: string[]) {
  return values.slice().sort((a, b) => b.localeCompare(a))[0]
}

function earliestIso(values: string[]) {
  return values.slice().sort((a, b) => a.localeCompare(b))[0]
}

async function applyTerminalWorkstreams(snapshot: SidecarSnapshot) {
  const terminalsByWorkstream = new Map<string, TerminalSessionRecord[]>()
  for (const terminal of terminalRecords()) {
    if (!terminal.workstreamId) continue
    const terminals = terminalsByWorkstream.get(terminal.workstreamId) ?? []
    terminals.push(terminal)
    terminalsByWorkstream.set(terminal.workstreamId, terminals)
  }

  const workstreamById = new Map(snapshot.workstreams.map((workstream) => [workstream.id, workstream]))
  for (const [workstreamId, terminals] of terminalsByWorkstream) {
    const activeTerminalIds = terminals
      .filter((terminal) => terminal.status === 'running')
      .map((terminal) => terminal.id)
    const needsInputTerminalIds = terminals
      .filter((terminal) => terminal.status === 'running' && terminal.needsInput)
      .map((terminal) => terminal.id)
    const latest = latestIso(terminals.map(latestTerminalTime))
    const existing = workstreamById.get(workstreamId)

    if (existing) {
      existing.activeTerminalIds = activeTerminalIds.length ? activeTerminalIds : undefined
      existing.needsInputTerminalIds = needsInputTerminalIds.length ? needsInputTerminalIds : undefined
      existing.draft = existing.sessionIds.length === 0 && terminals.every((terminal) => !terminal.userInteracted)
      if (latest && latest.localeCompare(existing.lastUpdatedAt) > 0) existing.lastUpdatedAt = latest
      continue
    }

    if (!terminals.some((terminal) => terminal.status === 'running' || terminal.userInteracted)) continue

    const first = terminals.slice().sort((a, b) => a.startedAt.localeCompare(b.startedAt))[0]
    if (!first) continue
    // Keep the same exact directory as buildWorkstreams once the draft is indexed.
    const repoRoot = path.resolve(first.cwd)
    const branch = first.gitBranch && first.gitBranch !== 'HEAD' ? first.gitBranch : undefined
    const title = first.title?.trim() || `${terminalKindLabel(first.kind)} · ${path.basename(first.cwd) || first.cwd}`
    const workstream: Project = {
      id: workstreamId,
      name: clampTitle(title, 52),
      nameSource: 'fallback',
      repoRoot,
      repoId: projectIdForRoot(repoRoot),
      branch,
      sessionIds: [],
      firstStartedAt: earliestIso(terminals.map((terminal) => terminal.startedAt)) ?? first.startedAt,
      lastUpdatedAt: latest ?? first.startedAt,
      sessionCount: 0,
      keptLessonCount: 0,
      touchedPathCount: 0,
      draft: terminals.every((terminal) => !terminal.userInteracted),
      activeTerminalIds: activeTerminalIds.length ? activeTerminalIds : undefined,
      needsInputTerminalIds: needsInputTerminalIds.length ? needsInputTerminalIds : undefined,
    }
    snapshot.workstreams.push(workstream)
    workstreamById.set(workstream.id, workstream)
  }

  snapshot.workstreams.sort((a, b) => b.lastUpdatedAt.localeCompare(a.lastUpdatedAt))
}

const terminalWorkstreamById = new Map<string, string>()

addTerminalEventListener((event) => {
  if (event.type === 'created' && event.payload.workstreamId) {
    terminalWorkstreamById.set(event.payload.id, event.payload.workstreamId)
  }
  if (event.type === 'data' && event.payload.data) {
    const receipt = decisionReceipts.get(event.payload.id)
    if (receipt && !receipt.outputAt) receipt.outputAt = new Date().toISOString()
    const workstreamId = terminalWorkstreamById.get(event.payload.id)
      ?? terminalRecords().find((record) => record.id === event.payload.id)?.workstreamId
    if (workstreamId) {
      terminalWorkstreamById.set(event.payload.id, workstreamId)
      recordLiveWorkstreamActivity({ workstreamId, rawOutput: event.payload.data })
    }
  }
  if (event.type === 'closed') {
    decisionReceipts.delete(event.payload.id)
    terminalWorkstreamById.delete(event.payload.id)
  }
  if (event.type === 'exit' || event.type === 'closed' || (event.type === 'data' && event.payload.needsInputChanged)) {
    invalidateSnapshotCache()
  }
})

async function buildSnapshotGeneration(force = false, allowStale = false, maxAgeMs = SNAPSHOT_CACHE_MS): Promise<SnapshotGeneration> {
  // Coalesce concurrent scans so /snapshot, /debug/rescan, etc. don't all
  // re-walk the filesystem in parallel.
  if (
    !force &&
    snapshotCache &&
    (allowStale || Date.now() - snapshotCache.builtAt < maxAgeMs)
  ) {
    return snapshotCache
  }
  while (scanInFlight) {
    if (!force && scanInFlightSeq === snapshotInvalidationSeq) return scanInFlight
    await scanInFlight.catch(() => undefined)
  }
  const startedSeq = snapshotInvalidationSeq
  scanInFlightSeq = startedSeq
  scanInFlight = (async () => {
    beginScan()
    await setPaths([
      { name: 'projectsDir', path: projectsDir },
      { name: 'codexSessionsDir', path: codexSessionsDir },
      { name: 'historyPath', path: historyPath },
      { name: 'sessionsDir', path: sessionsDir },
      { name: 'todosDir', path: todosDir },
      { name: 'terminalLogDir', path: terminalLogDir },
      { name: 'stateDir', path: stateDir },
    ])
    try {
      const { sessionResults, legacyHelpers } = await loadIndexedSessions()
      const snapshot = await runStep(
        'buildSnapshotModel',
        async () => buildSnapshotModel(sessionResults, legacyHelpers),
        (value) => ({ count: value.sessions.length }),
      )
      await applyTerminalWorkstreams(snapshot)
      await applyHandoffWorkstreams(snapshot, projectIdForRoot)
      const overrides = await getAllOverrides()
      const autoTitles = await getAllAutoTitles()
      const storedWorkstreamLabelIds = await getStoredWorkstreamLabelIds()
      for (const session of snapshot.sessions) {
        const override = overrides.sessions[session.id]
        if (override) session.title = override
      }
      for (const workstream of snapshot.workstreams) {
        const auto = autoTitles[workstream.id]
        // Preserve old auto-titles only when the canonical label store has no
        // entry. The former auto-title worker and the label job used to race
        // and repeatedly overwrite one another with different names.
        if (!storedWorkstreamLabelIds.has(workstream.id) && auto?.name) {
          workstream.name = auto.name
          workstream.nameSource = 'generated'
        }
        const override = overrides.projects[workstream.id]
        if (override) {
          workstream.name = override
          workstream.nameSource = 'manual'
        }
      }
      await applyArchivedWorkstreamState(snapshot.workstreams)
      await applyWorkstreamStates(snapshot.workstreams)
      await applyWorkstreamViews(snapshot.workstreams)
      const sessionByIdForUsage = new Map(snapshot.sessions.map((session) => [session.id, session]))
      const terminalsByWorkstreamForUsage = new Map<string, TerminalSessionRecord[]>()
      for (const terminal of terminalRecords()) {
        if (!terminal.workstreamId) continue
        const bucket = terminalsByWorkstreamForUsage.get(terminal.workstreamId) ?? []
        bucket.push(terminal)
        terminalsByWorkstreamForUsage.set(terminal.workstreamId, bucket)
      }
      for (const workstream of snapshot.workstreams) {
        const wsSessions = workstream.sessionIds
          .map((id) => sessionByIdForUsage.get(id))
          .filter((session): session is NonNullable<typeof session> => Boolean(session))
        workstream.agentUsage = computeWorkstreamAgentUsage(
          wsSessions,
          terminalsByWorkstreamForUsage.get(workstream.id) ?? [],
        )
      }
      setCount('projects', snapshot.projects.length)
      setCount('sessions', snapshot.sessions.length)
      setCount('artifacts', snapshot.artifacts.length)
      setCount('workLocations', snapshot.workLocations.length)
      setCount('clusters', snapshot.clusters.length)
      const generation: SnapshotGeneration = {
        snapshot,
        sessionResults,
        sessionResultById: new Map(sessionResults.map((result) => [result.session.id, result])),
        builtAt: Date.now(),
      }
      if (snapshotInvalidationSeq === startedSeq) {
        snapshotCache = generation
      }
      endScan(true)
      recordActivity(`Scanned ${snapshot.workstreams.length} projects, ${snapshot.sessions.length} sessions`)
      return generation
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      endScan(false, message)
      recordError('buildSnapshot', message)
      throw error
    } finally {
      scanInFlight = null
      scanInFlightSeq = -1
    }
  })()
  return scanInFlight
}

async function buildSnapshot(force = false, maxAgeMs = SNAPSHOT_CACHE_MS): Promise<SidecarSnapshot> {
  return (await buildSnapshotGeneration(force, false, maxAgeMs)).snapshot
}

async function getGenerationForWorkstream(workstreamId: string, maxAgeMs = DETAIL_SNAPSHOT_CACHE_MS): Promise<SnapshotGeneration> {
  const generation = await buildSnapshotGeneration(false, false, maxAgeMs)
  if (generation.snapshot.workstreams.some((entry) => entry.id === workstreamId)) {
    return generation
  }
  if (maxAgeMs > SNAPSHOT_CACHE_MS && Date.now() - generation.builtAt >= SNAPSHOT_CACHE_MS) {
    return buildSnapshotGeneration(true)
  }
  return generation
}

const detailEvidenceRank: Record<ArtifactEvidence, number> = {
  mentioned: 1,
  inspected: 2,
  touched: 3,
  workspace_root: 4,
}

function isPathInside(childPath: string, parentPath: string) {
  const relative = path.relative(parentPath, childPath)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function workAreaPath(rawPath: string, repoRoot: string) {
  const normalized = path.normalize(rawPath).replace(/\/+$/, '')
  const directory = path.extname(normalized) ? path.dirname(normalized) : normalized

  if (isPathInside(directory, repoRoot)) {
    const relative = path.relative(repoRoot, directory)
    const segments = relative.split(path.sep).filter(Boolean)
    if (!segments.length) return repoRoot
    return path.join(repoRoot, ...segments.slice(0, Math.min(2, segments.length)))
  }

  return directory
}

function mergeWorkArea(target: WorkLocationRecord, source: WorkLocationRecord, sessionSet: Set<string>) {
  const sourceSessions = source.sessionIds.filter((id) => sessionSet.has(id))
  for (const sessionId of sourceSessions) {
    if (!target.sessionIds.includes(sessionId)) target.sessionIds.push(sessionId)
  }
  for (const projectId of source.projectIds) {
    if (!target.projectIds.includes(projectId)) target.projectIds.push(projectId)
  }
  for (const clusterId of source.clusterIds) {
    if (!target.clusterIds.includes(clusterId)) target.clusterIds.push(clusterId)
  }

  target.count += source.count
  target.readCount = (target.readCount ?? 0) + (source.readCount ?? 0)
  target.writeCount = (target.writeCount ?? 0) + (source.writeCount ?? 0)
  target.mentionCount = (target.mentionCount ?? 0) + (source.mentionCount ?? 0)
  target.activeMs = (target.activeMs ?? 0) + (source.activeMs ?? 0)
  target.importance = (target.importance ?? 0) + (source.importance ?? 0)

  if (source.firstActivityAt && (!target.firstActivityAt || source.firstActivityAt < target.firstActivityAt)) {
    target.firstActivityAt = source.firstActivityAt
  }
  if (source.lastActivityAt && (!target.lastActivityAt || source.lastActivityAt > target.lastActivityAt)) {
    target.lastActivityAt = source.lastActivityAt
  }
  if (detailEvidenceRank[source.evidence] > detailEvidenceRank[target.evidence]) {
    target.evidence = source.evidence
  }
}

function isMeaningfulWorkArea(location: WorkLocationRecord) {
  const readCount = location.readCount ?? 0
  const writeCount = location.writeCount ?? 0
  const activeMs = location.activeMs ?? 0
  return writeCount > 0 || readCount >= 2 || activeMs >= 90_000 || (location.sessionIds.length > 1 && readCount > 0)
}

function buildProjectWorkAreas(project: ProjectDetail['project'], locations: WorkLocationRecord[]) {
  const sessionSet = new Set(project.sessionIds)
  const byArea = new Map<string, WorkLocationRecord>()

  for (const location of locations) {
    if (location.evidence !== 'touched' && location.evidence !== 'inspected') continue
    if (!location.sessionIds.some((id) => sessionSet.has(id))) continue

    const areaPath = workAreaPath(location.path, project.repoRoot)
    const existing = byArea.get(areaPath)
    if (existing) {
      mergeWorkArea(existing, location, sessionSet)
      continue
    }

    const sourceSessions = location.sessionIds.filter((id) => sessionSet.has(id))
    byArea.set(areaPath, {
      ...location,
      id: stableId('workarea', `${project.id}:${areaPath}`),
      path: areaPath,
      sessionIds: sourceSessions,
      projectIds: [project.id],
      clusterIds: [...location.clusterIds],
    })
  }

  return [...byArea.values()]
    .filter(isMeaningfulWorkArea)
    .sort((a, b) => {
      const byImportance = (b.importance ?? 0) - (a.importance ?? 0)
      if (byImportance !== 0) return byImportance
      const byEvidence = detailEvidenceRank[b.evidence] - detailEvidenceRank[a.evidence]
      if (byEvidence !== 0) return byEvidence
      return (b.activeMs ?? 0) - (a.activeMs ?? 0)
    })
}

async function buildProjectDetail(projectId: string): Promise<ProjectDetail | null> {
  const snapshot = (await getGenerationForWorkstream(projectId)).snapshot
  const project = snapshot.workstreams.find((entry) => entry.id === projectId)
  if (!project) return null

  const sessions = snapshot.sessions.filter((s) => project.sessionIds.includes(s.id))
  const touchedPaths = buildProjectWorkAreas(project, snapshot.workLocations)

  const allRefined = await getAllRefined()
  const refinedLessons = allRefined.filter(
    (lesson) => lesson.keep && project.sessionIds.includes(lesson.sessionId),
  )

  return { project, sessions, refinedLessons, touchedPaths }
}

function buildAttentionItems(snapshot: SidecarSnapshot): AttentionItem[] {
  const visibleWorkstreams = snapshot.workstreams.filter((workstream) => !workstream.archivedAt)
  const workstreamById = new Map(visibleWorkstreams.map((workstream) => [workstream.id, workstream]))
  const items: AttentionItem[] = []

  for (const workstream of visibleWorkstreams) {
    if (!workstream.state?.blocker) continue
    items.push({
      id: `blocked:${workstream.id}`,
      workstreamId: workstream.id,
      kind: 'blocked',
      priority: 'review',
      title: workstream.name,
      reason: workstream.state.blocker,
      since: workstream.state.updatedAt ?? workstream.lastUpdatedAt,
    })
  }

  for (const terminal of terminalRecords()) {
    if (!terminal.workstreamId || !workstreamById.has(terminal.workstreamId)) continue
    const workstream = workstreamById.get(terminal.workstreamId)!
    if (terminal.status === 'running' && terminal.needsInput) {
      let question: string | undefined
      try { question = decisionQuestion(decisionPromptFromLog(readTerminalLog(terminal.id, 12_000).data)) } catch { /* The inbox still shows a waiting agent if its log is unavailable. */ }
      items.push({
        id: `needs-input:${terminal.id}`,
        workstreamId: workstream.id,
        terminalId: terminal.id,
        kind: 'needs_input',
        priority: 'urgent',
        title: workstream.name,
        reason: `${terminalKindLabel(terminal.kind)} is waiting for your input.`,
        question,
        since: terminal.lastActivityAt ?? terminal.startedAt,
        agentKind: terminal.kind,
      })
    } else if (terminal.status === 'exited' && terminal.kind !== 'shell' && terminal.userInteracted) {
      items.push({
        id: `agent-exited:${terminal.id}`,
        workstreamId: workstream.id,
        terminalId: terminal.id,
        kind: 'agent_exited',
        priority: 'review',
        title: workstream.name,
        reason: terminal.exitCode && terminal.exitCode !== 0
          ? `${terminalKindLabel(terminal.kind)} exited with code ${terminal.exitCode}.`
          : `${terminalKindLabel(terminal.kind)} finished; its result is ready to review.`,
        since: terminal.endedAt ?? terminal.lastActivityAt ?? terminal.startedAt,
        agentKind: terminal.kind,
      })
    }
  }

  const rank = { urgent: 0, review: 1 }
  return items.sort((left, right) => (
    rank[left.priority] - rank[right.priority] || right.since.localeCompare(left.since)
  ))
}

async function inspectRepository(rawPath: string) {
  const resolvedPath = path.resolve(rawPath)
  try {
    await execFileAsync('git', ['-C', resolvedPath, 'rev-parse', '--show-toplevel'], { timeout: 5000 })
    const [branchResult, headResult, statusResult] = await Promise.all([
      execFileAsync('git', ['-C', resolvedPath, 'branch', '--show-current'], { timeout: 5000 }),
      execFileAsync('git', ['-C', resolvedPath, 'rev-parse', '--short=12', 'HEAD'], { timeout: 5000 }),
      execFileAsync('git', ['-C', resolvedPath, 'status', '--porcelain=v1'], { timeout: 5000, maxBuffer: 1024 * 1024 }),
    ])
    const branch = branchResult.stdout.trim() || undefined
    const head = headResult.stdout.trim() || undefined
    const changedFileCount = statusResult.stdout.split('\n').filter(Boolean).length
    return {
      path: resolvedPath,
      isRepository: true,
      branch,
      head,
      changedFileCount,
      fingerprint: createHash('sha256').update(`${branch ?? ''}\n${head ?? ''}\n${statusResult.stdout}`).digest('hex'),
      summary: `${branch ?? 'detached HEAD'}${head ? ` · ${head}` : ''} · ${changedFileCount ? `${changedFileCount} changed file${changedFileCount === 1 ? '' : 's'}` : 'clean'}`,
    }
  } catch {
    return {
      path: resolvedPath,
      isRepository: false,
      changedFileCount: 0,
      summary: 'Git state unavailable for this directory.',
    }
  }
}

const MAX_HYDRATED_SESSIONS = 32
const MAX_HYDRATED_CACHE_BYTES = 48 * 1024 * 1024
const hydratedSessionCache = new Map<string, { value: TranscriptParseResult; approxBytes: number }>()
let hydratedCacheTotalBytes = 0
const hydrationInFlight = new Map<string, Promise<TranscriptParseResult>>()
const emptyHistoryIndex = new Map<string, never[]>()
const emptySessionMeta = new Map<string, never>()
const emptyTodoCounts = new Map<string, number>()

function estimateTranscriptResultBytes(result: TranscriptParseResult): number {
  let chars = 512
  for (const m of result.messages) chars += m.text.length + 128
  for (const c of result.candidates) chars += c.text.length + 128
  for (const a of result.artifacts) chars += (a.detail?.length ?? 0) + (a.path?.length ?? 0) + 128
  return chars * 2
}

function setHydratedSessionCache(key: string, value: TranscriptParseResult) {
  const existing = hydratedSessionCache.get(key)
  if (existing) {
    hydratedCacheTotalBytes = Math.max(0, hydratedCacheTotalBytes - existing.approxBytes)
    hydratedSessionCache.delete(key)
  }
  const approxBytes = estimateTranscriptResultBytes(value)
  // Skip caching a single oversized entry so it cannot exceed the byte budget on its own.
  if (approxBytes > MAX_HYDRATED_CACHE_BYTES) return
  hydratedSessionCache.set(key, { value, approxBytes })
  hydratedCacheTotalBytes += approxBytes
  while (
    hydratedSessionCache.size > MAX_HYDRATED_SESSIONS
    || (hydratedSessionCache.size > 0 && hydratedCacheTotalBytes > MAX_HYDRATED_CACHE_BYTES)
  ) {
    const oldest = hydratedSessionCache.keys().next().value
    if (oldest === undefined) break
    const evicted = hydratedSessionCache.get(oldest)
    if (evicted) hydratedCacheTotalBytes = Math.max(0, hydratedCacheTotalBytes - evicted.approxBytes)
    hydratedSessionCache.delete(oldest)
  }
}

async function hydrateSessionResult(
  entry: TranscriptParseResult,
  options: {
    cache?: boolean
    includeAllMessages?: boolean
    aroundMessageId?: string
    aroundTimestamp?: string
  } = {},
): Promise<TranscriptParseResult> {
  if (entry.session.metadataOnly) return entry
  const customWindow = Boolean(options.includeAllMessages || options.aroundMessageId || options.aroundTimestamp)
  if (entry.contentMode !== 'index' && !customWindow) return entry

  const sourcePath = entry.session.id.startsWith('terminal-')
    ? (entry.terminalMetadataPath ?? entry.session.transcriptPath)
    : entry.session.transcriptPath
  if (!sourcePath) return entry

  const allowCache = options.cache !== false && !customWindow
  let cacheKey = ''
  if (!customWindow) {
    try {
      const info = await stat(sourcePath)
      // For terminal logs, include the .ansi.log stamp too so growing logs invalidate cleanly.
      let logStamp = ''
      if (entry.session.id.startsWith('terminal-') && entry.session.transcriptPath && entry.session.transcriptPath !== sourcePath) {
        const logInfo = await stat(entry.session.transcriptPath).catch(() => null)
        if (logInfo) logStamp = `::${logInfo.size}:${logInfo.mtimeMs}`
      }
      cacheKey = `${entry.session.id}::${sourcePath}::${info.size}:${info.mtimeMs}${logStamp}`
      const cached = hydratedSessionCache.get(cacheKey)
      if (cached) {
        if (allowCache) setHydratedSessionCache(cacheKey, cached.value)
        return { ...cached.value, session: { ...cached.value.session, ...entry.session } }
      }
    } catch {
      return entry
    }

    const pending = hydrationInFlight.get(cacheKey)
    if (pending) {
      const hydrated = await pending
      return { ...hydrated, session: { ...hydrated.session, ...entry.session } }
    }
  }

  const run = (async (): Promise<TranscriptParseResult> => {
    let full: TranscriptParseResult | null = null
    try {
      if (entry.session.id.startsWith('terminal-') && entry.terminalMetadataPath) {
        full = await hydrateTerminalLogSession(entry.terminalMetadataPath, parseTranscriptDeps)
      } else if (entry.session.agentKind === 'codex') {
        full = await parseCodexTranscript(entry.session.transcriptPath, parseTranscriptDeps, {
          includeAllMessages: options.includeAllMessages,
          aroundMessageId: options.aroundMessageId,
          aroundTimestamp: options.aroundTimestamp,
        })
      } else if (entry.session.agentKind === 'claude' || entry.session.transcriptPath.endsWith('.jsonl')) {
        full = await parseTranscript(
          entry.session.transcriptPath,
          emptyHistoryIndex,
          emptySessionMeta,
          emptyTodoCounts,
          parseTranscriptDeps,
          {
            includeAllMessages: options.includeAllMessages,
            aroundMessageId: options.aroundMessageId,
            aroundTimestamp: options.aroundTimestamp,
          },
        )
      }
    } catch {
      return entry
    }

    if (!full) return entry
    const hydrated: TranscriptParseResult = {
      ...full,
      session: {
        ...entry.session,
        ...full.session,
        title: entry.session.title || full.session.title,
        workstreamId: entry.session.workstreamId ?? full.session.workstreamId,
      },
      contentMode: 'full',
      ...(entry.terminalMetadataPath ? { terminalMetadataPath: entry.terminalMetadataPath } : {}),
      ...(entry.terminalResumeSessionId ? { terminalResumeSessionId: entry.terminalResumeSessionId } : {}),
      ...(entry.terminalEndedAt ? { terminalEndedAt: entry.terminalEndedAt } : {}),
    }
    if (allowCache && cacheKey) {
      setHydratedSessionCache(cacheKey, hydrated)
    }
    return hydrated
  })()

  if (!customWindow && cacheKey) {
    hydrationInFlight.set(cacheKey, run)
  }
  try {
    return await run
  } finally {
    if (!customWindow && cacheKey && hydrationInFlight.get(cacheKey) === run) {
      hydrationInFlight.delete(cacheKey)
    }
  }
}

async function hydrateSessionResultsForWorkstream(
  project: Project,
  sessionResults: TranscriptParseResult[],
  options: { maxSessions?: number; prioritySessionIds?: string[] } = {},
): Promise<TranscriptParseResult[]> {
  const maxSessions = options.maxSessions ?? MAX_HYDRATED_SESSIONS
  const sessionSet = new Set(project.sessionIds)
  const matching = sessionResults
    .filter((entry) => sessionSet.has(entry.session.id))
    .sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt))

  const ordered: TranscriptParseResult[] = []
  const seen = new Set<string>()
  for (const id of options.prioritySessionIds ?? []) {
    const found = matching.find((entry) => entry.session.id === id)
    if (found && !seen.has(found.session.id)) {
      seen.add(found.session.id)
      ordered.push(found)
    }
  }
  for (const entry of matching) {
    if (!seen.has(entry.session.id)) {
      seen.add(entry.session.id)
      ordered.push(entry)
    }
  }

  const toHydrate = ordered.slice(0, maxSessions)
  const rest = ordered.slice(maxSessions)
  const hydrated: TranscriptParseResult[] = []
  for (let start = 0; start < toHydrate.length; start += 4) {
    const batch = await Promise.all(
      toHydrate.slice(start, start + 4).map((entry) => hydrateSessionResult(entry)),
    )
    hydrated.push(...batch)
  }
  return [...hydrated, ...rest]
}

async function buildSessionDetail(
  sessionId: string,
  options: { includeAllMessages?: boolean; aroundMessageId?: string; aroundTimestamp?: string } = {},
): Promise<SessionDetail | null> {
  // A project detail request establishes the generation shown by the renderer.
  // Session details should reuse it even after the short discovery TTL expires;
  // otherwise a large timeline multiplies the same filesystem scan per session.
  const generation = await buildSnapshotGeneration(false, true)
  const snapshot = generation.snapshot
  const session = snapshot.sessions.find((entry) => entry.id === sessionId)
  if (!session) return null

  const result = generation.sessionResultById.get(sessionId)
  if (!result) return null
  const hydrated = await hydrateSessionResult(result, options)

  return {
    session: {
      ...session,
      ...(hydrated.historyGap
        ? { partialHistory: true, omittedMessageCount: hydrated.historyGap.omittedCount }
        : { partialHistory: undefined, omittedMessageCount: undefined }),
    },
    artifacts: hydrated.artifacts,
    messages: hydrated.messages,
    relatedClusters: snapshot.clusters.filter((cluster) => cluster.sessionIds.includes(sessionId)),
    candidates: hydrated.candidates,
    ...(hydrated.historyGap ? { historyGap: hydrated.historyGap } : {}),
  }
}

function makeSnippet(text: string, query: string, radius = 80) {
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

async function searchMessages(
  query: string,
  options: { workstreamId?: string; sessionId?: string } = {},
): Promise<MessageSearchResponse> {
  const normalized = query.trim()
  if (!normalized) return { query: normalized, results: [] }

  const lowerQuery = normalized.toLowerCase()
  const generation = await buildSnapshotGeneration()
  let scoped = generation.sessionResults
  if (options.sessionId) {
    scoped = scoped.filter((entry) => entry.session.id === options.sessionId)
  } else if (options.workstreamId) {
    const project = generation.snapshot.workstreams.find((entry) => entry.id === options.workstreamId)
    if (!project) return { query: normalized, results: [] }
    const allowed = new Set(project.sessionIds)
    scoped = scoped.filter((entry) => allowed.has(entry.session.id))
  }
  const ordered = scoped
    .slice()
    .sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt))

  const matches: MessageSearchResponse['results'] = []
  for (let start = 0; start < ordered.length; start += 4) {
    const batchMatches = await Promise.all(
      ordered.slice(start, start + 4).map(async (entry): Promise<MessageSearchResponse['results']> => {
        if (entry.session.metadataOnly) return []
        const transcriptPath = entry.session.transcriptPath
        if (!entry.session.id.startsWith('terminal-') && transcriptPath && transcriptPath.endsWith('.jsonl')) {
          if (entry.session.agentKind === 'codex') {
            return searchCodexTranscriptFile(transcriptPath, entry.session.id, normalized, 40)
          }
          if (entry.session.agentKind === 'claude') {
            return searchClaudeTranscriptFile(transcriptPath, entry.session.id, normalized, 40)
          }
        }
        const hydrated = await hydrateSessionResult(entry, { cache: false })
        const local: MessageSearchResponse['results'] = []
        for (const message of hydrated.messages) {
          if (!message.text.toLowerCase().includes(lowerQuery)) continue
          local.push({
            sessionId: hydrated.session.id,
            messageId: message.id,
            role: message.role,
            timestamp: message.timestamp,
            snippet: makeSnippet(message.text, normalized),
          })
          if (local.length >= 40) break
        }
        return local
      }),
    )
    for (const group of batchMatches) matches.push(...group)
    if (matches.length >= 250) break
  }

  const results = matches
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    .slice(0, 100)

  return { query: normalized, results }
}

function expandDirectoryInput(input: string) {
  if (input === '~') return os.homedir()
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2))
  if (path.isAbsolute(input)) return input
  return path.resolve(os.homedir(), input)
}

async function inspectDirectoryInput(input: string) {
  const resolvedPath = path.resolve(expandDirectoryInput(input.trim()))
  try {
    const details = await stat(resolvedPath)
    return { input, path: resolvedPath, exists: true, isDirectory: details.isDirectory() }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined
    return {
      input,
      path: resolvedPath,
      exists: false,
      isDirectory: false,
      error: code === 'ENOENT' ? undefined : error instanceof Error ? error.message : String(error),
    }
  }
}

function displayDirectoryCompletion(input: string, absolutePath: string) {
  const home = os.homedir()
  if (input === '~' || input.startsWith('~/')) {
    const relative = path.relative(home, absolutePath)
    if (!relative) return '~/'
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) return `~/${relative}/`
  }
  return `${absolutePath.replace(/\/+$/, '')}/`
}

async function completeDirectoryInput(input: string) {
  const expanded = expandDirectoryInput(input)
  const completeChildren = input === '' || input.endsWith('/')
  const baseDir = completeChildren ? expanded : path.dirname(expanded)
  const namePrefix = completeChildren ? '' : path.basename(expanded)
  const entries = await readdir(baseDir, { withFileTypes: true })
  const completions = entries
    .filter((entry) => entry.isDirectory())
    .filter((entry) => entry.name.startsWith(namePrefix))
    .filter((entry) => namePrefix.startsWith('.') || !entry.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 100)
    .map((entry) => displayDirectoryCompletion(input, path.join(baseDir, entry.name)))

  return { input, completions }
}

class HttpRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 1_000_000): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    total += buf.length
    if (total > maxBytes) throw new HttpRequestError(413, 'Request body too large')
    chunks.push(buf)
  }
  if (chunks.length === 0) return null
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return null
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
      throw new HttpRequestError(400, 'Request body must be a JSON object')
    }
    return parsed as Record<string, unknown> | null
  } catch (error) {
    if (error instanceof HttpRequestError) throw error
    throw new HttpRequestError(400, 'Invalid JSON body')
  }
}

const activeSseResponses = new Set<http.ServerResponse>()
const resumingSessions = new Set<string>()

async function resolveWorkstreamAgyBrainRoots(args: {
  project: Project
  workstreamTerminals: ReturnType<typeof terminalRecords>
  agySessions: SidecarSnapshot['sessions']
  repoAgySessionIds: Set<string>
  terminal?: ReturnType<typeof terminalRecords>[number]
}) {
  const { project, workstreamTerminals, agySessions, repoAgySessionIds, terminal } = args
  const brainBase = path.resolve(agyCacheDir, '..', 'brain')
  const agyTerminalCandidates = terminal ? [] : workstreamTerminals.filter((record) =>
    record.kind === 'agy' && record.status === 'running')
  const agyTerminal = terminal?.kind === 'agy' ? terminal
    : agyTerminalCandidates.length === 1 ? agyTerminalCandidates[0] : undefined
  const workspaceResume = agyTerminal
    ? await loadAgyWorkspaceResume(agyCacheDir, agyTerminal.cwd)
    : (workstreamTerminals.some((record) => record.kind === 'agy') || agySessions.length > 0)
      ? await loadAgyWorkspaceResume(agyCacheDir, project.repoRoot)
      : null
  const ownedAgySessionIds = new Set(agySessions.map((session) => session.id))
  const mapUpdatedAt = Date.parse(workspaceResume?.updatedAt ?? '')
  const currentAgyConversationId = agyTerminal && workspaceResume
    ? (mapUpdatedAt >= Date.parse(agyTerminal.startedAt)
      && mapUpdatedAt <= Date.parse(agyTerminal.lastActivityAt ?? agyTerminal.startedAt) + 25_000
      && (ownedAgySessionIds.has(workspaceResume.id) || (!repoAgySessionIds.has(workspaceResume.id)
        && !terminalRecords().some(record => record.kind === 'agy' && record.status === 'running'
          && record.workstreamId !== project.id && canonicalDirectory(record.cwd) === canonicalDirectory(agyTerminal.cwd))))
      ? workspaceResume.id
      : undefined)
    : (!agyTerminal && workspaceResume && ownedAgySessionIds.has(workspaceResume.id) ? workspaceResume.id : undefined)

  const agyConversationIds = [...new Set([
    ...(terminal?.kind === 'agy' && terminal.resumeSessionId ? [terminal.resumeSessionId] : []),
    ...workstreamTerminals
      .filter((record) => record.kind === 'agy' && record.resumeSessionId)
      .map((record) => record.resumeSessionId!),
    ...agySessions.map((session) => session.id).filter((id) => !id.startsWith('terminal-')),
    ...(currentAgyConversationId ? [currentAgyConversationId] : []),
  ].filter((id) => id !== '.' && id !== '..' && /^[A-Za-z0-9._-]+$/.test(id)))]
  const agyBrainRoots = agyConversationIds.map((id) => path.join(brainBase, id))
  return { agyBrainRoots }
}

const server = http.createServer(async (req, res) => {
  try {
  if (!req.url) {
    res.writeHead(400)
    res.end('Missing URL')
    return
  }
  let url: URL
  try {
    url = new URL(req.url, `http://127.0.0.1:${port}`)
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Invalid URL' }))
    return
  }

  if (req.method === 'OPTIONS') {
    setRendererCorsHeaders(req, res)
    res.writeHead(204)
    res.end()
    return
  }

  if (url.pathname === '/health') {
    // Launchers may probe health without a token. If a caller does provide a
    // token, reject stale credentials so a restarted renderer can re-read the
    // new per-run token instead of appearing healthy with a dead bridge.
    const authorized = requestIsAuthorized(req, url)
    if (typeof req.headers.authorization === 'string' && !authorized) {
      setRendererCorsHeaders(req, res)
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
    if (authorized) setRendererCorsHeaders(req, res)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(
      authorized
        ? { ok: true, service: 'gogoagent-sidecar', lastActivity: getLastActivity(), workstreamViewRevision: getWorkstreamViewRevision() }
        : { ok: true, service: 'gogoagent-sidecar' },
    ))
    return
  }

  setRendererCorsHeaders(req, res)

  if (!requestIsAuthorized(req, url)) {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Unauthorized' }))
    return
  }

  if (url.pathname === '/mobile/status' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(getMobileGatewayStatus()))
    return
  }

  if (url.pathname === '/mobile/start' && req.method === 'POST') {
    try {
      const status = await startMobileGateway()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(status))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Could not start phone access', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  if (url.pathname === '/mobile/stop' && req.method === 'POST') {
    const status = await stopMobileGateway()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(status))
    return
  }

  if (url.pathname === '/debug/state') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(getState()))
    return
  }

  if (url.pathname === '/fs/complete-directory' && req.method === 'GET') {
    try {
      const input = url.searchParams.get('input') ?? ''
      const result = await completeDirectoryInput(input)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        input: url.searchParams.get('input') ?? '',
        completions: [],
        error: error instanceof Error ? error.message : String(error),
      }))
    }
    return
  }

  if (url.pathname === '/fs/inspect-directory' && req.method === 'GET') {
    const result = await inspectDirectoryInput(url.searchParams.get('input') ?? '')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(result))
    return
  }

  if (url.pathname === '/fs/repository-state' && req.method === 'GET') {
    const result = await inspectRepository(url.searchParams.get('path') ?? os.homedir())
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(result))
    return
  }

  if (url.pathname === '/debug/rescan' && req.method === 'POST') {
    try {
      await buildSnapshot(true)
    } catch {
      // The error is already recorded in debug state; respond with the state.
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(getState()))
    return
  }

  if (url.pathname === '/snapshot') {
    try {
      const snapshot = await buildSnapshot()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(snapshot))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to build snapshot', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  if (url.pathname === '/attention' && req.method === 'GET') {
    try {
      const snapshot = await buildSnapshot()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ items: buildAttentionItems(snapshot) }))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to build attention inbox', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  if (url.pathname === '/terminals/events' && req.method === 'GET') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    })
    res.write(': connected\n\n')
    activeSseResponses.add(res)
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      remove()
      activeSseResponses.delete(res)
    }
    const remove = addTerminalEventListener((event) => {
      if (res.destroyed || res.writableEnded || res.writableLength > 2 * 1024 * 1024) {
        cleanup()
        if (!res.destroyed) res.destroy()
        return
      }
      try {
        res.write(`event: ${event.type}\n`)
        res.write(`data: ${JSON.stringify(event.payload)}\n\n`)
      } catch {
        cleanup()
      }
    })
    req.on('close', cleanup)
    res.on('close', cleanup)
    res.on('error', cleanup)
    return
  }

  if (req.method === 'GET' && url.pathname === '/directory-context') {
    const directory = path.resolve(expandDirectoryInput((url.searchParams.get('path') ?? '').trim()))
    const canonical = canonicalDirectory(directory)
    const rawFindings = await directoryFindings(directory)
    let findings = rawFindings
    if (rawFindings.length > 0) {
      const generation = snapshotCache ?? await buildSnapshotGeneration(false, true).catch(() => null)
      if (generation) {
        const nameById = new Map(generation.snapshot.workstreams.map((ws) => [ws.id, ws.name]))
        findings = rawFindings.map((f) => {
          const liveName = nameById.get(f.sourceWorkstreamId)
          return liveName && liveName !== f.sourceName ? { ...f, sourceName: liveName } : f
        })
      }
    }
    const runningAgents = terminalRecords().filter(t =>
      t.status === 'running' && t.kind !== 'shell' && canonicalDirectory(t.cwd) === canonical,
    ).length
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ directory, host: os.hostname(), runningAgents, findings, prompt: directoryPrompt(findings) }))
    return
  }

  if (url.pathname === '/terminals/available-agents' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(await availableTerminalAgents()))
    return
  }

  if (url.pathname === '/terminals') {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ terminals: terminalRecords() }))
      return
    }

    if (req.method === 'POST') {
      try {
        const body = await readJsonBody(req)
        const input: CreateTerminalInput = {
          kind: body?.kind === 'claude' || body?.kind === 'codex' || body?.kind === 'agy' || body?.kind === 'shell' ? body.kind : undefined,
          cwd: typeof body?.cwd === 'string' ? body.cwd : undefined,
          title: typeof body?.title === 'string' ? body.title : undefined,
          workstreamId: typeof body?.workstreamId === 'string' ? body.workstreamId : undefined,
          gitBranch: typeof body?.gitBranch === 'string' ? body.gitBranch : undefined,
          resumeSessionId: typeof body?.resumeSessionId === 'string' ? body.resumeSessionId : undefined,
          cols: typeof body?.cols === 'number' ? body.cols : undefined,
          rows: typeof body?.rows === 'number' ? body.rows : undefined,
        }
        const task = typeof body?.task === 'string' ? body.task.trim() : ''
        const parentId = typeof body?.branchFrom === 'string' ? body.branchFrom : ''
        const handoff = typeof body?.handoff === 'string' ? body.handoff.trim() : ''
        if ((parentId && !task) || (handoff && (!parentId || handoff.length > 1200 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(handoff)))) {
          throw new HttpRequestError(400, 'A branch needs a task and an optional handoff of up to 1200 characters.')
        }
        if (task && (!input.kind || input.kind === 'shell' || input.workstreamId || input.resumeSessionId
          || task.length > 1200 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(task))) {
          throw new HttpRequestError(400, 'Use a task of up to 1200 characters with a new agent.')
        }
        if (input.cwd !== undefined || (input.kind && input.kind !== 'shell')) {
          input.cwd = path.resolve(expandDirectoryInput(input.cwd ?? ''))
          if (!(await stat(input.cwd).catch(() => null))?.isDirectory()) {
            throw new HttpRequestError(400, 'Directory unavailable.')
          }
        }
        if (input.kind && input.kind !== 'shell') {
          if (parentId) {
            const parent = (await getGenerationForWorkstream(parentId)).snapshot.workstreams.find(p => p.id === parentId)
            if (!parent || parent.archivedAt || canonicalDirectory(parent.repoRoot) !== canonicalDirectory(input.cwd!)) {
              throw new HttpRequestError(409, 'The source workstream changed. Review it again before branching.')
            }
            input.gitBranch = parent.branch
          }
          const reviewed = !task && body?.directoryContextReviewed === true
          const prompt = reviewed ? '' : directoryPrompt(await directoryFindings(input.cwd!))
          if (task) {
            input.title = clampTitle(task.replace(/\s+/g, ' '), 52)
            input.includesFindings = !!prompt
            input.initialPrompt = ['Task: ' + task, prompt, handoff && 'Reviewed handoff:\n' + handoff].filter(Boolean).join('\n\n')
          } else {
            const reviewedText = reviewed && typeof body?.reviewedContext === 'string' ? body.reviewedContext.trim() : ''
            if (reviewedText.length > 32_000) {
              throw new HttpRequestError(400, 'Reviewed context exceeds the 32,000-character limit.')
            }
            input.contextDraft = reviewed ? reviewedText : prompt
          }
        }
        const terminal = task
          ? (await launchNamedWorkstream(input, input.title ?? task, task, parentId)).terminal
          : createTerminal(input)
        invalidateSnapshotCache()
        recordActivity(`Started ${terminalKindLabel(terminal.kind)} terminal in ${compactHomePath(terminal.cwd, os.homedir())}`)
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify(terminal))
      } catch (error) {
        if (error instanceof HttpRequestError || error instanceof URIError) throw error
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Failed to create terminal', detail: error instanceof Error ? error.message : String(error) }))
      }
      return
    }
  }

  const terminalMatch = url.pathname.match(/^\/terminals\/([^/]+)\/(log|decision|write|paste-context|respond|resize|kill|close)$/)
  if (terminalMatch) {
    const id = decodeURIComponent(terminalMatch[1])
    const action = terminalMatch[2]
    try {
      if (action !== 'log' && !hasTerminal(id)) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Terminal not found', detail: id }))
        return
      }

      if (action === 'log' && req.method === 'GET') {
        const maxBytesParam = url.searchParams.get('maxBytes')
        const maxBytes = maxBytesParam ? Number(maxBytesParam) : undefined
        const offsetParam = url.searchParams.get('offset')
        const offset = offsetParam !== null && offsetParam !== '' ? Number(offsetParam) : undefined
        const logIdParam = url.searchParams.get('logId')?.trim() || undefined
        const options = offset !== undefined || logIdParam !== undefined
          ? { offset: Number.isFinite(offset) ? offset : -1, logId: logIdParam }
          : undefined
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(readTerminalLog(id, Number.isFinite(maxBytes) ? maxBytes : undefined, options)))
        return
      }

      if (action === 'decision' && req.method === 'GET') {
        const terminal = terminalRecords().find((record) => record.id === id)
        const waiting = terminal?.status === 'running' && terminal.kind !== 'shell' && terminal.needsInput === true
        const storedReceipt = decisionReceipts.get(id)
        const receipt = storedReceipt && terminal ? { ...storedReceipt, terminalStatus: terminal.status } : null
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ waiting, prompt: waiting ? decisionPromptFromLog(readTerminalLog(id, 12_000).data) : null, receipt }))
        return
      }

      if (action === 'paste-context' && req.method === 'POST') {
        const body = await readJsonBody(req)
        if (typeof body?.directory !== 'string' || typeof body?.text !== 'string') throw new HttpRequestError(400, 'Missing reviewed context.')
        const trimmedText = body.text.trim()
        if (!trimmedText || trimmedText.length > 32_000) {
          throw new HttpRequestError(400, 'Reviewed context must be between 1 and 32,000 characters.')
        }
        const pasteOutcome = pasteReviewedContext(id, path.resolve(expandDirectoryInput(body.directory)), trimmedText)
        if (pasteOutcome === 'directory_mismatch') {
          throw new HttpRequestError(409, 'Terminal directory does not match the reviewed context.')
        }
        if (pasteOutcome !== 'ok') {
          throw new HttpRequestError(409, 'Wait for the agent prompt before pasting context.')
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (action === 'write' && req.method === 'POST') {
        const body = await readJsonBody(req)
        const writeData = typeof body?.data === 'string' ? body.data : ''
        const interactionRecorded = writeTerminal(id, writeData)
        if (writeData) {
          const workstreamId = terminalWorkstreamById.get(id)
            ?? terminalRecords().find((record) => record.id === id)?.workstreamId
          if (workstreamId) recordLiveWorkstreamActivity({ workstreamId, isUserInput: true })
        }
        if (interactionRecorded) {
          invalidateSnapshotCache()
          recordActivity('Saved terminal interaction to workstream')
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (action === 'respond' && req.method === 'POST') {
        const body = await readJsonBody(req)
        const terminal = terminalRecords().find((record) => record.id === id)
        if (!terminal || terminal.status !== 'running' || terminal.kind === 'shell') {
          res.writeHead(409, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'Terminal is not accepting agent feedback' }))
          return
        }
        const rawText = typeof body?.text === 'string' ? body.text : ''
        const text = rawText
          .replace(/\r\n/g, '\n')
          .replace(/\r/g, '\n')
          .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
          .trim()
          .slice(0, 4000)
        if (!text) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'Feedback is empty' }))
          return
        }
        const submit = body?.submit !== false
        const isQuickChoice = body?.choice === true && /^(?:[1-9]\d?|y|n)$/i.test(text)
        const normalizedChoice = isQuickChoice ? text.toLowerCase() : text
        const decisionId = typeof body?.decisionId === 'string' ? body.decisionId : undefined
        let reviewedChoice: { value: string; label: string } | undefined
        // Prompt-bound text must pass the same freshness check as a numbered
        // choice. Ordinary feedback from the phone has no associated prompt.
        if (body?.choice === true || body?.decisionId !== undefined) {
          const current = decisionPromptFromLog(readTerminalLog(id, 12_000).data)
          if (body?.choice === true) reviewedChoice = current.choices.find((choice) => choice.value.toLowerCase() === normalizedChoice)
          if (!terminal.needsInput || current.id !== decisionId || (body?.choice === true && !reviewedChoice)) {
            res.writeHead(409, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'Approval prompt changed. Review the current terminal output before replying.' }))
            return
          }
        }
        const input = isQuickChoice
          ? `${normalizedChoice}${submit ? '\r' : ''}`
          : `\x1b[200~${text}\x1b[201~${submit ? '\r' : ''}`
        const previousReceipt = decisionReceipts.get(id)
        if (reviewedChoice && submit && decisionId) decisionReceipts.set(id, {
          choiceValue: normalizedChoice,
          choiceLabel: reviewedChoice.label,
          promptId: decisionId,
          sentAt: new Date().toISOString(),
        })
        let interactionRecorded: boolean
        try { interactionRecorded = writeTerminal(id, input) } catch (error) {
          if (previousReceipt) decisionReceipts.set(id, previousReceipt)
          else decisionReceipts.delete(id)
          throw error
        }
        if (interactionRecorded) invalidateSnapshotCache()
        if (terminal.workstreamId) recordLiveWorkstreamActivity({ workstreamId: terminal.workstreamId, isUserInput: true })
        recordActivity(`Sent reviewed feedback to ${terminalKindLabel(terminal.kind)}`)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, submitted: submit, receipt: decisionReceipts.get(id) ? { ...decisionReceipts.get(id), terminalStatus: terminal.status } : null }))
        return
      }

      if (action === 'resize' && req.method === 'POST') {
        const body = await readJsonBody(req)
        const cols = typeof body?.cols === 'number' ? body.cols : 100
        const rows = typeof body?.rows === 'number' ? body.rows : 28
        const forceRedraw = body?.forceRedraw === true
        resizeTerminal(id, cols, rows, { forceRedraw })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (action === 'kill' && req.method === 'POST') {
        killTerminal(id)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (action === 'close' && req.method === 'POST') {
        closeTerminal(id)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: `Failed to ${action} terminal`, detail: error instanceof Error ? error.message : String(error) }))
      return
    }
  }

  if (url.pathname === '/workstreams/label' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req)
      const projectIds = Array.isArray(body?.projectIds)
        ? (body!.projectIds as unknown[]).filter((id): id is string => typeof id === 'string')
        : undefined
      const force = Boolean(body?.force)
      const generation = await buildSnapshotGeneration()
      const { snapshot, sessionResults } = generation
      const selected = projectIds && projectIds.length > 0
        ? snapshot.workstreams.filter((workstream) => projectIds.includes(workstream.id))
        : snapshot.workstreams.filter((workstream) => !workstream.archivedAt)
      const status = await startWorkstreamLabelJob({
        workstreams: selected,
        sessionResults,
        workLocations: snapshot.workLocations,
        force,
      })
      if (status.state === 'done' || status.state === 'error') invalidateSnapshotCache()
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end(JSON.stringify(status))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to start workstream label job', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const labelJobMatch = url.pathname.match(/^\/workstreams\/label\/status\/([^/]+)$/)
  if (labelJobMatch) {
    const job = getWorkstreamLabelJob(decodeURIComponent(labelJobMatch[1]))
    if (!job) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Job not found' }))
      return
    }
    if (job.state === 'done' || job.state === 'error') invalidateSnapshotCache()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(job))
    return
  }

  const renameWorkstreamMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/name$/)
  if (renameWorkstreamMatch && req.method === 'POST') {
    try {
      const workstreamId = decodeURIComponent(renameWorkstreamMatch[1])
      const body = await readJsonBody(req)
      const name = typeof body?.name === 'string' ? body.name : ''
      const currentSnapshot = await buildSnapshot()
      if (!currentSnapshot.workstreams.some((workstream) => workstream.id === workstreamId)) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workstream not found' }))
        return
      }

      const label = await putManualWorkstreamLabel(workstreamId, name)
      if (!label) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Name is too short' }))
        return
      }
      await setProjectTitle(workstreamId, label)
      recordActivity(`Renamed project: "${label}"`)

      invalidateSnapshotCache()
      const snapshot = await buildSnapshot(true)
      const project = snapshot.workstreams.find((workstream) => workstream.id === workstreamId)
      if (!project) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Renamed workstream was not found after rescan' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ project }))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to rename workstream', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const workstreamStateMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/state$/)
  if (workstreamStateMatch && req.method === 'PATCH') {
    try {
      const workstreamId = decodeURIComponent(workstreamStateMatch[1])
      const currentSnapshot = await buildSnapshot()
      if (!currentSnapshot.workstreams.some((workstream) => workstream.id === workstreamId)) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workstream not found' }))
        return
      }
      const body = await readJsonBody(req)
      const fields = ['goal', 'currentState', 'blocker', 'nextAction', 'lastVerification'] as const
      const patch: Partial<Omit<WorkstreamState, 'workstreamId' | 'updatedAt'>> = {}
      for (const field of fields) {
        if (typeof body?.[field] === 'string') patch[field] = body[field]
      }
      await setWorkstreamState(workstreamId, patch)
      invalidateSnapshotCache()
      const snapshot = await buildSnapshot(true)
      const project = snapshot.workstreams.find((workstream) => workstream.id === workstreamId)
      if (!project) throw new Error('Updated workstream was not found after rescan')
      recordActivity(`Updated state for ${project.name}`)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ project }))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to update workstream state', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const exportHandoffMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/export-handoff$/)
  if (exportHandoffMatch && req.method === 'POST') {
    try {
      const workstreamId = decodeURIComponent(exportHandoffMatch[1])
      const body = await readJsonBody(req)
      const generation = await buildSnapshotGeneration()
      const project = generation.snapshot.workstreams.find((entry) => entry.id === workstreamId)
      if (!project) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workstream not found' }))
        return
      }
      const workstreamTerminals = terminalRecords().filter((record) => record.workstreamId === workstreamId)
      const agySessions = generation.snapshot.sessions.filter((session) =>
        project.sessionIds.includes(session.id) && session.agentKind === 'agy')
      const repoAgySessionIds = new Set(generation.snapshot.sessions
        .filter((session) => session.agentKind === 'agy' && session.projectId === project.repoId && !session.id.startsWith('terminal-'))
        .map((session) => session.id))
      const { agyBrainRoots } = await resolveWorkstreamAgyBrainRoots({
        project,
        workstreamTerminals,
        agySessions,
        repoAgySessionIds,
      })
      const existingHandoff = await getHandoffRecord(workstreamId)
      const extraDocRoots = existingHandoff
        ? [...agyBrainRoots, path.join(existingHandoff.handoffDir, 'docs')]
        : agyBrainRoots
      const hydratedSessions = await hydrateSessionResultsForWorkstream(project, generation.sessionResults, { maxSessions: 16 })
      const bundle = await buildWorkstreamHandoffBundle({
        project,
        sessionResults: hydratedSessions,
        agyBrainRoots: extraDocRoots,
        includeUncommittedPatch: body?.includeUncommittedPatch === true,
      })
      recordActivity(`Exported handoff bundle for ${project.name}`)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(bundle))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Could not export workstream handoff', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  if (url.pathname === '/workstreams/import-handoff' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req, 10_000_000)
      const bundle = body?.bundle as WorkstreamHandoffBundle | undefined
      const targetRepoRoot = typeof body?.targetRepoRoot === 'string' ? body.targetRepoRoot : ''
      if (!bundle || !targetRepoRoot.trim()) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'bundle and targetRepoRoot are required' }))
        return
      }
      const imported = await importWorkstreamHandoffBundle({
        bundle,
        targetRepoRoot,
        projectIdForRoot,
      })
      invalidateSnapshotCache()
      recordActivity(`Imported workstream handoff: ${imported.name}`)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(imported))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Could not import workstream handoff', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const readableFilesMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/readable-files$/)
  const searchFilesMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/search-files$/)
  if ((readableFilesMatch || searchFilesMatch) && req.method === 'GET') {
    try {
      const workstreamId = decodeURIComponent((readableFilesMatch ?? searchFilesMatch)![1])
      const generation = await getGenerationForWorkstream(workstreamId)
      const project = generation.snapshot.workstreams.find((entry) => entry.id === workstreamId)
      if (!project) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workstream not found' }))
        return
      }
      const workstreamTerminals = terminalRecords().filter((record) => record.workstreamId === workstreamId)
      const agySessions = generation.snapshot.sessions.filter((session) =>
        project.sessionIds.includes(session.id) && session.agentKind === 'agy')
      const repoAgySessionIds = new Set(generation.snapshot.sessions
        .filter((session) => session.agentKind === 'agy' && session.projectId === project.repoId && !session.id.startsWith('terminal-'))
        .map((session) => session.id))
      const { agyBrainRoots } = await resolveWorkstreamAgyBrainRoots({
        project,
        workstreamTerminals,
        agySessions,
        repoAgySessionIds,
      })
      const handoff = await getHandoffRecord(workstreamId)
      const invLinks = await listInvestigations(workstreamId)
      const auditRoots = [...new Set([
        auditDirForWorkstream(workstreamId),
        ...(invLinks.parent?.parentWorkstreamId ? [auditDirForWorkstream(invLinks.parent.parentWorkstreamId)] : []),
        ...invLinks.items.filter((it) => it.childWorkstreamId).map((it) => auditDirForWorkstream(it.childWorkstreamId!)),
      ])]
      const allExtraRoots = handoff
        ? [handoff.handoffDir, path.join(handoff.handoffDir, 'docs'), path.join(handoff.handoffDir, 'transcripts'), ...auditRoots, ...agyBrainRoots]
        : [...auditRoots, ...agyBrainRoots]
      const sessionSet = new Set(project.sessionIds)
      const transcriptFiles = generation.snapshot.workLocations
        .filter((location) => (
          (location.evidence === 'touched' || location.evidence === 'inspected')
          && location.sessionIds.some((id) => sessionSet.has(id))
        ))
        .map((location) => ({
          path: location.path,
          evidence: location.evidence as 'touched' | 'inspected',
          lastActivityAt: location.lastActivityAt,
        }))
      const terminalMentions: Array<{ rawPath: string; cwd: string }> = []
      for (const record of workstreamTerminals) {
        try {
          const replay = readTerminalLog(record.id, 32_768)
          for (const rawPath of extractTerminalReaderPaths(replay.data)) {
            terminalMentions.push({ rawPath, cwd: record.cwd })
          }
        } catch {
          // Ignore unreadable terminal logs.
        }
      }
      if (searchFilesMatch) {
        const q = (url.searchParams.get('q') ?? '').trim().slice(0, 200)
        const rawLimit = Number(url.searchParams.get('limit') ?? 30)
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.floor(rawLimit), 60)) : 30
        const uiState = await getWorkspaceUiState()
        const savedPaths = uiState.readingFilesByWorkstream[workstreamId] ?? []
        const result = await searchWorkstreamFiles({
          workstreamRoot: project.repoRoot,
          agyBrainRoots: allExtraRoots,
          transcriptFiles,
          terminalMentions,
          savedPaths,
          query: q,
          limit,
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(result))
      } else {
        const { files, partial } = await listWorkstreamReadableFilesWithMeta({
          workstreamRoot: project.repoRoot,
          agyBrainRoots: allExtraRoots,
          transcriptFiles,
          terminalMentions,
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(partial ? { files, partial: true } : { files }))
      }
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        error: searchFilesMatch ? 'Could not search workstream files' : 'Could not list workstream files',
        detail: error instanceof Error ? error.message : String(error),
      }))
    }
    return
  }

  const readWorkstreamFileMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/read-file$/)
  if (readWorkstreamFileMatch && req.method === 'POST') {
    try {
      const workstreamId = decodeURIComponent(readWorkstreamFileMatch[1])
      const body = await readJsonBody(req)
      const generation = await getGenerationForWorkstream(workstreamId)
      const project = generation.snapshot.workstreams.find((entry) => entry.id === workstreamId)
      if (!project) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workstream not found' }))
        return
      }
      const terminalId = typeof body?.terminalId === 'string' ? body.terminalId : undefined
      const terminal = terminalId ? terminalRecords().find((record) => record.id === terminalId && record.workstreamId === workstreamId) : undefined
      if (terminalId && !terminal) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Terminal not found in this workstream' }))
        return
      }
      const workstreamTerminals = terminalRecords().filter((record) => record.workstreamId === workstreamId)
      const agySessions = generation.snapshot.sessions.filter((session) =>
        project.sessionIds.includes(session.id) && session.agentKind === 'agy')
      const repoAgySessionIds = new Set(generation.snapshot.sessions
        .filter((session) => session.agentKind === 'agy' && session.projectId === project.repoId && !session.id.startsWith('terminal-'))
        .map((session) => session.id))
      const { agyBrainRoots } = await resolveWorkstreamAgyBrainRoots({
        project,
        workstreamTerminals,
        agySessions,
        repoAgySessionIds,
        terminal,
      })
      const handoff = await getHandoffRecord(workstreamId)
      const invLinks = await listInvestigations(workstreamId)
      const auditRoots = [...new Set([
        auditDirForWorkstream(workstreamId),
        ...(invLinks.parent?.parentWorkstreamId ? [auditDirForWorkstream(invLinks.parent.parentWorkstreamId)] : []),
        ...invLinks.items.filter((it) => it.childWorkstreamId).map((it) => auditDirForWorkstream(it.childWorkstreamId!)),
      ])]
      const allExtraRoots = handoff
        ? [handoff.handoffDir, path.join(handoff.handoffDir, 'docs'), path.join(handoff.handoffDir, 'transcripts'), ...auditRoots, ...agyBrainRoots]
        : [...auditRoots, ...agyBrainRoots]
      const file = await readWorkstreamFileRaw({
        selectedPath: typeof body?.path === 'string' ? body.path : '',
        workstreamRoot: project.repoRoot,
        terminalCwd: terminal?.cwd,
        agyBrainRoots: allExtraRoots,
      })
      if (file.kind === 'image' && url.searchParams.get('binary') === '1') {
        res.writeHead(200, {
          'content-type': file.mimeType,
          'content-length': String(file.bytes.length),
          'cache-control': 'no-store',
          'x-gogoagent-file-kind': 'image',
          'x-gogoagent-file-path': encodeURIComponent(file.path),
          'x-gogoagent-file-size': String(file.size),
          'x-gogoagent-file-modified-at': file.modifiedAt,
        })
        res.end(file.bytes)
        return
      }
      const jsonFile = file.kind === 'image'
        ? { path: file.path, size: file.size, modifiedAt: file.modifiedAt, kind: file.kind, mimeType: file.mimeType, base64: file.bytes.toString('base64') }
        : file
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(jsonFile))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Could not read this file', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const overviewExcerptsMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/overview-excerpts$/)
  if (overviewExcerptsMatch && req.method === 'GET') {
    const workstreamId = decodeURIComponent(overviewExcerptsMatch[1])
    try {
      const generation = await buildSnapshotGeneration(false, true)
      const project = generation.snapshot.workstreams.find((entry) => entry.id === workstreamId)
      if (!project) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workstream not found' }))
        return
      }
      const sinceParam = url.searchParams.get('since')?.trim() || undefined
      const sinceMs = sinceParam ? Date.parse(sinceParam) : Number.NaN
      const sessionSet = new Set(project.sessionIds)
      const projectSessions = generation.snapshot.sessions.filter((session) => sessionSet.has(session.id))
      const recentSessions = projectSessions
        .slice()
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 3)
      const changeCandidates = projectSessions
        .filter((session) => !sinceParam || (Number.isFinite(sinceMs) && Date.parse(session.updatedAt) > sinceMs))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      const topChangeSessions = changeCandidates.slice(0, 4)

      const neededIds = [...new Set([
        ...recentSessions.map((session) => session.id),
        ...topChangeSessions.map((session) => session.id),
      ])]
      const hydratedById = new Map<string, { session: typeof projectSessions[number]; messages: TranscriptParseResult['messages'] }>()
      await Promise.all(neededIds.map(async (sessionId) => {
        const result = generation.sessionResultById.get(sessionId)
        const session = projectSessions.find((entry) => entry.id === sessionId)
        if (!result || !session) return
        try {
          const hydrated = await hydrateSessionResult(result)
          hydratedById.set(sessionId, { session, messages: hydrated.messages })
        } catch {
          // Ignore individual session read failures; caller still gets available excerpts.
        }
      }))

      const summaries = recentSessions
        .map((session) => hydratedById.get(session.id))
        .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
        .map((entry) => extractOverviewSessionSummary(entry))
      const changeDetails = topChangeSessions
        .map((session) => hydratedById.get(session.id))
        .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
      const changes = extractOverviewChangeDigest(changeDetails, sinceParam)

      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        workstreamId,
        summaries,
        changes,
        changeSessionCount: changeCandidates.length,
      }))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to load overview excerpts', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  if (url.pathname === '/mobile/dashboard' && req.method === 'GET') {
    try {
      const generation = await buildSnapshotGeneration()
      const pinnedIds = (await getWorkspaceUiState()).pinnedWorkstreamIds
      const terminals = terminalRecords()
      const terminalsKey = terminals
        .map((t) => `${t.id}:${t.status}:${t.needsInput ? 1 : 0}:${t.exitCode ?? ''}:${t.userInteracted ? 1 : 0}:${t.lastActivityAt ?? ''}:${t.endedAt ?? ''}:${t.logBytes}:${t.title}`)
        .join('|')
      const stateKey = `${snapshotInvalidationSeq}:${generation.builtAt}:${getWorkstreamViewRevision()}:${pinnedIds.join(',')}:${terminalsKey}`

      let cached = mobileDashboardCache
      if (!cached || cached.stateKey !== stateKey) {
        const projects = generation.snapshot.workstreams.filter((project) => !project.archivedAt)
        const pinnedRanks = new Map(pinnedIds.map((id, index) => [id, index]))
        projects.sort((a, b) => {
          const aRank = pinnedRanks.get(a.id) ?? Number.POSITIVE_INFINITY
          const bRank = pinnedRanks.get(b.id) ?? Number.POSITIVE_INFINITY
          if (aRank !== bRank) return aRank - bRank
          return b.lastUpdatedAt.localeCompare(a.lastUpdatedAt)
        })
        const attention = buildAttentionItems(generation.snapshot)
        const body = JSON.stringify({ projects, attention, terminals })
        const etag = cached && cached.body === body
          ? cached.etag
          : `"${createHash('sha256').update(body).digest('base64url')}"`
        cached = { stateKey, etag, body }
        mobileDashboardCache = cached
      }

      if (ifNoneMatchMatches(req.headers['if-none-match'], cached.etag)) {
        res.writeHead(304, { etag: cached.etag, 'cache-control': 'no-store' })
        res.end()
        return
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        etag: cached.etag,
      })
      res.end(cached.body)
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to build mobile dashboard', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  if (url.pathname === '/workspace-ui-state' && (req.method === 'GET' || req.method === 'PATCH')) {
    try {
      if (req.method === 'GET') {
        const uiState = await getWorkspaceUiState()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(uiState))
        return
      }
      const body = await readJsonBody(req)
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workspace UI state patch must be a JSON object.' }))
        return
      }
      const uiState = await patchWorkspaceUiState(body)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(uiState))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Could not update workspace UI state', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  if (url.pathname === '/settings/auto-document' && (req.method === 'GET' || req.method === 'PATCH')) {
    try {
      if (req.method === 'GET') {
        const settings = await getAutoDocumentSettings()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(settings))
        return
      }
      const body = await readJsonBody(req)
      if (!body || typeof body.enabled !== 'boolean') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'enabled must be a boolean' }))
        return
      }
      const settings = await setAutoDocumentEnabled(body.enabled)
      recordActivity(`${settings.enabled ? 'Enabled' : 'Disabled'} automatic working document updates`)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(settings))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Could not update auto-document settings', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const documentMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/document(?:\/(draft|pending\/dismiss))?$/)
  if (documentMatch && (req.method === 'GET' || req.method === 'PATCH' || req.method === 'POST')) {
    try {
      const workstreamId = decodeURIComponent(documentMatch[1])
      const generation = await getGenerationForWorkstream(workstreamId)
      const project = generation.snapshot.workstreams.find((entry) => entry.id === workstreamId)
      if (!project) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workstream not found' }))
        return
      }
      const current = await getWorkstreamDocument(workstreamId)
      if (req.method === 'GET' && !documentMatch[2]) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(current))
        return
      }
      if (req.method === 'POST' && documentMatch[2] === 'draft') {
        const hydratedSessions = await hydrateSessionResultsForWorkstream(project, generation.sessionResults, {
          maxSessions: 22,
          prioritySessionIds: current.sourceSessionIds,
        })
        const draft = await draftWorkstreamDocument({ project, sessionResults: hydratedSessions, current })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(draft))
        return
      }
      if (req.method === 'POST' && documentMatch[2] === 'pending/dismiss') {
        const document = await dismissPendingAutoDraft(workstreamId)
        await resetWorkstreamAutoDocumentLedger(workstreamId, current.pendingAutoDraft?.evidenceThrough ?? document.evidenceThrough)
        recordActivity(`Dismissed auto-draft for ${project.name}`)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(document))
        return
      }
      if (req.method === 'PATCH' && !documentMatch[2]) {
        const body = await readJsonBody(req)
        const sections = body?.sections as Record<string, unknown> | undefined
        const names = ['overview', 'currentStatus', 'findings', 'decisions', 'openQuestions', 'nextSteps'] as const
        if (!body || typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision)
          || !sections || names.some((name) => typeof sections[name] !== 'string')) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'A document revision and all article sections are required.' }))
          return
        }
        const validSessionIds = new Set(project.sessionIds)
        const sourceSessionIds = Array.isArray(body?.sourceSessionIds)
          ? body.sourceSessionIds.filter((id): id is string => typeof id === 'string' && validSessionIds.has(id))
          : []
        const document = await saveWorkstreamDocument(
          workstreamId,
          body.revision as number,
          sections as unknown as WorkstreamDocumentSections,
          sourceSessionIds,
          typeof body.evidenceThrough === 'string' ? body.evidenceThrough : undefined,
        )
        await resetWorkstreamAutoDocumentLedger(workstreamId, document.evidenceThrough)
        recordActivity(`Updated working document for ${project.name}`)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(document))
        return
      }
      res.writeHead(405, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Method not allowed' }))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      const conflict = error instanceof DocumentConflictError
      res.writeHead(conflict ? 409 : 500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: conflict ? error.message : 'Could not update working document', detail: conflict ? undefined : error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const overviewChatMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/overview\/chat$/)
  if (overviewChatMatch && req.method === 'POST') {
    try {
      const workstreamId = decodeURIComponent(overviewChatMatch[1])
      const generation = await buildSnapshotGeneration()
      const project = generation.snapshot.workstreams.find((entry) => entry.id === workstreamId)
      if (!project) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workstream not found' }))
        return
      }
      const body = await readJsonBody(req)
      const names = ['overview', 'currentStatus', 'findings', 'decisions', 'openQuestions', 'nextSteps'] as const
      const question = typeof body?.question === 'string' ? body.question.trim() : ''
      const mode = body?.mode === 'rewrite' ? 'rewrite' : body?.mode === 'answer' ? 'answer' : null
      const section = names.find((name) => name === body?.section)
      if (!question || question.length > 2000 || !mode || (mode === 'rewrite' && !section)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'A question, mode, and valid article section are required.' }))
        return
      }
      const history = Array.isArray(body?.history)
        ? body.history.slice(-6).filter((turn): turn is { role: 'user' | 'assistant'; text: string } =>
          Boolean(turn && typeof turn === 'object' && !Array.isArray(turn)
            && (turn.role === 'user' || turn.role === 'assistant') && typeof turn.text === 'string'))
          .map((turn) => ({ role: turn.role, text: turn.text.slice(0, 1000) }))
        : []
      const currentDocument = await getWorkstreamDocument(workstreamId)
      const hydratedSessions = await hydrateSessionResultsForWorkstream(project, generation.sessionResults, {
        maxSessions: 22,
        prioritySessionIds: currentDocument.sourceSessionIds,
      })
      const answer = await askWorkstreamDocument({
        project, sessionResults: hydratedSessions,
        current: currentDocument, question, mode, section, history,
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(answer))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Could not answer workstream question', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const findingMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/directory-findings$/)
  if (req.method === 'POST' && findingMatch) {
    const id = decodeURIComponent(findingMatch[1])
    const project = (await getGenerationForWorkstream(id)).snapshot.workstreams.find(p => p.id === id)
    if (!project || project.archivedAt) throw new HttpRequestError(404, 'Active workstream not found.')
    const findings = await changeDirectoryFinding(project, await readJsonBody(req), () => {
      if (project.draft) {
        if (!retainDraftSource(project.id)) throw new FindingError('Cannot keep this draft as a source. Reopen it and try again.', 409)
        invalidateSnapshotCache()
      }
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ findings }))
    return
  }

  const investigationMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/investigations(?:\/([^/]+)\/(start|remove))?$/)
  if (investigationMatch && (req.method === 'GET' || req.method === 'POST')) {
    try {
      const workstreamId = decodeURIComponent(investigationMatch[1])
      const snapshot = (await getGenerationForWorkstream(workstreamId)).snapshot
      const project = snapshot.workstreams.find((entry) => entry.id === workstreamId)
      if (!project) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workstream not found' }))
        return
      }
      if (req.method === 'GET' && !investigationMatch[2]) {
        const links = await listInvestigations(workstreamId)
        const parentProject = links.parent && snapshot.workstreams.find((entry) => entry.id === links.parent?.parentWorkstreamId)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ...links, parentName: parentProject?.name }))
        return
      }
      const body = await readJsonBody(req)
      if (req.method === 'POST' && investigationMatch[3] === 'remove') {
        const removed = await removeInvestigation(workstreamId, decodeURIComponent(investigationMatch[2]))
        res.writeHead(removed ? 200 : 404, { 'content-type': 'application/json' })
        res.end(JSON.stringify(removed ? { removed: true } : { error: 'Queued investigation not found' }))
        return
      }
      if (req.method === 'POST' && !investigationMatch[2]) {
        const title = typeof body?.title === 'string' ? body.title.trim() : ''
        const question = typeof body?.question === 'string' ? body.question.trim() : ''
        if (!title || title.length > 120 || !question || question.length > 2000) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'A title and investigation question are required.' }))
          return
        }
        const item = await addInvestigation(workstreamId, title, question)
        recordActivity(`Queued investigation for ${project.name}`)
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ item }))
        return
      }
      if (req.method === 'POST' && investigationMatch[3] === 'start') {
        const id = decodeURIComponent(investigationMatch[2])
        const startKey = `${workstreamId}:${id}`
        if (startingInvestigations.has(startKey)) {
          res.writeHead(409, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'Investigation is already starting.' }))
          return
        }
        startingInvestigations.add(startKey)
        try {
          const item = await getInvestigation(workstreamId, id)
          const kind = body?.kind === 'claude' || body?.kind === 'codex' || body?.kind === 'agy' ? body.kind : null
          if (!item || item.childWorkstreamId || !kind) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'Choose a queued investigation and an agent.' }))
            return
          }
          const prompt = directoryPrompt(await directoryFindings(project.repoRoot))
          const { link, terminal } = await launchNamedWorkstream({
            kind, cwd: project.repoRoot, gitBranch: project.branch,
            title: `${terminalKindLabel(kind)} · ${item.title}`,
            contextDraft: [prompt, item.question].filter(Boolean).join('\n\n'),
          }, item.title, item.question, workstreamId, id)
          invalidateSnapshotCache()
          recordActivity(`Started linked investigation ${item.title}`)
          res.writeHead(201, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ item: link, terminal }))
          return
        } finally {
          startingInvestigations.delete(startKey)
        }
      }
      res.writeHead(405, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Method not allowed' }))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Could not update linked investigation', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const crossCheckMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/cross-check\/(dossier|start|findings)$/)
  if (crossCheckMatch && (req.method === 'POST' || req.method === 'GET')) {
    try {
      const workstreamId = decodeURIComponent(crossCheckMatch[1])
      const action = crossCheckMatch[2]
      const generation = await buildSnapshotGeneration()
      const project = generation.snapshot.workstreams.find((entry) => entry.id === workstreamId)
      if (!project) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workstream not found' }))
        return
      }
      const workstreamTerminals = terminalRecords().filter((record) => record.workstreamId === workstreamId)

      if (action === 'findings' && req.method === 'GET') {
        const verifyTerminals = workstreamTerminals
          .filter((record) =>
            (record.kind === 'claude' || record.kind === 'codex' || record.kind === 'agy')
            && isCrossCheckSessionTitle(record.title))
          .sort((a, b) => (b.lastActivityAt ?? b.startedAt).localeCompare(a.lastActivityAt ?? a.startedAt))
        const latestTerm = verifyTerminals.find((t) => t.status === 'running') ?? verifyTerminals[0]
        let rawOutput: string | undefined
        if (latestTerm) {
          try {
            rawOutput = readTerminalLog(latestTerm.id, 131_072).data
          } catch {
            // Ignore unreadable terminal log.
          }
        }
        let agyBrainRoots: string[] = []
        if (latestTerm?.kind === 'agy') {
          const agySessions = generation.snapshot.sessions.filter((s) =>
            project.sessionIds.includes(s.id) && s.agentKind === 'agy')
          const repoAgySessionIds = new Set(generation.snapshot.sessions
            .filter((s) => s.agentKind === 'agy' && s.projectId === project.repoId && !s.id.startsWith('terminal-'))
            .map((s) => s.id))
          agyBrainRoots = (await resolveWorkstreamAgyBrainRoots({
            project,
            workstreamTerminals,
            agySessions,
            repoAgySessionIds,
            terminal: latestTerm,
          })).agyBrainRoots
        }
        const hydratedSessions = await hydrateSessionResultsForWorkstream(project, generation.sessionResults, { maxSessions: 10 })
        const findings = await resolveWorkstreamCrossCheckFindings({
          workstreamId,
          sessionResults: hydratedSessions,
          workstreamSessionIds: project.sessionIds,
          latestVerifyTerminal: latestTerm
            ? {
                id: latestTerm.id,
                kind: latestTerm.kind as AgentHarnessKind,
                status: latestTerm.status,
                startedAt: latestTerm.startedAt,
                lastActivityAt: latestTerm.lastActivityAt,
                endedAt: latestTerm.endedAt,
                rawOutput,
              }
            : undefined,
          agyBrainRoots,
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ findings }))
        return
      }

      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Method not allowed' }))
        return
      }
      const body = await readJsonBody(req)
      const repoStat = await stat(project.repoRoot).catch(() => null)
      if (!repoStat?.isDirectory()) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: `Repository directory does not exist on disk: ${project.repoRoot}` }))
        return
      }
      const currentDocument = await getWorkstreamDocument(workstreamId)
      const requestedKind: AgentHarnessKind | undefined =
        body?.kind === 'claude' || body?.kind === 'codex' || body?.kind === 'agy' ? body.kind : undefined

      if (action === 'dossier') {
        const hydratedSessions = await hydrateSessionResultsForWorkstream(project, generation.sessionResults, { maxSessions: 10 })
        const { preview, prompt } = await prepareWorkstreamCrossCheckDossier({
          project,
          sessionResults: hydratedSessions,
          document: currentDocument,
          terminals: workstreamTerminals,
          reviewerKind: requestedKind,
        })
        recordActivity(`Prepared cross-check dossier for ${project.name}`)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ preview, prompt }))
        return
      }

      if (project.archivedAt) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Restore this archived workstream before starting a live cross-check terminal.' }))
        return
      }
      if (!requestedKind) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Choose an agent (claude, codex, or agy) to run the cross-check.' }))
        return
      }
      const cols = typeof body?.cols === 'number' ? body.cols : undefined
      const rows = typeof body?.rows === 'number' ? body.rows : undefined
      const startKey = `crosscheck:${workstreamId}:${requestedKind}`
      if (startingInvestigations.has(startKey)) {
        res.writeHead(409, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Cross-check is already starting for this agent.' }))
        return
      }
      startingInvestigations.add(startKey)
      try {
        const hydratedSessions = await hydrateSessionResultsForWorkstream(project, generation.sessionResults, { maxSessions: 10 })
        const { preview, prompt, auditDir } = await prepareWorkstreamCrossCheckDossier({
          project,
          sessionResults: hydratedSessions,
          document: currentDocument,
          terminals: workstreamTerminals,
          reviewerKind: requestedKind,
        })
        const terminal = createTerminal({
          kind: requestedKind,
          cwd: project.repoRoot,
          gitBranch: project.branch,
          workstreamId,
          title: `${terminalKindLabel(requestedKind)} · Verify (read-only)`,
          readOnlyPlan: true,
          addDirs: [auditDir],
          initialPrompt: prompt,
          cols,
          rows,
          indexImmediately: true,
        })
        invalidateSnapshotCache()
        recordActivity(`Started read-only ${harnessDisplayName(requestedKind)} cross-check in ${project.name}`)
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ preview, terminal, prompt }))
        return
      } finally {
        startingInvestigations.delete(startKey)
      }
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Could not start codebase cross-check', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const hudMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/hud(?:\/(deep-check))?$/)
  if (hudMatch && (req.method === 'GET' || req.method === 'POST')) {
    try {
      const workstreamId = decodeURIComponent(hudMatch[1])
      const subAction = hudMatch[2]
      const generation = await buildSnapshotGeneration(false, false, HUD_SNAPSHOT_CACHE_MS)
      const project = generation.snapshot.workstreams.find((entry) => entry.id === workstreamId)
      if (!project) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workstream not found' }))
        return
      }
      const workstreamTerminals = terminalRecords().filter((record) => record.workstreamId === workstreamId)

      if (!subAction && req.method === 'GET') {
        const agySessions = generation.snapshot.sessions.filter((s) =>
          project.sessionIds.includes(s.id) && s.agentKind === 'agy')
        const repoAgySessionIds = new Set(generation.snapshot.sessions
          .filter((s) => s.agentKind === 'agy' && s.projectId === project.repoId && !s.id.startsWith('terminal-'))
          .map((s) => s.id))
        const { agyBrainRoots } = await resolveWorkstreamAgyBrainRoots({
          project,
          workstreamTerminals,
          agySessions,
          repoAgySessionIds,
        })
        const hud = await buildWorkstreamSupervisorHudState({
          project,
          sessionResults: generation.sessionResults,
          terminals: workstreamTerminals,
          allRunningTerminals: terminalRecords().filter((record) => record.status === 'running'),
          readTerminalLogData: (terminalId, maxBytes) => readTerminalLog(terminalId, maxBytes).data,
          agyBrainRoots,
          enableCodexNarrative: true,
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(hud))
        return
      }

      if (subAction === 'deep-check' && req.method === 'POST') {
        if (project.archivedAt) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'Restore this archived workstream before running a deep check.' }))
          return
        }
        if (deepCheckRouteReservations.has(workstreamId)) {
          const currentDeep = await getWorkstreamDeepCheckState(workstreamId)
          const deepCheck = currentDeep.state.status === 'running'
            ? currentDeep.state
            : {
                status: 'running' as const,
                reviewerKind: currentDeep.state.reviewerKind,
                trigger: currentDeep.state.trigger,
                summary: 'Starting background deep check…',
                startedAt: new Date().toISOString(),
              }
          res.writeHead(202, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ deepCheck }))
          return
        }
        deepCheckRouteReservations.add(workstreamId)
        try {
          const repoStat = await stat(project.repoRoot).catch(() => null)
          if (!repoStat?.isDirectory()) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: `Repository directory does not exist on disk: ${project.repoRoot}` }))
            return
          }
          const currentDeep = await getWorkstreamDeepCheckState(workstreamId)
          if (currentDeep.state.status === 'running') {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ deepCheck: currentDeep.state }))
            return
          }
          const body = await readJsonBody(req)
          const requestedKind: AgentHarnessKind | undefined =
            body?.kind === 'claude' || body?.kind === 'codex' || body?.kind === 'agy' ? body.kind : undefined
          const trigger: 'manual' | 'auto_risky_turn' =
            body?.trigger === 'auto_risky_turn' ? 'auto_risky_turn' : 'manual'
          const fingerprint = typeof body?.fingerprint === 'string' && body.fingerprint.trim()
            ? body.fingerprint.trim().slice(0, 48)
            : undefined
          const currentDocument = await getWorkstreamDocument(workstreamId)
          const hydratedSessions = await hydrateSessionResultsForWorkstream(project, generation.sessionResults, { maxSessions: 10 })
          const deepCheck = await startHeadlessWorkstreamDeepCheck({
            project,
            sessionResults: hydratedSessions,
            document: currentDocument,
            terminals: workstreamTerminals,
            reviewerKind: requestedKind,
            trigger,
            fingerprint,
            onActivity: recordActivity,
          })
          res.writeHead(202, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ deepCheck }))
          return
        } finally {
          deepCheckRouteReservations.delete(workstreamId)
        }
      }

      res.writeHead(405, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Method not allowed' }))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Could not compute Supervisor HUD state', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const workstreamViewMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/view$/)
  if (workstreamViewMatch && req.method === 'POST') {
    const workstreamId = decodeURIComponent(workstreamViewMatch[1])
    const snapshot = (await getGenerationForWorkstream(workstreamId)).snapshot
    if (!snapshot.workstreams.some((workstream) => workstream.id === workstreamId && !workstream.archivedAt)) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Workstream not found' }))
      return
    }
    const body = await readJsonBody(req)
    const terminalId = typeof body?.terminalId === 'string'
      && terminalRecords().some((terminal) => terminal.id === body.terminalId && terminal.workstreamId === workstreamId)
      ? body.terminalId : undefined
    const view = await markWorkstreamViewed(workstreamId, terminalId)
    if (snapshotCache) {
      await applyWorkstreamViews(snapshotCache.snapshot.workstreams)
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ view, revision: getWorkstreamViewRevision() }))
    return
  }

  const continuationMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/continuation$/)
  if (continuationMatch && (req.method === 'GET' || req.method === 'POST')) {
    const workstreamId = decodeURIComponent(continuationMatch[1])
    const detail = await buildProjectDetail(workstreamId)
    if (!detail || detail.project.archivedAt) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Workstream not found' }))
      return
    }
    const sessions = detail.sessions.filter((session) => !session.id.startsWith('terminal-') && (
      session.agentKind === 'codex'
      || session.agentKind === 'agy'
      || (session.agentKind !== 'shell' && session.transcriptPath.toLowerCase().includes('/.claude/projects/'))
    )).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const repository = await inspectRepository(detail.project.repoRoot)
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ project: detail.project, sessions, repository }))
      return
    }
    const body = await readJsonBody(req)
    const session = sessions.find((candidate) => candidate.id === body?.sessionId)
    if (!session || typeof body?.repositoryFingerprint !== 'string') {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Choose a discovered Claude, Codex, or Antigravity CLI session to resume.' }))
      return
    }
    if (body.repositoryFingerprint !== (repository.fingerprint ?? 'unavailable')) {
      res.writeHead(409, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Repository state changed. Review it again before continuing.' }))
      return
    }
    if (resumingSessions.has(session.id) || terminalRecords().some((terminal) => terminal.status === 'running' && terminal.resumeSessionId === session.id)) {
      res.writeHead(409, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'This session is already running.' }))
      return
    }
    resumingSessions.add(session.id)
    try {
      try {
        if (!(await stat(session.cwd)).isDirectory()) throw new Error('Missing session directory')
      } catch {
        res.writeHead(409, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'The session directory is no longer available.' }))
        return
      }
      try {
        const kind = session.agentKind === 'codex' ? 'codex' : session.agentKind === 'agy' ? 'agy' : 'claude'
        const terminal = createTerminal({
          kind,
          cwd: session.cwd,
          workstreamId,
          gitBranch: detail.project.branch,
          resumeSessionId: session.id,
          contextDraft: directoryPrompt(await directoryFindings(session.cwd)),
          title: `${terminalKindLabel(kind)} · ${detail.project.name}`,
        })
        invalidateSnapshotCache()
        recordActivity(`Resumed ${terminalKindLabel(kind)} in ${detail.project.name}`)
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ terminal }))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Failed to resume session', detail: error instanceof Error ? error.message : String(error) }))
      }
    } finally {
      resumingSessions.delete(session.id)
    }
    return
  }

  const archiveWorkstreamMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/archive$/)
  if (archiveWorkstreamMatch && req.method === 'POST') {
    try {
      const workstreamId = decodeURIComponent(archiveWorkstreamMatch[1])
      const currentSnapshot = await buildSnapshot()
      if (!currentSnapshot.workstreams.some((workstream) => workstream.id === workstreamId)) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workstream not found' }))
        return
      }

      await archiveWorkstream(workstreamId)
      invalidateSnapshotCache()
      const snapshot = await buildSnapshot(true)
      const project = snapshot.workstreams.find((workstream) => workstream.id === workstreamId)
      if (!project) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Archived workstream was not found after rescan' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ project }))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to archive workstream', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const restoreWorkstreamMatch = url.pathname.match(/^\/workstreams\/([^/]+)\/restore$/)
  if (restoreWorkstreamMatch && req.method === 'POST') {
    try {
      const workstreamId = decodeURIComponent(restoreWorkstreamMatch[1])
      const currentSnapshot = await buildSnapshot()
      if (!currentSnapshot.workstreams.some((workstream) => workstream.id === workstreamId)) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Workstream not found' }))
        return
      }

      await restoreWorkstream(workstreamId)
      invalidateSnapshotCache()
      const snapshot = await buildSnapshot(true)
      const project = snapshot.workstreams.find((workstream) => workstream.id === workstreamId)
      if (!project) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Restored workstream was not found after rescan' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ project }))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to restore workstream', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  if (url.pathname === '/lessons/refine' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req)
      const requestedSessionIds = Array.isArray(body?.sessionIds)
        ? (body!.sessionIds as unknown[]).filter((id): id is string => typeof id === 'string')
        : undefined
      const projectId = typeof body?.projectId === 'string' ? body.projectId : undefined
      const generation = await buildSnapshotGeneration()
      let projectSessionIds: string[] | undefined
      if (projectId !== undefined) {
        const project = generation.snapshot.workstreams.find((p) => p.id === projectId)
        if (!project) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'Project not found' }))
          return
        }
        projectSessionIds = project.sessionIds
      }
      const sessionIds = resolveRefineSessionScope({ projectSessionIds, requestedSessionIds })
      const force = Boolean(body?.force)
      const dryRun = Boolean(body?.dryRun)
      const hydrateSession = (entry: TranscriptParseResult) => hydrateSessionResult(entry, { cache: false })
      if (dryRun) {
        const preview = await dryRunRefine({
          sessionResults: generation.sessionResults,
          sessionIds,
          force,
          hydrateSession,
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ dryRun: true, preview }))
        return
      }
      const status = startRefineJob({
        sessionResults: generation.sessionResults,
        sessionIds,
        force,
        hydrateSession,
      })
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end(JSON.stringify(status))
    } catch (error) {
      if (error instanceof HttpRequestError || error instanceof URIError) throw error
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to start refine job', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const jobMatch = url.pathname.match(/^\/lessons\/refine\/status\/([^/]+)$/)
  if (jobMatch) {
    const job = getJob(decodeURIComponent(jobMatch[1]))
    if (!job) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Job not found' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(job))
    return
  }

  if (url.pathname === '/lessons/refined') {
    const sessionId = url.searchParams.get('sessionId')
    const items = sessionId ? await getRefinedForSession(sessionId) : await getAllRefined()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ items }))
    return
  }

  if (url.pathname === '/search/messages') {
    try {
      const query = url.searchParams.get('q') ?? ''
      const workstreamId = url.searchParams.get('workstreamId')?.trim() || undefined
      const sessionId = url.searchParams.get('sessionId')?.trim() || undefined
      const results = await searchMessages(query, { workstreamId, sessionId })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(results))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to search messages', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  if (url.pathname === '/projects') {
    try {
      const snapshot = await buildSnapshot()
      const archivedOnly = url.searchParams.get('archived') === '1'
      const includeArchived = url.searchParams.get('includeArchived') === '1'
      const projects = snapshot.workstreams.filter((project) => {
        if (archivedOnly) return Boolean(project.archivedAt)
        if (includeArchived) return true
        return !project.archivedAt
      })
      const pinnedIds = (await getWorkspaceUiState()).pinnedWorkstreamIds
      const pinnedRanks = new Map(pinnedIds.map((id, index) => [id, index]))
      projects.sort((a, b) => {
        const aRank = pinnedRanks.get(a.id) ?? Number.POSITIVE_INFINITY
        const bRank = pinnedRanks.get(b.id) ?? Number.POSITIVE_INFINITY
        if (aRank !== bRank) return aRank - bRank
        return b.lastUpdatedAt.localeCompare(a.lastUpdatedAt)
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ projects }))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to list projects', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const suggestTitleMatch = url.pathname.match(/^\/projects\/([^/]+)\/suggest-title$/)
  if (suggestTitleMatch && req.method === 'POST') {
    const projectId = decodeURIComponent(suggestTitleMatch[1])
    try {
      const generation = await buildSnapshotGeneration()
      const snapshot = generation.snapshot
      const project = snapshot.workstreams.find((p) => p.id === projectId)
      if (!project) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Project not found' }))
        return
      }
      const sessionResults = generation.sessionResults
      const openers: SessionOpener[] = []
      for (const id of project.sessionIds) {
        const entry = sessionResults.find((r) => r.session.id === id)
        if (!entry) continue
        const firstUser = entry.messages
          .slice()
          .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
          .find((m) => m.role === 'user' && m.text && !m.text.startsWith('<local-command-caveat>'))
        if (firstUser) openers.push({ startedAt: entry.session.startedAt, firstUserText: firstUser.text })
      }
      openers.sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      const touchedPaths = snapshot.workLocations.filter(
        (loc) =>
          (loc.evidence === 'touched' || loc.evidence === 'inspected') &&
          loc.sessionIds.some((id) => project.sessionIds.includes(id)),
      )
      const suggestion = await suggestProjectTitle({ project, sessionOpeners: openers, touchedPaths })
      const labelInput = buildWorkstreamLabelInput(project, sessionResults, snapshot.workLocations)
      const savedLabel = await putSuggestedWorkstreamLabel(labelInput, suggestion.name)
      if (!savedLabel) throw new Error('Suggested title was too short')
      await setProjectTitle(projectId, null)
      invalidateSnapshotCache()
      recordActivity(`Suggested title: "${savedLabel}"`)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, projectId, ...suggestion, name: savedLabel }))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to suggest title', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const projectRootMatch = url.pathname.match(/^\/projects\/([^/]+)\/root$/)
  if (projectRootMatch && req.method === 'GET') {
    const projectId = decodeURIComponent(projectRootMatch[1])
    try {
      const snapshot = (await getGenerationForWorkstream(projectId)).snapshot
      const project = snapshot.workstreams.find((entry) => entry.id === projectId)
      if (!project) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Project not found' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: project.id, repoRoot: project.repoRoot }))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to resolve project root', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const projectMatch = url.pathname.match(/^\/projects\/([^/]+)$/)
  if (projectMatch) {
    const projectId = decodeURIComponent(projectMatch[1])
    if (req.method === 'PATCH') {
      try {
        const body = await readJsonBody(req)
        const title = typeof body?.title === 'string' ? body.title : null
        await setProjectTitle(projectId, title)
        invalidateSnapshotCache()
        recordActivity(title ? `Renamed project: "${title.trim()}"` : `Cleared project title`)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, projectId, title: title?.trim() || null }))
      } catch (error) {
        if (error instanceof HttpRequestError || error instanceof URIError) throw error
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Failed to update project title', detail: error instanceof Error ? error.message : String(error) }))
      }
      return
    }
    try {
      const detail = await buildProjectDetail(projectId)
      if (!detail) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Project not found' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(detail))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to build project detail', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  const sessionMatch = url.pathname.match(/^\/sessions\/([^/]+)$/)
  if (sessionMatch) {
    const sessionId = decodeURIComponent(sessionMatch[1])
    if (req.method === 'PATCH') {
      try {
        const body = await readJsonBody(req)
        const title = typeof body?.title === 'string' ? body.title : null
        await setSessionTitle(sessionId, title)
        invalidateSnapshotCache()
        recordActivity(title ? `Renamed session: "${title.trim()}"` : `Cleared session title`)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, sessionId, title: title?.trim() || null }))
      } catch (error) {
        if (error instanceof HttpRequestError || error instanceof URIError) throw error
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Failed to update session title', detail: error instanceof Error ? error.message : String(error) }))
      }
      return
    }
    try {
      const includeAllMessages = url.searchParams.get('full') === '1'
      const aroundMessageId = url.searchParams.get('aroundMessageId')?.trim() || undefined
      const aroundTimestamp = url.searchParams.get('aroundTimestamp')?.trim() || undefined
      const detail = await buildSessionDetail(sessionId, {
        includeAllMessages,
        aroundMessageId,
        aroundTimestamp,
      })
      if (!detail) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Session not found' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(detail))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to build session detail', detail: error instanceof Error ? error.message : String(error) }))
    }
    return
  }

  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: 'Not found' }))
  } catch (error) {
    if (res.headersSent) {
      if (!res.writableEnded) res.end()
      return
    }
    if (error instanceof HttpRequestError || error instanceof FindingError) {
      res.writeHead(error.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: error.message }))
      return
    }
    if (error instanceof URIError) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Invalid URL encoding' }))
      return
    }
    recordError('http', error instanceof Error ? error.message : String(error))
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'Internal sidecar error', detail: error instanceof Error ? error.message : String(error) }))
  }
})

const AUTO_DOCUMENT_TICK_MS = 5 * 60 * 1000
let autoDocumentTimer: NodeJS.Timeout | null = null

async function runScheduledAutoDocumentTick() {
  if (shuttingDown) return
  try {
    const settings = await getAutoDocumentSettings()
    if (!settings.enabled) return
    const generation = await buildSnapshotGeneration()
    await runAutoDocumentPass({
      workstreams: generation.snapshot.workstreams,
      sessionResults: generation.sessionResults,
      hydrateSession: (entry) => hydrateSessionResult(entry),
      onActivity: recordActivity,
    })
  } catch (error) {
    recordError('autoDocument', error instanceof Error ? error.message : String(error))
  }
}

async function startServer() {
  try {
    const migration = await migrateLegacyClauderatorState({ terminalLogDir, cacheDir, stateDir })
    if (migration.terminalLogFilesCopied || migration.savedEntriesImported) {
      recordActivity(
        `Imported legacy Clauderator state: ${migration.terminalLogFilesCopied} terminal files, ${migration.savedEntriesImported} saved entries`,
      )
    }
  } catch (error) {
    // Migration is a convenience. A malformed legacy file must never prevent
    // the new app from starting normally.
    recordError('legacyMigration', error instanceof Error ? error.message : String(error))
  }

  // Bind explicitly to loopback so the sidecar is never reachable off-host.
  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error(`[gogoagent/sidecar] server error on 127.0.0.1:${port}: ${error.message}`)
    process.exit(1)
  })
  server.listen(port, '127.0.0.1', () => {
  try {
    // Do this only after binding succeeds. A second sidecar that loses the
    // port race must not replace the live sidecar's token file.
    writeAuthTokenFile()
  } catch (error) {
    console.error(`[gogoagent/sidecar] failed to write authentication token: ${error instanceof Error ? error.message : String(error)}`)
    server.close(() => process.exit(1))
    return
  }
  autoDocumentTimer = setInterval(() => {
    void runScheduledAutoDocumentTick()
  }, AUTO_DOCUMENT_TICK_MS)
  autoDocumentTimer.unref()
  console.log(`[gogoagent/sidecar] listening on http://127.0.0.1:${port}`)
  })
}

void startServer()

let shuttingDown = false
function shutdown(signal: NodeJS.Signals) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[gogoagent/sidecar] received ${signal}, shutting down`)
  if (autoDocumentTimer) {
    clearInterval(autoDocumentTimer)
    autoDocumentTimer = null
  }
  const flushAutoDoc = flushAutoDocumentStore().catch(() => undefined)
  const flushTranscripts = flushTranscriptCache({ force: true }).catch(() => undefined)
  stopMobileGatewayOnExit()
  shutdownAllCodexRunners()
  shutdownAllHeadlessDeepChecks()
  shutdownAllTerminals()
  for (const sse of [...activeSseResponses]) {
    try {
      sse.end()
    } catch {
      // Ignore already-closed SSE sockets.
    }
  }
  activeSseResponses.clear()
  const cleanup = Promise.all([
    flushAutoDoc,
    flushTranscripts,
    unlink(authTokenPath).catch(() => undefined),
  ])
  server.close(() => {
    void cleanup.finally(() => process.exit(0))
  })
  server.closeAllConnections?.()
  // If keep-alive connections prevent server.close from completing, force
  // exit after a short grace period so we always release the port.
  setTimeout(() => {
    void cleanup.finally(() => process.exit(0))
  }, 1500).unref()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
