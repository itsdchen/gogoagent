import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { acquireBuildLock, ensureUiBuild } from './ensure-ui-build.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const defaultWorkspaceRoot = path.resolve(__dirname, '..')

const STAMP_VERSION = 1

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

function resolveTscBin(workspaceRoot, pkgJsonRel) {
  const req = createRequire(path.join(workspaceRoot, pkgJsonRel))
  return req.resolve('typescript/bin/tsc')
}

function runTsc(tscBin, args, cwd, signal) {
  if (signal?.aborted) {
    return Promise.reject(new Error(`TypeScript aborted in ${cwd}`))
  }
  return new Promise((resolve, reject) => {
    let settled = false
    let killTimer = null
    const child = spawn(process.execPath, [tscBin, ...args], {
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
    const finish = (error) => {
      if (settled) return
      settled = true
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
      signal?.removeEventListener('abort', stopChild)
      if (error) reject(error)
      else resolve()
    }
    signal?.addEventListener('abort', stopChild, { once: true })
    child.once('error', finish)
    child.once('close', (code, sig) => {
      if (code === 0 && !signal?.aborted) finish(null)
      else finish(new Error(`tsc failed in ${cwd} (${sig ? `signal ${sig}` : `exit ${code}`})`))
    })
  })
}

async function computePackageHash(workspaceRoot, config) {
  const hash = createHash('sha256')
  hash.update(`v${STAMP_VERSION}\nnode:${process.version}\n`)
  try {
    const req = createRequire(path.join(workspaceRoot, config.pkgJson))
    const tsManifest = JSON.parse(await readFile(req.resolve('typescript/package.json'), 'utf8'))
    hash.update(`ts:${tsManifest?.version ?? 'unknown'}\n`)
  } catch {
    hash.update('ts:missing\n')
  }
  const files = new Set(config.inputFiles)
  for (const dir of config.inputDirs) {
    for (const rel of await listFilesRecursive(path.join(workspaceRoot, dir), workspaceRoot)) {
      files.add(rel)
    }
  }
  for (const rel of [...files].sort()) {
    try {
      const { size, sha256 } = await hashFile(path.join(workspaceRoot, rel))
      hash.update(`${rel}:${size}:${sha256}\n`)
    } catch (error) {
      if (error?.code === 'ENOENT') hash.update(`${rel}:missing\n`)
      else throw error
    }
  }
  return hash.digest('hex')
}

async function collectOutputManifest(workspaceRoot, outputDirs, requiredOutputs) {
  const outputs = {}
  for (const dir of outputDirs) {
    for (const rel of await listFilesRecursive(path.join(workspaceRoot, dir), workspaceRoot)) {
      outputs[rel] = await hashFile(path.join(workspaceRoot, rel))
    }
  }
  for (const req of requiredOutputs) {
    if (!outputs[req]) {
      throw new Error(`Expected build output missing: ${req}`)
    }
  }
  return outputs
}

async function isStampValid(workspaceRoot, stampPath, inputHash, requiredOutputs) {
  let stamp
  try {
    stamp = JSON.parse(await readFile(stampPath, 'utf8'))
  } catch {
    return false
  }
  if (!stamp || stamp.version !== STAMP_VERSION || stamp.inputHash !== inputHash) return false
  if (!stamp.outputs || typeof stamp.outputs !== 'object') return false
  for (const req of requiredOutputs) {
    if (!stamp.outputs[req]) return false
  }
  const checks = Object.entries(stamp.outputs).map(async ([relPath, expected]) => {
    try {
      const fullPath = path.join(workspaceRoot, relPath)
      const info = await stat(fullPath)
      if (!info.isFile() || info.size !== expected.size) return false
      const actual = await hashFile(fullPath)
      return actual.sha256 === expected.sha256
    } catch {
      return false
    }
  })
  return (await Promise.all(checks)).every(Boolean)
}

async function ensureSinglePackageBuild(workspaceRoot, config, options = {}) {
  const force = Boolean(options.force)
  const cacheDir = path.join(workspaceRoot, 'node_modules', '.cache', 'gogoagent')
  const stampPath = path.join(cacheDir, config.stampName)
  const lockPath = path.join(cacheDir, config.lockName)

  const inputHash = await computePackageHash(workspaceRoot, config)
  if (!force && await isStampValid(workspaceRoot, stampPath, inputHash, config.requiredOutputs)) {
    return { rebuilt: false, inputHash }
  }

  const releaseLock = await acquireBuildLock(lockPath)
  try {
    const latestHash = await computePackageHash(workspaceRoot, config)
    if (!force && await isStampValid(workspaceRoot, stampPath, latestHash, config.requiredOutputs)) {
      return { rebuilt: false, inputHash: latestHash }
    }
    await rm(stampPath, { force: true }).catch(() => undefined)
    let missingRequired = force
    if (!missingRequired) {
      for (const req of config.requiredOutputs) {
        try {
          const info = await stat(path.join(workspaceRoot, req))
          if (!info.isFile()) { missingRequired = true; break }
        } catch {
          missingRequired = true
          break
        }
      }
    }
    if (missingRequired && config.buildInfoName) {
      await rm(path.join(cacheDir, config.buildInfoName), { force: true }).catch(() => undefined)
    }
    const tscBin = resolveTscBin(workspaceRoot, config.pkgJson)
    await runTsc(tscBin, ['-p', 'tsconfig.json'], path.join(workspaceRoot, config.pkgDir))
    const outputs = await collectOutputManifest(workspaceRoot, config.outputDirs, config.requiredOutputs)
    await mkdir(cacheDir, { recursive: true })
    const tmpPath = `${stampPath}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(tmpPath, `${JSON.stringify({
        version: STAMP_VERSION,
        inputHash: latestHash,
        builtAt: new Date().toISOString(),
        outputs,
      }, null, 2)}\n`, 'utf8')
      await rename(tmpPath, stampPath)
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined)
      throw error
    }
    return { rebuilt: true, inputHash: latestHash }
  } finally {
    await releaseLock()
  }
}

const SHARED_CONFIG = {
  pkgDir: 'packages/shared',
  pkgJson: 'packages/shared/package.json',
  stampName: 'shared-build-stamp.json',
  lockName: 'shared-build.lock',
  buildInfoName: 'shared.tsbuildinfo',
  inputFiles: [
    'package.json',
    'pnpm-lock.yaml',
    'tsconfig.base.json',
    'scripts/ensure-workspace-build.mjs',
    'packages/shared/package.json',
    'packages/shared/tsconfig.json',
  ],
  inputDirs: ['packages/shared/src'],
  outputDirs: ['packages/shared/dist'],
  requiredOutputs: ['packages/shared/dist/index.js', 'packages/shared/dist/index.d.ts'],
}

const SIDECAR_CONFIG = {
  pkgDir: 'services/sidecar',
  pkgJson: 'services/sidecar/package.json',
  stampName: 'sidecar-build-stamp.json',
  lockName: 'sidecar-build.lock',
  buildInfoName: 'sidecar.tsbuildinfo',
  inputFiles: [
    'package.json',
    'pnpm-lock.yaml',
    'tsconfig.base.json',
    'scripts/ensure-workspace-build.mjs',
    'packages/shared/package.json',
    'packages/shared/tsconfig.json',
    'services/sidecar/package.json',
    'services/sidecar/tsconfig.json',
  ],
  inputDirs: ['packages/shared/src', 'services/sidecar/src'],
  outputDirs: ['services/sidecar/dist'],
  requiredOutputs: ['services/sidecar/dist/services/sidecar/src/index.js'],
}

export async function ensureWorkspaceBuild(workspaceRoot = defaultWorkspaceRoot, targets = ['all'], options = {}) {
  const targetSet = new Set(targets.length ? targets : ['all'])
  const force = Boolean(options.force)
  const needsUi = targetSet.has('all') || targetSet.has('ui') || targetSet.has('desktop') || targetSet.has('mobile')
  const needsSidecar = targetSet.has('all') || targetSet.has('sidecar')
  const needsSharedOnly = targetSet.has('shared') && !needsUi && !needsSidecar

  const results = {}
  if (needsUi) {
    results.ui = await ensureUiBuild(workspaceRoot, { force })
  } else if (needsSharedOnly || needsSidecar) {
    results.shared = await ensureSinglePackageBuild(workspaceRoot, SHARED_CONFIG, { force })
  }
  if (needsSidecar) {
    results.sidecar = await ensureSinglePackageBuild(workspaceRoot, SIDECAR_CONFIG, { force })
  }
  return results
}

export async function runWorkspaceTypecheck(workspaceRoot = defaultWorkspaceRoot) {
  await ensureSinglePackageBuild(workspaceRoot, SHARED_CONFIG)
  const targets = [
    ['packages/shared', 'packages/shared/package.json'],
    ['services/sidecar', 'services/sidecar/package.json'],
    ['apps/desktop', 'apps/desktop/package.json'],
    ['services/mobile', 'services/mobile/package.json'],
  ]
  const controller = new AbortController()
  let firstError = null
  const results = await Promise.allSettled(targets.map(async ([pkgDir, pkgJson]) => {
    try {
      const tscBin = resolveTscBin(workspaceRoot, pkgJson)
      await runTsc(tscBin, ['-p', 'tsconfig.json', '--noEmit', '--incremental', 'false'], path.join(workspaceRoot, pkgDir), controller.signal)
    } catch (error) {
      if (!firstError) firstError = error
      controller.abort()
      throw error
    }
  }))
  if (firstError) throw firstError
  const rejected = results.find((entry) => entry.status === 'rejected')
  if (rejected && rejected.status === 'rejected') throw rejected.reason
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2)
  const isTypecheck = args.includes('--typecheck')
  const force = args.includes('--force')
  const quiet = args.includes('--quiet')
  const targets = args.filter((arg) => !arg.startsWith('--'))
  const startedAt = Date.now()

  const run = isTypecheck
    ? runWorkspaceTypecheck(defaultWorkspaceRoot).then(() => {
        if (!quiet) console.log(`[gogoagent/typecheck] passed in ${Date.now() - startedAt}ms`)
      })
    : ensureWorkspaceBuild(defaultWorkspaceRoot, targets, { force }).then((results) => {
        if (!quiet) {
          const rebuiltAny = Object.values(results).some((entry) => entry?.rebuilt)
          console.log(rebuiltAny
            ? `[gogoagent/build] rebuilt (${targets.join(', ') || 'all'}) in ${Date.now() - startedAt}ms`
            : `[gogoagent/build] build is up to date (${Date.now() - startedAt}ms)`)
        }
      })

  run.catch((error) => {
    console.error(`[gogoagent/build] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
