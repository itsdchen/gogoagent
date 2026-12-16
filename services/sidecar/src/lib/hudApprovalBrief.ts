import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AgentHarnessKind, SupervisorHudApprovalBrief } from '@gogoagent/shared'
import { harnessDisplayName } from './crossCheckAudit.js'
import { decisionPromptFromLog, decisionQuestion } from './decisionPrompt.js'
import { defaultCodexRunner, type CodexRunner } from './refineLessons.js'

export interface ApprovalPendingPatch {
  relPath: string
  operation: 'add' | 'update' | 'delete'
  addedLines: string[]
  removedLines: string[]
  previewLines: string[]
}

export interface ApprovalPendingToolCall {
  toolName?: string
  summary?: string
  description?: string
  justification?: string
  bypassSandbox?: boolean
  commands?: string[]
  patches?: ApprovalPendingPatch[]
}

export interface ApprovalRecentFailure {
  label: string
  outputSnippet?: string
}

export interface ResolveReadableApprovalParams {
  terminalId: string
  agentKind: AgentHarnessKind
  repoRoot?: string
  rawLog: string
  pendingToolCall?: ApprovalPendingToolCall
  recentFailure?: ApprovalRecentFailure
  latestThinking?: string
  latestNote?: string
  enableCodex?: boolean
  codexRunner?: CodexRunner
  onUpdated?: () => void
}

interface TranslatedApprovalRecord {
  key: string
  headline: string
  why?: string
  impact: string[]
}

const MAX_TRANSLATION_CACHE = 32
const ERROR_BACKOFF_MS = 30_000

const SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|Bearer\s+[A-Za-z0-9._-]{20,})\b/g
const DESTRUCTIVE_CMD_RE = /\b(?:rm\s+-[rRf]+|git\s+reset\s+--hard|git\s+checkout\s+--|git\s+clean\s+-[fd]+|git\s+push\s+(?:--force|-f)\b|sudo\b|chmod\s+777|curl\b[^\n]*\|\s*(?:ba)?sh|DROP\s+(?:TABLE|DATABASE)|kill\s+-9|mkfs\b|dd\s+if=)\b/i
const EXTERNAL_MUTATION_CMD_RE = /\b(?:npm\s+(?:install|i|publish)|pnpm\s+(?:add|install)|yarn\s+add|pip3?\s+install|cargo\s+add|git\s+push\b|ssh\b|scp\b|rsync\b|docker\s+(?:run|push|rm)|kubectl\s+(?:apply|delete|patch))\b/i
const SKIP_GATE_RE = /\.(?:skip|todo)\s*\(|@ts-ignore|@ts-expect-error|#\s*type:\s*ignore|pytest\.mark\.skip|#\[\s*ignore\b/
const FFI_OR_BRIDGE_RE = /\b(?:ctypes\.CDLL|cffi\.FFI|pyo3::|#\[\s*pyfunction\s*\]|extern\s+"C"|import\s+"C"|node-pty|dlopen\s*\(|child_process|execFile(?:Sync)?\s*\(|spawn(?:Sync)?\s*\(|subprocess\.(?:Popen|run|check_output)|exec\.Command\s*\(|std::process::Command)\b/
const SANDBOX_BYPASS_TEXT_RE = /\b(?:outside\s+(?:the\s+)?sandbox|bypass(?:ing)?\s+sandbox|unsandboxed|escalat(?:ed|ing)\s+permissions|require_escalated)\b/i
const SANDBOX_BLOCK_ERROR_RE = /\b(?:sandbox\s+errors?|blocked\s+by\s+(?:the\s+)?sandbox|operation\s+not\s+permitted|read-only\s+file\s+system|network\s+is\s+unreachable|outside\s+(?:the\s+)?sandbox)\b/i
const READ_ONLY_CMD_RE = /^(?:cat|head|tail|ls|tree|wc|stat|file|rg|grep|ag|fd|find|git\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)*(?:status|diff|log|show|branch))\b/i
const MANIFEST_NAMES = [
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
]

const APPROVAL_TRANSLATION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    headline: { type: 'string' },
    why: { type: 'string' },
    impact: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: ['headline', 'why', 'impact'],
}

const translationCache = new Map<string, TranslatedApprovalRecord>()
const translationInFlight = new Map<string, Promise<void>>()
const translationErrorAt = new Map<string, number>()

function scrubOneLine(raw: string, maxLen: number): string {
  const cleaned = String(raw ?? '')
    .replace(SECRET_RE, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

function scrubMultiline(raw: string, maxLines = 24, maxChars = 1800): string {
  const lines = String(raw ?? '')
    .replace(SECRET_RE, '[REDACTED]')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .slice(0, maxLines)
  const joined = lines.join('\n').trim()
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined
}

function visiblePtyLines(raw: string): string[] {
  return raw
    .replace(/\x1b\](?:[^\x07\x1b]|\x1b(?!\\))*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1bP[\s\S]*?\x1b\\/g, '')
    .replace(/\x1b\[\d*C/g, ' ')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r(?!\n)/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .split('\n')
    .map((line) => line.replace(/^[ \t]*[│┃┆╎|][ \t]?/, '').replace(/[ \t]*[│┃┆╎|][ \t]*$/, '').trimEnd())
    .filter((line) => line.trim().length > 0)
}

function setBoundedTranslation(key: string, record: TranslatedApprovalRecord): void {
  translationCache.delete(key)
  translationCache.set(key, record)
  while (translationCache.size > MAX_TRANSLATION_CACHE) {
    const oldest = translationCache.keys().next().value
    if (oldest === undefined) break
    translationCache.delete(oldest)
  }
}

function setBoundedError(key: string, atMs: number): void {
  translationErrorAt.delete(key)
  translationErrorAt.set(key, atMs)
  while (translationErrorAt.size > MAX_TRANSLATION_CACHE) {
    const oldest = translationErrorAt.keys().next().value
    if (oldest === undefined) break
    translationErrorAt.delete(oldest)
  }
}

function extractCommandTargetDir(cmd: string): string | undefined {
  const dirFlag = cmd.match(/(?:--dir|-C|--prefix)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/)
  const matched = dirFlag?.[1] ?? dirFlag?.[2] ?? dirFlag?.[3]
  if (matched) return matched
  const cdPrefix = cmd.match(/^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^;&|\s]+))\s*&&/)
  return cdPrefix?.[1] ?? cdPrefix?.[2] ?? cdPrefix?.[3]
}

function stripLeadingDirectoryContext(cmd: string): string {
  let out = cmd.trim()
  out = out.replace(/^\s*cd\s+(?:"[^"]+"|'[^']+'|[^;&|\s]+)\s*&&\s*/, '')
  out = out.replace(/^(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '')
  return out.trim()
}

function humanizeScriptName(script: string): string {
  const s = script.trim()
  if (/^typecheck$/i.test(s)) return 'Run typecheck'
  if (/^build(?::[a-z0-9_-]+)?$/i.test(s)) {
    const suffix = s.split(':')[1]
    return suffix ? `Build ${suffix}` : 'Build project'
  }
  if (/^lint(?::[a-z0-9_-]+)?$/i.test(s)) return 'Run linter'
  if (/^test$/i.test(s)) return 'Run test suite'
  if (/^test:(.+)$/i.test(s)) {
    const sub = s.replace(/^test:/i, '').replace(/[-_]+/g, ' ')
    return `Run ${sub} tests`
  }
  if (/^(?:dev|start)$/i.test(s)) return 'Start dev server'
  if (/^format$/i.test(s)) return 'Format code'
  return `Run ${s.replace(/[:_-]+/g, ' ')}`
}

export function humanizeShellCommand(rawCmd: string): { headline: string; recognized: boolean } {
  const cleaned = stripLeadingDirectoryContext(rawCmd)
  if (!cleaned) return { headline: 'Run shell command', recognized: false }

  // Compound command: check if it's a clean chain of 2 simple steps or genuinely complex.
  const hasCompound = /\s*(?:&&|\|\||;|\|)\s*/.test(cleaned)
  if (hasCompound) {
    const first = cleaned.split(/\s*(?:&&|\|\||;|\|)\s*/)[0]?.trim() ?? ''
    const firstHum = first ? humanizeSingleShellCommand(first) : null
    if (firstHum?.recognized) {
      return { headline: `${firstHum.headline} (+ follow-up command)`, recognized: false }
    }
    return { headline: `Run shell command: ${scrubOneLine(cleaned, 72)}`, recognized: false }
  }

  return humanizeSingleShellCommand(cleaned)
}

function humanizeSingleShellCommand(cmd: string): { headline: string; recognized: boolean } {
  // corepack pnpm@x.y.z / pnpm / npm / yarn / bun
  const pmMatch = cmd.match(
    /^(?:corepack\s+)?(pnpm(?:@\S+)?|npm|yarn|bun)\s+(?:(?:--dir|-C|--prefix|--filter)\s+(?:"[^"]+"|'[^']+'|\S+)\s+)*(?:run\s+)?(\S+)(?:\s+(.*))?$/i,
  )
  if (pmMatch) {
    const sub = pmMatch[2]
    const rest = (pmMatch[3] ?? '').trim()
    if (/^(?:install|i|add)$/i.test(sub)) {
      const pkgs = rest
        .split(/\s+/)
        .filter((tok) => tok && !tok.startsWith('-'))
        .slice(0, 3)
      if (pkgs.length > 0) return { headline: `Install ${pkgs.join(', ')}`, recognized: true }
      return { headline: 'Install project dependencies', recognized: true }
    }
    if (/^(?:remove|uninstall|rm)$/i.test(sub)) {
      const pkgs = rest.split(/\s+/).filter((tok) => tok && !tok.startsWith('-')).slice(0, 3)
      return {
        headline: pkgs.length > 0 ? `Remove package ${pkgs.join(', ')}` : 'Remove dependencies',
        recognized: true,
      }
    }
    if (/^(?:exec|dlx|x)$/i.test(sub) && rest) {
      return { headline: `Run ${scrubOneLine(rest, 64)}`, recognized: true }
    }
    return { headline: humanizeScriptName(sub), recognized: true }
  }

  // git commands
  const gitMatch = cmd.match(/^git\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)*(\S+)(?:\s+(.*))?$/i)
  if (gitMatch) {
    const sub = gitMatch[1].toLowerCase()
    const rest = (gitMatch[2] ?? '').trim()
    if (sub === 'status') return { headline: 'Check git status', recognized: true }
    if (sub === 'diff') {
      if (/\b--check\b/.test(rest)) return { headline: 'Check git diff for whitespace errors', recognized: true }
      return { headline: 'Inspect git diff', recognized: true }
    }
    if (sub === 'log') return { headline: 'Check git history', recognized: true }
    if (sub === 'branch') return { headline: 'Check git branches', recognized: true }
    if (sub === 'add') return { headline: 'Stage files in git', recognized: true }
    if (sub === 'commit') return { headline: 'Create a git commit', recognized: true }
    if (sub === 'push') {
      return {
        headline: /--force|-f\b/.test(rest) ? 'Force-push git commits to remote' : 'Push git commits to remote',
        recognized: true,
      }
    }
    if (sub === 'pull' || sub === 'fetch') return { headline: `Git ${sub} from remote`, recognized: true }
    if (sub === 'reset' && /--hard/.test(rest)) {
      return { headline: 'Hard-reset git working tree', recognized: true }
    }
    if (sub === 'checkout' || sub === 'switch') return { headline: `Switch git branch/files`, recognized: true }
    if (sub === 'clean') return { headline: 'Clean untracked git files', recognized: true }
    return { headline: `Run git ${sub}`, recognized: true }
  }

  // Python / pytest / ruff / mypy
  if (/^pytest\b|^python3?\s+-m\s+pytest\b/i.test(cmd)) {
    return { headline: 'Run Python tests (pytest)', recognized: true }
  }
  if (/^ruff\s+check\b/i.test(cmd)) return { headline: 'Run ruff linter', recognized: true }
  if (/^mypy\b/i.test(cmd)) return { headline: 'Run mypy typecheck', recognized: true }
  if (/^pip3?\s+install\b/i.test(cmd)) return { headline: 'Install Python packages', recognized: true }

  // Rust / Go / Node / tsc
  const cargoMatch = cmd.match(/^cargo\s+(test|check|build|clippy|fmt|add|run)\b/i)
  if (cargoMatch) {
    const sub = cargoMatch[1].toLowerCase()
    const map: Record<string, string> = {
      test: 'Run Rust tests',
      check: 'Run cargo check',
      build: 'Build Rust project',
      clippy: 'Run cargo clippy',
      fmt: 'Format Rust code',
      add: 'Add Rust dependency',
      run: 'Run Rust binary',
    }
    return { headline: map[sub] ?? `Run cargo ${sub}`, recognized: true }
  }
  const goMatch = cmd.match(/^go\s+(test|build|vet|run|mod)\b/i)
  if (goMatch) {
    const sub = goMatch[1].toLowerCase()
    const map: Record<string, string> = {
      test: 'Run Go tests',
      build: 'Build Go package',
      vet: 'Run go vet',
      run: 'Run Go program',
      mod: 'Update Go modules',
    }
    return { headline: map[sub] ?? `Run go ${sub}`, recognized: true }
  }
  if (/^(?:npx\s+)?tsc\b/i.test(cmd)) return { headline: 'Run TypeScript compiler', recognized: true }
  if (/^(?:npx\s+)?(?:vitest|jest|mocha)\b/i.test(cmd)) return { headline: 'Run test suite', recognized: true }

  // rm
  const rmMatch = cmd.match(/^rm\s+(?:-[a-zA-Z]+\s+)*(.+)$/)
  if (rmMatch) {
    const target = scrubOneLine(rmMatch[1], 48)
    return { headline: `Delete ${target}`, recognized: true }
  }

  // Search / inspect
  if (/^(?:rg|grep|ag|fd|find)\b/i.test(cmd)) {
    return { headline: 'Search workspace files', recognized: true }
  }
  if (/^(?:ls|tree|cat|head|tail|wc|stat|file)\b/i.test(cmd)) {
    return { headline: 'Inspect workspace files', recognized: true }
  }
  if (/^curl\b/i.test(cmd)) {
    const url = cmd.match(/https?:\/\/[^\s'"]+/)?.[0]
    return { headline: url ? `Fetch ${scrubOneLine(url, 56)}` : 'Make HTTP request via curl', recognized: true }
  }
  if (/^(?:node|tsx|python3?|bash|sh)\s+(\S+)/i.test(cmd)) {
    const m = cmd.match(/^(?:node|tsx|python3?|bash|sh)\s+(\S+)/i)
    const arg = m?.[1] ?? ''
    if (arg && !arg.startsWith('-')) {
      return { headline: `Run ${path.basename(arg)}`, recognized: true }
    }
  }

  return { headline: `Run ${scrubOneLine(cmd, 74)}`, recognized: false }
}

function tokenOverlapRatio(a: string, b: string): number {
  const wordsA = new Set(a.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter((w) => w.length > 2))
  const wordsB = new Set(b.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter((w) => w.length > 2))
  if (wordsA.size === 0 || wordsB.size === 0) return 0
  let overlap = 0
  for (const w of wordsA) {
    if (wordsB.has(w)) overlap += 1
  }
  return overlap / Math.min(wordsA.size, wordsB.size)
}

function extractFirstSentence(text: string): string {
  const abbrRe = /(?:^|\s)(?:e\.g|i\.e|etc|vs|cf|approx|step\s+\d+|v\d+|\d+)$/i
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch !== '.' && ch !== '!' && ch !== '?') continue
    const next = text[i + 1]
    if (next !== undefined && !/\s/.test(next)) continue
    const candidate = text.slice(0, i + 1).trim()
    if (candidate.length < 12) continue
    if (ch === '.' && abbrRe.test(candidate.slice(0, -1))) continue
    return candidate
  }
  return text
}

function distillWhyFromText(raw: string | undefined, headline: string): string | undefined {
  if (!raw || !raw.trim()) return undefined
  const cleaned = scrubOneLine(raw, 280)
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^(?:#+\s*|[-*•]\s*|\d+[.)]\s*)+/, '')
    .replace(/^(?:okay|ok|alright|great|awesome|now|so|next|let's|let me|i'll|i will|i should|i need to)\s*[,:-]?\s*/i, '')
    .trim()
  if (!cleaned || cleaned.length < 10) return undefined
  let sentence = extractFirstSentence(cleaned).trim()
  if (sentence.length > 130) {
    sentence = scrubOneLine(sentence, 130)
  }
  if (!sentence || sentence.length < 10) return undefined
  sentence = sentence.charAt(0).toUpperCase() + sentence.slice(1)
  if (tokenOverlapRatio(sentence, headline) >= 0.72) return undefined
  return sentence
}

export function formatApprovalChoices(
  choices: Array<{ value: string; label: string }>,
): Array<{ value: string; label: string; shortLabel?: string }> {
  const proposed = choices.map((c) => {
    const cleaned = c.label
      .replace(/^\s*(?:[›❯>•*-]\s*)?(?:\d+[.)]\s*)?/, '')
      .replace(/\s+/g, ' ')
      .trim()

    let shortLabel: string | undefined
    if (/\b(?:always\s+allow|don'?t\s+ask\s+again|allow\s+all|for\s+this\s+session|allow\s+for\s+session|remember)\b/i.test(cleaned)) {
      shortLabel = 'Always allow'
    } else if (/^(?:yes\b|allow(?:\s+once)?\b|approve\b|proceed\b|continue\b|accept\b|run\b|ok\b)/i.test(cleaned)) {
      shortLabel = 'Approve'
    } else if (/^(?:no\b|deny\b|reject\b|decline\b|cancel\b|abort\b|skip\b|esc\b)/i.test(cleaned)) {
      shortLabel = 'Reject'
    } else if (cleaned && cleaned.length <= 36) {
      shortLabel = cleaned
    } else if (cleaned) {
      shortLabel = scrubOneLine(cleaned, 36)
    }
    return { value: c.value, label: c.label, cleaned, shortLabel }
  })

  // Prevent ambiguous duplicate short labels (e.g., two different "Yes, ..." options).
  const counts = new Map<string, number>()
  for (const item of proposed) {
    if (!item.shortLabel) continue
    const key = item.shortLabel.toLowerCase()
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  return proposed.map((item) => {
    const key = item.shortLabel?.toLowerCase() ?? ''
    if (key && (counts.get(key) ?? 0) > 1) {
      return {
        value: item.value,
        label: item.label,
        shortLabel: scrubOneLine(item.cleaned || item.label, 38),
      }
    }
    return {
      value: item.value,
      label: item.label,
      ...(item.shortLabel ? { shortLabel: item.shortLabel } : {}),
    }
  })
}

function isComplexApproval(params: {
  pending?: ApprovalPendingToolCall
  recognizedCommand: boolean
  riskLevel: SupervisorHudApprovalBrief['riskLevel']
  usedFallbackHeadline: boolean
}): boolean {
  if (params.riskLevel === 'high') return true
  if (params.usedFallbackHeadline) return true
  const cmd = params.pending?.commands?.join(' && ') ?? ''
  if (cmd) {
    if (/\s*(?:&&|\|\||;|\|)\s*|\$\(|<<|python3?\s+-c\b|node\s+-e\b|(?:ba)?sh\s+-c\b/.test(cmd)) return true
    if (!params.pending?.description && (cmd.length > 110 || !params.recognizedCommand)) return true
  }
  return false
}

function buildApprovalTranslationPrompt(params: {
  agentKind: AgentHarnessKind
  localHeadline: string
  command?: string
  diffPreview?: string
  excerpt: string
  question?: string
  latestThinking?: string
  justification?: string
  localImpact: string[]
  precedingFailure?: string
}): string {
  return [
    `You translate an AI coding agent's pending terminal approval prompt into plain English for a human reviewer.`,
    `Be concise, honest, and concrete. Do NOT invent risks that are not present, and do NOT hide real risks.`,
    `Produce JSON with:`,
    `- "headline": 1 crisp action phrase (max 72 chars) saying what clicking Approve will actually do (e.g. "Run desktop typecheck in gogoagent", "Install @xterm/addon-webgl", "Hard-reset git working tree"). Never start with "Run shell command:".`,
    `- "why": 1 short plain-English sentence (max 120 chars) explaining why the agent wants to do this right now, or "" if obvious from the headline.`,
    `- "impact": 0 to 3 short plain-English bullets (max 75 chars each) noting ONLY meaningful side effects (e.g. "Runs outside sandbox", "Modifies package.json", "Installs npm packages", "Deletes local files"). Use [] if routine and safe.`,
    ``,
    `Agent: ${harnessDisplayName(params.agentKind)}`,
    `Local draft headline: ${params.localHeadline}`,
    params.question ? `Prompt question: ${scrubOneLine(params.question, 140)}` : '',
    params.justification ? `Agent escalation justification: ${scrubOneLine(params.justification, 180)}` : '',
    params.latestThinking ? `Agent's current-turn thinking: ${scrubOneLine(params.latestThinking, 260)}` : '',
    params.precedingFailure ? `Immediately preceding failure: ${scrubOneLine(params.precedingFailure, 160)}` : '',
    params.localImpact.length > 0 ? `Detected signals: ${params.localImpact.join('; ')}` : '',
    params.command ? `Exact command:\n${scrubMultiline(params.command, 10, 900)}` : '',
    params.diffPreview && !params.command ? `Pending diff/context:\n${scrubMultiline(params.diffPreview, 18, 1200)}` : '',
    `Terminal prompt excerpt:\n${scrubMultiline(params.excerpt, 10, 600)}`,
    ``,
    `Respond ONLY with JSON matching the provided schema. Do not run tools or inspect files.`,
  ].filter(Boolean).join('\n')
}

function parseCodexApprovalResponse(raw: string): { headline: string; why?: string; impact: string[] } | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.trim())
  } catch {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    try {
      parsed = JSON.parse(raw.slice(start, end + 1))
    } catch {
      return null
    }
  }
  if (!parsed || typeof parsed !== 'object') return null
  const obj = parsed as Record<string, unknown>
  const headline = typeof obj.headline === 'string' ? scrubOneLine(obj.headline, 88) : ''
  if (!headline) return null
  const why = typeof obj.why === 'string' && obj.why.trim() ? scrubOneLine(obj.why, 130) : undefined
  const impact = Array.isArray(obj.impact)
    ? obj.impact
        .filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
        .map((x) => scrubOneLine(x, 85))
        .slice(0, 3)
    : []
  return { headline, why, impact }
}

function triggerApprovalTranslation(params: {
  cacheKey: string
  prompt: string
  codexRunner?: CodexRunner
  onUpdated?: () => void
}): void {
  if (translationInFlight.has(params.cacheKey)) return
  const lastErr = translationErrorAt.get(params.cacheKey) ?? 0
  if (lastErr > 0 && Date.now() - lastErr < ERROR_BACKOFF_MS) return

  const runner = params.codexRunner ?? defaultCodexRunner
  const run = (async () => {
    const schemaDir = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-approval-schema-'))
    const schemaPath = path.join(schemaDir, 'schema.json')
    try {
      await writeFile(schemaPath, JSON.stringify(APPROVAL_TRANSLATION_SCHEMA), { encoding: 'utf8', mode: 0o600 })
      const raw = await runner({ prompt: params.prompt, schemaPath })
      const parsed = parseCodexApprovalResponse(raw)
      if (!parsed) {
        setBoundedError(params.cacheKey, Date.now())
        return
      }
      setBoundedTranslation(params.cacheKey, {
        key: params.cacheKey,
        headline: parsed.headline,
        why: parsed.why,
        impact: parsed.impact,
      })
      translationErrorAt.delete(params.cacheKey)
      params.onUpdated?.()
    } catch {
      setBoundedError(params.cacheKey, Date.now())
    } finally {
      translationInFlight.delete(params.cacheKey)
      await rm(schemaDir, { recursive: true, force: true }).catch(() => undefined)
    }
  })()

  translationInFlight.set(params.cacheKey, run)
}

export function resolveReadableApprovalBrief(
  params: ResolveReadableApprovalParams,
): SupervisorHudApprovalBrief | null {
  const prompt = decisionPromptFromLog(params.rawLog)
  if (!prompt.excerpt && prompt.choices.length === 0) return null

  const question = decisionQuestion(prompt)
  const pending = params.pendingToolCall
  const tailLines = visiblePtyLines(params.rawLog.slice(-5000)).slice(-26)

  let headline = ''
  let diffOrCommandPreview: string | undefined
  let previewKind: SupervisorHudApprovalBrief['previewKind'] = 'prompt'
  let recognizedCommand = false
  let usedFallbackHeadline = false
  let fullCommand = ''

  if (pending) {
    if (pending.patches && pending.patches.length > 0) {
      const p = pending.patches[0]
      const base = path.basename(p.relPath) || p.relPath
      const actionVerb = p.operation === 'add' ? 'Create' : p.operation === 'delete' ? 'Delete' : 'Edit'
      const counts = p.operation === 'add'
        ? ` (${p.addedLines.length} lines)`
        : p.operation === 'delete'
          ? ''
          : ` (+${p.addedLines.length}, -${p.removedLines.length})`
      const extraFiles = pending.patches.length > 1 ? ` +${pending.patches.length - 1} more` : ''
      headline = `${actionVerb} ${base}${counts}${extraFiles}`
      diffOrCommandPreview = scrubMultiline(p.previewLines.join('\n'), 26, 2000)
      previewKind = 'diff'
    } else if (pending.commands && pending.commands.length > 0) {
      fullCommand = pending.commands.join(' && ')
      diffOrCommandPreview = scrubMultiline(fullCommand, 14, 1500)
      previewKind = 'command'
      const humanized = humanizeShellCommand(fullCommand)
      recognizedCommand = humanized.recognized
      if (pending.description && pending.description.trim().length >= 3) {
        headline = scrubOneLine(pending.description, 84)
      } else {
        headline = humanized.headline
      }
    } else if (pending.description) {
      headline = scrubOneLine(pending.description, 84)
    } else if (pending.summary) {
      headline = scrubOneLine(pending.summary, 84)
    }
  }

  if (!headline) {
    usedFallbackHeadline = true
    const actionLine = [...tailLines]
      .reverse()
      .find(
        (l) =>
          /\b(?:Bash|Edit|Write|MultiEdit|Run command|Command|apply_patch|Patch|Execute)\b/i.test(l)
          && !/^(?:[›❯>•*-]\s*)?[1-9]\d?[.)]\s/.test(l.trim()),
      )
    headline = actionLine
      ? scrubOneLine(actionLine.replace(/^(?:Bash|Command|Run command|Execute)\s*:\s*/i, ''), 88)
      : question
        ? scrubOneLine(question, 88)
        : `Approve ${harnessDisplayName(params.agentKind)} action`
  }

  if (!diffOrCommandPreview) {
    const choiceStart = tailLines.findIndex((l) => /^(?:[›❯>•*-]\s*)?[1-9]\d?[.)]\s+/.test(l.trim()))
    const contextSlice = choiceStart > 0 ? tailLines.slice(Math.max(0, choiceStart - 12), choiceStart) : tailLines.slice(-12)
    if (contextSlice.length > 0) {
      diffOrCommandPreview = scrubMultiline(contextSlice.join('\n'), 16, 1600)
      previewKind = 'prompt'
    }
  }

  const primaryRiskText = pending
    ? `${fullCommand}\n${diffOrCommandPreview ?? ''}`
    : `${headline}\n${diffOrCommandPreview ?? ''}\n${prompt.excerpt}`
  const bypassSandbox =
    Boolean(pending?.bypassSandbox)
    || SANDBOX_BYPASS_TEXT_RE.test(primaryRiskText)
    || SANDBOX_BYPASS_TEXT_RE.test(prompt.excerpt)

  const isSandboxRetry = Boolean(
    bypassSandbox
    && params.recentFailure
    && SANDBOX_BLOCK_ERROR_RE.test(params.recentFailure.outputSnippet ?? ''),
  )

  let precedingFailure: string | undefined
  if (params.recentFailure && !isSandboxRetry) {
    const humFail = humanizeShellCommand(params.recentFailure.label)
    const failLabel = humFail.recognized ? humFail.headline : scrubOneLine(params.recentFailure.label, 64)
    precedingFailure = `${failLabel} failed (${scrubOneLine(params.recentFailure.outputSnippet ?? 'non-zero exit', 95)})`
  }

  const riskReasons: string[] = []
  const impact: string[] = []
  let riskLevel: SupervisorHudApprovalBrief['riskLevel'] = 'low'

  const pushUnique = (list: string[], item: string) => {
    const trimmed = item.trim()
    if (!trimmed) return
    const lower = trimmed.toLowerCase()
    if (list.some((existing) => existing.toLowerCase() === lower)) return
    list.push(trimmed)
  }

  const bumpRisk = (next: 'medium' | 'high', reason: string, impactText?: string) => {
    pushUnique(riskReasons, reason)
    pushUnique(impact, impactText ?? reason)
    if (next === 'high' || riskLevel === 'high') riskLevel = 'high'
    else riskLevel = 'medium'
  }

  const sandboxLabel = isSandboxRetry
    ? 'Retried outside sandbox after sandbox block'
    : 'Runs outside sandbox'
  if (bypassSandbox) {
    bumpRisk('medium', sandboxLabel, sandboxLabel)
  }
  if (DESTRUCTIVE_CMD_RE.test(primaryRiskText)) {
    bumpRisk('high', 'Destructive or irreversible command', 'Destructive or irreversible command')
  }
  if (SKIP_GATE_RE.test(primaryRiskText)) {
    bumpRisk('high', 'Skips or suppresses a test/type verification gate', 'Skips or suppresses a test/type check')
  }
  if (EXTERNAL_MUTATION_CMD_RE.test(primaryRiskText)) {
    bumpRisk('medium', 'Installs packages or touches external/network state', 'Installs packages or touches external/network state')
  }
  const hasPendingPatch = Boolean(pending?.patches && pending.patches.length > 0)
  const isReadOnlyShell = Boolean(fullCommand) && READ_ONLY_CMD_RE.test(stripLeadingDirectoryContext(fullCommand))
  const manifestOrBridgeScope = hasPendingPatch
    ? `${pending!.patches!.map((p) => p.relPath).join('\n')}\n${diffOrCommandPreview ?? ''}`
    : !isReadOnlyShell
      ? primaryRiskText
      : ''
  if (
    manifestOrBridgeScope
    && (MANIFEST_NAMES.some((m) => manifestOrBridgeScope.includes(m)) || FFI_OR_BRIDGE_RE.test(manifestOrBridgeScope))
  ) {
    bumpRisk('medium', 'Modifies build manifest or cross-process boundary', 'Modifies build manifest or cross-process boundary')
  }
  if (precedingFailure) {
    bumpRisk('medium', 'Requested right after a failing command', 'Requested right after a failing command')
  }

  // Flag if command explicitly targets a different directory than the current workstream repoRoot.
  if (fullCommand) {
    const targetDir = extractCommandTargetDir(fullCommand)
    if (targetDir && params.repoRoot) {
      const resolvedTarget = path.resolve(params.repoRoot, targetDir)
      const resolvedRepo = path.resolve(params.repoRoot)
      if (resolvedTarget !== resolvedRepo) {
        pushUnique(impact, `Targets ${path.basename(resolvedTarget) || targetDir}`)
      }
    }
  }

  let why: string | undefined =
    pending?.justification
      ? scrubOneLine(pending.justification, 130)
      : distillWhyFromText(params.latestThinking, headline)
        ?? distillWhyFromText(params.latestNote, headline)

  let finalHeadline = headline
  let finalImpact = impact.slice(0, 4)
  let translating = false

  if (
    params.enableCodex === true
    && isComplexApproval({
      pending,
      recognizedCommand,
      riskLevel,
      usedFallbackHeadline,
    })
  ) {
    const cacheKey = createHash('sha1')
      .update(`${prompt.id}|${headline}|${fullCommand}|${diffOrCommandPreview ?? ''}`)
      .digest('hex')
      .slice(0, 16)
    const cached = translationCache.get(cacheKey)
    if (cached) {
      setBoundedTranslation(cacheKey, cached)
      finalHeadline = cached.headline
      if (cached.why) why = cached.why
      if (cached.impact.length > 0) {
        const merged: string[] = []
        if (bypassSandbox) pushUnique(merged, sandboxLabel)
        for (const item of cached.impact) pushUnique(merged, item)
        for (const item of impact) {
          if (merged.length < 4) pushUnique(merged, item)
        }
        finalImpact = merged.slice(0, 4)
      }
    } else {
      const translationPrompt = buildApprovalTranslationPrompt({
        agentKind: params.agentKind,
        localHeadline: headline,
        command: fullCommand || undefined,
        diffPreview: diffOrCommandPreview,
        excerpt: prompt.excerpt,
        question,
        latestThinking: params.latestThinking,
        justification: pending?.justification,
        localImpact: impact,
        precedingFailure,
      })
      triggerApprovalTranslation({
        cacheKey,
        prompt: translationPrompt,
        codexRunner: params.codexRunner,
        onUpdated: params.onUpdated,
      })
      translating = translationInFlight.has(cacheKey)
    }
  }

  return {
    terminalId: params.terminalId,
    agentKind: params.agentKind,
    promptId: prompt.id,
    headline: finalHeadline,
    ...(why ? { why } : {}),
    ...(finalImpact.length > 0 ? { impact: finalImpact } : {}),
    ...(previewKind ? { previewKind } : {}),
    question,
    excerpt: scrubMultiline(prompt.excerpt, 12, 900),
    diffOrCommandPreview,
    riskLevel,
    riskReasons,
    precedingFailure,
    choices: formatApprovalChoices(prompt.choices),
    ...(translating ? { translating: true } : {}),
  }
}

export async function waitForApprovalTranslationIdle(): Promise<void> {
  while (translationInFlight.size > 0) {
    await Promise.allSettled([...translationInFlight.values()])
  }
}

export function clearApprovalTranslationCacheForTests(): void {
  translationCache.clear()
  translationInFlight.clear()
  translationErrorAt.clear()
}
