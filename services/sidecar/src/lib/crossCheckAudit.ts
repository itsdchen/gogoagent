import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, open, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  AgentHarnessKind,
  CrossCheckDecisionCard,
  CrossCheckDecisionOption,
  CrossCheckDossierPreview,
  CrossCheckFindingsReport,
  Project,
  SessionRecord,
  WorkstreamAgentUsageEntry,
  WorkstreamDocument,
} from '@gogoagent/shared'
import type { TranscriptParseResult } from './parseTranscript.js'

const execFileAsync = promisify(execFile)

const ALL_HARNESSES: readonly AgentHarnessKind[] = ['claude', 'codex', 'agy']

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.turbo',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  'vendor',
  'coverage',
])

const EXT_TO_LANG: Record<string, string> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.cts': 'TypeScript',
  '.mts': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.py': 'Python',
  '.rs': 'Rust',
  '.go': 'Go',
  '.cc': 'C/C++',
  '.cpp': 'C/C++',
  '.cxx': 'C/C++',
  '.c': 'C/C++',
  '.h': 'C/C++',
  '.hpp': 'C/C++',
  '.sh': 'Shell',
  '.sql': 'SQL',
}

const MANIFEST_NAMES = new Set([
  'package.json',
  'Cargo.toml',
  'go.mod',
  'CMakeLists.txt',
  'pyproject.toml',
  'requirements.txt',
  'setup.py',
  'Makefile',
  'Dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
])

const ENTRYPOINT_RE = /^(?:start\.sh|remote_start\.sh|main\.[a-z]+|index\.[a-z]+|server\.[a-z]+|app\.[a-z]+|cli\.[a-z]+)$/i
const SHADOW_OR_LEGACY_RE = /(?:^|[_.-])(?:v[234]|legacy|old|deprecated|shadow|backup|shim|compat|migration)(?:$|[_.-])/i
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:_test|\.(?:test|spec))\.[a-z0-9]+$/i

const SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|Bearer\s+[A-Za-z0-9._-]{20,})\b/g

function scrubLine(raw: string, maxLen = 180): string {
  const cleaned = raw.replace(SECRET_RE, '[REDACTED]').replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, maxLen - 1).trim()}…`
}

export function harnessDisplayName(kind: AgentHarnessKind): string {
  if (kind === 'claude') return 'Claude'
  if (kind === 'codex') return 'Codex'
  return 'AGY'
}

export function inferSessionHarnessKind(session: SessionRecord): AgentHarnessKind | null {
  if (session.agentKind === 'claude' || session.agentKind === 'codex' || session.agentKind === 'agy') {
    return session.agentKind
  }
  if (session.agentKind === 'shell') return null
  const lowerTitle = session.title.toLowerCase()
  const lowerPath = session.transcriptPath.toLowerCase()
  if (lowerTitle.startsWith('claude terminal')) return 'claude'
  if (lowerTitle.startsWith('codex terminal')) return 'codex'
  if (lowerTitle.startsWith('antigravity terminal') || lowerTitle.startsWith('agy terminal')) return 'agy'
  if (lowerPath.includes('/.claude/') || lowerPath.includes('\\.claude\\')) return 'claude'
  if (lowerPath.includes('/.codex/') || lowerPath.includes('\\.codex\\')) return 'codex'
  if (lowerPath.includes('antigravity-cli')) return 'agy'
  return null
}

export interface MinimalTerminalUsageInput {
  kind: string
  status: string
  title?: string
  startedAt: string
  lastActivityAt?: string
  endedAt?: string
  userInteracted?: boolean
}

export function isCrossCheckSessionTitle(title: string | undefined): boolean {
  if (!title) return false
  const lower = title.toLowerCase()
  return lower.includes('cross-check')
    || lower.includes('verify (read-only)')
    || lower.includes('cold-eye codebase')
    || lower.startsWith('perform a strict, read-only cold-eye')
}

export function computeWorkstreamAgentUsage(
  sessions: SessionRecord[],
  terminals: MinimalTerminalUsageInput[] = [],
): WorkstreamAgentUsageEntry[] {
  const map = new Map<AgentHarnessKind, WorkstreamAgentUsageEntry>()
  for (const kind of ALL_HARNESSES) {
    map.set(kind, {
      kind,
      sessionCount: 0,
      crossCheckCount: 0,
      messageCount: 0,
      toolCallCount: 0,
      runningTerminalCount: 0,
    })
  }

  for (const session of sessions) {
    const kind = inferSessionHarnessKind(session)
    if (!kind) continue
    const entry = map.get(kind)!
    if (isCrossCheckSessionTitle(session.title)) {
      entry.crossCheckCount = (entry.crossCheckCount ?? 0) + 1
    } else {
      entry.sessionCount += 1
      entry.messageCount += session.messageCount ?? 0
      entry.toolCallCount += session.toolCallCount ?? 0
    }
    if (session.updatedAt && (!entry.lastActiveAt || session.updatedAt.localeCompare(entry.lastActiveAt) > 0)) {
      entry.lastActiveAt = session.updatedAt
    }
  }

  for (const terminal of terminals) {
    if (terminal.kind !== 'claude' && terminal.kind !== 'codex' && terminal.kind !== 'agy') continue
    const entry = map.get(terminal.kind)!
    const isAuditTerm = isCrossCheckSessionTitle(terminal.title)
    if (terminal.status === 'running') {
      entry.runningTerminalCount += 1
    } else if (terminal.userInteracted && !isAuditTerm && entry.sessionCount === 0) {
      // Capture interactive terminal history before transcript discovery catches up.
      entry.sessionCount += 1
    } else if (terminal.userInteracted && isAuditTerm && (entry.crossCheckCount ?? 0) === 0) {
      entry.crossCheckCount = 1
    }
    const ts = terminal.lastActivityAt ?? terminal.endedAt ?? terminal.startedAt
    if (ts && (!entry.lastActiveAt || ts.localeCompare(entry.lastActiveAt) > 0)) {
      entry.lastActiveAt = ts
    }
  }

  return ALL_HARNESSES.map((kind) => map.get(kind)!)
}

export function rankCrossCheckReviewers(usage: WorkstreamAgentUsageEntry[]): {
  recommendedAgents: AgentHarnessKind[]
  primaryBuilder?: AgentHarnessKind
} {
  const byKind = new Map<AgentHarnessKind, WorkstreamAgentUsageEntry>()
  for (const kind of ALL_HARNESSES) {
    byKind.set(kind, usage.find((u) => u.kind === kind) ?? {
      kind,
      sessionCount: 0,
      crossCheckCount: 0,
      messageCount: 0,
      toolCallCount: 0,
      runningTerminalCount: 0,
    })
  }

  const used = [...byKind.values()].filter((u) => u.sessionCount > 0)
  const primaryBuilder = used.length
    ? used.slice().sort((a, b) => (
      (b.sessionCount * 1000 + b.toolCallCount * 2 + b.messageCount)
      - (a.sessionCount * 1000 + a.toolCallCount * 2 + a.messageCount)
      || (b.lastActiveAt ?? '').localeCompare(a.lastActiveAt ?? '')
    ))[0]?.kind
    : undefined

  // Unused ("fresh eyes") harnesses with 0 build sessions come first (untouched ahead of already cross-checked),
  // then least-involved builders.
  const preferredOrder: Record<AgentHarnessKind, number> = { codex: 0, claude: 1, agy: 2 }
  const recommendedAgents = [...ALL_HARNESSES].sort((left, right) => {
    const a = byKind.get(left)!
    const b = byKind.get(right)!
    const aBuilt = a.sessionCount > 0 ? 1 : 0
    const bBuilt = b.sessionCount > 0 ? 1 : 0
    if (aBuilt !== bBuilt) return aBuilt - bBuilt
    const aAudits = a.crossCheckCount ?? 0
    const bAudits = b.crossCheckCount ?? 0
    if (aBuilt === 0 && aAudits !== bAudits) return aAudits - bAudits
    const aWeight = a.sessionCount * 500 + a.toolCallCount * 2 + a.messageCount
    const bWeight = b.sessionCount * 500 + b.toolCallCount * 2 + b.messageCount
    if (aWeight !== bWeight) return aWeight - bWeight
    return preferredOrder[left] - preferredOrder[right]
  })

  return { recommendedAgents, primaryBuilder }
}

export function auditBaseDir(): string {
  return process.env.GOGOAGENT_AUDIT_DIR ?? path.join(os.homedir(), '.gogoagent', 'audits')
}

export function auditDirForWorkstream(workstreamId: string, baseDir = auditBaseDir()): string {
  const slug = workstreamId
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 72) || 'workstream'
  const hash = createHash('sha1').update(workstreamId).digest('hex').slice(0, 8)
  return path.join(baseDir, `${slug}-${hash}`)
}

interface RepoAnatomy {
  repoRoot: string
  scannedFiles: number
  languages: Array<{ language: string; files: number; bytes: number }>
  manifests: string[]
  entrypoints: string[]
  nativeArtifacts: string[]
  ffiAndProcessBridges: string[]
  crossLanguageDuplicateStems: Array<{ stem: string; files: string[] }>
  legacyOrShadowCandidates: string[]
  compromiseHotspots: string[]
  gitBranch?: string
  gitStatusLines: string[]
  recentCommits: string[]
}

async function runGit(repoRoot: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoRoot, ...args], {
      timeout: 2500,
      maxBuffer: 512 * 1024,
    })
    return stdout.trim()
  } catch {
    return ''
  }
}

async function scanRepoAnatomy(repoRoot: string): Promise<RepoAnatomy> {
  const langMap = new Map<string, { files: number; bytes: number }>()
  const manifests: string[] = []
  const entrypoints: string[] = []
  const nativeArtifacts: string[] = []
  const legacyOrShadowCandidates: string[] = []
  const codeFilesToInspect: Array<{ relPath: string; fullPath: string; size: number }> = []
  const stemsByLang = new Map<string, Map<string, string>>()

  let scannedFiles = 0
  const maxFiles = 2600
  const maxDepth = 6

  async function walk(dir: string, depth: number) {
    if (scannedFiles >= maxFiles || depth > maxDepth) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (scannedFiles >= maxFiles) break
      if (ent.name.startsWith('.') && ent.name !== '.agents' && ent.name !== '.claude') {
        if (ent.isDirectory()) continue
      }
      const fullPath = path.join(dir, ent.name)
      const relPath = path.relative(repoRoot, fullPath)

      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name)) await walk(fullPath, depth + 1)
        continue
      }
      if (!ent.isFile()) continue
      scannedFiles += 1

      let size = 0
      try {
        size = (await stat(fullPath)).size
      } catch {
        continue
      }

      if (MANIFEST_NAMES.has(ent.name)) manifests.push(relPath)
      if (depth <= 2 && ENTRYPOINT_RE.test(ent.name)) entrypoints.push(relPath)
      if (/\.(?:so|dylib|dll|node)$/i.test(ent.name)) nativeArtifacts.push(relPath)
      if (SHADOW_OR_LEGACY_RE.test(ent.name) && legacyOrShadowCandidates.length < 24) {
        legacyOrShadowCandidates.push(relPath)
      }

      const ext = path.extname(ent.name).toLowerCase()
      const lang = EXT_TO_LANG[ext]
      if (lang) {
        const cur = langMap.get(lang) ?? { files: 0, bytes: 0 }
        cur.files += 1
        cur.bytes += size
        langMap.set(lang, cur)

        if (!TEST_FILE_RE.test(relPath)) {
          const stem = path.basename(ent.name, ext).toLowerCase()
          if (stem.length >= 4 && !['index', 'main', 'types', 'utils', 'config', 'common'].includes(stem)) {
            const byLang = stemsByLang.get(stem) ?? new Map<string, string>()
            if (!byLang.has(lang)) byLang.set(lang, relPath)
            stemsByLang.set(stem, byLang)
          }
          if (size > 0 && size <= 220_000 && codeFilesToInspect.length < 340) {
            codeFilesToInspect.push({ relPath, fullPath, size })
          }
        }
      }
    }
  }

  if (existsSync(repoRoot)) {
    await walk(repoRoot, 0)
  }

  const ffiAndProcessBridges: string[] = []
  const compromiseHotspots: string[] = []

  const ffiRe = /\b(?:ctypes\.CDLL|cffi\.FFI|pyo3::|#\[\s*pyfunction\s*\]|extern\s+"C"|import\s+"C"|node-pty|dlopen\s*\()/
  const procBridgeRe = /\b(?:child_process|execFile(?:Sync)?\s*\(|spawn(?:Sync)?\s*\(|subprocess\.(?:Popen|run|check_output)|exec\.Command\s*\(|std::process::Command)\b/
  const todoRe = /(?:\/\/|#)\s*\b(?:TODO|FIXME|HACK|XXX)\b\s*:?\s*(.{4,100})/
  const swallowRe = /(?:^\s*except(?:\s+Exception(?:\s+as\s+\w+)?)?\s*:\s*(?:pass|continue|return(?:\s+(?:None|\{\}|\[\]|0|False))?)\s*(?:#.*)?$|\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\/[^\n]*|\/\*.*?\*\/)?\s*\})/
  const suppressRe = /(?:\/\/\s*(?:@ts-ignore|@ts-expect-error|eslint-disable)|#\s*(?:type:\s*ignore|noqa)\b)/

  for (const file of codeFilesToInspect) {
    let content = ''
    try {
      content = await readFile(file.fullPath, 'utf8')
    } catch {
      continue
    }
    const lines = content.split(/\r?\n/)
    let recordedBridgeForFile = false
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const trimmed = line.trim()
      const isCommentLine = trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')
      if (!isCommentLine && !recordedBridgeForFile && (ffiRe.test(line) || procBridgeRe.test(line))) {
        if (ffiAndProcessBridges.length < 24) {
          ffiAndProcessBridges.push(`${file.relPath}:${i + 1} — ${scrubLine(line, 110)}`)
          recordedBridgeForFile = true
        }
      }
      if (compromiseHotspots.length < 26) {
        const tm = line.match(todoRe)
        const nextLine = lines[i + 1]?.trim() ?? ''
        const afterNextLine = lines[i + 2]?.trim() ?? ''
        const isMultilineEmptyCatch =
          !isCommentLine
          && /\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\/.*)?$/.test(trimmed)
          && (nextLine === '}' || ((nextLine === '' || nextLine.startsWith('//') || nextLine.startsWith('/*')) && afterNextLine === '}'))
        if (tm) {
          compromiseHotspots.push(`[TODO] ${file.relPath}:${i + 1} — ${scrubLine(tm[0], 110)}`)
        } else if ((!isCommentLine && swallowRe.test(line)) || isMultilineEmptyCatch) {
          compromiseHotspots.push(`[Silent catch] ${file.relPath}:${i + 1} — ${scrubLine(line, 110)}`)
        } else if (suppressRe.test(line)) {
          compromiseHotspots.push(`[Suppression] ${file.relPath}:${i + 1} — ${scrubLine(line, 110)}`)
        }
      }
    }
  }

  const crossLanguageDuplicateStems: Array<{ stem: string; files: string[] }> = []
  for (const [stem, byLang] of stemsByLang.entries()) {
    if (byLang.size >= 2) {
      crossLanguageDuplicateStems.push({ stem, files: [...byLang.values()] })
    }
  }

  const [gitBranch, statusRaw, logRaw] = await Promise.all([
    runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(repoRoot, ['status', '--short']),
    runGit(repoRoot, ['log', '-n', '10', '--oneline']),
  ])

  const languages = [...langMap.entries()]
    .map(([language, v]) => ({ language, ...v }))
    .sort((a, b) => b.bytes - a.bytes)

  return {
    repoRoot,
    scannedFiles,
    languages,
    manifests: manifests.sort(),
    entrypoints: entrypoints.sort(),
    nativeArtifacts: nativeArtifacts.sort(),
    ffiAndProcessBridges,
    crossLanguageDuplicateStems: crossLanguageDuplicateStems.slice(0, 15),
    legacyOrShadowCandidates,
    compromiseHotspots,
    gitBranch: gitBranch || undefined,
    gitStatusLines: statusRaw ? statusRaw.split(/\r?\n/).slice(0, 30) : [],
    recentCommits: logRaw ? logRaw.split(/\r?\n/).slice(0, 10) : [],
  }
}

const CLAIM_VERB_RE = /\b(?:implemented|added|wired|fixed|updated|completed|built|verified|optimized|faster|speedup|refactored|migrated|passing|passes|resolved)\b/i

function extractRecentWorkstreamClaims(
  project: Project,
  sessionResults: TranscriptParseResult[],
): string[] {
  const sessionIdSet = new Set(project.sessionIds)
  const matching = sessionResults
    .filter((entry) => sessionIdSet.has(entry.session.id))
    .sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt))

  const claims: string[] = []
  for (const entry of matching.slice(0, 8)) {
    const kind = inferSessionHarnessKind(entry.session)
    const label = kind ? harnessDisplayName(kind) : 'Agent'
    const touchedFiles = entry.artifacts
      .filter((a) => a.kind === 'file' && a.evidence === 'touched' && a.path)
      .slice(0, 4)
      .map((a) => path.relative(project.repoRoot, a.path!) || path.basename(a.path!))

    // Pair each substantive assistant claim with the actual user prompt that preceded it.
    let activeUserPrompt: string | undefined
    const sessionPairs: Array<{ msg: (typeof entry.messages)[number]; userPrompt?: string }> = []
    for (const m of entry.messages) {
      if (m.role === 'user' && m.text.trim().length >= 8 && !m.text.startsWith('<local-command')) {
        activeUserPrompt = m.text
      } else if (m.role === 'assistant' && m.text.trim().length >= 35 && CLAIM_VERB_RE.test(m.text)) {
        sessionPairs.push({ msg: m, userPrompt: activeUserPrompt })
      }
    }

    for (const { msg, userPrompt } of sessionPairs.slice(-2).reverse()) {
      if (claims.length >= 10) break
      const dateTag = (msg.timestamp || entry.session.updatedAt || '').slice(0, 10)
      const promptSnippet = userPrompt ? `Prompt: *"${scrubLine(userPrompt, 95)}"* → ` : ''
      const filesSuffix = touchedFiles.length ? ` *(touched: ${touchedFiles.map((f) => `\`${f}\``).join(', ')})*` : ''
      claims.push(
        `- **[${label} · ${dateTag}]** ${promptSnippet}Claimed: *"${scrubLine(msg.text, 220)}"*${filesSuffix}`,
      )
    }
    if (claims.length >= 10) break
  }

  return claims
}

export function buildWorkstreamCrossCheckPrompt(params: {
  dossierPath: string
  reportPath: string
  reviewerKind?: AgentHarnessKind
  primaryBuilder?: AgentHarnessKind
}): string {
  const reviewerName = params.reviewerKind ? harnessDisplayName(params.reviewerKind) : 'Independent Reviewer'
  const builderNote = params.primaryBuilder
    ? ` (built primarily with ${harnessDisplayName(params.primaryBuilder)})`
    : ''
  return [
    `Perform a strict, read-only cold-eye codebase cross-check as ${reviewerName} on this workstream${builderNote}.`,
    `1. Read the pre-computed audit dossier first: ${params.dossierPath}`,
    `2. Do NOT modify or create any files. Trace real imports, call graphs, and build wiring starting from actual entrypoints (e.g. start.sh, package.json scripts, main binaries).`,
    `3. Check three failure modes only (zero style/docstring lint):`,
    `   (a) fake_done: Claimed completions, fixes, or optimizations that are unwired, shadowed, partial, or unverified.`,
    `   (b) accretion: Multiple languages/runtimes, FFI/subprocess bridges, or old+new duplicate layers coexisting unnecessarily.`,
    `   (c) compromise: Critical-path swallowed errors, stubbed fallbacks, or risky shortcuts.`,
    `4. Briefly explain what you verified, then END your reply with a fenced code block whose info string is supervisor-json (three backticks + supervisor-json) containing a single JSON object with keys:`,
    `   - "verdict": "issues_found" or "clean"`,
    `   - "summary": concise 1-sentence takeaway naming the entrypoints verified`,
    `   - "cards": array of Decision Cards (empty array [] if clean), each with: "category" ("fake_done"|"accretion"|"compromise"), "severity" ("high"|"medium"), "title", "location" ("relative/file:line"), "proof" (1-2 sentences), "optionA" ({ "label": "short action verb", "prompt": "exact ready-to-send prompt for the builder agent" }), and optional "optionB" ({ "label", "prompt" }).`,
  ].join('\n')
}

export async function prepareWorkstreamCrossCheckDossier(params: {
  project: Project
  sessionResults: TranscriptParseResult[]
  document?: WorkstreamDocument
  terminals?: MinimalTerminalUsageInput[]
  reviewerKind?: AgentHarnessKind
  baseAuditDir?: string
}): Promise<{
  preview: CrossCheckDossierPreview
  prompt: string
  auditDir: string
}> {
  const { project, sessionResults, document, terminals = [], reviewerKind, baseAuditDir } = params
  const workstreamSessions = sessionResults
    .filter((entry) => project.sessionIds.includes(entry.session.id))
    .map((entry) => entry.session)

  const usage = project.agentUsage ?? computeWorkstreamAgentUsage(workstreamSessions, terminals)
  const { recommendedAgents, primaryBuilder } = rankCrossCheckReviewers(usage)
  const anatomy = await scanRepoAnatomy(project.repoRoot)
  const recentClaims = extractRecentWorkstreamClaims(project, sessionResults)

  const auditDir = auditDirForWorkstream(project.id, baseAuditDir)
  await mkdir(auditDir, { recursive: true, mode: 0o700 })
  const dossierPath = path.join(auditDir, 'AUDIT_DOSSIER.md')
  const reportFileName = reviewerKind
    ? `CROSS_CHECK_${reviewerKind.toUpperCase()}.md`
    : 'CROSS_CHECK_REPORT.md'
  const reportPath = path.join(auditDir, reportFileName)
  const generatedAt = new Date().toISOString()

  const handoffLines: string[] = []
  if (project.state?.goal?.trim()) handoffLines.push(`- **Goal:** ${scrubLine(project.state.goal, 260)}`)
  if (project.state?.currentState?.trim()) handoffLines.push(`- **Saved Status:** ${scrubLine(project.state.currentState, 260)}`)
  if (project.state?.blocker?.trim()) handoffLines.push(`- **Open Blocker:** ${scrubLine(project.state.blocker, 240)}`)
  if (project.state?.lastVerification?.trim()) handoffLines.push(`- **Last Claimed Verification:** ${scrubLine(project.state.lastVerification, 260)}`)
  if (document?.sections.currentStatus?.trim()) {
    handoffLines.push(`- **Working Article Current Status:** ${scrubLine(document.sections.currentStatus, 320)}`)
  }
  if (document?.sections.findings?.trim()) {
    handoffLines.push(`- **Working Article Findings:** ${scrubLine(document.sections.findings, 320)}`)
  }

  const md = [
    `# Cold-Eye Codebase Audit Dossier: ${project.name}`,
    ``,
    `- **Workstream:** ${project.name} (\`${project.id}\`)`,
    `- **Repository Root:** \`${anatomy.repoRoot}\`${anatomy.gitBranch ? ` (branch \`${anatomy.gitBranch}\`)` : ''}`,
    `- **Generated At:** ${generatedAt}`,
    `- **Primary Builder Agent:** ${primaryBuilder ? harnessDisplayName(primaryBuilder) : 'None recorded yet'}`,
    `- **Recommended Cross-Check Agent(s):** ${recommendedAgents.map((k) => `\`${harnessDisplayName(k)}\``).join(', ')}`,
    `- **Expected Cross-Check Output Path:** \`${reportPath}\``,
    ``,
    `## 1. Agent Usage on This Workstream`,
    ...usage.map((u) => {
      const audits = u.crossCheckCount ?? 0
      const freshTag = u.sessionCount === 0
        ? audits > 0 ? ' *(0 build sessions — previously cross-checked)*' : ' *(Unused on this workstream — fresh eyes)*'
        : primaryBuilder === u.kind
          ? ' *(Primary builder)*'
          : ''
      const auditTag = audits > 0 ? `, ${audits} cross-check(s)` : ''
      const liveTag = u.runningTerminalCount > 0 ? `, ${u.runningTerminalCount} running terminal(s)` : ''
      return `- **${harnessDisplayName(u.kind)}**: ${u.sessionCount} build session(s), ${u.messageCount} message(s), ${u.toolCallCount} tool call(s)${auditTag}${liveTag}${freshTag}`
    }),
    ``,
    `## 2. Workstream Goal, Handoff & Claimed Status`,
    ...(handoffLines.length ? handoffLines : ['- No manual handoff or working article summary saved yet.']),
    ``,
    `## 3. Recent Agent Completion Claims (Verify Against Real Code!)`,
    ...(recentClaims.length
      ? recentClaims
      : ['- No recent assistant completion claims indexed in workstream transcripts; inspect uncommitted diff and recent commits directly.']),
    ``,
    `## 4. Static Runtime, Build & Boundary Census (${anatomy.scannedFiles} files scanned)`,
    `### Languages by Footprint`,
    ...(anatomy.languages.length
      ? anatomy.languages.map((l) => `- **${l.language}**: ${l.files} file(s) (${Math.max(1, Math.round(l.bytes / 1024))} KB)`)
      : ['- No recognized source files detected']),
    ``,
    `### Build Manifests, Entrypoints & Native Artifacts`,
    `- **Manifests (${anatomy.manifests.length}):** ${anatomy.manifests.length ? anatomy.manifests.map((m) => `\`${m}\``).join(', ') : 'none'}`,
    `- **Top-Level Entrypoints (${anatomy.entrypoints.length}):** ${anatomy.entrypoints.length ? anatomy.entrypoints.map((e) => `\`${e}\``).join(', ') : 'none'}`,
    `- **Compiled Native Libraries (.so/.dylib/.node):** ${anatomy.nativeArtifacts.length ? anatomy.nativeArtifacts.map((n) => `\`${n}\``).join(', ') : 'none'}`,
    ``,
    `### FFI & Cross-Process Execution Bridges (${anatomy.ffiAndProcessBridges.length})`,
    ...(anatomy.ffiAndProcessBridges.length
      ? anatomy.ffiAndProcessBridges.map((b) => `- \`${b}\``)
      : ['- None detected']),
    ``,
    `### Cross-Language Duplicate Module Stems & Legacy/Shadow Candidates`,
    ...(anatomy.crossLanguageDuplicateStems.length
      ? anatomy.crossLanguageDuplicateStems.map((d) => `- **Duplicate stem \`${d.stem}\` across languages:** ${d.files.map((f) => `\`${f}\``).join(', ')}`)
      : ['- No cross-language duplicate module stems detected']),
    ...(anatomy.legacyOrShadowCandidates.length
      ? anatomy.legacyOrShadowCandidates.map((c) => `- **Legacy/V2/Shim filename:** \`${c}\``)
      : []),
    ``,
    `## 5. Production TODOs, Silent Catches & Type/Lint Suppressions (${anatomy.compromiseHotspots.length})`,
    ...(anatomy.compromiseHotspots.length
      ? anatomy.compromiseHotspots.map((h) => `- ${h}`)
      : ['- None detected in sampled production files']),
    ``,
    `## 6. Git Working Tree & Recent Commits`,
    `### Uncommitted Changes (${anatomy.gitStatusLines.length})`,
    ...(anatomy.gitStatusLines.length ? anatomy.gitStatusLines.map((l) => `- \`${l}\``) : ['- Clean working tree']),
    `### Recent Commits`,
    ...(anatomy.recentCommits.length ? anatomy.recentCommits.map((c) => `- \`${c}\``) : ['- No git commits found']),
    ``,
  ].join('\n')

  await writeFile(dossierPath, md, { encoding: 'utf8', mode: 0o600 })
  await chmod(dossierPath, 0o600).catch(() => undefined)

  const prompt = buildWorkstreamCrossCheckPrompt({
    dossierPath,
    reportPath,
    reviewerKind,
    primaryBuilder,
  })

  const preview: CrossCheckDossierPreview = {
    workstreamId: project.id,
    dossierPath,
    reportPath,
    recommendedAgents,
    primaryBuilder,
    languages: anatomy.languages,
    manifestCount: anatomy.manifests.length,
    bridgeCount: anatomy.ffiAndProcessBridges.length + anatomy.nativeArtifacts.length,
    hotspotCount: anatomy.compromiseHotspots.length,
    recentClaimCount: recentClaims.length,
    generatedAt,
  }

  return { preview, prompt, auditDir }
}

function stripAnsiAndBorders(input: string): string {
  const noAnsi = input
    .replace(/\x1b\](?:[^\x07\x1b]|\x1b(?!\\))*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1bP[\s\S]*?\x1b\\/g, '')
    .replace(/\x1b\[\d*C/g, ' ')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '')
  return noAnsi
    .split('\n')
    .map((line) => line.replace(/^[ \t]*[│┃┆╎|][ \t]?/, '').replace(/[ \t]*[│┃┆╎|][ \t]*$/, ''))
    .join('\n')
}

function repairWrappedJsonStrings(rawJson: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < rawJson.length; i++) {
    const ch = rawJson[i]
    if (inString) {
      if (escaped) {
        out += ch
        escaped = false
        continue
      }
      if (ch === '\\') {
        out += ch
        escaped = true
        continue
      }
      if (ch === '"') {
        out += ch
        inString = false
        continue
      }
      if (ch === '\n') {
        out += ' '
        while (i + 1 < rawJson.length && (rawJson[i + 1] === ' ' || rawJson[i + 1] === '\t')) {
          i += 1
        }
        continue
      }
      out += ch
    } else {
      if (ch === '"') inString = true
      out += ch
    }
  }
  return out
}

function normalizeOption(raw: unknown): CrossCheckDecisionOption | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  const label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 90) : ''
  const prompt = typeof obj.prompt === 'string' ? obj.prompt.trim().slice(0, 2400) : ''
  if (!label || !prompt) return undefined
  return { label, prompt }
}

function normalizeCard(raw: unknown, index: number): CrossCheckDecisionCard | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const rawCat = typeof obj.category === 'string' ? obj.category.toLowerCase() : ''
  const category: CrossCheckDecisionCard['category'] =
    rawCat.includes('accret') ? 'accretion'
      : rawCat.includes('compromise') || rawCat.includes('silent') ? 'compromise'
        : 'fake_done'
  const severity: CrossCheckDecisionCard['severity'] =
    obj.severity === 'medium' ? 'medium' : 'high'
  const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 180) : ''
  const proof = typeof obj.proof === 'string' ? obj.proof.trim().slice(0, 600) : ''
  const location = typeof obj.location === 'string' && obj.location.trim()
    ? obj.location.trim().slice(0, 180)
    : undefined
  const optionA = normalizeOption(obj.optionA)
  const optionB = normalizeOption(obj.optionB)
  if (!title || !proof || !optionA) return null
  const idSeed = `${category}:${location ?? ''}:${title}:${index}`
  const id = `card-${createHash('sha1').update(idSeed).digest('hex').slice(0, 10)}`
  return {
    id,
    category,
    severity,
    title,
    location,
    proof,
    optionA,
    ...(optionB ? { optionB } : {}),
  }
}

export function parseSupervisorJsonFromText(rawText: string): {
  verdict: 'issues_found' | 'clean'
  summary: string
  cards: CrossCheckDecisionCard[]
} | null {
  if (!rawText) return null
  const cleaned = stripAnsiAndBorders(rawText)

  const collectReversed = (regex: RegExp, filter?: (block: string) => boolean) => {
    const group: string[] = []
    for (const m of cleaned.matchAll(regex)) {
      const text = m[1]?.trim()
      if (text && (!filter || filter(text))) group.push(text)
    }
    group.reverse()
    return group
  }
  // Priority order: explicit line-anchored ```supervisor-json (newest first),
  // then explicit ```supervisor-json, then line-anchored ```json, then ```json.
  const orderedCandidates = [
    ...collectReversed(/```supervisor-json[^\n]*\n([\s\S]*?)\n[ \t]*```(?=[ \t]*(?:\n|$))/gi),
    ...collectReversed(/```supervisor-json\s*([\s\S]*?)```/gi),
    ...collectReversed(
      /```json[^\n]*\n([\s\S]*?)\n[ \t]*```(?=[ \t]*(?:\n|$))/gi,
      (block) => block.includes('"verdict"') && block.includes('"cards"'),
    ),
    ...collectReversed(
      /```json\s*([\s\S]*?)```/gi,
      (block) => block.includes('"verdict"') && block.includes('"cards"'),
    ),
  ]

  for (const block of orderedCandidates) {
    const firstBrace = block.indexOf('{')
    const lastBrace = block.lastIndexOf('}')
    if (firstBrace === -1 || lastBrace <= firstBrace) continue
    const slice = block.slice(firstBrace, lastBrace + 1)
    let parsed: unknown = null
    try {
      parsed = JSON.parse(slice)
    } catch {
      try {
        parsed = JSON.parse(repairWrappedJsonStrings(slice))
      } catch {
        parsed = null
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const obj = parsed as Record<string, unknown>
    if (typeof obj.summary !== 'string' || !Array.isArray(obj.cards)) continue
    const cards = obj.cards
      .map((c, i) => normalizeCard(c, i))
      .filter((c): c is CrossCheckDecisionCard => c !== null)
    if (obj.verdict === 'issues_found' && obj.cards.length > 0 && cards.length === 0) {
      continue
    }
    const verdict: 'issues_found' | 'clean' =
      obj.verdict === 'clean' && cards.length === 0
        ? 'clean'
        : cards.length > 0
          ? 'issues_found'
          : 'clean'
    return {
      verdict,
      summary: obj.summary.trim().slice(0, 360) || (verdict === 'clean' ? 'Verified entrypoints cleanly.' : `${cards.length} issue(s) found.`),
      cards,
    }
  }

  return null
}

function formatFindingsMarkdown(report: CrossCheckFindingsReport): string {
  const lines = [
    `# Cross-Check Verification (${harnessDisplayName(report.reviewerKind)})`,
    ``,
    `- **Verdict:** ${report.verdict === 'clean' ? 'Clean — claims verified' : `${report.cards.length} Decision Card(s)`}`,
    `- **Updated:** ${report.updatedAt}`,
    `- **Summary:** ${report.summary}`,
    ``,
  ]
  if (report.cards.length === 0) {
    lines.push(`No unwired claims, architectural accretion, or silent compromises flagged.`)
  } else {
    for (const [index, card] of report.cards.entries()) {
      lines.push(`## ${index + 1}. [${card.category.toUpperCase()} · ${card.severity.toUpperCase()}] ${card.title}`)
      if (card.location) lines.push(`- **Location:** \`${card.location}\``)
      lines.push(`- **Proof:** ${card.proof}`)
      lines.push(`- **Option A (${card.optionA.label}):** \`${card.optionA.prompt}\``)
      if (card.optionB) lines.push(`- **Option B (${card.optionB.label}):** \`${card.optionB.prompt}\``)
      lines.push(``)
    }
  }
  return lines.join('\n')
}

async function readTailText(filePath: string, maxBytes = 512 * 1024): Promise<string> {
  const handle = await open(filePath, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size === 0) return ''
    const start = Math.max(0, info.size - maxBytes)
    const length = info.size - start
    const buf = Buffer.allocUnsafe(length)
    let offset = 0
    while (offset < length) {
      const { bytesRead } = await handle.read(buf, offset, length - offset, start + offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const text = buf.subarray(0, offset).toString('utf8')
    if (start > 0) {
      const firstNewline = text.indexOf('\n')
      return firstNewline >= 0 ? text.slice(firstNewline + 1) : text
    }
    return text
  } finally {
    await handle.close()
  }
}

async function readLatestAgyAssistantTexts(agyBrainRoots: string[]): Promise<string[]> {
  const texts: string[] = []
  for (const brainDir of agyBrainRoots.slice(0, 4)) {
    const fullLog = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
    const compactLog = path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl')
    const target = existsSync(fullLog) ? fullLog : existsSync(compactLog) ? compactLog : null
    if (!target) continue
    try {
      const content = await readTailText(target)
      const lines = content.trim().split('\n').slice(-40)
      for (const line of lines) {
        if (!line.includes('supervisor-json') && !line.includes('"verdict"')) continue
        try {
          const row = JSON.parse(line) as { type?: string; content?: string }
          if (row.type === 'PLANNER_RESPONSE' && typeof row.content === 'string') {
            texts.push(row.content)
          }
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // ignore unreadable brain log
    }
  }
  return texts
}

export async function resolveWorkstreamCrossCheckFindings(params: {
  workstreamId: string
  sessionResults: TranscriptParseResult[]
  workstreamSessionIds: string[]
  latestVerifyTerminal?: {
    id: string
    kind: AgentHarnessKind
    status: 'running' | 'exited'
    startedAt: string
    lastActivityAt?: string
    endedAt?: string
    rawOutput?: string
  }
  agyBrainRoots?: string[]
  baseAuditDir?: string
}): Promise<CrossCheckFindingsReport | null> {
  const auditDir = auditDirForWorkstream(params.workstreamId, params.baseAuditDir)
  const findingsFile = path.join(auditDir, 'FINDINGS.json')

  let savedReport: CrossCheckFindingsReport | null = null
  try {
    const raw = JSON.parse(await readFile(findingsFile, 'utf8')) as CrossCheckFindingsReport
    if (raw && raw.workstreamId === params.workstreamId && Array.isArray(raw.cards)) {
      savedReport = raw
    }
  } catch {
    // No saved findings yet.
  }

  const term = params.latestVerifyTerminal
  if (!term) {
    return savedReport
  }

  // If we already extracted cards for this exact terminal run after its latest activity, return cached.
  const termUpdatedAt = term.endedAt ?? term.lastActivityAt ?? term.startedAt
  if (
    savedReport
    && savedReport.terminalId === term.id
    && savedReport.status === 'ready'
    && savedReport.updatedAt >= termUpdatedAt
  ) {
    return savedReport
  }

  // Collect candidate texts starting with clean unwrapped transcript messages created >= terminal.startedAt - 5s.
  const termStartMs = Date.parse(term.startedAt)
  const candidateTexts: string[] = []
  const wsSet = new Set(params.workstreamSessionIds)
  const matchingSessions = params.sessionResults
    .filter((entry) => wsSet.has(entry.session.id) && inferSessionHarnessKind(entry.session) === term.kind)
    .filter((entry) => !Number.isFinite(termStartMs) || Date.parse(entry.session.updatedAt) + 5000 >= termStartMs)
    .sort((a, b) => a.session.updatedAt.localeCompare(b.session.updatedAt))

  for (const entry of matchingSessions) {
    for (const msg of entry.messages) {
      if (msg.role === 'assistant' && (msg.text.includes('supervisor-json') || msg.text.includes('"verdict"'))) {
        candidateTexts.push(msg.text)
      }
    }
  }

  if (term.kind === 'agy' && params.agyBrainRoots?.length) {
    const agyTexts = await readLatestAgyAssistantTexts(params.agyBrainRoots)
    candidateTexts.push(...agyTexts)
  }

  if (term.rawOutput) {
    candidateTexts.push(term.rawOutput)
  }

  let extracted: ReturnType<typeof parseSupervisorJsonFromText> = null
  for (let i = candidateTexts.length - 1; i >= 0; i--) {
    extracted = parseSupervisorJsonFromText(candidateTexts[i])
    if (extracted) break
  }

  if (extracted) {
    await mkdir(auditDir, { recursive: true, mode: 0o700 })
    const reportPath = path.join(auditDir, `CROSS_CHECK_${term.kind.toUpperCase()}.md`)
    const report: CrossCheckFindingsReport = {
      workstreamId: params.workstreamId,
      reviewerKind: term.kind,
      terminalId: term.id,
      status: 'ready',
      verdict: extracted.verdict,
      summary: extracted.summary,
      cards: extracted.cards,
      reportPath,
      updatedAt: new Date().toISOString(),
    }
    const md = formatFindingsMarkdown(report)
    await writeFile(reportPath, md, { encoding: 'utf8', mode: 0o600 })
    await chmod(reportPath, 0o600).catch(() => undefined)
    await writeFile(findingsFile, JSON.stringify(report, null, 2), { encoding: 'utf8', mode: 0o600 })
    await chmod(findingsFile, 0o600).catch(() => undefined)
    return report
  }

  if (term.status === 'running') {
    return {
      workstreamId: params.workstreamId,
      reviewerKind: term.kind,
      terminalId: term.id,
      status: 'running',
      summary: `${harnessDisplayName(term.kind)} is auditing entrypoints and recent claims in read-only mode…`,
      cards: [],
      updatedAt: termUpdatedAt,
    }
  }

  // Exited without emitting supervisor-json block; fall back to previous saved findings if from a prior run, or note terminal tab.
  if (savedReport && savedReport.terminalId !== term.id) {
    return savedReport
  }
  return {
    workstreamId: params.workstreamId,
    reviewerKind: term.kind,
    terminalId: term.id,
    status: 'exited_without_cards',
    summary: `${harnessDisplayName(term.kind)} exited before emitting structured Decision Cards. Check the ${harnessDisplayName(term.kind)} terminal tab for raw output.`,
    cards: [],
    updatedAt: termUpdatedAt,
  }
}
