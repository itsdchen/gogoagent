import { contextBridge, ipcRenderer } from 'electron'
import { readFileSync } from 'node:fs'
import { Agent as HttpAgent, get as httpGet, request as httpRequest } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import QRCode from 'qrcode'
import type { LocalEditor, LocalEditorOption } from './localEditors.js'
import type { ProjectMovePreview, ProjectMoveProgress, ProjectMoveRequest, ProjectMoveResult } from '@gogoagent/shared'
import type { AgentHarnessKind, AttentionItem, AutoDocumentSettings, CrossCheckDossierPreview, CrossCheckFindingsReport, DebugState, HealthResponse, HostSessionInfo, LinkedInvestigation, MessageSearchResponse, RemoteHostProfile, RepositoryState, SessionDetail, SidecarSnapshot, SupervisorHudDeepCheckState, TerminalDecision, TerminalDecisionReceipt, WorkstreamChatResponse, WorkstreamDocument, WorkstreamDocumentSections, WorkstreamFileSearchResponse, WorkstreamHandoffImportResult, WorkstreamImageFile, WorkstreamOverviewExcerpts, WorkstreamReadableFile, WorkstreamState, WorkstreamSupervisorHudState, WorkstreamReaderFile, WorkstreamTextFile, WorkspaceUiState, WorkspaceUiStatePatch } from '@gogoagent/shared'

type PreloadReaderFile =
  | WorkstreamTextFile
  | WorkstreamImageFile
  | (Omit<WorkstreamImageFile, 'base64'> & { bytes: Uint8Array })

type TerminalKind = 'shell' | 'claude' | 'codex' | 'agy'

interface TerminalSessionRecord {
  id: string
  kind: TerminalKind
  title: string
  cwd: string
  workstreamId?: string
  gitBranch?: string
  resumeSessionId?: string
  command: string
  status: 'running' | 'exited'
  userInteracted?: boolean
  needsInput?: boolean
  bracketedPasteMode?: boolean
  contextStatus?: import('@gogoagent/shared').TerminalContextStatus
  exitCode?: number
  startedAt: string
  lastActivityAt?: string
  endedAt?: string
  logPath?: string
  logBytes: number
  logError?: string
}

interface TerminalLogReplay {
  data: string
  bytes: number
  truncated: boolean
  logPath?: string
}

type TerminalDataPayload = { id: string; data: string; logBytes?: number; lastActivityAt?: string; needsInput?: boolean; needsInputChanged?: boolean; contextStatus?: import('@gogoagent/shared').TerminalContextStatus }
type TerminalExitPayload = { id: string; record: TerminalSessionRecord }
type TerminalClosedPayload = { id: string }

interface MobileGatewayStatus {
  running: boolean
  pairingCode?: string
  pairingTokenExpiresAt?: string
  pairedDevices?: number
  connections: Array<{ url: string; label: string; pairingUrl: string; qrDataUrl: string }>
  error?: string
}

interface MobileGatewayControl {
  running: boolean
  pairingCode?: string
  pairingToken?: string
  pairingTokenExpiresAt?: string
  pairedDevices?: number
  connections: Array<{ url: string; label: string }>
  error?: string
}

const port = Number(process.env.GOGOAGENT_PORT ?? 43111)
const baseUrl = `http://127.0.0.1:${port}`
const sidecarHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: 16 })
const SELECT_DIRECTORY_CHANNEL = 'gogoagent:select-directory'
const HOSTS_LIST_CHANNEL = 'gogoagent:hosts:list'
const HOSTS_SAVE_CHANNEL = 'gogoagent:hosts:save'
const HOSTS_REMOVE_CHANNEL = 'gogoagent:hosts:remove'
const HOSTS_OPEN_CHANNEL = 'gogoagent:hosts:open'
const HOSTS_SEND_WORKSTREAM_CHANNEL = 'gogoagent:hosts:send-workstream'
const SANDBOX_FRAME_CHANNEL = 'gogoagent:frames:register-sandboxed-html'
const authTokenPath = process.env.GOGOAGENT_AUTH_TOKEN_FILE
  ?? path.join(os.homedir(), '.gogoagent', `sidecar-${port}.token`)
function readAuthToken() {
  const token = readFileSync(authTokenPath, 'utf8').trim()
  if (!token) throw new Error(`gogoagent sidecar authentication token is empty: ${authTokenPath}`)
  return token
}

let authToken = ''
try {
  authToken = readAuthToken()
} catch {
  // Sidecar may still be starting; requestJson and ensureTerminalEvents will load it lazily.
}
let terminalEventsConnected = false
let terminalEventsConnectionId = 0
let terminalEventsReconnectTimer: ReturnType<typeof setTimeout> | null = null
let terminalEventsRequest: ReturnType<typeof httpGet> | null = null
const terminalCreatedCallbacks = new Set<(record: TerminalSessionRecord) => void>()
const terminalDataCallbacks = new Set<(payload: TerminalDataPayload) => void>()
const terminalExitCallbacks = new Set<(payload: TerminalExitPayload) => void>()
const terminalClosedCallbacks = new Set<(payload: TerminalClosedPayload) => void>()

interface SidecarRequestInit {
  method?: 'GET' | 'POST' | 'PATCH'
  body?: unknown
}

interface SidecarRawResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

function sendSidecarRequest(
  path: string,
  method: 'GET' | 'POST' | 'PATCH',
  token: string,
  payload?: string,
): Promise<SidecarRawResponse> {
  return new Promise((resolve, reject) => {
    const bodyBuffer = payload === undefined ? undefined : Buffer.from(payload, 'utf8')
    const req = httpRequest({
      agent: sidecarHttpAgent,
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(bodyBuffer === undefined ? {} : {
          'content-type': 'application/json',
          'content-length': String(bodyBuffer.length),
        }),
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      })
      res.once('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        })
      })
      res.once('error', reject)
    })
    req.once('error', reject)
    if (bodyBuffer !== undefined) req.write(bodyBuffer)
    req.end()
  })
}

async function requestSidecar(path: string, init: SidecarRequestInit = {}): Promise<SidecarRawResponse> {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error(`Invalid sidecar path: ${path}`)
  }
  const method = init.method ?? 'GET'
  const serializedBody = init.body === undefined ? undefined : JSON.stringify(init.body)

  if (!authToken) {
    try {
      authToken = readAuthToken()
    } catch {
      // Fall through so callers receive a structured error or retry via waitForSidecar.
    }
  }
  const requestToken = authToken
  let response = await sendSidecarRequest(path, method, requestToken, serializedBody)
  if (response.status === 401) {
    let nextToken = ''
    try {
      nextToken = readAuthToken()
    } catch {
      // Keep the original response so the caller receives the useful 401.
    }
    if (nextToken && nextToken !== requestToken) {
      authToken = nextToken
      response = await sendSidecarRequest(path, method, nextToken, serializedBody)
    }
  }
  if (response.status < 200 || response.status >= 300) {
    let detail = ''
    try {
      const payload = JSON.parse(response.body.toString('utf8')) as { error?: string; detail?: string }
      detail = payload.detail ?? payload.error ?? ''
    } catch {
      detail = ''
    }
    throw new Error(detail ? `${path} -> ${response.status}: ${detail}` : `${path} -> ${response.status}`)
  }
  return response
}

async function requestJson<T>(path: string, init: SidecarRequestInit = {}): Promise<T> {
  const response = await requestSidecar(path, init)
  const text = response.body.toString('utf8')
  return (text ? JSON.parse(text) : undefined) as T
}

async function readWorkstreamReaderFile(id: string, filePath: string, terminalId?: string): Promise<PreloadReaderFile> {
  const response = await requestSidecar(`/workstreams/${encodeURIComponent(id)}/read-file?binary=1`, {
    method: 'POST',
    body: { path: filePath, terminalId },
  })
  if (response.headers['x-gogoagent-file-kind'] === 'image') {
    const rawPath = response.headers['x-gogoagent-file-path']
    const rawSize = response.headers['x-gogoagent-file-size']
    const rawModified = response.headers['x-gogoagent-file-modified-at']
    const rawMime = response.headers['content-type']
    const resolvedPath = typeof rawPath === 'string' ? decodeURIComponent(rawPath) : filePath
    const size = typeof rawSize === 'string' && Number.isFinite(Number(rawSize)) ? Number(rawSize) : response.body.byteLength
    const modifiedAt = typeof rawModified === 'string' ? rawModified : new Date().toISOString()
    const mimeType = (typeof rawMime === 'string' ? rawMime.split(';')[0].trim() : 'image/png') as WorkstreamImageFile['mimeType']
    return {
      kind: 'image',
      path: resolvedPath,
      size,
      modifiedAt,
      mimeType,
      bytes: new Uint8Array(response.body.buffer, response.body.byteOffset, response.body.byteLength),
    }
  }
  return JSON.parse(response.body.toString('utf8')) as WorkstreamReaderFile
}

async function getSnapshot(): Promise<SidecarSnapshot> {
  return requestJson<SidecarSnapshot>('/snapshot')
}

async function getProjectDetail(projectId: string): Promise<import('@gogoagent/shared').ProjectDetail> {
  return requestJson<import('@gogoagent/shared').ProjectDetail>(`/projects/${encodeURIComponent(projectId)}`)
}

async function getSessionDetail(
  sessionId: string,
  options?: { full?: boolean; aroundMessageId?: string; aroundTimestamp?: string },
): Promise<SessionDetail> {
  const params = new URLSearchParams()
  if (options?.full) params.set('full', '1')
  if (options?.aroundMessageId) params.set('aroundMessageId', options.aroundMessageId)
  if (options?.aroundTimestamp) params.set('aroundTimestamp', options.aroundTimestamp)
  const suffix = params.size > 0 ? `?${params.toString()}` : ''
  return requestJson<SessionDetail>(`/sessions/${encodeURIComponent(sessionId)}${suffix}`)
}

async function searchMessages(
  query: string,
  options?: { workstreamId?: string; sessionId?: string },
): Promise<MessageSearchResponse> {
  const params = new URLSearchParams({ q: query })
  if (options?.workstreamId) params.set('workstreamId', options.workstreamId)
  if (options?.sessionId) params.set('sessionId', options.sessionId)
  return requestJson<MessageSearchResponse>(`/search/messages?${params.toString()}`)
}

async function getAttention(): Promise<AttentionItem[]> {
  const response = await requestJson<{ items: AttentionItem[] }>('/attention')
  return response.items
}

async function getHealth() {
  return requestJson<HealthResponse>('/health')
}

async function displayMobileStatus(raw: MobileGatewayControl): Promise<MobileGatewayStatus> {
  const connections = raw.running && raw.pairingToken
    ? await Promise.all(raw.connections.map(async (connection) => {
        const pairingUrl = new URL(connection.url)
        pairingUrl.hash = `pair=${encodeURIComponent(raw.pairingToken!)}`
        const label = /tailscale|tailnet|\btun\d*\b/i.test(connection.label)
          ? `Private VPN · ${pairingUrl.hostname}`
          : `Local network · ${pairingUrl.hostname}`
        return {
          url: connection.url,
          label,
          pairingUrl: pairingUrl.toString(),
          qrDataUrl: await QRCode.toDataURL(pairingUrl.toString(), {
            errorCorrectionLevel: 'M', margin: 1, width: 280,
            color: { dark: '#07111f', light: '#ffffff' },
          }),
        }
      }))
    : []
  connections.sort((left, right) => (
    Number(right.label.startsWith('Private VPN')) - Number(left.label.startsWith('Private VPN'))
    || left.label.localeCompare(right.label)
  ))
  return {
    running: raw.running,
    pairingCode: raw.pairingCode,
    pairingTokenExpiresAt: raw.pairingTokenExpiresAt,
    pairedDevices: raw.pairedDevices,
    connections,
    error: raw.error,
  }
}

async function mobileStatus(route: '/mobile/status' | '/mobile/start' | '/mobile/stop', method: 'GET' | 'POST') {
  const raw = await requestJson<MobileGatewayControl>(route, { method })
  return displayMobileStatus(raw)
}

async function getDebugState(): Promise<DebugState> {
  return requestJson<DebugState>('/debug/state')
}

async function rescan(): Promise<DebugState> {
  return requestJson<DebugState>('/debug/rescan', { method: 'POST' })
}

function terminalPath(id: string, suffix: string) {
  return `/terminals/${encodeURIComponent(id)}/${suffix}`
}

function dispatchTerminalEvent<T>(data: string, callbacks: Set<(payload: T) => void>) {
  let payload: T
  try {
    payload = JSON.parse(data) as T
  } catch {
    return
  }
  for (const callback of callbacks) {
    try {
      callback(payload)
    } catch {
      // Isolate subscriber errors so one handler never wedges the SSE stream.
    }
  }
}

function hasTerminalEventSubscribers() {
  return terminalCreatedCallbacks.size > 0 ||
    terminalDataCallbacks.size > 0 ||
    terminalExitCallbacks.size > 0 ||
    terminalClosedCallbacks.size > 0
}

function scheduleTerminalEventsReconnect() {
  if (!hasTerminalEventSubscribers() || terminalEventsReconnectTimer !== null) return
  terminalEventsReconnectTimer = setTimeout(() => {
    terminalEventsReconnectTimer = null
    ensureTerminalEvents()
  }, 500)
}

function ensureTerminalEvents() {
  if (terminalEventsConnected) return
  try {
    authToken = readAuthToken()
  } catch {
    scheduleTerminalEventsReconnect()
    return
  }
  terminalEventsConnected = true
  const connectionId = ++terminalEventsConnectionId

  const disconnected = () => {
    if (connectionId !== terminalEventsConnectionId) return
    terminalEventsConnected = false
    terminalEventsRequest = null
    scheduleTerminalEventsReconnect()
  }

  const request = httpGet(`${baseUrl}/terminals/events`, {
    headers: { authorization: `Bearer ${authToken}` },
  }, (response) => {
    if (response.statusCode !== 200) {
      response.resume()
      disconnected()
      return
    }

    response.setEncoding('utf8')
    let buffer = ''
    let eventName = ''
    let dataLines: string[] = []

    const dispatch = () => {
      const data = dataLines.join('\n')
      if (!data) return
      if (eventName === 'created') dispatchTerminalEvent(data, terminalCreatedCallbacks)
      if (eventName === 'data') dispatchTerminalEvent(data, terminalDataCallbacks)
      if (eventName === 'exit') dispatchTerminalEvent(data, terminalExitCallbacks)
      if (eventName === 'closed') dispatchTerminalEvent(data, terminalClosedCallbacks)
    }

    response.on('data', (chunk: string) => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (!line) {
          dispatch()
          eventName = ''
          dataLines = []
        } else if (line.startsWith('event:')) {
          eventName = line.slice('event:'.length).trim()
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice('data:'.length).replace(/^ /, ''))
        }
      }
    })
    response.once('end', () => {
      disconnected()
    })
    response.once('close', () => {
      disconnected()
    })
    response.once('error', () => {
      disconnected()
    })
  })

  terminalEventsRequest = request
  request.once('error', () => {
    disconnected()
  })
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    if (terminalEventsReconnectTimer !== null) {
      clearTimeout(terminalEventsReconnectTimer)
      terminalEventsReconnectTimer = null
    }
    terminalEventsConnectionId += 1
    terminalEventsConnected = false
    terminalEventsRequest?.destroy()
    terminalEventsRequest = null
  })
}

contextBridge.exposeInMainWorld('gogoagent', {
  system: {
    homeDirectory: process.env.GOGOAGENT_REMOTE_HOME || os.homedir(),
    remote: process.env.GOGOAGENT_REMOTE_ATTACH === '1',
    initialWorkstream: process.env.GOGOAGENT_REMOTE_ATTACH === '1' ? process.env.GOGOAGENT_REMOTE_WORKSTREAM : undefined,
  },
  getHealth,
  getSnapshot,
  getAttention,
  searchMessages,
  projects: {
    list: async (options: { archived?: boolean } = {}) => {
      const response = await requestJson<{ projects: import('@gogoagent/shared').Project[] }>(options.archived ? '/projects?archived=1' : '/projects')
      return response.projects
    },
    get: getProjectDetail,
    listEditors: () => ipcRenderer.invoke('gogoagent:editors:list') as Promise<LocalEditorOption[]>,
    openInEditor: async (projectId: string, editor: LocalEditor) => {
      if (process.env.GOGOAGENT_REMOTE_ATTACH === '1') throw new Error('Only local folders can be opened.')
      let repoRoot: string | undefined
      try {
        const fast = await requestJson<{ id: string; repoRoot: string }>(`/projects/${encodeURIComponent(projectId)}/root`)
        if (fast?.id === projectId) repoRoot = fast.repoRoot
      } catch (error) {
        if (!/ -> 404\b/.test((error as Error).message)) throw error
        const { project } = await getProjectDetail(projectId)
        if (project?.id === projectId) repoRoot = project.repoRoot
      }
      if (!repoRoot) throw new Error('Workstream unavailable.')
      const error = await ipcRenderer.invoke('gogoagent:editors:open', editor, repoRoot)
      if (error) throw new Error(error)
    },
    markViewed: (projectId: string, terminalId?: string) =>
      requestJson<{ view: import('@gogoagent/shared').WorkstreamView; revision?: number }>(`/workstreams/${encodeURIComponent(projectId)}/view`, {
        method: 'POST', body: { terminalId },
      }),
    suggestTitle: (projectId: string) =>
      requestJson<{ name: string; summary: string }>(`/projects/${encodeURIComponent(projectId)}/suggest-title`, { method: 'POST' }),
  },
  sessions: {
    get: getSessionDetail,
  },
  files: {
    completeDirectory: (input: string) =>
      requestJson<{ input: string; completions: string[]; error?: string }>(`/fs/complete-directory?input=${encodeURIComponent(input)}`),
    inspectDirectory: (input: string) =>
      requestJson<{ input: string; path: string; exists: boolean; isDirectory: boolean; error?: string }>(`/fs/inspect-directory?input=${encodeURIComponent(input)}`),
    inspectRepository: (repoPath: string) =>
      requestJson<RepositoryState>(`/fs/repository-state?path=${encodeURIComponent(repoPath)}`),
    selectDirectory: (defaultPath?: string) =>
      ipcRenderer.invoke(SELECT_DIRECTORY_CHANNEL, defaultPath) as Promise<string | null>,
  },
  frames: {
    registerSandboxedHtml: (input: { html: string; kind: 'hud' | 'preview-static' | 'preview-scripts' }) =>
      ipcRenderer.invoke(SANDBOX_FRAME_CHANNEL, input) as Promise<string>,
  },
  debug: {
    getState: getDebugState,
    rescan,
  },
  mobile: {
    getStatus: () => mobileStatus('/mobile/status', 'GET'),
    start: () => mobileStatus('/mobile/start', 'POST'),
    stop: () => mobileStatus('/mobile/stop', 'POST'),
  },
  workspaceUi: {
    get: () => requestJson<WorkspaceUiState>('/workspace-ui-state'),
    patch: (patch: WorkspaceUiStatePatch) =>
      requestJson<WorkspaceUiState>('/workspace-ui-state', { method: 'PATCH', body: patch }),
  },
  hosts: {
    list: () => ipcRenderer.invoke(HOSTS_LIST_CHANNEL) as Promise<HostSessionInfo>,
    save: (input: { id?: string; label?: string; target: string; port?: number; remoteDir?: string; ensureSidecar?: boolean }) =>
      ipcRenderer.invoke(HOSTS_SAVE_CHANNEL, input) as Promise<HostSessionInfo>,
    remove: (id: string) => ipcRenderer.invoke(HOSTS_REMOVE_CHANNEL, id) as Promise<HostSessionInfo>,
    openWindow: (id: string, workstreamId?: string) => ipcRenderer.invoke(HOSTS_OPEN_CHANNEL, id, workstreamId) as Promise<{ ok: true }>,
    previewMove: (workstreamId: string) =>
      ipcRenderer.invoke('gogoagent:hosts:project-move', { workstreamId }) as Promise<ProjectMovePreview>,
    moveProject: (input: ProjectMoveRequest) =>
      ipcRenderer.invoke('gogoagent:hosts:project-move', input) as Promise<ProjectMoveResult>,
    confirmMoveShortcuts: (receiptId: string, saved: boolean) =>
      ipcRenderer.send('gogoagent:hosts:move-receipt', receiptId, saved),
    stopMove: () => ipcRenderer.invoke('gogoagent:hosts:stop-move') as Promise<void>,
    onMoveProgress: (callback: (progress: ProjectMoveProgress) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, progress: ProjectMoveProgress) => callback(progress)
      ipcRenderer.on('gogoagent:hosts:move-progress', listener)
      return () => { ipcRenderer.removeListener('gogoagent:hosts:move-progress', listener) }
    },
    sendWorkstream: (input: { workstreamId: string; hostId: string; targetRepoRoot: string; includeUncommittedPatch?: boolean }) =>
      ipcRenderer.invoke(HOSTS_SEND_WORKSTREAM_CHANNEL, input) as Promise<WorkstreamHandoffImportResult>,
  },
  workstreams: {
    rename: (id: string, name: string) =>
      requestJson<{ project: import('@gogoagent/shared').Project }>(`/workstreams/${encodeURIComponent(id)}/name`, { method: 'POST', body: { name } }),
    archive: (id: string) =>
      requestJson<{ project: import('@gogoagent/shared').Project }>(`/workstreams/${encodeURIComponent(id)}/archive`, { method: 'POST' }),
    restore: (id: string) =>
      requestJson<{ project: import('@gogoagent/shared').Project }>(`/workstreams/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
    directoryContext: (directory: string) =>
      requestJson<import('@gogoagent/shared').DirectoryContext>(`/directory-context?path=${encodeURIComponent(directory)}`),
    changeDirectoryFinding: (id: string, input: import('@gogoagent/shared').DirectoryFindingChange) =>
      requestJson<{ findings: import('@gogoagent/shared').DirectoryFinding[] }>(`/workstreams/${encodeURIComponent(id)}/directory-findings`, { method: 'POST', body: input }),
    updateState: (id: string, state: Partial<Omit<WorkstreamState, 'workstreamId' | 'updatedAt'>>) =>
      requestJson<{ project: import('@gogoagent/shared').Project }>(`/workstreams/${encodeURIComponent(id)}/state`, { method: 'PATCH', body: state }),
    getDocument: (id: string) =>
      requestJson<WorkstreamDocument>(`/workstreams/${encodeURIComponent(id)}/document`),
    listReadableFiles: async (id: string) => {
      const response = await requestJson<{ files: WorkstreamReadableFile[]; partial?: boolean }>(`/workstreams/${encodeURIComponent(id)}/readable-files`)
      return { files: response.files, partial: Boolean(response.partial) }
    },
    searchFiles: async (id: string, query: string, limit?: number) => {
      const params = new URLSearchParams({ q: query })
      if (typeof limit === 'number' && Number.isFinite(limit)) params.set('limit', String(limit))
      return requestJson<WorkstreamFileSearchResponse>(`/workstreams/${encodeURIComponent(id)}/search-files?${params.toString()}`)
    },
    getOverviewExcerpts: (id: string, since?: string) => {
      const suffix = since ? `?since=${encodeURIComponent(since)}` : ''
      return requestJson<WorkstreamOverviewExcerpts>(`/workstreams/${encodeURIComponent(id)}/overview-excerpts${suffix}`)
    },
    readFile: readWorkstreamReaderFile,
    draftDocument: (id: string) =>
      requestJson<WorkstreamDocument>(`/workstreams/${encodeURIComponent(id)}/document/draft`, { method: 'POST' }),
    saveDocument: (id: string, document: WorkstreamDocument) =>
      requestJson<WorkstreamDocument>(`/workstreams/${encodeURIComponent(id)}/document`, { method: 'PATCH', body: document }),
    dismissPendingDocumentDraft: (id: string) =>
      requestJson<WorkstreamDocument>(`/workstreams/${encodeURIComponent(id)}/document/pending/dismiss`, { method: 'POST' }),
    getAutoDocumentSettings: () =>
      requestJson<AutoDocumentSettings>('/settings/auto-document'),
    setAutoDocumentEnabled: (enabled: boolean) =>
      requestJson<AutoDocumentSettings>('/settings/auto-document', { method: 'PATCH', body: { enabled } }),
    askOverview: (id: string, input: { question: string; mode: 'answer' | 'rewrite'; section?: keyof WorkstreamDocumentSections; history: Array<{ role: 'user' | 'assistant'; text: string }> }) =>
      requestJson<WorkstreamChatResponse>(`/workstreams/${encodeURIComponent(id)}/overview/chat`, { method: 'POST', body: input }),
    listInvestigations: (id: string) =>
      requestJson<{ items: LinkedInvestigation[]; parent?: LinkedInvestigation; parentName?: string }>(`/workstreams/${encodeURIComponent(id)}/investigations`),
    addInvestigation: (id: string, input: { title: string; question: string }) =>
      requestJson<{ item: LinkedInvestigation }>(`/workstreams/${encodeURIComponent(id)}/investigations`, { method: 'POST', body: input }),
    removeInvestigation: (id: string, itemId: string) =>
      requestJson<{ removed: true }>(`/workstreams/${encodeURIComponent(id)}/investigations/${encodeURIComponent(itemId)}/remove`, { method: 'POST' }),
    startInvestigation: (id: string, itemId: string, kind: Exclude<TerminalKind, 'shell'>) =>
      requestJson<{ item: LinkedInvestigation; terminal: TerminalSessionRecord }>(`/workstreams/${encodeURIComponent(id)}/investigations/${encodeURIComponent(itemId)}/start`, { method: 'POST', body: { kind } }),
    prepareCrossCheckDossier: (id: string, kind?: AgentHarnessKind) =>
      requestJson<{ preview: CrossCheckDossierPreview; prompt: string }>(`/workstreams/${encodeURIComponent(id)}/cross-check/dossier`, { method: 'POST', body: kind ? { kind } : {} }),
    startCrossCheck: (id: string, kind: AgentHarnessKind, options: { cols?: number; rows?: number } = {}) =>
      requestJson<{ preview: CrossCheckDossierPreview; terminal: TerminalSessionRecord; prompt: string }>(`/workstreams/${encodeURIComponent(id)}/cross-check/start`, { method: 'POST', body: { kind, cols: options.cols, rows: options.rows } }),
    getCrossCheckFindings: (id: string) =>
      requestJson<{ findings: CrossCheckFindingsReport | null }>(`/workstreams/${encodeURIComponent(id)}/cross-check/findings`),
    getHud: (id: string) =>
      requestJson<WorkstreamSupervisorHudState>(`/workstreams/${encodeURIComponent(id)}/hud`),
    runHudDeepCheck: (id: string, input: { kind?: AgentHarnessKind; trigger?: 'manual' | 'auto_risky_turn'; fingerprint?: string } = {}) =>
      requestJson<{ deepCheck: SupervisorHudDeepCheckState }>(`/workstreams/${encodeURIComponent(id)}/hud/deep-check`, { method: 'POST', body: input }),
    label: (input: { projectIds?: string[]; force?: boolean }) =>
      requestJson<import('@gogoagent/shared').RefineJobStatus>('/workstreams/label', { method: 'POST', body: input }),
    getLabelStatus: (jobId: string) =>
      requestJson<import('@gogoagent/shared').RefineJobStatus>(`/workstreams/label/status/${encodeURIComponent(jobId)}`),
  },
  lessons: {
    refine: (input: { projectId?: string; sessionIds?: string[]; force?: boolean; dryRun?: boolean }) =>
      requestJson<import('@gogoagent/shared').RefineJobStatus>('/lessons/refine', { method: 'POST', body: input }),
    getRefineStatus: (jobId: string) =>
      requestJson<import('@gogoagent/shared').RefineJobStatus>(`/lessons/refine/status/${encodeURIComponent(jobId)}`),
  },
  terminals: {
    availableAgents: () => requestJson<AgentHarnessKind[] | null>('/terminals/available-agents'),
    create: (input: { kind?: TerminalKind; cwd?: string; title?: string; task?: string; branchFrom?: string; handoff?: string; directoryContextReviewed?: boolean; reviewedContext?: string; workstreamId?: string; gitBranch?: string; resumeSessionId?: string; cols?: number; rows?: number }) =>
      requestJson<TerminalSessionRecord>('/terminals', { method: 'POST', body: input }),
    list: async () => {
      const response = await requestJson<{ terminals: TerminalSessionRecord[] }>('/terminals')
      return response.terminals
    },
    readLog: (id: string, maxBytes?: number) =>
      requestJson<TerminalLogReplay>(`${terminalPath(id, 'log')}${maxBytes === undefined ? '' : `?maxBytes=${encodeURIComponent(String(maxBytes))}`}`),
    getDecision: (id: string) =>
      requestJson<TerminalDecision>(terminalPath(id, 'decision')),
    respondDecision: (id: string, input: { text: string; choice?: boolean; decisionId?: string; submit?: boolean }) =>
      requestJson<{ ok: boolean; submitted: boolean; receipt: TerminalDecisionReceipt | null }>(terminalPath(id, 'respond'), { method: 'POST', body: input }),
    pasteContext: (id: string, directory: string, text: string) =>
      requestJson<void>(terminalPath(id, 'paste-context'), { method: 'POST', body: { directory, text } }),
    write: (id: string, data: string) =>
      requestJson<void>(terminalPath(id, 'write'), { method: 'POST', body: { data } }),
    resize: (id: string, cols: number, rows: number, options?: { forceRedraw?: boolean }) =>
      requestJson<void>(terminalPath(id, 'resize'), {
        method: 'POST',
        body: options?.forceRedraw ? { cols, rows, forceRedraw: true } : { cols, rows },
      }),
    kill: (id: string) =>
      requestJson<void>(terminalPath(id, 'kill'), { method: 'POST' }),
    close: (id: string) =>
      requestJson<void>(terminalPath(id, 'close'), { method: 'POST' }),
    onCreated: (callback: (record: TerminalSessionRecord) => void) => {
      terminalCreatedCallbacks.add(callback)
      ensureTerminalEvents()
      return () => {
        terminalCreatedCallbacks.delete(callback)
      }
    },
    onData: (callback: (payload: TerminalDataPayload) => void) => {
      terminalDataCallbacks.add(callback)
      ensureTerminalEvents()
      return () => {
        terminalDataCallbacks.delete(callback)
      }
    },
    onExit: (callback: (payload: TerminalExitPayload) => void) => {
      terminalExitCallbacks.add(callback)
      ensureTerminalEvents()
      return () => {
        terminalExitCallbacks.delete(callback)
      }
    },
    onClosed: (callback: (payload: TerminalClosedPayload) => void) => {
      terminalClosedCallbacks.add(callback)
      ensureTerminalEvents()
      return () => {
        terminalClosedCallbacks.delete(callback)
      }
    },
  },
})
