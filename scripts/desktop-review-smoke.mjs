#!/usr/bin/env node

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '..')
const desktopDir = path.join(repoRoot, 'apps', 'desktop')
const sidecarEntry = path.join(repoRoot, 'services', 'sidecar', 'dist', 'services', 'sidecar', 'src', 'index.js')
const electronCli = path.join(desktopDir, 'node_modules', 'electron', 'cli.js')

const SAMPLE_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function createSolidPng(width, height) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const rowSize = 1 + width * 3
  const raw = Buffer.alloc(rowSize * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowSize
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      raw[rowStart + 1 + x * 3] = (x * 255) / Math.max(1, width)
      raw[rowStart + 2 + x * 3] = (y * 255) / Math.max(1, height)
      raw[rowStart + 3 + x * 3] = 160
    }
  }
  const idat = zlib.deflateSync(raw)
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((error) => error ? reject(error) : resolve(port))
    })
  })
}

async function waitFor(predicate, label, timeoutMs = 15_000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await predicate()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  const detail = lastError instanceof Error ? `: ${lastError.message}` : ''
  throw new Error(`Timed out waiting for ${label}${detail}`)
}

async function requestJson(baseUrl, route, authToken, options = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method: options.method ?? 'GET',
    headers: {
      authorization: `Bearer ${authToken}`,
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await response.text()
  const json = text ? JSON.parse(text) : null
  if (!response.ok) {
    throw new Error(`${options.method ?? 'GET'} ${route} -> ${response.status}: ${text}`)
  }
  return json
}

async function seedClaudeSession(tempHome, repoDir, sessionId, userPrompt, updatedAtIso) {
  const slug = repoDir.replace(/[^A-Za-z0-9]/g, '-')
  const projectDir = path.join(tempHome, '.claude', 'projects', slug)
  await mkdir(projectDir, { recursive: true })
  const sessionPath = path.join(projectDir, `${sessionId}.jsonl`)
  const startedAt = new Date(Date.parse(updatedAtIso) - 30_000).toISOString()
  const lines = [
    JSON.stringify({
      type: 'user',
      uuid: `${sessionId}-u1`,
      sessionId,
      cwd: repoDir,
      timestamp: startedAt,
      message: { role: 'user', content: userPrompt },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: `${sessionId}-a1`,
      sessionId,
      cwd: repoDir,
      timestamp: updatedAtIso,
      message: { role: 'assistant', content: [{ type: 'text', text: `Completed work for ${path.basename(repoDir)}.` }] },
    }),
  ]
  await writeFile(sessionPath, `${lines.join('\n')}\n`, 'utf8')
}

function createSidecarProxy(targetPort) {
  const archiveHolds = new Map()
  const archiveFails = new Set()
  let stripTerminalWorkstreamForCwd = null

  function setStripTerminalWorkstreamForCwd(cwd) {
    stripTerminalWorkstreamForCwd = cwd
  }

  function holdArchive(workstreamId) {
    let release
    let notifyArrived
    const arrived = new Promise((resolve) => { notifyArrived = resolve })
    const gate = new Promise((resolve) => { release = resolve })
    archiveHolds.set(workstreamId, { gate, release, notifyArrived })
    return {
      arrived,
      release: () => {
        archiveHolds.delete(workstreamId)
        release()
      },
    }
  }

  function failArchive(workstreamId, enabled) {
    if (enabled) archiveFails.add(workstreamId)
    else archiveFails.delete(workstreamId)
  }

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    const archiveMatch = req.method === 'POST' ? parsed.pathname.match(/^\/workstreams\/([^/]+)\/archive$/) : null
    if (archiveMatch) {
      const workstreamId = decodeURIComponent(archiveMatch[1])
      const hold = archiveHolds.get(workstreamId)
      if (hold) {
        hold.notifyArrived()
        await hold.gate
      }
      if (archiveFails.has(workstreamId)) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Simulated archive failure' }))
        return
      }
    }

    const isCreateTerminal = req.method === 'POST' && parsed.pathname === '/terminals' && stripTerminalWorkstreamForCwd
    const upstream = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (upstreamRes) => {
        if (isCreateTerminal) {
          const chunks = []
          upstreamRes.on('data', (chunk) => chunks.push(chunk))
          upstreamRes.on('end', () => {
            try {
              const record = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              if (record && record.cwd === stripTerminalWorkstreamForCwd) {
                delete record.workstreamId
              }
              const body = Buffer.from(JSON.stringify(record), 'utf8')
              const headers = { ...upstreamRes.headers, 'content-length': String(body.length) }
              delete headers['transfer-encoding']
              res.writeHead(upstreamRes.statusCode ?? 200, headers)
              res.end(body)
            } catch {
              res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
              res.end(Buffer.concat(chunks))
            }
          })
          return
        }
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        if ((upstreamRes.headers['content-type'] ?? '').includes('text/event-stream')) {
          res.flushHeaders()
        }
        upstreamRes.pipe(res)
      },
    )
    upstream.on('error', (error) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: error.message }))
      } else {
        res.destroy()
      }
    })
    req.pipe(upstream)
  })

  return { server, holdArchive, failArchive, setStripTerminalWorkstreamForCwd }
}

class CdpClient {
  constructor(ws) {
    this.ws = ws
    this.nextId = 1
    this.pending = new Map()
    this.events = []
    this.consoleErrors = []
    this.cspViolations = []
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data))
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id)
        if (entry) {
          this.pending.delete(msg.id)
          if (msg.error) entry.reject(new Error(`CDP ${msg.error.message}`))
          else entry.resolve(msg.result)
        }
        return
      }
      this.events.push(msg)
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const text = (msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')
        this.consoleErrors.push(text)
        if (/content security policy|img-src|refused to load/i.test(text)) {
          this.cspViolations.push(text)
        }
      } else if (msg.method === 'Log.entryAdded') {
        const text = msg.params?.entry?.text ?? ''
        if (/content security policy|img-src|refused to load/i.test(text)) {
          this.cspViolations.push(text)
        }
      }
    })
  }

  send(method, params = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (result.exceptionDetails) {
      const desc = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Evaluation failed'
      throw new Error(`Renderer eval failed: ${desc}`)
    }
    return result.result?.value
  }

  close() {
    try { this.ws.close() } catch { /* ignore */ }
  }
}

async function launchElectronSession({ tempHome, profileDir, proxyPort, authTokenPath, pathDirs, extraEnv = {} }) {
  const cdpPort = await findFreePort()
  const args = [
    electronCli,
    '.',
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${cdpPort}`,
    ...(process.platform === 'linux'
      ? ['--ozone-platform=headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
      : []),
  ]
  const env = {
    HOME: tempHome,
    USER: 'review-test',
    LANG: 'en_US.UTF-8',
    XDG_CONFIG_HOME: path.join(tempHome, '.config'),
    XDG_CACHE_HOME: path.join(tempHome, '.cache'),
    PATH: pathDirs.join(path.delimiter),
    SHELL: '/bin/sh',
    GOGOAGENT_PORT: String(proxyPort),
    GOGOAGENT_AUTH_TOKEN_FILE: authTokenPath,
    GOGOAGENT_TEST_PATH_ONLY_EDITORS: '1',
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    ...extraEnv,
  }
  const stderrLines = []
  const child = spawn(process.execPath, args, {
    cwd: desktopDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stderr.on('data', (chunk) => { stderrLines.push(String(chunk)) })

  const pageTarget = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
    if (!res.ok) return null
    const list = await res.json()
    return list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl && /index\.html/.test(item.url ?? ''))
  }, 'Electron CDP page target', 20_000)

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
  await waitFor(() => ws.readyState === WebSocket.OPEN, 'CDP WebSocket open', 10_000)
  const cdp = new CdpClient(ws)
  await cdp.send('Runtime.enable')
  await cdp.send('Log.enable')
  await cdp.send('Page.enable')
  await cdp.eval(`(() => {
    window.__cspViolations = []
    document.addEventListener('securitypolicyviolation', (event) => {
      window.__cspViolations.push({
        directive: event.violatedDirective,
        effectiveDirective: event.effectiveDirective,
        blockedURI: event.blockedURI,
      })
    })
    return true
  })()`)
  await waitFor(async () => {
    return await cdp.eval(`document.querySelectorAll('#projects-list .project-card').length >= 4`)
  }, 'workstream cards rendered', 15_000)

  async function stop() {
    cdp.close()
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await Promise.race([
        once(child, 'exit'),
        new Promise((resolve) => setTimeout(resolve, 4000)),
      ])
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await once(child, 'exit')
      }
    }
  }

  return { child, cdp, stop, stderrLines }
}

async function createStubEditor(dir, commandName, editorLabel, logFile) {
  await mkdir(dir, { recursive: true })
  const binPath = path.join(dir, commandName)
  await writeFile(
    binPath,
    `#!${process.execPath}
const fs = require('node:fs')
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ editor: ${JSON.stringify(editorLabel)}, args: process.argv.slice(2) }) + '\\n', 'utf8')
process.exit(0)
`,
    'utf8',
  )
  await chmod(binPath, 0o755)
}

async function readStubLaunches(logFile) {
  try {
    const raw = await readFile(logFile, 'utf8')
    return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

const tempHome = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-desktop-review-'))
const authTokenPath = path.join(tempHome, 'sidecar.token')
const ideLogFile = path.join(tempHome, 'stub-ide-launches.jsonl')
let sidecar = null
let proxyServer = null
let activeElectron = null
let sidecarOutput = ''

try {
  // 1. Seed 4 fictional workstream git repos with valid PNGs + outside file.
  const reposRoot = path.join(tempHome, 'repos')
  const outsideFile = path.join(tempHome, 'outside-secret.txt')
  await writeFile(outsideFile, 'TOP SECRET OUTSIDE WORKSTREAM\n', 'utf8')
  const repos = [
    { key: 'alpha', dir: path.join(reposRoot, 'alpha-service'), title: 'Alpha Service', minutesAgo: 1 },
    { key: 'beta', dir: path.join(reposRoot, 'beta-dashboard'), title: 'Beta Dashboard', minutesAgo: 2 },
    { key: 'gamma', dir: path.join(reposRoot, 'gamma-worker'), title: 'Gamma Worker', minutesAgo: 3 },
    { key: 'delta', dir: path.join(reposRoot, 'delta-long'), title: 'Delta Very Long Workstream Title That Truncates In Sidebar Layout', minutesAgo: 4 },
  ]
  const widePng = createSolidPng(2000, 1400)
  for (const repo of repos) {
    await mkdir(repo.dir, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo.dir })
    await writeFile(path.join(repo.dir, 'README.md'), `# ${repo.title}\n\nNotes for ${repo.key}.\n`, 'utf8')
    await writeFile(path.join(repo.dir, 'preview-68b.png'), SAMPLE_1X1_PNG)
    await writeFile(path.join(repo.dir, 'wide-diagram.png'), widePng)
    const updatedAt = new Date(Date.now() - repo.minutesAgo * 60_000).toISOString()
    await seedClaudeSession(tempHome, repo.dir, `sess-${repo.key}`, `Work on ${repo.title}`, updatedAt)
  }

  // Create 0, 1, and 3 stub IDE PATH directories.
  const bin0 = path.join(tempHome, 'bin-0')
  const bin1 = path.join(tempHome, 'bin-1')
  const bin3 = path.join(tempHome, 'bin-3')
  await mkdir(bin0, { recursive: true })
  await createStubEditor(bin1, 'code', 'VS Code', ideLogFile)
  await createStubEditor(bin3, 'code', 'VS Code', ideLogFile)
  await createStubEditor(bin3, 'cursor', 'Cursor', ideLogFile)
  await createStubEditor(bin3, 'antigravity', 'Antigravity', ideLogFile)

  // Agent commands exist only in the terminal host's login shell, separate from Electron.
  const agentBin = path.join(tempHome, 'agents')
  const loginShell = path.join(tempHome, 'bash')
  await createStubEditor(agentBin, 'codex', 'Unexpected agent launch', ideLogFile)
  await writeFile(path.join(agentBin, 'claude'), 'not executable')
  await writeFile(loginShell, `#!/bin/sh
if [ "$1" = "-lc" ]; then
  echo "login profile output"
  export PATH="$HOME/agents"
  exec /bin/bash --noprofile --norc -c "$2"
fi
exec /bin/sh "$@"
`, { mode: 0o755 })

  // 2. Start real sidecar + controllable proxy.
  const sidecarPort = await findFreePort()
  const proxyPort = await findFreePort()
  const sidecarBase = `http://127.0.0.1:${sidecarPort}`
  const sidecarEnv = {
    HOME: tempHome,
    USER: 'review-test',
    LANG: 'en_US.UTF-8',
    XDG_CONFIG_HOME: path.join(tempHome, '.config'),
    XDG_CACHE_HOME: path.join(tempHome, '.cache'),
    PATH: ['/usr/bin', '/bin'].join(path.delimiter),
    SHELL: loginShell,
    GOGOAGENT_PORT: String(sidecarPort),
    GOGOAGENT_AUTH_TOKEN_FILE: authTokenPath,
    GOGOAGENT_SNAPSHOT_CACHE_MS: '0',
  }
  sidecar = spawn(process.execPath, [sidecarEntry], {
    cwd: tempHome,
    env: sidecarEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  sidecar.stdout.on('data', (chunk) => { sidecarOutput += String(chunk) })
  sidecar.stderr.on('data', (chunk) => { sidecarOutput += String(chunk) })

  await waitFor(async () => {
    const res = await fetch(`${sidecarBase}/health`)
    return res.ok
  }, 'sidecar health', 20_000)
  const authToken = (await readFile(authTokenPath, 'utf8')).trim()

  assert.equal((await fetch(sidecarBase + '/terminals/available-agents')).status, 401)
  assert.deepEqual(await requestJson(sidecarBase, '/terminals/available-agents', authToken), ['codex'])
  assert.deepEqual(await readStubLaunches(ideLogFile), [], 'discovery must not run agent commands')
  const proxy = createSidecarProxy(sidecarPort)
  proxyServer = proxy.server
  await new Promise((resolve, reject) => {
    proxyServer.once('error', reject)
    proxyServer.listen(proxyPort, '127.0.0.1', resolve)
  })

  // Rename seeded workstreams to known deterministic names via sidecar API.
  const snapshot = await requestJson(sidecarBase, '/snapshot', authToken)
  const wsByKey = {}
  for (const repo of repos) {
    const found = snapshot.workstreams.find((w) => w.repoRoot === repo.dir)
    assert.ok(found, `expected workstream for ${repo.key}`)
    const renamed = await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(found.id)}/name`, authToken, {
      method: 'POST',
      body: { name: repo.title },
    })
    wsByKey[repo.key] = renamed.project
  }

  // Seed a hidden pinned workstream ID in sidecar workspace UI so we verify pin reorder leaves it untouched.
  await requestJson(sidecarBase, '/workspace-ui-state', authToken, {
    method: 'PATCH',
    body: { pinnedWorkstreamIds: ['ws-hidden-pin'] },
  })

  // =========================================================================
  // Session 1: 3 stub IDEs (VS Code, Cursor, Antigravity)
  // Covers: PNG CSP + dimensions, Reader image zoom/scroll memory, closed-terminal
  // Reader restore/refresh + root guard, pending-archive edit guard, out-of-order
  // archive Undo + failure fallback, sidebar truncation stability, pin drag & Alt+↑/↓,
  // 3-IDE preferred choice + switcher + right-click + moved-project guard.
  // =========================================================================
  const sharedProfileDir = path.join(tempHome, 'profile-main')
  activeElectron = await launchElectronSession({
    tempHome,
    profileDir: sharedProfileDir,
    proxyPort,
    authTokenPath,
    pathDirs: [bin3],
  })
  const { cdp } = activeElectron

  async function selectWorkstreamCard(id) {
    await cdp.eval(`(() => {
      const card = document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(id)}) + ']')
      if (!card) throw new Error('Card not found: ' + ${JSON.stringify(id)})
      card.click()
      return true
    })()`)
    await waitFor(async () => {
      return await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(id)} && !document.querySelector('#project-detail').classList.contains('awaiting-detail')`)
    }, `select workstream ${id}`)
  }

  // --- Check A: Blocker — Binary PNG renders via blob: with zero CSP violations + exact dimensions ---
  await selectWorkstreamCard(wsByKey.alpha.id)
  await cdp.eval(`(() => {
    document.querySelector('.workstream-view-tab[data-view="reader"]').click()
    const input = document.querySelector('#file-reader-path')
    input.value = 'preview-68b.png'
    document.querySelector('#file-reader-form').requestSubmit()
  })()`)
  const png1 = await waitFor(async () => {
    return await cdp.eval(`(() => {
      const img = document.querySelector('#file-reader-content .reader-image img')
      if (!img || !img.complete || img.naturalWidth === 0) return null
      return {
        width: img.naturalWidth,
        height: img.naturalHeight,
        src: img.src,
        meta: document.querySelector('#file-reader-meta').textContent,
        status: document.querySelector('#file-reader-status').textContent,
      }
    })()`)
  }, '68-byte PNG render in Reader')
  assert.equal(png1.width, 1, '68-byte PNG naturalWidth must be 1')
  assert.equal(png1.height, 1, '68-byte PNG naturalHeight must be 1')
  assert.ok(png1.src.startsWith('blob:'), `expected blob: image URL, got ${png1.src}`)
  assert.equal(png1.status, '', 'Reader status must be empty on valid PNG')
  const domCsp1 = await cdp.eval(`window.__cspViolations`)
  assert.deepEqual(domCsp1, [], 'no DOM securitypolicyviolation events allowed')
  assert.deepEqual(cdp.cspViolations, [], 'no CDP CSP violation logs allowed')
  console.log('[desktop-review] ✓ binary PNG preview rendered (1×1) via blob: with zero CSP violations')

  // --- Check B: Reader image view memory (fit/actual-size + scroll restored per workstream & image, reset on file change) ---
  await cdp.eval(`(() => {
    document.querySelector('#file-reader-path-toggle').click()
    const input = document.querySelector('#file-reader-path')
    input.value = 'wide-diagram.png'
    document.querySelector('#file-reader-form').requestSubmit()
  })()`)
  const wide1 = await waitFor(async () => {
    return await cdp.eval(`(() => {
      const img = document.querySelector('#file-reader-content .reader-image img')
      if (!img || img.naturalWidth !== 2000) return null
      return { width: img.naturalWidth, height: img.naturalHeight, actual: img.parentElement.classList.contains('actual-size') }
    })()`)
  }, 'wide 2000x1400 PNG render')
  assert.equal(wide1.width, 2000)
  assert.equal(wide1.height, 1400)
  assert.equal(wide1.actual, false, 'new image opens in fit-to-window mode')

  // Switch to actual size and scroll naturally inside the viewport.
  const scrolled = await cdp.eval(`(async () => {
    const btn = document.querySelector('#file-reader-image-size')
    btn.click()
    const vp = document.querySelector('#file-reader-content .reader-image')
    vp.scrollLeft = 320
    vp.scrollTop = 210
    vp.dispatchEvent(new Event('scroll'))
    await new Promise((r) => requestAnimationFrame(() => r()))
    return { actual: vp.classList.contains('actual-size'), left: Math.round(vp.scrollLeft), top: Math.round(vp.scrollTop), label: btn.textContent }
  })()`)
  assert.equal(scrolled.actual, true)
  assert.equal(scrolled.label, 'Fit to window')
  assert.ok(scrolled.left >= 200 && scrolled.top >= 150, `expected natural non-zero scroll offsets, got ${JSON.stringify(scrolled)}`)

  // Switch to beta and return to alpha Reader -> actual size & exact scrollLeft/scrollTop restored!
  await selectWorkstreamCard(wsByKey.beta.id)
  await selectWorkstreamCard(wsByKey.alpha.id)
  await cdp.eval(`document.querySelector('.workstream-view-tab[data-view="reader"]').click()`)
  const restoredImg = await waitFor(async () => {
    return await cdp.eval(`(() => {
      const vp = document.querySelector('#file-reader-content .reader-image')
      const img = vp?.querySelector('img')
      if (!img || img.naturalWidth !== 2000) return null
      if (Math.round(vp.scrollLeft) === 0 && Math.round(vp.scrollTop) === 0) return null
      return {
        actual: vp.classList.contains('actual-size'),
        left: Math.round(vp.scrollLeft),
        top: Math.round(vp.scrollTop),
        label: document.querySelector('#file-reader-image-size').textContent,
      }
    })()`)
  }, 'restored actual-size image with scroll offsets')
  assert.equal(restoredImg.actual, true, 'returning to the same image in the same workstream restores Actual size')
  assert.equal(restoredImg.label, 'Fit to window')
  assert.ok(Math.abs(restoredImg.left - scrolled.left) <= 2, `scrollLeft mismatch: expected ~${scrolled.left}, got ${restoredImg.left}`)
  assert.ok(Math.abs(restoredImg.top - scrolled.top) <= 2, `scrollTop mismatch: expected ~${scrolled.top}, got ${restoredImg.top}`)

  // Open a different file -> resets to fit-to-window.
  await cdp.eval(`(() => {
    document.querySelector('#file-reader-path-toggle').click()
    const input = document.querySelector('#file-reader-path')
    input.value = 'preview-68b.png'
    document.querySelector('#file-reader-form').requestSubmit()
  })()`)
  const resetImg = await waitFor(async () => {
    return await cdp.eval(`(() => {
      const vp = document.querySelector('#file-reader-content .reader-image')
      const img = vp?.querySelector('img')
      if (!img || img.naturalWidth !== 1) return null
      return { actual: vp.classList.contains('actual-size'), label: document.querySelector('#file-reader-image-size').textContent }
    })()`)
  }, 'different image reset to fit')
  assert.equal(resetImg.actual, false, 'switching to a different file resets to fit-to-window')
  assert.equal(resetImg.label, 'Actual size')
  console.log('[desktop-review] ✓ Reader remembers fit/actual-size & scroll per workstream+image and resets on file change')

  // --- Check C: Finding #3 — Closed-terminal Reader restore & refresh + workstream root access check ---
  const termA = await requestJson(sidecarBase, '/terminals', authToken, {
    method: 'POST',
    body: { kind: 'shell', cwd: repos[0].dir, workstreamId: wsByKey.alpha.id, title: 'Alpha Shell' },
  })
  // Wait for renderer to know about termA and make it active on Alpha.
  await waitFor(async () => {
    return await cdp.eval(`(() => {
      document.querySelector('.workstream-view-tab[data-view="terminal"]').click()
      return Boolean(document.querySelector('#terminal-tabs button'))
    })()`)
  }, 'Alpha terminal visible in desktop')

  // Open preview-68b.png from Reader recent list while termA is active so readerTerminalId captures termA.id.
  await cdp.eval(`document.querySelector('.workstream-view-tab[data-view="reader"]').click()`)
  await waitFor(async () => {
    return await cdp.eval(`(() => {
      const details = document.querySelector('#reader-recent-files')
      if (details) details.open = true
      const items = [...document.querySelectorAll('#reader-recent-list button')]
      const target = items.find((b) => (b.textContent ?? '').includes('preview-68b.png'))
      if (!target) return false
      target.click()
      return true
    })()`)
  }, 'open PNG from recent list with active terminal')
  await waitFor(async () => {
    return await cdp.eval(`document.querySelector('#file-reader-content .reader-image img')?.naturalWidth === 1`)
  }, 'PNG loaded while terminal open')

  // Switch to Beta, close Alpha's terminal, wait for close to propagate, then return to Alpha Reader.
  await selectWorkstreamCard(wsByKey.beta.id)
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(termA.id)}/close`, authToken, { method: 'POST' })
  await waitFor(async () => {
    return await cdp.eval(`!document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.alpha.id)}) + '] .project-live-indicator.live')`)
  }, 'Alpha terminal closed in desktop')

  await selectWorkstreamCard(wsByKey.alpha.id)
  await cdp.eval(`document.querySelector('.workstream-view-tab[data-view="reader"]').click()`)
  const restoredAfterClose = await waitFor(async () => {
    return await cdp.eval(`(() => {
      const img = document.querySelector('#file-reader-content .reader-image img')
      const status = document.querySelector('#file-reader-status').textContent ?? ''
      if (status && !/opening/i.test(status)) return { error: status }
      if (!img || img.naturalWidth !== 1) return null
      return { width: img.naturalWidth, status }
    })()`)
  }, 'PNG restored after terminal closed')
  assert.equal(restoredAfterClose.error, undefined, `unexpected restore error: ${restoredAfterClose.error}`)
  assert.equal(restoredAfterClose.width, 1)

  // Click Refresh after terminal closed -> still succeeds without error.
  await cdp.eval(`document.querySelector('#file-reader-refresh').click()`)
  await new Promise((resolve) => setTimeout(resolve, 250))
  const refreshedAfterClose = await waitFor(async () => {
    return await cdp.eval(`(() => {
      const img = document.querySelector('#file-reader-content .reader-image img')
      const status = document.querySelector('#file-reader-status').textContent ?? ''
      if (status && /opening/i.test(status)) return null
      return { width: img?.naturalWidth ?? 0, status }
    })()`)
  }, 'PNG refreshed after terminal closed')
  assert.equal(refreshedAfterClose.status, '', `unexpected refresh error: ${refreshedAfterClose.status}`)
  assert.equal(refreshedAfterClose.width, 1)

  // Verify workstream root access checks still block files outside the workstream.
  await cdp.eval(`(() => {
    document.querySelector('#file-reader-path-toggle').click()
    const input = document.querySelector('#file-reader-path')
    input.value = ${JSON.stringify(outsideFile)}
    document.querySelector('#file-reader-form').requestSubmit()
  })()`)
  const outsideError = await waitFor(async () => {
    return await cdp.eval(`(() => {
      const text = document.querySelector('#file-reader-status').textContent ?? ''
      return text && !/opening/i.test(text) ? text : null
    })()`)
  }, 'outside-workstream read rejection')
  assert.ok(/outside|allowed|workstream|cannot read|permission/i.test(outsideError), `expected access rejection, got: ${outsideError}`)
  console.log('[desktop-review] ✓ closed-terminal Reader restore & refresh succeed while root access checks remain enforced')

  // --- Check D: Sidebar UX — Archive button reserves space (no title width jump on focus) ---
  const titleWidths = await cdp.eval(`(() => {
    const card = document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.delta.id)}) + ']')
    const title = card.querySelector('.session-card-title')
    const archiveBtn = card.querySelector('.project-archive-button')
    document.body.focus()
    const atRest = title.getBoundingClientRect().width
    const restDisplay = getComputedStyle(archiveBtn).display
    card.focus()
    const onFocus = title.getBoundingClientRect().width
    return { atRest, onFocus, restDisplay }
  })()`)
  assert.notEqual(titleWidths.restDisplay, 'none', 'Archive button must reserve space rather than using display: none')
  assert.ok(Math.abs(titleWidths.atRest - titleWidths.onFocus) < 0.5, `title width jumped on focus: ${JSON.stringify(titleWidths)}`)
  console.log('[desktop-review] ✓ sidebar Archive button reserves space so long titles keep identical truncation')

  // --- Check E: Finding #1 — Pending-archive edit guard (rename, handoff/status, document) while other workstreams stay editable ---
  await selectWorkstreamCard(wsByKey.alpha.id)
  await cdp.eval(`document.querySelector('.workstream-view-tab[data-view="overview"]').click()`)
  await waitFor(async () => {
    return await cdp.eval(`!document.querySelector('#document-edit-button').disabled`)
  }, 'Alpha document loaded and editable before archive')

  const holdAlpha1 = proxy.holdArchive(wsByKey.alpha.id)
  await cdp.eval(`(() => {
    const btn = document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.alpha.id)}) + '] .project-archive-button')
    btn.click()
  })()`)
  await holdAlpha1.arrived

  const alphaPendingGuard = await cdp.eval(`(() => {
    const titleBtn = document.querySelector('#detail-title')
    const renameBtn = document.querySelector('#rename-workstream-button')
    const stateBtn = document.querySelector('#state-edit-button')
    const docEditBtn = document.querySelector('#document-edit-button')
    const docDraftBtn = document.querySelector('#document-draft-button')
    titleBtn.click()
    stateBtn.click()
    docEditBtn.click()
    return {
      titleDisabled: titleBtn.hasAttribute('disabled'),
      renameDisabled: renameBtn.disabled,
      stateDisabled: stateBtn.disabled,
      docEditDisabled: docEditBtn.disabled,
      docDraftDisabled: docDraftBtn.disabled,
      renameOpen: !document.querySelector('#rename-input').classList.contains('hidden'),
      stateOpen: !document.querySelector('#workstream-state-form').classList.contains('hidden'),
      docOpen: !document.querySelector('#document-form').classList.contains('hidden'),
    }
  })()`)
  assert.equal(alphaPendingGuard.titleDisabled, true)
  assert.equal(alphaPendingGuard.renameDisabled, true)
  assert.equal(alphaPendingGuard.stateDisabled, true)
  assert.equal(alphaPendingGuard.docEditDisabled, true)
  assert.equal(alphaPendingGuard.docDraftDisabled, true)
  assert.equal(alphaPendingGuard.renameOpen, false, 'rename must not open while archive is pending')
  assert.equal(alphaPendingGuard.stateOpen, false, 'status edit must not open while archive is pending')
  assert.equal(alphaPendingGuard.docOpen, false, 'document edit must not open while archive is pending')

  // Switch to Beta while Alpha's archive is STILL pending -> Beta remains editable!
  await selectWorkstreamCard(wsByKey.beta.id)
  await waitFor(async () => await cdp.eval(`!document.querySelector('#document-edit-button').disabled`), 'Beta editable while Alpha archive pending')
  const betaEditable = await cdp.eval(`(() => {
    document.querySelector('#detail-title').click()
    const renameOpen = !document.querySelector('#rename-input').classList.contains('hidden')
    document.querySelector('#rename-cancel-button').click()
    return {
      renameOpen,
      stateDisabled: document.querySelector('#state-edit-button').disabled,
      docEditDisabled: document.querySelector('#document-edit-button').disabled,
    }
  })()`)
  assert.equal(betaEditable.renameOpen, true, 'other workstream must remain renameable while Alpha archive is pending')
  assert.equal(betaEditable.stateDisabled, false)
  assert.equal(betaEditable.docEditDisabled, false)

  // Release Alpha archive, verify Undo shows Alpha's name, then restore Alpha via Undo.
  holdAlpha1.release()
  const undoAfterAlpha = await waitFor(async () => {
    return await cdp.eval(`(() => {
      const btn = document.querySelector('#undo-archive')
      if (btn.classList.contains('hidden')) return null
      return { id: btn.dataset.projectId, text: btn.textContent }
    })()`)
  }, 'Undo shown for Alpha')
  assert.equal(undoAfterAlpha.id, wsByKey.alpha.id)
  assert.equal(undoAfterAlpha.text, `Archived ${wsByKey.alpha.name} · Undo`)
  await cdp.eval(`document.querySelector('#undo-archive').click()`)
  await waitFor(async () => {
    return await cdp.eval(`Boolean(document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.alpha.id)}) + ']'))`)
  }, 'Alpha restored via Undo')
  console.log('[desktop-review] ✓ pending-archive edit guard protects Alpha while Beta stays editable')

  // --- Check F: Finding #2 — Out-of-order archive Undo (Delayed A, Fast B -> Undo restores B only) + failure fallback ---
  const holdAlpha2 = proxy.holdArchive(wsByKey.alpha.id)
  await cdp.eval(`(() => {
    document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.alpha.id)}) + '] .project-archive-button').click()
    document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.beta.id)}) + '] .project-archive-button').click()
  })()`)
  await holdAlpha2.arrived
  const undoAfterB = await waitFor(async () => {
    return await cdp.eval(`(() => {
      const btn = document.querySelector('#undo-archive')
      if (btn.classList.contains('hidden')) return null
      return { id: btn.dataset.projectId, text: btn.textContent }
    })()`)
  }, 'Undo shown for Beta before Alpha resolves')
  assert.equal(undoAfterB.id, wsByKey.beta.id)
  assert.equal(undoAfterB.text, `Archived ${wsByKey.beta.name} · Undo`)

  // Release delayed Alpha -> Undo MUST STILL target Beta!
  holdAlpha2.release()
  await waitFor(async () => {
    return await cdp.eval(`!document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.alpha.id)}) + ']')`)
  }, 'delayed Alpha removed from active list')
  const undoAfterLateA = await cdp.eval(`(() => {
    const btn = document.querySelector('#undo-archive')
    return { hidden: btn.classList.contains('hidden'), id: btn.dataset.projectId, text: btn.textContent }
  })()`)
  assert.equal(undoAfterLateA.hidden, false)
  assert.equal(undoAfterLateA.id, wsByKey.beta.id, 'late Alpha response must not overwrite Undo target Beta')
  assert.equal(undoAfterLateA.text, `Archived ${wsByKey.beta.name} · Undo`)

  // Clicking Undo restores Beta ONLY (Alpha stays archived until restored separately).
  await cdp.eval(`document.querySelector('#undo-archive').click()`)
  await waitFor(async () => {
    return await cdp.eval(`Boolean(document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.beta.id)}) + ']'))`)
  }, 'Beta restored by Undo')
  const snapAfterUndoB = await requestJson(sidecarBase, '/snapshot', authToken)
  const betaNow = snapAfterUndoB.workstreams.find((w) => w.id === wsByKey.beta.id)
  const alphaNow = snapAfterUndoB.workstreams.find((w) => w.id === wsByKey.alpha.id)
  assert.ok(!betaNow?.archivedAt, 'Beta must be restored')
  assert.ok(Boolean(alphaNow?.archivedAt), 'Alpha must still be archived')

  // Pop Undo again to restore Alpha too!
  const undoPoppedToA = await cdp.eval(`document.querySelector('#undo-archive').dataset.projectId`)
  assert.equal(undoPoppedToA, wsByKey.alpha.id)
  await cdp.eval(`document.querySelector('#undo-archive').click()`)
  await waitFor(async () => {
    return await cdp.eval(`Boolean(document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.alpha.id)}) + ']'))`)
  }, 'Alpha restored on second Undo')

  // Now test failure fallback: A succeeds, B fails -> Undo stays on A!
  proxy.failArchive(wsByKey.beta.id, true)
  await cdp.eval(`document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.alpha.id)}) + '] .project-archive-button').click()`)
  await waitFor(async () => {
    return await cdp.eval(`document.querySelector('#undo-archive').dataset.projectId === ${JSON.stringify(wsByKey.alpha.id)}`)
  }, 'Alpha archived before Beta failure')
  await cdp.eval(`document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.beta.id)}) + '] .project-archive-button').click()`)
  await waitFor(async () => {
    return await cdp.eval(`/Archive failed/i.test(document.querySelector('#app-notice').textContent ?? '')`)
  }, 'Beta archive failure notice')
  proxy.failArchive(wsByKey.beta.id, false)
  const undoAfterBFail = await cdp.eval(`(() => {
    const btn = document.querySelector('#undo-archive')
    return { hidden: btn.classList.contains('hidden'), id: btn.dataset.projectId, text: btn.textContent }
  })()`)
  assert.equal(undoAfterBFail.hidden, false)
  assert.equal(undoAfterBFail.id, wsByKey.alpha.id, 'failed Beta archive must leave Alpha undoable')
  await cdp.eval(`document.querySelector('#undo-archive').click()`)
  await waitFor(async () => {
    return await cdp.eval(`Boolean(document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.alpha.id)}) + ']'))`)
  }, 'Alpha restored after Beta failure')
  console.log('[desktop-review] ✓ out-of-order archive Undo restores B only and preserves A when B fails')

  // --- Check G: Pin drag-to-reorder & Alt+↑/↓ persist across reload (keeping hidden pin & other group intact) ---
  // Start live terminals on alpha & beta so we have 2 live pins + 2 inactive pins (gamma & delta) + 1 hidden pin.
  const liveTermAlpha = await requestJson(sidecarBase, '/terminals', authToken, {
    method: 'POST',
    body: { kind: 'shell', cwd: repos[0].dir, workstreamId: wsByKey.alpha.id, title: 'Live Alpha' },
  })
  const liveTermBeta = await requestJson(sidecarBase, '/terminals', authToken, {
    method: 'POST',
    body: { kind: 'shell', cwd: repos[1].dir, workstreamId: wsByKey.beta.id, title: 'Live Beta' },
  })
  await waitFor(async () => {
    return await cdp.eval(`document.querySelectorAll('#projects-list .project-live-indicator.live').length === 2`)
  }, 'two live workstreams shown in sidebar')

  // Pin alpha, beta (live group) and gamma, delta (inactive group).
  for (const key of ['alpha', 'beta', 'gamma', 'delta']) {
    await cdp.eval(`(() => {
      const btn = document.querySelector('#projects-list .project-pin-button[data-pin-project-id=' + JSON.stringify(${JSON.stringify(wsByKey[key].id)}) + ']')
      if (btn.getAttribute('aria-pressed') !== 'true') btn.click()
    })()`)
  }
  await waitFor(async () => {
    return await cdp.eval(`document.querySelectorAll('#projects-list .project-card[draggable="true"]').length === 4`)
  }, 'all four pinned cards draggable')

  const initialOrder = await cdp.eval(`[...document.querySelectorAll('#projects-list .project-card')].map((c) => c.dataset.projectId)`)
  const liveBefore = initialOrder.slice(0, 2)
  const idleBefore = initialOrder.slice(2, 4)
  assert.deepEqual(new Set(liveBefore), new Set([wsByKey.alpha.id, wsByKey.beta.id]))
  assert.deepEqual(new Set(idleBefore), new Set([wsByKey.gamma.id, wsByKey.delta.id]))

  // Drag idleBefore[1] onto idleBefore[0] -> swaps inactive group only!
  await cdp.eval(`(() => {
    const from = document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(idleBefore[1])}) + ']')
    const to = document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(idleBefore[0])}) + ']')
    const dt = new DataTransfer()
    from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
    to.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
    to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
    from.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }))
  })()`)
  const expectedAfterDrag = [...liveBefore, idleBefore[1], idleBefore[0]]
  await waitFor(async () => {
    const order = await cdp.eval(`[...document.querySelectorAll('#projects-list .project-card')].map((c) => c.dataset.projectId)`)
    return JSON.stringify(order) === JSON.stringify(expectedAfterDrag)
  }, 'dragged pin order updated')

  // Wait for workspace-ui sync, reload Electron page, and verify persistence + hidden pin intact!
  await waitFor(async () => {
    const ui = await requestJson(sidecarBase, '/workspace-ui-state', authToken)
    return Array.isArray(ui.pinnedWorkstreamIds)
      && ui.pinnedWorkstreamIds.includes('ws-hidden-pin')
      && ui.pinnedWorkstreamIds.indexOf(idleBefore[1]) < ui.pinnedWorkstreamIds.indexOf(idleBefore[0])
  }, 'sidecar persisted dragged pin order with hidden pin intact')

  async function reloadPage(client, readyExpr, label) {
    await client.eval(`window.__reloadMarker = 'stale'`)
    await client.send('Page.reload', { ignoreCache: false })
    await waitFor(async () => {
      return await client.eval(`window.__reloadMarker !== 'stale' && (${readyExpr})`)
    }, label, 15_000)
  }

  await reloadPage(cdp, `document.querySelectorAll('#projects-list .project-card[draggable="true"]').length === 4`, 'cards reloaded after drag')
  const afterDragReload = await cdp.eval(`[...document.querySelectorAll('#projects-list .project-card')].map((c) => c.dataset.projectId)`)
  assert.deepEqual(afterDragReload, expectedAfterDrag, 'dragged pin order must survive reload while other group stays put')

  // Alt+ArrowDown on idleBefore[1] (currently index 2) moves it back below idleBefore[0].
  await cdp.eval(`(() => {
    const card = document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(idleBefore[1])}) + ']')
    card.focus()
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }))
  })()`)
  const expectedAfterAltDown = [...liveBefore, idleBefore[0], idleBefore[1]]
  await waitFor(async () => {
    const order = await cdp.eval(`[...document.querySelectorAll('#projects-list .project-card')].map((c) => c.dataset.projectId)`)
    return JSON.stringify(order) === JSON.stringify(expectedAfterAltDown)
  }, 'Alt+ArrowDown pin reorder')
  await waitFor(async () => {
    const ui = await requestJson(sidecarBase, '/workspace-ui-state', authToken)
    return ui.pinnedWorkstreamIds.includes('ws-hidden-pin')
      && ui.pinnedWorkstreamIds.indexOf(idleBefore[0]) < ui.pinnedWorkstreamIds.indexOf(idleBefore[1])
  }, 'sidecar persisted Alt+ArrowDown pin order')

  await reloadPage(cdp, `document.querySelectorAll('#projects-list .project-card[draggable="true"]').length === 4`, 'cards reloaded after Alt+ArrowDown')
  const afterAltDownReload = await cdp.eval(`[...document.querySelectorAll('#projects-list .project-card')].map((c) => c.dataset.projectId)`)
  assert.deepEqual(afterAltDownReload, expectedAfterAltDown, 'Alt+ArrowDown order must survive reload')

  // Alt+ArrowUp on idleBefore[1] moves it back above idleBefore[0] and persists across reload!
  await cdp.eval(`(() => {
    const card = document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(idleBefore[1])}) + ']')
    card.focus()
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }))
  })()`)
  await waitFor(async () => {
    const ui = await requestJson(sidecarBase, '/workspace-ui-state', authToken)
    return ui.pinnedWorkstreamIds.includes('ws-hidden-pin')
      && ui.pinnedWorkstreamIds.indexOf(idleBefore[1]) < ui.pinnedWorkstreamIds.indexOf(idleBefore[0])
  }, 'sidecar persisted Alt+ArrowUp pin order')
  await reloadPage(cdp, `document.querySelectorAll('#projects-list .project-card[draggable="true"]').length === 4`, 'cards reloaded after Alt+ArrowUp')
  const afterAltUpReload = await cdp.eval(`[...document.querySelectorAll('#projects-list .project-card')].map((c) => c.dataset.projectId)`)
  assert.deepEqual(afterAltUpReload, expectedAfterDrag, 'Alt+ArrowUp order must survive reload')
  const finalUiState = await requestJson(sidecarBase, '/workspace-ui-state', authToken)
  assert.ok(finalUiState.pinnedWorkstreamIds.includes('ws-hidden-pin'), 'hidden pin must remain intact')
  console.log('[desktop-review] ✓ pin drag & Alt+↑/↓ persist across reload while keeping hidden pin & live group intact')

  // Close the two live terminals so cleanup is tidy.
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(liveTermAlpha.id)}/close`, authToken, { method: 'POST' })
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(liveTermBeta.id)}/close`, authToken, { method: 'POST' })

  // --- Check H: 3 stub IDEs — first choice, direct reopen, switcher dropdown, right-click other workstream, moved guard ---
  await selectWorkstreamCard(wsByKey.alpha.id)
  await cdp.eval(`document.querySelector('.workstream-view-tab[data-view="terminal"]').click()`)
  const ideInitial = await waitFor(async () => {
    return await cdp.eval(`(() => {
      const group = document.querySelector('#terminal-editor-group')
      if (group.classList.contains('hidden')) return null
      const btn = document.querySelector('#terminal-editor')
      const sw = document.querySelector('#terminal-editor-switch')
      const items = [...document.querySelectorAll('#terminal-editor-menu button')].map((b) => b.textContent)
      return {
        hasPopover: btn.popoverTargetElement === document.querySelector('#terminal-editor-menu'),
        switchHidden: sw.classList.contains('hidden'),
        items,
      }
    })()`)
  }, '3-IDE toolbar controls')
  assert.equal(ideInitial.hasPopover, true, 'first visit with 3 IDEs opens chooser menu on click')
  assert.equal(ideInitial.switchHidden, true, 'switcher chevron stays hidden until a preferred IDE is chosen')
  assert.deepEqual(ideInitial.items, ['VS Code', 'Cursor', 'Antigravity'])
  assert.deepEqual(await cdp.eval(`[...document.querySelectorAll('#project-editors button:enabled')].map(b => b.textContent)`),
    ['Open in VS Code', 'Open in Cursor', 'Open in Antigravity'])
  assert.deepEqual(await cdp.eval(`[...document.querySelectorAll('[name="global-launch-kind"]:enabled')].map(b => b.value)`),
    ['codex', 'shell'])
  assert.equal(await cdp.eval(`document.querySelector('#global-launch-codex').checked`), true)
  assert.deepEqual(await cdp.eval(`['claude', 'codex', 'agy', 'shell'].map(k => document.querySelector('#new-' + k + '-button').disabled)`),
    [true, false, true, false], 'Antigravity IDE does not imply an agy command')
  assert.equal(await cdp.eval(`document.querySelector('.resume-conversation[data-agent-kind="claude"]')?.disabled`), true)
  console.log('[desktop-review] ✓ independent IDE and CLI availability, resume and fallback')

  // Pick Antigravity from menu -> launches stub & remembers Antigravity as direct-click IDE!
  await cdp.eval(`(() => {
    const items = [...document.querySelectorAll('#terminal-editor-menu button')]
    items.find((b) => b.textContent === 'Antigravity').click()
  })()`)
  await waitFor(async () => (await readStubLaunches(ideLogFile)).length === 1, 'Antigravity stub launch #1')
  const launches1 = await readStubLaunches(ideLogFile)
  assert.equal(launches1[0].editor, 'Antigravity')
  assert.deepEqual(launches1[0].args, [repos[0].dir])

  const afterPreferred = await waitFor(async () => {
    return await cdp.eval(`(() => {
      const btn = document.querySelector('#terminal-editor')
      const sw = document.querySelector('#terminal-editor-switch')
      if (sw.classList.contains('hidden')) return null
      return {
        hasPopover: btn.popoverTargetElement !== null,
        label: btn.querySelector('.button-label').textContent,
        title: btn.title,
      }
    })()`)
  }, 'direct IDE button + switcher shown after first choice')
  assert.equal(afterPreferred.hasPopover, false, 'main button should now reopen preferred IDE directly')
  assert.equal(afterPreferred.label, 'Antigravity')
  assert.equal(afterPreferred.title, 'Open in Antigravity')

  // Clicking #terminal-editor directly reopens Antigravity without menu!
  await cdp.eval(`document.querySelector('#terminal-editor').click()`)
  await waitFor(async () => (await readStubLaunches(ideLogFile)).length === 2, 'Antigravity direct reopen #2')
  const launches2 = await readStubLaunches(ideLogFile)
  assert.equal(launches2[1].editor, 'Antigravity')
  assert.deepEqual(launches2[1].args, [repos[0].dir])

  // Switch IDE via dropdown menu -> Cursor becomes preferred.
  await cdp.eval(`(() => {
    const items = [...document.querySelectorAll('#terminal-editor-menu button')]
    items.find((b) => b.textContent === 'Cursor').click()
  })()`)
  await waitFor(async () => (await readStubLaunches(ideLogFile)).length === 3, 'Cursor switch launch #3')
  const launches3 = await readStubLaunches(ideLogFile)
  assert.deepEqual(launches3[2], { editor: 'Cursor', args: [repos[0].dir] })
  await waitFor(
    async () => await cdp.eval(`document.querySelector('#terminal-editor .button-label').textContent === 'Cursor'`),
    'toolbar IDE label updates to Cursor',
  )

  // Right-click a DIFFERENT workstream (beta) -> opens beta's folder WITHOUT changing selection from alpha!
  await cdp.eval(`(() => {
    const betaCard = document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.beta.id)}) + ']')
    betaCard.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 120 }))
    const openBtn = [...document.querySelectorAll('#project-editors button')].find((b) => b.textContent === 'Open in Antigravity')
    if (!openBtn) throw new Error('Expected Open in Antigravity in context menu')
    openBtn.click()
  })()`)
  await waitFor(async () => (await readStubLaunches(ideLogFile)).length === 4, 'right-click beta Antigravity launch #4')
  const launches4 = await readStubLaunches(ideLogFile)
  assert.equal(launches4[3].editor, 'Antigravity')
  assert.deepEqual(launches4[3].args, [repos[1].dir], 'right-click must open clicked workstream folder')
  const selectedAfterContext = await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId`)
  assert.equal(selectedAfterContext, wsByKey.alpha.id, 'right-click IDE launch must not change selected workstream')

  // Moved project shortcut guard: mark alpha as moved -> toolbar IDE hidden and context-menu editors hidden!
  await cdp.eval(`(() => {
    localStorage.setItem('gogoagent.desktopProjects.v1', JSON.stringify([[${JSON.stringify(wsByKey.alpha.id)}, { hostId: 'h1', label: 'DeskMac', remoteId: 'r1', root: '/remote' }]]))
    window.dispatchEvent(new StorageEvent('storage', { key: 'gogoagent.desktopProjects.v1' }))
  })()`)
  await waitFor(async () => {
    return await cdp.eval(`document.querySelector('#terminal-editor-group').classList.contains('hidden')`)
  }, 'moved project hides terminal IDE button')
  const movedMenuHidden = await cdp.eval(`(() => {
    const alphaCard = document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.alpha.id)}) + ']')
    alphaCard.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 120 }))
    const hidden = document.querySelector('#project-editors').classList.contains('hidden')
    document.querySelector('#project-menu').hidePopover()
    // Clear moved marker so subsequent sessions keep normal local alpha.
    localStorage.removeItem('gogoagent.desktopProjects.v1')
    window.dispatchEvent(new StorageEvent('storage', { key: 'gogoagent.desktopProjects.v1' }))
    return hidden
  })()`)
  assert.equal(movedMenuHidden, true, 'moved project context menu must hide local IDE actions')

  // Draft terminal guard: entering a draft terminal without a workstream ID must hide #terminal-editor-group,
  // and returning to a saved local workstream must bring it back cleanly!
  const draftDir = path.join(tempHome, 'draft-scratch-dir')
  await mkdir(draftDir, { recursive: true })
  proxy.setStripTerminalWorkstreamForCwd(draftDir)
  await cdp.eval(`(() => {
    document.querySelector('#global-launch-toggle').click()
    document.querySelector('#global-cwd-input').value = ${JSON.stringify(draftDir)}
    document.querySelector('#global-launch-shell').click()
    document.querySelector('#new-workstream-button').click()
  })()`)
  const draftIdeState = await waitFor(async () => {
    return await cdp.eval(`(() => {
      const detail = document.querySelector('#project-detail')
      if (!detail.classList.contains('terminal-only')) return null
      const group = document.querySelector('#terminal-editor-group')
      return {
        terminalOnly: detail.classList.contains('terminal-only'),
        groupHidden: group.classList.contains('hidden'),
        groupDisplay: getComputedStyle(group).display,
      }
    })()`)
  }, 'draft terminal hides IDE button')
  proxy.setStripTerminalWorkstreamForCwd(null)
  assert.equal(draftIdeState.groupHidden, true, 'draft terminal must add hidden class to IDE group')
  assert.equal(draftIdeState.groupDisplay, 'none', 'draft terminal must not display IDE group')
  // Return to saved local alpha -> IDE group reappears!
  await selectWorkstreamCard(wsByKey.alpha.id)
  await waitFor(async () => {
    return await cdp.eval(`!document.querySelector('#terminal-editor-group').classList.contains('hidden')`)
  }, 'IDE button returns when selecting saved local workstream after draft')
  // Close draft terminal cleanly.
  const termsNow = await requestJson(sidecarBase, '/terminals', authToken)
  for (const t of termsNow.terminals) {
    await requestJson(sidecarBase, `/terminals/${encodeURIComponent(t.id)}/close`, authToken, { method: 'POST' })
  }

  await waitFor(
    async () => await cdp.eval(`localStorage.getItem('gogoagent.preferredEditor.v1') === 'Antigravity'`),
    'preferred editor persisted as Antigravity after right-click launch',
  )
  await activeElectron.stop()
  activeElectron = null
  console.log('[desktop-review] ✓ 3-IDE preferred choice, switcher, right-click isolation, and moved-project guard passed')

  // =========================================================================
  // Session 2: 1 stub IDE (VS Code only) using SAME profile where Antigravity was preferred
  // Verifies fallback to available IDE when preferred IDE disappears!
  // =========================================================================
  activeElectron = await launchElectronSession({
    tempHome,
    profileDir: sharedProfileDir,
    proxyPort,
    authTokenPath,
    pathDirs: [bin1],
  })
  const cdp1 = activeElectron.cdp
  await cdp1.eval(`(() => {
    document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.alpha.id)}) + ']').click()
  })()`)
  await waitFor(async () => {
    return await cdp1.eval(`!document.querySelector('#terminal-editor-group').classList.contains('hidden')`)
  }, '1-IDE fallback button visible')
  const oneIdeState = await cdp1.eval(`(() => {
    const btn = document.querySelector('#terminal-editor')
    const sw = document.querySelector('#terminal-editor-switch')
    return { title: btn.title, switchHidden: sw.classList.contains('hidden'), hasPopover: btn.popoverTargetElement !== null }
  })()`)
  assert.equal(oneIdeState.title, 'Open in VS Code', 'must fall back to remaining available IDE when preferred disappears')
  assert.equal(oneIdeState.switchHidden, false)
  assert.deepEqual(await cdp1.eval(`[...document.querySelectorAll('#terminal-editor-menu button:disabled')].map(b => b.textContent)`),
    ['Cursor', 'Antigravity'])
  assert.deepEqual(await cdp1.eval(`[...document.querySelectorAll('#project-editors button:disabled')].map(b => b.textContent)`),
    ['Open in Cursor', 'Open in Antigravity'])
  await cdp1.eval(`document.querySelector('#terminal-editor-menu button[data-editor="Cursor"]').click()`)
  assert.equal(oneIdeState.hasPopover, false)
  await cdp1.eval(`document.querySelector('#terminal-editor').click()`)
  await waitFor(async () => (await readStubLaunches(ideLogFile)).length === 5, '1-IDE fallback launch #5')
  const launches5 = await readStubLaunches(ideLogFile)
  assert.equal(launches5[4].editor, 'VS Code')
  assert.deepEqual(launches5[4].args, [repos[0].dir])
  await activeElectron.stop()
  activeElectron = null
  console.log('[desktop-review] ✓ 1-IDE fallback cleanly launches remaining IDE when preferred disappears')

  // =========================================================================
  // Session 3: all IDE and agent choices unavailable. A live terminal stays reachable.
  // =========================================================================
  const codexPath = path.join(agentBin, 'codex')
  await writeFile(codexPath, '#!/bin/sh\necho ready\nexec /bin/sleep 90\n')
  const runningCodex = await requestJson(sidecarBase, '/terminals', authToken, {
    method: 'POST',
    body: { kind: 'codex', cwd: repos[0].dir, workstreamId: wsByKey.alpha.id },
  })
  await waitFor(async () => (await requestJson(sidecarBase, '/terminals', authToken)).terminals
    .some(t => t.id === runningCodex.id && t.logBytes > 0), 'stub Codex ready')
  await chmod(codexPath, 0o644)
  activeElectron = await launchElectronSession({
    tempHome,
    profileDir: path.join(tempHome, 'profile-zero'),
    proxyPort,
    authTokenPath,
    pathDirs: [bin0],
  })
  const cdp0 = activeElectron.cdp
  await cdp0.eval(`document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.alpha.id)}) + ']').click()`)
  await waitFor(() => cdp0.eval(`document.querySelector('#global-launch-shell').checked &&
    document.querySelector('#new-codex-button').textContent.includes('Show Codex')`), 'shell fallback and live Codex')
  assert.equal(await cdp0.eval(`document.querySelector('#new-codex-button').disabled`), false)
  assert.equal(await cdp0.eval(`document.querySelector('#project-branch').disabled`), true)
  assert.equal(await cdp0.eval(`document.querySelector('#terminal-editor-group').classList.contains('hidden')`), false)
  assert.equal(await cdp0.eval(`document.querySelectorAll('#terminal-editor-menu button:disabled').length`), 3)
  assert.equal(await cdp0.eval(`document.querySelectorAll('#project-editors button:disabled').length`), 3)
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(runningCodex.id)}/close`, authToken, { method: 'POST' })
  await createStubEditor(agentBin, 'agy', 'Unexpected agent launch', ideLogFile)
  await activeElectron.stop()
  activeElectron = null
  console.log('[desktop-review] ✓ missing tools disabled, Shell and running agent still usable')

  // =========================================================================
  // Session 4: Remote window (GOGOAGENT_REMOTE_ATTACH=1) WITH 3 IDEs on PATH
  // Must NEVER show or launch local IDEs!
  // =========================================================================
  const resumeDir = path.join(reposRoot, 'resume-demo')
  const agyCache = path.join(tempHome, '.gemini', 'antigravity-cli', 'cache')
  const conversationId = '12121212-abcd-4321-8877-123456789abc'
  await mkdir(resumeDir)
  execFileSync('git', ['init', '-q'], { cwd: resumeDir })
  await writeFile(path.join(resumeDir, 'draft.txt'), 'Uncommitted work')
  await mkdir(agyCache, { recursive: true })
  await writeFile(path.join(agyCache, 'last_conversations.json'), JSON.stringify({ [resumeDir]: conversationId }))
  await requestJson(sidecarBase, '/debug/rescan', authToken, { method: 'POST' })
  const resumeProject = (await requestJson(sidecarBase, '/snapshot', authToken)).workstreams
    .find(w => w.sessionIds.includes(conversationId))
  assert.ok(resumeProject, 'saved Antigravity session in a dirty Git worktree')
  await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(resumeProject.id)}/directory-findings`, authToken, {
    method: 'POST', body: { action: 'share', directory: resumeDir, text: 'Optional note for the resumed session.' },
  })
  activeElectron = await launchElectronSession({
    tempHome,
    profileDir: path.join(tempHome, 'profile-remote'),
    proxyPort,
    authTokenPath,
    pathDirs: [bin3],
    extraEnv: { GOGOAGENT_REMOTE_ATTACH: '1', GOGOAGENT_REMOTE_HOST_LABEL: 'RemoteBox' },
  })
  const cdpRemote = activeElectron.cdp
  await cdpRemote.eval(`document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsByKey.alpha.id)}) + ']').click()`)
  await new Promise((resolve) => setTimeout(resolve, 400))
  const remoteIdeState = await cdpRemote.eval(`({
    isRemote: window.gogoagent.system.remote,
    groupHidden: document.querySelector('#terminal-editor-group').classList.contains('hidden'),
    contextCount: document.querySelectorAll('#project-editors button').length,
  })`)
  assert.equal(remoteIdeState.isRemote, true)
  await waitFor(() => cdpRemote.eval(`document.querySelector('#global-launch-agy').checked`), 'remote agent selection')
  assert.deepEqual(await cdpRemote.eval(`[...document.querySelectorAll('[name="global-launch-kind"]:enabled')].map(b => b.value)`),
    ['agy', 'shell'], 'remote agent options must use the sidecar host')
  assert.equal(remoteIdeState.groupHidden, true, 'remote window must hide local IDE button even when IDEs exist on PATH')
  assert.equal(remoteIdeState.contextCount, 0, 'remote window must have no local IDE context menu items')
  const launchesFinal = await readStubLaunches(ideLogFile)
  assert.equal(launchesFinal.length, 5, 'remote window must never launch a local IDE')
  // Enable bracketed paste in the simulated agent so manual Paste context is available.
  await writeFile(path.join(agentBin, 'agy'), '#!/bin/sh\nprintf "\\033[?2004h"\nexec /bin/sleep 60\n')
  await cdpRemote.eval(`document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(resumeProject.id)}) + ']').click()`)
  const resumeSelector = `#terminal-conversations button[data-session-id="${conversationId}"]`
  await waitFor(() => cdpRemote.eval(`!!document.querySelector('${resumeSelector}:enabled')`), 'Antigravity resume action')
  let gitChecks = 0
  proxyServer.on('request', req => { if (req.url.startsWith('/fs/repository-state')) gitChecks++ })
  await cdpRemote.eval(`(() => {
    document.querySelector('${resumeSelector}').click()
    document.querySelector('#new-agy-button').click()
  })()`)
  const resumed = await waitFor(async () => (await requestJson(sidecarBase, '/terminals', authToken)).terminals
    .find(t => t.resumeSessionId === conversationId && t.bracketedPasteMode), 'direct resume without confirmation')
  assert.equal(resumed.cwd, resumeDir)
  assert.equal(resumed.workstreamId, resumeProject.id)
  assert.equal(resumed.contextStatus, undefined, 'native resume must not queue shared findings')
  assert.equal(gitChecks, 0, 'resume must not wait for a Git status check')
  assert.equal(await cdpRemote.eval(`document.querySelector('#continuation-dialog').open`), false)
  assert.equal((await requestJson(sidecarBase, '/terminals', authToken)).terminals.filter(t => t.resumeSessionId === conversationId).length, 1)
  await waitFor(() => cdpRemote.eval(`!document.querySelector('#terminal-paste-context-button').classList.contains('hidden')`),
    'manual Paste context available on resumed Antigravity')
  await cdpRemote.eval(`document.querySelector('#terminal-paste-context-button').click()`)
  await waitFor(() => cdpRemote.eval(`document.querySelector('#continuation-dialog').open &&
    document.querySelector('#continuation-context').value.includes('Optional note for the resumed session.')`),
    'manual context review contains the shared finding')
  await cdpRemote.eval(`document.querySelector('#continuation-cancel-button').click()`)
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(resumed.id)}/close`, authToken, { method: 'POST' })
  console.log('[desktop-review] ✓ direct native resume, no Git check or automatic paste, optional context review')
  await activeElectron.stop()
  activeElectron = null
  console.log('[desktop-review] ✓ remote window never exposes or launches local IDEs')

  console.log('[desktop-review] All Electron desktop review regressions passed.')
} catch (error) {
  if (sidecarOutput) {
    process.stderr.write(`\n--- sidecar output ---\n${sidecarOutput.slice(-4000)}\n`)
  }
  throw error
} finally {
  if (activeElectron) await activeElectron.stop()
  if (proxyServer) await new Promise((resolve) => proxyServer.close(() => resolve()))
  if (sidecar && sidecar.exitCode === null && sidecar.signalCode === null) {
    sidecar.kill('SIGTERM')
    await Promise.race([
      once(sidecar, 'exit'),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ])
    if (sidecar.exitCode === null && sidecar.signalCode === null) {
      sidecar.kill('SIGKILL')
    }
  }
  await rm(tempHome, { recursive: true, force: true })
}
