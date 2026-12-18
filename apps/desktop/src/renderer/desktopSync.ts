import type { HealthResponse, Project, WorkstreamView } from '@gogoagent/shared'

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
