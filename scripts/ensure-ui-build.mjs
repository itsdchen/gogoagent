import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const defaultWorkspaceRoot = path.resolve(__dirname, '..')

const STAMP_VERSION = 1
const CORRUPT_LOCK_GRACE_MS = 5_000
const LOCK_WAIT_TIMEOUT_MS = 120_000
const LOCK_POLL_MS = 80

const INPUT_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'tsconfig.base.json',
  'scripts/ensure-ui-build.mjs',
  'packages/shared/package.json',
  'packages/shared/tsconfig.json',
  'apps/desktop/package.json',
  'apps/desktop/tsconfig.json',
  'apps/desktop/scripts/copy-assets.mjs',
  'services/mobile/package.json',
  'services/mobile/tsconfig.json',
  'services/mobile/scripts/copy-assets.mjs',
]

const INPUT_DIRS = [
  'packages/shared/src',
  'apps/desktop/src',
  'services/mobile/src',
  'services/mobile/public',
]

const OUTPUT_DIRS = [
  'packages/shared/dist',
  'apps/desktop/dist',
  'services/mobile/dist',
]

const REQUIRED_OUTPUTS = [
  'packages/shared/dist/index.js',
  'packages/shared/dist/index.d.ts',
  'apps/desktop/dist/electron/main.js',
  'apps/desktop/dist/electron/preload.cjs',
  'apps/desktop/dist/renderer/index.html',
  'apps/desktop/dist/renderer/renderer.js',
  'apps/desktop/dist/renderer/styles.css',
  'apps/desktop/dist/renderer/light.css',
  'apps/desktop/dist/renderer/themeInit.js',
  'apps/desktop/dist/renderer/vendor/xterm.js',
  'apps/desktop/dist/renderer/vendor/xterm.css',
  'apps/desktop/dist/renderer/vendor/addon-fit.js',
  'apps/desktop/dist/renderer/vendor/addon-unicode11.js',
  'apps/desktop/dist/renderer/vendor/addon-webgl.js',
  'services/mobile/dist/index.js',
  'services/mobile/dist/public/index.html',
  'services/mobile/dist/public/app.js',
  'services/mobile/dist/public/styles.css',
]

const TOOLCHAIN_PACKAGES = [
  ['packages/shared/package.json', 'typescript/package.json'],
  ['apps/desktop/package.json', 'typescript/package.json'],
  ['apps/desktop/package.json', '@xterm/xterm/package.json'],
  ['apps/desktop/package.json', '@xterm/addon-fit/package.json'],
  ['apps/desktop/package.json', '@xterm/addon-unicode11/package.json'],
  ['apps/desktop/package.json', '@xterm/addon-webgl/package.json'],
  ['services/mobile/package.json', 'typescript/package.json'],
]

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

async function listFilesRecursive(dirPath, rootDir) {
  const out = []
  let entries
  try {
    entries = await readdir(dirPath, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return out
    throw error
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      out.push(...await listFilesRecursive(fullPath, rootDir))
    } else if (entry.isFile()) {
      out.push(path.relative(rootDir, fullPath).split(path.sep).join('/'))
    }
  }
  return out
}

async function hashFile(filePath) {
  const data = await readFile(filePath)
  const sha256 = createHash('sha256').update(data).digest('hex')
  return { size: data.byteLength, sha256 }
}

async function readToolchainVersions(workspaceRoot) {
  const versions = { node: process.version }
  for (const [pkgJsonRel, target] of TOOLCHAIN_PACKAGES) {
    const key = `${pkgJsonRel}:${target}`
    try {
      const req = createRequire(path.join(workspaceRoot, pkgJsonRel))
      const resolved = req.resolve(target)
      const manifest = JSON.parse(await readFile(resolved, 'utf8'))
      versions[key] = typeof manifest?.version === 'string' ? manifest.version : 'unknown'
    } catch {
      versions[key] = 'missing'
    }
  }
  return versions
}

export async function computeUiBuildInputHash(workspaceRoot = defaultWorkspaceRoot) {
  const files = new Set()
  for (const rel of INPUT_FILES) {
    try {
      const info = await stat(path.join(workspaceRoot, rel))
      if (info.isFile()) files.add(rel)
    } catch {
      // Optional file may not exist.
    }
  }
  for (const dirRel of INPUT_DIRS) {
    for (const rel of await listFilesRecursive(path.join(workspaceRoot, dirRel), workspaceRoot)) {
      files.add(rel)
    }
  }

  const sortedFiles = [...files].sort()
  const hashedFiles = await Promise.all(
    sortedFiles.map(async (rel) => [rel, (await hashFile(path.join(workspaceRoot, rel))).sha256]),
  )
  const toolchain = await readToolchainVersions(workspaceRoot)
  return createHash('sha256')
    .update(JSON.stringify({ version: STAMP_VERSION, toolchain, files: hashedFiles }))
    .digest('hex')
}

async function collectOutputManifest(workspaceRoot) {
  const files = new Set()
  for (const dirRel of OUTPUT_DIRS) {
    for (const rel of await listFilesRecursive(path.join(workspaceRoot, dirRel), workspaceRoot)) {
      files.add(rel)
    }
  }
  for (const required of REQUIRED_OUTPUTS) {
    if (!files.has(required)) {
      throw new Error(`Expected UI build output is missing: ${required}`)
    }
  }
  const sorted = [...files].sort()
  const entries = await Promise.all(
    sorted.map(async (rel) => {
      const { size, sha256 } = await hashFile(path.join(workspaceRoot, rel))
      return [rel, { size, sha256 }]
    }),
  )
  return Object.fromEntries(entries)
}

async function isStampValid(workspaceRoot, stampPath, expectedInputHash) {
  let stamp
  try {
    stamp = JSON.parse(await readFile(stampPath, 'utf8'))
  } catch {
    return false
  }
  if (!stamp || stamp.version !== STAMP_VERSION || stamp.inputHash !== expectedInputHash) {
    return false
  }
  if (!stamp.outputs || typeof stamp.outputs !== 'object') return false
  for (const required of REQUIRED_OUTPUTS) {
    if (!(required in stamp.outputs)) return false
  }
  const checks = Object.entries(stamp.outputs).map(async ([rel, expected]) => {
    if (!expected || typeof expected.size !== 'number' || typeof expected.sha256 !== 'string') return false
    const fullPath = path.join(workspaceRoot, rel)
    try {
      const info = await stat(fullPath)
      if (!info.isFile() || info.size !== expected.size) return false
      const actual = await hashFile(fullPath)
      return actual.sha256 === expected.sha256
    } catch {
      return false
    }
  })
  const results = await Promise.all(checks)
  return results.every(Boolean)
}

function resolveTscBin(workspaceRoot, pkgJsonRel) {
  const req = createRequire(path.join(workspaceRoot, pkgJsonRel))
  return req.resolve('typescript/bin/tsc')
}

function runNodeScript(scriptPath, args, cwd, signal) {
  if (signal?.aborted) {
    return Promise.reject(new Error(`Build aborted before starting ${path.basename(scriptPath)}`))
  }
  return new Promise((resolve, reject) => {
    let settled = false
    let killTimer = null
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd,
      env: process.env,
      stdio: 'inherit',
    })
    const stopChild = () => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
        }, 500)
        killTimer.unref?.()
      }
    }
    const cleanup = () => {
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
      signal?.removeEventListener('abort', stopChild)
    }
    const finish = (err) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) reject(err)
      else resolve()
    }
    signal?.addEventListener('abort', stopChild, { once: true })
    child.once('error', (error) => finish(error))
    child.once('close', (code, sig) => {
      if (code === 0 && !signal?.aborted) finish(null)
      else finish(new Error(`${path.basename(scriptPath)} failed in ${cwd} (${sig ? `signal ${sig}` : `exit ${code}`})`))
    })
  })
}

async function readLockRecord(lockPath) {
  const raw = await readFile(lockPath, 'utf8')
  const parsed = JSON.parse(raw)
  const pid = Number(parsed?.pid)
  const token = typeof parsed?.token === 'string' ? parsed.token : ''
  const startedAt = Number(parsed?.startedAt)
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('Invalid lock record')
  }
  return { pid, token, startedAt }
}

async function removeLockIfMatching(lockPath, expectedPid, expectedToken) {
  try {
    const current = await readLockRecord(lockPath)
    if (current.pid !== expectedPid) return false
    if (expectedToken && current.token !== expectedToken) return false
    await rm(lockPath, { force: true }).catch(() => undefined)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    return false
  }
}

export async function acquireBuildLock(lockPath, options = {}) {
  const waitTimeoutMs = Number.isFinite(options.waitTimeoutMs) && options.waitTimeoutMs >= 0
    ? options.waitTimeoutMs
    : LOCK_WAIT_TIMEOUT_MS
  await mkdir(path.dirname(lockPath), { recursive: true })
  const startedWait = Date.now()
  const ownerToken = randomUUID()
  while (true) {
    try {
      const handle = await open(lockPath, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token: ownerToken, startedAt: Date.now() }), 'utf8')
      } finally {
        await handle.close()
      }
      return async () => {
        await removeLockIfMatching(lockPath, process.pid, ownerToken)
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const record = await readLockRecord(lockPath)
        // Never steal a lock while its recorded owner process is still alive.
        if (!isProcessAlive(record.pid)) {
          await removeLockIfMatching(lockPath, record.pid, record.token)
          continue
        }
      } catch (readError) {
        if (readError?.code === 'ENOENT') continue
        // Lock file may be mid-write or corrupt/abandoned; only clear after grace period.
        try {
          const info = await stat(lockPath)
          if (Date.now() - info.mtimeMs > CORRUPT_LOCK_GRACE_MS) {
            await rm(lockPath, { force: true }).catch(() => undefined)
            continue
          }
        } catch {
          continue
        }
      }
      if (Date.now() - startedWait >= waitTimeoutMs) {
        throw new Error(`Timed out waiting for UI build lock: ${lockPath}`)
      }
      await delay(Math.min(LOCK_POLL_MS, Math.max(10, waitTimeoutMs - (Date.now() - startedWait))))
    }
  }
}

async function clearStaleBuildInfoIfOutputsMissing(workspaceRoot, force) {
  const cacheDir = path.join(workspaceRoot, 'node_modules', '.cache', 'gogoagent')
  const groups = [
    ['shared.tsbuildinfo', ['packages/shared/dist/index.js', 'packages/shared/dist/index.d.ts']],
    ['desktop.tsbuildinfo', ['apps/desktop/dist/electron/main.js', 'apps/desktop/dist/electron/preload.cjs', 'apps/desktop/dist/renderer/renderer.js']],
    ['mobile.tsbuildinfo', ['services/mobile/dist/index.js']],
  ]
  for (const [buildInfoName, outputs] of groups) {
    let missing = force
    if (!missing) {
      for (const relPath of outputs) {
        try {
          const info = await stat(path.join(workspaceRoot, relPath))
          if (!info.isFile()) { missing = true; break }
        } catch {
          missing = true
          break
        }
      }
    }
    if (missing) {
      await rm(path.join(cacheDir, buildInfoName), { force: true }).catch(() => undefined)
    }
  }
}

async function runCombinedUiBuild(workspaceRoot, force = false) {
  await clearStaleBuildInfoIfOutputsMissing(workspaceRoot, force)
  const sharedDir = path.join(workspaceRoot, 'packages/shared')
  const desktopDir = path.join(workspaceRoot, 'apps/desktop')
  const mobileDir = path.join(workspaceRoot, 'services/mobile')

  const sharedTsc = resolveTscBin(workspaceRoot, 'packages/shared/package.json')
  const desktopTsc = resolveTscBin(workspaceRoot, 'apps/desktop/package.json')
  const mobileTsc = resolveTscBin(workspaceRoot, 'services/mobile/package.json')

  // Compile @gogoagent/shared once, then build desktop and mobile surfaces in parallel.
  await runNodeScript(sharedTsc, ['-p', 'tsconfig.json'], sharedDir)
  const controller = new AbortController()
  let firstError = null
  const runBranch = async (fn) => {
    try {
      await fn(controller.signal)
    } catch (error) {
      if (!firstError) firstError = error
      controller.abort()
      throw error
    }
  }
  const results = await Promise.allSettled([
    runBranch(async (signal) => {
      await runNodeScript(desktopTsc, ['-p', 'tsconfig.json'], desktopDir, signal)
      await runNodeScript(path.join(desktopDir, 'scripts/copy-assets.mjs'), [], desktopDir, signal)
    }),
    runBranch(async (signal) => {
      await runNodeScript(mobileTsc, ['-p', 'tsconfig.json'], mobileDir, signal)
      await runNodeScript(path.join(mobileDir, 'scripts/copy-assets.mjs'), [], mobileDir, signal)
    }),
  ])
  if (firstError) throw firstError
  const rejected = results.find((result) => result.status === 'rejected')
  if (rejected && rejected.status === 'rejected') throw rejected.reason
}

export async function ensureUiBuild(workspaceRoot = defaultWorkspaceRoot, options = {}) {
  const force = Boolean(options.force || process.env.GOGOAGENT_FORCE_UI_BUILD === '1')
  const cacheDir = path.join(workspaceRoot, 'node_modules', '.cache', 'gogoagent')
  const stampPath = path.join(cacheDir, 'ui-build-stamp.json')
  const lockPath = path.join(cacheDir, 'ui-build.lock')

  const inputHash = await computeUiBuildInputHash(workspaceRoot)
  if (!force && await isStampValid(workspaceRoot, stampPath, inputHash)) {
    return { rebuilt: false, inputHash }
  }

  const releaseLock = await acquireBuildLock(lockPath, { waitTimeoutMs: options.lockWaitTimeoutMs })
  try {
    // Re-check after acquiring the lock so simultaneous launches share one build.
    const latestInputHash = await computeUiBuildInputHash(workspaceRoot)
    if (!force && await isStampValid(workspaceRoot, stampPath, latestInputHash)) {
      return { rebuilt: false, inputHash: latestInputHash }
    }

    // Remove any old stamp before writing outputs so a failed/interrupted build retries cleanly.
    await rm(stampPath, { force: true }).catch(() => undefined)
    await runCombinedUiBuild(workspaceRoot, force)
    const outputs = await collectOutputManifest(workspaceRoot)
    const stamp = {
      version: STAMP_VERSION,
      inputHash: latestInputHash,
      builtAt: new Date().toISOString(),
      outputs,
    }
    await mkdir(cacheDir, { recursive: true })
    const tmpPath = `${stampPath}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(tmpPath, `${JSON.stringify(stamp, null, 2)}\n`, 'utf8')
      await rename(tmpPath, stampPath)
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined)
      throw error
    }
    return { rebuilt: true, inputHash: latestInputHash }
  } finally {
    await releaseLock()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const force = process.argv.includes('--force')
  const quiet = process.argv.includes('--quiet')
  const startedAt = Date.now()
  ensureUiBuild(defaultWorkspaceRoot, { force })
    .then(({ rebuilt }) => {
      if (!quiet) {
        const ms = Date.now() - startedAt
        console.log(rebuilt
          ? `[gogoagent/build-ui] rebuilt desktop + phone UI in ${ms}ms`
          : `[gogoagent/build-ui] UI build is up to date (${ms}ms)`)
      }
    })
    .catch((error) => {
      console.error(`[gogoagent/build-ui] ${error instanceof Error ? error.message : String(error)}`)
      process.exit(1)
    })
}
