import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { LinkedInvestigation } from '@gogoagent/shared'

const directory = process.env.GOGOAGENT_STATE_DIR ?? path.join(os.homedir(), '.gogoagent', 'state')
const file = path.join(directory, 'linked-investigations.json')
const MAX_INVESTIGATIONS = 1000
let entries: LinkedInvestigation[] | null = null
let loadPromise: Promise<LinkedInvestigation[]> | null = null
let writes = Promise.resolve()

async function load() {
  if (entries) return entries
  if (loadPromise) return loadPromise
  loadPromise = (async () => {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as { entries?: LinkedInvestigation[] }
      entries = Array.isArray(parsed.entries) ? parsed.entries.filter((item) =>
        item && typeof item.id === 'string' && typeof item.parentWorkstreamId === 'string'
        && typeof item.title === 'string' && typeof item.question === 'string').slice(0, MAX_INVESTIGATIONS) : []
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.error(`[gogoagent/sidecar] failed to read ${file}: ${error instanceof Error ? error.message : String(error)}`)
        await copyFile(file, `${file}.corrupt.${Date.now()}`).catch(() => undefined)
      }
      entries = []
    }
    return entries
  })().finally(() => {
    loadPromise = null
  })
  return loadPromise
}

async function writeAtomic(nextEntries: LinkedInvestigation[]) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify({ version: 'v1', entries: nextEntries }, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

function mutateSerialized<T>(fn: (draft: LinkedInvestigation[]) => T): Promise<T> {
  let result!: T
  const operation = writes.then(async () => {
    const current = await load()
    const draft = current.map((item) => ({ ...item }))
    result = fn(draft)
    await writeAtomic(draft)
    entries = draft
  })
  writes = operation.catch(() => undefined)
  return operation.then(() => result)
}

export async function listInvestigations(workstreamId: string) {
  const all = await load()
  return {
    items: all.filter((item) => item.parentWorkstreamId === workstreamId).map((item) => ({ ...item })),
    parent: all.find((item) => item.childWorkstreamId === workstreamId),
  }
}

export async function addInvestigation(parentWorkstreamId: string, title: string, question: string, childWorkstreamId?: string) {
  return mutateSerialized((draft) => {
    if (draft.length >= MAX_INVESTIGATIONS) {
      throw new Error('Linked investigation limit reached.')
    }
    const item: LinkedInvestigation = {
      id: randomUUID(), parentWorkstreamId, title: title.trim().slice(0, 120),
      question: question.trim().slice(0, 2000), createdAt: new Date().toISOString(),
      ...(childWorkstreamId ? { childWorkstreamId, startedAt: new Date().toISOString() } : {}),
    }
    draft.push(item)
    return item
  })
}

export async function getInvestigation(parentWorkstreamId: string, id: string) {
  const found = (await load()).find((item) => item.parentWorkstreamId === parentWorkstreamId && item.id === id)
  return found ? { ...found } : undefined
}

export async function removeInvestigation(parentWorkstreamId: string, id: string) {
  return mutateSerialized((draft) => {
    const index = draft.findIndex((item) => item.parentWorkstreamId === parentWorkstreamId && item.id === id && !item.childWorkstreamId)
    if (index < 0) return false
    draft.splice(index, 1)
    return true
  })
}

// A new handoff owns its link. A queued investigation should go back to the queue.
export async function rollbackInvestigationStart(childWorkstreamId: string, wasQueued: boolean) {
  return mutateSerialized(draft => {
    const index = draft.findIndex(item => item.childWorkstreamId === childWorkstreamId)
    if (index < 0) return
    if (!wasQueued) draft.splice(index, 1)
    else {
      delete draft[index].childWorkstreamId
      delete draft[index].startedAt
    }
  })
}

export async function markInvestigationStarted(parentWorkstreamId: string, id: string, childWorkstreamId: string) {
  return mutateSerialized((draft) => {
    const item = draft.find((entry) => entry.parentWorkstreamId === parentWorkstreamId && entry.id === id)
    if (!item || item.childWorkstreamId) throw new Error('Investigation is missing or already started.')
    item.childWorkstreamId = childWorkstreamId
    item.startedAt = new Date().toISOString()
    return { ...item }
  })
}
