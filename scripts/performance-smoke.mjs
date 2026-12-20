import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const root = path.resolve(__dirname, '..')

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((error) => error ? reject(error) : resolve(port))
    })
    server.on('error', reject)
  })
}

function httpRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const body = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body), 'utf8')
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method: options.method ?? 'GET',
      headers: {
        ...(options.headers ?? {}),
        ...(body === undefined ? {} : {
          'content-type': 'application/json',
          'content-length': String(body.length),
        }),
      },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.once('end', () => {
        const buffer = Buffer.concat(chunks)
        const text = buffer.toString('utf8')
        let json = null
        try { json = text ? JSON.parse(text) : null } catch { json = null }
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          bytes: buffer.length,
          text,
          json,
        })
      })
      res.once('error', reject)
    })
    req.once('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

async function waitUntil(fn, timeoutMs = 15_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw lastError ?? new Error('Timed out waiting for condition')
}

function fileSnapshot(filePath) {
  if (!existsSync(filePath)) return null
  const content = readFileSync(filePath)
  const info = statSync(filePath)
  return {
    mtimeMs: info.mtimeMs,
    sha256: createHash('sha256').update(content).digest('hex'),
  }
}

function linkNodeModulesReadOnly(sourceDir, targetDir, options = {}) {
  const { skipEntries = new Set(), scopeOverrides = new Map() } = options
  mkdirSync(targetDir, { recursive: true })
  if (!existsSync(sourceDir)) return
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (skipEntries.has(entry.name)) continue
    const src = path.join(sourceDir, entry.name)
    const dst = path.join(targetDir, entry.name)
    if (scopeOverrides.has(entry.name)) {
      const overrideMap = scopeOverrides.get(entry.name)
      mkdirSync(dst, { recursive: true })
      for (const scoped of readdirSync(src, { withFileTypes: true })) {
        const scopedSrc = overrideMap.get(scoped.name) ?? path.join(src, scoped.name)
        symlinkSync(scopedSrc, path.join(dst, scoped.name))
      }
      continue
    }
    symlinkSync(src, dst)
  }
}

function createDisposableUiWorkspace() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'gogoagent-ui-build-smoke-'))
  for (const file of ['package.json', 'pnpm-lock.yaml', 'tsconfig.base.json']) {
    cpSync(path.join(root, file), path.join(tmp, file))
  }
  mkdirSync(path.join(tmp, 'scripts'), { recursive: true })
  cpSync(path.join(root, 'scripts', 'ensure-ui-build.mjs'), path.join(tmp, 'scripts', 'ensure-ui-build.mjs'))

  const skipBuildAndModules = (src) => {
    const base = path.basename(src)
    return base !== 'dist' && base !== 'node_modules'
  }
  for (const pkg of ['packages/shared', 'apps/desktop', 'services/mobile']) {
    cpSync(path.join(root, pkg), path.join(tmp, pkg), { recursive: true, filter: skipBuildAndModules })
  }

  // Keep shared dependencies read-only via symlinks while isolating .cache and @gogoagent/shared.
  const sharedOverride = new Map([['@gogoagent', new Map([['shared', path.join(tmp, 'packages', 'shared')]])]])
  linkNodeModulesReadOnly(path.join(root, 'node_modules'), path.join(tmp, 'node_modules'), {
    skipEntries: new Set(['.cache']),
    scopeOverrides: sharedOverride,
  })
  mkdirSync(path.join(tmp, 'node_modules', '.cache'), { recursive: true })

  for (const pkg of ['packages/shared', 'apps/desktop', 'services/mobile']) {
    linkNodeModulesReadOnly(path.join(root, pkg, 'node_modules'), path.join(tmp, pkg, 'node_modules'), {
      scopeOverrides: sharedOverride,
    })
  }
  return tmp
}

async function testUiBuildReuseInvalidationAndLockCleanup() {
  const { acquireBuildLock, ensureUiBuild } = await import(path.join(root, 'scripts', 'ensure-ui-build.mjs'))

  // Record real checkout fingerprints so we prove it is never touched.
  const guardedPaths = [
    path.join(root, 'apps', 'desktop', 'src', 'renderer', 'styles.css'),
    path.join(root, 'services', 'mobile', 'dist', 'public', 'app.js'),
    path.join(root, 'node_modules', '.cache', 'gogoagent', 'ui-build-stamp.json'),
  ]
  const beforeSnapshots = guardedPaths.map(fileSnapshot)

  const workspace = createDisposableUiWorkspace()
  try {
    // 1. Cold build + unchanged reuse in disposable workspace.
    const cold = await ensureUiBuild(workspace, { quiet: true })
    assert.equal(cold.rebuilt, true, 'fresh disposable workspace must build')
    const unchangedStart = performance.now()
    const reuse = await ensureUiBuild(workspace, { quiet: true })
    const reuseMs = performance.now() - unchangedStart
    assert.equal(reuse.rebuilt, false, 'second unchanged launch should reuse verified build')
    assert.ok(reuseMs < 1000, `unchanged build check should be fast, got ${reuseMs.toFixed(1)}ms`)

    // 2. Missing mobile asset forces rebuild and restores it.
    const mobileAppDist = path.join(workspace, 'services', 'mobile', 'dist', 'public', 'app.js')
    unlinkSync(mobileAppDist)
    const restored = await ensureUiBuild(workspace, { quiet: true })
    assert.equal(restored.rebuilt, true, 'missing mobile asset must force rebuild')
    assert.ok(readFileSync(mobileAppDist, 'utf8').length > 0, 'mobile asset must be restored')

    // 3. CSS-only change invalidates build; repeat launch reuses it.
    const cssPath = path.join(workspace, 'apps', 'desktop', 'src', 'renderer', 'styles.css')
    writeFileSync(cssPath, `${readFileSync(cssPath, 'utf8')}\n/* disposable-css-invalidation */\n`, 'utf8')
    const afterCss = await ensureUiBuild(workspace, { quiet: true })
    assert.equal(afterCss.rebuilt, true, 'CSS-only change must invalidate UI build')
    const afterCssRepeat = await ensureUiBuild(workspace, { quiet: true })
    assert.equal(afterCssRepeat.rebuilt, false, 'repeat launch after CSS change should reuse')

    // 4. Simultaneous launches coordinate via lockfile without colliding.
    const stampPath = path.join(workspace, 'node_modules', '.cache', 'gogoagent', 'ui-build-stamp.json')
    rmSync(stampPath, { force: true })
    const [first, second] = await Promise.all([
      ensureUiBuild(workspace, { quiet: true }),
      ensureUiBuild(workspace, { quiet: true }),
    ])
    const rebuiltCount = Number(first.rebuilt) + Number(second.rebuilt)
    assert.equal(rebuiltCount, 1, `simultaneous launches should share one build, got ${rebuiltCount}`)

    // 5. Failed parallel build must terminate/await sibling writers before releasing the lock.
    const desktopCopyPath = path.join(workspace, 'apps', 'desktop', 'scripts', 'copy-assets.mjs')
    const mobileCopyPath = path.join(workspace, 'services', 'mobile', 'scripts', 'copy-assets.mjs')
    const origDesktopCopy = readFileSync(desktopCopyPath, 'utf8')
    const origMobileCopy = readFileSync(mobileCopyPath, 'utf8')
    const markerFile = path.join(workspace, 'parallel-writer.log')

    // Desktop copy ignores SIGTERM and attempts a late write after 900ms; mobile fails immediately.
    writeFileSync(desktopCopyPath, `
      import { appendFileSync } from 'node:fs'
      process.on('SIGTERM', () => {})
      appendFileSync(${JSON.stringify(markerFile)}, 'desktop-started\\n')
      setTimeout(() => {
        appendFileSync(${JSON.stringify(markerFile)}, 'desktop-late-write\\n')
      }, 900)
    `, 'utf8')
    writeFileSync(mobileCopyPath, `
      setTimeout(() => process.exit(1), 50)
    `, 'utf8')

    let failedBuildError = null
    try {
      await ensureUiBuild(workspace, { force: true, quiet: true })
    } catch (error) {
      failedBuildError = error
    }
    assert.ok(failedBuildError, 'simulated mobile failure must reject ensureUiBuild')

    // Restore valid copy scripts and immediately retry; no late writer from the failed build may run.
    writeFileSync(desktopCopyPath, origDesktopCopy, 'utf8')
    writeFileSync(mobileCopyPath, origMobileCopy, 'utf8')
    const retryResult = await ensureUiBuild(workspace, { quiet: true })
    assert.equal(retryResult.rebuilt, true, 'retry after failed build must succeed cleanly')
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const writerLog = existsSync(markerFile) ? readFileSync(markerFile, 'utf8') : ''
    assert.ok(!writerLog.includes('desktop-late-write'), `failed build left writer running after lock release: ${writerLog}`)

    // 6. Slow live build lock (>121s old) must NOT be stolen; dead-PID lock MUST be recovered;
    //    and releasing a lock whose ownership changed must NOT delete the successor's lock.
    const lockPath = path.join(workspace, 'node_modules', '.cache', 'gogoagent', 'ui-build.lock')
    writeFileSync(lockPath, JSON.stringify({
      pid: process.pid,
      token: 'live-slow-owner',
      startedAt: Date.now() - 180_000,
    }), 'utf8')
    let liveLockTimedOut = false
    try {
      await ensureUiBuild(workspace, { force: true, quiet: true, lockWaitTimeoutMs: 250 })
    } catch (error) {
      liveLockTimedOut = /Timed out waiting for UI build lock/.test(String(error?.message))
    }
    assert.equal(liveLockTimedOut, true, 'waiter must time out instead of stealing a live >120s lock')
    const intactLock = JSON.parse(readFileSync(lockPath, 'utf8'))
    assert.equal(intactLock.token, 'live-slow-owner', 'live owner lock must remain untouched')
    rmSync(lockPath, { force: true })

    // Dead PID lock recovery.
    const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    const deadPid = deadChild.pid
    await new Promise((resolve) => deadChild.once('close', resolve))
    assert.ok(Number.isInteger(deadPid) && deadPid > 0)
    writeFileSync(lockPath, JSON.stringify({
      pid: deadPid,
      token: 'dead-owner',
      startedAt: Date.now() - 1000,
    }), 'utf8')
    const recoveredDead = await ensureUiBuild(workspace, { force: true, quiet: true })
    assert.equal(recoveredDead.rebuilt, true, 'dead-PID lock must be recovered cleanly')

    // Ownership verification on release.
    const releaseFirst = await acquireBuildLock(lockPath, { waitTimeoutMs: 500 })
    writeFileSync(lockPath, JSON.stringify({
      pid: process.pid,
      token: 'successor-owner',
      startedAt: Date.now(),
    }), 'utf8')
    await releaseFirst()
    assert.equal(existsSync(lockPath), true, 'stale release must not remove a successor lock')
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, 'successor-owner')
    rmSync(lockPath, { force: true })

    console.log(`UI build cache & lock cleanup smoke passed in disposable workspace (unchanged hit: ${reuseMs.toFixed(1)}ms).`)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }

  // Confirm original checkout remained untouched.
  const afterSnapshots = guardedPaths.map(fileSnapshot)
  assert.deepEqual(afterSnapshots, beforeSnapshots, 'performance smoke must never mutate the real checkout')
}

async function testSessionCacheAndDigestEquivalence() {
  const mod = await import(path.join(root, 'apps', 'desktop', 'dist', 'renderer', 'sessionCache.js'))
  const {
    BoundedSessionCache,
    SessionDigestSummaryCache,
    digestText,
    extractSessionDigestSummary,
    extractWorkstreamChangeDigest,
    isUsefulDigestMessage,
    selectLatestDigestExcerpt,
  } = mod

  const makeSession = (id, messages) => ({
    session: {
      id,
      title: `Session ${id}`,
      cwd: '/tmp/repo',
      startedAt: '2026-12-17T10:00:00.000Z',
      updatedAt: '2026-12-17T11:00:00.000Z',
      messageCount: messages.length,
      toolCallCount: 0,
      tokenCount: 1000,
    },
    artifacts: [],
    relatedClusters: [],
    candidates: [],
    messages,
  })

  const s1 = makeSession('s1', [
    { id: 'm1', sessionId: 's1', role: 'user', timestamp: '2026-12-17T10:01:00.000Z', text: 'First user request about database indexing' },
    { id: 'm2', sessionId: 's1', role: 'assistant', timestamp: '2026-12-17T10:02:00.000Z', text: 'Ran 1 shell command' },
    { id: 'm3', sessionId: 's1', role: 'assistant', timestamp: '2026-12-17T10:03:00.000Z', text: '\x1b[32mRan typecheck and tests: all passed cleanly.\x1b[0m' },
    { id: 'm4', sessionId: 's1', role: 'assistant', timestamp: '2026-12-17T10:05:00.000Z', text: 'Earlier equal-timestamp assistant update' },
    { id: 'm5', sessionId: 's1', role: 'assistant', timestamp: '2026-12-17T10:05:00.000Z', text: 'Later equal-timestamp assistant update' },
    { id: 'm6', sessionId: 's1', role: 'assistant', timestamp: '2026-12-17T10:04:00.000Z', text: 'Out of order assistant update' },
  ])
  const s2 = makeSession('s2', [
    { id: 'm7', sessionId: 's2', role: 'user', timestamp: '2026-12-17T10:06:00.000Z', text: '[Request interrupted by user]' },
    { id: 'm8', sessionId: 's2', role: 'user', timestamp: '2026-12-17T10:05:30.000Z', text: 'Please verify the migration and run lint' },
    { id: 'm9', sessionId: 's2', role: 'terminal', timestamp: '2026-12-17T10:07:00.000Z', text: 'git diff --check clean' },
    { id: 'm10', sessionId: 's2', role: 'assistant', timestamp: '2026-12-17T10:08:00.000Z', text: 'Updated the migration handler and verified edge cases.' },
  ])

  const summaries = [extractSessionDigestSummary(s1), extractSessionDigestSummary(s2)]
  const latestUpdate = selectLatestDigestExcerpt(summaries, 'latestUpdate')
  const latestRequest = selectLatestDigestExcerpt(summaries, 'latestRequest')
  const latestVerification = selectLatestDigestExcerpt(summaries, 'latestVerification')
  assert.equal(latestUpdate?.value, 'Updated the migration handler and verified edge cases.')
  assert.equal(latestRequest?.value, 'Please verify the migration and run lint')
  assert.equal(latestVerification?.value, 'git diff --check clean')

  const s1Summary = extractSessionDigestSummary(s1)
  assert.equal(s1Summary.latestUpdate?.value, 'Earlier equal-timestamp assistant update')

  const baseline = '2026-12-17T10:02:30.000Z'
  const changeDigest = extractWorkstreamChangeDigest([s1, s2], baseline)
  assert.equal(changeDigest.hasMessages, true)
  assert.equal(changeDigest.check?.value, 'Ran typecheck and tests: all passed cleanly.')
  assert.equal(changeDigest.latestUpdate?.value, 'Updated the migration handler and verified edge cases.')

  const bigMessages = []
  const chunk = 'x'.repeat(2000)
  for (let i = 0; i < 2000; i += 1) {
    bigMessages.push({
      id: `big-${i}`,
      sessionId: 'big-1',
      role: i % 2 === 0 ? 'user' : 'assistant',
      timestamp: new Date(Date.parse('2026-12-17T08:00:00.000Z') + i * 1000).toISOString(),
      text: `\x1b[36mMessage ${i}\x1b[0m ${chunk}${i === 1995 ? ' typecheck passed' : ''}`,
    })
  }
  const bigSession = makeSession('big-1', bigMessages)
  const coldStart = performance.now()
  const bigSummary = extractSessionDigestSummary(bigSession)
  const bigChanges = extractWorkstreamChangeDigest([bigSession])
  const coldMs = performance.now() - coldStart
  const warmStart = performance.now()
  const bigSummaryWarm = extractSessionDigestSummary(bigSession)
  const warmMs = performance.now() - warmStart
  assert.equal(bigSummary, bigSummaryWarm, 'WeakMap should return cached summary object')
  assert.ok(bigSummary.latestUpdate?.value.includes('Message 1999'))
  assert.ok(bigChanges.check?.value.includes('Message 1995'))
  assert.ok(coldMs < 100, `4 MiB cold digest scan should be fast, got ${coldMs.toFixed(1)}ms`)

  const cache = new BoundedSessionCache({ ttlMs: 60_000, maxBytes: 32 * 1024 * 1024 })
  const summaryCache = new SessionDigestSummaryCache({ ttlMs: 60_000 })
  const t0 = 1_000_000
  for (let i = 0; i < 10; i += 1) {
    const fourMbSession = makeSession(`conv-${i}`, [
      { id: `u-${i}`, sessionId: `conv-${i}`, role: 'user', timestamp: '2026-12-17T10:00:00.000Z', text: `Request ${i} details` },
      { id: `a-${i}`, sessionId: `conv-${i}`, role: 'assistant', timestamp: '2026-12-17T10:01:00.000Z', text: 'y'.repeat(2_000_000) },
    ])
    const res = cache.set(`conv-${i}`, fourMbSession, t0 + i * 100)
    summaryCache.set(`conv-${i}`, extractSessionDigestSummary(fourMbSession), t0 + i * 100)
    assert.equal(res.cached, true)
  }
  const duringStats = cache.stats(t0 + 1000)
  assert.ok(duringStats.estimatedBytes <= 32 * 1024 * 1024, `cache exceeded 32 MiB budget: ${duringStats.estimatedBytes}`)
  assert.ok(duringStats.entries < 10, 'LRU eviction should bound retained 4 MiB sessions')
  assert.equal(cache.get('conv-0', t0 + 1000), null, 'oldest session should be evicted by LRU')
  assert.ok(cache.get('conv-9', t0 + 1000) !== null, 'most recent session should remain cached')

  const oversized = makeSession('huge', [
    { id: 'huge-1', sessionId: 'huge', role: 'assistant', timestamp: '2026-12-17T10:09:00.000Z', text: 'Oversized summary ' + 'z'.repeat(17 * 1024 * 1024) },
  ])
  const hugeResult = cache.set('huge', oversized, t0 + 2000)
  summaryCache.set('huge', extractSessionDigestSummary(oversized), t0 + 2000)
  assert.equal(hugeResult.cached, false, 'oversized session must not be retained in sessionDetailCache')
  assert.equal(cache.get('huge', t0 + 2000), null)
  assert.ok(summaryCache.get('huge', t0 + 2000)?.latestUpdate?.value.startsWith('Oversized summary'))

  const removed = cache.pruneExpired(t0 + 95_000)
  summaryCache.pruneExpired(t0 + 95_000)
  assert.ok(removed > 0)
  const afterIdle = cache.stats(t0 + 95_000)
  assert.equal(afterIdle.entries, 0)
  assert.equal(afterIdle.expiredEntries, 0)
  assert.equal(afterIdle.estimatedBytes, 0)
  assert.equal(summaryCache.size(), 0)

  assert.equal(isUsefulDigestMessage(s1.messages[1]), false)
  assert.equal(isUsefulDigestMessage(s1.messages[2]), true)
  assert.equal(digestText('\x1b[31mHello   world\x1b[0m'), 'Hello world')

  // Verify exact parity between sidecar overviewExcerpts.ts and desktop sessionCache.ts.
  const sidecarExcerptsMod = await import(path.join(root, 'services', 'sidecar', 'dist', 'services', 'sidecar', 'src', 'lib', 'overviewExcerpts.js'))
  assert.deepEqual(sidecarExcerptsMod.extractOverviewSessionSummary(s1), extractSessionDigestSummary(s1))
  assert.deepEqual(sidecarExcerptsMod.extractOverviewSessionSummary(s2), extractSessionDigestSummary(s2))
  assert.deepEqual(sidecarExcerptsMod.extractOverviewChangeDigest([s1, s2], baseline), changeDigest)

  console.log(`Session cache & digest smoke passed (4 MiB cold: ${coldMs.toFixed(2)}ms, warm: ${warmMs.toFixed(3)}ms, budget max: ${(duringStats.estimatedBytes / (1024 * 1024)).toFixed(1)} MiB).`)
}

async function testDesktopSyncRegressions() {
  const {
    ArchiveUndoTracker,
    HealthPollTracker,
    WorkstreamDraftStore,
    WorkstreamViewWriter,
    WorkstreamVisitTracker,
    buildQuickSwitchOrder,
    findNextWaitingTarget,
    needsMarkViewedWrite,
  } = await import(path.join(root, 'apps', 'desktop', 'dist', 'renderer', 'desktopSync.js'))

  // Regression 2: rapid A -> B -> A while B's write is in flight must persist A as final terminal.
  const project = {
    id: 'ws-1',
    name: 'Workstream 1',
    repoRoot: '/tmp/repo',
    repoId: 'repo-1',
    sessionIds: [],
    firstStartedAt: '2026-12-17T09:00:00.000Z',
    lastUpdatedAt: '2026-12-17T09:30:00.000Z',
    sessionCount: 1,
    keptLessonCount: 0,
    touchedPathCount: 0,
    view: { viewedAt: '2026-12-17T10:00:00.000Z', terminalId: 'term-A' },
    newSinceLastView: false,
  }
  let serverView = { ...project.view }
  let serverRevision = 10
  const sentTerminals = []
  let releaseB = null
  let markBStarted = null
  const bStarted = new Promise((resolve) => { markBStarted = resolve })
  const writer = new WorkstreamViewWriter({
    sendMarkViewed: async (_projectId, terminalId) => {
      sentTerminals.push(terminalId)
      if (terminalId === 'term-B') {
        markBStarted?.()
        await new Promise((done) => { releaseB = done })
      }
      serverRevision += 1
      serverView = {
        viewedAt: new Date(Date.parse('2026-12-17T10:01:00.000Z') + serverRevision * 1000).toISOString(),
        terminalId: terminalId ?? serverView.terminalId,
      }
      return { view: { ...serverView }, revision: serverRevision }
    },
    getCheckInput: (_projectId, terminalId, overrideProject, overrideDocUpdatedAt) => ({
      project: overrideProject ?? project,
      terminalId,
      documentUpdatedAt: overrideDocUpdatedAt,
    }),
    onApplied: (_projectId, view) => {
      project.view = view
      project.newSinceLastView = false
    },
  })
  writer.request('ws-1', 'term-B')
  await bStarted
  // Return to A before B's response arrives.
  writer.request('ws-1', 'term-A')
  releaseB?.()
  await writer.whenIdle()
  assert.deepEqual(sentTerminals, ['term-B', 'term-A'], 'returning to A while B is in flight must persist A after B')
  assert.equal(serverView.terminalId, 'term-A', 'final stored terminal on server must be A')
  assert.equal(project.view.terminalId, 'term-A', 'local cached view must match final terminal A')

  // Regression 3: document-only update in idle workstream is acknowledged on first return only,
  // including when the document response arrives BEFORE a delayed project detail request on a
  // cached workstream with shared server-side project.view state.
  for (const arrivalOrder of ['doc-before-detail', 'detail-before-doc']) {
    const sharedServerProject = {
      ...project,
      id: `ws-doc-${arrivalOrder}`,
      lastUpdatedAt: '2026-12-17T09:00:00.000Z',
      view: { viewedAt: '2026-12-17T10:00:00.000Z' },
      newSinceLastView: false,
    }
    const docUpdatedAt = '2026-12-17T10:05:00.000Z'
    let docWrites = 0
    let currentDoc = null
    let cachedDetail = { project: { ...sharedServerProject, view: { ...sharedServerProject.view } } }
    const docWriter = new WorkstreamViewWriter({
      sendMarkViewed: async () => {
        docWrites += 1
        // Sidecar mutates shared project.view in place!
        const nextView = { viewedAt: '2026-12-17T10:06:00.000Z' }
        sharedServerProject.view = nextView
        sharedServerProject.newSinceLastView = false
        return { view: { ...nextView }, revision: docWrites }
      },
      getCheckInput: (_projectId, terminalId, overrideProject, overrideDocUpdatedAt) => ({
        project: overrideProject ?? cachedDetail.project,
        terminalId,
        documentUpdatedAt: overrideDocUpdatedAt ?? currentDoc?.updatedAt,
      }),
      onApplied: (_projectId, view) => {
        cachedDetail.project.view = view
        cachedDetail.project.newSinceLastView = false
      },
    })

    const runVisit = async () => {
      const changeVisit = { workstreamId: sharedServerProject.id, ready: false, previousViewedAt: undefined }
      const loadDoc = async () => {
        if (arrivalOrder === 'detail-before-doc') await new Promise((resolve) => setTimeout(resolve, 60))
        currentDoc = { workstreamId: sharedServerProject.id, updatedAt: docUpdatedAt }
        // Mirror renderer.ts: only acknowledge from loadWorkstreamDocument when changeVisit.ready!
        if (changeVisit.workstreamId === sharedServerProject.id && changeVisit.ready) {
          docWriter.request(sharedServerProject.id, undefined, {
            project: cachedDetail.project,
            documentUpdatedAt: currentDoc.updatedAt,
          })
        }
      }
      const loadDetail = async () => {
        if (arrivalOrder === 'doc-before-detail') await new Promise((resolve) => setTimeout(resolve, 60))
        const freshDetail = {
          project: {
            ...sharedServerProject,
            view: sharedServerProject.view ? { ...sharedServerProject.view } : undefined,
          },
        }
        cachedDetail = freshDetail
        changeVisit.previousViewedAt = freshDetail.project.view?.viewedAt
        changeVisit.ready = true
        docWriter.request(sharedServerProject.id, undefined, { project: freshDetail.project })
      }
      await Promise.all([loadDoc(), loadDetail()])
      await docWriter.whenIdle()
      const baselineMs = changeVisit.previousViewedAt ? Date.parse(changeVisit.previousViewedAt) : Number.NaN
      return Number.isFinite(baselineMs) && Date.parse(currentDoc.updatedAt) > baselineMs
    }

    assert.equal(await runVisit(), true, `${arrivalOrder}: first return must show Article updated`)
    assert.equal(docWrites, 1, `${arrivalOrder}: first return must acknowledge document update once`)
    assert.equal(await runVisit(), false, `${arrivalOrder}: second return must clear Article updated`)
    assert.equal(docWrites, 1, `${arrivalOrder}: second return must not rewrite view`)
  }

  // Regression 4: startup timing windows — slow startup recovery within waitForSidecar retries,
  // recovery after retry timeout, and healthy startup must each load projects & terminals once.
  const simulateBoot = async ({ failHealthAttempts, waitAttempts }) => {
    const tracker = new HealthPollTracker()
    let healthCalls = 0
    let terminalLoads = 0
    let projectLoads = 0
    const getHealth = async () => {
      healthCalls += 1
      if (healthCalls <= failHealthAttempts) throw new Error('offline')
      return { workstreamViewRevision: 5, lastActivity: { label: 'Updated working document', at: '2026-12-17T10:00:00.000Z' } }
    }
    const pollHealth = async () => {
      try {
        const health = await getHealth()
        const { outcome } = tracker.onSuccess(health)
        if (outcome === 'recover') {
          terminalLoads += 1
          projectLoads += 1
        }
      } catch {
        tracker.markUnreachable()
      }
    }
    let ready = false
    for (let i = 0; i < waitAttempts; i += 1) {
      try {
        await getHealth()
        ready = true
        break
      } catch { /* retry */ }
    }
    if (ready) {
      await pollHealth()
      terminalLoads += 1
      projectLoads += 1
    } else {
      tracker.markUnreachable()
    }
    // Recurring health polls only start after boot() settles: simulate 3 subsequent ticks.
    await pollHealth()
    await pollHealth()
    await pollHealth()
    return { terminalLoads, projectLoads, tracker }
  }

  const healthyBoot = await simulateBoot({ failHealthAttempts: 0, waitAttempts: 10 })
  assert.deepEqual({ t: healthyBoot.terminalLoads, p: healthyBoot.projectLoads }, { t: 1, p: 1 }, 'healthy startup loads each list once')

  const slowBootWithinRetries = await simulateBoot({ failHealthAttempts: 5, waitAttempts: 10 })
  assert.deepEqual({ t: slowBootWithinRetries.terminalLoads, p: slowBootWithinRetries.projectLoads }, { t: 1, p: 1 }, 'slow startup recovering within retries must load each list once')

  const timeoutThenRecoverBoot = await simulateBoot({ failHealthAttempts: 11, waitAttempts: 10 })
  assert.deepEqual({ t: timeoutThenRecoverBoot.terminalLoads, p: timeoutThenRecoverBoot.projectLoads }, { t: 1, p: 1 }, 'recovery after retry timeout must load each list once')

  // Regression 5: ArchiveUndoTracker preserves user-action order across out-of-order responses and failures.
  const undoTracker = new ArchiveUndoTracker()
  const projA = { ...project, id: 'ws-a', name: 'Alpha Workstream', archivedAt: '2026-12-18T12:00:00.000Z' }
  const projB = { ...project, id: 'ws-b', name: 'Beta Workstream', archivedAt: '2026-12-18T12:00:01.000Z' }
  // User archives A (delayed) then B (fast).
  const seqA = undoTracker.beginArchive()
  const seqB = undoTracker.beginArchive()
  assert.equal(undoTracker.completeArchive(seqB, projB)?.id, 'ws-b', 'B completing first targets B')
  assert.equal(undoTracker.completeArchive(seqA, projA)?.id, 'ws-b', 'delayed A completing second must keep Undo on B')
  assert.equal(undoTracker.markRestored('ws-b')?.id, 'ws-a', 'restoring B pops Undo back to A')
  assert.equal(undoTracker.markRestored('ws-a'), null, 'restoring A clears Undo')

  // User archives A (succeeds) then B (fails) -> A stays undoable.
  const seqA2 = undoTracker.beginArchive()
  const seqB2 = undoTracker.beginArchive()
  assert.equal(undoTracker.completeArchive(seqA2, projA)?.id, 'ws-a')
  assert.equal(undoTracker.failArchive(seqB2)?.id, 'ws-a', 'failed newer archive must keep earlier completed archive undoable')

  // User archives A (delayed) then B (fails first), then A completes -> A becomes undoable.
  undoTracker.clear()
  const seqA3 = undoTracker.beginArchive()
  const seqB3 = undoTracker.beginArchive()
  assert.equal(undoTracker.failArchive(seqB3), null)
  assert.equal(undoTracker.completeArchive(seqA3, projA)?.id, 'ws-a')

  // Regression 6: Workstream switching helpers (recency, quick-switch order, next-waiting traversal, host+workstream draft store).
  const visits = new WorkstreamVisitTracker()
  visits.recordVisit('ws-a')
  visits.recordVisit('ws-b')
  visits.recordVisit('ws-c')
  assert.deepEqual(visits.recentIds('ws-c'), ['ws-b', 'ws-a'])
  assert.equal(visits.previousTarget('ws-c', (id) => id !== 'ws-archived'), 'ws-b')
  assert.equal(visits.previousTarget('ws-c', (id) => id !== 'ws-b'), 'ws-a', 'archived/moved previous target is skipped')
  assert.equal(visits.previousTarget('ws-c', () => false), null, 'stays put when no destination is eligible')

  const qsOrder = buildQuickSwitchOrder({
    sidebarProjectIds: ['ws-c', 'ws-d', 'ws-a', 'ws-b', 'ws-e'],
    recentProjectIds: visits.recentIds('ws-c'),
    currentProjectId: 'ws-c',
    limit: 20,
  })
  assert.deepEqual(qsOrder, ['ws-b', 'ws-a', 'ws-c', 'ws-d', 'ws-e'], 'quick switch puts recent excluding current first, then sidebar order without duplicates')

  const waitingEntries = [
    { workstreamId: 'ws-a', terminalIds: ['t-a1'], waitingTerminalIds: [] },
    { workstreamId: 'ws-b', terminalIds: ['t-b1', 't-b-mid', 't-b2'], waitingTerminalIds: ['t-b1', 't-b2'] },
    { workstreamId: 'ws-page2', terminalIds: ['t-p2'], waitingTerminalIds: ['t-p2'] },
  ]
  assert.deepEqual(
    findNextWaitingTarget({ entries: waitingEntries, currentWorkstreamId: 'ws-a', currentTerminalId: null, currentViewIsTerminal: false }),
    { workstreamId: 'ws-b', terminalId: 't-b1' },
  )
  assert.deepEqual(
    findNextWaitingTarget({ entries: waitingEntries, currentWorkstreamId: 'ws-b', currentTerminalId: 't-b1', currentViewIsTerminal: true }),
    { workstreamId: 'ws-b', terminalId: 't-b2' },
  )
  assert.deepEqual(
    findNextWaitingTarget({ entries: waitingEntries, currentWorkstreamId: 'ws-b', currentTerminalId: 't-b2', currentViewIsTerminal: true }),
    { workstreamId: 'ws-page2', terminalId: 't-p2' },
  )
  assert.deepEqual(
    findNextWaitingTarget({ entries: waitingEntries, currentWorkstreamId: 'ws-page2', currentTerminalId: 't-p2', currentViewIsTerminal: true }),
    { workstreamId: 'ws-b', terminalId: 't-b1' },
    'next waiting wraps around cleanly',
  )
  assert.equal(
    findNextWaitingTarget({
      entries: [{ workstreamId: 'ws-b', terminalIds: ['t-b1'], waitingTerminalIds: ['t-b1'] }],
      currentWorkstreamId: 'ws-b',
      currentTerminalId: 't-b1',
      currentViewIsTerminal: true,
    }),
    null,
    'stays put when current terminal is the only waiting prompt',
  )

  const draftStore = new WorkstreamDraftStore()
  draftStore.setAsk('local', 'ws-a', {
    text: 'local question',
    mode: 'answer',
    section: 'overview',
    drawerOpen: true,
    selection: { start: 5, end: 10, scrollTop: 0 },
    generation: 1,
  })
  draftStore.setAsk('remote:box', 'ws-a', {
    text: 'remote question',
    mode: 'answer',
    section: 'overview',
    drawerOpen: true,
    selection: { start: 0, end: 0, scrollTop: 0 },
    generation: 1,
  })
  assert.equal(draftStore.getAsk('local', 'ws-a')?.text, 'local question')
  assert.equal(draftStore.getAsk('remote:box', 'ws-a')?.text, 'remote question')

  // Self-write revision 6 is swallowed; external revision jump 6 -> 8 triggers refresh.
  healthyBoot.tracker.noteSelfViewRevision(6)
  assert.equal(healthyBoot.tracker.onSuccess({ workstreamViewRevision: 6 }).outcome, 'noop')
  assert.equal(healthyBoot.tracker.onSuccess({ workstreamViewRevision: 8 }).outcome, 'refresh_projects')

  console.log('Desktop sync regression checks passed (terminal race, doc-only visit orders, startup/reconnect recovery).')
}

async function testUtf8AndAnsiBoundaryHelpers() {
  const { trimIncompleteTrailingUtf8 } = await import(path.join(root, 'services', 'sidecar', 'dist', 'services', 'sidecar', 'src', 'lib', 'terminalHost.js'))

  const emoji = Buffer.from('ok 🚀', 'utf8')
  assert.equal(trimIncompleteTrailingUtf8(emoji, emoji.length), emoji.length)
  assert.equal(trimIncompleteTrailingUtf8(emoji.subarray(0, emoji.length - 1), emoji.length - 1), emoji.length - 4)
  assert.equal(trimIncompleteTrailingUtf8(emoji.subarray(0, emoji.length - 2), emoji.length - 2), emoji.length - 4)
  assert.equal(trimIncompleteTrailingUtf8(emoji.subarray(0, emoji.length - 3), emoji.length - 3), emoji.length - 4)

  const box = Buffer.from('a─', 'utf8')
  assert.equal(trimIncompleteTrailingUtf8(box, box.length), box.length)
  assert.equal(trimIncompleteTrailingUtf8(box.subarray(0, box.length - 1), box.length - 1), 1)
  assert.equal(trimIncompleteTrailingUtf8(box.subarray(0, box.length - 2), box.length - 2), 1)

  const appJsPath = path.join(root, 'services', 'mobile', 'public', 'app.js')
  execFileSync(process.execPath, ['--check', appJsPath], { stdio: 'inherit' })
  const appJsSource = readFileSync(appJsPath, 'utf8')
  const constMatch = appJsSource.match(/const MAX_TERMINAL_LOG_CHARS[\s\S]*?const INCOMPLETE_ANSI_SUFFIX = [^\n]+/)
  const fnMatch = appJsSource.match(/function splitIncompleteTerminalEscape[\s\S]*?function stripTerminalCodes[\s\S]*?\n\}/)
  assert.ok(constMatch && fnMatch, 'expected ANSI split helpers in services/mobile/public/app.js')
  const sandbox = {}
  vm.runInNewContext(`${constMatch[0]}\n${fnMatch[0]}\nthis.split = splitIncompleteTerminalEscape; this.strip = stripTerminalCodes; this.append = appendBoundedTerminalLog;`, sandbox)

  const c1 = sandbox.split('Hello \u001b[3', false)
  assert.equal(c1.complete, 'Hello ')
  assert.equal(c1.carry, '\u001b[3')
  const c2 = sandbox.split(c1.carry + '2mWorld\u001b[0m', false)
  assert.equal(c2.carry, '')
  assert.equal(sandbox.strip(c1.complete) + sandbox.strip(c2.complete), 'Hello World')

  const o1 = sandbox.split('abc\u001b]0;Title\u001b', false)
  assert.equal(o1.complete, 'abc')
  assert.equal(o1.carry, '\u001b]0;Title\u001b')
  const o2 = sandbox.split(o1.carry + '\\def', false)
  assert.equal(o2.carry, '')
  assert.equal(sandbox.strip(o1.complete) + sandbox.strip(o2.complete), 'abcdef')

  console.log('UTF-8 & ANSI boundary helper smoke passed.')
}

async function testLiveMobileConditionalAndIncrementalLog() {
  const tempHome = mkdtempSync(path.join(os.tmpdir(), 'gogoagent-perf-smoke-'))
  const repoDir = path.join(tempHome, 'demo-repo')
  mkdirSync(repoDir, { recursive: true })
  const sidecarPort = await freePort()
  const mobilePort = await freePort()
  const tokenFile = path.join(tempHome, `sidecar-${sidecarPort}.token`)
  const stateDir = path.join(tempHome, 'state')
  const logDir = path.join(tempHome, 'logs')

  const env = {
    ...process.env,
    HOME: tempHome,
    GOGOAGENT_PORT: String(sidecarPort),
    GOGOAGENT_AUTH_TOKEN_FILE: tokenFile,
    GOGOAGENT_STATE_DIR: stateDir,
    GOGOAGENT_LOG_DIR: logDir,
    GOGOAGENT_MOBILE_HOST: '127.0.0.1',
    GOGOAGENT_MOBILE_PORT: String(mobilePort),
    GOGOAGENT_MOBILE_CONTROL: '1',
  }

  const sidecar = spawn(process.execPath, [path.join(root, 'services', 'sidecar', 'dist', 'services', 'sidecar', 'src', 'index.js')], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let mobile = null
  const sidecarBase = `http://127.0.0.1:${sidecarPort}`
  const mobileBase = `http://127.0.0.1:${mobilePort}`

  try {
    const token = await waitUntil(async () => {
      const text = readFileSync(tokenFile, 'utf8').trim()
      if (!text) return null
      const res = await httpRequest(`${sidecarBase}/health`, {
        headers: { authorization: `Bearer ${text}` },
      })
      return res.status === 200 ? text : null
    }, 15_000)

    let pairingCode = ''
    mobile = spawn(process.execPath, [path.join(root, 'services', 'mobile', 'dist', 'index.js')], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    mobile.stdout.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (!line.startsWith('[gogoagent/mobile-control] ')) continue
        try {
          const parsed = JSON.parse(line.slice('[gogoagent/mobile-control] '.length))
          if (parsed.pairingCode) pairingCode = parsed.pairingCode
        } catch { /* ignore */ }
      }
    })
    await waitUntil(() => Boolean(pairingCode), 10_000)

    const pairRes = await httpRequest(`${mobileBase}/api/pair`, {
      method: 'POST',
      headers: { origin: mobileBase },
      body: { code: pairingCode },
    })
    assert.equal(pairRes.status, 200, 'mobile pairing should succeed')
    const setCookie = Array.isArray(pairRes.headers['set-cookie'])
      ? pairRes.headers['set-cookie'][0]
      : pairRes.headers['set-cookie']
    assert.ok(setCookie, 'pairing must return session cookie')
    const cookie = setCookie.split(';')[0]

    const termRes = await httpRequest(`${sidecarBase}/terminals`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: { kind: 'shell', cwd: repoDir, title: 'Perf Smoke Shell' },
    })
    assert.equal(termRes.status, 201, `expected terminal 201, got ${termRes.status}: ${termRes.text}`)
    const terminal = termRes.json
    assert.ok(terminal?.id && terminal?.logPath && terminal?.workstreamId)

    const healthBefore = await httpRequest(`${sidecarBase}/health`, {
      headers: { authorization: `Bearer ${token}` },
    })
    const revBefore = healthBefore.json.workstreamViewRevision
    const viewRes = await httpRequest(`${sidecarBase}/workstreams/${encodeURIComponent(terminal.workstreamId)}/view`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: { terminalId: terminal.id },
    })
    assert.equal(viewRes.status, 200)
    assert.equal(viewRes.json.revision, revBefore + 1, 'view write should return incremented revision')

    // Fast project root lookup for instant IDE launch.
    const rootRes = await httpRequest(`${sidecarBase}/projects/${encodeURIComponent(terminal.workstreamId)}/root`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(rootRes.status, 200)
    assert.equal(rootRes.json.id, terminal.workstreamId)
    assert.equal(rootRes.json.repoRoot, repoDir)

    // Bounded Overview excerpts endpoint returns compact summary payload.
    const excerptsRes = await httpRequest(`${sidecarBase}/workstreams/${encodeURIComponent(terminal.workstreamId)}/overview-excerpts`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(excerptsRes.status, 200)
    assert.equal(excerptsRes.json.workstreamId, terminal.workstreamId)
    assert.ok(Array.isArray(excerptsRes.json.summaries))
    assert.ok(typeof excerptsRes.json.changeSessionCount === 'number')

    // Binary image preview endpoint returns raw image bytes without base64 JSON inflation.
    const samplePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    writeFileSync(path.join(repoDir, 'sample.png'), samplePng)
    const binImgRes = await httpRequest(`${sidecarBase}/workstreams/${encodeURIComponent(terminal.workstreamId)}/read-file?binary=1`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: { path: 'sample.png' },
    })
    assert.equal(binImgRes.status, 200)
    assert.equal(binImgRes.headers['x-gogoagent-file-kind'], 'image')
    assert.equal(binImgRes.headers['content-type'], 'image/png')
    assert.equal(binImgRes.bytes, samplePng.length, 'binary image mode must serve raw image bytes without base64 bloat')

    // Sidecar cached /mobile/dashboard returns 304 on unchanged stateKey without re-hashing.
    const sidecarDash1 = await httpRequest(`${sidecarBase}/mobile/dashboard`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(sidecarDash1.status, 200)
    assert.ok(sidecarDash1.headers.etag)
    const sidecarDash2 = await httpRequest(`${sidecarBase}/mobile/dashboard`, {
      headers: { authorization: `Bearer ${token}`, 'if-none-match': sidecarDash1.headers.etag },
    })
    assert.equal(sidecarDash2.status, 304)
    assert.equal(sidecarDash2.bytes, 0)

    const dash1 = await httpRequest(`${mobileBase}/api/dashboard`, {
      headers: { cookie },
    })
    assert.equal(dash1.status, 200)
    assert.ok(dash1.headers.etag, 'dashboard must include ETag')
    assert.ok(dash1.bytes > 0)

    const dash2 = await httpRequest(`${mobileBase}/api/dashboard`, {
      headers: { cookie, 'if-none-match': dash1.headers.etag },
    })
    assert.equal(dash2.status, 304, 'unchanged dashboard must return 304 Not Modified')
    assert.equal(dash2.bytes, 0, '304 dashboard must have 0 body bytes')

    const log1 = await httpRequest(`${mobileBase}/api/terminals/${encodeURIComponent(terminal.id)}/log`, {
      headers: { cookie },
    })
    assert.equal(log1.status, 200)
    assert.equal(log1.json.incremental, false)
    assert.equal(log1.json.reset, false)
    assert.ok(typeof log1.json.logId === 'string' && log1.json.logId.length > 0)
    assert.ok(typeof log1.json.nextOffset === 'number')

    const log2 = await httpRequest(
      `${mobileBase}/api/terminals/${encodeURIComponent(terminal.id)}/log?offset=${log1.json.nextOffset}&logId=${encodeURIComponent(log1.json.logId)}`,
      { headers: { cookie } },
    )
    assert.equal(log2.status, 200)
    assert.equal(log2.json.incremental, true)
    assert.equal(log2.json.reset, false)
    assert.equal(log2.json.data, '')
    assert.equal(log2.json.nextOffset, log1.json.nextOffset)

    const prefixAndEmoji = Buffer.from('step-ok 🚀\n', 'utf8')
    const splitPoint = prefixAndEmoji.length - 3
    writeFileSync(terminal.logPath, prefixAndEmoji.subarray(0, splitPoint), { flag: 'a' })

    const log3 = await httpRequest(
      `${mobileBase}/api/terminals/${encodeURIComponent(terminal.id)}/log?offset=${log2.json.nextOffset}&logId=${encodeURIComponent(log1.json.logId)}`,
      { headers: { cookie } },
    )
    assert.equal(log3.status, 200)
    assert.equal(log3.json.incremental, true)
    assert.equal(log3.json.reset, false)
    assert.equal(log3.json.data, 'step-ok ', 'incomplete trailing UTF-8 bytes must be held back')
    assert.ok(!log3.json.data.includes('\ufffd'), 'must not emit replacement char on split UTF-8')

    writeFileSync(terminal.logPath, prefixAndEmoji.subarray(splitPoint), { flag: 'a' })
    const log4 = await httpRequest(
      `${mobileBase}/api/terminals/${encodeURIComponent(terminal.id)}/log?offset=${log3.json.nextOffset}&logId=${encodeURIComponent(log1.json.logId)}`,
      { headers: { cookie } },
    )
    assert.equal(log4.status, 200)
    assert.equal(log4.json.incremental, true)
    assert.equal(log4.json.reset, false)
    assert.equal(log4.json.data, '🚀\n', 'held-back UTF-8 bytes must decode cleanly on next poll')

    const logMismatch = await httpRequest(
      `${mobileBase}/api/terminals/${encodeURIComponent(terminal.id)}/log?offset=${log4.json.nextOffset}&logId=stale-log-id`,
      { headers: { cookie } },
    )
    assert.equal(logMismatch.status, 200)
    assert.equal(logMismatch.json.reset, true, 'mismatched logId must trigger reset')
    assert.ok(logMismatch.json.data.includes('step-ok 🚀'))

    truncateSync(terminal.logPath, 5)
    const logTruncated = await httpRequest(
      `${mobileBase}/api/terminals/${encodeURIComponent(terminal.id)}/log?offset=${log4.json.nextOffset}&logId=${encodeURIComponent(log1.json.logId)}`,
      { headers: { cookie } },
    )
    assert.equal(logTruncated.status, 200)
    assert.equal(logTruncated.json.reset, true, 'truncated log must trigger reset')
    assert.equal(logTruncated.json.bytes, 5)

    await httpRequest(`${sidecarBase}/terminals/${encodeURIComponent(terminal.id)}/close`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    })

    console.log(`Live mobile conditional (304) & incremental log smoke passed (initial dash: ${dash1.bytes}B -> 304: 0B).`)
  } finally {
    if (mobile && !mobile.killed) mobile.kill('SIGTERM')
    if (sidecar && !sidecar.killed) sidecar.kill('SIGTERM')
    await new Promise((resolve) => setTimeout(resolve, 250))
    rmSync(tempHome, { recursive: true, force: true })
  }
}

await testUiBuildReuseInvalidationAndLockCleanup()
await testSessionCacheAndDigestEquivalence()
await testDesktopSyncRegressions()
await testUtf8AndAnsiBoundaryHelpers()
await testLiveMobileConditionalAndIncrementalLog()
console.log('All performance smoke checks passed.')
