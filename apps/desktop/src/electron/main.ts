import { BrowserWindow, Menu, app, dialog, ipcMain, protocol, type Event as ElectronEvent, type Input, type Session } from 'electron'
import { fork, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ProjectMovePreview, ProjectMoveProgress, ProjectMoveResult } from '@gogoagent/shared'
import { editors, findLocalEditors, openLocalEditor, type LocalEditor } from './localEditors.js'
import {
  getCurrentHostSessionInfo,
  listRemoteHostProfiles,
  markRemoteHostOpened,
  removeRemoteHostProfile,
  saveRemoteHostProfile,
} from './remoteHosts.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const MIN_ZOOM_LEVEL = -3
const MAX_ZOOM_LEVEL = 4
const ZOOM_LEVEL_STEP = 0.5
let appZoomLevel = 0
const SELECT_DIRECTORY_CHANNEL = 'gogoagent:select-directory'
const HOSTS_LIST_CHANNEL = 'gogoagent:hosts:list'
const HOSTS_SAVE_CHANNEL = 'gogoagent:hosts:save'
const HOSTS_REMOVE_CHANNEL = 'gogoagent:hosts:remove'
const HOSTS_OPEN_CHANNEL = 'gogoagent:hosts:open'
const HOSTS_SEND_WORKSTREAM_CHANNEL = 'gogoagent:hosts:send-workstream'
const SANDBOX_FRAME_CHANNEL = 'gogoagent:frames:register-sandboxed-html'
const SANDBOX_FRAME_CSPS = {
  hud: "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  'preview-static': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'",
  'preview-scripts': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'",
} as const
type SandboxFrameKind = keyof typeof SANDBOX_FRAME_CSPS
const MAX_SANDBOXED_FRAMES = 32
const MAX_SANDBOXED_HTML_BYTES = 2 * 1024 * 1024 + 65_536
const sandboxedFrames = new Map<string, { ownerId: number; html: string; csp: string }>()
const registeredSandboxSessions = new WeakSet<Session>()

protocol.registerSchemesAsPrivileged([
  { scheme: 'gogoagent-sandbox', privileges: { standard: true, secure: true } },
])

function ensureSandboxProtocol(targetSession: Session) {
  if (registeredSandboxSessions.has(targetSession)) return
  registeredSandboxSessions.add(targetSession)
  targetSession.protocol.handle('gogoagent-sandbox', (request) => {
    try {
      const parsed = new URL(request.url)
      if (parsed.hostname !== 'frame') {
        return new Response('Not found', { status: 404 })
      }
      const match = parsed.pathname.match(/^\/([a-f0-9]{32})$/)
      const entry = match ? sandboxedFrames.get(match[1]) : undefined
      if (!entry) {
        return new Response('Not found', { status: 404 })
      }
      return new Response(entry.html, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': entry.csp,
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'cache-control': 'no-store',
        },
      })
    } catch {
      return new Response('Bad request', { status: 400 })
    }
  })
}

ipcMain.handle(SANDBOX_FRAME_CHANNEL, (event, input: unknown) => {
  if (!input || typeof input !== 'object') throw new Error('Sandboxed frame payload is required.')
  const raw = input as Record<string, unknown>
  const html = typeof raw.html === 'string' ? raw.html : ''
  const kind = raw.kind
  if (kind !== 'hud' && kind !== 'preview-static' && kind !== 'preview-scripts') {
    throw new Error('Invalid sandboxed frame kind.')
  }
  if (Buffer.byteLength(html, 'utf8') > MAX_SANDBOXED_HTML_BYTES) {
    throw new Error('HTML preview exceeds maximum allowed size.')
  }
  const id = randomBytes(16).toString('hex')
  sandboxedFrames.set(id, {
    ownerId: event.sender.id,
    html,
    csp: SANDBOX_FRAME_CSPS[kind],
  })
  while (sandboxedFrames.size > MAX_SANDBOXED_FRAMES) {
    const oldest = sandboxedFrames.keys().next().value
    if (oldest === undefined) break
    sandboxedFrames.delete(oldest)
  }
  return `gogoagent-sandbox://frame/${id}`
})
const repoRoot = path.resolve(__dirname, '../../../..')
const screenshotDirectory = process.env.GOGOAGENT_CAPTURE_SCREENSHOTS_DIR?.trim()

if (screenshotDirectory) {
  app.commandLine.appendSwitch('force-device-scale-factor', '2')
} else if (
  process.platform === 'linux'
  && process.env.WAYLAND_DISPLAY
  && process.env.GOGOAGENT_DISABLE_WAYLAND !== '1'
) {
  // Use native Wayland when available so per-monitor HiDPI/external-monitor
  // scaling matches native terminals instead of freezing under XWayland.
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto')
  app.commandLine.appendSwitch('enable-wayland-ime')
}

ipcMain.handle(SELECT_DIRECTORY_CHANNEL, async (event, defaultPath?: unknown) => {
  if (process.env.GOGOAGENT_REMOTE_ATTACH === '1') return null
  const window = BrowserWindow.fromWebContents(event.sender)
  const options = {
    properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
    ...(typeof defaultPath === 'string' && defaultPath.trim() ? { defaultPath: defaultPath.trim() } : {}),
  }
  const result = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options)
  return result.canceled ? null : result.filePaths[0] ?? null
})

const localEditors = findLocalEditors()
ipcMain.handle('gogoagent:editors:list', async () => {
  const launchers = await localEditors
  return editors.map(({ name }) => ({ name, available: launchers.has(name) }))
})
ipcMain.handle('gogoagent:editors:open', async (event, editor: LocalEditor, directory: unknown) => {
  const launcher = (await localEditors).get(editor)
  if (event.senderFrame !== event.sender.mainFrame || !launcher || typeof directory !== 'string') {
    return 'This editor is unavailable for this workstream.'
  }
  try {
    await openLocalEditor(launcher, directory, sanitizedChildEnv({ VSCODE_IPC_HOOK_CLI: undefined }))
    return null
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ? 'Check that the editor is still installed.' : (error as Error).message
  }
})

ipcMain.handle(HOSTS_LIST_CHANNEL, async () => getCurrentHostSessionInfo(repoRoot))

ipcMain.handle(HOSTS_SAVE_CHANNEL, async (_event, input: unknown) => {
  if (!input || typeof input !== 'object') throw new Error('Host details are required.')
  const raw = input as Record<string, unknown>
  await saveRemoteHostProfile({
    id: typeof raw.id === 'string' ? raw.id : undefined,
    label: typeof raw.label === 'string' ? raw.label : undefined,
    target: typeof raw.target === 'string' ? raw.target : '',
    port: typeof raw.port === 'number' ? raw.port : (typeof raw.port === 'string' && raw.port.trim() ? Number(raw.port) : undefined),
    remoteDir: typeof raw.remoteDir === 'string' ? raw.remoteDir : undefined,
    ensureSidecar: typeof raw.ensureSidecar === 'boolean' ? raw.ensureSidecar : undefined,
  })
  return getCurrentHostSessionInfo(repoRoot)
})

ipcMain.handle(HOSTS_REMOVE_CHANNEL, async (_event, id: unknown) => {
  if (typeof id !== 'string' || !id.trim()) throw new Error('Host id is required.')
  await removeRemoteHostProfile(id.trim())
  return getCurrentHostSessionInfo(repoRoot)
})

function sanitizedChildEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(next)) {
    if (
      key.startsWith('GOGOAGENT_REMOTE_')
      || key.startsWith('GOGOAGENT_CAPTURE_')
      || key === 'GOGOAGENT_AUTH_TOKEN_FILE'
      || key === 'ELECTRON_RUN_AS_NODE'
    ) {
      delete next[key]
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete next[key]
    else next[key] = value
  }
  return next
}

function spawnDetachedSafe(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: 'ignore',
    })
    let settled = false
    child.once('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
    child.once('spawn', () => {
      if (settled) return
      settled = true
      child.unref()
      resolve()
    })
  })
}

ipcMain.handle(HOSTS_OPEN_CHANNEL, async (_event, id: unknown, workstreamId?: unknown) => {
  if (typeof id !== 'string' || !id.trim()) throw new Error('Host id is required.')
  const desktopRoot = path.join(repoRoot, 'apps', 'desktop')
  if (id === 'local') {
    if (!existsSync(desktopRoot)) {
      throw new Error('Desktop app directory was not found in this checkout.')
    }
    const localPort = process.env.GOGOAGENT_LOCAL_PORT?.trim() || '43111'
    await spawnDetachedSafe(process.execPath, ['.'], {
      cwd: desktopRoot,
      env: sanitizedChildEnv({ GOGOAGENT_PORT: localPort }),
    })
    return { ok: true as const }
  }
  const profiles = await listRemoteHostProfiles()
  const profile = profiles.find((entry) => entry.id === id)
  if (!profile) throw new Error('Saved host not found.')
  const remoteScript = path.join(repoRoot, 'scripts', 'remote-frontend.mjs')
  if (!existsSync(remoteScript)) {
    throw new Error('Remote attach helper script was not found in this checkout.')
  }
  const args = [remoteScript, profile.target, '--port', String(profile.port), '--skip-build']
  if (profile.ensureSidecar !== false) args.push('--ensure-sidecar')
  if (profile.remoteDir) args.push('--remote-dir', profile.remoteDir)
  const localPort = process.env.GOGOAGENT_REMOTE_ATTACH === '1'
    ? (process.env.GOGOAGENT_LOCAL_PORT?.trim() || '43111')
    : (process.env.GOGOAGENT_PORT?.trim() || '43111')
  await spawnDetachedSafe(process.execPath, args, {
    cwd: repoRoot,
    env: sanitizedChildEnv({
      ELECTRON_RUN_AS_NODE: '1',
      GOGOAGENT_LOCAL_PORT: localPort,
      GOGOAGENT_REMOTE_WORKSTREAM: typeof workstreamId === 'string' && /^[\w.-]{1,200}$/.test(workstreamId) ? workstreamId : undefined,
    }),
  })
  await markRemoteHostOpened(profile.id)
  return { ok: true as const }
})

let projectWorker: ChildProcess | undefined
const pendingMoveReceipts = new Map<string, { senderId: number; worker: ChildProcess }>()

ipcMain.on('gogoagent:hosts:move-receipt', (event, receiptId: unknown, saved: unknown) => {
  if (typeof receiptId !== 'string' || typeof saved !== 'boolean') return
  const pending = pendingMoveReceipts.get(receiptId)
  if (!pending || pending.senderId !== event.sender.id) return
  pendingMoveReceipts.delete(receiptId)
  if (pending.worker.connected) pending.worker.send({ receiptId, saved })
})

ipcMain.handle('gogoagent:hosts:stop-move', () => {
  if (projectWorker?.connected) projectWorker.send('stop')
})

ipcMain.handle('gogoagent:hosts:project-move', async (event, input: unknown) => {
  if (process.env.GOGOAGENT_REMOTE_ATTACH === '1') throw new Error('Move projects from a local window.')
  if (!input || typeof input !== 'object') throw new Error('Select a workstream.')
  const { workstreamId, fingerprint, scope, hostId, target, include = [], acceptOmittedGit, selfContainedGit } = input as Record<string, unknown>
  if (typeof workstreamId !== 'string' || !workstreamId) throw new Error('Select a workstream.')
  let request: object = { workstreamId }
  if (scope !== undefined) {
    if ((scope !== 'all' && scope !== 'code') || typeof fingerprint !== 'string' ||
        !Array.isArray(include) || include.some(item => typeof item?.path !== 'string' || typeof item?.fingerprint !== 'string') ||
        typeof target !== 'string' || !target.trim() || target.length > 1024) throw new Error('Check the transfer settings.')
    const host = (await listRemoteHostProfiles()).find(entry => entry.id === hostId)
    if (!host) throw new Error('Choose a saved desktop.')
    request = {
      workstreamId,
      fingerprint,
      scope,
      host,
      target: target.trim(),
      acceptOmittedGit: acceptOmittedGit === true,
      selfContainedGit: selfContainedGit === true,
      include: include.map(({ path, fingerprint }) => ({ path, fingerprint })),
    }
  }
  if (projectWorker) throw new Error('A project scan or transfer is already in progress.')
  return new Promise((resolve, reject) => {
    const worker = fork(path.join(repoRoot, 'scripts/project-move.mjs'), [], {
      cwd: repoRoot,
      execArgv: [],
      env: sanitizedChildEnv({ ELECTRON_RUN_AS_NODE: '1', GOGOAGENT_AUTH_TOKEN_FILE: process.env.GOGOAGENT_AUTH_TOKEN_FILE }),
    })
    projectWorker = worker
    let settled = false
    const onSenderDestroyed = () => {
      if (worker.connected) {
        try { worker.send('stop') } catch { /* ignore */ }
        try { worker.disconnect() } catch { /* ignore */ }
      }
    }
    event.sender.once('destroyed', onSenderDestroyed)
    const cleanupSenderListener = () => {
      if (!event.sender.isDestroyed()) event.sender.removeListener('destroyed', onSenderDestroyed)
    }
    worker.on('message', (message: { progress?: ProjectMoveProgress; result?: ProjectMovePreview | ProjectMoveResult; error?: string }) => {
      if (message.progress) {
        if (!event.sender.isDestroyed()) event.sender.send('gogoagent:hosts:move-progress', message.progress)
        return
      }
      const awaitingReceipt = Boolean(message.result && 'receiptId' in message.result)
      if (awaitingReceipt && message.result && 'receiptId' in message.result) {
        if (!event.sender.isDestroyed()) {
          const { receiptId } = message.result
          pendingMoveReceipts.set(receiptId, { senderId: event.sender.id, worker })
          worker.once('close', () => pendingMoveReceipts.delete(receiptId))
        } else if (worker.connected) {
          worker.disconnect()
        }
      } else if (projectWorker === worker) {
        projectWorker = undefined
      }
      if (settled) return
      settled = true
      if (message.error) reject(new Error(message.error))
      else resolve(message.result)
    })
    worker.once('error', error => {
      cleanupSenderListener()
      if (projectWorker === worker) projectWorker = undefined
      if (settled) return
      settled = true
      reject(error)
    })
    worker.once('close', () => {
      cleanupSenderListener()
      if (projectWorker === worker) projectWorker = undefined
      if (settled) return
      settled = true
      reject(new Error('Project transfer interrupted. Check the destination before retrying.'))
    })
    worker.send(request)
  })
})

ipcMain.handle(HOSTS_SEND_WORKSTREAM_CHANNEL, async (_event, input: unknown) => {
  if (!input || typeof input !== 'object') throw new Error('Handoff details are required.')
  const raw = input as Record<string, unknown>
  const workstreamId = typeof raw.workstreamId === 'string' ? raw.workstreamId.trim() : ''
  const hostId = typeof raw.hostId === 'string' ? raw.hostId.trim() : ''
  const targetRepoRoot = typeof raw.targetRepoRoot === 'string' ? raw.targetRepoRoot.trim() : ''
  const includeUncommittedPatch = raw.includeUncommittedPatch === true
  if (!workstreamId || /[\0\r\n]/.test(workstreamId)) throw new Error('Workstream ID is required.')
  if (!hostId) throw new Error('Select a saved remote host first.')
  if (!targetRepoRoot || /[\0\r\n]/.test(targetRepoRoot)) throw new Error('Enter a target repository directory on the remote host.')

  const profiles = await listRemoteHostProfiles()
  const profile = profiles.find((entry) => entry.id === hostId)
  if (!profile) throw new Error('Saved host not found.')

  const handoffScript = path.join(repoRoot, 'scripts', 'remote-handoff.mjs')
  if (!existsSync(handoffScript)) {
    throw new Error('Remote handoff helper script was not found in this checkout.')
  }

  const currentSidecarPort = process.env.GOGOAGENT_PORT?.trim() || '43111'
  const args = [
    handoffScript,
    '--workstream', workstreamId,
    '--host', profile.target,
    '--port', String(profile.port),
    '--local-port', currentSidecarPort,
    '--target-dir', targetRepoRoot,
    '--json',
  ]
  args.push(profile.ensureSidecar !== false ? '--ensure-sidecar' : '--no-ensure-sidecar')
  if (profile.remoteDir) args.push('--remote-dir', profile.remoteDir)
  if (includeUncommittedPatch) args.push('--include-patch')

  const childEnv = sanitizedChildEnv({
    ELECTRON_RUN_AS_NODE: '1',
    GOGOAGENT_PORT: currentSidecarPort,
    GOGOAGENT_AUTH_TOKEN_FILE: process.env.GOGOAGENT_AUTH_TOKEN_FILE,
  })

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env: childEnv,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const MAX_HANDOFF_OUTPUT = 2 * 1024 * 1024
    let settled = false
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null
    const terminateChild = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, signal)
          return
        }
      } catch { /* fall back to direct child */ }
      try { child.kill(signal) } catch { /* ignore */ }
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      terminateChild('SIGTERM')
      killEscalationTimer = setTimeout(() => terminateChild('SIGKILL'), 2000)
      killEscalationTimer.unref()
      reject(new Error('Sending workstream timed out after 60s.'))
    }, 60_000)

    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_HANDOFF_OUTPUT) stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_HANDOFF_OUTPUT) stderr += chunk.toString('utf8')
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      if (killEscalationTimer) clearTimeout(killEscalationTimer)
      if (settled) return
      settled = true
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (killEscalationTimer) clearTimeout(killEscalationTimer)
      if (settled) return
      settled = true
      if (code === 0) {
        try {
          resolve(JSON.parse(stdout.trim()))
        } catch {
          reject(new Error(`Invalid handoff response: ${stdout.trim()}`))
        }
      } else {
        const cleanedErr = stderr.trim().replace(/^\[gogoagent\/handoff\]\s*/i, '')
        reject(new Error(cleanedErr || stdout.trim() || `Handoff failed with exit code ${code}`))
      }
    })
  })
})


function clampZoomLevel(level: number) {
  return Math.min(MAX_ZOOM_LEVEL, Math.max(MIN_ZOOM_LEVEL, level))
}

function setWindowZoom(window: BrowserWindow, level: number) {
  appZoomLevel = clampZoomLevel(level)
  window.webContents.setZoomLevel(appZoomLevel)
}

function handleZoomShortcut(window: BrowserWindow, event: ElectronEvent, input: Input) {
  if (input.type !== 'keyDown' || input.isComposing || input.alt) return

  const commandModifier = process.platform === 'darwin' ? input.meta : input.control
  if (!commandModifier) return

  const key = input.key.toLowerCase()
  const isZoomIn = key === '+' || key === '=' || input.code === 'Equal' || input.code === 'NumpadAdd'
  const isZoomOut = key === '-' || key === '_' || input.code === 'Minus' || input.code === 'NumpadSubtract'
  const isReset = key === '0' || key === ')' || input.code === 'Digit0' || input.code === 'Numpad0'
  if (!isZoomIn && !isZoomOut && !isReset) return

  event.preventDefault()
  if (isReset) {
    setWindowZoom(window, 0)
  } else {
    setWindowZoom(window, window.webContents.getZoomLevel() + (isZoomIn ? ZOOM_LEVEL_STEP : -ZOOM_LEVEL_STEP))
  }
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForRenderer(window: BrowserWindow, expression: string, frame = window.webContents.mainFrame) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < 20_000) {
    const ready = await frame.executeJavaScript(`Boolean(${expression})`)
    if (ready) return
    await delay(100)
  }
  throw new Error(`Timed out waiting for screenshot state: ${expression}`)
}

async function captureDemoScreenshots(window: BrowserWindow) {
  if (!screenshotDirectory) return
  await mkdir(screenshotDirectory, { recursive: true })
  await waitForRenderer(window, `document.querySelectorAll('.project-card').length >= 3`)
  const expected: string[] = JSON.parse(process.env.GOGOAGENT_CAPTURE_PROJECT_IDS ?? '[]')
  const capture = async (name: string, rect?: Electron.Rectangle) => {
    const ids: string[] = await window.webContents.executeJavaScript(
      `Array.from(document.querySelectorAll('.project-card'), el => el.dataset.projectId)`,
    )
    if (!expected.length || ids.length !== expected.length || ids.some(id => !expected.includes(id))) {
      throw new Error('Refusing capture outside the demo workstreams.')
    }
    const image = await window.webContents.capturePage(rect)
    await writeFile(path.join(screenshotDirectory, name), image.toPNG())
  }

  await waitForRenderer(window, `
    document.querySelectorAll('.project-live-indicator.live').length === 2 &&
    document.querySelectorAll('.project-input-indicator').length === 1
  `)
  await window.webContents.executeJavaScript(`document.querySelector('.project-input-indicator').click()`)
  await waitForRenderer(window, `document.querySelector('#project-detail[data-view="terminal"] #terminal-host:not(.hidden) .xterm')`)
  await waitForRenderer(window, `document.querySelector('#terminal-tabs.hud-has-approval')`)
  const hudUrl = await window.webContents.executeJavaScript(`document.querySelector('#terminal-hud-frame').src`)
  const hud = window.webContents.mainFrame.frames.find(frame => frame.url === hudUrl)
  if (!hud || !hud.url.startsWith('gogoagent-sandbox://frame/')) throw new Error('Demo HUD unavailable')
  await waitForRenderer(window, `
    document.querySelector('#active-approval-card') &&
    document.querySelectorAll('[data-status="done"] [data-toggle-step]').length === 2
  `, hud)
  await delay(450)
  await capture('overview.png')

  const sidebar = await window.webContents.executeJavaScript(`({
    x: 0, y: 0, width: Math.round(document.querySelector('#sidebar').getBoundingClientRect().width),
    height: Math.ceil(Array.from(document.querySelectorAll('.project-card')).at(-1).getBoundingClientRect().bottom + 14)
  })`)
  await capture('workstreams.png', sidebar)

  // Show one completed step alongside the pending approval without responding.
  window.setContentSize(1200, 940)
  await hud.executeJavaScript(`
    Array.from(document.querySelectorAll('[data-status="done"] [data-toggle-step]')).at(-1).click()
    document.querySelector('[data-toggle-approval-preview][aria-expanded="false"]')?.click()
    document.activeElement.blur()
  `)
  await waitForRenderer(window, `
    document.querySelector('[data-question]') && document.querySelector('#active-approval-card .code-preview') &&
    document.querySelector('#hud-root').scrollHeight <= document.querySelector('#hud-root').clientHeight
  `, hud)
  await delay(250)
  const hudPane = await window.webContents.executeJavaScript(`(() => {
    const { x, y, width, height } = document.querySelector('#terminal-hud-pane').getBoundingClientRect()
    return { x: Math.floor(x - 8), y: Math.floor(y - 8), width: Math.ceil(width + 16), height: Math.ceil(height + 16) }
  })()`)
  await capture('hud.png', hudPane)

  await window.webContents.executeJavaScript(`
    Array.from(document.querySelectorAll('.project-card')).find(card => card.textContent.includes('inventory-web')).click()
  `)
  await waitForRenderer(window, `document.querySelector('#terminal-conversations [data-agent-kind="agy"]')`)
  await window.webContents.executeJavaScript(`document.querySelector('.workstream-view-tab[data-view="terminal"]').click()`)
  await delay(200)
  const toolbar = await window.webContents.executeJavaScript(`(() => {
    const { x, y, width, height } = document.querySelector('.terminal-toolbar').getBoundingClientRect()
    return { x: Math.floor(x - 12), y: Math.floor(y - 12), width: Math.ceil(width + 24), height: Math.ceil(height + 24) }
  })()`)
  await capture('resume.png', toolbar)

  window.setContentSize(1520, 940)
  await window.webContents.executeJavaScript(`
    document.querySelector('#global-launch-toggle[aria-expanded="false"]')?.click();
    document.querySelector('#global-launch-codex').click();
    const directory = document.querySelector('#global-cwd-input');
    directory.value = ${JSON.stringify(process.env.GOGOAGENT_CAPTURE_LAUNCH_DIR)};
    directory.dispatchEvent(new Event('input', { bubbles: true }));
    const task = document.querySelector('#global-task');
    task.value = 'Flag missing columns before import.';
    task.dispatchEvent(new Event('input', { bubbles: true }));
    task.focus();
  `)
  await waitForRenderer(window, `document.querySelector('#launch-location').textContent === 'Local · demo'`)
  await delay(300)
  const launcher = await window.webContents.executeJavaScript(`({
    x: 0, y: 0, width: Math.round(document.querySelector('#sidebar').getBoundingClientRect().width),
    height: Math.ceil(document.querySelector('#global-launch-panel').getBoundingClientRect().bottom + 14)
  })`)
  await capture('launcher.png', launcher)

  if (process.env.GOGOAGENT_CAPTURE_PHONE === '1') {
    await window.webContents.executeJavaScript(`document.querySelector('#phone-toggle')?.click()`)
    await waitForRenderer(window, `Boolean(document.querySelector('#phone-dialog')?.open)`)
    await window.webContents.executeJavaScript(`document.querySelector('#phone-start-button')?.click()`)
    await waitForRenderer(window, `
      !document.querySelector('#phone-online')?.classList.contains('hidden') &&
      Boolean(document.querySelector('#phone-qr-image')?.getAttribute('src')) &&
      document.querySelector('#phone-pairing-code')?.textContent?.trim() !== '—'
    `)
    await delay(250)
    await capture('phone.png')
    await window.webContents.executeJavaScript(`document.querySelector('#phone-stop-button')?.click()`)
    await waitForRenderer(window, `!document.querySelector('#phone-offline')?.classList.contains('hidden')`)
  }
  app.quit()
}

function createWindow() {
  const remoteTarget = process.env.GOGOAGENT_REMOTE_ATTACH === '1' ? process.env.GOGOAGENT_REMOTE_TARGET : undefined
  const partition = remoteTarget
    ? `persist:gogoagent-remote-${createHash('sha256').update(remoteTarget).digest('hex').slice(0, 16)}`
    : undefined
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#0b1020',
    webPreferences: {
      ...(partition ? { partition } : {}),
      preload: path.join(__dirname, 'preload.cjs'),
      // The preload owns the loopback auth token and uses Node APIs for the
      // narrow sidecar bridge. The renderer remains isolated and has no Node.
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
    title: remoteTarget ? `gogoagent · ${remoteTarget}` : 'gogoagent',
  })

  ensureSandboxProtocol(window.webContents.session)
  const ownerId = window.webContents.id
  window.webContents.once('destroyed', () => {
    for (const [id, entry] of sandboxedFrames.entries()) {
      if (entry.ownerId === ownerId) sandboxedFrames.delete(id)
    }
  })

  setWindowZoom(window, appZoomLevel)
  const rendererPath = path.join(__dirname, '../renderer/index.html')
  const allowedRendererUrl = pathToFileURL(rendererPath).href
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, navigationUrl) => {
    try {
      const target = new URL(navigationUrl)
      if (`${target.protocol}//${target.host}${target.pathname}` !== allowedRendererUrl) {
        event.preventDefault()
      }
    } catch {
      event.preventDefault()
    }
  })
  window.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) return
    if (
      event.url !== 'about:srcdoc'
      && !event.url.startsWith('about:srcdoc#')
      && event.url !== 'about:blank'
      && !/^gogoagent-sandbox:\/\/frame\/[a-f0-9]{32}(?:#.*)?$/.test(event.url)
    ) {
      event.preventDefault()
    }
  })
  window.webContents.on('before-input-event', (event, input) => {
    handleZoomShortcut(window, event, input)
  })
  if (screenshotDirectory) {
    window.webContents.once('did-finish-load', () => {
      void captureDemoScreenshots(window).catch((error) => {
        console.error(`[gogoagent/screenshots] ${error instanceof Error ? error.message : String(error)}`)
        app.exit(1)
      })
    })
  }

  window.loadFile(rendererPath)
}

app.whenReady().then(() => {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null)
  }

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
