import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { copyFile, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  Project,
  SidecarSnapshot,
  WorkstreamDocumentSections,
  WorkstreamHandoffBundle,
  WorkstreamHandoffFile,
  WorkstreamHandoffImportResult,
} from '@gogoagent/shared'
import type { TranscriptParseResult } from './parseTranscript.js'
import { exportDirectoryFindings, importDirectoryFindings } from './directoryFindings.js'
import { addInvestigation, listInvestigations } from './linkedInvestigations.js'
import { readTerminalLog, terminalRecords } from './terminalHost.js'
import { setProjectTitle } from './titleStore.js'
import { clampTitle, stableId } from './utils.js'
import { getWorkspaceUiState, patchWorkspaceUiState } from './workspaceUiState.js'
import { getWorkstreamDocument, saveWorkstreamDocument } from './workstreamDocuments.js'
import { getAllWorkstreamStates, setWorkstreamState } from './workstreamState.js'

const execFileAsync = promisify(execFile)

const STATE_DIR = process.env.GOGOAGENT_STATE_DIR ?? path.join(os.homedir(), '.gogoagent', 'state')
const HANDOFFS_FILE = path.join(STATE_DIR, 'workstream-handoffs.json')
const HANDOFFS_ROOT = process.env.GOGOAGENT_STATE_DIR
  ? path.join(STATE_DIR, 'handoffs')
  : path.join(os.homedir(), '.gogoagent', 'handoffs')

const MAX_DOCS = 24
const MAX_DOC_BYTES = 512 * 1024
const MAX_SESSIONS = 12
const MAX_SESSION_CHARS = 120_000
const MAX_TERMINALS = 6
const MAX_TERMINAL_BYTES = 96 * 1024
const MAX_PATCH_BYTES = 512 * 1024
const MAX_TOTAL_CONTENT_BYTES = 7_500_000
const MAX_IMPORT_FILES = 80

export interface WorkstreamHandoffRecord {
  workstreamId: string
  sourceWorkstreamId: string
  sourceHost: string
  sourceRepoRoot: string
  targetRepoRoot: string
  name: string
  branch?: string
  gitRemote?: string
  gitHead?: string
  handoffDir: string
  handoffIndexPath: string
  hasUncommittedPatch: boolean
  exportedAt: string
  importedAt: string
  firstStartedAt: string
  lastUpdatedAt: string
  sessionCount: number
}

interface HandoffStoreFile {
  version: 1
  entries: Record<string, WorkstreamHandoffRecord>
}

let memory: HandoffStoreFile | null = null
let loadPromise: Promise<HandoffStoreFile> | null = null
let persistQueue = Promise.resolve()

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, targetPath)
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
}

const HANDOFF_SENSITIVE_DIRS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.gogoagent', '.claude', '.codex', '.gemini'])
const HANDOFF_SAFE_ENV_RE = /^\.env\.(?:example|sample|template|dist)$/i
const HANDOFF_SENSITIVE_FILE_RE = /^(?:\.env(?:\..+)?|\.envrc|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.vault-token|credentials\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?:\.pub)?|hosts\.json|sidecar(?:-\d+)?\.token)$/i
const HANDOFF_SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|p8)$/i

async function resolveHandoffTokenPaths(): Promise<string[]> {
  if (!process.env.GOGOAGENT_AUTH_TOKEN_FILE) return []
  const resolved = path.resolve(process.env.GOGOAGENT_AUTH_TOKEN_FILE)
  const real = await realpath(resolved).catch(() => null)
  return real && real !== resolved ? [resolved, real] : [resolved]
}

function isSensitiveHandoffPath(realPath: string, tokenPaths: string[] = [], allowAgentDirs = false): boolean {
  const resolved = path.resolve(realPath)
  if (tokenPaths.some((tokenPath) => resolved === tokenPath)) return true
  const parts = resolved.split(path.sep).filter(Boolean)
  const lowerParts = parts.map((seg) => seg.toLowerCase())
  const base = parts[parts.length - 1] ?? ''
  const lowerBase = base.toLowerCase()
  if (!allowAgentDirs && lowerParts.some((seg) => HANDOFF_SENSITIVE_DIRS.has(seg))) return true
  if (allowAgentDirs && lowerParts.some((seg) => seg === '.ssh' || seg === '.gnupg' || seg === '.aws' || seg === '.kube')) return true
  if (lowerParts.length >= 2 && lowerParts[lowerParts.length - 2] === '.git' && lowerBase === 'config') return true
  if (HANDOFF_SENSITIVE_FILE_RE.test(base) && !HANDOFF_SAFE_ENV_RE.test(base)) return true
  if (HANDOFF_SENSITIVE_EXT_RE.test(base)) return true
  return false
}

function sanitizeGitRemoteUrl(raw?: string): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password) {
      parsed.username = ''
      parsed.password = ''
      return parsed.toString()
    }
  } catch {
    // Non-URL SCP-style remote (e.g., git@github.com:org/repo.git) has no embedded password.
  }
  return trimmed
}

function expandHomePath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

function safeFileName(raw: string, fallback: string): string {
  const base = path.basename(raw).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!base || base === '.' || base === '..') return fallback
  return base.slice(0, 120)
}

function uniqueRelativePath(used: Set<string>, dir: 'docs' | 'transcripts', fileName: string): string {
  const ext = path.extname(fileName)
  const stem = ext ? fileName.slice(0, -ext.length) : fileName
  let candidate = `${dir}/${fileName}`
  let n = 2
  while (used.has(candidate)) {
    candidate = `${dir}/${stem}-${n}${ext}`
    n += 1
  }
  used.add(candidate)
  return candidate
}

function sanitizeIncomingRelativePath(raw: string): string | null {
  const normalized = raw.replace(/\\/g, '/').trim()
  if (!normalized || normalized.includes('\0') || normalized.includes('..') || normalized.startsWith('/')) {
    return null
  }
  if (normalized === 'uncommitted.patch') return normalized
  const match = normalized.match(/^(docs|transcripts)\/([A-Za-z0-9._-]+)$/)
  if (!match) return null
  if (match[2] === '.' || match[2] === '..' || match[2].length > 140) return null
  return `${match[1]}/${match[2]}`
}

function hasAnyDocumentContent(sections?: WorkstreamDocumentSections): boolean {
  if (!sections) return false
  return Object.values(sections).some((value) => typeof value === 'string' && value.trim().length > 0)
}

function formatSessionMarkdown(result: TranscriptParseResult): string {
  const { session, messages } = result
  const header = [
    `# Session: ${session.title || session.id}`,
    '',
    `- **Session ID:** \`${session.id}\``,
    `- **Agent:** ${session.agentKind ?? 'claude'}`,
    `- **Started:** ${session.startedAt}`,
    `- **Updated:** ${session.updatedAt}`,
    session.gitBranch ? `- **Branch:** \`${session.gitBranch}\`` : undefined,
    `- **Messages:** ${messages.length}`,
    '',
    '---',
    '',
  ].filter((line): line is string => line !== undefined).join('\n')

  const bodyParts = messages.map((msg) => {
    const roleLabel = msg.role === 'user'
      ? 'User'
      : msg.role === 'assistant'
        ? 'Assistant'
        : msg.role === 'terminal'
          ? 'Terminal'
          : 'System'
    const text = stripAnsi(msg.text ?? '').trim()
    if (!text) return ''
    return `## ${roleLabel} (${msg.timestamp})\n\n${text}\n`
  }).filter(Boolean)

  const combined = `${header}${bodyParts.join('\n')}`
  if (combined.length <= MAX_SESSION_CHARS) return combined
  const headBudget = Math.floor(MAX_SESSION_CHARS * 0.35)
  const tailBudget = MAX_SESSION_CHARS - headBudget - 120
  return [
    combined.slice(0, headBudget).trimEnd(),
    '',
    '---',
    `_[Middle of transcript omitted to fit handoff size limit (${combined.length} chars total)]_`,
    '---',
    '',
    combined.slice(-tailBudget).trimStart(),
  ].join('\n')
}

async function runGit(cwd: string, args: string[], maxBuffer = 2 * 1024 * 1024): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 4000,
      maxBuffer,
      encoding: 'utf8',
    })
    return stdout
  } catch {
    return undefined
  }
}

async function readUtf8Small(filePath: string, maxBytes: number): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    )
    const info = await handle.stat()
    if (!info.isFile() || info.size === 0 || info.size > maxBytes) return null
    const buffer = Buffer.allocUnsafe(maxBytes + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset === 0 || offset > maxBytes) return null
    const buf = buffer.subarray(0, offset)
    if (buf.includes(0)) return null
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function collectAgyBrainDocs(agyBrainRoots: string[]): Promise<Array<{ filePath: string; name: string }>> {
  const results: Array<{ filePath: string; name: string; mtimeMs: number }> = []
  const seen = new Set<string>()
  for (const root of agyBrainRoots) {
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const lower = entry.name.toLowerCase()
      if (lower.endsWith('.metadata.json') || /\.resolved(?:\.\d+)?$/i.test(lower)) continue
      if (!/\.(?:md|markdown|mdx|html|htm|txt)$/i.test(lower)) continue
      const fullPath = path.join(root, entry.name)
      try {
        const real = await realpath(fullPath)
        if (seen.has(real)) continue
        seen.add(real)
        const info = await stat(real)
        if (info.size > MAX_DOC_BYTES) continue
        results.push({ filePath: real, name: entry.name, mtimeMs: info.mtimeMs })
      } catch {
        continue
      }
    }
  }
  return results
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_DOCS)
    .map(({ filePath, name }) => ({ filePath, name }))
}

export async function buildWorkstreamHandoffBundle(args: {
  project: Project
  sessionResults: TranscriptParseResult[]
  agyBrainRoots: string[]
  includeUncommittedPatch?: boolean
}): Promise<WorkstreamHandoffBundle> {
  const { project, sessionResults, agyBrainRoots, includeUncommittedPatch = false } = args
  const [states, doc, uiState, investigationsResult, gitRemoteRaw, gitHeadRaw] = await Promise.all([
    getAllWorkstreamStates(),
    getWorkstreamDocument(project.id),
    getWorkspaceUiState(),
    listInvestigations(project.id),
    runGit(project.repoRoot, ['remote', 'get-url', 'origin']),
    runGit(project.repoRoot, ['rev-parse', '--short', 'HEAD']),
  ])

  const savedState = states[project.id]
  const statePayload = savedState
    ? {
        goal: savedState.goal,
        currentState: savedState.currentState,
        blocker: savedState.blocker,
        nextAction: savedState.nextAction,
        lastVerification: savedState.lastVerification,
        updatedAt: savedState.updatedAt,
      }
    : undefined

  const files: WorkstreamHandoffFile[] = []
  const usedRelPaths = new Set<string>()
  let totalBytes = 0

  const addFile = (entry: WorkstreamHandoffFile): boolean => {
    const bytes = Buffer.byteLength(entry.content, 'utf8')
    if (totalBytes + bytes > MAX_TOTAL_CONTENT_BYTES) return false
    totalBytes += bytes
    files.push(entry)
    return true
  }

  // 1. Optional uncommitted git diff patch.
  if (includeUncommittedPatch) {
    let diff = await runGit(project.repoRoot, ['diff', 'HEAD'], MAX_PATCH_BYTES + 65_536)
    if (diff === undefined) {
      diff = await runGit(project.repoRoot, ['diff'], MAX_PATCH_BYTES + 65_536)
    }
    const trimmed = diff?.trimEnd() ?? ''
    if (trimmed) {
      const content = Buffer.byteLength(trimmed, 'utf8') > MAX_PATCH_BYTES
        ? `${trimmed.slice(0, MAX_PATCH_BYTES)}\n# [patch truncated at ${MAX_PATCH_BYTES} bytes]\n`
        : `${trimmed}\n`
      addFile({
        relativePath: 'uncommitted.patch',
        content,
        kind: 'patch',
        title: 'Uncommitted git diff',
      })
    }
  }

  // 2. Linked AGY brain docs + any outside-repo Files to read (e.g. homedir docs).
  const tokenPaths = await resolveHandoffTokenPaths()
  const copiedByRealPath = new Map<string, string>()
  const agyDocs = await collectAgyBrainDocs(agyBrainRoots)
  for (const agyDoc of agyDocs) {
    if (isSensitiveHandoffPath(agyDoc.filePath, tokenPaths, true)) continue
    const content = await readUtf8Small(agyDoc.filePath, MAX_DOC_BYTES)
    if (content === null) continue
    const rel = uniqueRelativePath(usedRelPaths, 'docs', safeFileName(agyDoc.name, 'doc.md'))
    if (addFile({
      relativePath: rel,
      content,
      kind: 'doc',
      originalPath: agyDoc.filePath,
      title: agyDoc.name,
    })) {
      copiedByRealPath.set(agyDoc.filePath, rel)
    }
  }

  const rawReadingFiles = uiState.readingFilesByWorkstream[project.id] ?? []
  const mappedReadingFiles: string[] = []
  let resolvedRepoRoot = project.repoRoot
  try {
    resolvedRepoRoot = await realpath(project.repoRoot)
  } catch {
    // Keep original repoRoot if unavailable.
  }

  for (const rawPath of rawReadingFiles) {
    const expanded = expandHomePath(rawPath)
    if (!path.isAbsolute(expanded)) {
      mappedReadingFiles.push(rawPath)
      continue
    }
    try {
      const real = await realpath(expanded)
      if (isWithinRoot(real, resolvedRepoRoot)) {
        mappedReadingFiles.push(path.relative(resolvedRepoRoot, real).split(path.sep).join('/'))
        continue
      }
      const already = copiedByRealPath.get(real)
      if (already) {
        mappedReadingFiles.push(`handoff:${already}`)
        continue
      }
      if (copiedByRealPath.size < MAX_DOCS && !isSensitiveHandoffPath(real, tokenPaths)) {
        const content = await readUtf8Small(real, MAX_DOC_BYTES)
        if (content !== null) {
          const rel = uniqueRelativePath(usedRelPaths, 'docs', safeFileName(path.basename(real), 'note.md'))
          if (addFile({
            relativePath: rel,
            content,
            kind: 'doc',
            originalPath: real,
            title: path.basename(real),
          })) {
            copiedByRealPath.set(real, rel)
            mappedReadingFiles.push(`handoff:${rel}`)
          }
        }
      }
    } catch {
      // Skip missing external paths.
    }
  }

  // 3. Readable transcripts from workstream sessions (most recent first, stored chronologically).
  const sessionIdSet = new Set(project.sessionIds)
  const matchingSessions = sessionResults
    .filter((entry) => sessionIdSet.has(entry.session.id) && entry.messages.length > 0)
    .sort((a, b) => a.session.updatedAt.localeCompare(b.session.updatedAt))
    .slice(-MAX_SESSIONS)

  matchingSessions.forEach((result, index) => {
    const seq = String(index + 1).padStart(2, '0')
    const agent = safeFileName(result.session.agentKind ?? 'claude', 'agent')
    const titleSlug = safeFileName(result.session.title || result.session.id, 'session').slice(0, 48)
    const rel = uniqueRelativePath(usedRelPaths, 'transcripts', `${seq}-${agent}-${titleSlug}.md`)
    addFile({
      relativePath: rel,
      content: formatSessionMarkdown(result),
      kind: 'transcript',
      title: result.session.title || result.session.id,
    })
  })

  // 4. Recent terminal logs belonging to this workstream.
  const workstreamTerminals = terminalRecords()
    .filter((record) => record.workstreamId === project.id)
    .sort((a, b) => (a.lastActivityAt ?? a.startedAt).localeCompare(b.lastActivityAt ?? b.startedAt))
    .slice(-MAX_TERMINALS)

  workstreamTerminals.forEach((record, index) => {
    try {
      const replay = readTerminalLog(record.id, MAX_TERMINAL_BYTES)
      const cleaned = stripAnsi(replay.data).trim()
      if (!cleaned) return
      const seq = String(index + 1).padStart(2, '0')
      const rel = uniqueRelativePath(usedRelPaths, 'transcripts', `terminal-${seq}-${safeFileName(record.kind, 'term')}.md`)
      const content = [
        `# Terminal log: ${record.title || record.kind}`,
        '',
        `- **Kind:** ${record.kind}`,
        `- **Status:** ${record.status}`,
        `- **Started:** ${record.startedAt}`,
        record.lastActivityAt ? `- **Last activity:** ${record.lastActivityAt}` : undefined,
        replay.truncated ? '- **Note:** Showing most recent terminal output tail.' : undefined,
        '',
        '```text',
        cleaned,
        '```',
        '',
      ].filter((line): line is string => line !== undefined).join('\n')
      addFile({
        relativePath: rel,
        content,
        kind: 'transcript',
        title: record.title || `${record.kind} terminal`,
      })
    } catch {
      // Ignore unreadable terminal logs.
    }
  })

  const hostname = os.hostname().trim() || 'source-host'
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    sourceHost: hostname,
    workstream: {
      id: project.id,
      name: project.name,
      sourceRepoRoot: project.repoRoot,
      branch: project.branch,
      gitRemote: sanitizeGitRemoteUrl(gitRemoteRaw),
      gitHead: gitHeadRaw?.trim() || undefined,
      firstStartedAt: project.firstStartedAt,
      lastUpdatedAt: project.lastUpdatedAt,
      sessionCount: project.sessionCount,
    },
    state: statePayload,
    document: hasAnyDocumentContent(doc.sections) ? doc.sections : undefined,
    scratchpad: uiState.scratchpadByWorkstream[project.id] || undefined,
    statusNote: uiState.statusNotesByWorkstream[project.id] || undefined,
    pinned: uiState.pinnedWorkstreamIds.includes(project.id) || undefined,
    readingFiles: mappedReadingFiles.length ? [...new Set(mappedReadingFiles)] : undefined,
    investigations: investigationsResult.items
      .filter((item) => !item.childWorkstreamId)
      .map((item) => ({ title: item.title, question: item.question, createdAt: item.createdAt })),
    ...await exportDirectoryFindings(project),
    files,
  }
}

async function loadHandoffStore(): Promise<HandoffStoreFile> {
  if (memory) return memory
  if (loadPromise) return loadPromise
  loadPromise = (async () => {
    try {
      const parsed = JSON.parse(await readFile(HANDOFFS_FILE, 'utf8')) as Partial<HandoffStoreFile>
      const entries: Record<string, WorkstreamHandoffRecord> = {}
      if (parsed.entries && typeof parsed.entries === 'object') {
        for (const [id, raw] of Object.entries(parsed.entries)) {
          if (!raw || typeof raw !== 'object') continue
          if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue
          const record = raw as Partial<WorkstreamHandoffRecord>
          if (
            typeof record.workstreamId === 'string'
            && typeof record.targetRepoRoot === 'string'
            && typeof record.handoffDir === 'string'
            && typeof record.name === 'string'
          ) {
            entries[id] = record as WorkstreamHandoffRecord
          }
        }
      }
      memory = { version: 1, entries }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        memory = { version: 1, entries: {} }
      } else if (error instanceof SyntaxError) {
        console.error(`[gogoagent/sidecar] corrupt ${HANDOFFS_FILE}; backing up`)
        await copyFile(HANDOFFS_FILE, `${HANDOFFS_FILE}.corrupt.${Date.now()}`).catch(() => undefined)
        memory = { version: 1, entries: {} }
      } else {
        throw error
      }
    }
    return memory
  })().finally(() => {
    loadPromise = null
  })
  return loadPromise
}

async function persistHandoffStore() {
  if (!memory) return
  const payload = JSON.stringify(memory, null, 2)
  const operation = persistQueue.then(async () => {
    await mkdir(STATE_DIR, { recursive: true, mode: 0o700 })
    const tmp = `${HANDOFFS_FILE}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, HANDOFFS_FILE)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
  })
  persistQueue = operation.catch(() => undefined)
  await operation
}

function renderHandoffIndexMarkdown(args: {
  bundle: WorkstreamHandoffBundle
  targetRepoRoot: string
  handoffDir: string
  writtenFiles: Array<{ relativePath: string; kind: WorkstreamHandoffFile['kind']; title?: string }>
}): string {
  const { bundle, targetRepoRoot, handoffDir, writtenFiles } = args
  const docs = writtenFiles.filter((file) => file.kind === 'doc')
  const transcripts = writtenFiles.filter((file) => file.kind === 'transcript')
  const patch = writtenFiles.find((file) => file.kind === 'patch')
  const lines: string[] = [
    `# Workstream Handoff: ${bundle.workstream.name}`,
    '',
    `- **Copied from:** \`${bundle.sourceHost}\` (${bundle.exportedAt})`,
    `- **Source repo:** \`${bundle.workstream.sourceRepoRoot}\``,
    `- **Target repo:** \`${targetRepoRoot}\``,
    bundle.workstream.branch ? `- **Branch:** \`${bundle.workstream.branch}\`` : '',
    bundle.workstream.gitHead ? `- **Commit:** \`${bundle.workstream.gitHead}\`` : '',
    bundle.workstream.gitRemote ? `- **Git remote:** \`${bundle.workstream.gitRemote}\`` : '',
    `- **Handoff folder:** \`${handoffDir}\``,
    '',
    '> **For an AI agent picking up this workstream:** Inspect this file, the linked docs in `docs/`, and the previous transcripts in `transcripts/` as needed before making edits.',
    '',
  ].filter((line) => line !== undefined)

  if (bundle.state) {
    const stateLines = [
      bundle.state.goal ? `- **Goal:** ${bundle.state.goal}` : '',
      bundle.state.currentState ? `- **Current state:** ${bundle.state.currentState}` : '',
      bundle.state.blocker ? `- **Blocker:** ${bundle.state.blocker}` : '',
      bundle.state.nextAction ? `- **Next action:** ${bundle.state.nextAction}` : '',
      bundle.state.lastVerification ? `- **Last verification:** ${bundle.state.lastVerification}` : '',
    ].filter(Boolean)
    if (stateLines.length) {
      lines.push('## Saved Workstream State', '', ...stateLines, '')
    }
  }

  if (bundle.document && hasAnyDocumentContent(bundle.document)) {
    lines.push('## Working Document', '')
    const sectionOrder: Array<[keyof WorkstreamDocumentSections, string]> = [
      ['overview', 'Overview'],
      ['currentStatus', 'Current status'],
      ['findings', 'Findings'],
      ['decisions', 'Decisions'],
      ['openQuestions', 'Open questions'],
      ['nextSteps', 'Next steps'],
    ]
    for (const [key, heading] of sectionOrder) {
      const value = bundle.document[key]?.trim()
      if (!value) continue
      lines.push(`### ${heading}`, '', value, '')
    }
  }

  if (bundle.scratchpad?.trim()) {
    lines.push('## Scratchpad Notes', '', bundle.scratchpad.trim(), '')
  }

  if (Array.isArray(bundle.directoryFindings) && bundle.directoryFindings.length > 0) {
    lines.push(
      '## Shared Directory Findings',
      '',
      ...bundle.directoryFindings
        .filter((f) => f && typeof f.text === 'string' && f.text.trim())
        .map((f) => `- ${f.text.trim()}${f.evidence?.trim() ? ` (${f.evidence.trim()})` : ''}`),
      '',
    )
  }

  if (patch) {
    const patchFullPath = path.join(handoffDir, patch.relativePath)
    lines.push(
      '## Uncommitted Changes Patch',
      '',
      `An uncommitted diff from \`${bundle.sourceHost}\` was saved at \`${patchFullPath}\` (not auto-applied).`,
      '',
      'To review or apply inside the target repo:',
      '',
      '```bash',
      `git apply --stat "${patchFullPath}"`,
      `git apply "${patchFullPath}"`,
      '```',
      '',
    )
  }

  if (docs.length) {
    lines.push('## Copied Docs', '')
    for (const doc of docs) {
      lines.push(`- [${doc.title || path.basename(doc.relativePath)}](./${doc.relativePath}) — \`${path.join(handoffDir, doc.relativePath)}\``)
    }
    lines.push('')
  }

  if (transcripts.length) {
    lines.push('## Previous Transcripts & Terminal Logs', '')
    for (const transcript of transcripts) {
      lines.push(`- [${transcript.title || path.basename(transcript.relativePath)}](./${transcript.relativePath}) — \`${path.join(handoffDir, transcript.relativePath)}\``)
    }
    lines.push('')
  }

  return lines.join('\n')
}

export async function importWorkstreamHandoffBundle(args: {
  bundle: WorkstreamHandoffBundle
  targetRepoRoot: string
  projectIdForRoot: (root: string) => string
}): Promise<WorkstreamHandoffImportResult> {
  const { bundle } = args
  if (!bundle || bundle.version !== 1 || !bundle.workstream?.id || !bundle.workstream?.name) {
    throw new Error('Invalid workstream handoff bundle.')
  }
  const expandedTarget = expandHomePath(args.targetRepoRoot)
  if (!expandedTarget || expandedTarget.includes('\0')) {
    throw new Error('Target repository directory is required.')
  }
  let resolvedTargetRoot: string
  try {
    resolvedTargetRoot = await realpath(expandedTarget)
    const targetInfo = await stat(resolvedTargetRoot)
    if (!targetInfo.isDirectory()) throw new Error('Target path is not a directory.')
  } catch (error) {
    throw new Error(`Target repository directory does not exist on this host: ${expandedTarget} (${error instanceof Error ? error.message : String(error)})`)
  }

  const workstreamId = stableId(
    'ws-handoff',
    `${bundle.sourceHost || 'remote'}:${bundle.workstream.id}:${resolvedTargetRoot}`,
  )
  const importedName = clampTitle(bundle.workstream.name.trim(), 80)
  // Validate and import directory findings before mutating handoff files or
  // workstream state so corrupt stores or finding limits reject cleanly.
  const directoryFindings = await importDirectoryFindings(resolvedTargetRoot, workstreamId, importedName, bundle)
  const handoffDir = path.join(HANDOFFS_ROOT, workstreamId)
  await mkdir(handoffDir, { recursive: true, mode: 0o700 })
  await mkdir(path.join(handoffDir, 'docs'), { recursive: true, mode: 0o700 })
  await mkdir(path.join(handoffDir, 'transcripts'), { recursive: true, mode: 0o700 })

  const writtenFiles: Array<{ relativePath: string; kind: WorkstreamHandoffFile['kind']; title?: string }> = []
  let writtenBytes = 0
  const incomingFiles = Array.isArray(bundle.files) ? bundle.files.slice(0, MAX_IMPORT_FILES) : []
  for (const file of incomingFiles) {
    if (!file || typeof file.relativePath !== 'string' || typeof file.content !== 'string') continue
    const safeRel = sanitizeIncomingRelativePath(file.relativePath)
    if (!safeRel) continue
    const bytes = Buffer.byteLength(file.content, 'utf8')
    if (writtenBytes + bytes > MAX_TOTAL_CONTENT_BYTES) continue
    const destination = path.resolve(handoffDir, safeRel)
    if (!destination.startsWith(`${handoffDir}${path.sep}`)) continue
    await writeFile(destination, file.content, { encoding: 'utf8', mode: 0o600 })
    writtenBytes += bytes
    writtenFiles.push({
      relativePath: safeRel,
      kind: file.kind === 'doc' || file.kind === 'patch' ? file.kind : 'transcript',
      title: typeof file.title === 'string' ? file.title.slice(0, 140) : undefined,
    })
  }

  const handoffIndexPath = path.join(handoffDir, 'HANDOFF.md')
  await setProjectTitle(workstreamId, importedName)

  if (bundle.state) {
    await setWorkstreamState(workstreamId, {
      goal: bundle.state.goal,
      currentState: bundle.state.currentState,
      blocker: bundle.state.blocker,
      nextAction: bundle.state.nextAction,
      lastVerification: bundle.state.lastVerification,
    })
  }

  if (bundle.document && hasAnyDocumentContent(bundle.document)) {
    const existingDoc = await getWorkstreamDocument(workstreamId)
    await saveWorkstreamDocument(
      workstreamId,
      existingDoc.revision,
      bundle.document,
      existingDoc.sourceSessionIds,
      bundle.exportedAt,
    )
  }

  // Hydrate workspace UI state (scratchpad, status note, pin, reading files).
  const currentUi = await getWorkspaceUiState()
  const nextReadingFiles: string[] = [handoffIndexPath]
  for (const docFile of writtenFiles.filter((file) => file.kind === 'doc' || file.kind === 'patch')) {
    nextReadingFiles.push(path.join(handoffDir, docFile.relativePath))
  }
  for (const rawEntry of bundle.readingFiles ?? []) {
    if (typeof rawEntry !== 'string' || !rawEntry.trim()) continue
    if (rawEntry.startsWith('handoff:')) {
      const safeRel = sanitizeIncomingRelativePath(rawEntry.slice('handoff:'.length))
      if (safeRel) nextReadingFiles.push(path.join(handoffDir, safeRel))
    } else if (!path.isAbsolute(rawEntry)) {
      nextReadingFiles.push(rawEntry)
    }
  }
  const dedupedReadingFiles = [...new Set(nextReadingFiles)].slice(0, 40)

  const nextPins = bundle.pinned
    ? [...new Set([workstreamId, ...currentUi.pinnedWorkstreamIds])]
    : undefined

  await patchWorkspaceUiState({
    pinnedWorkstreamIds: nextPins,
    scratchpad: bundle.scratchpad ? { workstreamId, text: bundle.scratchpad } : undefined,
    statusNote: bundle.statusNote ? { workstreamId, note: bundle.statusNote } : undefined,
    readingFiles: { workstreamId, paths: dedupedReadingFiles },
  })

  if (Array.isArray(bundle.investigations) && bundle.investigations.length > 0) {
    const existingInv = await listInvestigations(workstreamId)
    const seenKeys = new Set(existingInv.items.map((item) => `${item.title}\0${item.question}`))
    for (const inv of bundle.investigations.slice(0, 20)) {
      if (!inv || typeof inv.title !== 'string' || typeof inv.question !== 'string') continue
      const key = `${inv.title.trim()}\0${inv.question.trim()}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      await addInvestigation(workstreamId, inv.title, inv.question)
    }
  }

  // Use the effective destination copy so a retry or local correction cannot
  // leave a contradictory version in the handoff document.
  const indexMarkdown = renderHandoffIndexMarkdown({
    bundle: { ...bundle, directoryFindings },
    targetRepoRoot: resolvedTargetRoot,
    handoffDir,
    writtenFiles,
  })
  await writeFile(handoffIndexPath, indexMarkdown, { encoding: 'utf8', mode: 0o600 })

  const now = new Date().toISOString()
  const hasUncommittedPatch = writtenFiles.some((file) => file.relativePath === 'uncommitted.patch')
  const record: WorkstreamHandoffRecord = {
    workstreamId,
    sourceWorkstreamId: bundle.workstream.id,
    sourceHost: bundle.sourceHost || 'remote',
    sourceRepoRoot: bundle.workstream.sourceRepoRoot,
    targetRepoRoot: resolvedTargetRoot,
    name: importedName,
    branch: bundle.workstream.branch,
    gitRemote: bundle.workstream.gitRemote,
    gitHead: bundle.workstream.gitHead,
    handoffDir,
    handoffIndexPath,
    hasUncommittedPatch,
    exportedAt: bundle.exportedAt || now,
    importedAt: now,
    firstStartedAt: bundle.workstream.firstStartedAt || now,
    lastUpdatedAt: now,
    sessionCount: bundle.workstream.sessionCount ?? 0,
  }
  const store = await loadHandoffStore()
  store.entries[workstreamId] = record
  await persistHandoffStore()

  // Keep projectIdForRoot referenced so callers can ensure consistent repoId derivation.
  void args.projectIdForRoot(resolvedTargetRoot)

  return {
    workstreamId,
    handoffDir,
    handoffIndexPath,
    targetRepoRoot: resolvedTargetRoot,
    filesWritten: writtenFiles.length + 1, // +1 for HANDOFF.md
    hasUncommittedPatch,
    name: importedName,
  }
}

export async function getHandoffRecord(workstreamId: string): Promise<WorkstreamHandoffRecord | undefined> {
  const store = await loadHandoffStore()
  const record = store.entries[workstreamId]
  return record ? { ...record } : undefined
}

export async function applyHandoffWorkstreams(
  snapshot: SidecarSnapshot,
  projectIdForRoot: (root: string) => string,
): Promise<void> {
  const store = await loadHandoffStore()
  const workstreamById = new Map(snapshot.workstreams.map((workstream) => [workstream.id, workstream]))
  for (const record of Object.values(store.entries)) {
    const existing = workstreamById.get(record.workstreamId)
    if (existing) {
      existing.handoffDir = record.handoffDir
      existing.handoffSourceHost = record.sourceHost
      existing.handoffImportedAt = record.importedAt
      existing.handoffHasPatch = record.hasUncommittedPatch || undefined
      if (record.importedAt.localeCompare(existing.lastUpdatedAt) > 0) {
        existing.lastUpdatedAt = record.importedAt
      }
      continue
    }
    const workstream: Project = {
      id: record.workstreamId,
      name: record.name,
      nameSource: 'manual',
      repoRoot: record.targetRepoRoot,
      repoId: projectIdForRoot(record.targetRepoRoot),
      branch: record.branch,
      sessionIds: [],
      firstStartedAt: record.firstStartedAt,
      lastUpdatedAt: record.importedAt,
      sessionCount: 0,
      keptLessonCount: 0,
      touchedPathCount: 0,
      handoffDir: record.handoffDir,
      handoffSourceHost: record.sourceHost,
      handoffImportedAt: record.importedAt,
      handoffHasPatch: record.hasUncommittedPatch || undefined,
    }
    snapshot.workstreams.push(workstream)
    workstreamById.set(workstream.id, workstream)
  }
  snapshot.workstreams.sort((a, b) => b.lastUpdatedAt.localeCompare(a.lastUpdatedAt))
}
