import { spawn } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { WorkstreamImageFile, WorkstreamReadableFile, WorkstreamReadableFileSource, WorkstreamReaderFile, WorkstreamTextFile } from '@gogoagent/shared'

export type WorkstreamRawReaderFile =
  | WorkstreamTextFile
  | (Omit<WorkstreamImageFile, 'base64'> & { bytes: Buffer })

const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024
const MAX_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_GIT_DOC_CANDIDATES = 80
const MAX_GIT_OTHER_CANDIDATES = 80
const DEFAULT_GIT_STATUS_TIMEOUT_MS = 2500
const MARKDOWN_EXT = /\.(?:md|markdown|mdown)$/i
const HTML_EXT = /\.(?:html?)$/i
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|ico|bmp|avif)$/i
const BINARY_EXT = /\.(?:svgz|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|wasm|node|so|dylib|dll|exe|bin|dmg|pkg|deb|rpm|ttf|otf|woff2?|eot|mp3|mp4|mov|avi|mkv|wav|flac|ogg|pyc|pyo|class|o|a|sqlite|db)$/i
const IGNORED_FILE_NAMES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'Cargo.lock', 'composer.lock'])
const SOURCE_PRIORITY: Record<WorkstreamReadableFileSource, number> = {
  agy_doc: 5,
  git_untracked: 4,
  git_modified: 3,
  agent_written: 2,
  terminal_mention: 1,
  agent_read: 0,
}

function within(root: string, candidate: string) {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
}

function isMarkdownPath(filePath: string) {
  return MARKDOWN_EXT.test(filePath)
}

function isHtmlPath(filePath: string) {
  return HTML_EXT.test(filePath)
}

function isDocumentPath(filePath: string) {
  return isMarkdownPath(filePath) || isHtmlPath(filePath)
}

function readableFileKind(filePath: string): WorkstreamReaderFile['kind'] {
  if (isMarkdownPath(filePath)) return 'markdown'
  if (isHtmlPath(filePath)) return 'html'
  if (IMAGE_EXT.test(filePath)) return 'image'
  return 'text'
}

function isAvifHeader(bytes: Buffer): boolean {
  if (bytes.length < 12 || bytes.toString('latin1', 4, 8) !== 'ftyp') return false
  const boxSize = bytes.readUInt32BE(0)
  if (boxSize !== 0 && boxSize < 12) return false
  const majorBrand = bytes.toString('latin1', 8, 12)
  if (majorBrand === 'avif' || majorBrand === 'avis') return true
  if (majorBrand !== 'mif1' && majorBrand !== 'msf1') return false
  const scanEnd = Math.min(bytes.length, boxSize === 0 ? bytes.length : boxSize, 128)
  for (let offset = 16; offset + 4 <= scanEnd; offset += 4) {
    const brand = bytes.toString('latin1', offset, offset + 4)
    if (brand === 'avif' || brand === 'avis') return true
  }
  return false
}

// Only label recognized raster formats as images. Chromium validates the full file on decode.
function imageMimeType(bytes: Buffer): WorkstreamImageFile['mimeType'] {
  const header = bytes.toString('latin1', 0, 12)
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (/^GIF8[79]a/.test(header)) return 'image/gif'
  if (header.startsWith('RIFF') && header.endsWith('WEBP')) return 'image/webp'
  if (header.startsWith('BM')) return 'image/bmp'
  if (isAvifHeader(bytes)) return 'image/avif'
  if (header.startsWith('\x00\x00\x01\x00')) return 'image/x-icon'
  throw new Error('This image is damaged or in an unsupported format.')
}

const IGNORED_SEARCH_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'target', '__pycache__', '.venv', 'venv'])

function expandUserPath(rawPath: string) {
  const trimmed = rawPath.trim()
  if (trimmed.startsWith('file://')) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol === 'file:') return decodeURIComponent(parsed.pathname)
    } catch {
      // Fall through to raw path handling.
    }
  }
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2))
  return trimmed
}

function stripWrappingPunctuation(rawPath: string) {
  return rawPath.trim().replace(/^[`'"<(\[*]+|[`'">)\]*]+$/g, '').trim()
}

function stripLocationSuffix(candidate: string) {
  return candidate
    .replace(/#[^/\\]*$/, '')
    .replace(/:\d+(?::\d+)?$/, '')
    .replace(/[.,;!?]+$/, '')
    .trim()
}

function pathLookupVariants(rawInput: string) {
  const variants: string[] = []
  const push = (value: string) => {
    if (!value || value.includes('\0') || variants.includes(value)) return
    variants.push(value)
  }
  const pushExpandedAndDecoded = (candidate: string) => {
    const expanded = expandUserPath(candidate)
    push(expanded)
    const stripped = stripLocationSuffix(expanded)
    push(stripped)
    if (stripped.includes('%')) {
      try {
        push(decodeURIComponent(stripped))
      } catch {
        // Ignore malformed percent-encoding.
      }
    }
  }
  // Try the unmodified path first so filenames like `[id].md` or `(auth)/notes.md` resolve.
  pushExpandedAndDecoded(rawInput)
  const unwrapped = stripWrappingPunctuation(rawInput)
  if (unwrapped && unwrapped !== rawInput.trim()) {
    pushExpandedAndDecoded(unwrapped)
  }
  return variants
}

async function findBareFilenamesInRoot(root: string, fileNames: Set<string>): Promise<string | null> {
  if (!fileNames.size) return null
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  const matches: Array<{ fullPath: string; mtimeMs: number }> = []
  let visitedDirs = 0
  const maxDepth = 4
  const maxDirs = 600
  while (queue.length > 0 && visitedDirs < maxDirs) {
    const current = queue.shift()!
    visitedDirs += 1
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isFile() && fileNames.has(entry.name)) {
        const fullPath = path.join(current.dir, entry.name)
        try {
          const info = await stat(fullPath)
          matches.push({ fullPath, mtimeMs: info.mtimeMs })
        } catch {
          // Ignore unreadable match.
        }
      } else if (entry.isDirectory() && current.depth < maxDepth && !IGNORED_SEARCH_DIRS.has(entry.name)) {
        queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 })
      }
    }
  }
  if (!matches.length) return null
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs || a.fullPath.localeCompare(b.fullPath))
  return matches[0].fullPath
}

function isIgnoredReadableCandidate(filePath: string) {
  const normalized = filePath.replace(/\\/g, '/')
  if (normalized.includes('/node_modules/') || normalized.includes('/.git/')) return true
  const base = path.basename(filePath)
  if (IGNORED_FILE_NAMES.has(base)) return true
  if (BINARY_EXT.test(base)) return true
  return false
}

export function extractTerminalReaderPaths(rawLog: string): string[] {
  const clean = rawLog
    .slice(-32_768)
    .replace(/\x1b\](?:[^\x07\x1b]|\x1b(?!\\))*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1bP[\s\S]*?\x1b\\/g, '')
    .replace(/\x1b\[\d*C/g, ' ')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
  const found: string[] = []
  const seen = new Set<string>()
  const pattern = /(?:file:\/\/\/[^\s"'`<>()[\]]+|(?:~\/|\/|\.\.?\/)?[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*\.(?:md|markdown|mdown|html?|png|jpe?g|gif|webp|ico|bmp|avif))\b/gi
  for (const match of clean.matchAll(pattern)) {
    const candidate = match[0].replace(/[.,;:!?]+$/, '')
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    found.push(candidate)
    if (found.length >= 40) break
  }
  return found
}

async function listGitWorkingTreeCandidates(
  workstreamRoot: string,
  timeoutMs = DEFAULT_GIT_STATUS_TIMEOUT_MS,
): Promise<{ candidates: Array<{ rawPath: string; source: WorkstreamReadableFileSource }>; partial: boolean }> {
  return new Promise((resolve) => {
    let settled = false
    let partial = false
    let skipNextToken = false
    let remainder: Buffer = Buffer.alloc(0)
    const docCandidates: Array<{ rawPath: string; source: WorkstreamReadableFileSource }> = []
    const imageCandidates: Array<{ rawPath: string; source: WorkstreamReadableFileSource }> = []
    const otherCandidates: Array<{ rawPath: string; source: WorkstreamReadableFileSource }> = []
    const seen = new Set<string>()
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const child = spawn(
      'git',
      ['-C', workstreamRoot, 'status', '--porcelain=v1', '-z', '-uall'],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    )

    const consumeToken = (entry: string) => {
      if (skipNextToken) {
        skipNextToken = false
        return
      }
      if (!entry || entry.length < 4) return
      const xy = entry.slice(0, 2)
      const filePath = entry.slice(3)
      if (xy.includes('R') || xy.includes('C')) {
        // With -z, renames/copies emit the new path first followed by the original path.
        skipNextToken = true
      }
      if (xy[0] === 'D' || xy[1] === 'D') return
      if (!filePath || filePath.endsWith('/')) return
      const rawPath = path.resolve(workstreamRoot, filePath)
      if (isIgnoredReadableCandidate(rawPath)) return
      if (seen.has(rawPath)) return
      const source: WorkstreamReadableFileSource = xy === '??' ? 'git_untracked' : 'git_modified'
      if (isDocumentPath(rawPath)) {
        if (docCandidates.length < MAX_GIT_DOC_CANDIDATES) {
          seen.add(rawPath)
          docCandidates.push({ rawPath, source })
        }
      } else if (IMAGE_EXT.test(rawPath)) {
        if (imageCandidates.length < 24) {
          seen.add(rawPath)
          imageCandidates.push({ rawPath, source })
        }
      } else if (otherCandidates.length < MAX_GIT_OTHER_CANDIDATES) {
        seen.add(rawPath)
        otherCandidates.push({ rawPath, source })
      }
    }

    const clearKillTimer = () => {
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
    }

    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (remainder.length > 0 && !partial) {
        consumeToken(remainder.toString('utf8'))
        remainder = Buffer.alloc(0)
      }
      if (!ok && !partial) {
        resolve({ candidates: [], partial: false })
        return
      }
      resolve({
        candidates: [...docCandidates, ...imageCandidates, ...otherCandidates].slice(0, MAX_GIT_DOC_CANDIDATES),
        partial,
      })
    }

    const timeoutTimer = setTimeout(() => {
      partial = true
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      killTimer = setTimeout(() => {
        killTimer = null
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }, 500)
      killTimer.unref?.()
      finish(true)
    }, Math.max(1, timeoutMs))
    timeoutTimer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      const combined = remainder.length ? Buffer.concat([remainder, chunk]) : chunk
      let offset = 0
      while (offset < combined.length) {
        const nul = combined.indexOf(0, offset)
        if (nul === -1) break
        consumeToken(combined.subarray(offset, nul).toString('utf8'))
        offset = nul + 1
      }
      remainder = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0)
    })

    child.once('error', () => {
      clearKillTimer()
      finish(false)
    })
    child.once('close', (code) => {
      clearKillTimer()
      finish(code === 0)
    })
  })
}

async function listAgyDocCandidates(agyBrainRoots: string[]): Promise<Array<{ rawPath: string; source: WorkstreamReadableFileSource }>> {
  const candidates: Array<{ rawPath: string; source: WorkstreamReadableFileSource }> = []
  await Promise.all(agyBrainRoots.map(async (root) => {
    try {
      const entries = await readdir(root, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isFile()) continue
        const name = entry.name
        if (name.startsWith('.')) continue
        if (/\.metadata\.json$/i.test(name) || /\.resolved(?:\.\d+)?$/i.test(name)) continue
        if (!isDocumentPath(name) && !IMAGE_EXT.test(name) && !/\.(?:txt|patch)$/i.test(name)) continue
        candidates.push({ rawPath: path.join(root, name), source: 'agy_doc' })
      }
    } catch {
      // Ignore missing or unreadable brain directories.
    }
  }))
  return candidates
}

export async function listWorkstreamReadableFilesWithMeta(input: {
  workstreamRoot: string
  agyBrainRoot?: string
  agyBrainRoots?: string[]
  transcriptFiles?: Array<{ path: string; evidence: 'touched' | 'inspected'; lastActivityAt?: string }>
  terminalMentions?: Array<{ rawPath: string; cwd: string }>
  limit?: number
  gitStatusTimeoutMs?: number
}): Promise<{ files: WorkstreamReadableFile[]; partial: boolean }> {
  const scopedAgyRoots = input.agyBrainRoots ?? []
  const roots = [input.workstreamRoot, input.agyBrainRoot, ...scopedAgyRoots].filter((root): root is string => Boolean(root))
  const [realWorkstreamRoot, allowedRoots, gitScan, agyCandidates] = await Promise.all([
    realpath(input.workstreamRoot).catch(() => path.resolve(input.workstreamRoot)),
    Promise.all(roots.map(async (root) => realpath(root).catch(() => null))),
    listGitWorkingTreeCandidates(input.workstreamRoot, input.gitStatusTimeoutMs),
    listAgyDocCandidates(scopedAgyRoots),
  ])
  const validRoots = allowedRoots.filter((root): root is string => Boolean(root))
  if (!validRoots.length) return { files: [], partial: gitScan.partial }

  const rawCandidates: Array<{ candidatePath: string; source: WorkstreamReadableFileSource }> = []
  for (const item of agyCandidates) rawCandidates.push({ candidatePath: item.rawPath, source: item.source })
  for (const item of gitScan.candidates) rawCandidates.push({ candidatePath: item.rawPath, source: item.source })
  for (const item of input.transcriptFiles ?? []) {
    if (!item.path) continue
    if (item.evidence === 'inspected' && !isDocumentPath(item.path) && !IMAGE_EXT.test(item.path)) continue
    rawCandidates.push({
      candidatePath: path.resolve(input.workstreamRoot, expandUserPath(item.path)),
      source: item.evidence === 'touched' ? 'agent_written' : 'agent_read',
    })
  }
  for (const mention of input.terminalMentions ?? []) {
    const expanded = expandUserPath(mention.rawPath)
    if (!expanded || expanded.includes('\0')) continue
    rawCandidates.push({
      candidatePath: path.resolve(mention.cwd || input.workstreamRoot, expanded),
      source: 'terminal_mention',
    })
  }

  const dedupedByInput = new Map<string, WorkstreamReadableFileSource>()
  for (const { candidatePath, source } of rawCandidates) {
    if (isIgnoredReadableCandidate(candidatePath)) continue
    const existing = dedupedByInput.get(candidatePath)
    if (!existing || SOURCE_PRIORITY[source] > SOURCE_PRIORITY[existing]) {
      dedupedByInput.set(candidatePath, source)
    }
  }

  const explicitExtraRoots = validRoots.filter((root) => root !== realWorkstreamRoot)
  const sensitiveRoots = await resolveSensitiveRoots()
  const resolvedMap = new Map<string, WorkstreamReadableFile>()
  const entries = [...dedupedByInput.entries()].slice(0, 140)
  for (let start = 0; start < entries.length; start += 24) {
    await Promise.all(entries.slice(start, start + 24).map(async ([candidatePath, source]) => {
      try {
        const resolved = await realpath(candidatePath)
        if (!validRoots.some((root) => within(root, resolved))) return
        if (isIgnoredReadableCandidate(resolved)) return
        if (isSensitiveReadablePath(resolved, explicitExtraRoots, sensitiveRoots)) return
        const info = await stat(resolved)
        const kind = readableFileKind(resolved)
        if (!info.isFile() || info.size <= 0 || info.size > (kind === 'image' ? MAX_IMAGE_BYTES : MAX_TEXT_FILE_BYTES)) return
        const name = path.basename(resolved)
        const displayPath = within(realWorkstreamRoot, resolved)
          ? (path.relative(realWorkstreamRoot, resolved) || name)
          : name
        const next: WorkstreamReadableFile = {
          path: resolved,
          displayPath,
          name,
          kind,
          source,
          size: info.size,
          modifiedAt: info.mtime.toISOString(),
        }
        const existing = resolvedMap.get(resolved)
        if (!existing || SOURCE_PRIORITY[next.source] > SOURCE_PRIORITY[existing.source]) {
          resolvedMap.set(resolved, next)
        }
      } catch {
        // Ignore missing, deleted, or inaccessible paths.
      }
    }))
  }

  const limit = Math.max(1, Math.min(input.limit ?? 24, 60))
  const files = [...resolvedMap.values()]
    .sort((left, right) => (
      Number(right.kind !== 'text') - Number(left.kind !== 'text')
      || right.modifiedAt.localeCompare(left.modifiedAt)
      || SOURCE_PRIORITY[right.source] - SOURCE_PRIORITY[left.source]
      || left.displayPath.localeCompare(right.displayPath)
    ))
    .slice(0, limit)
  return { files, partial: gitScan.partial }
}

export async function listWorkstreamReadableFiles(input: {
  workstreamRoot: string
  agyBrainRoot?: string
  agyBrainRoots?: string[]
  transcriptFiles?: Array<{ path: string; evidence: 'touched' | 'inspected'; lastActivityAt?: string }>
  terminalMentions?: Array<{ rawPath: string; cwd: string }>
  limit?: number
  gitStatusTimeoutMs?: number
}): Promise<WorkstreamReadableFile[]> {
  return (await listWorkstreamReadableFilesWithMeta(input)).files
}

const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.kube'])
const AGENT_HOME_DIR_SEGMENTS = new Set(['.gogoagent', '.claude', '.codex', '.gemini'])
const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|dist)$/i
const SENSITIVE_FILE_RE = /^(?:\.env(?:\..+)?|\.envrc|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.vault-token|credentials\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?:\.pub)?|hosts\.json|sidecar(?:-\d+)?\.token)$/i
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|p8)$/i

interface SensitiveRoots {
  authTokenFiles: string[]
  gogoagentDirs: string[]
}

async function resolveSensitiveRoots(): Promise<SensitiveRoots> {
  const authTokenFiles: string[] = []
  if (process.env.GOGOAGENT_AUTH_TOKEN_FILE) {
    const resolved = path.resolve(process.env.GOGOAGENT_AUTH_TOKEN_FILE)
    authTokenFiles.push(resolved)
    const real = await realpath(resolved).catch(() => null)
    if (real && real !== resolved) authTokenFiles.push(real)
  }
  const gogoagentRaw = path.resolve(os.homedir(), '.gogoagent')
  const gogoagentDirs = [gogoagentRaw]
  const gogoagentReal = await realpath(gogoagentRaw).catch(() => null)
  if (gogoagentReal && gogoagentReal !== gogoagentRaw) gogoagentDirs.push(gogoagentReal)
  return { authTokenFiles, gogoagentDirs }
}

function isSensitiveReadablePath(candidate: string, explicitExtraRoots: string[], sensitiveRoots: SensitiveRoots): boolean {
  const resolvedCandidate = path.resolve(candidate)
  if (sensitiveRoots.authTokenFiles.some((tokenFile) => resolvedCandidate === tokenFile)) return true

  const insideAllowedExtra = explicitExtraRoots.some((root) => within(root, resolvedCandidate))
  if (sensitiveRoots.gogoagentDirs.some((dir) => within(dir, resolvedCandidate)) && !insideAllowedExtra) {
    return true
  }

  const parts = resolvedCandidate.split(path.sep).filter(Boolean)
  const lowerParts = parts.map((segment) => segment.toLowerCase())
  const base = parts[parts.length - 1] ?? ''
  const lowerBase = base.toLowerCase()
  if (lowerParts.some((segment) => SENSITIVE_DIR_SEGMENTS.has(segment))) return true
  if (!insideAllowedExtra && lowerParts.some((segment) => AGENT_HOME_DIR_SEGMENTS.has(segment))) return true
  if (lowerParts.length >= 2 && lowerParts[lowerParts.length - 2] === '.git' && lowerBase === 'config') return true
  if (SENSITIVE_FILE_RE.test(base) && !SAFE_ENV_TEMPLATE_RE.test(base)) return true
  if (SENSITIVE_EXT_RE.test(base)) return true
  return false
}

export async function readWorkstreamFileRaw(input: {
  selectedPath: string
  workstreamRoot: string
  terminalCwd?: string
  agyBrainRoot?: string
  agyBrainRoots?: string[]
}): Promise<WorkstreamRawReaderFile> {
  const selected = input.selectedPath.trim()
  if (!selected || selected.length > 4096 || selected.includes('\0')) throw new Error('Choose a file path to read.')
  const variants = pathLookupVariants(selected)
  const extraRootsRaw = [input.agyBrainRoot, ...(input.agyBrainRoots ?? [])].filter((root): root is string => Boolean(root))
  const explicitExtraRoots = (await Promise.all(extraRootsRaw.map(async (root) => realpath(root).catch(() => null))))
    .filter((root): root is string => Boolean(root))
  const workstreamRealRoot = await realpath(input.workstreamRoot).catch(() => null)
  const allowedRoots = [...(workstreamRealRoot ? [workstreamRealRoot] : []), ...explicitExtraRoots]
  const isAllowed = (candidate: string) => allowedRoots.some((root) => within(root, candidate))
  const baseDirs = [...new Set([
    input.terminalCwd,
    input.workstreamRoot,
    ...(input.agyBrainRoots ?? []),
    input.agyBrainRoot,
  ].filter((dir): dir is string => Boolean(dir)))]

  let resolved: string | null = null
  let foundOutside = false
  for (const variant of variants) {
    if (path.isAbsolute(variant)) {
      const candidate = await realpath(variant).catch(() => null)
      if (candidate) {
        if (isAllowed(candidate)) { resolved = candidate; break }
        foundOutside = true
      }
      continue
    }
    for (const baseDir of baseDirs) {
      const candidate = await realpath(path.resolve(baseDir, variant)).catch(() => null)
      if (!candidate) continue
      if (isAllowed(candidate)) { resolved = candidate; break }
      foundOutside = true
    }
    if (resolved) break
  }
  if (!resolved) {
    const bareVariants = new Set(variants.filter((variant) => !path.isAbsolute(variant) && !variant.includes('/') && !variant.includes('\\')))
    const found = await findBareFilenamesInRoot(input.workstreamRoot, bareVariants)
    if (found) {
      const candidate = await realpath(found).catch(() => null)
      if (candidate) {
        if (isAllowed(candidate)) resolved = candidate
        else foundOutside = true
      }
    }
  }
  if (!resolved) {
    throw new Error(foundOutside
      ? 'This file is outside the workstream and its agent documents.'
      : 'File not found. Check the path.')
  }
  const sensitiveRoots = await resolveSensitiveRoots()
  if (isSensitiveReadablePath(resolved, explicitExtraRoots, sensitiveRoots)) {
    throw new Error('This file is protected and cannot be opened in the reader.')
  }
  const kind = readableFileKind(resolved)
  const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_TEXT_FILE_BYTES
  const handle = await open(
    resolved,
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
  )
  let info
  let bytes: Buffer
  try {
    info = await handle.stat()
    if (!info.isFile()) throw new Error('The selected path is not a file.')
    if (info.size > limit) throw new Error(kind === 'image'
      ? 'This image is too large to preview (12 MB limit).'
      : 'This text file is too large to read here (2 MB limit).')
    const buffer = Buffer.allocUnsafe(info.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== info.size) throw new Error('This file changed while opening. Try again.')
    bytes = buffer.subarray(0, offset)
  } finally {
    await handle.close()
  }
  const metadata = { path: resolved, size: bytes.length, modifiedAt: info.mtime.toISOString() }
  if (kind === 'image') {
    return { ...metadata, kind, mimeType: imageMimeType(bytes), bytes }
  }
  if (bytes.includes(0)) throw new Error('This file appears to be binary.')
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error('This file is not UTF-8 text.')
  }
  return { ...metadata, kind, content }
}

export async function readWorkstreamFile(input: {
  selectedPath: string
  workstreamRoot: string
  terminalCwd?: string
  agyBrainRoot?: string
  agyBrainRoots?: string[]
}): Promise<WorkstreamReaderFile> {
  const file = await readWorkstreamFileRaw(input)
  if (file.kind === 'image') {
    const { bytes, ...metadata } = file
    return { ...metadata, base64: bytes.toString('base64') }
  }
  return file
}
