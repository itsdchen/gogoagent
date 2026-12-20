import type {
  HealthResponse,
  Project,
  WorkstreamDocument,
  WorkstreamDocumentSections,
  WorkstreamView,
} from '@gogoagent/shared'

const PROJECT_REFRESH_ACTIVITY_PATTERN = /title|Renamed|terminal|Updated|Imported|Auto-updated|Staged|Deep check|Cross-check/i

export interface MarkViewedCheckInput {
  project?: Project
  terminalId?: string
  terminalActivityTimestamps?: Array<string | undefined>
  documentUpdatedAt?: string
}

export function needsMarkViewedWrite(input: MarkViewedCheckInput): boolean {
  const { project, terminalId, terminalActivityTimestamps, documentUpdatedAt } = input
  if (!project) return true
  if (project.archivedAt) return false
  const existing = project.view
  if (!existing?.viewedAt) return true
  if (project.newSinceLastView) return true
  if (terminalId && existing.terminalId !== terminalId) return true
  if (project.lastUpdatedAt && project.lastUpdatedAt > existing.viewedAt) return true
  if (project.state?.updatedAt && project.state.updatedAt > existing.viewedAt) return true
  if (documentUpdatedAt && documentUpdatedAt > existing.viewedAt) return true
  if (terminalActivityTimestamps) {
    for (const timestamp of terminalActivityTimestamps) {
      if (timestamp && timestamp > existing.viewedAt) return true
    }
  }
  return false
}

export interface WorkstreamViewWriterDeps {
  sendMarkViewed: (projectId: string, terminalId?: string) => Promise<{ view: WorkstreamView; revision?: number }>
  getCheckInput: (projectId: string, terminalId?: string, overrideProject?: Project, overrideDocUpdatedAt?: string) => MarkViewedCheckInput
  onApplied: (projectId: string, view: WorkstreamView, revision?: number) => void
}

interface PendingViewRequest {
  terminalId?: string
  overrideProject?: Project
  overrideDocUpdatedAt?: string
  callbacks: Array<(view: WorkstreamView) => void>
}

export class WorkstreamViewWriter {
  private queue: Promise<void> = Promise.resolve()
  private readonly activeWorkstreams = new Set<string>()
  private readonly pendingByWorkstream = new Map<string, PendingViewRequest>()

  constructor(private readonly deps: WorkstreamViewWriterDeps) {}

  request(
    projectId: string,
    terminalId?: string,
    options: {
      project?: Project
      documentUpdatedAt?: string
      onMarked?: (view: WorkstreamView) => void
    } = {},
  ): void {
    if (this.activeWorkstreams.has(projectId)) {
      const existingPending = this.pendingByWorkstream.get(projectId)
      const callbacks = existingPending ? [...existingPending.callbacks] : []
      if (options.onMarked) callbacks.push(options.onMarked)
      this.pendingByWorkstream.set(projectId, {
        terminalId: terminalId ?? existingPending?.terminalId,
        overrideProject: options.project ?? existingPending?.overrideProject,
        overrideDocUpdatedAt: maxTimestamp(options.documentUpdatedAt, existingPending?.overrideDocUpdatedAt),
        callbacks,
      })
      return
    }

    const checkInput = this.deps.getCheckInput(projectId, terminalId, options.project, options.documentUpdatedAt)
    if (!needsMarkViewedWrite(checkInput)) return

    this.activeWorkstreams.add(projectId)
    const initialRequest: PendingViewRequest = {
      terminalId,
      overrideProject: options.project,
      overrideDocUpdatedAt: options.documentUpdatedAt,
      callbacks: options.onMarked ? [options.onMarked] : [],
    }
    this.enqueue(projectId, initialRequest)
  }

  private enqueue(projectId: string, request: PendingViewRequest): void {
    const run = this.queue.then(async () => {
      let current: PendingViewRequest | undefined = request
      let firstAttempt = true
      try {
        while (current) {
          const effectiveTerminal = current.terminalId
          if (!firstAttempt) {
            const checkInput = this.deps.getCheckInput(
              projectId,
              effectiveTerminal,
              current.overrideProject,
              current.overrideDocUpdatedAt,
            )
            if (!needsMarkViewedWrite(checkInput)) {
              current = this.popPending(projectId)
              continue
            }
          }
          firstAttempt = false
          const { view, revision } = await this.deps.sendMarkViewed(projectId, effectiveTerminal)
          this.deps.onApplied(projectId, view, revision)
          for (const callback of current.callbacks) {
            callback(view)
          }
          current = this.popPending(projectId)
        }
      } catch {
        // Ignore transient sidecar errors while recording view state.
      } finally {
        const trailing = this.popPending(projectId)
        if (trailing) {
          this.enqueue(projectId, trailing)
        } else {
          this.activeWorkstreams.delete(projectId)
        }
      }
    })
    this.queue = run.catch(() => undefined)
  }

  private popPending(projectId: string): PendingViewRequest | undefined {
    const next = this.pendingByWorkstream.get(projectId)
    if (next) this.pendingByWorkstream.delete(projectId)
    return next
  }

  async whenIdle(): Promise<void> {
    while (true) {
      const currentQueue = this.queue
      await currentQueue
      if (this.queue === currentQueue && this.activeWorkstreams.size === 0) return
    }
  }
}

function maxTimestamp(a?: string, b?: string): string | undefined {
  if (!a) return b
  if (!b) return a
  return a > b ? a : b
}

export type HealthPollOutcome = 'recover' | 'seed_only' | 'refresh_projects' | 'noop'

export class HealthPollTracker {
  private initialHealthSynced = false
  private sidecarWasUnreachable = false
  private lastWorkstreamViewRevision: number | null = null
  private lastActivityRenderedAt: string | null = null

  markUnreachable(): void {
    this.sidecarWasUnreachable = true
  }

  isUnreachable(): boolean {
    return this.sidecarWasUnreachable
  }

  noteSelfViewRevision(revision?: number): void {
    if (
      typeof revision === 'number'
      && this.lastWorkstreamViewRevision !== null
      && revision === this.lastWorkstreamViewRevision + 1
    ) {
      this.lastWorkstreamViewRevision = revision
    }
  }

  onSuccess(health: Pick<HealthResponse, 'workstreamViewRevision' | 'lastActivity'>): {
    outcome: HealthPollOutcome
    recovered: boolean
  } {
    const recovered = this.sidecarWasUnreachable
    this.sidecarWasUnreachable = false
    const activity = health.lastActivity

    if (recovered) {
      this.initialHealthSynced = true
      if (typeof health.workstreamViewRevision === 'number') {
        this.lastWorkstreamViewRevision = health.workstreamViewRevision
      }
      this.lastActivityRenderedAt = activity?.at ?? null
      return { outcome: 'recover', recovered: true }
    }

    if (!this.initialHealthSynced) {
      this.initialHealthSynced = true
      if (typeof health.workstreamViewRevision === 'number') {
        this.lastWorkstreamViewRevision = health.workstreamViewRevision
      }
      this.lastActivityRenderedAt = activity?.at ?? null
      return { outcome: 'seed_only', recovered: false }
    }

    let shouldRefresh = false
    if (typeof health.workstreamViewRevision === 'number') {
      if (this.lastWorkstreamViewRevision !== null && health.workstreamViewRevision !== this.lastWorkstreamViewRevision) {
        shouldRefresh = true
      }
      this.lastWorkstreamViewRevision = health.workstreamViewRevision
    }
    if (activity && this.lastActivityRenderedAt !== activity.at) {
      this.lastActivityRenderedAt = activity.at
      if (PROJECT_REFRESH_ACTIVITY_PATTERN.test(activity.label)) {
        shouldRefresh = true
      }
    }

    return {
      outcome: shouldRefresh ? 'refresh_projects' : 'noop',
      recovered: false,
    }
  }
}

export interface ArchiveUndoEntry {
  seq: number
  project: Project
}

export class ArchiveUndoTracker {
  private nextSeq = 1
  private entries: ArchiveUndoEntry[] = []

  beginArchive(): number {
    return this.nextSeq++
  }

  completeArchive(seq: number, project: Project): Project | null {
    this.entries = this.entries.filter((entry) => entry.project.id !== project.id)
    this.entries.push({ seq, project })
    this.entries.sort((a, b) => a.seq - b.seq)
    return this.current()
  }

  failArchive(seq: number): Project | null {
    this.entries = this.entries.filter((entry) => entry.seq !== seq)
    return this.current()
  }

  markRestored(projectId: string): Project | null {
    this.entries = this.entries.filter((entry) => entry.project.id !== projectId)
    return this.current()
  }

  current(): Project | null {
    return this.entries.length ? this.entries[this.entries.length - 1].project : null
  }

  clear(): void {
    this.entries = []
  }
}

export class WorkstreamVisitTracker {
  private history: string[] = []

  recordVisit(workstreamId: string): void {
    if (!workstreamId) return
    this.history = [workstreamId, ...this.history.filter((id) => id !== workstreamId)]
  }

  previousTarget(currentId: string | null, isEligible: (id: string) => boolean): string | null {
    for (const id of this.history) {
      if (id === currentId) continue
      if (isEligible(id)) return id
    }
    return null
  }

  recentIds(excludeId?: string | null): string[] {
    if (!excludeId) return [...this.history]
    return this.history.filter((id) => id !== excludeId)
  }

  clear(): void {
    this.history = []
  }
}

export function buildQuickSwitchOrder(options: {
  sidebarProjectIds: string[]
  recentProjectIds: string[]
  currentProjectId: string | null
  limit?: number
}): string[] {
  const { sidebarProjectIds, recentProjectIds, currentProjectId, limit = 20 } = options
  const available = new Set(sidebarProjectIds)
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of recentProjectIds) {
    if (id === currentProjectId || !available.has(id) || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  for (const id of sidebarProjectIds) {
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result.slice(0, limit)
}

export interface WaitingWorkstreamEntry {
  workstreamId: string
  terminalIds: string[]
  waitingTerminalIds: string[]
}

export interface WaitingJumpTarget {
  workstreamId: string
  terminalId: string
}

export function findNextWaitingTarget(options: {
  entries: WaitingWorkstreamEntry[]
  currentWorkstreamId: string | null
  currentTerminalId: string | null
  currentViewIsTerminal: boolean
}): WaitingJumpTarget | null {
  const { entries, currentWorkstreamId, currentTerminalId, currentViewIsTerminal } = options
  if (!entries.length) return null

  const candidates: WaitingJumpTarget[] = []
  const currentIndex = currentWorkstreamId
    ? entries.findIndex((entry) => entry.workstreamId === currentWorkstreamId)
    : -1

  if (currentIndex < 0) {
    for (const entry of entries) {
      for (const terminalId of entry.waitingTerminalIds) {
        candidates.push({ workstreamId: entry.workstreamId, terminalId })
      }
    }
    return candidates[0] ?? null
  }

  const currentEntry = entries[currentIndex]
  const waitingSet = new Set(currentEntry.waitingTerminalIds)
  const trailingSameWorkstream: WaitingJumpTarget[] = []

  if (currentViewIsTerminal && currentTerminalId) {
    const orderedIds = currentEntry.terminalIds.length
      ? currentEntry.terminalIds
      : currentEntry.waitingTerminalIds
    const curTermIdx = orderedIds.indexOf(currentTerminalId)
    if (curTermIdx >= 0) {
      for (let i = curTermIdx + 1; i < orderedIds.length; i += 1) {
        if (waitingSet.has(orderedIds[i])) {
          candidates.push({ workstreamId: currentEntry.workstreamId, terminalId: orderedIds[i] })
        }
      }
      for (let i = 0; i < curTermIdx; i += 1) {
        if (waitingSet.has(orderedIds[i])) {
          trailingSameWorkstream.push({ workstreamId: currentEntry.workstreamId, terminalId: orderedIds[i] })
        }
      }
    } else {
      for (const terminalId of currentEntry.waitingTerminalIds) {
        if (terminalId !== currentTerminalId) {
          candidates.push({ workstreamId: currentEntry.workstreamId, terminalId })
        }
      }
    }
  } else {
    for (const terminalId of currentEntry.waitingTerminalIds) {
      candidates.push({ workstreamId: currentEntry.workstreamId, terminalId })
    }
  }

  for (let i = currentIndex + 1; i < entries.length; i += 1) {
    for (const terminalId of entries[i].waitingTerminalIds) {
      candidates.push({ workstreamId: entries[i].workstreamId, terminalId })
    }
  }
  for (let i = 0; i < currentIndex; i += 1) {
    for (const terminalId of entries[i].waitingTerminalIds) {
      candidates.push({ workstreamId: entries[i].workstreamId, terminalId })
    }
  }
  candidates.push(...trailingSameWorkstream)

  return candidates[0] ?? null
}

export interface TextFieldSelection {
  start: number
  end: number
  scrollTop: number
}

export interface AskDraftState {
  text: string
  mode: 'answer' | 'rewrite'
  section: keyof WorkstreamDocumentSections
  drawerOpen: boolean
  selection: TextFieldSelection
  generation: number
}

export interface DocumentDraftReviewMeta {
  section: keyof WorkstreamDocumentSections
  original: string
  sourceKey?: string
  initialProposal?: string
}

export interface DocumentDraftSnapshot {
  document: WorkstreamDocument
  baseRevision: number
  baseSections: WorkstreamDocumentSections
  draftVersion: number
  review?: DocumentDraftReviewMeta
  sections: WorkstreamDocumentSections
  activeField: keyof WorkstreamDocumentSections
  selections: Partial<Record<keyof WorkstreamDocumentSections, TextFieldSelection>>
  pageScrollTop: number
  conflictRevision?: number
  conflictSections?: Partial<Record<keyof WorkstreamDocumentSections, string>>
}

export interface DocumentDraftState extends DocumentDraftSnapshot {
  suspendedManualDraft?: DocumentDraftSnapshot
}

export interface WorkstreamPlaceSnapshot {
  view: 'overview' | 'terminal' | 'reader' | 'activity'
  focusTarget: 'ask' | 'document' | 'terminal' | 'reader' | 'view-tab' | 'none'
  documentField?: keyof WorkstreamDocumentSections
  terminalId?: string | null
  askDrawerOpen?: boolean
}

export class WorkstreamDraftStore {
  private readonly askDrafts = new Map<string, AskDraftState>()
  private readonly documentDrafts = new Map<string, DocumentDraftState>()
  private readonly placeSnapshots = new Map<string, WorkstreamPlaceSnapshot>()

  private key(hostKey: string, workstreamId: string): string {
    return `${hostKey}::${workstreamId}`
  }

  getAsk(hostKey: string, workstreamId: string): AskDraftState | undefined {
    return this.askDrafts.get(this.key(hostKey, workstreamId))
  }

  setAsk(hostKey: string, workstreamId: string, draft: AskDraftState): void {
    this.askDrafts.set(this.key(hostKey, workstreamId), draft)
  }

  clearAsk(hostKey: string, workstreamId: string): void {
    this.askDrafts.delete(this.key(hostKey, workstreamId))
  }

  hasAskDraftText(hostKey: string, workstreamId: string): boolean {
    const draft = this.getAsk(hostKey, workstreamId)
    return Boolean(draft && draft.text.trim().length > 0)
  }

  getDocument(hostKey: string, workstreamId: string): DocumentDraftState | undefined {
    return this.documentDrafts.get(this.key(hostKey, workstreamId))
  }

  setDocument(hostKey: string, workstreamId: string, draft: DocumentDraftState): void {
    this.documentDrafts.set(this.key(hostKey, workstreamId), draft)
  }

  clearDocument(hostKey: string, workstreamId: string): void {
    this.documentDrafts.delete(this.key(hostKey, workstreamId))
  }

  hasDocumentDraft(hostKey: string, workstreamId: string): boolean {
    return this.documentDrafts.has(this.key(hostKey, workstreamId))
  }

  getPlace(hostKey: string, workstreamId: string): WorkstreamPlaceSnapshot | undefined {
    return this.placeSnapshots.get(this.key(hostKey, workstreamId))
  }

  setPlace(hostKey: string, workstreamId: string, place: WorkstreamPlaceSnapshot): void {
    this.placeSnapshots.set(this.key(hostKey, workstreamId), place)
  }
}

export function scoreWorkstreamFileMatch(query: string, name: string, displayPath: string): number {
  const normalizedQuery = query.trim().toLowerCase().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!normalizedQuery) return 0
  const nameLower = name.toLowerCase()
  const displayLower = displayPath.toLowerCase().replace(/\\/g, '/')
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
