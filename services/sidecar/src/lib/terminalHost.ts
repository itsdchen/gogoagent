import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import * as pty from 'node-pty'
import type { TerminalContextStatus } from '@gogoagent/shared'
import { canonicalDirectory } from './directoryFindings.js'
import { compactHomePath, launchPromptKey } from './utils.js'

export type TerminalKind = 'shell' | 'claude' | 'codex' | 'agy'
type TerminalStatus = 'running' | 'exited'

export interface TerminalSessionRecord {
  id: string
  kind: TerminalKind
  title: string
  cwd: string
  workstreamId?: string
  gitBranch?: string
  resumeSessionId?: string
  command: string
  status: TerminalStatus
  userInteracted?: boolean
  needsInput?: boolean
  bracketedPasteMode?: boolean
  contextStatus?: TerminalContextStatus
  altScreenMode?: boolean
  exitCode?: number
  startedAt: string
  lastActivityAt?: string
  endedAt?: string
  logPath?: string
  logBytes: number
  logError?: string
}

interface TerminalSession {
  record: TerminalSessionRecord
  ptyProcess: pty.IPty
  cols: number
  rows: number
  redrawBounceTimer?: ReturnType<typeof setTimeout>
  logStream?: fs.WriteStream
  metadataPath?: string
  promptKey?: string
  retainedSource?: boolean
  contextDraft?: string
  pasteTimer?: ReturnType<typeof setTimeout>
  closed?: boolean
  finalized?: boolean
  lastWriteBreadcrumbAt?: number
  lastActivityMetadataWriteAt?: number
  recentVisibleOutput?: string
  ansiModeTail?: string
}

export type TerminalEvent =
  | { type: 'created'; payload: TerminalSessionRecord }
  | { type: 'data'; payload: { id: string; data: string; logBytes?: number; lastActivityAt?: string; needsInput?: boolean; needsInputChanged?: boolean; contextStatus?: TerminalContextStatus } }
  | { type: 'exit'; payload: { id: string; record: TerminalSessionRecord } }
  | { type: 'closed'; payload: { id: string } }

export interface TerminalLogReplay {
  data: string
  bytes: number
  truncated: boolean
  logPath?: string
  logId?: string
  offset?: number
  nextOffset?: number
  incremental?: boolean
  reset?: boolean
}

export interface ReadTerminalLogOptions {
  offset?: number
  logId?: string
}

export interface CreateTerminalInput {
  kind?: TerminalKind
  cwd?: string
  title?: string
  workstreamId?: string
  gitBranch?: string
  resumeSessionId?: string
  readOnlyPlan?: boolean
  addDirs?: string[]
  initialPrompt?: string
  contextDraft?: string
  includesFindings?: boolean
  cols?: number
  rows?: number
  indexImmediately?: boolean
}

const terminalSessions = new Map<string, TerminalSession>()
const terminalListeners = new Set<(event: TerminalEvent) => void>()
const MAX_LOG_REPLAY_BYTES = 1024 * 1024
const ACTIVITY_METADATA_WRITE_INTERVAL_MS = 15_000
const NEEDS_INPUT_CONTEXT_CHARS = 6000

function emit(event: TerminalEvent) {
  for (const listener of [...terminalListeners]) {
    try {
      listener(event)
    } catch {
      // Isolate failing listeners so one broken subscriber never aborts PTY handling.
    }
  }
}

function clampTerminalDimension(value: number | undefined, fallback: number) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.min(500, Math.round(value)))
}

export function addTerminalEventListener(listener: (event: TerminalEvent) => void) {
  terminalListeners.add(listener)
  return () => terminalListeners.delete(listener)
}

function safeCwd(cwd: string | undefined) {
  if (!cwd) return os.homedir()
  if (fs.statSync(cwd).isDirectory()) return cwd
  throw new Error('The requested working directory is unavailable.')
}

function shellArgPosix(value: string) {
  if (/^[A-Za-z0-9._:-]+$/.test(value)) return value
  return `'${value.replace(/'/g, "'\\''")}'`
}

function shellArgFish(value: string) {
  if (/^[A-Za-z0-9._:-]+$/.test(value)) return value
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function isPosixShellName(shellName: string) {
  return /^(?:bash|zsh|sh|dash|ksh|ash)$/.test(shellName)
}

const KNOWN_NON_POSIX_FALLBACK_SHELLS = new Set(['csh', 'tcsh', 'nu', 'elvish', 'pwsh', 'powershell'])

function resolveAgentShell(userShell: string) {
  const shellName = path.basename(userShell)
  if (shellName === 'fish') {
    return { shell: userShell, shellName, quoteArg: shellArgFish }
  }
  if (KNOWN_NON_POSIX_FALLBACK_SHELLS.has(shellName)) {
    const fallback = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh'
    return { shell: fallback, shellName: path.basename(fallback), quoteArg: shellArgPosix }
  }
  return { shell: userShell, shellName, quoteArg: shellArgPosix }
}

// Check the login shell used by makeTerminalCommand. Its PATH can differ
// from the sidecar's, especially on macOS and over SSH. Never start an agent.
export async function availableTerminalAgents() {
  const { shell, shellName } = resolveAgentShell(process.env.SHELL || '/bin/bash')
  if (shellName !== 'fish' && !isPosixShellName(shellName)) return null
  const agents = ['claude', 'codex', 'agy'] as const
  const checks = agents.map(kind => {
    if (shellName === 'fish') return `type -q ${kind}; and echo gogoagent:${kind}`
    // command -v can also report non-executable files. Accept a shell
    // function (reported by name) or an executable file.
    return `
      agent_path=$(command -v ${kind}) || agent_path=''
      if [ "$agent_path" = ${kind} ] || { [ -f "$agent_path" ] && [ -x "$agent_path" ]; }; then
        echo gogoagent:${kind}
      fi`
  })
  // Ignore profile chatter and distinguish an incomplete probe from no installs.
  const script = ['echo', ...checks, 'echo gogoagent:done'].join('\n')
  try {
    const { stdout } = await promisify(execFile)(shell, ['-lc', script], {
      cwd: os.homedir(), timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    })
    const lines = new Set(stdout.split(/\r?\n/))
    return lines.has('gogoagent:done') ? agents.filter(kind => lines.has(`gogoagent:${kind}`)) : null
  } catch {
    return null
  }
}

function sanitizeHeaderField(value: string) {
  return value.replace(/[\x00-\x1f\x7f\x80-\x9f]+/g, ' ').trim()
}

export function makeTerminalCommand(kind: TerminalKind, input: CreateTerminalInput) {
  const userShell = process.env.SHELL || '/bin/bash'
  const userShellName = path.basename(userShell)
  if (kind === 'shell') {
    return { command: userShell, args: ['-l'], label: userShellName || 'shell', displayCommand: `${userShell} -l` }
  }
  const { shell, shellName, quoteArg } = resolveAgentShell(userShell)
  const disableFlowControl = isPosixShellName(shellName)
    ? 'stty -ixon 2>/dev/null || true; '
    : ''
  const rawResumeId = input.resumeSessionId?.trim()
  if (rawResumeId && (rawResumeId.startsWith('-') || /[\x00-\x1f\x7f]/.test(rawResumeId))) {
    throw new Error('Invalid resumeSessionId')
  }
  const resumeSessionId = rawResumeId || undefined
  const extraDirs = (input.addDirs ?? [])
    .map((dir) => dir.trim())
    .filter(Boolean)
    .map((dir) => `--add-dir ${quoteArg(dir)}`)
    .join(' ')
  const initialPrompt = !resumeSessionId ? input.initialPrompt?.trim() : undefined

  if (kind === 'claude') {
    const parts = ['claude']
    if (resumeSessionId) {
      parts.push('--resume', quoteArg(resumeSessionId))
    } else {
      if (input.readOnlyPlan) parts.push('--permission-mode', 'plan')
      if (extraDirs) parts.push(extraDirs)
    }
    const displayBase = parts.join(' ')
    if (initialPrompt) parts.push('--', quoteArg(initialPrompt))
    const commandLine = parts.join(' ')
    return {
      command: shell,
      args: ['-lc', `${disableFlowControl}${commandLine}`],
      label: 'claude',
      displayCommand: `${shell} -lc ${disableFlowControl}${displayBase}${initialPrompt ? ' [initial prompt]' : ''}`,
    }
  }
  if (kind === 'agy') {
    const parts = ['agy']
    if (resumeSessionId) {
      parts.push('--conversation', quoteArg(resumeSessionId))
    } else {
      if (input.readOnlyPlan) parts.push('--mode', 'plan')
      if (extraDirs) parts.push(extraDirs)
    }
    const displayBase = parts.join(' ')
    if (initialPrompt) parts.push('-i', quoteArg(initialPrompt))
    const commandLine = parts.join(' ')
    return {
      command: shell,
      args: ['-lc', `${disableFlowControl}${commandLine}`],
      label: 'agy',
      displayCommand: `${shell} -lc ${disableFlowControl}${displayBase}${initialPrompt ? ' -i [initial prompt]' : ''}`,
    }
  }
  const parts = ['codex']
  if (resumeSessionId) {
    parts.push('resume', quoteArg(resumeSessionId))
  } else {
    if (input.readOnlyPlan) parts.push('-s', 'read-only')
    if (extraDirs) parts.push(extraDirs)
  }
  const displayBase = parts.join(' ')
  if (initialPrompt) parts.push('--', quoteArg(initialPrompt))
  const commandLine = parts.join(' ')
  return {
    command: shell,
    args: ['-lc', `${disableFlowControl}${commandLine}`],
    label: 'codex',
    displayCommand: `${shell} -lc ${disableFlowControl}${displayBase}${initialPrompt ? ' [initial prompt]' : ''}`,
  }
}

function terminalLogRoot() {
  const root = process.env.GOGOAGENT_TERMINAL_LOG_DIR ?? path.join(os.homedir(), '.gogoagent', 'terminal-logs')
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  return root
}

function slugPart(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'terminal'
}

function makeTerminalLogPath(record: TerminalSessionRecord) {
  const stamp = record.startedAt.replace(/[:.]/g, '-')
  return path.join(terminalLogRoot(), `${stamp}-${record.kind}-${slugPart(record.title)}-${record.id}.ansi.log`)
}

function makeTerminalMetadataPath(record: TerminalSessionRecord) {
  const stamp = record.startedAt.replace(/[:.]/g, '-')
  return path.join(terminalLogRoot(), `${stamp}-${record.kind}-${slugPart(record.title)}-${record.id}.json`)
}

function writeTerminalMetadata(session: TerminalSession) {
  if (!session.metadataPath) return
  try {
    const metadata = { version: 1, ...session.record, promptKey: session.promptKey, retainedSource: session.retainedSource }
    fs.writeFileSync(session.metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 })
  } catch (error) {
    session.record.logError = error instanceof Error ? error.message : String(error)
  }
}

function terminalBreadcrumbPath() {
  return path.join(terminalLogRoot(), 'terminal-events.jsonl')
}

function recordTerminalBreadcrumb(
  record: TerminalSessionRecord,
  action: string,
  detail: Record<string, unknown> = {},
) {
  try {
    fs.appendFileSync(terminalBreadcrumbPath(), `${JSON.stringify({
      ts: new Date().toISOString(),
      action,
      id: record.id,
      kind: record.kind,
      title: record.title,
      cwd: record.cwd,
      workstreamId: record.workstreamId,
      status: record.status,
      ...detail,
    })}\n`, { mode: 0o600 })
  } catch (error) {
    record.logError = error instanceof Error ? error.message : String(error)
  }
}

function appendTerminalLog(session: TerminalSession, data: string) {
  if (!session.logStream) return
  session.record.logBytes += Buffer.byteLength(data)
  session.logStream.write(data)
}

function markTerminalActivity(session: TerminalSession, persist = false) {
  const nowMs = Date.now()
  const now = new Date(nowMs).toISOString()
  session.record.lastActivityAt = now

  if (
    persist ||
    nowMs - (session.lastActivityMetadataWriteAt ?? 0) >= ACTIVITY_METADATA_WRITE_INTERVAL_MS
  ) {
    session.lastActivityMetadataWriteAt = nowMs
    writeTerminalMetadata(session)
  }

  return now
}

function startTerminalLog(session: TerminalSession) {
  const { record } = session
  try {
    record.logPath = makeTerminalLogPath(record)
    const stream = fs.createWriteStream(record.logPath, { flags: 'a', mode: 0o600 })
    stream.on('error', (error) => {
      record.logError = error.message
      if (session.logStream === stream) {
        session.logStream = undefined
      }
      stream.destroy()
    })
    return stream
  } catch (error) {
    record.logError = (error as Error).message
    return undefined
  }
}

function terminalLogHeader(record: TerminalSessionRecord) {
  return [
    '\x1b[90mgogoagent terminal log\x1b[0m\r\n',
    `title: ${sanitizeHeaderField(record.title)}\r\n`,
    `kind: ${record.kind}\r\n`,
    `cwd: ${sanitizeHeaderField(compactHomePath(record.cwd, os.homedir()))}\r\n`,
    `command: ${sanitizeHeaderField(record.command)}\r\n`,
    `started: ${record.startedAt}\r\n`,
    '\r\n',
  ].join('')
}

function terminalLogFooter(record: TerminalSessionRecord) {
  return `\r\n\x1b[90m[process exited with code ${record.exitCode ?? 'unknown'} at ${record.endedAt ?? new Date().toISOString()}]\x1b[0m\r\n`
}

function hasMeaningfulUserInput(data: string) {
  if (!data) return false
  if (data.includes('\r') || data.includes('\n')) return true
  const withoutAnsiControls = data
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
  return /[^\x00-\x1f\x7f]/.test(withoutAnsiControls)
}

function submitsUserInput(data: string) {
  return data.includes('\r') || data.includes('\n')
}

function terminalInputBreadcrumbDetail(data: string) {
  return {
    bytes: Buffer.byteLength(data),
    meaningful: hasMeaningfulUserInput(data),
    submitted: submitsUserInput(data),
    escape: data.includes('\x1b'),
    ctrlC: data.includes('\x03'),
    ctrlD: data.includes('\x04'),
  }
}

function visibleTerminalText(data: string) {
  return data
    .replace(/\x1b\]0;([^\x07\x1b]*(?:\x1b(?!\\)[^\x07\x1b]*)*)(?:\x07|\x1b\\)/g, '\n$1\n')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '\n')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[PX^_].*?\x1b\\/gs, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n+/g, '\n')
    .trim()
}

export function appendNeedsInputContext(previous: string | undefined, data: string) {
  const visible = visibleTerminalText(data)
  if (!visible) return previous ?? ''
  return `${previous ?? ''}\n${visible}`.slice(-NEEDS_INPUT_CONTEXT_CHARS)
}

function textSignalsAwaitingInput(compact: string) {
  return /\b(?:awaiting|waiting for|needs) (?:user )?input\b/i.test(compact)
    || /\binput required\b/i.test(compact)
    || /\bapproval required\b/i.test(compact)
    || /\bpress (?:enter|y|n)\b/i.test(compact)
    || /\benter to select\b/i.test(compact)
    || /\btab\/arrow keys? to navigate\b/i.test(compact)
    || /\btab to amend\b/i.test(compact)
    || /\bctrl\+e to explain\b/i.test(compact)
    || /\bselect (?:one|an option)\b/i.test(compact)
    || /\bchoose (?:one|an option|a number)\b/i.test(compact)
    || /\b1\.\s*yes\b.*\b2\.\s*no\b/i.test(compact)
    || /\bi need from you\b/i.test(compact)
    || /\bplease (?:confirm|provide|choose|select|approve)\b/i.test(compact)
    || /\bdo you want to\b/i.test(compact)
}

export function inferNeedsInput(
  record: Pick<TerminalSessionRecord, 'kind' | 'needsInput'>,
  data: string,
  recentVisibleOutput = '',
) {
  if (record.kind === 'shell') return record.needsInput ?? false

  const text = visibleTerminalText(data)
  if (!text) return record.needsInput ?? false

  const compact = text.replace(/\s+/g, ' ').trim()
  const recentCompact = recentVisibleOutput.replace(/\s+/g, ' ').trim()
  const isNonBlockingStatus = /\bno response requested\b/i.test(compact)
    || /\bno need to (?:check in|respond)\b/i.test(compact)
    || /\bi'?ll (?:ping|come back|let you know)\b/i.test(compact)
    || /\b(?:shells?|commands?|jobs?) still running\b/i.test(compact)
    || /\bbackground command\b/i.test(compact)
    || /\bwaiting on (?:the )?background\b/i.test(compact)
    || /\bwaiting on .* to complete\b/i.test(compact)
  const isWorking = /\besc to interrupt\b/i.test(compact)
    || /\b(?:thinking|tokens?)\b/i.test(compact)
    || /\b(?:shells?|commands?|jobs?) still running\b/i.test(compact)
    || /\b(?:canoodling|catapulting|embellishing|cooking|running|reading|writing|editing|searching)\u2026/i.test(compact)
  const isAwaitingInput = textSignalsAwaitingInput(compact)

  if (isNonBlockingStatus) return false
  if (isAwaitingInput) return true
  if (isWorking) return false
  if (textSignalsAwaitingInput(recentCompact)) return true
  return record.needsInput ?? false
}

function updateNeedsInput(session: TerminalSession, needsInput: boolean) {
  if ((session.record.needsInput ?? false) === needsInput) return false
  session.record.needsInput = needsInput || undefined
  writeTerminalMetadata(session)
  recordTerminalBreadcrumb(session.record, 'needs_input_changed', { needsInput })
  return true
}

function closeTerminalLog(session: TerminalSession) {
  if (!session.logStream) return
  session.logStream.end()
  session.logStream = undefined
}

function finalizeTerminalSession(session: TerminalSession, exitCode?: number, notify = true) {
  clearTimeout(session.pasteTimer)
  session.contextDraft = undefined
  if (session.record.contextStatus === 'waiting') session.record.contextStatus = 'skipped'
  if (session.redrawBounceTimer) {
    clearTimeout(session.redrawBounceTimer)
    session.redrawBounceTimer = undefined
  }
  if (!session.finalized) {
    session.finalized = true
    session.record.status = 'exited'
    session.record.needsInput = undefined
    if (exitCode !== undefined) session.record.exitCode = exitCode
    session.record.endedAt = session.record.endedAt ?? new Date().toISOString()
    appendTerminalLog(session, terminalLogFooter(session.record))
    recordTerminalBreadcrumb(session.record, 'exited', { exitCode: session.record.exitCode })
  }
  closeTerminalLog(session)
  writeTerminalMetadata(session)
  if (notify && !session.closed) emit({ type: 'exit', payload: { id: session.record.id, record: session.record } })
}

// Sharing is durable work, but it is not a keystroke or a native conversation.
export function retainDraftSource(workstreamId: string) {
  for (const session of terminalSessions.values()) {
    if (session.record.workstreamId !== workstreamId || session.closed || !session.metadataPath
      || session.record.logError || !session.record.logPath) continue
    session.retainedSource = true
    writeTerminalMetadata(session)
    if (!session.record.logError) return true
  }
  return false
}

export function terminalRecords() {
  return [...terminalSessions.values()].map((session) => session.record)
}

export function hasTerminal(id: string) {
  return terminalSessions.has(id)
}

function contextReady(session: TerminalSession) {
  const { record } = session
  return !session.closed && record.status === 'running' && record.kind !== 'shell'
    && record.bracketedPasteMode && !record.needsInput
}

function finishDraft(session: TerminalSession, status: 'pasted' | 'skipped') {
  clearTimeout(session.pasteTimer)
  session.contextDraft = undefined
  session.record.contextStatus = status
  emit({ type: 'data', payload: { id: session.record.id, data: '', contextStatus: status } })
}

function contextPayload(text: string) {
  return '\x1b[200~' + text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '') + '\n\n\x1b[201~'
}

// Keep the draft until a stable paste window, actual user input, or exit.
// Automatic paste must never count as a submitted task or advance an approval.
function scheduleDraft(session: TerminalSession) {
  if (!session.contextDraft) return
  if (!contextReady(session)) {
    clearTimeout(session.pasteTimer)
    session.pasteTimer = undefined
    return
  }
  if (session.pasteTimer) return
  session.pasteTimer = setTimeout(() => {
    session.pasteTimer = undefined
    if (!session.contextDraft || !contextReady(session)) return
    try {
      session.ptyProcess.write(contextPayload(session.contextDraft))
      finishDraft(session, 'pasted')
    } catch {
      finishDraft(session, 'skipped')
    }
  }, 300)
  session.pasteTimer.unref()
}

export function pasteReviewedContext(
  id: string,
  directory: string,
  text: string,
): 'ok' | 'directory_mismatch' | 'not_ready' {
  const session = terminalSessions.get(id)
  if (!session || !text.trim()) return 'not_ready'
  if (canonicalDirectory(session.record.cwd) !== canonicalDirectory(directory)) return 'directory_mismatch'
  if (!contextReady(session)) return 'not_ready'
  session.ptyProcess.write(contextPayload(text))
  finishDraft(session, 'pasted')
  return 'ok'
}

export function createTerminal(input: CreateTerminalInput) {
  const kind = input.kind ?? 'shell'
  const cwd = safeCwd(input.cwd)
  const { command, args, label, displayCommand } = makeTerminalCommand(kind, input)
  const now = new Date().toISOString()
  const id = `term-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const title = input.title?.trim() || `${label} · ${path.basename(cwd) || cwd}`
  const workstreamId = input.workstreamId ?? `terminal-workstream-${id}`

  const initialCols = clampTerminalDimension(input.cols, 100)
  const initialRows = clampTerminalDimension(input.rows, 28)
  const ptyProcess = pty.spawn(command, args, {
    name: 'xterm-256color',
    cwd,
    cols: initialCols,
    rows: initialRows,
    env: {
      ...process.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    },
  })

  const record: TerminalSessionRecord = {
    id,
    kind,
    title,
    cwd,
    workstreamId,
    gitBranch: input.gitBranch,
    resumeSessionId: kind === 'shell' ? undefined : input.resumeSessionId?.trim() || undefined,
    command: displayCommand,
    status: 'running',
    userInteracted: input.indexImmediately === true,
    startedAt: now,
    lastActivityAt: now,
    logBytes: 0,
  }

  const session: TerminalSession = { record, ptyProcess, cols: initialCols, rows: initialRows }
  if (kind !== 'shell' && input.contextDraft) {
    session.contextDraft = input.contextDraft
    record.contextStatus = 'waiting'
  } else if (input.initialPrompt && input.includesFindings) {
    record.contextStatus = 'sent'
  }
  if (input.initialPrompt && !input.readOnlyPlan && !input.resumeSessionId && (kind === 'codex' || kind === 'claude' || kind === 'agy')) {
    session.promptKey = launchPromptKey(input.initialPrompt)
  }
  session.logStream = startTerminalLog(session)
  session.metadataPath = makeTerminalMetadataPath(record)
  appendTerminalLog(session, terminalLogHeader(record))
  writeTerminalMetadata(session)
  recordTerminalBreadcrumb(record, 'created', {
    command: record.command,
    resumeSessionId: record.resumeSessionId,
  })
  terminalSessions.set(id, session)

  ptyProcess.onData((data) => {
    if (session.closed) return
    appendTerminalLog(session, data)
    const ansiScan = (session.ansiModeTail ?? '') + data
    session.ansiModeTail = ansiScan.slice(-16)
    const lastEnablePaste = ansiScan.lastIndexOf('\x1b[?2004h')
    const lastDisablePaste = ansiScan.lastIndexOf('\x1b[?2004l')
    if (lastEnablePaste !== -1 || lastDisablePaste !== -1) {
      record.bracketedPasteMode = lastEnablePaste > lastDisablePaste
    }
    const lastEnterAlt = Math.max(ansiScan.lastIndexOf('\x1b[?1049h'), ansiScan.lastIndexOf('\x1b[?1047h'), ansiScan.lastIndexOf('\x1b[?47h'))
    const lastExitAlt = Math.max(ansiScan.lastIndexOf('\x1b[?1049l'), ansiScan.lastIndexOf('\x1b[?1047l'), ansiScan.lastIndexOf('\x1b[?47l'))
    if (lastEnterAlt !== -1 || lastExitAlt !== -1) {
      record.altScreenMode = lastEnterAlt > lastExitAlt
    }
    const lastActivityAt = markTerminalActivity(session)
    session.recentVisibleOutput = appendNeedsInputContext(session.recentVisibleOutput, data)
    const needsInput = inferNeedsInput(record, data, session.recentVisibleOutput)
    const needsInputChanged = updateNeedsInput(session, needsInput)
    scheduleDraft(session)
    emit({ type: 'data', payload: { id, data, logBytes: record.logBytes, lastActivityAt, needsInput: record.needsInput ?? false, needsInputChanged } })
  })
  ptyProcess.onExit(({ exitCode }) => {
    finalizeTerminalSession(session, exitCode)
  })

  emit({ type: 'created', payload: record })
  return record
}

export function trimIncompleteTrailingUtf8(buffer: Buffer, end: number): number {
  if (end <= 0) return 0
  const minStart = Math.max(0, end - 3)
  for (let index = end - 1; index >= minStart; index -= 1) {
    const byte = buffer[index]
    if ((byte & 0x80) === 0) return end
    if ((byte & 0xc0) === 0x80) continue
    if (byte < 0xc2 || byte > 0xf4) return end
    const expectedLength = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2
    return end - index < expectedLength ? index : end
  }
  return end
}

export function readTerminalLog(
  id: string,
  maxBytes: number | undefined,
  options?: ReadTerminalLogOptions,
): TerminalLogReplay {
  const session = terminalSessions.get(id)
  if (!session?.record.logPath) {
    return {
      data: '',
      bytes: 0,
      truncated: false,
      offset: 0,
      nextOffset: 0,
      incremental: false,
      reset: options?.offset !== undefined,
    }
  }

  const replayBytes = Math.max(0, Math.min(maxBytes ?? MAX_LOG_REPLAY_BYTES, MAX_LOG_REPLAY_BYTES))
  const stat = fs.statSync(session.record.logPath)
  session.record.logBytes = stat.size
  const currentLogId = `${session.record.id}:${session.record.startedAt}:${stat.dev}:${stat.ino}`
  const requestedOffset = options?.offset
  const hasRequestedOffset = requestedOffset !== undefined
  const requestedLogId = options?.logId
  const holdBackPartialUtf8 = session.record.status === 'running'

  if (hasRequestedOffset) {
    const logIdMatches = !requestedLogId || requestedLogId === currentLogId
    const offsetValid = Number.isInteger(requestedOffset) && requestedOffset >= 0 && requestedOffset <= stat.size
    const deltaBytes = offsetValid ? stat.size - requestedOffset : Number.POSITIVE_INFINITY
    if (logIdMatches && offsetValid && deltaBytes <= replayBytes) {
      if (deltaBytes === 0) {
        return {
          data: '',
          bytes: stat.size,
          truncated: false,
          logPath: session.record.logPath,
          logId: currentLogId,
          offset: requestedOffset,
          nextOffset: requestedOffset,
          incremental: true,
          reset: false,
        }
      }
      const buffer = Buffer.alloc(deltaBytes)
      let bytesRead = 0
      const fd = fs.openSync(session.record.logPath, 'r')
      try {
        bytesRead = fs.readSync(fd, buffer, 0, deltaBytes, requestedOffset)
      } finally {
        fs.closeSync(fd)
      }
      const sliceEnd = holdBackPartialUtf8 ? trimIncompleteTrailingUtf8(buffer, bytesRead) : bytesRead
      return {
        data: buffer.subarray(0, sliceEnd).toString('utf8'),
        bytes: stat.size,
        truncated: false,
        logPath: session.record.logPath,
        logId: currentLogId,
        offset: requestedOffset,
        nextOffset: requestedOffset + sliceEnd,
        incremental: true,
        reset: false,
      }
    }
  }

  if (stat.size === 0 || replayBytes === 0) {
    return {
      data: '',
      bytes: stat.size,
      truncated: stat.size > 0,
      logPath: session.record.logPath,
      logId: currentLogId,
      offset: stat.size,
      nextOffset: stat.size,
      incremental: false,
      reset: hasRequestedOffset,
    }
  }

  const start = Math.max(0, stat.size - replayBytes)
  const length = stat.size - start
  const buffer = Buffer.alloc(length)
  let bytesRead = 0
  const fd = fs.openSync(session.record.logPath, 'r')
  try {
    bytesRead = fs.readSync(fd, buffer, 0, length, start)
  } finally {
    fs.closeSync(fd)
  }

  let sliceStart = 0
  if (start > 0) {
    while (sliceStart < bytesRead && (buffer[sliceStart] & 0xc0) === 0x80) sliceStart += 1
  }
  const sliceEnd = holdBackPartialUtf8
    ? Math.max(sliceStart, trimIncompleteTrailingUtf8(buffer, bytesRead))
    : bytesRead

  return {
    data: buffer.subarray(sliceStart, sliceEnd).toString('utf8'),
    bytes: stat.size,
    truncated: start > 0,
    logPath: session.record.logPath,
    logId: currentLogId,
    offset: start + sliceStart,
    nextOffset: start + sliceEnd,
    incremental: false,
    reset: hasRequestedOffset,
  }
}

export function writeTerminal(id: string, data: string) {
  const session = terminalSessions.get(id)
  if (!session || session.closed || session.record.status !== 'running') return false
  const inputDetail = terminalInputBreadcrumbDetail(data)
  if (session.contextDraft && (inputDetail.meaningful || inputDetail.ctrlC || inputDetail.ctrlD)) {
    finishDraft(session, 'skipped')
  }
  if (data) {
    markTerminalActivity(session, inputDetail.submitted || inputDetail.ctrlC || inputDetail.ctrlD)
  }
  const shouldBreadcrumbWrite = inputDetail.submitted
    || inputDetail.escape
    || inputDetail.ctrlC
    || inputDetail.ctrlD
    || (inputDetail.meaningful && Date.now() - (session.lastWriteBreadcrumbAt ?? 0) > 1000)
  if (shouldBreadcrumbWrite) {
    session.lastWriteBreadcrumbAt = Date.now()
    recordTerminalBreadcrumb(session.record, 'write', inputDetail)
  }
  let interactionRecorded = false
  if (!session.record.userInteracted && hasMeaningfulUserInput(data)) {
    session.record.userInteracted = true
    interactionRecorded = true
    writeTerminalMetadata(session)
  }
  const submitted = submitsUserInput(data)
  if (submitted) session.recentVisibleOutput = ''
  const needsInputChanged = submitted ? updateNeedsInput(session, false) : false
  session.ptyProcess.write(data)
  if (needsInputChanged) {
    emit({ type: 'data', payload: { id, data: '', logBytes: session.record.logBytes, needsInput: false, needsInputChanged: true } })
  }
  return interactionRecorded
}

export function resizeTerminal(id: string, cols: number, rows: number, options: { forceRedraw?: boolean } = {}) {
  const session = terminalSessions.get(id)
  if (!session || session.closed || session.record.status !== 'running') return
  const nextCols = clampTerminalDimension(cols, 100)
  const nextRows = clampTerminalDimension(rows, 28)
  if (session.redrawBounceTimer) {
    clearTimeout(session.redrawBounceTimer)
    session.redrawBounceTimer = undefined
  }
  if (options.forceRedraw && session.cols === nextCols && session.rows === nextRows) {
    const bounceCols = nextCols > 2 ? nextCols - 1 : nextCols + 1
    session.cols = bounceCols
    session.rows = nextRows
    session.ptyProcess.resize(bounceCols, nextRows)
    session.redrawBounceTimer = setTimeout(() => {
      session.redrawBounceTimer = undefined
      if (session.closed || session.record.status !== 'running') return
      session.cols = nextCols
      session.rows = nextRows
      try {
        session.ptyProcess.resize(nextCols, nextRows)
      } catch {
        // PTY may have exited between bounce ticks.
      }
    }, 24)
    session.redrawBounceTimer.unref()
    return
  }
  session.cols = nextCols
  session.rows = nextRows
  session.ptyProcess.resize(nextCols, nextRows)
}

export function killTerminal(id: string) {
  const session = terminalSessions.get(id)
  if (!session || session.record.status !== 'running') return
  recordTerminalBreadcrumb(session.record, 'kill_requested')
  try {
    session.ptyProcess.kill()
  } catch {
    // Process may already have exited.
  }
}

export function closeTerminal(id: string) {
  const session = terminalSessions.get(id)
  if (!session) return
  session.closed = true
  recordTerminalBreadcrumb(session.record, 'close_requested', { wasRunning: session.record.status === 'running' })
  if (session.record.status === 'running') {
    try {
      session.ptyProcess.kill()
    } catch {
      // Process may already have exited.
    }
  }
  finalizeTerminalSession(session, undefined, false)
  terminalSessions.delete(id)
  emit({ type: 'closed', payload: { id } })
}

export function shutdownAllTerminals() {
  for (const [id, session] of [...terminalSessions.entries()]) {
    session.closed = true
    if (session.record.status === 'running') {
      try {
        session.ptyProcess.kill()
      } catch {
        // Process may already have exited.
      }
    }
    finalizeTerminalSession(session, undefined, false)
    terminalSessions.delete(id)
  }
}
