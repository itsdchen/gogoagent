import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  SupervisorHudMilestone,
  SupervisorHudNarrative,
  SupervisorHudPhase,
  SupervisorHudStep,
} from '@gogoagent/shared'
import { auditDirForWorkstream } from './crossCheckAudit.js'
import { defaultCodexRunner, type CodexRunner } from './refineLessons.js'

export interface HudDialogueTurn {
  role: 'user' | 'assistant'
  text: string
  at?: string
}

export interface HudLiveActivity {
  kind: 'read' | 'mutate' | 'verify' | 'other'
  summary: string
  at?: string
  /** Set only for a known success or failure. */
  isError?: boolean
  unconfirmed?: 'unknown' | 'declined'
}

export interface ResolveHudNarrativeParams {
  workstreamId: string
  workstreamName: string
  savedGoal?: string
  turns: HudDialogueTurn[]
  recentActivities: HudLiveActivity[]
  agentSteps: SupervisorHudStep[]
  phase: SupervisorHudPhase
  activeApprovalHeadline?: string
  activeApprovalId?: string
  isAgentRunning: boolean
  baseAuditDir?: string
  enableCodex?: boolean
  codexRunner?: CodexRunner
  minIntervalMs?: number
  nowMs?: number
  onUpdated?: () => void
}

interface PersistedNarrativeRecord {
  version: 1
  workstreamId: string
  fingerprint: string
  goal: string
  savedGoal?: string
  steps: SupervisorHudMilestone[]
  updatedAt: string
}

interface WorkstreamNarrativeRuntime {
  record: PersistedNarrativeRecord | null
  diskLoaded: boolean
  diskLoadPromise: Promise<void> | null
  inFlight: Promise<void> | null
  cooldownTimer: ReturnType<typeof setTimeout> | null
  lastStartedAtMs: number
  lastErrorAtMs: number
  dirtyParams: ResolveHudNarrativeParams | null
}

const DEFAULT_MIN_INTERVAL_MS = 8_000
const ERROR_BACKOFF_MS = 30_000
const MAX_CACHED_WORKSTREAMS = 64
const MAX_STORED_STEPS = 12
const MAX_STEP_DETAILS = 5

const NARRATIVE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    goal: { type: 'string' },
    goalChanged: { type: 'boolean' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          previousId: { type: 'string' },
          summary: { type: 'string' },
          status: { type: 'string', enum: ['done', 'in_progress', 'upcoming'] },
          details: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        required: ['title', 'previousId', 'summary', 'status', 'details'],
      },
    },
  },
  required: ['goal', 'goalChanged', 'steps'],
}

const TRIVIAL_USER_TURN_RE = /^(?:y|yes|yep|yeah|ok|okay|sure|k|kk|go|go ahead|sounds good|looks good|do it|please|thanks|thank you|thx|continue|proceed|restart(?:ed|ing)?|try again|retry|done|great|nice|cool|fine|agreed|approved?)[.!?\s]*$/i

const runtimeByWorkstream = new Map<string, WorkstreamNarrativeRuntime>()

function getRuntime(workstreamId: string): WorkstreamNarrativeRuntime {
  let rt = runtimeByWorkstream.get(workstreamId)
  if (!rt) {
    if (runtimeByWorkstream.size >= MAX_CACHED_WORKSTREAMS) {
      const oldestKey = runtimeByWorkstream.keys().next().value
      if (oldestKey !== undefined) {
        const evicted = runtimeByWorkstream.get(oldestKey)
        if (evicted?.cooldownTimer) clearTimeout(evicted.cooldownTimer)
        runtimeByWorkstream.delete(oldestKey)
      }
    }
    rt = {
      record: null,
      diskLoaded: false,
      diskLoadPromise: null,
      inFlight: null,
      cooldownTimer: null,
      lastStartedAtMs: 0,
      lastErrorAtMs: 0,
      dirtyParams: null,
    }
    runtimeByWorkstream.set(workstreamId, rt)
  } else {
    // Refresh LRU order.
    runtimeByWorkstream.delete(workstreamId)
    runtimeByWorkstream.set(workstreamId, rt)
  }
  return rt
}

function cleanOneLine(text: string, maxLen: number): string {
  const collapsed = String(text ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (collapsed.length <= maxLen) return collapsed
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

function stableStepId(title: string, occurrence = 1): string {
  const norm = title.toLowerCase().trim()
  const key = occurrence > 1 ? `${norm}#${occurrence}` : norm
  const hash = createHash('sha1')
    .update(key)
    .digest('hex')
    .slice(0, 8)
  return `step-${hash}`
}

function assignStableStepIds(
  items: Array<Omit<SupervisorHudMilestone, 'id'> & { id?: string }>,
  previousGoalSteps: SupervisorHudMilestone[] = [],
): SupervisorHudMilestone[] {
  // A completed step can keep its ID while its old title is reused by a new step.
  const reserved = new Set([...previousGoalSteps, ...items].map(item => item.id))
  const used = new Set<string>()
  return items.map((item) => {
    let id = item.id
    if (!id || used.has(id)) {
      let occurrence = 1
      do {
        id = stableStepId(item.title, occurrence++)
      } while (reserved.has(id) || used.has(id))
    }
    used.add(id)
    return { ...item, id }
  })
}

function isActivePhase(phase: SupervisorHudPhase): boolean {
  return phase === 'editing' || phase === 'verifying' || phase === 'exploring' || phase === 'waiting_approval'
}

function narrativeDiskPath(workstreamId: string, baseAuditDir?: string): string {
  return path.join(auditDirForWorkstream(workstreamId, baseAuditDir), 'HUD_NARRATIVE.json')
}

async function loadDiskRecord(workstreamId: string, baseAuditDir?: string): Promise<PersistedNarrativeRecord | null> {
  try {
    const raw = await readFile(narrativeDiskPath(workstreamId, baseAuditDir), 'utf8')
    const parsed = JSON.parse(raw) as Partial<PersistedNarrativeRecord>
    if (
      parsed
      && parsed.version === 1
      && typeof parsed.goal === 'string'
      && parsed.goal.trim()
      && Array.isArray(parsed.steps)
      && typeof parsed.fingerprint === 'string'
    ) {
      const steps = assignStableStepIds(
        parsed.steps
          .filter((s): s is SupervisorHudMilestone =>
            Boolean(s && typeof s.title === 'string' && s.title.trim()))
          .slice(-MAX_STORED_STEPS)
          .map((s) => ({
            id: typeof s.id === 'string' && s.id ? s.id : undefined,
            title: cleanOneLine(s.title, 90),
            summary: typeof s.summary === 'string' ? cleanOneLine(s.summary, 200) : undefined,
            status: s.status === 'done' || s.status === 'in_progress' || s.status === 'upcoming' ? s.status : 'done',
            details: Array.isArray(s.details)
              ? s.details.filter((d): d is string => typeof d === 'string' && Boolean(d.trim())).slice(0, MAX_STEP_DETAILS)
              : undefined,
          })),
      )
      return {
        version: 1,
        workstreamId,
        fingerprint: parsed.fingerprint,
        goal: cleanOneLine(parsed.goal, 120),
        ...(typeof parsed.savedGoal === 'string' && parsed.savedGoal.trim() ? { savedGoal: cleanOneLine(parsed.savedGoal, 110) } : {}),
        steps,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      }
    }
  } catch {
    // Missing or unreadable cache is fine.
  }
  return null
}

async function saveDiskRecord(record: PersistedNarrativeRecord, baseAuditDir?: string): Promise<void> {
  try {
    const dir = auditDirForWorkstream(record.workstreamId, baseAuditDir)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(
      narrativeDiskPath(record.workstreamId, baseAuditDir),
      `${JSON.stringify(record, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    )
  } catch {
    // Cache persistence is best-effort.
  }
}

export function groupActivitiesIntoCompactDetails(activities: HudLiveActivity[]): string[] {
  if (activities.length === 0) return []
  const out: string[] = []
  let readCount = 0
  const readFiles = new Set<string>()
  const editedFiles = new Set<string>()
  const verifyCommands: string[] = []
  const otherItems: string[] = []

  for (const act of activities.slice(-16)) {
    const sum = cleanOneLine(act.summary, 90)
    if (!sum) continue
    if (act.unconfirmed) {
      const label = sum + (act.unconfirmed === 'declined' ? ' (declined)' : ' (outcome unknown)')
      const items = act.kind === 'verify' ? verifyCommands : otherItems
      if (!items.includes(label)) items.push(label)
    } else if (act.kind === 'read') {
      readCount += 1
      const file = sum.match(/^Read (.+)$/i)?.[1]
      if (file) readFiles.add(path.basename(file))
    } else if (act.kind === 'mutate') {
      const m = sum.match(/^(?:Edit|Write|Patch)\s+(.+)$/i)
      if (act.isError === undefined) {
        const label = sum + ' (pending)'
        if (!otherItems.includes(label)) otherItems.push(label)
      } else if (act.isError) {
        const label = cleanOneLine(sum, 70) + ' (failed)'
        if (!otherItems.includes(label)) otherItems.push(label)
      } else if (m) {
        for (const file of m[1].split(', ')) editedFiles.add(path.basename(file.trim()))
      } else editedFiles.add(sum)
    } else if (act.kind === 'verify') {
      const short = sum.split(': ')[0].trim()
      const label = short + (act.isError ? ' (failed)' : act.isError === false ? ' (finished)' : ' (running)')
      if (!verifyCommands.includes(label)) verifyCommands.push(label)
    } else if (!otherItems.includes(sum)) {
      otherItems.push(sum)
    }
  }

  if (editedFiles.size > 0) {
    const list = [...editedFiles]
    out.push(
      list.length <= 3
        ? `Edited ${list.join(', ')}`
        : `Edited ${list.slice(0, 2).join(', ')} +${list.length - 2} more`,
    )
  }
  if (verifyCommands.length > 0) {
    out.push('Checks: ' + verifyCommands.slice(-3).join(', ') + (verifyCommands.length > 3 ? ' + more' : ''))
  }
  if (readCount > 0) {
    const names = [...readFiles].slice(-3).join(', ')
    const label = readCount === 1 ? 'Inspected 1 file' : `Inspected ${readCount} files`
    out.push(names ? label + ' · ' + names : label)
  }
  for (const item of otherItems.slice(-2)) {
    out.push(item)
  }
  return out.slice(0, MAX_STEP_DETAILS)
}

function summarizeLiveNowTitle(params: ResolveHudNarrativeParams): string {
  const activeAgentStep = params.agentSteps.find((s) => s.status === 'in_progress')
  if (activeAgentStep?.title) return cleanOneLine(activeAgentStep.title, 76)
  if (params.activeApprovalHeadline) return 'Waiting for approval'
  return isActivePhase(params.phase) ? 'Working on the current request' : 'Recent activity'
}

// Questions attach to the ID. A generic label can recur across unrelated
// requests, while new tool output in the same request should keep its ID.
function temporaryStepId(params: ResolveHudNarrativeParams, title: string): string {
  const request = params.turns.slice().reverse().find(turn => turn.role === 'user')
  return stableStepId(JSON.stringify(['temporary', title, request?.at, request?.text ?? params.savedGoal, params.activeApprovalId]))
}

function inferHeuristicGoal(params: ResolveHudNarrativeParams): string {
  // Prefer the most recent substantive user turn (ignoring tiny acks like "yes" / "ok").
  for (let i = params.turns.length - 1; i >= 0; i -= 1) {
    const turn = params.turns[i]
    if (turn.role !== 'user') continue
    const cleaned = cleanOneLine(turn.text, 110)
    if (!cleaned || cleaned.length < 14 || TRIVIAL_USER_TURN_RE.test(cleaned)) continue
    return cleaned
  }
  if (params.savedGoal && params.savedGoal.trim()) {
    return cleanOneLine(params.savedGoal, 110)
  }
  return cleanOneLine(params.workstreamName || 'Current workstream', 110)
}

function buildHeuristicNarrative(params: ResolveHudNarrativeParams, nowIso: string): SupervisorHudNarrative {
  const goal = inferHeuristicGoal(params)
  const groupedDetails = groupActivitiesIntoCompactDetails(params.recentActivities)
  let steps: SupervisorHudMilestone[] = []

  if (params.agentSteps.length > 0) {
    steps = assignStableStepIds(
      params.agentSteps.slice(-MAX_STORED_STEPS).map((s) => ({
        title: cleanOneLine(s.title, 80),
        status: s.status === 'pending' ? 'upcoming' : s.status,
        details: s.status === 'in_progress' && groupedDetails.length > 0 ? groupedDetails : undefined,
      })),
    )
  } else if (
    isActivePhase(params.phase)
    || params.recentActivities.length > 0
  ) {
    const active = isActivePhase(params.phase)
    const title = summarizeLiveNowTitle(params)
    steps = [
      {
        id: temporaryStepId(params, title),
        title,
        status: active ? 'in_progress' : 'done',
        details: groupedDetails.length > 0 ? groupedDetails : undefined,
      },
    ]
  }

  return {
    goal,
    steps: ensureApprovalAnchorStep(steps, params, groupedDetails),
    source: 'heuristic',
    updatedAt: nowIso,
  }
}

function insertBeforeUpcoming(
  steps: SupervisorHudMilestone[],
  step: SupervisorHudMilestone,
): SupervisorHudMilestone[] {
  const upcomingIdx = steps.findIndex((s) => s.status === 'upcoming')
  if (upcomingIdx < 0) return [...steps, step]
  return [...steps.slice(0, upcomingIdx), step, ...steps.slice(upcomingIdx)]
}

function ensureApprovalAnchorStep(
  steps: SupervisorHudMilestone[],
  params: ResolveHudNarrativeParams,
  groupedDetails: string[],
): SupervisorHudMilestone[] {
  if (!params.activeApprovalHeadline) return steps
  if (steps.some((s) => s.status === 'in_progress')) return steps
  const title = summarizeLiveNowTitle(params)
  return insertBeforeUpcoming(steps, {
    id: temporaryStepId(params, title),
    title,
    status: 'in_progress',
    details: groupedDetails.length > 0 ? groupedDetails : undefined,
  })
}

function computeNarrativeFingerprint(params: ResolveHudNarrativeParams): string {
  const compactTurns = params.turns.slice(-14).map((t) => `${t.role}:${cleanOneLine(t.text, 320)}`)
  const compactSteps = params.agentSteps.map((s) => `${s.status}:${s.title}`)
  // File reads and edits refresh the local disclosure, not the model. A check
  // returning a result, a plan change, or a progress report can change the story.
  const outcomes = params.recentActivities
    .filter(a => a.kind === 'verify' && (a.isError !== undefined || a.unconfirmed))
    .slice(-6).map(a => [cleanOneLine(a.summary, 90), a.unconfirmed ?? a.isError])
  return createHash('sha1')
    .update(JSON.stringify({
      goal: params.savedGoal,
      turns: compactTurns,
      steps: compactSteps,
      outcomes,
      phaseBucket: isActivePhase(params.phase) ? 'active' : 'settled',
    }))
    .digest('hex')
    .slice(0, 16)
}

function buildNarrativePrompt(
  params: ResolveHudNarrativeParams,
  previous: PersistedNarrativeRecord | null,
): string {
  const recentTurns = params.turns.slice(-14).map((t, idx) => {
    const label = t.role === 'user' ? 'USER' : 'AGENT'
    return `${idx + 1}. ${label}: ${cleanOneLine(t.text, 520)}`
  })
  const groupedActs = groupActivitiesIntoCompactDetails(params.recentActivities)
  const activeStepsText = params.agentSteps.length > 0
    ? params.agentSteps.map((s) => `- [${s.status}] ${s.title}`).join('\n')
    : '(none reported)'

  const prevBlock = previous
    ? [
        `Previous HUD state (preserve continuity unless the goal pivoted):`,
        `Goal: ${previous.goal}`,
        `Steps:`,
        ...(previous.steps.length > 0
          ? previous.steps.map(s => JSON.stringify(s))
          : ['- (none)']),
      ].join('\n')
    : 'Previous HUD state: (none yet)'

  return [
    `You are updating a minimal side-panel copilot HUD for a human steering an AI coding agent.`,
    `Your job is to produce ONLY:`,
    `1. "goal": ONE crisp sentence (max 85 chars) stating what the user and agent are currently trying to accomplish.`,
    `   - Infer the goal from BOTH the user's prompts AND the agent's clarifications/proposals/responses.`,
    `   - If the user replied "yes", "ok", "1", or "let's start", incorporate what they actually agreed to from the surrounding dialogue.`,
    `2. "goalChanged": true ONLY if the user clearly finished/abandoned the previous goal and pivoted to a distinct new goal. When true, start a fresh step list for the new goal only.`,
    `3. "steps": A short sequence of meaningful milestones. Aim for three visible steps: the last outcome, current work and at most one agreed next step. Retain earlier completed milestones for expansion (up to ten total).`,
    `   - Each step title must be short (4 to 9 words, max 72 chars), concrete, and human-readable (never raw tool calls like "Ran grep" or "Read lines 1-200").`,
    `   - Group related micro-work and rapid back-to-back approvals/commands into ONE logical milestone (e.g. typecheck + build + smoke test = "Verify desktop build and smoke tests").`,
    `   - Keep the current title and goal verbatim while the same problem is being investigated. Change milestones only for a new objective, a change in approach or completion. A file read, edit or rerun alone is not a milestone.`,
    `   - "previousId" is the exact id of the same previous milestone, including when its status changes. Use "" for new milestones or a new goal.`,
    `   - "summary" is one short sentence about what was learned, why it matters or what is being tested. Keep it unchanged unless the evidence changes. Use "" if unknown or redundant. Never expose private reasoning.`,
    `   - "details" is for expansion only. List up to five concrete actions, edited files and check results supported by the evidence for THAT milestone. Never assume success from a command being started. Use [] if unknown.`,
    `   - Use status "done" for completed milestones, at most ONE "in_progress" for what the agent is trying to do RIGHT NOW ("Now"), and "upcoming" ONLY for concrete next steps explicitly agreed upon (do not invent filler upcoming steps).`,
    `   - If the agent is currently idle/waiting for the user with no active work or approval pause, mark completed milestones "done" and do not fabricate a fake "in_progress" step.`,
    ``,
    `Workstream: ${cleanOneLine(params.workstreamName, 80)}`,
    params.savedGoal ? `Workstream note goal: ${cleanOneLine(params.savedGoal, 110)}` : '',
    `Current live phase: ${params.phase}${params.activeApprovalHeadline ? ` (paused waiting approval: ${cleanOneLine(params.activeApprovalHeadline, 90)})` : ''}`,
    ``,
    prevBlock,
    ``,
    `Recent conversation (oldest -> newest):`,
    ...(recentTurns.length > 0 ? recentTurns : ['(no dialogue turns captured yet)']),
    ``,
    `Grouped recent agent tool activity:`,
    ...(groupedActs.length > 0 ? groupedActs.map((a) => `- ${a}`) : ['- (none)']),
    ``,
    `Agent self-reported steps (optional hint only):`,
    activeStepsText,
    ``,
    `Respond ONLY with JSON matching the provided schema. Do not run tools or inspect files.`,
  ].filter(Boolean).join('\n')
}

function parseCodexNarrativeResponse(
  raw: string,
  previous: PersistedNarrativeRecord | null,
  savedGoal?: string,
): {
  goal: string
  goalChanged: boolean
  steps: SupervisorHudMilestone[]
} | null {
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
  const goal = typeof obj.goal === 'string' ? cleanOneLine(obj.goal, 110) : ''
  if (!goal) return null
  const goalChanged = obj.goalChanged === true
  const rawSteps = Array.isArray(obj.steps) ? obj.steps : []
  const rawBuilt: Array<Omit<SupervisorHudMilestone, 'id'> & { id?: string }> = []
  const prior = new Map((goalChanged ? [] : previous?.steps ?? []).map(s => [s.id, s]))
  let seenInProgress = false
  let continuingGoal = false
  for (let i = 0; i < rawSteps.length && rawBuilt.length < MAX_STORED_STEPS; i += 1) {
    const item = rawSteps[i]
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const title = typeof rec.title === 'string' ? cleanOneLine(rec.title, 80) : ''
    if (!title) continue
    let status: SupervisorHudMilestone['status'] =
      rec.status === 'done' || rec.status === 'in_progress' || rec.status === 'upcoming'
        ? rec.status
        : 'done'
    if (status === 'in_progress') {
      if (seenInProgress) status = 'upcoming'
      else seenInProgress = true
    }
    const details = Array.isArray(rec.details)
      ? rec.details
          .filter((d): d is string => typeof d === 'string' && Boolean(d.trim()))
          .map((d) => cleanOneLine(d, 90))
          .slice(0, MAX_STEP_DETAILS)
      : []
    const match = typeof rec.previousId === 'string' ? prior.get(rec.previousId) : undefined
    if (match) prior.delete(match.id)
    const continuing = match?.status === 'in_progress' && status === 'in_progress'
    if (continuing) continuingGoal = true
    const summary = typeof rec.summary === 'string' ? cleanOneLine(rec.summary, 200) : ''
    rawBuilt.push({
      id: match?.id,
      title: continuing ? match.title : title,
      summary: summary || (continuing ? match.summary : undefined),
      status,
      details: details.length ? details : match?.details,
    })
  }
  const savedGoalChanged = cleanOneLine(savedGoal ?? '', 110) !== cleanOneLine(previous?.savedGoal ?? '', 110)
  return {
    goal: continuingGoal && previous && !savedGoalChanged ? previous.goal : goal,
    goalChanged,
    steps: assignStableStepIds(rawBuilt, goalChanged ? previous?.steps : undefined),
  }
}

function overlayLiveStateOnCachedRecord(
  record: PersistedNarrativeRecord,
  fingerprint: string,
  params: ResolveHudNarrativeParams,
  updating: boolean,
): SupervisorHudNarrative {
  const groupedDetails = groupActivitiesIntoCompactDetails(params.recentActivities)
  let steps: SupervisorHudMilestone[] = record.steps.map((s) => ({
    ...s,
    ...(s.details ? { details: [...s.details] } : {}),
  }))

  const isStale = record.fingerprint !== fingerprint
  const isActivelyWorking = isActivePhase(params.phase)

  if (isActivelyWorking) {
    const activeIdx = steps.findIndex((s) => s.status === 'in_progress')
    if (activeIdx >= 0) {
      // This turn can span multiple milestones. Keep its live actions separate
      // from evidence attributed to this milestone, and out of the disk cache.
      const active = steps[activeIdx]
      const recent = groupedDetails.filter(d => !active.details?.includes(d))
      if (recent.length) active.recentActivity = recent
    } else if (isStale || !steps.length || groupedDetails.length > 0) {
      const liveTitle = summarizeLiveNowTitle(params)
      steps = insertBeforeUpcoming(steps, {
        id: temporaryStepId(params, liveTitle),
        title: liveTitle,
        status: 'in_progress',
        ...(groupedDetails.length > 0 ? { details: groupedDetails } : {}),
      })
    }
  }

  steps = ensureApprovalAnchorStep(steps, params, groupedDetails)

  return {
    goal: record.goal,
    steps: steps.slice(-MAX_STORED_STEPS),
    source: 'codex',
    ...(updating ? { updating: true } : {}),
    updatedAt: record.updatedAt,
  }
}

function scheduleCodexRefresh(
  rt: WorkstreamNarrativeRuntime,
  params: ResolveHudNarrativeParams,
  fingerprint: string,
  nowMs: number,
): void {
  const minInterval = params.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS
  if (rt.inFlight) {
    rt.dirtyParams = params
    return
  }
  if (rt.lastErrorAtMs > 0 && nowMs - rt.lastErrorAtMs < ERROR_BACKOFF_MS) return

  const elapsed = nowMs - rt.lastStartedAtMs
  if (rt.lastStartedAtMs > 0 && elapsed < minInterval) {
    rt.dirtyParams = params
    if (!rt.cooldownTimer) {
      const remainingMs = Math.max(10, minInterval - elapsed)
      rt.cooldownTimer = setTimeout(() => {
        rt.cooldownTimer = null
        const pending = rt.dirtyParams
        rt.dirtyParams = null
        if (!pending) return
        const nextFp = computeNarrativeFingerprint(pending)
        if (nextFp !== rt.record?.fingerprint) {
          scheduleCodexRefresh(rt, pending, nextFp, Date.now())
        }
      }, remainingMs)
      rt.cooldownTimer.unref()
    }
    return
  }

  if (rt.cooldownTimer) {
    clearTimeout(rt.cooldownTimer)
    rt.cooldownTimer = null
  }

  const runner = params.codexRunner ?? defaultCodexRunner
  rt.lastStartedAtMs = nowMs
  rt.dirtyParams = null

  const runPromise = (async () => {
    const schemaDir = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-hud-schema-'))
    const schemaPath = path.join(schemaDir, 'schema.json')
    try {
      await writeFile(schemaPath, JSON.stringify(NARRATIVE_OUTPUT_SCHEMA), { encoding: 'utf8', mode: 0o600 })
      const prompt = buildNarrativePrompt(params, rt.record)
      const raw = await runner({ prompt, schemaPath })
      const parsed = parseCodexNarrativeResponse(raw, rt.record, params.savedGoal)
      if (!parsed) {
        rt.lastErrorAtMs = Date.now()
        return
      }
      const normalizedSavedGoal = params.savedGoal?.trim() ? cleanOneLine(params.savedGoal, 110) : undefined
      const nextRecord: PersistedNarrativeRecord = {
        version: 1,
        workstreamId: params.workstreamId,
        fingerprint,
        goal: parsed.goal,
        ...(normalizedSavedGoal ? { savedGoal: normalizedSavedGoal } : {}),
        steps: parsed.steps,
        updatedAt: new Date().toISOString(),
      }
      rt.record = nextRecord
      rt.lastErrorAtMs = 0
      await saveDiskRecord(nextRecord, params.baseAuditDir)
      params.onUpdated?.()
    } catch {
      rt.lastErrorAtMs = Date.now()
    } finally {
      await rm(schemaDir, { recursive: true, force: true }).catch(() => undefined)
      rt.inFlight = null
      const pending = rt.dirtyParams
      rt.dirtyParams = null
      if (pending) {
        const nextFp = computeNarrativeFingerprint(pending)
        if (nextFp !== rt.record?.fingerprint) {
          scheduleCodexRefresh(rt, pending, nextFp, Date.now())
        }
      }
    }
  })()

  rt.inFlight = runPromise
}

export async function resolveHudNarrative(params: ResolveHudNarrativeParams): Promise<SupervisorHudNarrative> {
  const nowMs = params.nowMs ?? Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const rt = getRuntime(params.workstreamId)

  if (!rt.diskLoaded) {
    if (!rt.diskLoadPromise) {
      rt.diskLoadPromise = loadDiskRecord(params.workstreamId, params.baseAuditDir)
        .then((rec) => {
          if (!rt.record && rec) rt.record = rec
          rt.diskLoaded = true
        })
        .finally(() => {
          rt.diskLoadPromise = null
        })
    }
    await rt.diskLoadPromise
  }

  const hasSignal = params.turns.length > 0 || params.recentActivities.length > 0 || params.agentSteps.length > 0
  const fingerprint = computeNarrativeFingerprint(params)

  if (params.enableCodex && hasSignal && rt.record?.fingerprint !== fingerprint) {
    scheduleCodexRefresh(rt, params, fingerprint, nowMs)
  }

  const updating = Boolean(rt.inFlight || rt.cooldownTimer)
  if (rt.record) {
    return overlayLiveStateOnCachedRecord(rt.record, fingerprint, params, updating)
  }

  const heuristic = buildHeuristicNarrative(params, nowIso)
  return updating ? { ...heuristic, updating: true } : heuristic
}

export async function waitForHudNarrativeIdle(workstreamId: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    const rt = runtimeByWorkstream.get(workstreamId)
    if (!rt) return
    if (rt.diskLoadPromise) {
      await rt.diskLoadPromise.catch(() => undefined)
      continue
    }
    if (rt.inFlight) {
      await rt.inFlight.catch(() => undefined)
      continue
    }
    if (rt.cooldownTimer) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      continue
    }
    return
  }
}

export function clearHudNarrativeCacheForTests(workstreamId?: string): void {
  if (workstreamId) {
    const rt = runtimeByWorkstream.get(workstreamId)
    if (rt?.cooldownTimer) clearTimeout(rt.cooldownTimer)
    runtimeByWorkstream.delete(workstreamId)
    return
  }
  for (const rt of runtimeByWorkstream.values()) {
    if (rt.cooldownTimer) clearTimeout(rt.cooldownTimer)
  }
  runtimeByWorkstream.clear()
}
