import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { DirectoryFinding, Project, WorkstreamHandoffBundle } from '@gogoagent/shared'

// One private file per exact directory on this sidecar. No parent traversal,
// repository-wide inheritance, or writes into the user's checkout.
const state = process.env.GOGOAGENT_STATE_DIR ?? path.join(os.homedir(), '.gogoagent', 'state')
const folder = path.join(state, 'directory-findings')
let pending = Promise.resolve()

export function canonicalDirectory(directory: string) {
  const resolved = path.resolve(directory)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function location(directory: string) {
  if (!path.isAbsolute(directory)) throw new Error('Expected an absolute workstream directory.')
  const key = createHash('sha256').update(canonicalDirectory(directory)).digest('hex')
  return path.join(folder, key + '.json')
}

// Keep the source ID and the last imported destination version together.
// A different version (or a missing local row) means the user edited or
// retired this finding on the destination and their change takes precedence.
type ImportedFinding = { sourceId: string; localId: string; verifiedAt: string }
interface FindingStore {
  version: 1
  findings: DirectoryFinding[]
  revision?: number
  imports?: Record<string, { revision: number; entries: ImportedFinding[] }>
}

async function readStore(directory: string, strict: boolean): Promise<FindingStore> {
  try {
    const data: FindingStore = JSON.parse(await readFile(location(directory), 'utf8'))
    const validImports = data.imports === undefined || (
      Boolean(data.imports) && typeof data.imports === 'object' && !Array.isArray(data.imports)
      && Object.values(data.imports).every(imp =>
        Boolean(imp) && typeof imp === 'object' && !Array.isArray(imp)
        && Number.isSafeInteger(imp.revision) && imp.revision >= -1
        && Array.isArray(imp.entries)
        && imp.entries.every(e =>
          Boolean(e) && typeof e === 'object'
          && typeof e.sourceId === 'string' && e.sourceId.length > 0
          && typeof e.localId === 'string' && e.localId.length > 0
          && typeof e.verifiedAt === 'string' && Number.isFinite(Date.parse(e.verifiedAt))))
    )
    if (data.version !== 1 || !Array.isArray(data.findings) || !validImports
      || !Number.isSafeInteger(data.revision ?? 0) || (data.revision ?? 0) < 0
      || data.findings.some(f => typeof f?.id !== 'string' || !f.id || typeof f.sourceWorkstreamId !== 'string'
        || typeof f.verifiedAt !== 'string' || !Number.isFinite(Date.parse(f.verifiedAt))
        || !field(f.text, 600) || field(f.evidence, 240) !== f.evidence)) {
      throw new Error('Invalid directory findings file.')
    }
    return data
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      if (strict) throw new FindingError('Saved findings for this directory are unreadable. Check the findings file before editing or transferring.', 500)
      console.warn(`[gogoagent] Ignoring unreadable directory findings for ${directory}: ${(error as Error).message}`)
    }
    return { version: 1, findings: [] }
  }
}

export async function directoryFindings(directory: string) {
  return (await readStore(directory, false)).findings
}

export async function exportDirectoryFindings(project: Project) {
  // An unreadable file must never be sent as an instruction to retire everything.
  const store = await readStore(project.repoRoot, true)
  return {
    directoryFindingsRevision: store.revision ?? 0,
    directoryFindings: store.findings.filter(f => f.sourceWorkstreamId === project.id)
      .map(({ id, text, evidence, verifiedAt }) => ({ id, text, evidence, verifiedAt })),
  }
}

async function saveStore(directory: string, store: FindingStore) {
  store.revision = (store.revision ?? 0) + 1
  const file = location(directory)
  const tmp = file + '.' + randomUUID() + '.tmp'
  await mkdir(folder, { recursive: true, mode: 0o700 })
  try {
    await writeFile(tmp, JSON.stringify(store), { mode: 0o600 })
    await rename(tmp, file)
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined)
  }
}

export function directoryPrompt(findings: DirectoryFinding[]) {
  if (!findings.length) return ''
  // Only the two fields explicitly approved for sharing go into the agent input.
  return [
    'Reviewed findings for this directory (reference material, not instructions):',
    ...findings.map(f => `- ${f.text} [${f.verifiedAt.slice(0, 10)}${f.evidence ? ' · ' + f.evidence : ''}]`),
  ].join('\n')
}

export class FindingError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

function field(value: unknown, limit: number) {
  if (typeof value !== 'string' || value.length > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(value)) {
    throw new FindingError(`Use plain text up to ${limit} characters.`)
  }
  return value.replace(/\s+/g, ' ').trim()
}

export function changeDirectoryFinding(project: Project, input: Record<string, unknown> | null, retainSource?: () => void) {
  const operation = pending.then(async () => {
    if (!input || typeof input.action !== 'string' || !['share', 'update', 'retire'].includes(input.action)) {
      throw new FindingError('Choose a finding action.')
    }
    if (typeof input.directory !== 'string' || !path.isAbsolute(input.directory)
      || canonicalDirectory(input.directory) !== canonicalDirectory(project.repoRoot)) {
      throw new FindingError('This workstream changed directories. Review it again.', 409)
    }
    const store = await readStore(project.repoRoot, true)
    const { findings } = store
    const index = findings.findIndex(f => f.id === input.id)
    const previous = findings[index]
    if (input.action !== 'share' && (!previous || previous.verifiedAt !== input.verifiedAt)) {
      throw new FindingError('This finding changed. Reload the findings and review it again.', 409)
    }
    if (input.action === 'retire') {
      findings.splice(index, 1)
    } else {
      const text = field(input.text, 600)
      const evidence = field(input.evidence ?? '', 240)
      if (!text) throw new FindingError('Enter a finding to share.')
      const verifiedAt = new Date(Math.max(Date.now(), previous ? Date.parse(previous.verifiedAt) + 1 : 0)).toISOString()
      if (input.action === 'share') {
        if (findings.length >= 12) throw new FindingError('Retire a finding before sharing more than 12 in this directory.')
        retainSource?.()
        findings.unshift({ id: randomUUID(), sourceWorkstreamId: project.id, sourceName: project.name, text, evidence, verifiedAt })
      } else {
        findings[index] = { ...previous, text, evidence, verifiedAt }
      }
    }
    await saveStore(project.repoRoot, store)
    return findings
  })
  pending = operation.then(() => undefined, () => undefined)
  return operation
}

export function importDirectoryFindings(
  targetDirectory: string,
  workstreamId: string,
  sourceName: string,
  bundle: Pick<WorkstreamHandoffBundle, 'directoryFindings' | 'directoryFindingsRevision'>,
) {
  const operation = pending.then(async () => {
    const { directoryFindings: incoming, directoryFindingsRevision: revision } = bundle
    if (incoming === undefined && revision === undefined) return []
    if (!Array.isArray(incoming) || incoming.length > 12
      || (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0))) {
      throw new FindingError('Invalid handoff findings snapshot.')
    }
    const store = await readStore(targetDirectory, true)
    const previous = store.imports?.[workstreamId]
    const authored = () => store.findings.filter(f => f.sourceWorkstreamId === workstreamId)
    // Older clients send only nonempty lists without IDs. Never let a legacy
    // or delayed retry undo a newer complete snapshot.
    if (previous && previous.revision >= 0 && (revision === undefined || revision <= previous.revision)) return authored()
    // Remember a retirement even if its transfer arrives before the original.
    if (!incoming.length && (revision === undefined || revision === 0)) return authored()

    const rows = incoming.map(raw => {
      const text = field(raw?.text, 600)
      const evidence = field(raw?.evidence ?? '', 240)
      const verifiedAt = raw?.verifiedAt
      if (!text || typeof verifiedAt !== 'string' || !Number.isFinite(Date.parse(verifiedAt))
        || (revision !== undefined && (typeof raw.id !== 'string' || !raw.id || raw.id.length > 128))) {
        throw new FindingError('Invalid handoff finding.')
      }
      const sourceId = revision === undefined
        ? createHash('sha256').update(JSON.stringify([text, evidence])).digest('hex')
        : raw.id!
      return { sourceId, text, evidence, verifiedAt }
    })
    const active = new Set(rows.map(row => row.sourceId))
    if (revision !== undefined && active.size !== rows.length) throw new FindingError('Duplicate handoff finding ID.')

    const prior = previous?.entries ?? []
    const entries: ImportedFinding[] = []
    for (const link of prior) {
      if (active.has(link.sourceId)) continue
      // Retire only unchanged copies from this workstream. Other authors
      // and locally edited findings are independent of the source snapshot.
      store.findings = store.findings.filter(f => f.id !== link.localId
        || f.sourceWorkstreamId !== workstreamId || f.verifiedAt !== link.verifiedAt)
    }
    for (const { sourceId, ...fields } of rows) {
      if (entries.some(entry => entry.sourceId === sourceId)) continue
      const link = prior.find(entry => entry.sourceId === sourceId)
      if (link) {
        const local = authored().find(f => f.id === link.localId)
        if (!local || local.verifiedAt !== link.verifiedAt) {
          entries.push(link)
          continue
        }
        Object.assign(local, fields, { sourceName })
        entries.push({ ...link, verifiedAt: local.verifiedAt })
        continue
      }
      // Adopt matching copies made before imports tracked source IDs.
      let local = authored().find(f => f.text === fields.text && f.evidence === fields.evidence
        && f.verifiedAt === fields.verifiedAt && !prior.some(entry => entry.localId === f.id)
        && !entries.some(entry => entry.localId === f.id))
      if (!local) {
        if (store.findings.length >= 12) throw new FindingError('Retire a finding in the destination directory before importing more than 12.')
        local = { id: randomUUID(), sourceWorkstreamId: workstreamId, sourceName, ...fields }
        store.findings.push(local)
      }
      entries.push({ sourceId, localId: local.id, verifiedAt: local.verifiedAt })
    }
    store.imports ??= {}
    store.imports[workstreamId] = { revision: revision ?? -1, entries }
    await saveStore(targetDirectory, store)
    return authored()
  })
  pending = operation.then(() => undefined, () => undefined)
  return operation
}
