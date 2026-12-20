import { spawn } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  WorkstreamFileSearchResponse,
  WorkstreamFileSearchResult,
  WorkstreamImageFile,
  WorkstreamReadableFile,
  WorkstreamReadableFileSource,
  WorkstreamReaderFile,
  WorkstreamTextFile,
} from '@gogoagent/shared'

export type WorkstreamRawReaderFile =
  | WorkstreamTextFile
  | (Omit<WorkstreamImageFile, 'base64'> & { bytes: Buffer })

const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024
const MAX_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_GIT_DOC_CANDIDATES = 80
const MAX_GIT_IMAGE_CANDIDATES = 160
const MAX_GIT_OTHER_CANDIDATES = 80
const MAX_STAT_CANDIDATES = 240
const DEFAULT_GIT_STATUS_TIMEOUT_MS = 2500
const MARKDOWN_EXT = /\.(?:md|markdown|mdown)$/i
const HTML_EXT = /\.(?:html?)$/i
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|ico|bmp|avif)$/i
const BINARY_EXT = /\.(?:svgz|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|wasm|node|so|dylib|dll|exe|bin|dmg|pkg|deb|rpm|ttf|otf|woff2?|eot|mp3|mp4|mov|avi|mkv|wav|flac|ogg|pyc|pyo|class|o|a|sqlite|db)$/i
const IGNORED_FILE_NAMES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'Cargo.lock', 'composer.lock'])
const SOURCE_PRIORITY: Record<WorkstreamReadableFileSource, number> = {
  agy_doc: 6,
  saved: 5,
  git_untracked: 4,
  git_modified: 3,
  agent_written: 2,
  terminal_mention: 1,
  agent_read: 0,
  indexed: -1,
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
    let priorityOverflow = false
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
        } else {
          priorityOverflow = true
        }
      } else if (IMAGE_EXT.test(rawPath)) {
        if (imageCandidates.length < MAX_GIT_IMAGE_CANDIDATES) {
          seen.add(rawPath)
          imageCandidates.push({ rawPath, source })
        } else {
          priorityOverflow = true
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
      const otherRoom = Math.max(0, MAX_STAT_CANDIDATES - docCandidates.length - imageCandidates.length)
      resolve({
        candidates: [...docCandidates, ...imageCandidates, ...otherCandidates.slice(0, otherRoom)],
        partial: partial || priorityOverflow,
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
  const dedupedEntries = [...dedupedByInput.entries()]
  // Prioritize documents and images ahead of plain code files before applying the stat cap.
  dedupedEntries.sort(([leftPath], [rightPath]) => (
    Number(readableFileKind(rightPath) !== 'text') - Number(readableFileKind(leftPath) !== 'text')
  ))
  const entries = dedupedEntries.slice(0, MAX_STAT_CANDIDATES)
  const cappedPriority = dedupedEntries.length > MAX_STAT_CANDIDATES
    && dedupedEntries.slice(MAX_STAT_CANDIDATES).some(([candidatePath]) => readableFileKind(candidatePath) !== 'text')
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
  return { files, partial: gitScan.partial || cappedPriority }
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

// ---------- Lightweight workstream filename index & search ----------

const MAX_INDEXED_FILES = 60_000
const MAX_INDEX_CACHE_ROOTS = 32
const DEFAULT_INDEX_TIMEOUT_MS = 4_000
const INDEX_TTL_MS = 10_000
const INDEX_MISS_REFRESH_MIN_AGE_MS = 1_000

interface IndexedFileEntry {
  absPath: string
  displayPath: string
  displayLower: string
  name: string
  nameLower: string
}

interface WorkstreamFileIndexCacheEntry {
  builtAt: number
  rootMtimeMs: number
  gitStamp: string
  isGitRepo: boolean
  partial: boolean
  entries: IndexedFileEntry[]
}

const workstreamFileIndexCache = new Map<string, WorkstreamFileIndexCacheEntry>()
const workstreamFileIndexInFlight = new Map<string, Promise<WorkstreamFileIndexCacheEntry>>()

export function clearWorkstreamFileIndexCache(workstreamRoot?: string) {
  if (!workstreamRoot) {
    workstreamFileIndexCache.clear()
    workstreamFileIndexInFlight.clear()
    return
  }
  const resolved = path.resolve(workstreamRoot)
  workstreamFileIndexCache.delete(resolved)
  workstreamFileIndexInFlight.delete(resolved)
}

function normalizePosixPath(value: string): string {
  return value.replace(/\\/g, '/')
}

function isIndexableRelativePath(relPosix: string): boolean {
  if (!relPosix || relPosix.includes('\0')) return false
  const segments = relPosix.split('/').filter(Boolean)
  if (!segments.length) return false
  const lowerSegments = segments.map((segment) => segment.toLowerCase())
  if (lowerSegments.some((segment) => SENSITIVE_DIR_SEGMENTS.has(segment))) return false
  if (lowerSegments.includes('.git')) return false
  const base = segments[segments.length - 1] ?? ''
  if (!base || IGNORED_FILE_NAMES.has(base)) return false
  if (BINARY_EXT.test(base)) return false
  if (SENSITIVE_FILE_RE.test(base) && !SAFE_ENV_TEMPLATE_RE.test(base)) return false
  if (SENSITIVE_EXT_RE.test(base)) return false
  return true
}

function makeIndexedEntry(realWorkstreamRoot: string, relPosix: string): IndexedFileEntry {
  const displayPath = normalizePosixPath(relPosix).replace(/^\.\//, '')
  const name = path.posix.basename(displayPath) || displayPath
  return {
    absPath: path.join(realWorkstreamRoot, ...displayPath.split('/')),
    displayPath,
    displayLower: displayPath.toLowerCase(),
    name,
    nameLower: name.toLowerCase(),
  }
}

async function readIndexFreshnessStamp(realWorkstreamRoot: string): Promise<{ rootMtimeMs: number; gitStamp: string }> {
  const [rootStat, gitDirStat, gitIndexStat, gitHeadStat] = await Promise.all([
    stat(realWorkstreamRoot).catch(() => null),
    stat(path.join(realWorkstreamRoot, '.git')).catch(() => null),
    stat(path.join(realWorkstreamRoot, '.git', 'index')).catch(() => null),
    stat(path.join(realWorkstreamRoot, '.git', 'HEAD')).catch(() => null),
  ])
  const rootMtimeMs = rootStat?.mtimeMs ?? 0
  const gitStamp = [
    gitDirStat ? `${gitDirStat.mtimeMs}:${gitDirStat.size}` : '',
    gitIndexStat ? `${gitIndexStat.mtimeMs}:${gitIndexStat.size}` : '',
    gitHeadStat ? `${gitHeadStat.mtimeMs}:${gitHeadStat.size}` : '',
  ].join('|')
  return { rootMtimeMs, gitStamp }
}

function streamGitLsFilesIndex(
  realWorkstreamRoot: string,
  timeoutMs: number,
  maxFiles: number,
): Promise<{ ok: boolean; entries: IndexedFileEntry[]; partial: boolean }> {
  return new Promise((resolve) => {
    const entries: IndexedFileEntry[] = []
    let partial = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | null = null
    let trailing = ''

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
      if (!ok && partial) {
        // Keep killTimer armed until child closes so a SIGTERM-ignoring child is still SIGKILLed.
      }
      resolve({ ok, entries, partial })
    }

    const child = spawn('git', ['-C', realWorkstreamRoot, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })

    const terminateChild = () => {
      partial = true
      try { child.kill('SIGTERM') } catch { /* already exited */ }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = null
          try { child.kill('SIGKILL') } catch { /* already exited */ }
        }, 500)
        killTimer.unref()
      }
      finish(true)
    }

    const timeoutTimer = setTimeout(terminateChild, Math.max(200, timeoutMs))
    timeoutTimer.unref()

    const ingestRel = (rawRel: string) => {
      const relPosix = normalizePosixPath(rawRel)
      if (!isIndexableRelativePath(relPosix)) return
      if (entries.length >= maxFiles) {
        terminateChild()
        return
      }
      entries.push(makeIndexedEntry(realWorkstreamRoot, relPosix))
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      const text = trailing + chunk.toString('utf8')
      const parts = text.split('\0')
      trailing = parts.pop() ?? ''
      for (const part of parts) {
        if (settled) break
        if (part) ingestRel(part)
      }
    })

    child.once('error', () => {
      clearKillTimer()
      finish(false)
    })

    child.once('close', (code) => {
      clearKillTimer()
      if (!settled && trailing) ingestRel(trailing)
      finish(code === 0)
    })
  })
}

async function walkWorkstreamIndexFallback(
  realWorkstreamRoot: string,
  timeoutMs: number,
  maxFiles: number,
): Promise<{ entries: IndexedFileEntry[]; partial: boolean }> {
  const entries: IndexedFileEntry[] = []
  let partial = false
  const deadline = Date.now() + Math.max(200, timeoutMs)
  const queue: Array<{ absDir: string; relPrefix: string }> = [{ absDir: realWorkstreamRoot, relPrefix: '' }]
  let head = 0

  while (head < queue.length) {
    if (Date.now() >= deadline || entries.length >= maxFiles) {
      partial = true
      break
    }
    const { absDir, relPrefix } = queue[head++]
    let dirEntries
    try {
      dirEntries = await readdir(absDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of dirEntries) {
      if (Date.now() >= deadline || entries.length >= maxFiles) {
        partial = true
        break
      }
      const name = entry.name
      if (!name || name === '.' || name === '..') continue
      const lowerName = name.toLowerCase()
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name
      if (entry.isDirectory()) {
        if (IGNORED_SEARCH_DIRS.has(name) || SENSITIVE_DIR_SEGMENTS.has(lowerName) || AGENT_HOME_DIR_SEGMENTS.has(lowerName)) {
          continue
        }
        queue.push({ absDir: path.join(absDir, name), relPrefix: relPosix })
        continue
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue
      if (!isIndexableRelativePath(relPosix)) continue
      entries.push(makeIndexedEntry(realWorkstreamRoot, relPosix))
    }
  }

  return { entries, partial }
}

async function buildWorkstreamFileIndex(
  realWorkstreamRoot: string,
  options: { timeoutMs?: number; maxFiles?: number } = {},
): Promise<WorkstreamFileIndexCacheEntry> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS
  const maxFiles = options.maxFiles ?? MAX_INDEXED_FILES
  const stamp = await readIndexFreshnessStamp(realWorkstreamRoot)
  const gitResult = await streamGitLsFilesIndex(realWorkstreamRoot, timeoutMs, maxFiles)
  let entries: IndexedFileEntry[]
  let partial: boolean
  if (gitResult.ok) {
    entries = gitResult.entries
    partial = gitResult.partial
  } else {
    const walkResult = await walkWorkstreamIndexFallback(realWorkstreamRoot, timeoutMs, maxFiles)
    entries = walkResult.entries
    partial = walkResult.partial
  }
  const built: WorkstreamFileIndexCacheEntry = {
    builtAt: Date.now(),
    rootMtimeMs: stamp.rootMtimeMs,
    gitStamp: stamp.gitStamp,
    isGitRepo: gitResult.ok,
    partial,
    entries,
  }
  if (workstreamFileIndexCache.has(realWorkstreamRoot)) {
    workstreamFileIndexCache.delete(realWorkstreamRoot)
  }
  workstreamFileIndexCache.set(realWorkstreamRoot, built)
  if (workstreamFileIndexCache.size > MAX_INDEX_CACHE_ROOTS) {
    const oldest = workstreamFileIndexCache.keys().next().value
    if (oldest) workstreamFileIndexCache.delete(oldest)
  }
  return built
}

async function getOrBuildWorkstreamFileIndex(
  realWorkstreamRoot: string,
  options: { forceRefresh?: boolean; timeoutMs?: number; maxFiles?: number } = {},
): Promise<WorkstreamFileIndexCacheEntry> {
  if (!options.forceRefresh) {
    const cached = workstreamFileIndexCache.get(realWorkstreamRoot)
    if (cached && Date.now() - cached.builtAt <= INDEX_TTL_MS) {
      const stamp = await readIndexFreshnessStamp(realWorkstreamRoot)
      if (stamp.rootMtimeMs === cached.rootMtimeMs && stamp.gitStamp === cached.gitStamp) {
        return cached
      }
    }
  }
  const existingInFlight = workstreamFileIndexInFlight.get(realWorkstreamRoot)
  if (existingInFlight) return existingInFlight
  const task = buildWorkstreamFileIndex(realWorkstreamRoot, options).finally(() => {
    if (workstreamFileIndexInFlight.get(realWorkstreamRoot) === task) {
      workstreamFileIndexInFlight.delete(realWorkstreamRoot)
    }
  })
  workstreamFileIndexInFlight.set(realWorkstreamRoot, task)
  return task
}

export function scoreFileSearchMatch(query: string, name: string, displayPath: string): number {
  const normalizedQuery = normalizePosixPath(query.trim().toLowerCase()).replace(/^\.\//, '')
  if (!normalizedQuery) return 0
  const nameLower = name.toLowerCase()
  const displayLower = normalizePosixPath(displayPath.toLowerCase())
  const terms = normalizedQuery.split(/\s+/).filter(Boolean)
  if (!terms.length) return 0
  for (const term of terms) {
    if (!displayLower.includes(term) && !nameLower.includes(term)) return 0
  }
  if (nameLower === normalizedQuery || displayLower === normalizedQuery) return 600
  const stem = nameLower.replace(/\.[^.]+$/, '')
  if (stem && stem === normalizedQuery) return 520
  if (nameLower.startsWith(normalizedQuery)) return 440
  if (displayLower.endsWith(`/${normalizedQuery}`)) return 380
  if (terms.every((term) => nameLower.includes(term))) return 320
  if (displayLower.startsWith(normalizedQuery)) return 240
  if (displayLower.includes(normalizedQuery)) return 180
  return 120
}

export async function searchWorkstreamFiles(input: {
  workstreamRoot: string
  query: string
  agyBrainRoot?: string
  agyBrainRoots?: string[]
  transcriptFiles?: Array<{ path: string; evidence: 'touched' | 'inspected'; lastActivityAt?: string }>
  terminalMentions?: Array<{ rawPath: string; cwd: string }>
  savedPaths?: string[]
  limit?: number
  indexTimeoutMs?: number
  maxIndexedFiles?: number
}): Promise<WorkstreamFileSearchResponse> {
  const query = input.query.trim()
  const limit = Math.max(1, Math.min(input.limit ?? 30, 60))
  if (!query) return { query: '', files: [] }

  const scopedAgyRoots = input.agyBrainRoots ?? []
  const roots = [input.workstreamRoot, input.agyBrainRoot, ...scopedAgyRoots].filter((root): root is string => Boolean(root))
  const [realWorkstreamRoot, allowedRoots, agyCandidates, sensitiveRoots] = await Promise.all([
    realpath(input.workstreamRoot).catch(() => path.resolve(input.workstreamRoot)),
    Promise.all(roots.map(async (root) => realpath(root).catch(() => null))),
    listAgyDocCandidates(scopedAgyRoots),
    resolveSensitiveRoots(),
  ])
  const validRoots = allowedRoots.filter((root): root is string => Boolean(root))
  if (!validRoots.length) return { query, files: [] }
  const explicitExtraRoots = validRoots.filter((root) => root !== realWorkstreamRoot)

  // Canonicalize saved reading-list paths so we can include & prioritize them even after restarts.
  const savedRealPaths = new Set<string>()
  const extraRawCandidates = new Map<string, { candidatePath: string; displayPath: string; name: string; source: WorkstreamReadableFileSource; saved?: boolean }>()

  const registerExtraCandidate = (candidatePath: string, source: WorkstreamReadableFileSource, saved = false) => {
    const resolvedInput = path.resolve(candidatePath)
    const displayPath = within(realWorkstreamRoot, resolvedInput)
      ? normalizePosixPath(path.relative(realWorkstreamRoot, resolvedInput) || path.basename(resolvedInput))
      : path.basename(resolvedInput)
    const name = path.basename(resolvedInput)
    const existing = extraRawCandidates.get(resolvedInput)
    if (!existing) {
      extraRawCandidates.set(resolvedInput, { candidatePath: resolvedInput, displayPath, name, source, saved })
    } else {
      if (saved) existing.saved = true
      if (SOURCE_PRIORITY[source] > SOURCE_PRIORITY[existing.source]) existing.source = source
    }
  }

  for (const rawSaved of input.savedPaths ?? []) {
    const expanded = expandUserPath(rawSaved)
    if (!expanded || expanded.includes('\0')) continue
    const abs = path.isAbsolute(expanded) ? expanded : path.resolve(realWorkstreamRoot, expanded)
    const real = await realpath(abs).catch(() => null)
    if (real) {
      savedRealPaths.add(real)
      registerExtraCandidate(real, 'saved', true)
    }
  }
  for (const item of agyCandidates) registerExtraCandidate(item.rawPath, item.source)
  for (const item of input.transcriptFiles ?? []) {
    if (!item.path) continue
    if (item.evidence === 'inspected' && !isDocumentPath(item.path) && !IMAGE_EXT.test(item.path)) continue
    registerExtraCandidate(
      path.resolve(realWorkstreamRoot, expandUserPath(item.path)),
      item.evidence === 'touched' ? 'agent_written' : 'agent_read',
    )
  }
  for (const mention of input.terminalMentions ?? []) {
    const expanded = expandUserPath(mention.rawPath)
    if (!expanded || expanded.includes('\0')) continue
    registerExtraCandidate(path.resolve(mention.cwd || realWorkstreamRoot, expanded), 'terminal_mention')
  }

  let index = await getOrBuildWorkstreamFileIndex(realWorkstreamRoot, {
    timeoutMs: input.indexTimeoutMs,
    maxFiles: input.maxIndexedFiles,
  })

  const collectMatches = (targetIndex: WorkstreamFileIndexCacheEntry) => {
    const byInputPath = new Map<string, {
      candidatePath: string
      displayPath: string
      name: string
      source: WorkstreamReadableFileSource
      saved: boolean
      score: number
    }>()

    for (const entry of targetIndex.entries) {
      const score = scoreFileSearchMatch(query, entry.name, entry.displayPath)
      if (score <= 0) continue
      const saved = savedRealPaths.has(entry.absPath)
      byInputPath.set(entry.absPath, {
        candidatePath: entry.absPath,
        displayPath: entry.displayPath,
        name: entry.name,
        source: saved ? 'saved' : 'indexed',
        saved,
        score,
      })
    }

    for (const extra of extraRawCandidates.values()) {
      const score = scoreFileSearchMatch(query, extra.name, extra.displayPath)
      if (score <= 0) continue
      const existing = byInputPath.get(extra.candidatePath)
      if (!existing) {
        byInputPath.set(extra.candidatePath, {
          candidatePath: extra.candidatePath,
          displayPath: extra.displayPath,
          name: extra.name,
          source: extra.source,
          saved: Boolean(extra.saved || savedRealPaths.has(extra.candidatePath)),
          score,
        })
      } else {
        existing.saved = existing.saved || Boolean(extra.saved)
        if (SOURCE_PRIORITY[extra.source] > SOURCE_PRIORITY[existing.source]) {
          existing.source = extra.source
        }
        if (score > existing.score) existing.score = score
      }
    }

    return [...byInputPath.values()].sort((a, b) => (
      b.score - a.score
      || Number(b.saved) - Number(a.saved)
      || SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source]
      || a.displayPath.length - b.displayPath.length
      || a.displayPath.localeCompare(b.displayPath)
    ))
  }

function streamTargetedGitSearch(
  realWorkstreamRoot: string,
  rawQuery: string,
  timeoutMs = 1500,
  maxMatches = 120,
): Promise<IndexedFileEntry[]> {
  const normalized = normalizePosixPath(rawQuery.trim()).replace(/^\.\//, '')
  if (!normalized || normalized.includes('\0') || normalized.startsWith('-')) return Promise.resolve([])
  const escaped = normalized.replace(/[\\*?[\]]/g, (ch) => `\\${ch}`)
  const pathspec = `:(icase)*${escaped}*`
  return new Promise((resolve) => {
    const entries: IndexedFileEntry[] = []
    let settled = false
    let trailing = ''
    let killTimer: ReturnType<typeof setTimeout> | null = null
    const clearKillTimer = () => {
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
    }
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      resolve(entries)
    }
    const child = spawn('git', ['-C', realWorkstreamRoot, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', pathspec], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    const terminate = () => {
      try { child.kill('SIGTERM') } catch { /* exited */ }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killTimer = null
          try { child.kill('SIGKILL') } catch { /* exited */ }
        }, 500)
        killTimer.unref()
      }
      finish()
    }
    const timeoutTimer = setTimeout(terminate, Math.max(200, timeoutMs))
    timeoutTimer.unref()
    const ingest = (rawRel: string) => {
      const relPosix = normalizePosixPath(rawRel)
      if (!isIndexableRelativePath(relPosix)) return
      if (entries.length >= maxMatches) {
        terminate()
        return
      }
      entries.push(makeIndexedEntry(realWorkstreamRoot, relPosix))
    }
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      const text = trailing + chunk.toString('utf8')
      const parts = text.split('\0')
      trailing = parts.pop() ?? ''
      for (const part of parts) {
        if (settled) break
        if (part) ingest(part)
      }
    })
    child.once('error', () => { clearKillTimer(); finish() })
    child.once('close', () => {
      clearKillTimer()
      if (!settled && trailing) ingest(trailing)
      finish()
    })
  })
}

  let rankedCandidates = collectMatches(index)
  // If a cached index had zero matches and may predate a nested file creation or rename,
  // refresh once on demand (immediately for modest repos; throttled for huge repos).
  const missRefreshCooldownMs = index.partial || index.entries.length >= 5_000
    ? INDEX_MISS_REFRESH_MIN_AGE_MS
    : 0
  if (rankedCandidates.length === 0 && Date.now() - index.builtAt >= missRefreshCooldownMs) {
    index = await getOrBuildWorkstreamFileIndex(realWorkstreamRoot, {
      forceRefresh: true,
      timeoutMs: input.indexTimeoutMs,
      maxFiles: input.maxIndexedFiles,
    })
    rankedCandidates = collectMatches(index)
  }

  // When a large directory caused a partial index, probe targeted git ls-files matches
  // (respecting .gitignore) in Git repos, or direct relative paths in non-Git folders,
  // so committed or nested files pushed past the index cap still appear with identical discovery rules.
  if (index.partial) {
    const normalizedQueryPath = normalizePosixPath(query).replace(/^\.\//, '')
    const fallbackEntries: IndexedFileEntry[] = []
    if (index.isGitRepo) {
      const gitTargeted = await streamTargetedGitSearch(realWorkstreamRoot, query)
      fallbackEntries.push(...gitTargeted)
    } else if (normalizedQueryPath && !normalizedQueryPath.includes('\0') && !path.isAbsolute(normalizedQueryPath)) {
      const directAbs = path.resolve(realWorkstreamRoot, normalizedQueryPath)
      if (within(realWorkstreamRoot, directAbs)) {
        fallbackEntries.push(makeIndexedEntry(realWorkstreamRoot, path.relative(realWorkstreamRoot, directAbs)))
      }
    }
    if (fallbackEntries.length) {
      const seenPaths = new Set(rankedCandidates.map((entry) => entry.candidatePath))
      for (const entry of fallbackEntries) {
        if (seenPaths.has(entry.absPath)) continue
        const score = scoreFileSearchMatch(query, entry.name, entry.displayPath)
        if (score <= 0) continue
        seenPaths.add(entry.absPath)
        const saved = savedRealPaths.has(entry.absPath)
        rankedCandidates.push({
          candidatePath: entry.absPath,
          displayPath: entry.displayPath,
          name: entry.name,
          source: saved ? 'saved' : 'indexed',
          saved,
          score,
        })
      }
      rankedCandidates.sort((a, b) => (
        b.score - a.score
        || Number(b.saved) - Number(a.saved)
        || SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source]
        || a.displayPath.length - b.displayPath.length
        || a.displayPath.localeCompare(b.displayPath)
      ))
    }
  }

  // Validate matched candidates in batches through Reader's realpath, root scope,
  // sensitive-file, and size checks, continuing past skipped/empty files up to a safe cap.
  const MAX_SEARCH_STAT_ATTEMPTS = 1_000
  const maxStatCandidates = Math.min(rankedCandidates.length, Math.max(limit * 4, MAX_SEARCH_STAT_ATTEMPTS))
  const resolvedByRealPath = new Map<string, { file: WorkstreamFileSearchResult; score: number }>()
  let minResolvedScore = Number.POSITIVE_INFINITY
  let statTruncated = false

  for (let start = 0; start < maxStatCandidates; start += 24) {
    const batch = rankedCandidates.slice(start, Math.min(start + 24, maxStatCandidates))
    if (
      resolvedByRealPath.size >= limit
      && batch[0]
      && batch[0].score < minResolvedScore
    ) {
      break
    }
    await Promise.all(batch.map(async (candidate) => {
      try {
        const resolved = await realpath(candidate.candidatePath)
        if (!validRoots.some((root) => within(root, resolved))) return
        const isSaved = candidate.saved || savedRealPaths.has(resolved)
        if (!isSaved && isIgnoredReadableCandidate(resolved)) return
        if (BINARY_EXT.test(resolved)) return
        if (isSensitiveReadablePath(resolved, explicitExtraRoots, sensitiveRoots)) return
        const info = await stat(resolved)
        const kind = readableFileKind(resolved)
        if (!info.isFile() || info.size <= 0 || info.size > (kind === 'image' ? MAX_IMAGE_BYTES : MAX_TEXT_FILE_BYTES)) return
        const name = path.basename(resolved)
        const displayPath = within(realWorkstreamRoot, resolved)
          ? normalizePosixPath(path.relative(realWorkstreamRoot, resolved) || name)
          : name
        const score = Math.max(candidate.score, scoreFileSearchMatch(query, name, displayPath))
        const result: WorkstreamFileSearchResult = {
          path: resolved,
          displayPath,
          name,
          kind,
          source: isSaved && candidate.source === 'indexed' ? 'saved' : candidate.source,
          size: info.size,
          modifiedAt: info.mtime.toISOString(),
          ...(isSaved ? { saved: true } : {}),
        }
        const existing = resolvedByRealPath.get(resolved)
        if (!existing) {
          resolvedByRealPath.set(resolved, { file: result, score })
          if (score < minResolvedScore) minResolvedScore = score
        } else {
          const mergedSaved = Boolean(existing.file.saved || result.saved)
          const betterSource = SOURCE_PRIORITY[result.source] > SOURCE_PRIORITY[existing.file.source]
            ? result.source
            : existing.file.source
          resolvedByRealPath.set(resolved, {
            file: {
              ...existing.file,
              source: betterSource,
              ...(mergedSaved ? { saved: true } : {}),
            },
            score: Math.max(existing.score, score),
          })
        }
      } catch {
        // Ignore deleted, renamed-away, or inaccessible paths immediately.
      }
    }))
    if (start + 24 >= maxStatCandidates && rankedCandidates.length > maxStatCandidates && resolvedByRealPath.size < limit) {
      statTruncated = true
    }
  }

  const files = [...resolvedByRealPath.values()]
    .sort((left, right) => (
      right.score - left.score
      || Number(Boolean(right.file.saved)) - Number(Boolean(left.file.saved))
      || Number(right.file.source !== 'indexed') - Number(left.file.source !== 'indexed')
      || right.file.modifiedAt.localeCompare(left.file.modifiedAt)
      || left.file.displayPath.length - right.file.displayPath.length
      || left.file.displayPath.localeCompare(right.file.displayPath)
    ))
    .slice(0, limit)
    .map((entry) => entry.file)

  return (index.partial || statTruncated) ? { query, files, partial: true } : { query, files }
}
