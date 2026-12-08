import { BrowserWindow, Menu, app, dialog, ipcMain, type Event as ElectronEvent, type Input } from 'electron'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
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
const repoRoot = path.resolve(__dirname, '../../../..')
const screenshotDirectory = process.env.GOGOAGENT_CAPTURE_SCREENSHOTS_DIR?.trim()

if (screenshotDirectory) {
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  if (process.platform === 'linux' && process.env.GOGOAGENT_CAPTURE_NO_SANDBOX === '1') {
    app.commandLine.appendSwitch('no-sandbox')
  }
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

ipcMain.handle(HOSTS_OPEN_CHANNEL, async (_event, id: unknown) => {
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
    }),
  })
  await markRemoteHostOpened(profile.id)
  return { ok: true as const }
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
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      reject(new Error('Sending workstream timed out after 60s.'))
    }, 60_000)

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.once('error', (error) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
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

async function waitForRenderer(window: BrowserWindow, expression: string, timeoutMs = 20_000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const ready = await window.webContents.executeJavaScript(`Boolean(${expression})`)
    if (ready) return
    await delay(100)
  }
  throw new Error(`Timed out waiting for screenshot state: ${expression}`)
}

async function captureDemoScreenshots(window: BrowserWindow) {
  if (!screenshotDirectory) return
  await mkdir(screenshotDirectory, { recursive: true })
  await waitForRenderer(window, `document.querySelectorAll('.project-card').length >= 3`)
  if (process.env.GOGOAGENT_CAPTURE_EXPECT_INPUT === '1') {
    await waitForRenderer(window, `Boolean(document.querySelector('.project-input-indicator'))`)
  }
  await window.webContents.executeJavaScript(`document.querySelector('.project-card')?.click()`)
  await waitForRenderer(window, `
    !document.querySelector('#project-detail')?.classList.contains('hidden') &&
    Boolean(document.querySelector('.timeline-session:not(.timeline-loading)'))
  `)
  if (process.env.GOGOAGENT_CAPTURE_EXPECT_INPUT === '1') {
    await waitForRenderer(window, `
      Array.from(document.querySelectorAll('.terminal-tab small'))
        .some((element) => element.textContent?.includes('needs input')) &&
      Boolean(document.querySelector('#terminal-host:not(.hidden) .xterm-rows'))
    `)
  }
  await delay(450)

  const overview = await window.webContents.capturePage()
  await writeFile(path.join(screenshotDirectory, 'overview.png'), overview.toPNG())

  const recentDirectories = (() => {
    try {
      const parsed = JSON.parse(process.env.GOGOAGENT_CAPTURE_RECENT_DIRECTORIES ?? '[]') as unknown
      return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : []
    } catch {
      return []
    }
  })()
  await window.webContents.executeJavaScript(`
    localStorage.setItem('gogoagent.recentCwds.v1', ${JSON.stringify(JSON.stringify(recentDirectories))});
    const input = document.querySelector('#global-cwd-input');
    if (input instanceof HTMLInputElement) {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    }
  `)
  await waitForRenderer(window, `!document.querySelector('#global-cwd-suggestions')?.classList.contains('hidden')`)
  await delay(250)

  const launcher = await window.webContents.capturePage()
  await writeFile(path.join(screenshotDirectory, 'launcher.png'), launcher.toPNG())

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
    const phone = await window.webContents.capturePage()
    await writeFile(path.join(screenshotDirectory, 'phone.png'), phone.toPNG())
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
    width: screenshotDirectory ? 1440 : 1200,
    height: screenshotDirectory ? 960 : 800,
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
    if (event.url !== 'about:srcdoc' && event.url !== 'about:blank') {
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
