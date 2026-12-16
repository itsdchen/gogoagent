import { randomUUID } from 'node:crypto'
import type { RefineJobStatus } from '@gogoagent/shared'
import type { TranscriptParseResult } from './parseTranscript.js'
import { getCachedRefined, putCachedRefined } from './refineCache.js'
import {
  type CodexRunner,
  defaultCodexRunner,
  refineLessonsForSession,
} from './refineLessons.js'

const MAX_STORED_JOBS = 50
const jobs = new Map<string, RefineJobStatus>()

function storeJob(status: RefineJobStatus) {
  jobs.set(status.jobId, status)
  while (jobs.size > MAX_STORED_JOBS) {
    const oldest = jobs.keys().next().value
    if (oldest === undefined) break
    jobs.delete(oldest)
  }
}

function makeStatus(total: number): RefineJobStatus {
  return {
    jobId: randomUUID(),
    state: 'pending',
    total,
    processed: 0,
    skipped: 0,
    errors: [],
    startedAt: new Date().toISOString(),
  }
}

// Simple promise semaphore so a big batch can't stampede the CLI or hold all transcripts in RAM.
async function withConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
) {
  const results: R[] = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++
      results[idx] = await worker(items[idx])
    }
  })
  await Promise.all(runners)
  return results
}

export function resolveRefineSessionScope(args: {
  projectSessionIds?: string[]
  requestedSessionIds?: string[]
}): string[] | undefined {
  if (args.projectSessionIds !== undefined) {
    if (args.requestedSessionIds !== undefined) {
      const projectSet = new Set(args.projectSessionIds)
      return args.requestedSessionIds.filter((id) => projectSet.has(id))
    }
    return [...args.projectSessionIds]
  }
  if (args.requestedSessionIds !== undefined) {
    return [...args.requestedSessionIds]
  }
  return undefined
}

export function selectRefineTargets(
  sessionResults: TranscriptParseResult[],
  sessionIds?: string[],
): TranscriptParseResult[] {
  const allowedIds = sessionIds !== undefined ? new Set(sessionIds) : null
  return sessionResults.filter((result) => {
    if (allowedIds !== null && !allowedIds.has(result.session.id)) return false
    const lessonCount =
      result.candidateCounts?.lesson
      ?? result.session.lessonCount
      ?? result.candidates.filter((c) => c.kind === 'lesson').length
    return lessonCount > 0
  })
}

export interface StartJobArgs {
  sessionResults: TranscriptParseResult[]
  sessionIds?: string[]
  force?: boolean
  concurrency?: number
  runner?: CodexRunner
  hydrateSession?: (entry: TranscriptParseResult) => Promise<TranscriptParseResult>
}

export function startRefineJob(args: StartJobArgs): RefineJobStatus {
  const filtered = selectRefineTargets(args.sessionResults, args.sessionIds)

  const status = makeStatus(filtered.length)
  storeJob(status)

  const runner = args.runner ?? defaultCodexRunner
  const concurrency = Math.max(1, args.concurrency ?? 4)
  const hydrateSession = args.hydrateSession

  ;(async () => {
    status.state = 'running'
    try {
      await withConcurrency(filtered, concurrency, async (entry) => {
        try {
          const result = hydrateSession ? await hydrateSession(entry) : entry
          const lessonCandidates = result.candidates.filter((c) => c.kind === 'lesson')
          if (lessonCandidates.length === 0) {
            status.processed += 1
            return
          }

          // Split into cached vs. uncached so we only pay for new/changed ones.
          const uncached = []
          for (const candidate of lessonCandidates) {
            const cached = args.force
              ? undefined
              : await getCachedRefined(candidate.id, candidate.text)
            if (!cached) uncached.push(candidate)
          }

          if (uncached.length === 0) {
            status.skipped += lessonCandidates.length
            status.processed += 1
            return
          }

          const refined = await refineLessonsForSession({
            sessionId: result.session.id,
            cwd: result.session.cwd,
            title: result.session.title,
            candidates: uncached,
            messages: result.messages,
            runner,
          })

          const byId = new Map(uncached.map((c) => [c.id, c]))
          for (const lesson of refined) {
            const source = byId.get(lesson.sourceCandidateId)
            if (!source) continue
            await putCachedRefined(source.id, source.text, lesson)
          }
          status.processed += 1
        } catch (error) {
          status.errors.push({
            sessionId: entry.session.id,
            message: error instanceof Error ? error.message : String(error),
          })
          status.processed += 1
        }
      })
      status.state = status.errors.length > 0 ? 'error' : 'done'
    } catch (error) {
      status.state = 'error'
      status.errors.push({
        sessionId: '*',
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      status.finishedAt = new Date().toISOString()
    }
  })()

  return status
}

export function getJob(jobId: string) {
  return jobs.get(jobId)
}

export function listJobs() {
  return Array.from(jobs.values())
}

// Return a preview of the prompts that would be sent, without calling codex.
// Hydrates and releases each session per worker so memory stays bounded.
export async function dryRunRefine(args: Omit<StartJobArgs, 'runner'>) {
  const filtered = selectRefineTargets(args.sessionResults, args.sessionIds)
  const concurrency = Math.max(1, args.concurrency ?? 4)
  const hydrateSession = args.hydrateSession

  const rows = await withConcurrency(filtered, concurrency, async (entry) => {
    const result = hydrateSession ? await hydrateSession(entry) : entry
    const lessonCandidates = result.candidates.filter((c) => c.kind === 'lesson')
    if (lessonCandidates.length === 0) return null
    let cached = 0
    for (const candidate of lessonCandidates) {
      if (!args.force && await getCachedRefined(candidate.id, candidate.text)) cached += 1
    }
    return {
      sessionId: result.session.id,
      candidateCount: lessonCandidates.length,
      cached,
    }
  })

  return rows.filter((row): row is { sessionId: string; candidateCount: number; cached: number } => row !== null)
}
