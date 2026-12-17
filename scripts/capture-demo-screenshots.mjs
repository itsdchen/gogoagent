import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '..')
const desktopDir = path.join(repoRoot, 'apps', 'desktop')
const outputDirectory = path.resolve(process.argv[2] ?? path.join(repoRoot, 'docs', 'screenshots'))
// The launcher displays the absolute path. A custom TMPDIR can include a username.
const demoHome = await mkdtemp('/tmp/demo-')
const authTokenPath = path.join(demoHome, 'sidecar.token')
const testCommand = 'docker compose run api pnpm test:auth'
const sidecarEntry = path.join(repoRoot, 'services', 'sidecar', 'dist', 'services', 'sidecar', 'src', 'index.js')
const electronCli = path.join(desktopDir, 'node_modules', 'electron', 'cli.js')
let sidecar
let electron
let sidecarOutput = ''

function stableId(prefix, value) {
  const hash = createHash('sha1').update(value).digest('hex').slice(0, 12)
  return `${prefix}-${hash}`
}

function isoAt(minutesAgo) {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString()
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? repoRoot,
      env: options.env ?? process.env,
      stdio: options.stdio ?? 'inherit',
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} ${args.join(' ')} exited with ${code ?? signal}`))
    })
  })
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

async function waitForHealth(baseUrl, timeoutMs = 20_000) {
  const startedAt = Date.now()
  let lastError = 'not ready'
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(`${baseUrl}/health`)
      if (response.ok) return
      lastError = `health returned ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, 125))
  }
  throw new Error(`demo sidecar did not become healthy: ${lastError}\n${sidecarOutput}`)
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
  const payload = await response.json()
  if (!response.ok) {
    throw new Error(`${options.method ?? 'GET'} ${route} returned ${response.status}: ${JSON.stringify(payload)}`)
  }
  return payload
}

async function waitForTerminalInput(baseUrl, authToken, terminalId, timeoutMs = 10_000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const payload = await requestJson(baseUrl, '/terminals', authToken)
    const terminal = payload.terminals?.find((entry) => entry.id === terminalId)
    if (terminal?.status === 'running' && terminal.needsInput) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`synthetic Claude terminal ${terminalId} did not reach the needs-input state`)
}

function transcriptLines(fixture) {
  const firstAt = isoAt(fixture.minutesAgo)
  const responseAt = isoAt(fixture.minutesAgo - 3)
  const followupAt = isoAt(fixture.minutesAgo - 7)
  const doneAt = isoAt(fixture.minutesAgo - 10)
  return {
    firstAt,
    lines: [
      {
        type: 'user',
        sessionId: fixture.sessionId,
        cwd: fixture.repoRoot,
        gitBranch: fixture.branch,
        timestamp: firstAt,
        message: { content: fixture.prompt },
      },
      {
        type: 'assistant',
        sessionId: fixture.sessionId,
        cwd: fixture.repoRoot,
        gitBranch: fixture.branch,
        timestamp: responseAt,
        message: {
          content: [
            { type: 'text', text: fixture.response },
            {
              type: 'tool_use',
              name: 'Read',
              input: { file_path: path.join(fixture.repoRoot, fixture.readPath) },
            },
          ],
          usage: { input_tokens: 1840, output_tokens: 620 },
        },
      },
      {
        type: 'user',
        sessionId: fixture.sessionId,
        cwd: fixture.repoRoot,
        gitBranch: fixture.branch,
        timestamp: followupAt,
        message: { content: fixture.followup },
      },
      {
        type: 'assistant',
        sessionId: fixture.sessionId,
        cwd: fixture.repoRoot,
        gitBranch: fixture.branch,
        timestamp: doneAt,
        message: {
          content: [
            { type: 'text', text: fixture.done },
            fixture.command ? {
              type: 'tool_use',
              name: 'Bash',
              id: 'demo-test-command',
              input: { command: fixture.command, description: 'Run the sign-in tests in Docker' },
            } : {
              type: 'tool_use',
              name: 'Edit',
              input: { file_path: path.join(fixture.repoRoot, fixture.writePath) },
            },
          ],
          usage: { input_tokens: 2310, output_tokens: 880 },
        },
      },
    ],
  }
}

async function seedDemoHome() {
  const codeRoot = path.join(demoHome, 'Code')
  const fixtures = [
    {
      sessionId: 'demo-refresh-token-1',
      repoName: 'ledger-api',
      branch: 'fix/refresh',
      minutesAgo: 96,
      prompt: 'Users occasionally get signed out when two browser tabs refresh an expired access token at the same time. Trace the refresh-token path and add a regression test.',
      response: 'Both requests can validate the same refresh token before either one revokes it. I am tracing the transaction boundary around rotation and reuse detection.',
      followup: 'Keep the change scoped to the auth service. Do not add a distributed lock yet.',
      done: 'Added a transaction-level advisory lock keyed by session ID and a concurrent refresh regression test. The unit suite passes.',
      readPath: 'src/auth/refresh-token.service.ts',
      writePath: 'test/auth/refresh-token.concurrent.test.ts',
    },
    {
      sessionId: 'demo-refresh-token-2',
      repoName: 'ledger-api',
      branch: 'fix/refresh',
      minutesAgo: 18,
      prompt: 'Review the refresh-token race fix and run the auth integration suite.',
      response: 'The lock scope and rollback behavior look correct. The remaining coverage uses PostgreSQL and Redis, so it needs the Docker-backed integration environment.',
      followup: 'Run only the auth suite first. If that passes, we can run everything.',
      done: 'Check both tabs against a real database.',
      command: testCommand,
      readPath: 'docker-compose.yml',
      writePath: 'src/auth/refresh-token.service.ts',
    },
    {
      sessionId: 'demo-csv-import',
      repoName: 'inventory-web',
      branch: undefined,
      minutesAgo: 205,
      prompt: 'Add a preview step to product CSV import so users can correct column mappings before anything is uploaded.',
      response: 'The importer currently parses and submits in one action. I split parsing from persistence so the browser can validate mappings and render a preview first.',
      followup: 'Show the first 20 valid rows and group mapping errors by column.',
      done: 'The preview table, mapping validation, and error summary are wired up. Large-file performance still needs profiling.',
      readPath: 'src/features/import/parse-products.ts',
      writePath: 'src/features/import/ImportPreview.tsx',
    },
    {
      sessionId: 'demo-feed-query',
      repoName: 'community-api',
      branch: 'perf/feed',
      minutesAgo: 430,
      prompt: 'The home feed endpoint regressed from about 120 ms to more than a second for accounts following a few hundred people. Profile it without changing feed order.',
      response: 'The query plan repeatedly scans reactions after sorting candidate posts. I am testing a grouped join and a covering index against the production-shaped fixture.',
      followup: 'Capture the before and after plans, and keep the existing pagination cursor compatible.',
      done: 'The grouped join and covering index cut the fixture p95 from 1.3 seconds to 180 ms without changing result order.',
      readPath: 'src/feed/home-feed.query.ts',
      writePath: 'migrations/20260721_feed_reactions_index.sql',
    },
    {
      sessionId: 'demo-checkout-flake',
      repoName: 'storefront',
      branch: 'test/cart',
      minutesAgo: 1100,
      prompt: 'The checkout Playwright spec fails intermittently after applying a discount code. Make it reliable without adding arbitrary sleeps.',
      response: 'The assertion races the debounced cart recalculation and sometimes reads the total before the pricing response is applied.',
      followup: 'Wait for the pricing response before checking the total.',
      done: 'The test now waits for the pricing response and rendered cart version. Fifty headed retries passed.',
      readPath: 'tests/e2e/checkout.spec.ts',
      writePath: 'src/checkout/usePricing.ts',
    },
    {
      sessionId: 'demo-keyboard',
      repoName: 'ui-kit',
      branch: 'fix/focus',
      minutesAgo: 210,
      prompt: 'Restore keyboard focus after closing the date picker.',
      response: 'Focus is lost when the calendar closes.',
      followup: 'Check Escape as well as selection.',
      done: 'Both paths now return focus to the input.',
      readPath: 'src/DatePicker.tsx',
      writePath: 'test/DatePicker.test.tsx',
    },
    {
      sessionId: 'demo-api-docs',
      repoName: 'docs',
      branch: 'api/search',
      minutesAgo: 910,
      prompt: 'Document cursor pagination in search results.',
      response: 'The search endpoint returns a cursor for the next page.',
      followup: 'Show the final page as well.',
      done: 'Added examples for both responses.',
      readPath: 'api/search.md',
      writePath: 'api/pagination.md',
    },
  ].map((fixture) => ({ ...fixture, repoRoot: path.join(codeRoot, fixture.repoName) }))

  const firstSessionByRepo = new Map()
  for (const fixture of fixtures) {
    await mkdir(path.join(fixture.repoRoot, '.git'), { recursive: true })
    await mkdir(path.join(fixture.repoRoot, 'src'), { recursive: true })
    const transcript = transcriptLines(fixture)
    const transcriptDir = path.join(demoHome, '.claude', 'projects', fixture.repoName)
    await mkdir(transcriptDir, { recursive: true })
    await writeFile(
      path.join(transcriptDir, `${fixture.sessionId}.jsonl`),
      `${transcript.lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
    )
    const key = `${fixture.repoRoot}:${fixture.branch}`
    const previous = firstSessionByRepo.get(key)
    if (!previous || transcript.firstAt < previous.firstAt) {
      firstSessionByRepo.set(key, { fixture, firstAt: transcript.firstAt })
    }
  }

  const workstreamIds = new Map()
  for (const { fixture, firstAt } of firstSessionByRepo.values()) {
    const projectId = stableId('project', fixture.repoRoot)
    const bucketKey = `${projectId}::${fixture.branch ?? '__no_branch__'}`
    workstreamIds.set(fixture.repoName, stableId('workstream', `${bucketKey}:${firstAt}`))
  }

  // Two more saved conversations in the same fictional checkout.
  const inventory = path.join(codeRoot, 'inventory-web')
  const agyId = '0c19f57d-0b12-41cf-b5ff-78fdccfa49e1'
  const agyDir = path.join(demoHome, '.gemini', 'antigravity-cli', 'cache')
  await mkdir(agyDir, { recursive: true })
  await writeFile(path.join(agyDir, 'conversation_metadata.json'), JSON.stringify({
    conversations: { [agyId]: { summary: {
      ID: agyId, Title: 'Check the import preview on small screens', UpdatedAt: isoAt(25),
      WorkspaceURIs: [pathToFileURL(inventory).href], AppDataDir: path.dirname(agyDir), Cloud: false,
    } } },
  }))
  const codexId = '79319363-bb90-42cb-baac-683fc8b659cb'
  const codexDir = path.join(demoHome, '.codex', 'sessions')
  await mkdir(codexDir, { recursive: true })
  await writeFile(path.join(codexDir, `rollout-demo-${codexId}.jsonl`), [
    { timestamp: isoAt(65), type: 'session_meta', payload: { id: codexId, cwd: inventory, originator: 'codex_cli_rs' } },
    { timestamp: isoAt(64), type: 'event_msg', payload: { type: 'user_message', message: 'Profile the preview with 50,000 products' } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n')

  const cacheDir = path.join(demoHome, '.cache', 'gogoagent')
  const stateDir = path.join(demoHome, '.gogoagent', 'state')
  await mkdir(cacheDir, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  const createdAt = new Date().toISOString()
  await writeFile(path.join(cacheDir, 'auto-titles.json'), JSON.stringify({
    version: '1',
    entries: {
      [workstreamIds.get('ledger-api')]: {
        name: 'Fix Token Refresh Race',
        summary: 'Serialize concurrent refresh-token rotation safely.',
        promptVersion: 'demo',
        createdAt,
      },
      [workstreamIds.get('inventory-web')]: {
        name: 'CSV Import Preview',
        summary: 'Validate mappings before importing product rows.',
        promptVersion: 'demo',
        createdAt,
      },
      [workstreamIds.get('storefront')]: {
        name: 'Stabilize Checkout Test',
        summary: 'Remove the race from discount-code assertions.',
        promptVersion: 'demo',
        createdAt,
      },
    },
  }, null, 2))
  await writeFile(path.join(stateDir, 'title-overrides.json'), JSON.stringify({
    version: '1',
    sessions: {},
    projects: {
      [workstreamIds.get('community-api')]: 'Home Feed Query Latency',
      [workstreamIds.get('ui-kit')]: 'Date Picker Keyboard Focus',
      [workstreamIds.get('docs')]: 'Search API Examples',
    },
  }, null, 2))

  const authFix = fixtures.find((fixture) => fixture.repoName === 'ledger-api')
  const authFixWorkstreamId = workstreamIds.get('ledger-api')
  if (!authFix || !authFixWorkstreamId) throw new Error('demo auth fixture is incomplete')

  const demoBin = path.join(demoHome, 'bin')
  await mkdir(demoBin, { recursive: true })
  // Use the fixture as the PTY shell so a login profile cannot replace PATH.
  const fakeClaudePath = path.join(demoBin, 'claude')
  await writeFile(fakeClaudePath, `#!/bin/bash
case "$PWD" in
  */community-api) echo 'Profiling the home feed query...'; exec sleep 90 ;;
  */storefront) echo 'Running checkout tests...'; exec sleep 90 ;;
esac
printf '\\033[2J\\033[H\\033[1;36mClaude Code\\033[0m\\r\\n\\r\\n'
printf 'Fixed the sign-out when two tabs refresh\\r\\n'
printf 'the same session at once.\\r\\n\\r\\n'
printf '\\033[1mSession tests\\033[0m\\r\\n'
printf '\\033[32m✓\\033[0m Both tabs stay signed in\\r\\n'
printf '\\033[32m✓\\033[0m Each token rotates only once\\r\\n'
printf '\\033[32m✓\\033[0m Expired sessions require sign-in\\r\\n\\r\\n'
printf 'The integration tests need PostgreSQL and\\r\\n'
printf 'Redis. Docker can start both locally.\\r\\n\\r\\n'
printf 'Run this command?\\r\\n'
printf '  ${testCommand}\\r\\n\\r\\n'
printf '  1. Yes, run it\\r\\n'
printf '  2. No, stop here\\r\\n\\r\\n'
printf '\\033[2mEsc to cancel · Tab to amend\\033[0m\\r\\n'
IFS= read -r answer
printf '\\r\\nReceived: %s\\r\\n' "$answer"
`)
  await chmod(fakeClaudePath, 0o755)
  // The HUD normally runs Codex in the background. Supply fixed local answers.
  const fakeCodex = path.join(demoBin, 'codex')
  await writeFile(fakeCodex, `#!${process.execPath}
const fs = require('node:fs')
const arg = name => process.argv[process.argv.indexOf(name) + 1]
const schema = JSON.parse(fs.readFileSync(arg('--output-schema'), 'utf8'))
fs.readFileSync(0)
const result = schema.properties.steps ? {
  goal: 'Keep users signed in when two tabs refresh at once',
  goalChanged: false,
  steps: [
    { title: 'Reproduced the sign-out in two tabs', status: 'done' },
    { title: 'Fixed the race and added a regression test', status: 'done',
      summary: 'Tabs now share a single refresh. The second request waits for the first to finish.',
      details: ['3 session tests passed.'] },
    { title: 'Verify the fix with the database', status: 'in_progress',
      summary: 'Unit tests passed. Integration tests need PostgreSQL and Redis.' },
  ],
} : {
  headline: 'Run the sign-in tests in Docker?',
  why: 'Check that both tabs stay signed in with real database connections.',
  impact: ['Starts local PostgreSQL and Redis containers.'],
}
fs.writeFileSync(arg('--output-last-message'), JSON.stringify(result))
`, { mode: 0o755 })
  await writeFile(path.join(demoHome, 'host.cjs'), "require('node:os').hostname = () => 'demo'\n")

  return {
    sessionIds: new Set([...fixtures.map(f => f.sessionId), agyId, codexId]),
    shell: fakeClaudePath,
    roots: new Set(fixtures.map(fixture => fixture.repoRoot)),
    waitingTerminal: {
      cwd: authFix.repoRoot,
      workstreamId: authFixWorkstreamId,
      resumeSessionId: 'demo-refresh-token-2',
      gitBranch: authFix.branch,
    },
  }
}

async function waitForExit(child, timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Electron screenshot capture timed out')), timeoutMs)
    child.once('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timeout)
      if (code === 0) resolve()
      else reject(new Error(`Electron screenshot capture exited with ${code ?? signal}`))
    })
  })
}

async function cleanup() {
  // The sidecar flushes state on SIGTERM. Let it finish before deleting HOME.
  for (const child of [electron, sidecar]) {
    if (child?.exitCode === null && child.signalCode === null && child.kill('SIGTERM')) {
      await once(child, 'exit')
    }
  }
  if (process.env.GOGOAGENT_KEEP_DEMO_HOME !== '1') {
    await rm(demoHome, { recursive: true, force: true })
  }
}

try {
  console.log('[gogoagent/screenshots] building the app...')
  await run('corepack', ['pnpm', 'build'])
  const demo = await seedDemoHome()
  const port = await findFreePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const demoEnv = {
    HOME: demoHome,
    // Do not inherit agent homes, storage overrides, credentials or login shell profiles.
    USER: 'demo',
    LANG: 'en_US.UTF-8',
    XDG_CONFIG_HOME: path.join(demoHome, '.config'),
    XDG_CACHE_HOME: path.join(demoHome, '.cache'),
    PATH: [path.join(demoHome, 'bin'), '/usr/bin', '/bin'].join(path.delimiter),
    SHELL: demo.shell,
    GOGOAGENT_PORT: String(port),
    GOGOAGENT_AUTH_TOKEN_FILE: authTokenPath,
    GOGOAGENT_SNAPSHOT_CACHE_MS: '0',
  }

  sidecar = spawn(process.execPath, ['--require', path.join(demoHome, 'host.cjs'), sidecarEntry], {
    cwd: demoHome,
    env: demoEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  sidecar.stdout.on('data', (chunk) => { sidecarOutput += chunk })
  sidecar.stderr.on('data', (chunk) => { sidecarOutput += chunk })
  await waitForHealth(baseUrl)
  const authToken = (await readFile(authTokenPath, 'utf8')).trim()
  const { sessions, workstreams } = await requestJson(baseUrl, '/snapshot', authToken)
  if (sessions.length !== demo.sessionIds.size
    || sessions.some(s => !demo.sessionIds.has(s.id) || !demo.roots.has(s.cwd))
    || workstreams.length !== demo.roots.size
    || workstreams.some(w => !demo.roots.has(w.repoRoot))) {
    throw new Error('Demo data check failed. Refusing to capture screenshots.')
  }
  // Start these first so the waiting Claude workstream is the newest live one.
  for (const [repo, kind] of [['storefront', 'agy'], ['community-api', 'codex']]) {
    const workstream = workstreams.find(w => path.basename(w.repoRoot) === repo)
    await requestJson(baseUrl, '/terminals', authToken, {
      method: 'POST',
      body: { kind, cwd: workstream.repoRoot, workstreamId: workstream.id, gitBranch: workstream.branch },
    })
  }
  const waitingTerminal = await requestJson(baseUrl, '/terminals', authToken, {
    method: 'POST',
    body: {
      kind: 'claude',
      title: 'Claude · Fix Token Refresh Race',
      cwd: demo.waitingTerminal.cwd,
      workstreamId: demo.waitingTerminal.workstreamId,
      resumeSessionId: demo.waitingTerminal.resumeSessionId,
      gitBranch: demo.waitingTerminal.gitBranch,
      cols: 106,
      rows: 18,
    },
  })
  await waitForTerminalInput(baseUrl, authToken, waitingTerminal.id)

  await mkdir(outputDirectory, { recursive: true })
  electron = spawn(process.execPath, [electronCli, '.', `--user-data-dir=${path.join(demoHome, 'profile')}`,
    ...(process.platform === 'linux' ? ['--ozone-platform=headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] : [])], {
    cwd: desktopDir,
    env: {
      ...demoEnv,
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      GOGOAGENT_CAPTURE_PROJECT_IDS: JSON.stringify(workstreams.map(w => w.id)),
      GOGOAGENT_CAPTURE_SCREENSHOTS_DIR: outputDirectory,
      GOGOAGENT_CAPTURE_LAUNCH_DIR: '~/Code/inventory-web',
      ...(process.env.GOGOAGENT_CAPTURE_PHONE === '1' ? { GOGOAGENT_CAPTURE_PHONE: '1' } : {}),
    },
    stdio: 'inherit',
  })
  await waitForExit(electron)

  for (const name of ['overview', 'workstreams', 'hud', 'resume', 'launcher']) {
    await access(path.join(outputDirectory, `${name}.png`))
  }
  if (process.env.GOGOAGENT_CAPTURE_PHONE === '1') {
    await access(path.join(outputDirectory, 'phone.png'))
  }
  console.log(`[gogoagent/screenshots] wrote synthetic screenshots to ${outputDirectory}`)
  console.log('[gogoagent/screenshots] no real Claude history, gogoagent state, repositories, or terminal logs were read.')
} finally {
  await cleanup()
}
