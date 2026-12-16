// Run inventory and rsync outside Electron's event loop. Resolve the source
// from the authenticated local sidecar and accept only scanned choices.
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { ensureRemoteSidecar, importRemoteHandoff, localSidecarRequest, runSshCommand } from './remote-handoff-lib.mjs'

const localPort = Number(process.env.GOGOAGENT_PORT || 43111)
const largeFile = 100 * 1024 * 1024
const dataFolder = /^(data|datasets?|raw_data|checkpoints?|outputs?|results?|artifacts|weights|model_data|recordings)$/i
const dataFile = /\.(parquet|feather|arrow|hdf5?|h5|np[yz]|pkl|pickle|duckdb|sqlite3?|db|safetensors|onnx|gguf|pt|zarr|csv|tsv|jsonl|tar|zip)(\.(gz|zst|bz2))?$/i
const sourceFile = /^(readme|license|makefile|dockerfile|.*\.(?:[cm]?[jt]sx?|vue|svelte|pyi?|ipynb|r|jl|rs|go|rb|php|swift|java|kt|scala|cs|c|cc|cpp|h|hpp|sh|bash|sql|graphql|html|s?css|mdx?|toml|ya?ml))$/i
const envTemplate = /^\.env\.(example|sample|template)$/i
const privateName = /^(\.env($|\.)|\.ssh$|\.aws$|\.gnupg$|\.kube$|\.npmrc$|\.netrc$|\.pypirc$|\.git-credentials$|\.gogoagent$|\.codex$|\.claude$|\.gemini$|id_(rsa|dsa|ed25519|ecdsa)$|credentials\.json$|.*\.(pem|key|p12|pfx)$)/i
const generated = /^(node_modules|\.venv|venv|__pycache__|\.pytest_cache|\.mypy_cache|\.cache|\.tox|\.pnpm-store|\.DS_Store)$/

// Git stores staged contents separately from the working tree, even before
// the first commit. Apply the same private-name rules to every path component.
function sensitiveIndexEntry(file, record) {
  const parts = file.split('/')
  return parts.some((name, i) => privateName.test(name) &&
    !(i === parts.length - 1 && envTemplate.test(name) && /^. 100[0-7]{3} /.test(record)))
}

function inside(root, file) {
  return file === root || file.startsWith(root + path.sep)
}

async function resolveGroup(workstreamId) {
  const { projects } = await localSidecarRequest(localPort, '/projects?includeArchived=1')
  const project = projects.find(p => p.id === workstreamId && !p.archivedAt)
  if (!project || !path.isAbsolute(project.repoRoot)) throw new Error('Select an active local workstream.')
  const root = realpathSync(project.repoRoot)
  const home = realpathSync(os.homedir())
  if (root === '/' || inside(root, home) || root.split(path.sep).some(name => privateName.test(name) || name === '.git') ||
      !lstatSync(root).isDirectory()) {
    throw new Error('Choose a project folder. Home, private settings and system roots cannot be moved.')
  }
  const related = projects.filter(p => {
    if (p.repoRoot === project.repoRoot || p.repoRoot === root) return true
    try { return realpathSync(p.repoRoot) === root } catch { return false }
  })
  const { terminals } = await localSidecarRequest(localPort, '/terminals')
  const running = terminals.filter(t => {
    if (t.status !== 'running') return false
    if (related.some(p => p.id === t.workstreamId) || inside(root, t.cwd) || inside(project.repoRoot, t.cwd)) return true
    try { return Boolean(t.cwd) && inside(root, realpathSync(t.cwd)) } catch { return false }
  })
  const members = related.filter(p => !p.archivedAt).map(({ id, name }) => ({ id, name }))
  return { root, members, running: running.length }
}

// Git may rewrite index stat caches during 'git status'. Compare staged
// modes, object IDs, flags and paths instead of those machine-local caches.
// This helper is also serialized into the desktop preflight.
function readIndex(root, execFileSync, createHash) {
  const entries = execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'ls-files', '--stage', '-v', '-z', '--'], {
    cwd: root, maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  })
  return { entries, digest: createHash('sha256').update(entries).digest('hex') }
}

function insideCheckout(root) {
  for (let dir = path.dirname(root); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return true
  }
  return false
}

function isSafeRelativeSymlink(relativeFilePath, linkTarget) {
  if (!linkTarget || path.isAbsolute(linkTarget)) return false
  let depth = path.dirname(relativeFilePath).split('/').filter(part => part && part !== '.').length
  for (const part of linkTarget.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      depth -= 1
      if (depth < 0) return false
    } else {
      depth += 1
    }
  }
  return true
}

function inventory(group, scope, include, collectPaths = Boolean(scope)) {
  const { root, members } = group
  const working = createHash('sha256').update(JSON.stringify([root, members.map(m => m.id).sort()]))
  const all = working.copy()
  const stats = { code: 0, data: 0, git: 0, files: 0, dataFiles: 0, choices: [], excluded: [], omittedGit: [] }
  const indexes = []
  const paths = []
  const rootDev = lstatSync(root).dev
  const tracked = new Set()
  function walk(relative, dataset, git, selected) {
    const folder = path.join(root, relative)
    const names = readdirSync(folder).sort()
    const checkout = !git && !dataset && names.includes('.git')
    let omitGit = false
    if (checkout || (!relative && insideCheckout(root))) {
      if (checkout && !lstatSync(path.join(folder, '.git')).isDirectory()) {
        throw new Error('This folder uses a linked Git worktree or submodule. Prepare its checkout on the desktop and use Send to remote.')
      }
      const { entries, digest } = readIndex(folder, execFileSync, createHash)
      // A project inside a larger checkout inherits tracking, but the
      // parent repository and its index are outside the transfer.
      const sensitive = new Set()
      for (const record of entries.toString().split('\0')) {
        if (!record) continue
        const file = record.slice(record.indexOf('\t') + 1)
        tracked.add(path.join(relative, file))
        if (checkout && sensitiveIndexEntry(file, record)) sensitive.add(path.join(relative, file))
      }
      if (sensitive.size) {
        omitGit = true
        stats.omittedGit.push({ path: path.join(relative, '.git'), files: [...sensitive] })
        const omitted = JSON.stringify(['omitGit', relative, digest])
        working.update(omitted)
        all.update(omitted)
      } else if (checkout) indexes.push({ relative, digest })
    }
    for (const name of names) {
      if (path.basename(relative) === '.git' && name === 'index.lock') continue
      const file = path.join(relative, name)
      const full = path.join(root, file)
      const info = lstatSync(full)
      const directory = info.isDirectory()
      const entry = file + (directory ? '/' : '')
      const inGit = git || (!dataset && name === '.git')
      const template = info.isFile() && envTemplate.test(name)
      if ((omitGit && name === '.git') || info.dev !== rootDev ||
          (!inGit && (generated.test(name) || (privateName.test(name) && !template)))) {
        stats.excluded.push(entry)
        continue
      }
      let link
      if (info.isSymbolicLink()) {
        link = readlinkSync(full)
        if (!isSafeRelativeSymlink(file, link) || !inside(root, path.resolve(path.dirname(full), link))) {
          stats.excluded.push(entry)
          continue
        }
      } else if (!directory && !info.isFile()) {
        stats.excluded.push(entry)
        continue
      }
      const data = !inGit && (directory
        ? dataset || dataFolder.test(name)
        : info.size >= largeFile || dataFile.test(name) || (dataset && !template && !sourceFile.test(name)))
      const index = path.basename(relative) === '.git' && name === 'index'
      const record = JSON.stringify([file, info.mode, index ? null : info.ino, directory || index ? 0 : info.size,
        directory || index ? 0 : info.mtimeMs, link])
      all.update(record)
      if (!data) working.update(record)
      const chosen = selected || (include ? include.has(entry) : tracked.has(file))
      if (collectPaths && (!data || chosen)) paths.push('./' + file)
      if (directory) {
        const before = stats.choices.length
        const bytes = stats.data
        const workingFiles = stats.files - stats.dataFiles
        walk(file, data, inGit, chosen)
        // Keep tracked and untracked data separate so default selections cannot
        // silently opt in a large untracked dataset.
        if (data && stats.choices.length > before && stats.files - stats.dataFiles === workingFiles) {
          const children = stats.choices.slice(before)
          if (children.every(child => !child.tracked)) {
            const digest = createHash('sha256').update(record)
            for (const child of children) digest.update(child.fingerprint)
            stats.choices.length = before
            stats.choices.push({ path: entry, bytes: stats.data - bytes, fingerprint: digest.digest('hex') })
          }
        }
      } else {
        stats.files++
        if (data) {
          stats.dataFiles++
          const choice = { path: entry, bytes: info.size, fingerprint: createHash('sha256').update(record).digest('hex') }
          if (tracked.has(file)) choice.tracked = true
          stats.choices.push(choice)
        }
        if (inGit) stats.git += info.size
        stats[data ? 'data' : 'code'] += info.size
      }
    }
  }
  walk('', false, false, scope === 'all')
  stats.choices.sort((a, b) => b.bytes - a.bytes)
  const fingerprint = all.update(JSON.stringify(indexes)).digest('hex')
  const workingFingerprint = working.update(JSON.stringify(indexes)).digest('hex')
  const preview = { ...group, ...stats, fingerprint, workingFingerprint }
  if (!scope || scope === 'all') return { preview, paths, indexes, fingerprint, bytes: stats.code + stats.data }

  const selected = stats.choices.filter(choice => include ? include.has(choice.path) : choice.tracked)
  if (include && (selected.length !== include.size || selected.some(choice => include.get(choice.path) !== choice.fingerprint))) {
    throw Error('The file selections changed. Scan again before moving.')
  }
  const chosen = selected.map(choice => choice.fingerprint).sort()
  const selection = createHash('sha256').update(workingFingerprint).update(JSON.stringify(chosen)).digest('hex')
  const bytes = stats.code + selected.reduce((sum, choice) => sum + choice.bytes, 0)
  return { preview, paths, indexes, fingerprint: selection, bytes }
}

// This function runs on the desktop. All user-provided paths travel as JSON
// on stdin, never as shell text. The final directory must be new.
async function desktopDirectory(input) {
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const home = os.homedir()
  const requested = input.target.startsWith('~/') ? path.join(home, input.target.slice(2)) : input.target
  const parent = path.dirname(requested)
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
  const base = fs.realpathSync(parent)
  const target = path.join(base, path.basename(requested))
  const stage = path.join(base, '.gogoagent-move-' + input.key)
  const dir = path.join(stage, 'files')
  const receipt = path.join(stage, 'published.json')
  const retry = fs.lstatSync(stage, { throwIfNoEntry: false })
  if (retry && (!retry.isDirectory() || retry.uid !== process.getuid() || (retry.mode & 0o077))) {
    throw Error('Unsafe staging folder. Choose a different destination.')
  }
  // The directory keeps its identity across the rename. Never resume into an
  // unrelated folder, even if it now has the same name as the published copy.
  const identity = stat => JSON.stringify([input.key, target, String(stat.dev), String(stat.ino)])
  const existing = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
  const saved = fs.lstatSync(receipt, { throwIfNoEntry: false })
  if (existing && (!existing.isDirectory() || !saved?.isFile() || fs.readFileSync(receipt, 'utf8') !== identity(existing))) {
    throw Error('Destination already exists. Choose a new folder, or use Send to remote for an existing checkout.')
  }
  if (input.confirm || input.finish) {
    if (!existing || target !== input.expected) throw Error('Destination changed. Check the remote path.')
    if (input.confirm) return { target }
    fs.unlinkSync(receipt)
    // Once the receipt is gone a retry would collide. Leave any unrelated
    // files in the staging directory alone and report the completed move.
    try { fs.rmdirSync(stage) } catch { /* cleanup only */ }
    return { target }
  }
  if (input.publish) {
    if (existing || target !== input.expected || dir !== input.dir) throw Error('Destination changed. Check the remote path.')
    const staging = fs.lstatSync(dir, { bigint: true })
    if (!retry || !staging.isDirectory()) throw Error('Staging folder changed.')
    if (!saved) fs.writeFileSync(receipt, identity(staging), { mode: 0o600, flag: 'wx' })
    else if (!saved.isFile() || fs.readFileSync(receipt, 'utf8') !== identity(staging)) throw Error('Staging folder changed.')
    // Reserve the exact destination exclusively before replacing our own empty directory.
    fs.mkdirSync(target, { mode: 0o700 })
    try {
      fs.renameSync(dir, target)
    } catch (error) {
      try { fs.rmdirSync(target) } catch { /* rollback empty reservation only */ }
      throw error
    }
    return { target }
  }
  const token = fs.readFileSync(process.env.GOGOAGENT_REMOTE_TOKEN_FILE || path.join(home, '.gogoagent', 'sidecar-' + input.port + '.token'), 'utf8').trim()
  const response = await fetch('http://127.0.0.1:' + input.port + '/projects?includeArchived=1', {
    headers: { authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(15_000),
  })
  const projects = response.ok && (await response.json()).projects
  if (!Array.isArray(projects)) throw Error('Cannot access desktop sidecar. Check the saved host.')
  if (existing) {
    for (const index of input.indexes) {
      const folder = path.join(target, index.relative)
      const current = readIndex(folder, require('node:child_process').execFileSync, require('node:crypto').createHash)
      if (current.digest !== index.digest) throw Error('Verification failed. Staged changes on the desktop differ. No files were overwritten.')
    }
    // Match the sidecar's stable handoff IDs, including an import whose SSH
    // reply was lost. Do not reapply the laptop's notes over desktop edits.
    const imported = new Set(projects.filter(p => p.repoRoot === target).map(p => p.id))
    const moved = []
    for (const id of input.members) {
      const key = input.sourceHost + ':' + id + ':' + target
      const remoteId = 'ws-handoff-' + require('node:crypto').createHash('sha1').update(key).digest('hex').slice(0, 12)
      if (imported.has(remoteId)) moved.push({ id, remoteId })
    }
    return { target, dir: target, published: true, moved }
  }
  if (saved && !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw Error('The verified desktop folder has been moved. Restore it or choose a new destination.')
  }
  const available = fs.statfsSync(base)
  if (!retry && input.bytes > available.bavail * available.bsize) throw Error('Not enough space on the desktop. Choose a smaller transfer or a different drive.')
  if (!retry) fs.mkdirSync(stage, { mode: 0o700 })
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { mode: 0o700 })
  if (!fs.lstatSync(dir).isDirectory()) throw Error('Invalid staging folder.')
  return { target, dir, published: false, moved: [] }
}

async function remoteDirectory(host, input) {
  const script = '(async()=>{const chunks=[];for await(const chunk of process.stdin)chunks.push(chunk);' +
    readIndex.toString() + ';' +
    'const result=await (' + desktopDirectory.toString() + ')(JSON.parse(Buffer.concat(chunks)));' +
    'process.stdout.write(JSON.stringify(result))})().catch(e=>process.stdout.write(JSON.stringify({error:e.message})))'
  const encoded = Buffer.from(script).toString('base64')
  const command = 'bash -lc \'node -e "eval(Buffer.from(process.argv[1],process.argv[2]).toString())" ' + encoded + ' base64\''
  let result
  try {
    const { stdout } = await runSshCommand(host, command, { stdinText: JSON.stringify(input) })
    result = JSON.parse(stdout)
  } catch (error) {
    // Cleanup runs only after every import is confirmed. A lost SSH reply
    // at this point must not discard the desktop links.
    if (input.finish) return
    throw error
  }
  if (result.error) throw Error(result.error)
  return result
}

function syncFiles(host, root, stage, paths, verify, progress, signal) {
  return new Promise((resolve, reject) => {
    const args = [
      '--protect-args', '--from0', '--files-from=-', '--dirs', '--links', '--safe-links', '--times', '--perms',
      '--checksum', '--timeout=180', '-e', 'ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15',
      ...(verify ? ['--dry-run', '--itemize-changes', '--omit-dir-times'] : ['--partial', '--info=progress2']),
      // A published copy's staged entries were compared during preflight.
      ...(stage.published ? ['--exclude=**/.git/index'] : []),
      '--', root + '/', host + ':' + stage.dir + '/',
    ]
    const child = spawn('rsync', args, { signal, env: { ...process.env, LC_ALL: 'C' } })
    let error = ''
    let changed = false
    let lastPercent = -1
    child.stdout.on('data', chunk => {
      if (verify) { changed = true; return }
      const percent = Number(chunk.toString().match(/(\d+)%/)?.[1])
      if (Number.isFinite(percent) && percent !== lastPercent) {
        progress('Copying project files', percent)
        lastPercent = percent
      }
    })
    child.stderr.on('data', chunk => { error = (error + chunk).slice(-1500) })
    child.stdin.on('error', () => {})
    child.on('error', e => reject(e.code === 'ENOENT' ? Error('Install rsync 3 on both machines to move projects.') : e))
    child.on('close', code => {
      if (code !== 0) reject(Error(error.trim() || 'File transfer interrupted. Retry to resume.'))
      else if (changed) reject(Error(stage.published
        ? 'Verification failed. The desktop copy differs. No files were overwritten. Compare the copies or choose a new destination.'
        : 'Verification failed. Check for local changes and retry.'))
      else resolve()
    })
    let index = 0
    function sendPaths() {
      while (index < paths.length) {
        const batch = paths.slice(index, index + 2048)
        index += batch.length
        if (!child.stdin.write(batch.join('\0') + '\0')) {
          child.stdin.once('drain', sendPaths)
          return
        }
      }
      child.stdin.end()
    }
    sendPaths()
  })
}

async function moveProject(request, progress, signal) {
  const { workstreamId, host, scope, target, fingerprint } = request
  const group = await resolveGroup(workstreamId)
  const include = request.include && new Map(request.include.map(item => [item.path, item.fingerprint]))
  const plan = inventory(group, scope, include)
  if (!scope) return { result: plan.preview }
  if (!['all', 'code'].includes(scope) || !/^[\w@.][\w.@-]*$/.test(host.target)) throw Error('Choose a saved SSH host or alias.')
  const remotePort = Number(host.port)
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) throw Error('Check the saved desktop port.')
  if (host.remoteDir !== undefined && (typeof host.remoteDir !== 'string' || /[\0\r\n]/.test(host.remoteDir))) {
    throw Error('Check the saved desktop directory.')
  }
  if (!/^(\/|~\/).+/.test(target) || /[\0\r\n]/.test(target) || target.split('/').some(p => p === '..' || p === '.')) {
    throw Error('Use an absolute desktop path or a folder under ~/.')
  }
  function check(current) {
    if (current.preview.omittedGit.length && request.acceptOmittedGit !== true) {
      throw Error('Git contains sensitive paths. Scan again and review the option to move without the affected Git history.')
    }
    if (current.preview.running) throw Error('There are running terminals in this folder. Let them finish or close them before moving.')
    // A customized code transfer validates the working tree and each checked
    // item independently. Unchecked datasets can keep changing.
    const reviewed = scope === 'code' && include ? current.preview.workingFingerprint : current.preview.fingerprint
    if (reviewed !== fingerprint || current.fingerprint !== plan.fingerprint) throw Error('The project changed. Scan it again before moving.')
    signal.throwIfAborted()
  }
  check(plan)
  const sourceHost = os.hostname().trim() || 'source-host'
  const key = createHash('sha256').update(JSON.stringify([sourceHost, host.port, target, plan.fingerprint, scope])).digest('hex').slice(0, 24)
  const destination = { key, target, port: host.port, bytes: plan.bytes }
  progress('Checking the desktop')
  if (host.ensureSidecar) await ensureRemoteSidecar(host.target, host.port, host.remoteDir)
  const stage = await remoteDirectory(host.target, { ...destination, sourceHost, indexes: plan.indexes, members: group.members.map(m => m.id) })
  for (const verify of stage.published ? [true] : [false, true]) {
    signal.throwIfAborted()
    progress(verify ? 'Verifying file checksums' : 'Copying project files')
    await syncFiles(host.target, group.root, stage, plan.paths, verify, progress, signal)
  }
  progress('Checking for local changes')
  check(inventory(await resolveGroup(workstreamId), scope, include, false))
  // Let any stop request queued during the synchronous inventory run before publication.
  await setImmediate()
  signal.throwIfAborted()
  progress('Finishing the move', undefined, false)
  const { moved } = stage
  try {
    if (!stage.published) await remoteDirectory(host.target, { ...destination, publish: true, expected: stage.target, dir: stage.dir })
    for (const member of group.members) {
      if (moved.some(item => item.id === member.id)) continue
      progress('Moving workstream ' + (moved.length + 1) + ' of ' + group.members.length, undefined, false)
      const bundle = await localSidecarRequest(localPort, '/workstreams/' + encodeURIComponent(member.id) + '/export-handoff', { method: 'POST', body: {} })
      if (bundle.workstream.sourceRepoRoot !== group.root && realpathSync(bundle.workstream.sourceRepoRoot) !== group.root) throw Error('Project folder changed.')
      const result = await importRemoteHandoff(host.target, host.port, stage.target, bundle)
      moved.push({ id: member.id, remoteId: result.workstreamId })
    }
  } catch (error) {
    throw Error('Verified files for ' + stage.target + '. Transferred ' + moved.length + ' of ' + group.members.length +
      ' workstreams. Retry with the same folder and file choices to continue. ' + error.message)
  }
  // Check the published directory while the result can still fail. Do not
  // remove its receipt until the renderer has stored every sidebar link.
  const published = { ...destination, expected: stage.target }
  await remoteDirectory(host.target, { ...published, confirm: true })
  return {
    result: { moved, target: stage.target, receiptId: randomUUID() },
    finish: () => remoteDirectory(host.target, { ...published, finish: true }),
  }
}

function shortcutsSaved(receiptId) {
  return new Promise(resolve => {
    const timeout = setTimeout(() => done(false), 30_000)
    const disconnected = () => done(false)
    const onMessage = message => {
      if (message?.receiptId === receiptId) done(message.saved === true)
    }
    function done(saved) {
      clearTimeout(timeout)
      process.off('disconnect', disconnected)
      process.off('message', onMessage)
      resolve(saved)
    }
    process.once('disconnect', disconnected)
    process.on('message', onMessage)
  })
}

if (process.send) {
  const controller = new AbortController()
  process.on('disconnect', () => controller.abort())
  process.once('message', async request => {
    process.on('message', message => { if (message === 'stop') controller.abort() })
    const send = message => { if (process.connected) process.send(message) }
    try {
      const { result, finish } = await moveProject(request, (message, percent, canStop = true) =>
        send({ progress: { message, percent, canStop } }), controller.signal)
      if (!process.connected) return
      const saved = finish && shortcutsSaved(result.receiptId)
      send({ result })
      // If cleanup is interrupted, a future retry can still find the receipt.
      if (finish && await saved) await finish().catch(() => {})
    } catch (error) {
      send({ error: controller.signal.aborted ? 'Transfer stopped. Your local files are unchanged.' : error.message })
    } finally {
      if (process.connected) process.disconnect()
    }
  })
}
