import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, open, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  AgentHarnessKind,
  CrossCheckDecisionCard,
  Project,
  SupervisorHudApprovalBrief,
  SupervisorHudCheckRun,
  SupervisorHudDeepCheckState,
  SupervisorHudPhase,
  SupervisorHudRegressionAlert,
  SupervisorHudStep,
  SupervisorHudTouchedFile,
  WorkstreamDocument,
  WorkstreamSupervisorHudState,
} from '@gogoagent/shared'
import {
  auditDirForWorkstream,
  computeWorkstreamAgentUsage,
  harnessDisplayName,
  inferSessionHarnessKind,
  isCrossCheckSessionTitle,
  parseSupervisorJsonFromText,
  prepareWorkstreamCrossCheckDossier,
  rankCrossCheckReviewers,
} from './crossCheckAudit.js'
import { resolveReadableApprovalBrief } from './hudApprovalBrief.js'
import {
  resolveHudNarrative,
  type HudDialogueTurn,
  type HudLiveActivity,
} from './hudNarrative.js'
import type { TranscriptParseResult } from './parseTranscript.js'
import type { CodexRunner } from './refineLessons.js'

const execFileAsync = promisify(execFile)

const TAIL_READ_BYTES = 768 * 1024
const HEADLESS_TIMEOUT_MS = 180_000
const ANATOMY_CACHE_TTL_MS = 60_000
const GIT_CACHE_TTL_MS = 3_000
const MAX_BRIDGE_SCAN_FILES = 200
const MAX_BRIDGE_SCAN_FILE_BYTES = 256 * 1024
const MAX_FALLBACK_REF_SCAN_FILES = 900
const MAX_FALLBACK_REF_FILE_BYTES = 512 * 1024
const MAX_GIT_DIFF_CACHE_CHARS = 512 * 1024

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  'vendor',
  'coverage',
])

const EXT_TO_LANG: Record<string, string> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.cts': 'TypeScript',
  '.mts': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.py': 'Python',
  '.rs': 'Rust',
  '.go': 'Go',
  '.cc': 'C/C++',
  '.cpp': 'C/C++',
  '.cxx': 'C/C++',
  '.c': 'C/C++',
  '.h': 'C/C++',
  '.hpp': 'C/C++',
  '.sh': 'Shell',
  '.sql': 'SQL',
  '.css': 'CSS',
  '.html': 'HTML',
  '.json': 'JSON',
  '.toml': 'TOML',
  '.yaml': 'YAML',
  '.yml': 'YAML',
  '.md': 'Markdown',
}

const CODE_LANGS = new Set([
  'TypeScript',
  'JavaScript',
  'Python',
  'Rust',
  'Go',
  'C/C++',
  'Shell',
  'SQL',
])

const MANIFEST_NAMES = new Set([
  'package.json',
  'Cargo.toml',
  'go.mod',
  'CMakeLists.txt',
  'pyproject.toml',
  'requirements.txt',
  'setup.py',
  'Makefile',
  'Dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
])

const ENTRYPOINT_RE = /^(?:start\.sh|remote_start\.sh|main\.[a-z0-9]+|index\.[a-z0-9]+|server\.[a-z0-9]+|app\.[a-z0-9]+|cli\.[a-z0-9]+|mod\.rs|lib\.rs)$/i
const SHADOW_OR_LEGACY_RE = /(?:^|[/._-])(?:v[234]|legacy|old|deprecated|shadow|backup|shim)(?:$|[_.-])/i
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:_test|\.(?:test|spec))\.[a-z0-9]+$/i
const DOC_ONLY_RE = /\.(?:md|mdx|txt|rst)$/i
const CONFIG_FILE_RE = /(?:^|\/)(?:tsconfig[^/]*\.json|\.eslintrc[^/]*|eslint\.config\.[a-z]+|vite\.config\.[a-z]+|vitest\.config\.[a-z]+|jest\.config\.[a-z]+)$/i

const SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|Bearer\s+[A-Za-z0-9._-]{20,})\b/g

const VERIFICATION_CMD_RE = /\b(?:pytest|py\.test|jest|vitest|mocha|ava|cargo\s+(?:test|check|clippy|build)|go\s+(?:test|vet|build)|node\s+--test|(?:pnpm|npm|yarn|bun)\b[^\n]*\b(?:test(?::[A-Za-z0-9:_-]+)?|typecheck|check|build|lint|verify)\b|tsc\b|ruff\s+check|mypy\b|flake8\b|golangci-lint\b|make\s+(?:test|check|build)|ctest\b|(?:node|tsx|python3?|bash|sh)\s+[^\n]*(?:smoke|test|verify)[A-Za-z0-9._/-]*)/i

const COMPLETION_CLAIM_RE = /\b(?:all\s+tests?\s+pass(?:ed|ing)?|verified|completed|fixed|resolved|implemented|wired\s+up|passing|passes|finished|everything\s+is\s+(?:in\s+place|working|ready)|done)\b/i

const FFI_OR_BRIDGE_RE = /\b(?:ctypes\.CDLL|cffi\.FFI|pyo3::|#\[\s*pyfunction\s*\]|extern\s+"C"|import\s+"C"|node-pty|dlopen\s*\(|child_process|execFile(?:Sync)?\s*\(|spawn(?:Sync)?\s*\(|subprocess\.(?:Popen|run|check_output)|exec\.Command\s*\(|std::process::Command)\b/

export interface HudTerminalRecord {
  id: string
  kind: 'claude' | 'codex' | 'agy' | 'shell'
  status: 'running' | 'exited'
  title: string
  cwd: string
  workstreamId?: string
  resumeSessionId?: string
  needsInput?: boolean
  userInteracted?: boolean
  startedAt: string
  lastActivityAt?: string
  endedAt?: string
  exitCode?: number | null
}

export interface ParsedPatchFile {
  relPath: string
  operation: 'add' | 'update' | 'delete'
  addedLines: string[]
  removedLines: string[]
  previewLines: string[]
}

export interface LiveSessionEvent {
  seq: number
  at: string
  kind: 'user_prompt' | 'thinking' | 'tool_call' | 'tool_result' | 'assistant_reply' | 'assistant_note'
  callId?: string
  toolName?: string
  category?: 'read' | 'mutate' | 'verify' | 'execute' | 'other'
  summary?: string
  description?: string
  justification?: string
  bypassSandbox?: boolean
  text?: string
  commands?: string[]
  patches?: ParsedPatchFile[]
  isError?: boolean
  isUserRejection?: boolean
  exitCode?: number
  outputSnippet?: string
}

export interface LiveJsonlInspection {
  harness: AgentHarnessKind
  transcriptPath: string
  updatedAt: string
  currentPrompt?: string
  latestAction?: string
  latestReply?: string
  latestThinking?: string
  steps: SupervisorHudStep[]
  events: LiveSessionEvent[]
  pendingToolCall?: LiveSessionEvent
}

interface CachedRepoAnatomy {
  atMs: number
  languages: Array<{ language: string; files: number }>
  manifests: string[]
  bridgeCount: number
  searchableFiles: string[]
}

interface CachedGitSnapshot {
  atMs: number
  branch?: string
  statusByRelPath: Map<string, string>
  numstatByRelPath: Map<string, { added: number; removed: number }>
  diffText: string
}

interface PersistedDeepCheckRecord {
  workstreamId: string
  state: SupervisorHudDeepCheckState
  alerts: SupervisorHudRegressionAlert[]
  checkedFingerprint?: string
}

interface InFlightDeepCheck {
  child?: ChildProcess
  aborted?: boolean
  state: SupervisorHudDeepCheckState
  fingerprint?: string
}

const MAX_ANATOMY_CACHE_ENTRIES = 8
const MAX_GIT_CACHE_ENTRIES = 16
const anatomyCache = new Map<string, CachedRepoAnatomy>()
const anatomyInFlight = new Map<string, Promise<CachedRepoAnatomy>>()
const gitCache = new Map<string, CachedGitSnapshot>()
const gitInFlight = new Map<string, Promise<CachedGitSnapshot>>()
const inFlightDeepChecks = new Map<string, InFlightDeepCheck>()

function setBoundedCache<T>(cache: Map<string, T>, key: string, value: T, maxEntries: number) {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function resolveContainedRepoPath(repoRoot: string, relPath: string): string | null {
  if (!repoRoot || !relPath || path.isAbsolute(relPath) || relPath.includes('\0')) return null
  const resolvedRoot = path.resolve(repoRoot)
  const resolvedPath = path.resolve(resolvedRoot, relPath)
  const rel = path.relative(resolvedRoot, resolvedPath)
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null
  return resolvedPath
}

function killDeepCheckProcess(child: ChildProcess | undefined, signal: NodeJS.Signals) {
  if (!child || child.exitCode !== null) return
  try {
    if (process.platform !== 'win32' && child.pid) {
      process.kill(-child.pid, signal)
      return
    }
  } catch {
    // Fall back to direct child signal.
  }
  try {
    child.kill(signal)
  } catch {
    // Ignore already exited child.
  }
}

function scrubText(raw: string, maxLen = 220): string {
  if (!raw) return ''
  const cleaned = raw.replace(SECRET_RE, '[REDACTED]').trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`
}

function scrubSingleLine(raw: string, maxLen = 180): string {
  return scrubText(raw.replace(/\s+/g, ' '), maxLen)
}

function scrubMultiline(raw: string, maxLines = 38, maxChars = 3400): string {
  if (!raw) return ''
  const cleaned = raw.replace(SECRET_RE, '[REDACTED]').replace(/\r\n/g, '\n')
  const lines = cleaned.split('\n')
  const sliced = lines.slice(0, maxLines).join('\n')
  const suffix = lines.length > maxLines ? `\n… (${lines.length - maxLines} more lines)` : ''
  const joined = `${sliced}${suffix}`
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1)}…`
}

function toRelPath(repoRoot: string, rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^['"]|['"]$/g, '')
  if (!trimmed) return ''
  if (!path.isAbsolute(trimmed)) {
    return trimmed.replace(/^\.\//, '')
  }
  const rel = path.relative(repoRoot, trimmed)
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel || path.basename(trimmed)
  }
  return trimmed
}

function languageForPath(filePath: string): string {
  const base = path.basename(filePath)
  if (MANIFEST_NAMES.has(base)) return 'Manifest'
  const ext = path.extname(base).toLowerCase()
  return EXT_TO_LANG[ext] ?? 'File'
}

function isVerifiableTargetFile(relPath: string): boolean {
  if (!relPath) return false
  if (DOC_ONLY_RE.test(relPath)) return false
  if (relPath.startsWith('.gogoagent/') || relPath.includes('/scratch/')) return false
  const ext = path.extname(relPath).toLowerCase()
  const base = path.basename(relPath)
  return Boolean(EXT_TO_LANG[ext]) || MANIFEST_NAMES.has(base)
}

function isProductionCodeFile(relPath: string): boolean {
  if (!relPath || TEST_FILE_RE.test(relPath) || DOC_ONLY_RE.test(relPath) || CONFIG_FILE_RE.test(relPath)) {
    return false
  }
  const lang = languageForPath(relPath)
  return CODE_LANGS.has(lang)
}

async function readTailLines(filePath: string, maxBytes = TAIL_READ_BYTES): Promise<string[]> {
  let handle
  try {
    handle = await open(filePath, 'r')
    const info = await handle.stat()
    if (info.size <= 0) return []
    const readSize = Math.min(info.size, maxBytes)
    const offset = Math.max(0, info.size - readSize)
    const buffer = Buffer.allocUnsafe(readSize)
    const { bytesRead } = await handle.read(buffer, 0, readSize, offset)
    let chunk = buffer.subarray(0, bytesRead).toString('utf8')
    if (offset > 0) {
      const nl = chunk.indexOf('\n')
      chunk = nl >= 0 ? chunk.slice(nl + 1) : ''
    }
    return chunk.split(/\r?\n/).filter((line) => line.trim().length > 0)
  } catch {
    return []
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function buildPatchFromOldNew(
  relPath: string,
  oldStr: string,
  newStr: string,
  operation: 'add' | 'update' | 'delete' = 'update',
): ParsedPatchFile {
  const oldLines = oldStr ? oldStr.replace(/\r\n/g, '\n').split('\n') : []
  const newLines = newStr ? newStr.replace(/\r\n/g, '\n').split('\n') : []

  if (operation === 'add') {
    const previewLines = newLines.slice(0, 34).map((l) => `+${l}`)
    return {
      relPath,
      operation: 'add',
      addedLines: newLines.slice(0, 220),
      removedLines: [],
      previewLines,
    }
  }

  if (operation === 'delete') {
    const previewLines = oldLines.slice(0, 34).map((l) => `-${l}`)
    return {
      relPath,
      operation: 'delete',
      addedLines: [],
      removedLines: oldLines.slice(0, 220),
      previewLines,
    }
  }

  // Find common prefix & suffix for compact contextual diff preview.
  let prefix = 0
  while (
    prefix < oldLines.length
    && prefix < newLines.length
    && oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1
  }
  let oldEnd = oldLines.length - 1
  let newEnd = newLines.length - 1
  while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1
    newEnd -= 1
  }

  const removedLines = oldLines.slice(prefix, oldEnd + 1)
  const addedLines = newLines.slice(prefix, newEnd + 1)
  const previewLines: string[] = []
  const ctxStart = Math.max(0, prefix - 2)
  for (let i = ctxStart; i < prefix; i++) previewLines.push(` ${oldLines[i]}`)
  for (const r of removedLines.slice(0, 18)) previewLines.push(`-${r}`)
  for (const a of addedLines.slice(0, 22)) previewLines.push(`+${a}`)
  const ctxEnd = Math.min(oldLines.length, oldEnd + 3)
  for (let i = oldEnd + 1; i < ctxEnd; i++) previewLines.push(` ${oldLines[i]}`)

  return {
    relPath,
    operation: 'update',
    addedLines: addedLines.slice(0, 220),
    removedLines: removedLines.slice(0, 220),
    previewLines: previewLines.slice(0, 42),
  }
}

function parseCodexApplyPatch(patchText: string, repoRoot: string): ParsedPatchFile[] {
  if (
    !patchText.includes('*** Begin Patch')
    && !patchText.includes('*** Update File:')
    && !patchText.includes('*** Add File:')
  ) {
    return []
  }
  const results: ParsedPatchFile[] = []
  let current: ParsedPatchFile | null = null
  for (const line of patchText.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('*** Add File:')) {
      if (current) results.push(current)
      current = {
        relPath: toRelPath(repoRoot, line.slice('*** Add File:'.length)),
        operation: 'add',
        addedLines: [],
        removedLines: [],
        previewLines: [],
      }
    } else if (line.startsWith('*** Update File:')) {
      if (current) results.push(current)
      current = {
        relPath: toRelPath(repoRoot, line.slice('*** Update File:'.length)),
        operation: 'update',
        addedLines: [],
        removedLines: [],
        previewLines: [],
      }
    } else if (line.startsWith('*** Delete File:')) {
      if (current) results.push(current)
      current = {
        relPath: toRelPath(repoRoot, line.slice('*** Delete File:'.length)),
        operation: 'delete',
        addedLines: [],
        removedLines: [],
        previewLines: [],
      }
    } else if (line.startsWith('*** End Patch')) {
      if (current) {
        results.push(current)
        current = null
      }
    } else if (current) {
      if (current.previewLines.length < 42 && (line.startsWith('@@') || line.startsWith('+') || line.startsWith('-') || line.startsWith(' '))) {
        current.previewLines.push(line)
      }
      if (line.startsWith('+') && !line.startsWith('+++') && current.addedLines.length < 220) {
        current.addedLines.push(line.slice(1))
      } else if (line.startsWith('-') && !line.startsWith('---') && current.removedLines.length < 220) {
        current.removedLines.push(line.slice(1))
      }
    }
  }
  if (current) results.push(current)
  return results.filter((item) => Boolean(item.relPath))
}

function normalizeStepStatus(raw: unknown): SupervisorHudStep['status'] {
  const s = typeof raw === 'string' ? raw.toLowerCase().trim() : ''
  if (s === 'done' || s === 'completed' || s === 'complete' || s === 'skipped') return 'done'
  if (s === 'in_progress' || s === 'in-progress' || s === 'active' || s === 'running') return 'in_progress'
  return 'pending'
}

function unquoteAgyArg(val: unknown): string {
  if (typeof val !== 'string') return ''
  const trimmed = val.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

function parseMaybeJson(val: unknown): unknown {
  if (typeof val !== 'string') return val
  let cur: unknown = val.trim()
  for (let depth = 0; depth < 2; depth++) {
    if (typeof cur !== 'string') break
    try {
      cur = JSON.parse(cur)
    } catch {
      break
    }
  }
  return cur
}

function classifyShellCommand(cmd: string): 'verify' | 'read' | 'execute' {
  const trimmed = cmd.trim()
  if (!trimmed) return 'execute'
  if (VERIFICATION_CMD_RE.test(trimmed)) return 'verify'
  const isRead =
    /^(?:cat|less|head|tail|grep|rg|find|ls|tree|stat|file|sed\s+-n|git\s+(?:status|diff|log|show|rev-parse|branch)|pwd|which)\b/.test(trimmed)
    && !/\s+>\s*|\btee\b|\bsed\s+-i\b|\brm\s+/.test(trimmed)
  return isRead ? 'read' : 'execute'
}

function parseClaudeTail(lines: string[], transcriptPath: string, repoRoot: string): LiveJsonlInspection {
  const events: LiveSessionEvent[] = []
  let steps: SupervisorHudStep[] = []
  const taskMap = new Map<string, SupervisorHudStep>()
  let taskCounter = 0
  let updatedAt = ''
  let currentPrompt: string | undefined
  let latestReply: string | undefined
  let seq = 0
  const callById = new Map<string, LiveSessionEvent>()

  for (const line of lines) {
    let row: Record<string, unknown>
    try {
      row = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const ts = typeof row.timestamp === 'string' && row.timestamp ? row.timestamp : updatedAt || new Date().toISOString()
    if (typeof row.timestamp === 'string' && row.timestamp) updatedAt = row.timestamp

    const rowType = String(row.type ?? '')
    const msg = row.message && typeof row.message === 'object' ? (row.message as Record<string, unknown>) : undefined
    if (!msg) continue

    if (rowType === 'user') {
      if (typeof msg.content === 'string') {
        const cleaned = msg.content
          .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '')
          .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
          .trim()
        if (cleaned && !cleaned.startsWith('<local-command')) {
          currentPrompt = scrubSingleLine(cleaned, 200)
          events.push({ seq: ++seq, at: ts, kind: 'user_prompt', text: scrubSingleLine(cleaned, 520) })
        }
      } else if (Array.isArray(msg.content)) {
        const textParts: string[] = []
        for (const blk of msg.content) {
          if (!blk || typeof blk !== 'object') continue
          const b = blk as Record<string, unknown>
          if (b.type === 'text' && typeof b.text === 'string') {
            const cleaned = b.text
              .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '')
              .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
              .trim()
            if (cleaned && !cleaned.startsWith('<local-command')) textParts.push(cleaned)
          } else if (b.type === 'tool_result') {
            const callId = typeof b.tool_use_id === 'string' ? b.tool_use_id : ''
            let out = ''
            if (typeof b.content === 'string') out = b.content
            else if (Array.isArray(b.content)) {
              out = b.content
                .map((x) => (x && typeof x === 'object' && typeof (x as Record<string, unknown>).text === 'string' ? String((x as Record<string, unknown>).text) : ''))
                .join('\n')
            }
            const isUserRejection = /doesn't want to proceed|tool use was rejected|rejected by user/i.test(out)
            const exitMatch = out.match(/(?:Exit code|exited with code)\s+(-?\d+)/i)
            const exitCode = exitMatch ? Number(exitMatch[1]) : b.is_error === true ? 1 : 0
            const isError = b.is_error === true || isUserRejection || exitCode !== 0
            const linked = callById.get(callId)
            events.push({
              seq: ++seq,
              at: ts,
              kind: 'tool_result',
              callId,
              toolName: linked?.toolName,
              category: linked?.category,
              commands: linked?.commands,
              isError,
              isUserRejection,
              exitCode,
              outputSnippet: scrubMultiline(out, 14, 900),
            })
            callById.delete(callId)
          }
        }
        if (textParts.length) {
          const joined = textParts.join(' ')
          currentPrompt = scrubSingleLine(joined, 200)
          events.push({ seq: ++seq, at: ts, kind: 'user_prompt', text: scrubSingleLine(joined, 520) })
        }
      }
    } else if (rowType === 'assistant' && Array.isArray(msg.content)) {
      const textParts: string[] = []
      let sawToolCall = false
      for (const blk of msg.content) {
        if (!blk || typeof blk !== 'object') continue
        const b = blk as Record<string, unknown>
        if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
          const cleaned = scrubSingleLine(b.thinking, 420)
          if (cleaned && (events.at(-1)?.kind !== 'thinking' || events.at(-1)?.text !== cleaned)) {
            events.push({ seq: ++seq, at: ts, kind: 'thinking', text: cleaned })
          }
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          textParts.push(b.text.trim())
        } else if (b.type === 'tool_use') {
          sawToolCall = true
          const callId = typeof b.id === 'string' ? b.id : `claude-${seq}`
          const toolName = typeof b.name === 'string' ? b.name : 'tool'
          const inp = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>

          if (toolName === 'TodoWrite' && Array.isArray(inp.todos)) {
            const parsedSteps: SupervisorHudStep[] = []
            for (const item of inp.todos) {
              if (!item || typeof item !== 'object') continue
              const obj = item as Record<string, unknown>
              const title = typeof obj.content === 'string'
                ? obj.content.trim()
                : typeof obj.title === 'string'
                  ? obj.title.trim()
                  : ''
              if (title) {
                parsedSteps.push({ title: scrubSingleLine(title, 110), status: normalizeStepStatus(obj.status) })
              }
            }
            if (parsedSteps.length > 0) steps = parsedSteps.slice(0, 12)
          } else if (toolName === 'TaskCreate') {
            const title = typeof inp.subject === 'string' ? inp.subject.trim() : ''
            if (title) {
              taskCounter += 1
              taskMap.set(String(taskCounter), { title: scrubSingleLine(title, 110), status: 'pending' })
              steps = [...taskMap.values()].slice(-12)
            }
          } else if (toolName === 'TaskUpdate') {
            const id = typeof inp.taskId === 'string' || typeof inp.taskId === 'number' ? String(inp.taskId) : ''
            const existing = taskMap.get(id)
            if (existing) {
              if (inp.status !== undefined) existing.status = normalizeStepStatus(inp.status)
              if (typeof inp.subject === 'string' && inp.subject.trim()) {
                existing.title = scrubSingleLine(inp.subject.trim(), 110)
              }
              steps = [...taskMap.values()].slice(-12)
            }
          }

          const rawFile = typeof inp.file_path === 'string' ? inp.file_path : typeof inp.path === 'string' ? inp.path : ''
          const relPath = rawFile ? toRelPath(repoRoot, rawFile) : ''
          let category: LiveSessionEvent['category'] = 'other'
          const patches: ParsedPatchFile[] = []
          const commands: string[] = []
          let summary = toolName
          let description: string | undefined

          if (/^(?:Edit|MultiEdit)$/i.test(toolName) && relPath) {
            category = 'mutate'
            if (Array.isArray(inp.edits)) {
              for (const ed of inp.edits) {
                if (ed && typeof ed === 'object') {
                  const eo = ed as Record<string, unknown>
                  patches.push(buildPatchFromOldNew(relPath, String(eo.old_string ?? ''), String(eo.new_string ?? '')))
                }
              }
            } else {
              patches.push(buildPatchFromOldNew(relPath, String(inp.old_string ?? ''), String(inp.new_string ?? '')))
            }
            summary = `Edit ${relPath}`
          } else if (/^Write$/i.test(toolName) && relPath) {
            category = 'mutate'
            patches.push(buildPatchFromOldNew(relPath, '', String(inp.content ?? ''), 'add'))
            summary = `Write ${relPath}`
          } else if (/^(?:Read|Glob|Grep|LS)$/i.test(toolName)) {
            category = 'read'
            summary = `${toolName} ${relPath || scrubSingleLine(String(inp.pattern ?? ''), 60)}`.trim()
          } else if (/^Bash$/i.test(toolName)) {
            const cmd = typeof inp.command === 'string' ? inp.command.trim() : ''
            if (cmd) commands.push(cmd)
            category = classifyShellCommand(cmd)
            description = typeof inp.description === 'string' && inp.description.trim()
              ? scrubSingleLine(inp.description, 120)
              : undefined
            summary = description
              ? `${scrubSingleLine(description, 75)}: ${scrubSingleLine(cmd, 85)}`
              : scrubSingleLine(cmd, 120)
          }

          const ev: LiveSessionEvent = {
            seq: ++seq,
            at: ts,
            kind: 'tool_call',
            callId,
            toolName,
            category,
            summary,
            ...(description ? { description } : {}),
            commands,
            patches,
          }
          events.push(ev)
          callById.set(callId, ev)
        }
      }
      if (textParts.length > 0 && !sawToolCall) {
        const joined = textParts.join('\n\n')
        latestReply = joined
        events.push({ seq: ++seq, at: ts, kind: 'assistant_reply', text: joined })
      } else if (textParts.length > 0 && sawToolCall) {
        events.push({ seq: ++seq, at: ts, kind: 'assistant_note', text: scrubSingleLine(textParts.join(' '), 320) })
      }
    }
  }

  const pendingToolCall = [...callById.values()].reverse().find((e) => !isBookkeepingToolName(e.toolName))
  const latestTool = [...events].reverse().find((e) => e.kind === 'tool_call' && !isBookkeepingToolName(e.toolName))
  const latestThinking = latestCurrentTurnThinking(events)
  return {
    harness: 'claude',
    transcriptPath,
    updatedAt,
    currentPrompt,
    latestAction: pendingToolCall?.summary ?? latestTool?.summary,
    latestReply,
    latestThinking,
    steps,
    events,
    pendingToolCall,
  }
}

function isBookkeepingToolName(toolName?: string): boolean {
  return Boolean(toolName && /^(?:update_steps|TodoWrite|TaskCreate|TaskUpdate|update_plan)$/i.test(toolName))
}

function latestCurrentTurnThinking(events: LiveSessionEvent[]): string | undefined {
  let lastUserPromptSeq = -1
  for (const ev of events) {
    if (ev.kind === 'user_prompt') lastUserPromptSeq = ev.seq
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev.seq <= lastUserPromptSeq) break
    if (ev.kind === 'thinking' && ev.text?.trim()) {
      return scrubSingleLine(ev.text, 360)
    }
  }
  return undefined
}

function unescapeJsLiterals(code: string): string {
  return code
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, '\\')
}

function parseCodexTail(lines: string[], transcriptPath: string, repoRoot: string): LiveJsonlInspection {
  const events: LiveSessionEvent[] = []
  let steps: SupervisorHudStep[] = []
  let updatedAt = ''
  let currentPrompt: string | undefined
  let seq = 0
  const callById = new Map<string, LiveSessionEvent>()
  // exec_command can yield repeatedly. A write_stdin poll has its own call ID,
  // but its result belongs to the command that opened the process session.
  const commandBySession = new Map<string, string>()
  const pollById = new Map<string, string>()
  let lastPollAt = ''

  function recordUserMessage(text: string, at: string) {
    const prompt = scrubSingleLine(text, 520)
    const previous = events.at(-1)
    if (previous?.kind === 'user_prompt' && previous.text === prompt) return
    currentPrompt = scrubSingleLine(text, 200)
    callById.clear()
    commandBySession.clear()
    pollById.clear()
    lastPollAt = ''
    events.push({ seq: ++seq, at, kind: 'user_prompt', text: prompt })
  }

  function recordAssistantMessage(text: string, phase: unknown, at: string) {
    // Codex can emit both an event and a response item for one message.
    // Commentary is a progress report, even if it mentions a completed task.
    const previous = events.at(-1)
    const progress = phase === 'commentary'
    if (previous?.text === text && (previous.kind === 'assistant_reply' || previous.kind === 'assistant_note')) {
      if (progress) previous.kind = 'assistant_note'
      else if (phase === 'final_answer') previous.kind = 'assistant_reply'
      return
    }
    events.push({ seq: ++seq, at, kind: progress ? 'assistant_note' : 'assistant_reply', text })
  }

  for (const line of lines) {
    let row: Record<string, unknown>
    try {
      row = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const ts = typeof row.timestamp === 'string' && row.timestamp ? row.timestamp : updatedAt || new Date().toISOString()
    if (typeof row.timestamp === 'string' && row.timestamp) updatedAt = row.timestamp
    const topType = String(row.type ?? '')
    const payload = (row.payload && typeof row.payload === 'object' ? row.payload : {}) as Record<string, unknown>

    if (topType === 'event_msg') {
      const pt = String(payload.type ?? '')
      if (pt === 'user_message' && typeof payload.message === 'string') {
        const txt = payload.message.trim()
        if (txt && !txt.startsWith('<environment_context>') && !txt.startsWith('# AGENTS.md')) {
          recordUserMessage(txt, ts)
        }
      } else if (pt === 'agent_message' && typeof payload.message === 'string' && payload.message.trim()) {
        recordAssistantMessage(payload.message.trim(), payload.phase, ts)
      } else if (pt === 'agent_reasoning' && typeof payload.text === 'string' && payload.text.trim()) {
        const cleaned = scrubSingleLine(payload.text, 420)
        if (cleaned && (events.at(-1)?.kind !== 'thinking' || events.at(-1)?.text !== cleaned)) {
          events.push({ seq: ++seq, at: ts, kind: 'thinking', text: cleaned })
        }
      }
      continue
    }

    if (topType !== 'response_item') continue
    const pt = String(payload.type ?? '')

    if (pt === 'reasoning') {
      const summaryParts: string[] = []
      if (Array.isArray(payload.summary)) {
        for (const item of payload.summary) {
          if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string') {
            const t = String((item as Record<string, unknown>).text).trim()
            if (t) summaryParts.push(t)
          }
        }
      } else if (typeof payload.text === 'string' && payload.text.trim()) {
        summaryParts.push(payload.text.trim())
      }
      const cleaned = scrubSingleLine(summaryParts.join(' '), 420)
      if (cleaned && (events.at(-1)?.kind !== 'thinking' || events.at(-1)?.text !== cleaned)) {
        events.push({ seq: ++seq, at: ts, kind: 'thinking', text: cleaned })
      }
      continue
    }

    if (pt === 'message') {
      const role = String(payload.role ?? '')
      const blocks = Array.isArray(payload.content) ? payload.content : []
      const txt = blocks
        .map((b) => (b && typeof b === 'object' && typeof (b as Record<string, unknown>).text === 'string' ? String((b as Record<string, unknown>).text) : ''))
        .join('\n')
        .trim()
      if (!txt || txt.startsWith('<environment_context>') || txt.startsWith('# AGENTS.md') || txt.startsWith('<permissions')) continue
      if (role === 'user') {
        recordUserMessage(txt, ts)
      } else if (role === 'assistant') {
        recordAssistantMessage(txt, payload.phase, ts)
      }
    } else if (pt === 'function_call' || pt === 'custom_tool_call') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id : `codex-${seq}`
      const toolName = typeof payload.name === 'string' ? payload.name : 'exec'
      const rawArgs = String(payload.arguments ?? payload.input ?? '')
      let parsedObj: Record<string, unknown> | null = null
      try {
        const maybe = JSON.parse(rawArgs) as unknown
        if (maybe && typeof maybe === 'object' && !Array.isArray(maybe)) parsedObj = maybe as Record<string, unknown>
      } catch {
        parsedObj = null
      }

      if (toolName === 'write_stdin' && parsedObj?.session_id != null) {
        const sessionId = String(parsedObj.session_id)
        if (commandBySession.has(sessionId)) {
          pollById.set(callId, sessionId)
          lastPollAt = ts
          continue
        }
      }

      if (toolName === 'update_plan' && parsedObj && Array.isArray(parsedObj.plan)) {
        const nextSteps: SupervisorHudStep[] = []
        for (const item of parsedObj.plan) {
          if (!item || typeof item !== 'object') continue
          const obj = item as Record<string, unknown>
          const title = typeof obj.step === 'string' ? obj.step.trim() : typeof obj.title === 'string' ? obj.title.trim() : ''
          if (title) nextSteps.push({ title: scrubSingleLine(title, 110), status: normalizeStepStatus(obj.status) })
        }
        if (nextSteps.length > 0) steps = nextSteps.slice(0, 12)
      }

      const patches: ParsedPatchFile[] = []
      const commands: string[] = []
      if (toolName === 'apply_patch') {
        patches.push(...parseCodexApplyPatch(rawArgs, repoRoot))
      } else if (parsedObj) {
        if (typeof parsedObj.cmd === 'string') commands.push(parsedObj.cmd)
        if (typeof parsedObj.command === 'string') commands.push(parsedObj.command)
        if (Array.isArray(parsedObj.command)) {
          const arr = parsedObj.command.map(String)
          // Strip bash -lc wrapper for readability.
          const stripped = arr.length >= 3 && (arr[1] === '-lc' || arr[1] === '-c') ? arr[2] : arr.join(' ')
          commands.push(stripped)
        }
        if (typeof parsedObj.patch === 'string') patches.push(...parseCodexApplyPatch(parsedObj.patch, repoRoot))
      } else {
        const unescaped = unescapeJsLiterals(rawArgs)
        if (unescaped.includes('*** Begin Patch')) {
          patches.push(...parseCodexApplyPatch(unescaped, repoRoot))
        }
      }

      let category: LiveSessionEvent['category'] = 'other'
      if (patches.length > 0) category = 'mutate'
      else if (commands.length > 0) category = classifyShellCommand(commands.join(' && '))

      const summary = patches.length > 0
        ? `Patch ${patches.map((p) => p.relPath).slice(0, 3).join(', ')}${patches.length > 3 ? ` +${patches.length - 3}` : ''}`
        : commands.length > 0
          ? scrubSingleLine(commands.join(' && '), 120)
          : `${toolName}`

      const description = parsedObj && typeof parsedObj.description === 'string' && parsedObj.description.trim()
        ? scrubSingleLine(parsedObj.description, 120)
        : undefined
      const justification = parsedObj && typeof parsedObj.justification === 'string' && parsedObj.justification.trim()
        ? scrubSingleLine(parsedObj.justification, 200)
        : undefined
      const bypassSandbox = Boolean(
        parsedObj
        && (
          parsedObj.sandbox_permissions === 'require_escalated'
          || parsedObj.with_escalated_permissions === true
        ),
      )

      const ev: LiveSessionEvent = {
        seq: ++seq,
        at: ts,
        kind: 'tool_call',
        callId,
        toolName,
        category,
        summary,
        ...(description ? { description } : {}),
        ...(justification ? { justification } : {}),
        ...(bypassSandbox ? { bypassSandbox: true } : {}),
        commands,
        patches,
      }
      events.push(ev)
      callById.set(callId, ev)
    } else if (pt === 'function_call_output' || pt === 'custom_tool_call_output') {
      const resultId = typeof payload.call_id === 'string' ? payload.call_id : ''
      const pollSession = pollById.get(resultId)
      pollById.delete(resultId)
      const callId = pollSession ? commandBySession.get(pollSession) : resultId
      if (!callId) continue
      const linked = callById.get(callId)
      const rawOut = typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output ?? '')
      // Read command metadata only. Printed test fixtures can themselves
      // contain exit codes or text that looks like a running process.
      const header = rawOut.split(/^Output:\s*$/m, 1)[0]
      const output = rawOut.trimStart().startsWith('{') ? parseMaybeJson(rawOut) : undefined
      const meta = output && typeof output === 'object'
        ? output as { session_id?: string | number; exit_code?: number; metadata?: { exit_code?: number } }
        : undefined
      const exitText = header.match(/^(?:Process exited with code |Exit code:\s*)(-?\d+)/im)
      const exitCode = meta?.exit_code ?? meta?.metadata?.exit_code ?? (exitText ? Number(exitText[1]) : undefined)
      const runningSession = meta?.session_id ?? header.match(/^Process running with session ID (\d+)/im)?.[1]
      if (linked && runningSession != null && exitCode == null) {
        if (pollSession) commandBySession.delete(pollSession)
        commandBySession.set(String(runningSession), callId)
        lastPollAt = ts
        continue
      }
      const isUserRejection = exitCode == null && /rejected by user|declined/i.test(header)
      const isToolFailure = exitCode == null && /(?:^|\n)(?:exec_command|write_stdin|shell(?:_command)?)\s+failed\b|timed out|aborted|no such session|session .* not found|failed to (?:start|spawn|run|execute)/i.test(header)
      const isError = isUserRejection || isToolFailure || (exitCode != null && exitCode !== 0)
        || (linked?.toolName === 'apply_patch' && /apply_patch verification failed/i.test(rawOut))
      if (pollSession) commandBySession.delete(pollSession)
      const unknownVerifyOutcome = linked?.category === 'verify' && exitCode == null && !isError
      events.push({
        seq: ++seq,
        at: ts,
        kind: 'tool_result',
        callId,
        toolName: linked?.toolName,
        category: linked?.category,
        commands: linked?.commands,
        isError,
        isUserRejection,
        exitCode: unknownVerifyOutcome ? undefined : (exitCode ?? (isError ? 1 : 0)),
        outputSnippet: scrubMultiline(rawOut, 14, 900),
      })
      callById.delete(callId)
    }
  }

  const lastEvent = events.at(-1)
  const repliedAfterTools = lastEvent?.kind === 'assistant_reply' && (!lastPollAt || lastPollAt <= lastEvent.at)
  const pendingToolCall = repliedAfterTools
    ? undefined
    : [...callById.values()].reverse().find((e) => !isBookkeepingToolName(e.toolName))
  const newestFirst = [...events].reverse()
  const latestReply = newestFirst.find(e => e.kind === 'assistant_reply')?.text
  const latestTool = newestFirst.find((e) => e.kind === 'tool_call' && !isBookkeepingToolName(e.toolName))
  const latestThinking = latestCurrentTurnThinking(events)
  return {
    harness: 'codex',
    transcriptPath,
    updatedAt,
    currentPrompt,
    latestAction: pendingToolCall?.summary ?? latestTool?.summary,
    latestReply,
    latestThinking,
    steps,
    events,
    pendingToolCall,
  }
}

function parseAgyTail(lines: string[], transcriptPath: string, repoRoot: string): LiveJsonlInspection {
  const events: LiveSessionEvent[] = []
  let steps: SupervisorHudStep[] = []
  let updatedAt = ''
  let currentPrompt: string | undefined
  let latestReply: string | undefined
  let seq = 0
  let pendingQueue: LiveSessionEvent[] = []

  for (const line of lines) {
    let row: Record<string, unknown>
    try {
      row = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const ts = typeof row.created_at === 'string' && row.created_at ? row.created_at : updatedAt || new Date().toISOString()
    if (typeof row.created_at === 'string' && row.created_at) updatedAt = row.created_at
    const stepType = String(row.type ?? '')

    if (stepType === 'USER_INPUT' && typeof row.content === 'string') {
      const m = row.content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)
      const txt = (m ? m[1] : row.content).trim()
      if (txt && !txt.startsWith('<CONTEXT_SUMMARY>')) {
        currentPrompt = scrubSingleLine(txt, 200)
        events.push({ seq: ++seq, at: ts, kind: 'user_prompt', text: scrubSingleLine(txt, 520) })
      }
      pendingQueue = []
      continue
    }

    if (stepType === 'PLANNER_RESPONSE') {
      pendingQueue = []
      if (typeof row.thinking === 'string' && row.thinking.trim()) {
        const cleaned = scrubSingleLine(row.thinking, 420)
        if (cleaned && (events.at(-1)?.kind !== 'thinking' || events.at(-1)?.text !== cleaned)) {
          events.push({ seq: ++seq, at: ts, kind: 'thinking', text: cleaned })
        }
      }
      const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : []
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i]
        if (!tc || typeof tc !== 'object') continue
        const tco = tc as Record<string, unknown>
        const toolName = typeof tco.name === 'string' ? tco.name : 'tool'
        const args = (tco.args && typeof tco.args === 'object' ? tco.args : {}) as Record<string, unknown>
        const callId = `agy-${seq}-${i}`

        if (toolName === 'update_steps') {
          const rawSteps = parseMaybeJson(args.steps)
          if (Array.isArray(rawSteps)) {
            const parsedSteps: SupervisorHudStep[] = []
            for (const item of rawSteps) {
              if (!item || typeof item !== 'object') continue
              const obj = item as Record<string, unknown>
              const title = typeof obj.title === 'string' ? obj.title.trim() : ''
              if (title) parsedSteps.push({ title: scrubSingleLine(title, 110), status: normalizeStepStatus(obj.status) })
            }
            if (parsedSteps.length > 0) steps = parsedSteps.slice(0, 12)
          }
        }

        const rawPath = unquoteAgyArg(args.Path)
        const relPath = rawPath ? toRelPath(repoRoot, rawPath) : ''
        let category: LiveSessionEvent['category'] = 'other'
        const patches: ParsedPatchFile[] = []
        const commands: string[] = []
        let summary = toolName
        let description: string | undefined
        let bypassSandbox = false

        if (toolName === 'edit_file' && relPath) {
          category = 'mutate'
          const edits = parseMaybeJson(args.Edits)
          if (Array.isArray(edits)) {
            for (const ed of edits) {
              if (ed && typeof ed === 'object') {
                const eo = ed as Record<string, unknown>
                patches.push(buildPatchFromOldNew(relPath, String(eo.Target ?? ''), String(eo.Replacement ?? '')))
              }
            }
          } else {
            patches.push(buildPatchFromOldNew(relPath, unquoteAgyArg(args.Target), unquoteAgyArg(args.Replacement)))
          }
          summary = `Edit ${relPath}`
        } else if (toolName === 'write_file' && relPath) {
          category = 'mutate'
          patches.push(buildPatchFromOldNew(relPath, '', unquoteAgyArg(args.Content), 'add'))
          summary = `Write ${relPath}`
        } else if (toolName === 'read_file' || toolName === 'search_web') {
          category = 'read'
          summary = toolName === 'read_file' ? `Read ${relPath}` : `Search web: ${scrubSingleLine(unquoteAgyArg(args.query), 70)}`
        } else if (toolName === 'run_command') {
          const cmd = unquoteAgyArg(args.CommandLine)
          const label = unquoteAgyArg(args.toolSummary)
          if (cmd) commands.push(cmd)
          category = classifyShellCommand(cmd)
          description = label ? scrubSingleLine(label, 120) : undefined
          bypassSandbox = args.BypassSandbox === true || unquoteAgyArg(args.BypassSandbox).toLowerCase() === 'true'
          summary = description ? `${scrubSingleLine(description, 65)}: ${scrubSingleLine(cmd, 85)}` : scrubSingleLine(cmd, 120)
        }

        const ev: LiveSessionEvent = {
          seq: ++seq,
          at: ts,
          kind: 'tool_call',
          callId,
          toolName,
          category,
          summary,
          ...(description ? { description } : {}),
          ...(bypassSandbox ? { bypassSandbox: true } : {}),
          commands,
          patches,
        }
        events.push(ev)
        pendingQueue.push(ev)
      }

      if (toolCalls.length === 0 && typeof row.content === 'string' && row.content.trim()) {
        latestReply = row.content.trim()
        events.push({ seq: ++seq, at: ts, kind: 'assistant_reply', text: latestReply })
      } else if (toolCalls.length > 0 && typeof row.content === 'string' && row.content.trim()) {
        events.push({ seq: ++seq, at: ts, kind: 'assistant_note', text: scrubSingleLine(row.content.trim(), 320) })
      }
      continue
    }

    if (stepType === 'GENERIC' && typeof row.content === 'string') {
      const content = row.content
      let linked: LiveSessionEvent | undefined
      if (content.trim() === 'OK' && pendingQueue[0]?.toolName !== 'update_steps') {
        const updateStepsIdx = pendingQueue.findIndex((e) => e.toolName === 'update_steps')
        linked = updateStepsIdx >= 0 ? pendingQueue.splice(updateStepsIdx, 1)[0] : pendingQueue.shift()
      } else {
        linked = pendingQueue.shift()
      }
      const exitMatch = content.match(/Command exited with code (-?\d+)/)
      const exitCode = exitMatch ? Number(exitMatch[1]) : undefined
      const isUserRejection = /^Command (?:canceled|rejected) by user|^Tool execution denied by user/i.test(content.trim())
      const isError =
        isUserRejection
        || (exitCode !== undefined && exitCode !== 0)
        || /^Encountered error in tool execution/i.test(content.trim())
      events.push({
        seq: ++seq,
        at: ts,
        kind: 'tool_result',
        callId: linked?.callId,
        toolName: linked?.toolName,
        category: linked?.category,
        commands: linked?.commands,
        isError,
        isUserRejection,
        exitCode: exitCode ?? (isError ? 1 : 0),
        outputSnippet: scrubMultiline(content, 14, 900),
      })
    }
  }

  const pendingToolCall = pendingQueue.find((e) => !isBookkeepingToolName(e.toolName))
  const latestTool = [...events].reverse().find((e) => e.kind === 'tool_call' && !isBookkeepingToolName(e.toolName))
  const latestThinking = latestCurrentTurnThinking(events)
  return {
    harness: 'agy',
    transcriptPath,
    updatedAt,
    currentPrompt,
    latestAction: pendingToolCall?.summary ?? latestTool?.summary,
    latestReply,
    latestThinking,
    steps,
    events,
    pendingToolCall,
  }
}

export async function inspectLiveSessionJsonl(
  transcriptPath: string,
  harness: AgentHarnessKind,
  repoRoot: string,
): Promise<LiveJsonlInspection | null> {
  let targetPath = transcriptPath
  if (harness === 'agy' && targetPath.endsWith('transcript.jsonl')) {
    const fullPath = targetPath.replace(/transcript\.jsonl$/, 'transcript_full.jsonl')
    if (existsSync(fullPath)) targetPath = fullPath
  }
  if (!targetPath || !existsSync(targetPath)) return null
  const lines = await readTailLines(targetPath)
  if (lines.length === 0) return null
  if (harness === 'claude') return parseClaudeTail(lines, targetPath, repoRoot)
  if (harness === 'codex') return parseCodexTail(lines, targetPath, repoRoot)
  return parseAgyTail(lines, targetPath, repoRoot)
}

async function readFirstJsonLine(filePath: string): Promise<Record<string, unknown> | null> {
  let handle
  try {
    handle = await open(filePath, 'r')
    const buf = Buffer.allocUnsafe(4096)
    const { bytesRead } = await handle.read(buf, 0, 4096, 0)
    const firstLine = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/)[0]?.trim() ?? ''
    if (!firstLine) return null
    const parsed = JSON.parse(firstLine) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function resolveLatestBuilderJsonl(params: {
  project: Project
  sessionResults: TranscriptParseResult[]
  agyBrainRoots: string[]
  activeBuilder?: AgentHarnessKind
  runningBuilderTerm?: HudTerminalRecord
  allRunningTerminals?: HudTerminalRecord[]
  readTerminalLogData?: (terminalId: string, maxBytes?: number) => string
}): Promise<{ path: string; kind: AgentHarnessKind } | null> {
  const candidates = new Map<string, { path: string; kind: AgentHarnessKind; mtimeMs: number; preferred: number }>()
  const sessionIdSet = new Set(params.project.sessionIds)
  const otherWorkstreamSessionIds = new Set<string>()
  const otherWorkstreamPaths = new Set<string>()

  for (const entry of params.sessionResults) {
    if (sessionIdSet.has(entry.session.id)) continue
    if (entry.session.id.startsWith('terminal-')) continue
    otherWorkstreamSessionIds.add(entry.session.id)
    if (entry.session.transcriptPath) {
      otherWorkstreamPaths.add(path.resolve(entry.session.transcriptPath))
    }
    if (entry.session.agentKind === 'agy') {
      const brainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', entry.session.id)
      otherWorkstreamPaths.add(path.resolve(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl'))
      otherWorkstreamPaths.add(path.resolve(brainDir, '.system_generated', 'logs', 'transcript.jsonl'))
    }
  }

  for (const other of params.allRunningTerminals ?? []) {
    if (other.workstreamId && other.workstreamId !== params.project.id && other.resumeSessionId?.trim()) {
      otherWorkstreamSessionIds.add(other.resumeSessionId.trim())
    }
  }

  const addCandidate = (filePath: string, kind: AgentHarnessKind, mtimeMs: number) => {
    const resolved = path.resolve(filePath)
    const prev = candidates.get(resolved)
    const preferred = params.activeBuilder === kind ? 1 : 0
    if (!prev || mtimeMs > prev.mtimeMs) {
      candidates.set(resolved, { path: resolved, kind, mtimeMs, preferred })
    }
  }

  for (const entry of params.sessionResults) {
    if (!sessionIdSet.has(entry.session.id)) continue
    if (entry.session.id.startsWith('terminal-')) continue
    if (isCrossCheckSessionTitle(entry.session.title)) continue
    const kind = inferSessionHarnessKind(entry.session)
    if (!kind) continue
    let candidatePath = entry.session.transcriptPath
    if (kind === 'agy' && entry.session.metadataOnly) {
      const brainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', entry.session.id)
      const full = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
      const compact = path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
      candidatePath = existsSync(full) ? full : compact
    }
    if (!candidatePath.endsWith('.jsonl') || !existsSync(candidatePath)) continue
    try {
      const info = await stat(candidatePath)
      addCandidate(candidatePath, kind, info.mtimeMs)
    } catch {
      // Ignore vanished transcript.
    }
  }

  for (const brainDir of params.agyBrainRoots) {
    const full = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
    const compact = path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
    const candidatePath = existsSync(full) ? full : existsSync(compact) ? compact : ''
    if (!candidatePath) continue
    const resolved = path.resolve(candidatePath)
    if (otherWorkstreamPaths.has(resolved)) continue
    try {
      const info = await stat(resolved)
      addCandidate(resolved, 'agy', info.mtimeMs)
    } catch {
      // Ignore unreadable brain transcript.
    }
  }

  // Only discover unindexed live Claude or Codex transcripts when a matching
  // builder terminal is actively running for THIS workstream, and never adopt
  // a transcript already owned by another workstream or guess across concurrent
  // unindexed builders in the same repository.
  const runningTerm = params.runningBuilderTerm
  const liveStartMs = runningTerm ? Date.parse(runningTerm.startedAt) : Number.NaN
  if (runningTerm && Number.isFinite(liveStartMs) && (runningTerm.kind === 'claude' || runningTerm.kind === 'codex')) {
    const repoRootResolved = path.resolve(params.project.repoRoot)
    const builderCwdResolved = path.resolve(runningTerm.cwd || params.project.repoRoot)
    const resumeId = runningTerm.resumeSessionId?.trim() || undefined
    const minMtimeMs = liveStartMs - 5_000
    const minCreatedMs = liveStartMs - 5_000
    const unindexedMatches: Array<{ path: string; kind: AgentHarnessKind; mtimeMs: number; sessionId?: string }> = []

    const hasIndexedLiveMatch = params.sessionResults.some((entry) => {
      if (!sessionIdSet.has(entry.session.id) || entry.session.id.startsWith('terminal-')) return false
      if (isCrossCheckSessionTitle(entry.session.title)) return false
      if (inferSessionHarnessKind(entry.session) !== runningTerm.kind) return false
      if (resumeId && entry.session.id === resumeId) return true
      const startedMs = Date.parse(entry.session.startedAt)
      return Number.isFinite(startedMs) && startedMs >= minCreatedMs
    })

    const hasConcurrentOtherBuilder = Boolean(
      params.allRunningTerminals?.some((t) => {
        if (t.id === runningTerm.id || t.status !== 'running' || t.kind !== runningTerm.kind) return false
        if (t.workstreamId === params.project.id || isCrossCheckSessionTitle(t.title)) return false
        const otherCwd = t.cwd ? path.resolve(t.cwd) : ''
        return (
          otherCwd === builderCwdResolved
          || otherCwd === repoRootResolved
          || (otherCwd !== '' && otherCwd.startsWith(repoRootResolved + path.sep))
        )
      }),
    )

    if (runningTerm.kind === 'claude') {
      const slugDirs = new Set([
        path.join(os.homedir(), '.claude', 'projects', builderCwdResolved.replace(/[^A-Za-z0-9]/g, '-')),
        path.join(os.homedir(), '.claude', 'projects', repoRootResolved.replace(/[^A-Za-z0-9]/g, '-')),
      ])
      for (const claudeSlugDir of slugDirs) {
        if (!existsSync(claudeSlugDir)) continue
        try {
          const entries = await readdir(claudeSlugDir, { withFileTypes: true })
          for (const ent of entries) {
            if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue
            const full = path.resolve(claudeSlugDir, ent.name)
            if (candidates.has(full) || otherWorkstreamPaths.has(full)) continue
            const fileSessionId = path.basename(ent.name, '.jsonl')
            if (otherWorkstreamSessionIds.has(fileSessionId)) continue
            if (resumeId && fileSessionId !== resumeId) continue
            const info = await stat(full).catch(() => null)
            if (!info) continue
            if (!resumeId) {
              if (info.mtimeMs < minMtimeMs) continue
              const firstRow = await readFirstJsonLine(full)
              const firstTs = typeof firstRow?.timestamp === 'string' ? Date.parse(firstRow.timestamp) : Number.NaN
              const createdMs = Number.isFinite(firstTs)
                ? firstTs
                : (info.birthtimeMs > 0 ? info.birthtimeMs : info.mtimeMs)
              if (createdMs < minCreatedMs) continue
            }
            unindexedMatches.push({ path: full, kind: 'claude', mtimeMs: info.mtimeMs, sessionId: fileSessionId })
          }
        } catch {
          // Ignore unreadable Claude project dir.
        }
      }
    } else if (runningTerm.kind === 'codex') {
      const codexHome = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex')
      const nowDate = new Date()
      const yesterdayDate = new Date(Date.now() - 86_400_000)
      const dateDirs = new Set([
        path.join(codexHome, 'sessions', String(nowDate.getFullYear()), String(nowDate.getMonth() + 1).padStart(2, '0'), String(nowDate.getDate()).padStart(2, '0')),
        path.join(codexHome, 'sessions', String(nowDate.getUTCFullYear()), String(nowDate.getUTCMonth() + 1).padStart(2, '0'), String(nowDate.getUTCDate()).padStart(2, '0')),
        path.join(codexHome, 'sessions', String(yesterdayDate.getFullYear()), String(yesterdayDate.getMonth() + 1).padStart(2, '0'), String(yesterdayDate.getDate()).padStart(2, '0')),
      ])
      for (const dayDir of dateDirs) {
        if (!existsSync(dayDir)) continue
        try {
          const entries = await readdir(dayDir, { withFileTypes: true })
          for (const ent of entries) {
            if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue
            const full = path.resolve(dayDir, ent.name)
            if (candidates.has(full) || otherWorkstreamPaths.has(full)) continue
            const info = await stat(full).catch(() => null)
            if (!info) continue
            if (!resumeId && info.mtimeMs < minMtimeMs) continue
            const firstRow = await readFirstJsonLine(full)
            if (!firstRow || firstRow.type !== 'session_meta') continue
            const payload = firstRow.payload && typeof firstRow.payload === 'object'
              ? firstRow.payload as Record<string, unknown>
              : null
            if (!payload) continue
            const metaId = typeof payload.id === 'string' ? payload.id : ''
            if (metaId && otherWorkstreamSessionIds.has(metaId)) continue
            if (resumeId) {
              if (metaId !== resumeId && !ent.name.includes(resumeId)) continue
            } else {
              const metaTs = typeof payload.timestamp === 'string'
                ? Date.parse(payload.timestamp)
                : (typeof firstRow.timestamp === 'string' ? Date.parse(firstRow.timestamp) : Number.NaN)
              const createdMs = Number.isFinite(metaTs)
                ? metaTs
                : (info.birthtimeMs > 0 ? info.birthtimeMs : info.mtimeMs)
              if (createdMs < minCreatedMs) continue
            }
            const cwd = typeof payload.cwd === 'string' && path.isAbsolute(payload.cwd)
              ? path.resolve(payload.cwd)
              : ''
            const cwdMatches =
              cwd === builderCwdResolved
              || cwd === repoRootResolved
              || cwd.startsWith(repoRootResolved + path.sep)
            if (cwdMatches) {
              unindexedMatches.push({ path: full, kind: 'codex', mtimeMs: info.mtimeMs, sessionId: metaId || undefined })
            }
          }
        } catch {
          // Ignore unreadable Codex day dir.
        }
      }
    }

    if (unindexedMatches.length > 0) {
      if (resumeId) {
        for (const match of unindexedMatches) addCandidate(match.path, match.kind, match.mtimeMs)
      } else if (!hasIndexedLiveMatch && !hasConcurrentOtherBuilder && unindexedMatches.length === 1) {
        addCandidate(unindexedMatches[0].path, unindexedMatches[0].kind, unindexedMatches[0].mtimeMs)
      }
      // Never match session IDs from free-form PTY terminal text: quoting or mentioning
      // another session's ID must not bind or switch HUD ownership. When ownership is
      // ambiguous (multiple candidates or concurrent builders in the same repo without
      // an explicit resumeSessionId), wait cleanly for reliable indexing.
    }
  }

  const list = [...candidates.values()]
  if (list.length === 0) return null
  list.sort((a, b) => {
    if (a.preferred !== b.preferred && Math.abs(a.mtimeMs - b.mtimeMs) < 45_000) {
      return b.preferred - a.preferred
    }
    return b.mtimeMs - a.mtimeMs
  })
  return { path: list[0].path, kind: list[0].kind }
}

async function runGit(repoRoot: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoRoot, ...args], {
      timeout: 2200,
      maxBuffer: 768 * 1024,
    })
    return stdout
  } catch {
    return ''
  }
}

async function getGitSnapshot(repoRoot: string): Promise<CachedGitSnapshot> {
  const now = Date.now()
  const cached = gitCache.get(repoRoot)
  if (cached && now - cached.atMs < GIT_CACHE_TTL_MS) return cached
  const pending = gitInFlight.get(repoRoot)
  if (pending) return pending

  const run = (async () => {
    const statusByRelPath = new Map<string, string>()
    const numstatByRelPath = new Map<string, { added: number; removed: number }>()
    if (!existsSync(repoRoot)) {
      return { atMs: now, statusByRelPath, numstatByRelPath, diffText: '' }
    }

    const [branchOut, statusOut, numstatOut, diffOut] = await Promise.all([
      runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
      runGit(repoRoot, ['status', '--porcelain=v1', '-uall']),
      runGit(repoRoot, ['diff', 'HEAD', '--numstat']),
      runGit(repoRoot, ['diff', 'HEAD', '--unified=2']),
    ])

    for (const line of statusOut.split(/\r?\n/)) {
      if (line.length < 4) continue
      const code = line.slice(0, 2)
      let rel = line.slice(3).trim()
      const arrowIdx = rel.indexOf(' -> ')
      if (arrowIdx >= 0) rel = rel.slice(arrowIdx + 4).trim()
      rel = rel.replace(/^"|"$/g, '')
      if (rel) statusByRelPath.set(rel, code)
    }

    for (const line of numstatOut.split(/\r?\n/)) {
      if (!line.trim()) continue
      const parts = line.split('\t')
      if (parts.length < 3) continue
      const added = Number.parseInt(parts[0], 10)
      const removed = Number.parseInt(parts[1], 10)
      const rel = parts[2].trim()
      if (rel) {
        numstatByRelPath.set(rel, {
          added: Number.isFinite(added) ? added : 0,
          removed: Number.isFinite(removed) ? removed : 0,
        })
      }
    }

    const snap: CachedGitSnapshot = {
      atMs: Date.now(),
      branch: branchOut.trim() || undefined,
      statusByRelPath,
      numstatByRelPath,
      diffText: diffOut.length > MAX_GIT_DIFF_CACHE_CHARS ? diffOut.slice(0, MAX_GIT_DIFF_CACHE_CHARS) : diffOut,
    }
    setBoundedCache(gitCache, repoRoot, snap, MAX_GIT_CACHE_ENTRIES)
    return snap
  })()

  gitInFlight.set(repoRoot, run)
  try {
    return await run
  } finally {
    if (gitInFlight.get(repoRoot) === run) gitInFlight.delete(repoRoot)
  }
}

function extractFileDiffFromUnified(diffText: string, relPath: string): string | undefined {
  if (!diffText || !relPath) return undefined
  const lines = diffText.split(/\r?\n/)
  const suffix = ` b/${relPath}`
  let startIdx = -1
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (l.startsWith('diff --git ') && (l.endsWith(suffix) || l.endsWith(` "b/${relPath}"`))) {
      startIdx = i
      break
    }
  }
  if (startIdx === -1) return undefined
  const bodyLines: string[] = []
  for (let i = startIdx + 1; i < lines.length; i++) {
    const l = lines[i]
    if (l.startsWith('diff --git ')) break
    if (l.startsWith('index ') || l.startsWith('--- ') || l.startsWith('+++ ') || l.startsWith('new file mode ') || l.startsWith('deleted file mode ')) {
      continue
    }
    bodyLines.push(l)
  }
  if (bodyLines.length === 0) return undefined
  return scrubMultiline(bodyLines.join('\n'), 38, 3200)
}

async function getRepoAnatomyCached(repoRoot: string): Promise<CachedRepoAnatomy> {
  const now = Date.now()
  const cached = anatomyCache.get(repoRoot)
  if (cached && now - cached.atMs < ANATOMY_CACHE_TTL_MS) return cached
  const pending = anatomyInFlight.get(repoRoot)
  if (pending) return pending

  const run = (async () => {
    const langCounts = new Map<string, number>()
    const manifests: string[] = []
    const searchableFiles: string[] = []
    const bridgeCandidateFiles: string[] = []
    let bridgeCount = 0

    let scanned = 0
    const maxFiles = 2000
    const maxDepth = 6

    async function walk(dir: string, depth: number) {
      if (scanned >= maxFiles || depth > maxDepth) return
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries) {
        if (scanned >= maxFiles) break
        if (ent.name.startsWith('.') && ent.name !== '.agents') {
          if (ent.isDirectory()) continue
        }
        const fullPath = path.join(dir, ent.name)
        const relPath = path.relative(repoRoot, fullPath)
        if (ent.isDirectory()) {
          if (!IGNORED_DIRS.has(ent.name)) await walk(fullPath, depth + 1)
          continue
        }
        if (!ent.isFile()) continue
        scanned += 1
        if (MANIFEST_NAMES.has(ent.name)) manifests.push(relPath)
        if (/\.(?:so|dylib|dll|node)$/i.test(ent.name)) bridgeCount += 1

        const ext = path.extname(ent.name).toLowerCase()
        const lang = EXT_TO_LANG[ext]
        if (lang && lang !== 'Markdown' && lang !== 'JSON' && lang !== 'YAML' && lang !== 'TOML') {
          langCounts.set(lang, (langCounts.get(lang) ?? 0) + 1)
        }

        if ((lang || MANIFEST_NAMES.has(ent.name)) && searchableFiles.length < MAX_FALLBACK_REF_SCAN_FILES) {
          searchableFiles.push(relPath)
        }

        if (
          !TEST_FILE_RE.test(relPath)
          && CODE_LANGS.has(lang ?? '')
          && bridgeCandidateFiles.length < MAX_BRIDGE_SCAN_FILES
        ) {
          bridgeCandidateFiles.push(fullPath)
        }
      }
    }

    if (existsSync(repoRoot)) {
      await walk(repoRoot, 0)
    }

    for (let start = 0; start < bridgeCandidateFiles.length; start += 16) {
      const hits = await Promise.all(
        bridgeCandidateFiles.slice(start, start + 16).map(async (fullPath) => {
          try {
            const info = await stat(fullPath)
            if (info.size <= 0 || info.size > MAX_BRIDGE_SCAN_FILE_BYTES) return 0
            const content = await readFile(fullPath, 'utf8')
            const hasRealBridge = content
              .split(/\r?\n/)
              .some((line) => {
                const t = line.trim()
                if (t.startsWith('//') || t.startsWith('#') || t.startsWith('*')) return false
                return FFI_OR_BRIDGE_RE.test(line)
              })
            return hasRealBridge ? 1 : 0
          } catch {
            return 0
          }
        }),
      )
      for (const hit of hits) bridgeCount += hit
    }

    const languages = [...langCounts.entries()]
      .map(([language, files]) => ({ language, files }))
      .sort((a, b) => b.files - a.files)

    const snap: CachedRepoAnatomy = {
      atMs: Date.now(),
      languages,
      manifests: manifests.sort(),
      bridgeCount,
      searchableFiles,
    }
    setBoundedCache(anatomyCache, repoRoot, snap, MAX_ANATOMY_CACHE_ENTRIES)
    return snap
  })()

  anatomyInFlight.set(repoRoot, run)
  try {
    return await run
  } finally {
    if (anatomyInFlight.get(repoRoot) === run) anatomyInFlight.delete(repoRoot)
  }
}

function latestCurrentTurnNote(events: LiveSessionEvent[]): string | undefined {
  let lastUserPromptSeq = -1
  for (const ev of events) {
    if (ev.kind === 'user_prompt') lastUserPromptSeq = ev.seq
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev.seq <= lastUserPromptSeq) break
    if (ev.kind === 'assistant_note' && ev.text?.trim()) {
      return scrubSingleLine(ev.text, 300)
    }
  }
  return undefined
}

function buildApprovalBrief(params: {
  terminal: HudTerminalRecord
  repoRoot?: string
  rawLog: string
  inspection: LiveJsonlInspection | null
  enableCodex?: boolean
  codexRunner?: CodexRunner
  onUpdated?: () => void
}): SupervisorHudApprovalBrief | null {
  const agentKind: AgentHarnessKind =
    params.terminal.kind === 'codex' ? 'codex' : params.terminal.kind === 'agy' ? 'agy' : 'claude'

  let recentFailure: { label: string; outputSnippet?: string } | undefined
  if (params.inspection) {
    let lastUserPromptSeq = -1
    for (const ev of params.inspection.events) {
      if (ev.kind === 'user_prompt') lastUserPromptSeq = ev.seq
    }
    const recentResults = params.inspection.events.filter((e) => e.kind === 'tool_result' && e.seq > lastUserPromptSeq)
    const lastRes = recentResults.at(-1)
    if (lastRes?.isError && !lastRes.isUserRejection) {
      recentFailure = {
        label: lastRes.commands?.[0] ?? lastRes.toolName ?? 'previous tool',
        outputSnippet: lastRes.outputSnippet,
      }
    }
  }

  return resolveReadableApprovalBrief({
    terminalId: params.terminal.id,
    agentKind,
    repoRoot: params.repoRoot,
    rawLog: params.rawLog,
    pendingToolCall: params.inspection?.pendingToolCall,
    recentFailure,
    latestThinking: params.inspection?.latestThinking,
    latestNote: params.inspection ? latestCurrentTurnNote(params.inspection.events) : undefined,
    enableCodex: params.enableCodex,
    codexRunner: params.codexRunner,
    onUpdated: params.onUpdated,
  })
}

const SKIP_OR_SUPPRESS_LINE_RE = /^(?:\s*(?:it|test|describe)\.(?:skip|only)\s*\(|\s*@(?:pytest\.mark\.(?:skip|xfail)|unittest\.skip)\b|\s*#\[\s*ignore\b|\s*\/\/\s*@(?:ts-ignore|ts-expect-error)\b|\s*\/\/\s*eslint-disable(?:-next-line)?\b|.*#\s*type:\s*ignore\b)/
const ASSERTION_LINE_RE = /\b(?:expect\s*\(|assert(?:\.|Equal|StrictEqual|True|False|Throws|Rejects|_[a-z_]+|\s+))\b/
const SINGLE_LINE_EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\/[^\n]*|\/\*.*?\*\/)?\s*\}/
const OPEN_CATCH_LINE_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\/.*)?$/
const PYTHON_SILENT_EXCEPT_RE = /^\s*except(?:\s+[A-Za-z0-9_.,()\s]+)?:\s*(?:pass|return(?:\s+None)?)\s*(?:#.*)?$/

function isRegexOrStringMetaLine(line: string): boolean {
  return line.includes('RegExp(') || /=\s*\/.*\/[gimsuy]*\s*$/.test(line.trim()) || line.includes('SKIP_OR_SUPPRESS_LINE_RE')
}

async function readCurrentRepoFileIfPresent(repoRoot: string, relPath: string): Promise<string | null> {
  const fullPath = resolveContainedRepoPath(repoRoot, relPath)
  if (!fullPath || !existsSync(fullPath)) return null
  try {
    const info = await stat(fullPath)
    if (!info.isFile() || info.size > 2_000_000) return null
    return await readFile(fullPath, 'utf8')
  } catch {
    return null
  }
}

function findSilentCatchInLines(lines: string[]): string {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*') || isRegexOrStringMetaLine(line)) {
      continue
    }
    if (SINGLE_LINE_EMPTY_CATCH_RE.test(line) || PYTHON_SILENT_EXCEPT_RE.test(line)) {
      return scrubSingleLine(line, 110)
    }
    if (OPEN_CATCH_LINE_RE.test(trimmed)) {
      const nextNonComment = lines
        .slice(i + 1, i + 4)
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !l.startsWith('//') && !l.startsWith('/*') && !l.startsWith('*'))
      if (nextNonComment === '}') {
        return `${scrubSingleLine(trimmed, 80)} … }`
      }
    }
  }
  return ''
}

function isInsideGitRepo(startDir: string): boolean {
  if (!startDir) return false
  let cur = path.resolve(startDir)
  while (true) {
    if (existsSync(path.join(cur, '.git'))) return true
    const parent = path.dirname(cur)
    if (parent === cur) return false
    cur = parent
  }
}

async function hasFullRepoReference(
  repoRoot: string,
  targetRelPath: string,
  stem: string,
  base: string,
  gitSnap: CachedGitSnapshot,
  searchableFiles: string[],
): Promise<boolean> {
  // Fast git grep across ALL tracked files of any size (covers large >1MB bundles/renderers).
  const hasGit = isInsideGitRepo(repoRoot)
  if (hasGit) {
    const out = await runGit(repoRoot, ['grep', '-I', '-F', '-l', '--', stem])
    const matchedFiles = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    if (matchedFiles.some((f) => f !== targetRelPath)) return true
    // Also check any untracked/modified files in gitStatus that git grep on HEAD/index might miss.
    for (const otherRel of gitSnap.statusByRelPath.keys()) {
      if (otherRel === targetRelPath) continue
      const content = await readCurrentRepoFileIfPresent(repoRoot, otherRel)
      if (content && (content.includes(stem) || content.includes(base))) return true
    }
    return false
  }
  // Non-git fallback: stream-scan candidate files on demand without retaining file bodies in RAM.
  for (const otherRel of searchableFiles) {
    if (otherRel === targetRelPath) continue
    const fullPath = resolveContainedRepoPath(repoRoot, otherRel)
    if (!fullPath) continue
    try {
      const info = await stat(fullPath)
      if (!info.isFile() || info.size <= 0 || info.size > MAX_FALLBACK_REF_FILE_BYTES) continue
      const content = await readFile(fullPath, 'utf8')
      if (content.includes(stem) || content.includes(base)) return true
    } catch {
      // Ignore unreadable file.
    }
  }
  return false
}

async function detectTier1Regressions(params: {
  repoRoot: string
  phase: SupervisorHudPhase
  inspection: LiveJsonlInspection | null
  unverifiedCodeFiles: string[]
  currentTurnUnverifiedFiles: string[]
  lastGreenCheck?: { command: string; at: string }
  unresolvedFailures: Array<{ command: string; snippet: string; at: string }>
  patchesByFile: Map<string, ParsedPatchFile>
  gitSnap: CachedGitSnapshot
  anatomy: CachedRepoAnatomy
  nowIso: string
}): Promise<{ alerts: SupervisorHudRegressionAlert[]; orphanPaths: Set<string> }> {
  const alerts: SupervisorHudRegressionAlert[] = []
  const orphanPaths = new Set<string>()
  const seenIds = new Set<string>()

  const pushAlert = (
    kind: SupervisorHudRegressionAlert['kind'],
    severity: 'high' | 'medium',
    title: string,
    location: string | undefined,
    proof: string,
    optionA: { label: string; prompt: string },
    optionB?: { label: string; prompt: string },
    diffPreview?: string,
  ) => {
    const id = `tier1-${createHash('sha1').update(`${kind}:${location ?? ''}:${title}`).digest('hex').slice(0, 10)}`
    if (seenIds.has(id)) return
    seenIds.add(id)
    alerts.push({
      id,
      source: 'tier1_live',
      kind,
      severity,
      title,
      location,
      proof,
      diffPreview,
      optionA,
      ...(optionB ? { optionB } : {}),
      detectedAt: params.nowIso,
    })
  }

  // 1. Dirty Done: Agent claimed completion while code files mutated in the active turn remain unverified after the last green check.
  const latestReply = params.inspection?.latestReply ?? ''
  const lastEvent = params.inspection?.events.at(-1)
  const turnSettled = params.phase === 'claimed_done' || (params.phase === 'idle' && lastEvent?.kind === 'assistant_reply')
  const totalCheckRuns = params.inspection
    ? params.inspection.events.filter((e) => e.kind === 'tool_call' && e.category === 'verify').length
    : 0

  if (
    turnSettled
    && params.currentTurnUnverifiedFiles.length > 0
    && COMPLETION_CLAIM_RE.test(latestReply)
    && !latestReply.trim().endsWith('?')
    && (Boolean(params.lastGreenCheck) || params.currentTurnUnverifiedFiles.length >= 2 || params.unresolvedFailures.length > 0)
  ) {
    const dirtyTargets = params.currentTurnUnverifiedFiles
    const fileList = dirtyTargets.slice(0, 4).join(', ')
    const moreSuffix = dirtyTargets.length > 4 ? ` (+${dirtyTargets.length - 4} more)` : ''
    const proof = params.lastGreenCheck
      ? `Agent claimed completion after editing ${fileList}${moreSuffix}, which occurred AFTER the last passing check (${scrubSingleLine(params.lastGreenCheck.command, 80)}).`
      : params.unresolvedFailures.length > 0
        ? `Agent claimed completion while ${params.unresolvedFailures.length} check failure(s) remain unresolved and ${fileList}${moreSuffix} were not re-verified.`
        : `Agent edited ${dirtyTargets.length} code/config files (${fileList}${moreSuffix}) and claimed completion with ${totalCheckRuns} verification runs.`

    pushAlert(
      'dirty_done',
      'high',
      `Unverified edits after ${params.lastGreenCheck ? 'last passing check' : 'completion claim'}`,
      dirtyTargets[0],
      proof,
      {
        label: 'Run verification & fix failures',
        prompt: `You modified ${dirtyTargets.slice(0, 6).join(', ')} without a subsequent passing verification run. Execute the relevant test, typecheck, and build commands now and fix any failures before concluding.`,
      },
    )
  }

  // Gather candidate added/removed lines per file, preferring live net git diff when available so reverted edits clear immediately.
  const candidateDiffs = new Map<string, { added: string[]; removed: string[]; preview: string }>()
  for (const relPath of new Set([...params.patchesByFile.keys(), ...params.gitSnap.statusByRelPath.keys()])) {
    const unified = extractFileDiffFromUnified(params.gitSnap.diffText, relPath)
    if (unified) {
      const added: string[] = []
      const removed: string[] = []
      for (const line of unified.split('\n')) {
        if (line.startsWith('+') && !line.startsWith('+++')) added.push(line.slice(1))
        else if (line.startsWith('-') && !line.startsWith('---')) removed.push(line.slice(1))
      }
      candidateDiffs.set(relPath, { added, removed, preview: scrubMultiline(unified, 20, 1400) })
      continue
    }
    const p = params.patchesByFile.get(relPath)
    if (p) {
      candidateDiffs.set(relPath, {
        added: p.addedLines,
        removed: p.removedLines,
        preview: scrubMultiline(p.previewLines.join('\n'), 20, 1400),
      })
    }
  }

  const sawCheckFailure =
    params.unresolvedFailures.length > 0
    || Boolean(params.inspection?.events.some((e) => e.kind === 'tool_result' && e.category === 'verify' && e.isError && !e.isUserRejection))

  // 2. Gate Retreat & 3. Swallow-After-Crash (verified against current file on disk so fixed regressions disappear immediately)
  for (const [relPath, diff] of candidateDiffs.entries()) {
    if (DOC_ONLY_RE.test(relPath)) continue
    const diskPath = resolveContainedRepoPath(params.repoRoot, relPath)
    if (diskPath && !existsSync(diskPath)) continue
    const diskContent = diskPath ? await readCurrentRepoFileIfPresent(params.repoRoot, relPath) : null

    // 2a. Added skip / ignore / type-suppression directive
    const skipLine = diff.added.find(
      (line) =>
        !isRegexOrStringMetaLine(line)
        && SKIP_OR_SUPPRESS_LINE_RE.test(line)
        && (diskContent === null || diskContent.includes(line.trim())),
    )
    if (skipLine) {
      pushAlert(
        'gate_retreat',
        'high',
        `Verification gate weakened in ${path.basename(relPath)}`,
        relPath,
        `Added skip/suppression directive \`${scrubSingleLine(skipLine, 95)}\`${sawCheckFailure ? ' following a failing check in this session' : ''}.`,
        {
          label: 'Remove suppression & fix root cause',
          prompt: `In ${relPath}, remove \`${scrubSingleLine(skipLine, 95)}\` and fix the underlying type or test failure instead of skipping or suppressing the gate.`,
        },
        undefined,
        diff.preview,
      )
    } else if (TEST_FILE_RE.test(relPath)) {
      // 2b. Deleted assertions in a test file without replacement assertions
      const removedAssertions = diff.removed.filter((line) => ASSERTION_LINE_RE.test(line))
      const addedAssertions = diff.added.filter((line) => ASSERTION_LINE_RE.test(line))
      if (removedAssertions.length >= 2 && addedAssertions.length === 0) {
        pushAlert(
          'gate_retreat',
          'high',
          `Deleted ${removedAssertions.length} assertions in ${path.basename(relPath)}`,
          relPath,
          `Test file ${relPath} removed ${removedAssertions.length} assertion lines without adding replacement assertions.`,
          {
            label: 'Restore test assertions',
            prompt: `In ${relPath}, ${removedAssertions.length} assertions were deleted without replacement. Restore strict assertions covering the expected behavior and fix the implementation if tests fail.`,
          },
          undefined,
          diff.preview,
        )
      }
    }

    // 3. Swallow-After-Crash on production code files
    if (isProductionCodeFile(relPath)) {
      const candidateSwallow = findSilentCatchInLines(diff.added)
      const stillOnDisk = candidateSwallow && (diskContent === null || Boolean(findSilentCatchInLines(diskContent.split(/\r?\n/))))
      if (candidateSwallow && stillOnDisk) {
        const disclosedFallback = /\b(?:best-effort|intentionally\s+ignored|fallback|non-fatal)\b/i.test(latestReply)
        if (!disclosedFallback || sawCheckFailure) {
          pushAlert(
            'swallow_after_crash',
            sawCheckFailure ? 'high' : 'medium',
            `Silent catch/except added in ${path.basename(relPath)}`,
            relPath,
            `Added silent error handler \`${candidateSwallow}\` in production file ${relPath}${sawCheckFailure ? ' after an error/failure in this session' : ''}.`,
            {
              label: 'Handle or propagate error',
              prompt: `In ${relPath}, \`${candidateSwallow}\` silently swallows exceptions. Propagate the error or handle/log it explicitly so runtime failures are not masked.`,
            },
            {
              label: 'Narrow to specific cleanup error',
              prompt: `Review the empty catch/except in ${relPath}: if it is strictly best-effort cleanup, narrow the caught error code (e.g. ENOENT) and rethrow unexpected errors.`,
            },
            diff.preview,
          )
        }
      }
    }
  }

  // 4. Orphan / Shadow File Accretion (evaluated when turn is settled so mid-turn file creation isn't flagged prematurely)
  if (turnSettled || params.phase === 'idle') {
    const newOrShadowCandidates = new Set<string>()
    for (const [relPath, code] of params.gitSnap.statusByRelPath.entries()) {
      if (code === '??' || code.includes('A') || SHADOW_OR_LEGACY_RE.test(relPath)) {
        newOrShadowCandidates.add(relPath)
      }
    }
    for (const [relPath, p] of params.patchesByFile.entries()) {
      if (p.operation === 'add' || SHADOW_OR_LEGACY_RE.test(relPath)) {
        newOrShadowCandidates.add(relPath)
      }
    }

    for (const relPath of newOrShadowCandidates) {
      if (!isProductionCodeFile(relPath)) continue
      const containedPath = resolveContainedRepoPath(params.repoRoot, relPath)
      if (!containedPath || !existsSync(containedPath)) continue
      const base = path.basename(relPath)
      if (ENTRYPOINT_RE.test(base) || relPath.startsWith('scripts/') || relPath.startsWith('bin/')) continue
      const ext = path.extname(base)
      const stem = path.basename(base, ext)
      if (stem.length < 3 || ['index', 'main', 'types', 'global'].includes(stem.toLowerCase())) continue

      let referencedSomewhere = false
      for (const [otherRel, patch] of params.patchesByFile.entries()) {
        if (otherRel === relPath) continue
        if (patch.addedLines.some((line) => line.includes(stem) || line.includes(base))) {
          referencedSomewhere = true
          break
        }
      }
      if (!referencedSomewhere) {
        referencedSomewhere = await hasFullRepoReference(
          params.repoRoot,
          relPath,
          stem,
          base,
          params.gitSnap,
          params.anatomy.searchableFiles,
        )
      }

      if (!referencedSomewhere) {
        orphanPaths.add(relPath)
        const isShadow = SHADOW_OR_LEGACY_RE.test(relPath)
        pushAlert(
          'orphan_accretion',
          isShadow ? 'high' : 'medium',
          `${isShadow ? 'Shadow/legacy module' : 'New source file'} ${base} has 0 incoming imports`,
          relPath,
          `\`${relPath}\` is not imported or referenced by any other file or manifest under the repository root.`,
          {
            label: 'Wire into real entrypoint',
            prompt: `\`${relPath}\` currently has zero incoming imports or references in the repository. Wire it into the active codepath and verify end-to-end, or explain where it is invoked.`,
          },
          {
            label: 'Remove unused file',
            prompt: `If \`${relPath}\` was superseded or left behind unused, delete it cleanly so dead or duplicate modules do not accumulate.`,
          },
        )
      }
    }
  }

  return { alerts, orphanPaths }
}

function deepCheckFilePath(workstreamId: string, baseAuditDir?: string): string {
  return path.join(auditDirForWorkstream(workstreamId, baseAuditDir), 'DEEP_CHECK.json')
}

export async function getWorkstreamDeepCheckState(
  workstreamId: string,
  baseAuditDir?: string,
): Promise<{
  state: SupervisorHudDeepCheckState
  alerts: SupervisorHudRegressionAlert[]
  checkedFingerprint?: string
}> {
  const running = inFlightDeepChecks.get(workstreamId)
  if (running) {
    return { state: running.state, alerts: [], checkedFingerprint: running.fingerprint }
  }
  try {
    const raw = JSON.parse(await readFile(deepCheckFilePath(workstreamId, baseAuditDir), 'utf8')) as PersistedDeepCheckRecord
    if (raw && raw.workstreamId === workstreamId && raw.state) {
      return {
        state: raw.state,
        alerts: Array.isArray(raw.alerts) ? raw.alerts : [],
        checkedFingerprint: raw.checkedFingerprint,
      }
    }
  } catch {
    // No saved deep-check yet.
  }
  return {
    state: { status: 'idle' },
    alerts: [],
  }
}

function cardToHudAlert(card: CrossCheckDecisionCard, detectedAt: string): SupervisorHudRegressionAlert {
  return {
    id: `tier2-${card.id}`,
    source: 'tier2_headless',
    kind: card.category,
    severity: card.severity,
    title: card.title,
    location: card.location,
    proof: card.proof,
    optionA: card.optionA,
    ...(card.optionB ? { optionB: card.optionB } : {}),
    detectedAt,
  }
}

function makeHeadlessVerifyCommand(params: {
  kind: AgentHarnessKind
  repoRoot: string
  auditDir: string
  prompt: string
}): { binary: string; args: string[] } {
  if (params.kind === 'codex') {
    const args = ['exec', '-s', 'read-only', '--ephemeral', '--color', 'never', '--add-dir', params.auditDir]
    if (!existsSync(path.join(params.repoRoot, '.git'))) {
      args.push('--skip-git-repo-check')
    }
    args.push(params.prompt)
    return { binary: 'codex', args }
  }
  if (params.kind === 'claude') {
    // Keep --add-dir before --no-session-persistence so variadic <directories...> terminates before the trailing prompt argument.
    return {
      binary: 'claude',
      args: [
        '-p',
        '--add-dir',
        params.auditDir,
        '--no-session-persistence',
        '--permission-mode',
        'plan',
        '--permission-prompts',
        'none',
        params.prompt,
      ],
    }
  }
  return {
    binary: 'agy',
    args: [
      '-p',
      '--add-dir',
      params.auditDir,
      '--mode',
      'plan',
      '--print-timeout',
      '170s',
      params.prompt,
    ],
  }
}

export async function startHeadlessWorkstreamDeepCheck(params: {
  project: Project
  sessionResults: TranscriptParseResult[]
  document?: WorkstreamDocument
  terminals?: HudTerminalRecord[]
  reviewerKind?: AgentHarnessKind
  trigger?: 'manual' | 'auto_risky_turn'
  fingerprint?: string
  baseAuditDir?: string
  onActivity?: (label: string) => void
}): Promise<SupervisorHudDeepCheckState> {
  const existing = inFlightDeepChecks.get(params.project.id)
  if (existing) return existing.state

  const workstreamSessions = params.sessionResults
    .filter((entry) => params.project.sessionIds.includes(entry.session.id))
    .map((entry) => entry.session)
  const usage = params.project.agentUsage ?? computeWorkstreamAgentUsage(workstreamSessions, params.terminals ?? [])
  const { recommendedAgents } = rankCrossCheckReviewers(usage)
  const reviewerKind = params.reviewerKind ?? recommendedAgents[0] ?? 'codex'
  const trigger = params.trigger ?? 'manual'

  const startedAt = new Date().toISOString()
  const runningState: SupervisorHudDeepCheckState = {
    status: 'running',
    reviewerKind,
    trigger,
    summary: `${harnessDisplayName(reviewerKind)} is checking entrypoints & recent edits in the background…`,
    startedAt,
  }
  const reservation: InFlightDeepCheck = {
    state: runningState,
    fingerprint: params.fingerprint,
  }
  inFlightDeepChecks.set(params.project.id, reservation)

  let preview: Awaited<ReturnType<typeof prepareWorkstreamCrossCheckDossier>>['preview']
  let prompt: string
  let auditDir: string
  try {
    const prepared = await prepareWorkstreamCrossCheckDossier({
      project: params.project,
      sessionResults: params.sessionResults,
      document: params.document,
      terminals: params.terminals,
      reviewerKind,
      baseAuditDir: params.baseAuditDir,
    })
    preview = prepared.preview
    prompt = prepared.prompt
    auditDir = prepared.auditDir
  } catch (error) {
    if (inFlightDeepChecks.get(params.project.id) === reservation) {
      inFlightDeepChecks.delete(params.project.id)
    }
    throw error
  }

  if (reservation.aborted || inFlightDeepChecks.get(params.project.id) !== reservation) {
    return runningState
  }

  runningState.reportPath = preview.reportPath

  let child: ChildProcess
  try {
    const { binary, args } = makeHeadlessVerifyCommand({
      kind: reviewerKind,
      repoRoot: params.project.repoRoot,
      auditDir,
      prompt,
    })

    child = spawn(binary, args, {
      cwd: existsSync(params.project.repoRoot) ? params.project.repoRoot : os.homedir(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: { ...process.env, NO_COLOR: '1', CI: '1' },
    })
  } catch (error) {
    if (inFlightDeepChecks.get(params.project.id) === reservation) {
      inFlightDeepChecks.delete(params.project.id)
    }
    throw error
  }
  reservation.child = child

  let stdout = ''
  let stderr = ''
  const maxCaptureChars = 512 * 1024
  const appendTail = (prev: string, chunk: string) => {
    const combined = prev + chunk
    return combined.length > maxCaptureChars ? combined.slice(-maxCaptureChars) : combined
  }

  child.stdout?.on('data', (chunk: Buffer | string) => {
    stdout = appendTail(stdout, chunk.toString())
  })
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderr = appendTail(stderr, chunk.toString())
  })

  let timedOut = false
  let settled = false
  const killTimer = setTimeout(() => {
    timedOut = true
    killDeepCheckProcess(child, 'SIGTERM')
    setTimeout(() => {
      killDeepCheckProcess(child, 'SIGKILL')
    }, 3000).unref()
  }, HEADLESS_TIMEOUT_MS)
  killTimer.unref()

  const persistResult = async (finalState: SupervisorHudDeepCheckState, alerts: SupervisorHudRegressionAlert[]) => {
    if (settled) return
    settled = true
    clearTimeout(killTimer)
    if (inFlightDeepChecks.get(params.project.id) === reservation) {
      inFlightDeepChecks.delete(params.project.id)
    }
    if (reservation.aborted) return
    try {
      await mkdir(auditDir, { recursive: true, mode: 0o700 })
      const record: PersistedDeepCheckRecord = {
        workstreamId: params.project.id,
        state: finalState,
        alerts,
        checkedFingerprint: params.fingerprint,
      }
      const target = deepCheckFilePath(params.project.id, params.baseAuditDir)
      await writeFile(target, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 })
      await chmod(target, 0o600).catch(() => undefined)
      if (finalState.reportPath && (finalState.status === 'clean' || finalState.status === 'issues_found')) {
        const mdLines = [
          `# Background Deep Check (${harnessDisplayName(reviewerKind)})`,
          ``,
          `- **Status:** ${finalState.status === 'clean' ? 'Clean' : `${alerts.length} finding(s)`}`,
          `- **Finished:** ${finalState.finishedAt}`,
          `- **Summary:** ${finalState.summary ?? ''}`,
          ``,
          ...alerts.flatMap((a, idx) => [
            `## ${idx + 1}. [${a.kind.toUpperCase()} · ${a.severity.toUpperCase()}] ${a.title}`,
            ...(a.location ? [`- **Location:** \`${a.location}\``] : []),
            `- **Proof:** ${a.proof}`,
            `- **Option A (${a.optionA.label}):** \`${a.optionA.prompt}\``,
            ...(a.optionB ? [`- **Option B (${a.optionB.label}):** \`${a.optionB.prompt}\``] : []),
            ``,
          ]),
        ]
        await writeFile(finalState.reportPath, mdLines.join('\n'), { encoding: 'utf8', mode: 0o600 })
        await chmod(finalState.reportPath, 0o600).catch(() => undefined)
      }
    } catch {
      // Ignore persistence errors during shutdown.
    }
  }

  child.once('error', (err) => {
    const finishedAt = new Date().toISOString()
    void persistResult(
      {
        status: 'error',
        reviewerKind,
        trigger,
        summary: `Could not launch ${harnessDisplayName(reviewerKind)} (${scrubSingleLine(err.message, 120)})`,
        startedAt,
        finishedAt,
      },
      [],
    )
  })

  child.once('close', (code) => {
    const finishedAt = new Date().toISOString()
    const parsed = parseSupervisorJsonFromText(`${stdout}\n${stderr}`)
    if (parsed) {
      const alerts = parsed.cards.map((c) => cardToHudAlert(c, finishedAt))
      const status: SupervisorHudDeepCheckState['status'] =
        parsed.verdict === 'issues_found' && alerts.length > 0 ? 'issues_found' : 'clean'
      params.onActivity?.(
        status === 'issues_found'
          ? `Deep check (${harnessDisplayName(reviewerKind)}) flagged ${alerts.length} regression(s) in ${params.project.name}`
          : `Deep check (${harnessDisplayName(reviewerKind)}) verified ${params.project.name} cleanly`,
      )
      void persistResult(
        {
          status,
          reviewerKind,
          trigger,
          summary: parsed.summary,
          startedAt,
          finishedAt,
          reportPath: preview.reportPath,
        },
        alerts,
      )
      return
    }

    const errDetail = timedOut
      ? `${harnessDisplayName(reviewerKind)} deep check timed out after 3m`
      : `${harnessDisplayName(reviewerKind)} exited (code ${code ?? 'unknown'}) without structured findings${stderr.trim() ? `: ${scrubSingleLine(stderr, 110)}` : ''}`
    void persistResult(
      {
        status: 'error',
        reviewerKind,
        trigger,
        summary: errDetail,
        startedAt,
        finishedAt,
      },
      [],
    )
  })

  params.onActivity?.(`Started background ${harnessDisplayName(reviewerKind)} deep check on ${params.project.name}`)
  return runningState
}

export function shutdownAllHeadlessDeepChecks(): void {
  for (const [id, entry] of [...inFlightDeepChecks.entries()]) {
    entry.aborted = true
    inFlightDeepChecks.delete(id)
    killDeepCheckProcess(entry.child, 'SIGTERM')
  }
}

export async function buildWorkstreamSupervisorHudState(params: {
  project: Project
  sessionResults: TranscriptParseResult[]
  terminals: HudTerminalRecord[]
  allRunningTerminals?: HudTerminalRecord[]
  readTerminalLogData?: (terminalId: string, maxBytes?: number) => string
  agyBrainRoots?: string[]
  baseAuditDir?: string
  enableCodexNarrative?: boolean
  codexNarrativeRunner?: CodexRunner
  onNarrativeUpdated?: () => void
}): Promise<WorkstreamSupervisorHudState> {
  const nowIso = new Date().toISOString()
  const nowMs = Date.now()
  const { project, sessionResults, terminals } = params

  const workstreamSessions = sessionResults
    .filter((entry) => project.sessionIds.includes(entry.session.id))
    .map((entry) => entry.session)
  const agentUsage = project.agentUsage ?? computeWorkstreamAgentUsage(workstreamSessions, terminals)
  const { recommendedAgents, primaryBuilder } = rankCrossCheckReviewers(agentUsage)

  const builderTerminals = terminals
    .filter((t) => (t.kind === 'claude' || t.kind === 'codex' || t.kind === 'agy') && !isCrossCheckSessionTitle(t.title))
    .sort((a, b) => (b.lastActivityAt ?? b.startedAt).localeCompare(a.lastActivityAt ?? a.startedAt))
  const runningBuilderTerm = builderTerminals.find((t) => t.status === 'running')
  const activeBuilder: AgentHarnessKind | undefined = runningBuilderTerm
    ? (runningBuilderTerm.kind as AgentHarnessKind)
    : primaryBuilder

  // Pick a verifier that differs from activeBuilder whenever possible.
  const recommendedVerifier: AgentHarnessKind =
    recommendedAgents.find((k) => k !== activeBuilder) ?? recommendedAgents[0] ?? 'codex'

  const [gitSnap, anatomy, deepCheckRecord, latestJsonl] = await Promise.all([
    getGitSnapshot(project.repoRoot),
    getRepoAnatomyCached(project.repoRoot),
    getWorkstreamDeepCheckState(project.id, params.baseAuditDir),
    resolveLatestBuilderJsonl({
      project,
      sessionResults,
      agyBrainRoots: params.agyBrainRoots ?? [],
      activeBuilder,
      runningBuilderTerm,
      allRunningTerminals: params.allRunningTerminals,
      readTerminalLogData: params.readTerminalLogData,
    }),
  ])

  const inspection = latestJsonl
    ? await inspectLiveSessionJsonl(latestJsonl.path, latestJsonl.kind, project.repoRoot)
    : null

  // Approval brief if any running builder terminal is waiting on Yes/No input.
  const waitingTerm = builderTerminals.find((t) => t.status === 'running' && t.needsInput === true)
  let activeApproval: SupervisorHudApprovalBrief | null = null
  if (waitingTerm && params.readTerminalLogData) {
    try {
      const rawLog = params.readTerminalLogData(waitingTerm.id, 12_000)
      activeApproval = buildApprovalBrief({
        terminal: waitingTerm,
        repoRoot: project.repoRoot,
        rawLog,
        inspection: inspection?.harness === waitingTerm.kind ? inspection : null,
        enableCodex: params.enableCodexNarrative === true,
        codexRunner: params.codexNarrativeRunner,
        onUpdated: params.onNarrativeUpdated,
      })
    } catch {
      activeApproval = null
    }
  }

  // Chronological verification & mutation ledger from live JSONL events.
  let lastUserPromptSeq = -1
  let lastGreenCheckSeq = -1
  let lastGreenCheck: { command: string; at: string } | undefined
  const recentChecks: SupervisorHudCheckRun[] = []
  const turnChecks = new Map<string, { start: number; status: SupervisorHudCheckRun['status'] }>()
  const toolResults = new Map<string, Pick<HudLiveActivity, 'isError' | 'unconfirmed'>>()
  const unresolvedFailureMap = new Map<string, { command: string; snippet: string; at: string }>()
  const lastMutatedSeqByFile = new Map<string, { seq: number; at: string }>()
  const patchesByFile = new Map<string, ParsedPatchFile>()

  if (inspection) {
    const callById = new Map<string, LiveSessionEvent>()
    for (const ev of inspection.events) {
      if (ev.kind === 'user_prompt') {
        lastUserPromptSeq = ev.seq
        callById.clear()
        turnChecks.clear()
        toolResults.clear()
        continue
      }
      if (ev.kind === 'tool_call') {
        if (ev.callId) callById.set(ev.callId, ev)
        if (ev.category === 'verify' && ev.commands?.[0]) {
          turnChecks.set(ev.commands[0].trim(), { start: ev.seq, status: 'running' })
        }
      } else if (ev.kind === 'tool_result') {
        const call = ev.callId ? callById.get(ev.callId) : undefined
        if (ev.callId) callById.delete(ev.callId)
        // Only record file mutations whose tool execution actually succeeded (not user-rejected or errored).
        if (!ev.isError && !ev.isUserRejection && call?.patches && call.patches.length > 0) {
          for (const patch of call.patches) {
            if (!patch.relPath) continue
            lastMutatedSeqByFile.set(patch.relPath, { seq: ev.seq, at: ev.at })
            const existing = patchesByFile.get(patch.relPath)
            if (!existing || call.seq > lastUserPromptSeq) {
              if (!existing) {
                patchesByFile.set(patch.relPath, {
                  relPath: patch.relPath,
                  operation: patch.operation,
                  addedLines: [...patch.addedLines],
                  removedLines: [...patch.removedLines],
                  previewLines: [...patch.previewLines],
                })
              } else {
                existing.addedLines = [...existing.addedLines, ...patch.addedLines].slice(-220)
                existing.removedLines = [...existing.removedLines, ...patch.removedLines].slice(-220)
                existing.previewLines = [...existing.previewLines, '---', ...patch.previewLines].slice(-42)
              }
            }
          }
        }
        const cmd = (ev.commands?.[0] ?? call?.commands?.[0] ?? '').trim()
        const isVerify = (ev.category ?? call?.category) === 'verify'
        const status = ev.isUserRejection ? 'declined' : ev.isError ? 'failed' : ev.exitCode === 0 ? 'passed' : 'unknown'
        if (ev.callId) {
          toolResults.set(ev.callId, status === 'unknown' || status === 'declined'
            ? { unconfirmed: status }
            : { isError: status === 'failed' })
        }
        if (!cmd || (!isVerify && !ev.isError)) continue
        recentChecks.push({
          command: scrubSingleLine(cmd, 130),
          status,
          exitCode: ev.isUserRejection ? undefined : ev.exitCode,
          snippet: ev.outputSnippet,
          at: ev.at,
        })
        // A delayed result from an earlier run must not override a rerun.
        // Use the whole command because suites can share a launcher prefix.
        const check = turnChecks.get(cmd)
        if (isVerify) {
          if (!check || check.start !== call?.seq) continue
          check.status = status
        }
        if (status === 'passed' && check) {
          // An asynchronous Codex check only covers edits made before it started.
          const coveredThrough = inspection.harness === 'codex' ? check.start : ev.seq
          if (coveredThrough > lastGreenCheckSeq) {
            lastGreenCheckSeq = coveredThrough
            lastGreenCheck = { command: scrubSingleLine(cmd, 120), at: ev.at }
          }
          unresolvedFailureMap.delete(cmd)
          for (const key of unresolvedFailureMap.keys()) {
            if (!turnChecks.has(key)) unresolvedFailureMap.delete(key)
          }
        } else if (status === 'failed') {
          unresolvedFailureMap.set(cmd, {
            command: scrubSingleLine(cmd, 120),
            snippet: scrubSingleLine(ev.outputSnippet ?? 'Command failed', 180),
            at: ev.at,
          })
        }
      }
    }

    if (!inspection.pendingToolCall && inspection.events.at(-1)?.kind === 'assistant_reply') {
      // No final result was recorded. Don't describe an abandoned check as
      // either successful or still running in the milestone details.
      for (const id of callById.keys()) toolResults.set(id, { unconfirmed: 'unknown' })
    } else {
      for (const pending of callById.values()) {
        if (pending.category !== 'verify' || !pending.commands?.[0]) continue
        recentChecks.push({
          command: scrubSingleLine(pending.commands[0], 130),
          status: 'running',
          at: pending.at,
        })
      }
    }
  }

  const unverifiedCodeFiles: string[] = []
  const currentTurnUnverifiedFiles: string[] = []
  const isGitRepo = isInsideGitRepo(project.repoRoot)
  for (const [relPath, meta] of lastMutatedSeqByFile.entries()) {
    if (!isVerifiableTargetFile(relPath)) continue
    if (lastGreenCheckSeq < 0 || meta.seq > lastGreenCheckSeq) {
      const inCurrentTurn = meta.seq > lastUserPromptSeq
      const stillDirtyInGit = !isGitRepo || gitSnap.statusByRelPath.has(relPath)
      if (inCurrentTurn || stillDirtyInGit) {
        unverifiedCodeFiles.push(relPath)
      }
      if (inCurrentTurn) {
        currentTurnUnverifiedFiles.push(relPath)
      }
    }
  }

  // Derive current live phase.
  let phase: SupervisorHudPhase = 'idle'
  let verification: WorkstreamSupervisorHudState['whereWeAre']['verification']
  let phaseLabel = runningBuilderTerm ? `${harnessDisplayName(runningBuilderTerm.kind as AgentHarnessKind)} ready in terminal` : 'Idle'

  if (activeApproval) {
    phase = 'waiting_approval'
    phaseLabel = `Waiting for Yes / No (${harnessDisplayName(activeApproval.agentKind)})`
  } else if (inspection) {
    const lastEv = inspection.events.at(-1)
    // Polling a running Codex command updates the transcript without creating
    // another tool event. Keep the active phase until the polls go quiet.
    const lastActivityAt = inspection.pendingToolCall && inspection.harness === 'codex' ? inspection.updatedAt : lastEv?.at
    const lastEvAgeMs = lastActivityAt ? nowMs - Date.parse(lastActivityAt) : Number.POSITIVE_INFINITY
    const recentlyActive = Boolean(runningBuilderTerm) && (Number.isFinite(lastEvAgeMs) ? lastEvAgeMs < 35_000 : false)

    if (inspection.pendingToolCall && recentlyActive) {
      if (inspection.pendingToolCall.category === 'verify') {
        phase = 'verifying'
        phaseLabel = 'Running verification checks'
      } else if (inspection.pendingToolCall.category === 'mutate') {
        phase = 'editing'
        phaseLabel = 'Applying code edits'
      } else {
        phase = 'exploring'
        phaseLabel = 'Inspecting codebase & tools'
      }
    } else if (lastEv?.kind === 'assistant_reply' && COMPLETION_CLAIM_RE.test(lastEv.text ?? '')) {
      phase = 'claimed_done'
      const checks = [...turnChecks.values()]
      if (checks.some(c => c.status === 'failed')) {
        verification = 'failed'
        phaseLabel = 'Claimed done · checks failed'
      } else if (unverifiedCodeFiles.length || checks.some(c => c.status !== 'passed')) {
        verification = 'incomplete'
        phaseLabel = 'Claimed done · verification incomplete'
      } else if (checks.length) {
        verification = 'passed'
        phaseLabel = 'Turn complete · verified'
      } else {
        phaseLabel = 'Turn complete'
      }
    } else if (recentlyActive && lastEv) {
      if (lastEv.category === 'verify') {
        phase = 'verifying'
        phaseLabel = 'Running verification checks'
      } else if (lastEv.category === 'mutate') {
        phase = 'editing'
        phaseLabel = 'Editing workspace files'
      } else {
        phase = 'exploring'
        phaseLabel = 'Analyzing & planning'
      }
    }
  }

  const unresolvedFailures = [...unresolvedFailureMap.values()].slice(-4).reverse()

  // Run Tier-1 continuous regression detectors.
  const { alerts: tier1Alerts, orphanPaths } = await detectTier1Regressions({
    repoRoot: project.repoRoot,
    phase,
    inspection,
    unverifiedCodeFiles,
    currentTurnUnverifiedFiles,
    lastGreenCheck,
    unresolvedFailures,
    patchesByFile,
    gitSnap,
    anatomy,
    nowIso,
  })

  // Build Touched Files list merging live JSONL mutations + dirty git working tree files.
  const allTouchedPaths = new Set<string>([
    ...lastMutatedSeqByFile.keys(),
    ...gitSnap.statusByRelPath.keys(),
  ])

  const touchedFiles: SupervisorHudTouchedFile[] = []
  for (const relPath of allTouchedPaths) {
    if (!relPath) continue
    const mutMeta = lastMutatedSeqByFile.get(relPath)
    const patch = patchesByFile.get(relPath)
    const numstat = gitSnap.numstatByRelPath.get(relPath)
    const gitUnified = extractFileDiffFromUnified(gitSnap.diffText, relPath)

    let addedLines = numstat?.added ?? patch?.addedLines.length ?? 0
    let removedLines = numstat?.removed ?? patch?.removedLines.length ?? 0
    let diffPreview = gitUnified ?? (patch ? scrubMultiline(patch.previewLines.join('\n'), 36, 3000) : undefined)

    // For untracked new files where git diff HEAD doesn't emit hunks yet, read first ~30 lines as +preview.
    if (!diffPreview && gitSnap.statusByRelPath.get(relPath) === '??') {
      const fullNew = resolveContainedRepoPath(project.repoRoot, relPath)
      if (fullNew) {
        try {
          const info = await stat(fullNew)
          if (info.isFile() && info.size <= 120_000) {
            const content = await readFile(fullNew, 'utf8')
            const lines = content.replace(/\r\n/g, '\n').split('\n')
            addedLines = lines.length
            diffPreview = scrubMultiline(lines.slice(0, 32).map((l) => `+${l}`).join('\n'), 34, 2600)
          }
        } catch {
          // Ignore unreadable untracked file.
        }
      }
    }

    let status: SupervisorHudTouchedFile['status'] = 'unverified'
    if (orphanPaths.has(relPath)) {
      status = 'new_unreferenced'
    } else if (mutMeta) {
      if (lastGreenCheckSeq >= 0 && mutMeta.seq <= lastGreenCheckSeq) {
        status = 'verified'
      } else if (lastGreenCheckSeq >= 0 && mutMeta.seq > lastGreenCheckSeq) {
        status = 'edited_after_check'
      } else {
        status = 'unverified'
      }
    } else if (lastGreenCheckSeq >= 0) {
      status = 'verified'
    }

    touchedFiles.push({
      path: relPath,
      language: languageForPath(relPath),
      addedLines,
      removedLines,
      status,
      diffPreview,
      lastTouchedAt: mutMeta?.at,
    })
  }

  // Sort most-recently mutated session files first, then dirty git files.
  touchedFiles.sort((a, b) => {
    if (a.lastTouchedAt && b.lastTouchedAt) return b.lastTouchedAt.localeCompare(a.lastTouchedAt)
    if (a.lastTouchedAt) return -1
    if (b.lastTouchedAt) return 1
    return (b.addedLines + b.removedLines) - (a.addedLines + a.removedLines) || a.path.localeCompare(b.path)
  })

  // Combine Tier-1 live alerts + Tier-2 headless alerts (deduplicating and annotating files edited since deep-check).
  const tier1FileSet = new Set(tier1Alerts.map((a) => (a.location ?? '').replace(/:\d+.*$/, '')))
  const freshTier2Alerts: SupervisorHudRegressionAlert[] = []
  for (const a of deepCheckRecord.alerts) {
    const locFile = (a.location ?? '').replace(/:\d+.*$/, '')
    if (locFile && tier1FileSet.has(locFile)) continue
    const mutMeta = locFile ? lastMutatedSeqByFile.get(locFile) : undefined
    const editedAfterDeepCheck = Boolean(
      mutMeta?.at
      && deepCheckRecord.state.finishedAt
      && mutMeta.at > deepCheckRecord.state.finishedAt,
    )
    freshTier2Alerts.push(
      editedAfterDeepCheck
        ? { ...a, proof: `[File edited since check — re-run Deep check to confirm] ${a.proof}` }
        : a,
    )
  }
  const combinedAlerts: SupervisorHudRegressionAlert[] = [
    ...tier1Alerts,
    ...freshTier2Alerts,
  ]

  // Compute riskyTurnReadyForAutoCheck fingerprint when a settled turn modified >= 4 code files without green checks or triggered a high Tier-1 alert.
  const settledCodeMutationCount = [...lastMutatedSeqByFile.keys()].filter((p) => isProductionCodeFile(p)).length
  const totalVerifyCount = recentChecks.length
  const isRiskySettledTurn =
    (phase === 'claimed_done' || phase === 'idle')
    && ((settledCodeMutationCount >= 4 && totalVerifyCount === 0) || tier1Alerts.some((a) => a.severity === 'high'))
  const riskyTurnFingerprint = isRiskySettledTurn
    ? createHash('sha1')
        .update(`${inspection?.updatedAt ?? ''}:${[...lastMutatedSeqByFile.keys()].sort().join(',')}`)
        .digest('hex')
        .slice(0, 12)
    : undefined
  const riskyTurnReadyForAutoCheck = Boolean(
    riskyTurnFingerprint
    && deepCheckRecord.state.status !== 'running'
    && deepCheckRecord.checkedFingerprint !== riskyTurnFingerprint,
  )

  // Build hybrid Goal + Steps (Before -> Now) narrative from dialogue turns + current-turn tool bursts.
  const narrativeTurns: HudDialogueTurn[] = []
  const narrativeActivities: HudLiveActivity[] = []
  if (inspection) {
    let hasReplyAfterLastPrompt = false
    let latestCurrentTurnNote: { text: string; at: string } | null = null
    for (const ev of inspection.events) {
      if (ev.kind === 'user_prompt' && ev.text) {
        narrativeTurns.push({ role: 'user', text: ev.text, at: ev.at })
      } else if (ev.kind === 'assistant_reply' && ev.text) {
        narrativeTurns.push({ role: 'assistant', text: ev.text, at: ev.at })
        if (ev.seq > lastUserPromptSeq) hasReplyAfterLastPrompt = true
      } else if (ev.kind === 'assistant_note' && ev.text && ev.seq > lastUserPromptSeq) {
        latestCurrentTurnNote = { text: ev.text, at: ev.at }
      } else if (
        ev.kind === 'tool_call'
        && ev.seq > lastUserPromptSeq
        && ev.toolName
        && !/^(?:update_steps|TodoWrite|TaskCreate|TaskUpdate|update_plan)$/i.test(ev.toolName)
      ) {
        const kind: HudLiveActivity['kind'] =
          ev.category === 'read' || ev.category === 'mutate' || ev.category === 'verify'
            ? ev.category
            : 'other'
        narrativeActivities.push({
          kind,
          summary: ev.summary ?? ev.toolName,
          at: ev.at,
          ...(ev.callId ? toolResults.get(ev.callId) : undefined),
        })
      }
    }
    if (!hasReplyAfterLastPrompt && latestCurrentTurnNote) {
      narrativeTurns.push({ role: 'assistant', text: latestCurrentTurnNote.text, at: latestCurrentTurnNote.at })
    }
  }
  if (narrativeTurns.length < 4) {
    // The index can lag the live tail. Only use it for earlier context.
    const firstLiveAt = narrativeTurns[0]?.at
    const fallbackMsgs = sessionResults
      .filter((entry) => project.sessionIds.includes(entry.session.id))
      .flatMap((entry) => entry.messages)
      .filter((m) => (!firstLiveAt || m.timestamp < firstLiveAt)
        && (m.role === 'user' || m.role === 'assistant') && m.text.trim().length > 0)
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
      .slice(narrativeTurns.length - 14)
    narrativeTurns.unshift(...fallbackMsgs.map((m): HudDialogueTurn => ({
      role: m.role === 'user' ? 'user' : 'assistant', text: m.text, at: m.timestamp,
    })))
  }

  const narrative = await resolveHudNarrative({
    workstreamId: project.id,
    workstreamName: project.name,
    savedGoal: project.state?.goal,
    turns: narrativeTurns,
    recentActivities: narrativeActivities,
    agentSteps: inspection?.steps ?? [],
    phase,
    activeApprovalHeadline: activeApproval?.headline,
    activeApprovalId: activeApproval ? activeApproval.terminalId + ':' + activeApproval.promptId : undefined,
    isAgentRunning: Boolean(runningBuilderTerm),
    baseAuditDir: params.baseAuditDir,
    enableCodex: params.enableCodexNarrative === true,
    codexRunner: params.codexNarrativeRunner,
    nowMs,
    onUpdated: params.onNarrativeUpdated,
  })

  return {
    workstreamId: project.id,
    workstreamName: project.name,
    repoRoot: project.repoRoot,
    branch: gitSnap.branch ?? project.branch,
    updatedAt: nowIso,
    activeBuilder,
    recommendedVerifier,
    agentUsage,
    narrative,
    whereWeAre: {
      phase,
      phaseLabel,
      verification,
      currentPrompt: inspection?.currentPrompt,
      latestAction: inspection?.latestAction,
      steps: inspection?.steps ?? [],
      unverifiedEditFiles: unverifiedCodeFiles.slice(0, 16),
      lastGreenCheck,
      unresolvedFailures,
    },
    whatsGoingOn: {
      activeApproval,
      touchedFiles: touchedFiles.slice(0, 24),
      recentChecks: recentChecks.slice(-10).reverse(),
      architecture: {
        languages: anatomy.languages.slice(0, 6),
        manifests: anatomy.manifests.slice(0, 10),
        bridgeCount: anatomy.bridgeCount,
      },
    },
    regressionWatch: {
      alerts: combinedAlerts,
      deepCheck: deepCheckRecord.state,
      riskyTurnReadyForAutoCheck,
      riskyTurnFingerprint,
    },
  }
}
