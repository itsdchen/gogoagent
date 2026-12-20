#!/usr/bin/env node

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '..')
const desktopDir = path.join(repoRoot, 'apps', 'desktop')
const sidecarEntry = path.join(repoRoot, 'services', 'sidecar', 'dist', 'services', 'sidecar', 'src', 'index.js')
const electronCli = path.join(desktopDir, 'node_modules', 'electron', 'cli.js')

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
      message: { role: 'assistant', content: [{ type: 'text', text: `Summary for ${sessionId}.` }] },
    }),
  ]
  await writeFile(sessionPath, `${lines.join('\n')}\n`, 'utf8')
}

function createSidecarProxy(getTargetPort) {
  const searchHolds = new Map()
  let stubPartialEmptyQuery = null

  function setStubPartialEmptyQuery(q) {
    stubPartialEmptyQuery = q
  }

  function holdSearch(workstreamId, querySubstring) {
    let release
    let notifyArrived
    const arrived = new Promise((resolve) => { notifyArrived = resolve })
    const gate = new Promise((resolve) => { release = resolve })
    searchHolds.set(workstreamId, { querySubstring, gate, release, notifyArrived })
    return {
      arrived,
      release: () => {
        searchHolds.delete(workstreamId)
        release()
      },
    }
  }

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    const searchMatch = req.method === 'GET' ? parsed.pathname.match(/^\/workstreams\/([^/]+)\/search-files$/) : null
    if (searchMatch) {
      const workstreamId = decodeURIComponent(searchMatch[1])
      const q = parsed.searchParams.get('q') ?? ''
      if (stubPartialEmptyQuery && q === stubPartialEmptyQuery) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ query: q, files: [], partial: true }))
        return
      }
      const hold = searchHolds.get(workstreamId)
      if (hold && (!hold.querySubstring || q.includes(hold.querySubstring))) {
        hold.notifyArrived()
        await hold.gate
      }
    }

    const upstream = http.request(
      {
        hostname: '127.0.0.1',
        port: getTargetPort(),
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (upstreamRes) => {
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

  return { server, holdSearch, setStubPartialEmptyQuery }
}

class CdpClient {
  constructor(ws) {
    this.ws = ws
    this.nextId = 1
    this.pending = new Map()
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data))
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id)
        if (entry) {
          this.pending.delete(msg.id)
          if (msg.error) entry.reject(new Error(`CDP ${msg.error.message}`))
          else entry.resolve(msg.result)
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

  async dispatchShortcut(letter) {
    const upper = letter.toUpperCase()
    const code = `Key${upper}`
    const vk = upper.charCodeAt(0)
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', modifiers: 10, windowsVirtualKeyCode: vk, key: upper, code })
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 10, windowsVirtualKeyCode: vk, key: upper, code })
  }

  async pressKey(key, code, windowsVirtualKeyCode) {
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode })
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode })
  }

  close() {
    try { this.ws.close() } catch { /* ignore */ }
  }
}

async function startSidecar(tempHome, authTokenPath, port, onOutput) {
  const child = spawn(process.execPath, [sidecarEntry], {
    cwd: tempHome,
    env: {
      HOME: tempHome,
      USER: 'doc-search-test',
      LANG: 'en_US.UTF-8',
      XDG_CONFIG_HOME: path.join(tempHome, '.config'),
      XDG_CACHE_HOME: path.join(tempHome, '.cache'),
      PATH: ['/usr/bin', '/bin'].join(path.delimiter),
      SHELL: '/bin/sh',
      GOGOAGENT_PORT: String(port),
      GOGOAGENT_AUTH_TOKEN_FILE: authTokenPath,
      GOGOAGENT_SNAPSHOT_CACHE_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => onOutput(String(chunk)))
  child.stderr.on('data', (chunk) => onOutput(String(chunk)))
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/health`)).ok, 'sidecar health', 20_000)
  const token = (await readFile(authTokenPath, 'utf8')).trim()
  return { child, token }
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([once(child, 'exit'), new Promise((r) => setTimeout(r, 4000))])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await once(child, 'exit')
  }
}

async function launchElectron({ tempHome, profileDir, proxyPort, authTokenPath }) {
  const cdpPort = await findFreePort()
  const child = spawn(
    process.execPath,
    [
      electronCli,
      '.',
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${cdpPort}`,
      ...(process.platform === 'linux'
        ? ['--ozone-platform=headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
        : []),
    ],
    {
      cwd: desktopDir,
      env: {
        HOME: tempHome,
        USER: 'doc-search-test',
        LANG: 'en_US.UTF-8',
        XDG_CONFIG_HOME: path.join(tempHome, '.config'),
        XDG_CACHE_HOME: path.join(tempHome, '.cache'),
        PATH: ['/usr/bin', '/bin'].join(path.delimiter),
        SHELL: '/bin/sh',
        GOGOAGENT_PORT: String(proxyPort),
        GOGOAGENT_AUTH_TOKEN_FILE: authTokenPath,
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const pageTarget = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
    if (!res.ok) return null
    const list = await res.json()
    return list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl && /index\.html/.test(item.url ?? ''))
  }, 'Electron CDP target', 20_000)
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
  await waitFor(() => ws.readyState === WebSocket.OPEN, 'CDP WebSocket open', 10_000)
  const cdp = new CdpClient(ws)
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('#projects-list .project-card').length >= 2`), 'workstream cards rendered', 15_000)
  return { child, cdp }
}

const tempHome = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-doc-search-'))
const authTokenPath = path.join(tempHome, 'sidecar.token')
const profileDir = path.join(tempHome, 'profile')
let sidecar = null
let proxyServer = null
let electron = null
let cdp = null
let sidecarOutput = ''

try {
  const reposRoot = path.join(tempHome, 'repos')
  const repoA = path.join(reposRoot, 'alpha-docs')
  const repoB = path.join(reposRoot, 'beta-docs')
  const outsideFile = path.join(tempHome, 'outside-secret.md')
  await writeFile(outsideFile, '# Secret Outside Workstream\n', 'utf8')

  await mkdir(path.join(repoA, 'api'), { recursive: true })
  await mkdir(path.join(repoA, 'web'), { recursive: true })
  await mkdir(path.join(repoA, 'reports'), { recursive: true })
  await mkdir(path.join(repoA, 'ignored-dir'), { recursive: true })
  await mkdir(path.join(repoA, 'bulk'), { recursive: true })
  await mkdir(repoB, { recursive: true })

  for (const dir of [repoA, repoB]) {
    execFileSync('git', ['init', '-q'], { cwd: dir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  }

  await writeFile(path.join(repoA, '.gitignore'), 'ignored-dir/\n')
  await writeFile(path.join(repoA, 'committed-spec.md'), '# Committed Spec\n\nCommitted content.\n')
  await writeFile(path.join(repoA, 'terminal-brief.md'), '# Terminal Brief\n\nMentioned in terminal and saved.\n')
  await writeFile(path.join(repoA, 'unique-alpha-only.md'), '# Unique Alpha Only\n')
  await writeFile(path.join(repoA, 'api', 'README.md'), '# API README\n')
  await writeFile(path.join(repoA, 'web', 'README.md'), '# WEB README\n')
  await writeFile(path.join(repoA, 'rename-me.md'), '# Rename Target\n')
  await writeFile(path.join(repoA, 'delete-me.md'), '# Delete Target\n')
  await writeFile(path.join(repoA, 'runbook.md'), '# Exact Runbook\n')
  execFileSync('git', ['add', '.'], { cwd: repoA })
  execFileSync('git', ['commit', '-q', '-m', 'seed alpha docs'], { cwd: repoA })

  // Ignored, sensitive, out-of-scope symlink, recent old-runbook.md, delete-recent.md, first/second/third.md, and 30 reports + 400 bulk files.
  await writeFile(path.join(repoA, 'old-runbook.md'), '# Old Runbook\n')
  await writeFile(path.join(repoA, 'delete-recent.md'), '# Recent To Delete While Picker Open\n')
  await writeFile(path.join(repoA, 'first.md'), '# First Recent Doc\n')
  await writeFile(path.join(repoA, 'second.md'), '# Second Recent Doc\n\nSecond body unique.\n')
  await writeFile(path.join(repoA, 'third.md'), '# Third Recent Doc\n\nThird body unique.\n')
  await writeFile(path.join(repoA, 'ignored-dir', 'skip-ignored.md'), '# Ignored\n')
  await writeFile(path.join(repoA, '.env'), 'SECRET=1\n')
  await symlink(outsideFile, path.join(repoA, 'escape-link.md'))
  const baseSec = Math.floor(Date.now() / 1000) - 500
  for (let i = 0; i < 30; i += 1) {
    const file = path.join(repoA, 'reports', `report-${String(i).padStart(2, '0')}.md`)
    await writeFile(file, `# Report ${i}\n\nReport body ${i}.\n`)
    const stamp = new Date((baseSec + i * 2) * 1000)
    await utimes(file, stamp, stamp)
  }
  await Promise.all(Array.from({ length: 400 }, (_, i) =>
    writeFile(path.join(repoA, 'bulk', `module-${String(i).padStart(4, '0')}.ts`), `export const n = ${i}\n`),
  ))
  await writeFile(path.join(repoA, 'bulk', 'needle-large-doc.md'), '# Needle Large Doc\n')

  await writeFile(path.join(repoB, 'beta-only.md'), '# Beta Only\n')
  execFileSync('git', ['add', '.'], { cwd: repoB })
  execFileSync('git', ['commit', '-q', '-m', 'seed beta'], { cwd: repoB })

  const nowMs = Date.now()
  await seedClaudeSession(tempHome, repoA, 'sess-alpha', 'Work on alpha docs', new Date(nowMs - 60_000).toISOString())
  await seedClaudeSession(tempHome, repoB, 'sess-beta', 'Work on beta docs', new Date(nowMs - 120_000).toISOString())

  let sidecarPort = await findFreePort()
  const proxyPort = await findFreePort()
  const started1 = await startSidecar(tempHome, authTokenPath, sidecarPort, (s) => { sidecarOutput += s })
  sidecar = started1.child
  let authToken = started1.token

  const proxy = createSidecarProxy(() => sidecarPort)
  proxyServer = proxy.server
  await new Promise((resolve, reject) => {
    proxyServer.once('error', reject)
    proxyServer.listen(proxyPort, '127.0.0.1', resolve)
  })

  const snap = await requestJson(`http://127.0.0.1:${sidecarPort}`, '/snapshot', authToken)
  const wsA = snap.workstreams.find((w) => w.repoRoot === repoA)
  const wsB = snap.workstreams.find((w) => w.repoRoot === repoB)
  assert.ok(wsA && wsB)

  // Save terminal-brief.md & report-29.md to Files to read on sidecar workspace UI state.
  await requestJson(`http://127.0.0.1:${sidecarPort}`, '/workspace-ui-state', authToken, {
    method: 'PATCH',
    body: {
      readingFiles: {
        workstreamId: wsA.id,
        paths: [path.join(repoA, 'terminal-brief.md'), path.join(repoA, 'reports', 'report-29.md')],
      },
    },
  })

  const launched1 = await launchElectron({ tempHome, profileDir, proxyPort, authTokenPath })
  electron = launched1.child
  cdp = launched1.cdp

  async function selectWorkstream(client, id) {
    await client.eval(`document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(id)}) + ']').click()`)
    await waitFor(async () => await client.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(id)} && !document.querySelector('#project-detail').classList.contains('awaiting-detail')`), `select ${id}`)
  }

  async function setPickerQuery(client, q) {
    await client.eval(`(() => {
      const input = document.querySelector('#switcher-query')
      input.value = ${JSON.stringify(q)}
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
  }

  // =========================================================================
  // ACCEPTANCE 1: Empty picker shows <= 8 recent docs, committed file matches,
  // oldest of 30 reports matches, clearing query restores default list,
  // and full sidecar + desktop restart with 0 terminals still finds saved doc!
  // =========================================================================
  await selectWorkstream(cdp, wsA.id)
  await cdp.dispatchShortcut('l')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-dialog').open`), 'Ctrl+Shift+L open')
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('#switcher-results .switcher-row').length >= 5`), 'initial views + recent docs loaded')
  const emptyDocCount = await cdp.eval(`[...document.querySelectorAll('#switcher-results .switcher-row')].filter((r) => r.querySelector('.switcher-kind')?.textContent === 'doc').length`)
  assert.ok(emptyDocCount <= 8, `empty picker should show at most 8 recent docs, got ${emptyDocCount}`)

  // 1a) Committed Markdown file opens on Enter!
  await setPickerQuery(cdp, 'committed-spec.md')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-results .switcher-row.active .switcher-name')?.textContent === 'committed-spec.md'`), 'committed-spec.md ranked first')
  await cdp.pressKey('Enter', 'Enter', 13)
  await waitFor(async () => await cdp.eval(`!document.querySelector('#switcher-dialog').open && document.querySelector('#file-reader-title').textContent === 'committed-spec.md'`), 'committed-spec.md opened in Reader')

  // 1b) Oldest of 30 Markdown reports (report-00.md, outside 24 recent list) opens on Enter!
  await cdp.dispatchShortcut('l')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-dialog').open`), 'picker reopen for report-00')
  await setPickerQuery(cdp, 'report-00.md')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-results .switcher-row.active .switcher-name')?.textContent === 'report-00.md'`), 'report-00.md ranked first')
  await cdp.pressKey('Enter', 'Enter', 13)
  await waitFor(async () => await cdp.eval(`document.querySelector('#file-reader-title').textContent === 'report-00.md'`), 'report-00.md opened in Reader')

  // 1c) Clearing query restores default views + <= 8 recent docs!
  await cdp.dispatchShortcut('l')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-dialog').open`), 'picker reopen for clear check')
  await setPickerQuery(cdp, 'committed-spec.md')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-results .switcher-row.active .switcher-name')?.textContent === 'committed-spec.md'`), 'committed matched before clear')
  await setPickerQuery(cdp, '')
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll('#switcher-results .switcher-row .switcher-kind')].some((el) => el.textContent === 'view')`), 'clearing query restored views')
  await cdp.pressKey('Escape', 'Escape', 27)

  // 1d) Full restart of BOTH desktop AND sidecar with 0 terminals running -> saved terminal-brief.md still found & opened!
  cdp.close()
  cdp = null
  await stopProcess(electron)
  electron = null
  await stopProcess(sidecar)
  sidecar = null

  sidecarPort = await findFreePort()
  const started2 = await startSidecar(tempHome, authTokenPath, sidecarPort, (s) => { sidecarOutput += s })
  sidecar = started2.child
  authToken = started2.token
  assert.equal((await requestJson(`http://127.0.0.1:${sidecarPort}`, '/terminals', authToken)).terminals.length, 0, '0 terminals running after restart')

  const launched2 = await launchElectron({ tempHome, profileDir, proxyPort, authTokenPath })
  electron = launched2.child
  cdp = launched2.cdp
  await selectWorkstream(cdp, wsA.id)
  await cdp.dispatchShortcut('l')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-dialog').open`), 'picker open after full restart')
  await setPickerQuery(cdp, 'terminal-brief.md')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-results .switcher-row.active .switcher-name')?.textContent === 'terminal-brief.md'`), 'terminal-brief.md found after full restart')
  await cdp.pressKey('Enter', 'Enter', 13)
  await waitFor(async () => await cdp.eval(`document.querySelector('#file-reader-title').textContent === 'terminal-brief.md' && document.querySelector('#file-reader-content').textContent.includes('Mentioned in terminal and saved.')`), 'terminal-brief.md opened after full restart')
  console.log('[doc-search] ✓ Acceptance 1 passed (committed file, oldest of 30 reports, clear query, full restart with 0 terminals)')

  // =========================================================================
  // ACCEPTANCE 2: Duplicate filenames show relative paths, saved+recent deduplicates,
  // rename & deletion reflect immediately, out-of-scope symlink & sensitive files hidden!
  // =========================================================================
  await cdp.dispatchShortcut('l')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-dialog').open`), 'picker open for duplicates')
  await setPickerQuery(cdp, 'README.md')
  const dupRows = await waitFor(async () => {
    const rows = await cdp.eval(`[...document.querySelectorAll('#switcher-results .switcher-row')].map((r) => ({ name: r.querySelector('.switcher-name')?.textContent, detail: r.querySelector('.switcher-detail')?.textContent }))`)
    return rows.some((r) => r.detail?.includes('api/README.md')) && rows.some((r) => r.detail?.includes('web/README.md')) ? rows : null
  }, 'duplicate READMEs shown with relative paths')
  assert.ok(dupRows.length >= 2)

  // Typing relative path web/README.md ranks web/README.md first and opens it!
  await setPickerQuery(cdp, 'web/README.md')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-results .switcher-row.active .switcher-detail')?.textContent.includes('web/README.md')`), 'web/README.md ranked first')
  await cdp.pressKey('Enter', 'Enter', 13)
  await waitFor(async () => await cdp.eval(`document.querySelector('#file-reader-content').textContent.includes('WEB README')`), 'web/README.md opened')

  // Saved file that ALSO appears in recent results (report-29.md) appears ONCE with Saved badge!
  await cdp.dispatchShortcut('l')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-dialog').open`), 'picker open for dedupe')
  await setPickerQuery(cdp, 'report-29.md')
  await waitFor(async () => await cdp.eval(`!document.querySelector('.switcher-search-status') && document.querySelectorAll('#switcher-results .switcher-row').length >= 1`), 'report-29 search finished')
  const report29Rows = await cdp.eval(`[...document.querySelectorAll('#switcher-results .switcher-row')].map((r) => ({ name: r.querySelector('.switcher-name')?.textContent, detail: r.querySelector('.switcher-detail')?.textContent }))`)
  assert.equal(report29Rows.filter((r) => r.name === 'report-29.md').length, 1, 'saved + recent file must appear once')
  assert.ok(report29Rows[0].detail.includes('Saved'), `expected Saved label, got ${report29Rows[0].detail}`)

  // Out-of-scope symlink, .env, and .gitignore'd file stay hidden!
  for (const blocked of ['escape-link.md', '.env', 'skip-ignored.md']) {
    await setPickerQuery(cdp, blocked)
    await waitFor(async () => await cdp.eval(`!document.querySelector('.switcher-search-status') && document.querySelector('#switcher-results').textContent.includes('No matching')`), `${blocked} stays hidden`)
  }

  // Rename and deletion reflect immediately!
  await rename(path.join(repoA, 'rename-me.md'), path.join(repoA, 'renamed-final.md'))
  await unlink(path.join(repoA, 'delete-me.md'))
  await setPickerQuery(cdp, 'rename-me.md')
  await waitFor(async () => await cdp.eval(`!document.querySelector('.switcher-search-status') && document.querySelector('#switcher-results').textContent.includes('No matching')`), 'old renamed filename hidden')
  await setPickerQuery(cdp, 'delete-me.md')
  await waitFor(async () => await cdp.eval(`!document.querySelector('.switcher-search-status') && document.querySelector('#switcher-results').textContent.includes('No matching')`), 'deleted filename hidden')
  await setPickerQuery(cdp, 'renamed-final.md')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-results .switcher-row.active .switcher-name')?.textContent === 'renamed-final.md'`), 'new renamed filename found')
  await cdp.pressKey('Enter', 'Enter', 13)
  await waitFor(async () => await cdp.eval(`document.querySelector('#file-reader-title').textContent === 'renamed-final.md'`), 'renamed-final.md opened')
  console.log('[doc-search] ✓ Acceptance 2 passed (duplicates, dedupe, rename, delete, gitignore/sensitive/out-of-scope hidden)')

  // =========================================================================
  // ACCEPTANCE 3: Unfinished search shows "Searching" (not "No matches"),
  // steady selection when async results arrive, and mid-search workstream switch
  // discards stale results from the old workstream!
  // =========================================================================
  await cdp.dispatchShortcut('l')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-dialog').open`), 'picker open for loading & stale check')
  const holdNeedle = proxy.holdSearch(wsA.id, 'needle-large-doc')
  await setPickerQuery(cdp, 'needle-large-doc.md')
  await holdNeedle.arrived
  const whileLoadingText = await cdp.eval(`document.querySelector('#switcher-results').textContent`)
  assert.ok(/searching workstream files/i.test(whileLoadingText), `expected searching state while in-flight, got: ${whileLoadingText}`)
  assert.ok(!/no matching/i.test(whileLoadingText), 'must distinguish unfinished search from No matches')
  holdNeedle.release()
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-results .switcher-row.active .switcher-name')?.textContent === 'needle-large-doc.md'`), 'needle-large-doc.md arrived after release')

  // Steady selection: highlight a local match while sidecar search is held, then release -> selection stays steady!
  const holdSteady = proxy.holdSearch(wsA.id, 'report-')
  await setPickerQuery(cdp, 'report-')
  await holdSteady.arrived
  await cdp.eval(`(() => {
    const input = document.querySelector('#switcher-query')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
  })()`)
  const highlightedBefore = await cdp.eval(`document.querySelector('#switcher-results .switcher-row.active .switcher-name')?.textContent`)
  assert.ok(highlightedBefore, 'expected a highlighted local match before async results arrive')
  holdSteady.release()
  await waitFor(async () => await cdp.eval(`!document.querySelector('.switcher-search-status')`), 'steady selection search settled')
  const highlightedAfter = await cdp.eval(`document.querySelector('#switcher-results .switcher-row.active .switcher-name')?.textContent`)
  assert.equal(highlightedAfter, highlightedBefore, 'user selection must stay steady as async matches arrive')

  // Mid-search workstream switch: start delayed search on A, switch to B before A responds, release A -> B must NEVER show A's results!
  const holdStale = proxy.holdSearch(wsA.id, 'unique-alpha-only')
  await setPickerQuery(cdp, 'unique-alpha-only.md')
  await holdStale.arrived
  await cdp.eval(`document.querySelector('#switcher-close').click()`)
  await waitFor(async () => await cdp.eval(`!document.querySelector('#switcher-dialog').open`), 'picker closed before switching to B')
  await selectWorkstream(cdp, wsB.id)
  await cdp.dispatchShortcut('l')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-dialog').open`), 'picker open on B')
  await setPickerQuery(cdp, 'unique-alpha-only.md')
  holdStale.release()
  await waitFor(async () => await cdp.eval(`!document.querySelector('.switcher-search-status') && document.querySelector('#switcher-results').textContent.includes('No matching')`), 'B shows No matching and discards stale A results')
  // Confirm B's own committed doc works immediately!
  await setPickerQuery(cdp, 'beta-only.md')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-results .switcher-row.active .switcher-name')?.textContent === 'beta-only.md'`), 'beta-only.md found on B')
  await cdp.pressKey('Enter', 'Enter', 13)
  await waitFor(async () => await cdp.eval(`document.querySelector('#file-reader-title').textContent === 'beta-only.md'`), 'beta-only.md opened on B')
  console.log('[doc-search] ✓ Acceptance 3 passed (unfinished search indicator, fast typing, stale mid-switch results discarded)')

  // =========================================================================
  // RETEST REGRESSIONS (Findings 1, 2, 3 from docs/WORKSTREAM_DOCUMENT_SEARCH.md)
  // =========================================================================
  await selectWorkstream(cdp, wsA.id)

  // Regression 1: Paste exact `runbook.md` while `old-runbook.md` is in recent files and press Enter IMMEDIATELY (0 ms)
  // while sidecar search is held -> must wait for settled search and open exact `runbook.md`, NOT `old-runbook.md`!
  await cdp.dispatchShortcut('l')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-dialog').open`), 'picker open for immediate-Enter runbook test')
  const holdImmediateRunbook = proxy.holdSearch(wsA.id, 'runbook.md')
  await setPickerQuery(cdp, 'runbook.md')
  await cdp.pressKey('Enter', 'Enter', 13)
  await holdImmediateRunbook.arrived
  // While search is still in-flight, dialog must stay open and NOT open old-runbook.md.
  assert.equal(await cdp.eval(`document.querySelector('#switcher-dialog').open`), true, 'picker must wait for pending search instead of opening provisional old-runbook.md')
  assert.notEqual(await cdp.eval(`document.querySelector('#file-reader-title').textContent`), 'old-runbook.md')
  holdImmediateRunbook.release()
  await waitFor(async () => await cdp.eval(`!document.querySelector('#switcher-dialog').open && document.querySelector('#file-reader-title').textContent === 'runbook.md' && document.querySelector('#file-reader-content').textContent.includes('Exact Runbook')`), 'immediate Enter waited and opened exact runbook.md')

  // Closing the picker while an automatic Enter is pending must cancel the pending open!
  await cdp.dispatchShortcut('l')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-dialog').open`), 'picker open for cancelled-Enter check')
  const holdCancelledEnter = proxy.holdSearch(wsA.id, 'committed-spec.md')
  await setPickerQuery(cdp, 'committed-spec.md')
  await cdp.pressKey('Enter', 'Enter', 13)
  await holdCancelledEnter.arrived
  await cdp.eval(`document.querySelector('#switcher-close').click()`)
  await waitFor(async () => await cdp.eval(`!document.querySelector('#switcher-dialog').open`), 'picker closed before releasing held search')
  holdCancelledEnter.release()
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(await cdp.eval(`document.querySelector('#file-reader-title').textContent`), 'runbook.md', 'cancelled pending Enter must not open committed-spec.md after close')

  // Regression 2: Open picker, delete a recent file while picker is open, search for it, close picker ->
  // deleted file disappears from BOTH picker and Reader recent list, and clicking neighbor `second.md` opens `second.md` (not `third.md`)!
  await cdp.eval(`(() => {
    document.querySelector('.workstream-view-tab[data-view="reader"]').click()
    document.querySelector('#reader-recent-files').open = true
  })()`)
  await waitFor(async () => await cdp.eval(`[...document.querySelectorAll('#reader-recent-list .reader-recent-name')].some((el) => el.textContent === 'first.md') && [...document.querySelectorAll('#reader-recent-list .reader-recent-name')].some((el) => el.textContent === 'second.md')`), 'Reader recent list loaded first.md and second.md')

  await cdp.dispatchShortcut('l')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-dialog').open`), 'picker open for deleted-recent + Reader neighbor test')
  await unlink(path.join(repoA, 'first.md'))
  await unlink(path.join(repoA, 'delete-recent.md'))
  await setPickerQuery(cdp, 'first.md')
  await waitFor(async () => await cdp.eval(`!document.querySelector('.switcher-search-status') && document.querySelector('#switcher-results').textContent.includes('No matching')`), 'deleted first.md disappears after authoritative search completes')
  await setPickerQuery(cdp, 'delete-recent.md')
  await waitFor(async () => await cdp.eval(`!document.querySelector('.switcher-search-status') && document.querySelector('#switcher-results').textContent.includes('No matching')`), 'deleted recent file disappears after authoritative search completes')

  // Regression 3: Partial scan with zero results distinguishes partial scan from plain "No matching..."!
  proxy.setStubPartialEmptyQuery('partial-zero-check.md')
  await setPickerQuery(cdp, 'partial-zero-check.md')
  await waitFor(async () => await cdp.eval(`/partial scan/i.test(document.querySelector('#switcher-results').textContent ?? '')`), 'zero-result partial scan shows partial-scan message')
  proxy.setStubPartialEmptyQuery(null)
  await cdp.eval(`document.querySelector('#switcher-close').click()`)
  await waitFor(async () => await cdp.eval(`!document.querySelector('#switcher-dialog').open`), 'picker closed after regressions')

  // Verify Reader recent list redrew without first.md AND clicking second.md opens second.md (never third.md)!
  assert.equal(
    await cdp.eval(`[...document.querySelectorAll('#reader-recent-list .reader-recent-name')].some((el) => el.textContent === 'first.md')`),
    false,
    'pruned first.md must be redrawn out of Reader recent list',
  )
  await cdp.eval(`(() => {
    document.querySelector('#reader-recent-files').open = true
    const btn = [...document.querySelectorAll('#reader-recent-list .reader-recent-item')].find((el) => el.querySelector('.reader-recent-name')?.textContent === 'second.md')
    if (!btn) throw new Error('second.md button not found in Reader recent list')
    btn.click()
  })()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#file-reader-title').textContent === 'second.md' && document.querySelector('#file-reader-content').textContent.includes('Second body unique.')`), 'clicking second.md after pruning first.md opens second.md, not third.md')
  console.log('[doc-search] ✓ Retest Regressions 1–3 passed (immediate-Enter wait & cancel, deleted recent eviction + Reader neighbor click, partial empty state)')
  console.log('[doc-search] All workstream document search acceptance checks and retest regressions passed.')
} catch (error) {
  if (sidecarOutput) {
    process.stderr.write(`\n--- sidecar output ---\n${sidecarOutput.slice(-4000)}\n`)
  }
  throw error
} finally {
  if (cdp) cdp.close()
  await stopProcess(electron)
  if (proxyServer) await new Promise((resolve) => proxyServer.close(() => resolve()))
  await stopProcess(sidecar)
  await rm(tempHome, { recursive: true, force: true })
}
