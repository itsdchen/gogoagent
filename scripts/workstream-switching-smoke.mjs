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

function createSidecarProxy(targetPort) {
  const askHolds = new Map()
  const docSaveResponseHolds = new Map()

  function holdAsk(workstreamId, stubResponse) {
    let release
    let notifyArrived
    const arrived = new Promise((resolve) => { notifyArrived = resolve })
    const gate = new Promise((resolve) => { release = resolve })
    askHolds.set(workstreamId, { gate, release, notifyArrived, stubResponse })
    return {
      arrived,
      release: () => {
        askHolds.delete(workstreamId)
        release()
      },
    }
  }

  function holdDocumentSaveResponse(workstreamId) {
    let release
    let notifyCommitted
    const committed = new Promise((resolve) => { notifyCommitted = resolve })
    const gate = new Promise((resolve) => { release = resolve })
    docSaveResponseHolds.set(workstreamId, { gate, release, notifyCommitted })
    return {
      committed,
      release: () => {
        docSaveResponseHolds.delete(workstreamId)
        release()
      },
    }
  }

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    const askMatch = req.method === 'POST' ? parsed.pathname.match(/^\/workstreams\/([^/]+)\/overview\/chat$/) : null
    if (askMatch) {
      const workstreamId = decodeURIComponent(askMatch[1])
      const hold = askHolds.get(workstreamId)
      if (hold) {
        req.resume()
        hold.notifyArrived()
        await hold.gate
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(hold.stubResponse))
        return
      }
    }

    const docSaveMatch = req.method === 'PATCH' ? parsed.pathname.match(/^\/workstreams\/([^/]+)\/document$/) : null
    const docSaveHold = docSaveMatch ? docSaveResponseHolds.get(decodeURIComponent(docSaveMatch[1])) : undefined

    const upstream = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (upstreamRes) => {
        if (docSaveHold) {
          const chunks = []
          upstreamRes.on('data', (chunk) => chunks.push(chunk))
          upstreamRes.on('end', async () => {
            docSaveHold.notifyCommitted()
            await docSaveHold.gate
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
            res.end(Buffer.concat(chunks))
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

  return { server, holdAsk, holdDocumentSaveResponse }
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
    // modifiers: 2 = Ctrl, 8 = Shift => 10
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      modifiers: 10,
      windowsVirtualKeyCode: vk,
      key: upper,
      code,
    })
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers: 10,
      windowsVirtualKeyCode: vk,
      key: upper,
      code,
    })
  }

  async pressKey(key, code, windowsVirtualKeyCode) {
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code,
      windowsVirtualKeyCode,
    })
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode,
    })
  }

  close() {
    try { this.ws.close() } catch { /* ignore */ }
  }
}

const tempHome = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-switching-'))
const authTokenPath = path.join(tempHome, 'sidecar.token')
const stdinLogPath = path.join(tempHome, 'agent-stdin.log')
const fakeShellPath = path.join(tempHome, 'fake-waiting-shell')
let sidecar = null
let proxyServer = null
let electron = null
let cdp = null
let sidecarOutput = ''

try {
  // Fake shell:
  // - If cwd contains "output-repo", prints periodic non-waiting output lines.
  // - Otherwise prints a waiting approval prompt and logs ANY stdin byte to stdinLogPath!
  await writeFile(
    fakeShellPath,
    `#!${process.execPath}
const fs = require('node:fs')
const cwd = process.cwd()
if (cwd.includes('output-repo') || cwd.includes('filler-')) {
  process.stdout.write('Working on background batch...\\r\\n')
  process.stdin.on('data', (chunk) => {
    process.stdout.write('Output line: ' + chunk.toString('utf8').trim() + '\\r\\n')
  })
  setInterval(() => {}, 1000)
} else {
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(true)
  process.stdout.write('Approval required. Approve this test command?\\r\\n1. Yes, continue\\r\\n2. No, stop\\r\\nEnter choice: ')
  process.stdin.on('data', (chunk) => {
    fs.appendFileSync(${JSON.stringify(stdinLogPath)}, chunk)
    process.stdout.write('\\r\\nProceeding after reply.\\r\\n')
  })
  setInterval(() => {}, 1000)
}
`,
    'utf8',
  )
  await chmod(fakeShellPath, 0o755)
  await writeFile(stdinLogPath, '', 'utf8')

  // 1. Create a shared git repo for A & B (same directory!), a repo for C, and 20 extra repos so P2 sits on page 2!
  const reposRoot = path.join(tempHome, 'repos')
  const sharedRepo = path.join(reposRoot, 'shared-trading-repo')
  const repoC = path.join(reposRoot, 'output-repo-c')
  const pageTwoRepo = path.join(reposRoot, 'zz-page-two-target')
  await mkdir(sharedRepo, { recursive: true })
  await mkdir(repoC, { recursive: true })
  await mkdir(pageTwoRepo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: sharedRepo })
  execFileSync('git', ['init', '-q'], { cwd: repoC })
  execFileSync('git', ['init', '-q'], { cwd: pageTwoRepo })

  const nowMs = Date.now()
  await seedClaudeSession(tempHome, repoC, 'sess-c', 'Analyze output repo C', new Date(nowMs - 3 * 60_000).toISOString())

  // Seed 20 filler workstreams (minutesAgo 10..29) + pageTwoRepo (minutesAgo 40) so pageTwoRepo starts beyond the first 20!
  for (let i = 0; i < 20; i += 1) {
    const dir = path.join(reposRoot, `filler-${String(i).padStart(2, '0')}`)
    await mkdir(dir, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: dir })
    await seedClaudeSession(
      tempHome,
      dir,
      `sess-filler-${i}`,
      `Filler workstream ${i}`,
      new Date(nowMs - (10 + i) * 60_000).toISOString(),
    )
  }
  await seedClaudeSession(tempHome, pageTwoRepo, 'sess-p2', 'Page two waiting target', new Date(nowMs - 45 * 60_000).toISOString())

  // Start real sidecar + controllable proxy.
  const sidecarPort = await findFreePort()
  const proxyPort = await findFreePort()
  const sidecarBase = `http://127.0.0.1:${sidecarPort}`
  const sidecarEnv = {
    HOME: tempHome,
    USER: 'switching-test',
    LANG: 'en_US.UTF-8',
    XDG_CONFIG_HOME: path.join(tempHome, '.config'),
    XDG_CACHE_HOME: path.join(tempHome, '.cache'),
    PATH: ['/usr/bin', '/bin'].join(path.delimiter),
    SHELL: fakeShellPath,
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

  await waitFor(async () => (await fetch(`${sidecarBase}/health`)).ok, 'sidecar health', 20_000)
  const authToken = (await readFile(authTokenPath, 'utf8')).trim()

  const proxy = createSidecarProxy(sidecarPort)
  proxyServer = proxy.server
  await new Promise((resolve, reject) => {
    proxyServer.once('error', reject)
    proxyServer.listen(proxyPort, '127.0.0.1', resolve)
  })

  // Create TWO distinct workstreams (A and B) in the EXACT SAME directory `sharedRepo`!
  const seedTermA = await requestJson(sidecarBase, '/terminals', authToken, {
    method: 'POST',
    body: { kind: 'shell', cwd: sharedRepo, title: 'Seed A' },
  })
  const seedTermB = await requestJson(sidecarBase, '/terminals', authToken, {
    method: 'POST',
    body: { kind: 'shell', cwd: sharedRepo, title: 'Seed B' },
  })
  const wsAId = seedTermA.workstreamId
  const wsBId = seedTermB.workstreamId
  assert.ok(wsAId && wsBId && wsAId !== wsBId, 'A and B must be distinct workstreams in the same directory')

  // Interact with both seed shells once so the sidecar indexes both same-directory workstreams durably.
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(seedTermA.id)}/write`, authToken, {
    method: 'POST',
    body: { data: 'seed-a\n' },
  })
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(seedTermB.id)}/write`, authToken, {
    method: 'POST',
    body: { data: 'seed-b\n' },
  })
  await new Promise((r) => setTimeout(r, 150))
  await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsAId)}/name`, authToken, {
    method: 'POST',
    body: { name: 'Execution quality' },
  })
  await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/name`, authToken, {
    method: 'POST',
    body: { name: 'Latency investigation' },
  })
  for (const [id, text] of [[wsAId, 'Initial execution notes.'], [wsBId, 'Initial latency notes.']]) {
    const doc = await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(id)}/document`, authToken)
    await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(id)}/document`, authToken, {
      method: 'PATCH',
      body: { ...doc, sections: { ...doc.sections, overview: text } },
    })
  }
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(seedTermA.id)}/close`, authToken, { method: 'POST' })
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(seedTermB.id)}/close`, authToken, { method: 'POST' })
  // Reset stdin log before Acceptance Check 2 so only waiting-terminal stdin is tracked.
  await writeFile(stdinLogPath, '', 'utf8')

  const snap = await requestJson(sidecarBase, '/snapshot', authToken)
  const wsC = snap.workstreams.find((w) => w.repoRoot === repoC)
  const wsP2 = snap.workstreams.find((w) => w.repoRoot === pageTwoRepo)
  assert.ok(wsC && wsP2, 'expected C and Page Two workstreams')
  await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsC.id)}/name`, authToken, {
    method: 'POST',
    body: { name: 'Batch reporter' },
  })
  await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsP2.id)}/name`, authToken, {
    method: 'POST',
    body: { name: 'Page Two Target' },
  })

  // Launch headless Electron pointed at our proxy.
  const cdpPort = await findFreePort()
  const profileDir = path.join(tempHome, 'profile')
  electron = spawn(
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
        USER: 'switching-test',
        LANG: 'en_US.UTF-8',
        XDG_CONFIG_HOME: path.join(tempHome, '.config'),
        XDG_CACHE_HOME: path.join(tempHome, '.cache'),
        PATH: ['/usr/bin', '/bin'].join(path.delimiter),
        SHELL: fakeShellPath,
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
  cdp = new CdpClient(ws)
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('#projects-list .project-card').length === 20`), 'initial 20 sidebar cards', 15_000)

  async function clickCard(id) {
    await cdp.eval(`(() => {
      const card = document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(id)}) + ']')
      if (!card) throw new Error('Card not found: ' + ${JSON.stringify(id)})
      card.click()
    })()`)
    await waitFor(async () => {
      return await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(id)} && !document.querySelector('#project-detail').classList.contains('awaiting-detail')`)
    }, `select ${id}`)
  }

  // =========================================================================
  // ACCEPTANCE CHECK 1: Same-directory Ask draft in A + Document edit in B.
  // Toggle twice via Ctrl+Shift+B; verify draft, selection, and focus return intact.
  // Also verify off-screen draft archive guard, conflict detection, and late Ask reply safety.
  // =========================================================================
  await clickCard(wsAId)
  await cdp.eval(`(() => {
    document.querySelector('#overview-chat-toggle').click()
    const q = document.querySelector('#overview-chat-question')
    q.value = 'Why did execution quality drop on partial fills?'
    q.focus()
    q.setSelectionRange(8, 25)
    q.dispatchEvent(new Event('input', { bubbles: true }))
    q.dispatchEvent(new Event('select', { bubbles: true }))
  })()`)

  await clickCard(wsBId)
  await waitFor(async () => await cdp.eval(`!document.querySelector('#document-edit-button').disabled`), 'B document loaded')
  await cdp.eval(`(() => {
    document.querySelector('#document-edit-button').click()
    const overview = document.querySelector('#document-section-input-overview')
    const findings = document.querySelector('#document-section-input-findings')
    overview.value = 'Latency spike traced to cold connection pool.'
    overview.dispatchEvent(new Event('input', { bubbles: true }))
    findings.value = 'p99 jumped from 14ms to 190ms under burst load.'
    findings.focus()
    findings.setSelectionRange(10, 22)
    findings.dispatchEvent(new Event('input', { bubbles: true }))
    findings.dispatchEvent(new Event('select', { bubbles: true }))
  })()`)

  // Toggle #1: B (focused in Findings textarea) -> Ctrl+Shift+B -> returns to A (Ask open, text + selection + focus intact!)
  await cdp.dispatchShortcut('b')
  await waitFor(async () => await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(wsAId)}`), 'toggle 1 to A')
  const stateA1 = await cdp.eval(`(() => {
    const q = document.querySelector('#overview-chat-question')
    return {
      drawerOpen: document.querySelector('#project-detail').classList.contains('knowledge-open'),
      value: q.value,
      start: q.selectionStart,
      end: q.selectionEnd,
      focused: document.activeElement === q,
    }
  })()`)
  assert.deepEqual(stateA1, {
    drawerOpen: true,
    value: 'Why did execution quality drop on partial fills?',
    start: 8,
    end: 25,
    focused: true,
  }, 'Toggle 1 must restore A Ask draft, selection, and focus')

  // Off-screen draft on B must protect B from accidental sidebar archiving while A is selected.
  await cdp.eval(`document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsBId)}) + '] .project-archive-button').click()`)
  await waitFor(async () => await cdp.eval(`/save or cancel/i.test(document.querySelector('#app-notice').textContent ?? '')`), 'off-screen draft blocks archive')

  // Toggle #2: A (focused in Ask textarea) -> Ctrl+Shift+B -> returns to B (Document editor open, Findings text + selection + focus intact!)
  await cdp.dispatchShortcut('b')
  await waitFor(async () => await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(wsBId)}`), 'toggle 2 to B')
  const stateB1 = await cdp.eval(`(() => {
    const overview = document.querySelector('#document-section-input-overview')
    const findings = document.querySelector('#document-section-input-findings')
    return {
      formVisible: !document.querySelector('#document-form').classList.contains('hidden'),
      overview: overview?.value,
      findings: findings?.value,
      start: findings?.selectionStart,
      end: findings?.selectionEnd,
      focused: document.activeElement === findings,
    }
  })()`)
  assert.deepEqual(stateB1, {
    formVisible: true,
    overview: 'Latency spike traced to cold connection pool.',
    findings: 'p99 jumped from 14ms to 190ms under burst load.',
    start: 10,
    end: 22,
    focused: true,
  }, 'Toggle 2 must restore B document draft, selection, and focus')

  // Toggle round 2 (B -> A -> B) while simulating an external document change on B!
  await cdp.dispatchShortcut('b')
  await waitFor(async () => await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(wsAId)}`), 'toggle 3 to A')
  const docBServer = await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken)
  await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken, {
    method: 'PATCH',
    body: {
      ...docBServer,
      sections: { ...docBServer.sections, overview: 'External edit from another agent.' },
    },
  })
  await cdp.dispatchShortcut('b')
  await waitFor(async () => await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(wsBId)}`), 'toggle 4 to B')
  await waitFor(async () => await cdp.eval(`/changed elsewhere/i.test(document.querySelector('#document-status').textContent ?? '')`), 'external document change conflict notice')
  // Draft must still be preserved in the editor!
  assert.equal(await cdp.eval(`document.querySelector('#document-section-input-findings').value`), 'p99 jumped from 14ms to 190ms under burst load.')
  // Clicking Save article after review saves and clears the draft cleanly.
  await cdp.eval(`document.querySelector('#document-save-button').click()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#document-form').classList.contains('hidden')`), 'B document saved cleanly')

  // Late Ask response in A must leave newer typing intact!
  await cdp.dispatchShortcut('b')
  await waitFor(async () => await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(wsAId)}`), 'return to A for late Ask test')
  const askHold = proxy.holdAsk(wsAId, {
    answer: 'Earlier answer for execution quality.',
    sourceSessionIds: [],
    evidenceSessionsUsed: 0,
    evidenceSessionsTotal: 0,
  })
  await cdp.eval(`document.querySelector('#overview-chat-send').click()`)
  await Promise.race([
    askHold.arrived,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for overview chat request')), 10_000)),
  ])
  await cdp.eval(`(() => {
    const q = document.querySelector('#overview-chat-question')
    q.value = 'Newer typing while response is in flight'
    q.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  askHold.release()
  await waitFor(async () => await cdp.eval(`document.querySelector('#overview-chat-history').textContent.includes('Earlier answer for execution quality.')`), 'late Ask response rendered')
  assert.equal(
    await cdp.eval(`document.querySelector('#overview-chat-question').value`),
    'Newer typing while response is in flight',
    'late Ask response must not overwrite newer typing',
  )
  // Clear Ask draft on A before moving on.
  await cdp.eval(`(() => {
    const q = document.querySelector('#overview-chat-question')
    q.value = ''
    q.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('#overview-chat-close').click()
  })()`)
  console.log('[workstream-switching] ✓ Acceptance 1 passed (same-dir Ask + Doc drafts, cursor/focus, conflict review, late reply safety)')

  // =========================================================================
  // ACCEPTANCE CHECK 2: Two waiting terminals in B + one on page 2 (beyond row 20).
  // Resolve one in the background. Ctrl+Shift+J cycles remaining prompts in order
  // from text field, terminal focus, and HUD iframe without sending keystrokes.
  // Also verify closed-terminal Previous workstream does not spawn a new PTY.
  // =========================================================================
  // Pin B and start its terminals first so B stays at row 0 (sidebar page 1 stays at 20 cards).
  // Then start waiting P2 BEFORE 19 newer live filler shells so P2 sorts to row 20 (page 2, beyond row 20)!
  await clickCard(wsBId)
  await cdp.eval(`(() => {
    const pin = document.querySelector('#projects-list .project-pin-button[data-pin-project-id=' + JSON.stringify(${JSON.stringify(wsBId)}) + ']')
    if (pin.getAttribute('aria-pressed') !== 'true') pin.click()
    document.querySelector('.workstream-view-tab[data-view="overview"]').click()
  })()`)
  const termB1 = await requestJson(sidecarBase, '/terminals', authToken, {
    method: 'POST',
    body: { kind: 'claude', cwd: sharedRepo, workstreamId: wsBId, title: 'B Wait 1' },
  })
  await new Promise((r) => setTimeout(r, 120))
  const termB2 = await requestJson(sidecarBase, '/terminals', authToken, {
    method: 'POST',
    body: { kind: 'claude', cwd: sharedRepo, workstreamId: wsBId, title: 'B Wait 2' },
  })
  await new Promise((r) => setTimeout(r, 80))
  const termP2 = await requestJson(sidecarBase, '/terminals', authToken, {
    method: 'POST',
    body: { kind: 'claude', cwd: pageTwoRepo, workstreamId: wsP2.id, title: 'P2 Wait' },
  })
  await new Promise((r) => setTimeout(r, 80))
  const fillerWorkstreams = snap.workstreams.filter((w) => path.basename(w.repoRoot).startsWith('filler-')).slice(0, 19)
  const fillerTerminals = []
  for (const fw of fillerWorkstreams) {
    const t = await requestJson(sidecarBase, '/terminals', authToken, {
      method: 'POST',
      body: { kind: 'shell', cwd: fw.repoRoot, workstreamId: fw.id, title: `Live ${path.basename(fw.repoRoot)}` },
    })
    fillerTerminals.push(t)
  }

  // Wait until all 3 waiting terminals are marked needsInput on the sidecar AND all 21 live workstreams are synced in renderer.
  await waitFor(async () => {
    const list = await requestJson(sidecarBase, '/terminals', authToken)
    const waiting = list.terminals.filter((t) => [termB1.id, termB2.id, termP2.id].includes(t.id) && t.needsInput)
    return waiting.length === 3
  }, 'three terminals waiting for input on sidecar', 15_000)
  await waitFor(async () => {
    return await cdp.eval(`document.querySelectorAll('#projects-list .project-card').length === 20 && Boolean(document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsBId)}) + '] .project-input-indicator')) && !document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsP2.id)}) + ']')`)
  }, 'B waiting at row 0 and waiting P2 hidden on page 2', 15_000)

  // Start on B's Overview -> Press Ctrl+Shift+J -> jumps to (B, termB1).
  await cdp.dispatchShortcut('j')
  await waitFor(async () => {
    return await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(wsBId)} && document.querySelector('#terminal-tabs .terminal-tab.selected')?.dataset.terminalId === ${JSON.stringify(termB1.id)}`)
  }, 'Next waiting #1 jumps to B Wait 1')

  // Resolve termB2 in the background by closing it!
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(termB2.id)}/close`, authToken, { method: 'POST' })
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('#terminal-tabs .terminal-tab').length === 1`), 'termB2 resolved/closed in renderer')

  // Focus is inside xterm terminal on B Wait 1 -> press Ctrl+Shift+J -> skips resolved termB2 and jumps to Page Two Target!
  await cdp.dispatchShortcut('j')
  await waitFor(async () => {
    return await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(wsP2.id)} && document.querySelector('#terminal-tabs .terminal-tab.selected')?.dataset.terminalId === ${JSON.stringify(termP2.id)}`)
  }, 'Next waiting #2 jumps from terminal focus to Page Two Target')
  // Jumping to Page Two Target must reveal it in the sidebar!
  assert.equal(
    await cdp.eval(`Boolean(document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsP2.id)}) + ']'))`),
    true,
    'jumping to a page-2 waiting workstream must reveal it in the sidebar',
  )

  // Now focus the opaque sandboxed progress panel HUD iframe via real mouse click and press Ctrl+Shift+J -> wraps back to (B, termB1)!
  const hudRect = await cdp.eval(`(() => {
    const r = document.querySelector('#terminal-hud-frame').getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(80, r.height / 2)) }
  })()`)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: hudRect.x, y: hudRect.y, button: 'left', clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: hudRect.x, y: hudRect.y, button: 'left', clickCount: 1 })
  await cdp.dispatchShortcut('j')
  await waitFor(async () => {
    return await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(wsBId)} && document.querySelector('#terminal-tabs .terminal-tab.selected')?.dataset.terminalId === ${JSON.stringify(termB1.id)}`)
  }, 'Next waiting #3 from HUD iframe wraps back to B Wait 1')

  // Assert ZERO keystrokes were sent to any waiting agent!
  const stdinBytes = await readFile(stdinLogPath)
  assert.equal(stdinBytes.length, 0, `Next waiting must never send keystrokes to agents, got ${stdinBytes.toString('utf8')}`)

  // Close all filler + waiting terminals, switch to A, then press Ctrl+Shift+B to return to B -> must NOT start a new PTY!
  await Promise.all(
    fillerTerminals.map((t) => requestJson(sidecarBase, `/terminals/${encodeURIComponent(t.id)}/close`, authToken, { method: 'POST' })),
  )
  await clickCard(wsAId)
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(termB1.id)}/close`, authToken, { method: 'POST' })
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(termP2.id)}/close`, authToken, { method: 'POST' })
  await waitFor(async () => (await requestJson(sidecarBase, '/terminals', authToken)).terminals.length === 0, 'all waiting terminals closed')

  await cdp.dispatchShortcut('b')
  await waitFor(async () => await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(wsBId)}`), 'Previous workstream returns to B after terminal closed')
  const termListAfterReturn = await requestJson(sidecarBase, '/terminals', authToken)
  assert.equal(termListAfterReturn.terminals.length, 0, 'Previous workstream must never spawn a new process when returning to a closed terminal')
  console.log('[workstream-switching] ✓ Acceptance 2 passed (Next waiting across tabs & page 2, HUD iframe + xterm, 0 keystrokes, no auto-spawn)')

  // =========================================================================
  // ACCEPTANCE CHECK 3: Visit A, B, then C. Let A produce output.
  // Open Quick switch (Ctrl+Shift+P) -> B is first & selected, order stays steady while A produces output.
  // Press Enter -> B opens. Press Ctrl+Shift+B -> C opens. Sidebar stays stable.
  // =========================================================================
  const outputTermA = await requestJson(sidecarBase, '/terminals', authToken, {
    method: 'POST',
    body: { kind: 'shell', cwd: repoC, workstreamId: wsAId, title: 'A Output Shell' },
  })
  await clickCard(wsAId)
  await clickCard(wsBId)
  await clickCard(wsC.id)

  // Let A produce terminal output (must NOT change recency or steal Quick switch #1!).
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(outputTermA.id)}/write`, authToken, {
    method: 'POST',
    body: { data: 'heartbeat-1\n' },
  })
  await new Promise((r) => setTimeout(r, 250))

  const sidebarOrderBefore = await cdp.eval(`[...document.querySelectorAll('#projects-list .project-card')].map((c) => c.dataset.projectId)`)

  // Open Quick switch via Ctrl+Shift+P.
  await cdp.dispatchShortcut('p')
  await waitFor(async () => await cdp.eval(`document.querySelector('#switcher-dialog').open`), 'Quick switch dialog open')

  const qsBeforeOutput = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll('#switcher-results .switcher-row')]
    return {
      names: rows.map((r) => r.querySelector('.switcher-name')?.textContent),
      activeIndex: rows.findIndex((r) => r.classList.contains('active')),
    }
  })()`)
  assert.equal(qsBeforeOutput.activeIndex, 0, 'first recent workstream must be selected by default')
  assert.equal(qsBeforeOutput.names[0]?.toLowerCase(), 'latency investigation', 'B must be first in Quick switch after visiting A -> B -> C')
  assert.equal(qsBeforeOutput.names[1]?.toLowerCase(), 'execution quality', 'A must be second in Quick switch')
  assert.equal(new Set(qsBeforeOutput.names).size, qsBeforeOutput.names.length, 'each workstream must appear only once in Quick switch')

  // Let A produce more output while Quick switch is open -> order must stay steady!
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(outputTermA.id)}/write`, authToken, {
    method: 'POST',
    body: { data: 'heartbeat-2\n' },
  })
  await new Promise((r) => setTimeout(r, 250))
  const qsAfterOutput = await cdp.eval(`[...document.querySelectorAll('#switcher-results .switcher-row .switcher-name')].map((el) => el.textContent)`)
  assert.deepEqual(qsAfterOutput, qsBeforeOutput.names, 'Quick switch order must remain steady while open')

  // Press Enter -> B opens!
  await cdp.pressKey('Enter', 'Enter', 13)
  await waitFor(async () => await cdp.eval(`!document.querySelector('#switcher-dialog').open && document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(wsBId)}`), 'Enter in Quick switch opens B')

  // Press Ctrl+Shift+B -> C opens!
  await cdp.dispatchShortcut('b')
  await waitFor(async () => await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(wsC.id)}`), 'Previous workstream returns to C')

  // Sidebar order stayed stable!
  const sidebarOrderAfter = await cdp.eval(`[...document.querySelectorAll('#projects-list .project-card')].map((c) => c.dataset.projectId)`)
  assert.deepEqual(sidebarOrderAfter, sidebarOrderBefore, 'sidebar order and pagination must remain stable')

  // Verify F1 keyboard help lists both new shortcuts.
  await cdp.pressKey('F1', 'F1', 112)
  await waitFor(async () => await cdp.eval(`document.querySelector('#keyboard-help-dialog').open`), 'F1 help opens')
  const helpText = await cdp.eval(`document.querySelector('#keyboard-help-dialog').textContent`)
  assert.ok(helpText.includes('Ctrl/Cmd+Shift+B'), 'F1 help must list Ctrl/Cmd+Shift+B')
  assert.ok(helpText.includes('Ctrl/Cmd+Shift+J'), 'F1 help must list Ctrl/Cmd+Shift+J')
  await cdp.eval(`document.querySelector('#keyboard-help-close').click()`)

  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(outputTermA.id)}/close`, authToken, { method: 'POST' })
  console.log('[workstream-switching] ✓ Acceptance 3 passed (recent-first Quick switch, steady open order, Enter->B, Prev->C, stable sidebar, F1 help)')

  // =========================================================================
  // REVIEW REGRESSION 1 (High): Single-section review save preserves external
  // edits to other sections, and shows both versions if the same section changed.
  // =========================================================================
  await clickCard(wsBId)
  await cdp.eval(`document.querySelector('.workstream-view-tab[data-view="overview"]').click()`)
  await waitFor(async () => await cdp.eval(`!document.querySelector('#document-edit-button').disabled`), 'B doc ready for review regression 1')

  const suggest1 = proxy.holdAsk(wsBId, {
    answer: 'Suggested overview rewrite.',
    section: 'overview',
    replacement: 'Proposed Overview v2.',
    sourceSessionIds: [],
    evidenceSessionsUsed: 0,
    evidenceSessionsTotal: 0,
  })
  await cdp.eval(`(() => {
    document.querySelector('#overview-chat-toggle').click()
    document.querySelector('#overview-chat-mode').value = 'rewrite'
    document.querySelector('#overview-chat-mode').dispatchEvent(new Event('change'))
    document.querySelector('#overview-chat-section').value = 'overview'
    document.querySelector('#overview-chat-question').value = 'Tighten overview'
    document.querySelector('#overview-chat-send').click()
  })()`)
  await suggest1.arrived
  suggest1.release()
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('#overview-chat-history button[data-review-turn]'))`), 'Ask suggestion review button rendered')
  await cdp.eval(`document.querySelector('#overview-chat-history button[data-review-turn]').click()`)
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('#document-section-input-overview'))`), 'single-section review open for overview')

  // Switch away to A and externally update Findings on B from another client.
  await clickCard(wsAId)
  const docBeforeExtFindings = await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken)
  await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken, {
    method: 'PATCH',
    body: {
      ...docBeforeExtFindings,
      sections: { ...docBeforeExtFindings.sections, findings: 'External Findings saved by another client.' },
    },
  })

  // Return to B and click Save -> Overview updates AND external Findings survives!
  await clickCard(wsBId)
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('#document-section-input-overview'))`), 'overview review restored on B')
  // Wait for loadWorkstreamDocument to pull the external Findings revision cleanly.
  await new Promise((r) => setTimeout(r, 250))
  await cdp.eval(`document.querySelector('#document-save-button').click()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#document-form').classList.contains('hidden')`), 'single-section overview review saved')
  const docAfterOverviewSave = await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken)
  assert.equal(docAfterOverviewSave.sections.overview, 'Proposed Overview v2.')
  assert.equal(
    docAfterOverviewSave.sections.findings,
    'External Findings saved by another client.',
    'saving single-section Overview review must preserve external edits to Findings',
  )

  // Now verify same-section external conflict shows both versions before allowing overwrite!
  await cdp.eval(`document.querySelector('#overview-chat-toggle').click()`)
  const suggest2 = proxy.holdAsk(wsBId, {
    answer: 'Second overview rewrite.',
    section: 'overview',
    replacement: 'Proposed Overview v3.',
    sourceSessionIds: [],
    evidenceSessionsUsed: 0,
    evidenceSessionsTotal: 0,
  })
  await cdp.eval(`(() => {
    document.querySelector('#overview-chat-question').value = 'Tighten overview again'
    document.querySelector('#overview-chat-send').click()
  })()`)
  await suggest2.arrived
  suggest2.release()
  await waitFor(async () => await cdp.eval(`document.querySelectorAll('#overview-chat-history button[data-review-turn]').length >= 2`), 'second suggestion rendered')
  await cdp.eval(`[...document.querySelectorAll('#overview-chat-history button[data-review-turn]')].at(-1).click()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#document-section-input-overview')?.value === 'Proposed Overview v3.'`), 'second overview review open')
  await clickCard(wsAId)
  const docBeforeExtOverview = await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken)
  await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken, {
    method: 'PATCH',
    body: {
      ...docBeforeExtOverview,
      sections: { ...docBeforeExtOverview.sections, overview: 'External Overview conflict text.' },
    },
  })
  await clickCard(wsBId)
  const reviewConflict = await waitFor(async () => {
    return await cdp.eval(`(() => {
      const before = document.querySelector('.document-review-before p:last-of-type')?.textContent ?? ''
      const proposed = document.querySelector('#document-section-input-overview')?.value ?? ''
      const status = document.querySelector('#document-status')?.textContent ?? ''
      if (!before.includes('External Overview conflict text.')) return null
      return { before, proposed, status }
    })()`)
  }, 'both versions shown on same-section external conflict')
  assert.equal(reviewConflict.proposed, 'Proposed Overview v3.')
  assert.ok(/changed elsewhere/i.test(reviewConflict.status))
  await cdp.eval(`document.querySelector('#document-cancel-button').click()`)
  console.log('[workstream-switching] ✓ Review Regression 1 passed (single-section save preserves other sections & shows both versions on conflict)')

  // =========================================================================
  // REVIEW REGRESSION 2 (High): Delayed save preserves newer typing across
  // switch-away, and early return re-enables controls without false conflict.
  // =========================================================================
  await cdp.eval(`document.querySelector('#document-edit-button').click()`)
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('#document-section-input-findings'))`), 'manual editor open for delayed save test')
  await cdp.eval(`(() => {
    const f = document.querySelector('#document-section-input-findings')
    f.value = 'First submitted line.'
    f.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)

  // Sub-case 2a: Server commits save, response delayed -> type more -> switch away -> response arrives -> return -> newer text survives!
  const saveHold1 = proxy.holdDocumentSaveResponse(wsBId)
  await cdp.eval(`document.querySelector('#document-save-button').click()`)
  await saveHold1.committed
  await cdp.eval(`(() => {
    const f = document.querySelector('#document-section-input-findings')
    f.value = 'First submitted line. Plus newer typing while save delayed.'
    f.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await clickCard(wsAId)
  saveHold1.release()
  await new Promise((r) => setTimeout(r, 250))
  await clickCard(wsBId)
  const afterDelayedAway = await cdp.eval(`({
    formVisible: !document.querySelector('#document-form').classList.contains('hidden'),
    findings: document.querySelector('#document-section-input-findings')?.value,
    saveDisabled: document.querySelector('#document-save-button').disabled,
    cancelDisabled: document.querySelector('#document-cancel-button').disabled,
    status: document.querySelector('#document-status').textContent,
  })`)
  assert.equal(afterDelayedAway.formVisible, true)
  assert.equal(afterDelayedAway.findings, 'First submitted line. Plus newer typing while save delayed.')
  assert.equal(afterDelayedAway.saveDisabled, false)
  assert.equal(afterDelayedAway.cancelDisabled, false)
  assert.ok(!/changed elsewhere/i.test(afterDelayedAway.status), `unexpected false conflict: ${afterDelayedAway.status}`)

  // Sub-case 2b: Server commits save, response delayed -> type more -> switch away -> return BEFORE response -> response arrives -> controls re-enable, no false conflict, newer text stays!
  const saveHold2 = proxy.holdDocumentSaveResponse(wsBId)
  await cdp.eval(`document.querySelector('#document-save-button').click()`)
  await saveHold2.committed
  await cdp.eval(`(() => {
    const f = document.querySelector('#document-section-input-findings')
    f.value = 'Second wave typing before delayed response returns.'
    f.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await clickCard(wsAId)
  await clickCard(wsBId)
  await new Promise((r) => setTimeout(r, 200))
  const whileStillInFlight = await cdp.eval(`({
    status: document.querySelector('#document-status').textContent,
    findings: document.querySelector('#document-section-input-findings')?.value,
  })`)
  assert.ok(!/changed elsewhere/i.test(whileStillInFlight.status), `own in-flight save must not be flagged as external edit: ${whileStillInFlight.status}`)
  assert.equal(whileStillInFlight.findings, 'Second wave typing before delayed response returns.')

  saveHold2.release()
  await waitFor(async () => {
    return await cdp.eval(`!document.querySelector('#document-save-button').disabled && !document.querySelector('#document-cancel-button').disabled`)
  }, 'Save and Cancel re-enabled after returning before delayed save response')
  const afterEarlyReturnSettle = await cdp.eval(`({
    findings: document.querySelector('#document-section-input-findings')?.value,
    status: document.querySelector('#document-status').textContent,
  })`)
  assert.equal(afterEarlyReturnSettle.findings, 'Second wave typing before delayed response returns.')
  assert.ok(!/changed elsewhere/i.test(afterEarlyReturnSettle.status))
  await cdp.eval(`document.querySelector('#document-save-button').click()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#document-form').classList.contains('hidden')`), 'final save clears editor')
  console.log('[workstream-switching] ✓ Review Regression 2 passed (delayed save keeps newer typing & early return refreshes controls without false conflict)')

  // =========================================================================
  // REVIEW REGRESSION 3 (High): Opening an Ask suggestion preserves a manual
  // draft so Cancel restores it and Save preserves edits to other sections.
  // =========================================================================
  await cdp.eval(`(() => {
    document.querySelector('#document-edit-button').click()
    const f = document.querySelector('#document-section-input-findings')
    f.value = 'Manual unfinished Findings draft.'
    f.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await clickCard(wsAId)
  await clickCard(wsBId)
  assert.equal(await cdp.eval(`document.querySelector('#document-section-input-findings')?.value`), 'Manual unfinished Findings draft.')

  // Open Overview suggestion review, then Cancel -> manual Findings draft must return!
  await cdp.eval(`(() => {
    document.querySelector('#overview-chat-toggle').click()
    document.querySelector('#overview-chat-history button[data-review-turn]').click()
  })()`)
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('#document-section-input-overview')) && !document.querySelector('#document-section-input-findings')`), 'Overview review opened over manual draft')
  await cdp.eval(`document.querySelector('#document-cancel-button').click()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#document-section-input-findings')?.value === 'Manual unfinished Findings draft.'`), 'Cancel restores manual Findings draft')

  // Open Overview suggestion review again, click Save -> Overview saves AND manual Findings draft stays intact!
  await cdp.eval(`(() => {
    document.querySelector('#overview-chat-toggle').click()
    document.querySelector('#overview-chat-history button[data-review-turn]').click()
  })()`)
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('#document-section-input-overview')) && !document.querySelector('#document-section-input-findings')`), 'Overview review reopened')
  await cdp.eval(`document.querySelector('#document-save-button').click()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#document-section-input-findings')?.value === 'Manual unfinished Findings draft.'`), 'Accepting Overview suggestion preserves manual Findings draft')
  assert.equal(await cdp.eval(`document.querySelector('#document-section-input-overview')?.value`), 'Proposed Overview v2.')
  await cdp.eval(`document.querySelector('#document-cancel-button').click()`)
  console.log('[workstream-switching] ✓ Review Regression 3 passed (manual draft survives suggestion Cancel and Save)')

  // =========================================================================
  // REVIEW REGRESSION 4 (Medium): Next waiting from sidebar search actually
  // moves focus into xterm (0 bytes on jump, 1 byte on typed char, search untouched).
  // =========================================================================
  await writeFile(stdinLogPath, '', 'utf8')
  const focusWaitTerm = await requestJson(sidecarBase, '/terminals', authToken, {
    method: 'POST',
    body: { kind: 'claude', cwd: sharedRepo, workstreamId: wsBId, title: 'Focus Verify Agent' },
  })
  await waitFor(async () => {
    const list = await requestJson(sidecarBase, '/terminals', authToken)
    return list.terminals.some((t) => t.id === focusWaitTerm.id && t.needsInput)
  }, 'focus verify terminal waiting')
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('#projects-list .project-card[data-project-id=' + JSON.stringify(${JSON.stringify(wsBId)}) + '] .project-input-indicator'))`), 'waiting badge on B')

  await clickCard(wsAId)
  await cdp.eval(`(() => {
    const search = document.querySelector('#projects-search')
    search.value = ''
    search.focus()
  })()`)
  await cdp.dispatchShortcut('j')
  await waitFor(async () => {
    return await cdp.eval(`document.querySelector('#projects-list .project-card.selected')?.dataset.projectId === ${JSON.stringify(wsBId)} && Boolean(document.activeElement?.closest('#terminal-host'))`)
  }, 'Next waiting moves focus from sidebar search into xterm')
  // Wait past fit/settle frames to verify focus is NOT lost afterward.
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(await cdp.eval(`Boolean(document.activeElement?.closest('#terminal-host'))`), true, 'focus must stay in xterm after fit/settle')
  assert.equal((await readFile(stdinLogPath)).length, 0, 'jump itself must send 0 bytes to terminal')

  // Now type a single character 'z' via real CDP key input -> goes to terminal (1 byte), NOT sidebar search!
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90 })
  await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: 'z', unmodifiedText: 'z', key: 'z' })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90 })
  await waitFor(async () => (await readFile(stdinLogPath)).length >= 1, 'typed character reaches terminal stdin')
  assert.equal(await cdp.eval(`document.querySelector('#projects-search').value`), '', 'typed character must not modify sidebar search')
  assert.equal((await readFile(stdinLogPath, 'utf8')), 'z', 'exactly the typed character should reach terminal stdin')
  await requestJson(sidecarBase, `/terminals/${encodeURIComponent(focusWaitTerm.id)}/close`, authToken, { method: 'POST' })
  console.log('[workstream-switching] ✓ Review Regression 4 passed (Next waiting moves and keeps focus in xterm: 0 bytes on jump, 1 byte on char)')

  // =========================================================================
  // REVIEW REGRESSION 5 (Medium): Reader Send notes -> Ask read-only inserts
  // notes alongside an existing unsent Ask question instead of replacing it.
  // =========================================================================
  await clickCard(wsAId)
  await cdp.eval(`(() => {
    document.querySelector('.workstream-view-tab[data-view="overview"]').click()
    document.querySelector('#overview-chat-toggle').click()
    const q = document.querySelector('#overview-chat-question')
    q.value = 'Existing unsent question about fills.'
    q.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await clickCard(wsBId)
  await clickCard(wsAId)
  await cdp.eval(`(() => {
    document.querySelector('#reader-notes-toggle').click()
    const notes = document.querySelector('#reader-notes-input')
    notes.value = '- Check fill slippage on batch 4'
    notes.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('#reader-notes-agent').click()
  })()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#reader-action-dialog').open`), 'Reader action dialog open')
  await cdp.eval(`document.querySelector('#reader-action-ask-readonly').click()`)
  const combinedAsk = await cdp.eval(`document.querySelector('#overview-chat-question').value`)
  assert.ok(combinedAsk.includes('Existing unsent question about fills.'), `existing Ask draft must be preserved, got: ${combinedAsk}`)
  assert.ok(combinedAsk.includes('Check fill slippage on batch 4'), `Reader notes must be inserted, got: ${combinedAsk}`)
  // Switch away and back -> combined draft survives!
  await clickCard(wsBId)
  await clickCard(wsAId)
  assert.equal(await cdp.eval(`document.querySelector('#overview-chat-question').value`), combinedAsk, 'combined Ask + Reader notes draft must survive switching')
  console.log('[workstream-switching] ✓ Review Regression 5 passed (Reader Send notes -> Ask read-only preserves unsent Ask question)')

  // =========================================================================
  // RETEST REGRESSION 6a (High): Restored manual draft after accepting a
  // suggestion preserves unrelated external edits (Findings) on final save!
  // =========================================================================
  await clickCard(wsBId)
  await cdp.eval(`document.querySelector('.workstream-view-tab[data-view="overview"]').click()`)
  await waitFor(async () => await cdp.eval(`!document.querySelector('#document-edit-button').disabled`), 'B doc ready for retest 6a')
  await cdp.eval(`(() => {
    document.querySelector('#document-edit-button').click()
    const d = document.querySelector('#document-section-input-decisions')
    d.value = 'Manual Decisions draft before review.'
    d.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  // Open Overview suggestion over manual Decisions draft.
  await cdp.eval(`(() => {
    document.querySelector('#overview-chat-toggle').click()
    document.querySelector('#overview-chat-history button[data-review-turn]').click()
  })()`)
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('#document-section-input-overview')) && !document.querySelector('#document-section-input-decisions')`), 'Overview review open for 6a')

  // Switch away, update Findings from a second client, return, accept Overview, then save Decisions!
  await clickCard(wsAId)
  const docBefore6a = await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken)
  await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken, {
    method: 'PATCH',
    body: {
      ...docBefore6a,
      sections: { ...docBefore6a.sections, findings: 'Second-client Findings during Overview review.' },
    },
  })
  await clickCard(wsBId)
  await new Promise((r) => setTimeout(r, 250))
  await cdp.eval(`document.querySelector('#document-save-button').click()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#document-section-input-decisions')?.value === 'Manual Decisions draft before review.'`), 'restored manual draft after accepting Overview')
  assert.equal(
    await cdp.eval(`document.querySelector('#document-section-input-findings')?.value`),
    'Second-client Findings during Overview review.',
    'restored manual draft must adopt external Findings instead of keeping stale text',
  )
  await cdp.eval(`document.querySelector('#document-save-button').click()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#document-form').classList.contains('hidden')`), 'manual draft saved cleanly in 6a')
  const storedAfter6a = await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken)
  assert.equal(storedAfter6a.sections.overview, 'Proposed Overview v2.')
  assert.equal(storedAfter6a.sections.findings, 'Second-client Findings during Overview review.', 'final manual save must preserve second-client Findings')
  assert.equal(storedAfter6a.sections.decisions, 'Manual Decisions draft before review.')

  // =========================================================================
  // RETEST REGRESSION 6b (High): Delayed suggestion save + extra typing + Cancel
  // preserves accepted Overview when saving the restored manual draft!
  // =========================================================================
  await cdp.eval(`(() => {
    document.querySelector('#document-edit-button').click()
    const d = document.querySelector('#document-section-input-decisions')
    d.value = 'Manual Decisions for delayed cancel test.'
    d.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await cdp.eval(`(() => {
    document.querySelector('#overview-chat-toggle').click()
    ;[...document.querySelectorAll('#overview-chat-history button[data-review-turn]')].at(-1).click()
  })()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#document-section-input-overview')?.value === 'Proposed Overview v3.'`), 'Overview v3 review open for 6b')
  const delayed6b = proxy.holdDocumentSaveResponse(wsBId)
  await cdp.eval(`document.querySelector('#document-save-button').click()`)
  await delayed6b.committed
  await cdp.eval(`(() => {
    const o = document.querySelector('#document-section-input-overview')
    o.value = 'Proposed Overview v3. Extra unaccepted typing.'
    o.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await clickCard(wsAId)
  delayed6b.release()
  await new Promise((r) => setTimeout(r, 250))
  await clickCard(wsBId)
  // Cancel the extra typing -> restores manual draft WITH the already-accepted Overview v3!
  await cdp.eval(`document.querySelector('#document-cancel-button').click()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#document-section-input-decisions')?.value === 'Manual Decisions for delayed cancel test.'`), 'manual draft restored after canceling extra review typing')
  assert.equal(
    await cdp.eval(`document.querySelector('#document-section-input-overview')?.value`),
    'Proposed Overview v3.',
    'restored manual draft must keep the accepted Overview from the completed delayed save',
  )
  await cdp.eval(`document.querySelector('#document-save-button').click()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#document-form').classList.contains('hidden')`), 'manual draft saved in 6b')
  const storedAfter6b = await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken)
  assert.equal(storedAfter6b.sections.overview, 'Proposed Overview v3.', 'final manual save must not revert accepted Overview')
  assert.equal(storedAfter6b.sections.decisions, 'Manual Decisions for delayed cancel test.')
  console.log('[workstream-switching] ✓ Retest Regression 6 passed (restored manual draft preserves external Findings & delayed accepted Overview)')

  // =========================================================================
  // RETEST REGRESSION 7 (High): Reopening same Ask suggestion preserves edits
  // to it, and opening a different suggestion protects those unsaved edits!
  // =========================================================================
  await cdp.eval(`(() => {
    document.querySelector('#overview-chat-toggle').click()
    document.querySelector('#overview-chat-history button[data-review-turn]').click()
  })()`)
  await waitFor(async () => await cdp.eval(`Boolean(document.querySelector('#document-section-input-overview'))`), 'review open for regression 7')
  await cdp.eval(`(() => {
    const o = document.querySelector('#document-section-input-overview')
    o.value = 'User-edited proposal text that must not be discarded.'
    o.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await clickCard(wsAId)
  await clickCard(wsBId)
  // Click Review article edit on the SAME reply -> keeps edited text!
  await cdp.eval(`(() => {
    document.querySelector('#overview-chat-toggle').click()
    document.querySelector('#overview-chat-history button[data-review-turn]').click()
  })()`)
  assert.equal(
    await cdp.eval(`document.querySelector('#document-section-input-overview')?.value`),
    'User-edited proposal text that must not be discarded.',
    'reopening the same Ask suggestion must preserve edits to it',
  )
  // Click Review article edit on a DIFFERENT reply -> warns and protects edited text!
  await cdp.eval(`(() => {
    document.querySelector('#overview-chat-toggle').click()
    ;[...document.querySelectorAll('#overview-chat-history button[data-review-turn]')].at(-1).click()
  })()`)
  const protectedStatus = await cdp.eval(`document.querySelector('#overview-chat-status').textContent`)
  assert.ok(/unsaved edits/i.test(protectedStatus), `expected protection warning, got: ${protectedStatus}`)
  assert.equal(
    await cdp.eval(`document.querySelector('#document-section-input-overview')?.value`),
    'User-edited proposal text that must not be discarded.',
    'switching to a different proposal must not silently discard edited proposal text',
  )
  await cdp.eval(`(() => {
    document.querySelector('#overview-chat-close').click()
    document.querySelector('#document-cancel-button').click()
  })()`)
  console.log('[workstream-switching] ✓ Retest Regression 7 passed (reopening Ask suggestion keeps edits & protects against replacement)')

  // =========================================================================
  // RETEST REGRESSION 8 (Medium): 1,000-char Ask + 1,100-char Reader notes
  // stays within 2,000 chars, preserves existing question, and shows remaining space!
  // =========================================================================
  await clickCard(wsAId)
  const existing1000 = 'Q'.repeat(1000)
  const notes1100 = `- ${'N'.repeat(1098)}`
  await cdp.eval(`(() => {
    document.querySelector('.workstream-view-tab[data-view="overview"]').click()
    document.querySelector('#overview-chat-toggle').click()
    const q = document.querySelector('#overview-chat-question')
    q.value = ${JSON.stringify(existing1000)}
    q.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('#reader-notes-toggle').click()
    const n = document.querySelector('#reader-notes-input')
    n.value = ${JSON.stringify(notes1100)}
    n.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('#reader-notes-agent').click()
  })()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#reader-action-dialog').open`), 'Reader action dialog open for 2000-char test')
  await cdp.eval(`document.querySelector('#reader-action-ask-readonly').click()`)
  const longAskState = await cdp.eval(`({
    value: document.querySelector('#overview-chat-question').value,
    length: document.querySelector('#overview-chat-question').value.length,
    sendDisabled: document.querySelector('#overview-chat-send').disabled,
    status: document.querySelector('#overview-chat-status').textContent,
  })`)
  assert.ok(longAskState.value.startsWith(existing1000), 'existing 1,000-char Ask question must be preserved intact')
  assert.ok(longAskState.length <= 2000, `combined Ask text must stay <= 2,000 chars, got ${longAskState.length}`)
  assert.equal(longAskState.sendDisabled, false, 'fitted Ask question must remain sendable without HTTP 400')
  assert.ok(/remaining|trimmed/i.test(longAskState.status), `expected remaining-space status, got: ${longAskState.status}`)
  console.log('[workstream-switching] ✓ Retest Regression 8 passed (1,000-char Ask + 1,100-char notes stays <= 2,000 chars & shows remaining space)')

  // =========================================================================
  // RETEST REGRESSION 9 (High): Retrying a save after HTTP 409 merges another
  // client's unrelated Findings edit instead of reverting it!
  // =========================================================================
  await clickCard(wsBId)
  await cdp.eval(`document.querySelector('.workstream-view-tab[data-view="overview"]').click()`)
  await waitFor(async () => await cdp.eval(`!document.querySelector('#document-edit-button').disabled`), 'B doc ready for regression 9')
  await cdp.eval(`(() => {
    document.querySelector('#document-edit-button').click()
    const d = document.querySelector('#document-section-input-decisions')
    d.value = 'Local Decisions edited before 409.'
    d.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  // Another client updates Findings while Decisions stays open in the editor (no switch away!).
  const docBefore9 = await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken)
  await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken, {
    method: 'PATCH',
    body: {
      ...docBefore9,
      sections: { ...docBefore9.sections, findings: 'Other client Findings saved before 409.' },
    },
  })
  // First Save triggers HTTP 409 -> must merge latest Findings into form while keeping local Decisions!
  await cdp.eval(`document.querySelector('#document-save-button').click()`)
  await waitFor(async () => {
    return await cdp.eval(`!document.querySelector('#document-save-button').disabled && document.querySelector('#document-section-input-findings')?.value === 'Other client Findings saved before 409.'`)
  }, '409 conflict handler merged latest Findings into form and re-enabled Save')
  assert.equal(
    await cdp.eval(`document.querySelector('#document-section-input-decisions')?.value`),
    'Local Decisions edited before 409.',
    '409 merge must keep local Decisions edit',
  )
  // Retry Save -> both sections must persist in storage!
  await cdp.eval(`document.querySelector('#document-save-button').click()`)
  await waitFor(async () => await cdp.eval(`document.querySelector('#document-form').classList.contains('hidden')`), '409 retry save succeeded')
  const storedAfter9 = await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken)
  assert.equal(storedAfter9.sections.decisions, 'Local Decisions edited before 409.', 'retried save must persist Decisions')
  assert.equal(storedAfter9.sections.findings, 'Other client Findings saved before 409.', 'retried save must preserve external Findings')
  console.log('[workstream-switching] ✓ Retest Regression 9 passed (409 conflict merges unrelated external Findings before retry)')

  // =========================================================================
  // RETEST REGRESSION 10 (High): A second unrelated external update must NOT
  // hide an unresolved conflict comparison on Findings!
  // =========================================================================
  await cdp.eval(`(() => {
    document.querySelector('#document-edit-button').click()
    const f = document.querySelector('#document-section-input-findings')
    f.value = 'Local conflicting Findings edit.'
    f.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await clickCard(wsAId)
  const docBefore10a = await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken)
  await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken, {
    method: 'PATCH',
    body: {
      ...docBefore10a,
      sections: { ...docBefore10a.sections, findings: 'External conflicting Findings edit.' },
    },
  })
  await clickCard(wsBId)
  await waitFor(async () => {
    return await cdp.eval(`Boolean([...document.querySelectorAll('.document-conflict-compare')].some((el) => el.textContent.includes('External conflicting Findings edit.')))`)
  }, 'initial Findings conflict comparison shown')

  // Switch away again, another client updates ONLY Overview, then return!
  await clickCard(wsAId)
  const docBefore10b = await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken)
  await requestJson(sidecarBase, `/workstreams/${encodeURIComponent(wsBId)}/document`, authToken, {
    method: 'PATCH',
    body: {
      ...docBefore10b,
      sections: { ...docBefore10b.sections, overview: 'Second unrelated Overview update.' },
    },
  })
  await clickCard(wsBId)
  await waitFor(async () => {
    return await cdp.eval(`document.querySelector('#document-section-input-overview')?.value === 'Second unrelated Overview update.'`)
  }, 'second unrelated Overview update adopted into form')
  const conflictAfterSecondUpdate = await cdp.eval(`({
    findings: document.querySelector('#document-section-input-findings')?.value,
    comparePanels: [...document.querySelectorAll('.document-conflict-compare')].map((el) => el.textContent),
    status: document.querySelector('#document-status').textContent,
  })`)
  assert.equal(conflictAfterSecondUpdate.findings, 'Local conflicting Findings edit.')
  assert.ok(
    conflictAfterSecondUpdate.comparePanels.some((text) => text.includes('External conflicting Findings edit.')),
    `Findings conflict comparison must remain visible after unrelated Overview update, got: ${JSON.stringify(conflictAfterSecondUpdate.comparePanels)}`,
  )
  assert.ok(/compare the latest saved/i.test(conflictAfterSecondUpdate.status), `expected comparison warning, got: ${conflictAfterSecondUpdate.status}`)
  await cdp.eval(`document.querySelector('#document-cancel-button').click()`)
  console.log('[workstream-switching] ✓ Retest Regression 10 passed (unresolved Findings conflict survives second unrelated external update)')
  console.log('[workstream-switching] All workstream switching acceptance checks and review regressions passed.')
} catch (error) {
  if (sidecarOutput) {
    process.stderr.write(`\n--- sidecar output ---\n${sidecarOutput.slice(-4000)}\n`)
  }
  throw error
} finally {
  if (cdp) cdp.close()
  if (electron && electron.exitCode === null && electron.signalCode === null) {
    electron.kill('SIGTERM')
    await Promise.race([once(electron, 'exit'), new Promise((r) => setTimeout(r, 4000))])
    if (electron.exitCode === null && electron.signalCode === null) electron.kill('SIGKILL')
  }
  if (proxyServer) await new Promise((resolve) => proxyServer.close(() => resolve()))
  if (sidecar && sidecar.exitCode === null && sidecar.signalCode === null) {
    sidecar.kill('SIGTERM')
    await Promise.race([once(sidecar, 'exit'), new Promise((r) => setTimeout(r, 3000))])
    if (sidecar.exitCode === null && sidecar.signalCode === null) sidecar.kill('SIGKILL')
  }
  await rm(tempHome, { recursive: true, force: true })
}
