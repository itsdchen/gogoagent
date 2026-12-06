import { contextBridge, ipcRenderer } from 'electron'
import { readFileSync } from 'node:fs'
import { get as httpGet } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import QRCode from 'qrcode'
import type { AttentionItem, AutoDocumentSettings, DebugState, HealthResponse, HostSessionInfo, LinkedInvestigation, MessageSearchResponse, RemoteHostProfile, RepositoryState, SessionDetail, SidecarSnapshot, WorkstreamChatResponse, WorkstreamDocument, WorkstreamDocumentSections, WorkstreamHandoffImportResult, WorkstreamReadableFile, WorkstreamState, WorkstreamTextFile, WorkspaceUiState, WorkspaceUiStatePatch } from '@gogoagent/shared'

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

type TerminalDataPayload = { id: string; data: string; logBytes?: number; lastActivityAt?: string; needsInput?: boolean; needsInputChanged?: boolean }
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
const SELECT_DIRECTORY_CHANNEL = 'gogoagent:select-directory'
const HOSTS_LIST_CHANNEL = 'gogoagent:hosts:list'
const HOSTS_SAVE_CHANNEL = 'gogoagent:hosts:save'
const HOSTS_REMOVE_CHANNEL = 'gogoagent:hosts:remove'
const HOSTS_OPEN_CHANNEL = 'gogoagent:hosts:open'
const HOSTS_SEND_WORKSTREAM_CHANNEL = 'gogoagent:hosts:send-workstream'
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

async function requestJson<T>(path: string, init: SidecarRequestInit = {}): Promise<T> {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error(`Invalid sidecar path: ${path}`)
  }
  const makeRequest = (token: string) => fetch(`${baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })

  if (!authToken) {
    try {
      authToken = readAuthToken()
    } catch {
      // Fall through so callers receive a structured error or retry via waitForSidecar.
    }
  }
  const requestToken = authToken
  let response = await makeRequest(requestToken)
  if (response.status === 401) {
    let nextToken = ''
    try {
      nextToken = readAuthToken()
    } catch {
      // Keep the original response so the caller receives the useful 401.
    }
    if (nextToken && nextToken !== requestToken) {
      authToken = nextToken
      await response.body?.cancel().catch(() => undefined)
      response = await makeRequest(nextToken)
    }
  }
  if (!response.ok) {
    let detail = ''
    try {
      const payload = await response.json() as { error?: string; detail?: string }
      detail = payload.detail ?? payload.error ?? ''
    } catch {
      detail = ''
    }
    throw new Error(detail ? `${path} -> ${response.status}: ${detail}` : `${path} -> ${response.status}`)
  }
  return response.json() as Promise<T>
}

async function getSnapshot(): Promise<SidecarSnapshot> {
  return requestJson<SidecarSnapshot>('/snapshot')
}

async function getProjectDetail(projectId: string): Promise<import('@gogoagent/shared').ProjectDetail> {
  return requestJson<import('@gogoagent/shared').ProjectDetail>(`/projects/${encodeURIComponent(projectId)}`)
}

async function getSessionDetail(sessionId: string): Promise<SessionDetail> {
  return requestJson<SessionDetail>(`/sessions/${encodeURIComponent(sessionId)}`)
}

async function searchMessages(query: string): Promise<MessageSearchResponse> {
  return requestJson<MessageSearchResponse>(`/search/messages?q=${encodeURIComponent(query)}`)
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
    markViewed: (projectId: string, terminalId?: string) =>
      requestJson<{ view: import('@gogoagent/shared').WorkstreamView }>(`/workstreams/${encodeURIComponent(projectId)}/view`, {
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
    openWindow: (id: string) => ipcRenderer.invoke(HOSTS_OPEN_CHANNEL, id) as Promise<{ ok: true }>,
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
    updateState: (id: string, state: Partial<Omit<WorkstreamState, 'workstreamId' | 'updatedAt'>>) =>
      requestJson<{ project: import('@gogoagent/shared').Project }>(`/workstreams/${encodeURIComponent(id)}/state`, { method: 'PATCH', body: state }),
    getDocument: (id: string) =>
      requestJson<WorkstreamDocument>(`/workstreams/${encodeURIComponent(id)}/document`),
    listReadableFiles: async (id: string) => {
      const response = await requestJson<{ files: WorkstreamReadableFile[] }>(`/workstreams/${encodeURIComponent(id)}/readable-files`)
      return response.files
    },
    readTextFile: (id: string, filePath: string, terminalId?: string) =>
      requestJson<WorkstreamTextFile>(`/workstreams/${encodeURIComponent(id)}/read-file`, { method: 'POST', body: { path: filePath, terminalId } }),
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
    create: (input: { kind?: TerminalKind; cwd?: string; title?: string; workstreamId?: string; gitBranch?: string; resumeSessionId?: string; cols?: number; rows?: number }) =>
      requestJson<TerminalSessionRecord>('/terminals', { method: 'POST', body: input }),
    list: async () => {
      const response = await requestJson<{ terminals: TerminalSessionRecord[] }>('/terminals')
      return response.terminals
    },
    readLog: (id: string, maxBytes?: number) =>
      requestJson<TerminalLogReplay>(`${terminalPath(id, 'log')}${maxBytes === undefined ? '' : `?maxBytes=${encodeURIComponent(String(maxBytes))}`}`),
    write: (id: string, data: string) =>
      requestJson<void>(terminalPath(id, 'write'), { method: 'POST', body: { data } }),
    resize: (id: string, cols: number, rows: number) =>
      requestJson<void>(terminalPath(id, 'resize'), { method: 'POST', body: { cols, rows } }),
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
