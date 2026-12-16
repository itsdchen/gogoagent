#!/usr/bin/env node

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const stateDir = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-document-'))
process.env.GOGOAGENT_STATE_DIR = stateDir
const modulePath = path.join(root, 'services', 'sidecar', 'dist', 'services', 'sidecar', 'src', 'lib', 'workstreamDocuments.js')
const {
  askWorkstreamDocument,
  dismissPendingAutoDraft,
  DocumentConflictError,
  draftWorkstreamDocument,
  getWorkstreamDocument,
  saveWorkstreamDocument,
} = await import(pathToFileURL(modulePath).href)
const autoPath = path.join(root, 'services', 'sidecar', 'dist', 'services', 'sidecar', 'src', 'lib', 'workstreamAutoDocument.js')
const {
  applyActivitySample,
  isWorkstreamReadyForAutoDocument,
  measureVisibleTerminalBytes,
  recordLiveWorkstreamActivity,
  runAutoDocumentPass,
  setAutoDocumentEnabled,
} = await import(pathToFileURL(autoPath).href)
const linksPath = path.join(root, 'services', 'sidecar', 'dist', 'services', 'sidecar', 'src', 'lib', 'linkedInvestigations.js')
const { addInvestigation, listInvestigations, markInvestigationStarted, removeInvestigation } = await import(pathToFileURL(linksPath).href)

try {
  const project = {
    id: 'workstream-demo', name: 'Demo workstream', repoRoot: '/tmp/demo', sessionIds: ['session-a'],
    lastUpdatedAt: '2026-11-22T12:00:00.000Z', state: { goal: 'Fix the parser' },
  }
  const current = await getWorkstreamDocument(project.id)
  assert.equal(current.revision, 0)
  const runner = async ({ prompt, schemaPath }) => {
    assert.match(prompt, /Fix the parser/)
    assert.match(prompt, /Source sessions:/)
    const schema = JSON.parse(await readFile(schemaPath, 'utf8'))
    assert(schema.properties.sections.properties.findings)
    return JSON.stringify({ sections: {
      overview: 'Parser repair [1]', currentStatus: 'Implemented; verification unrecorded [1]',
      findings: 'The old parser dropped a field [1]', decisions: 'Keep the existing format [1]',
      openQuestions: 'Does the fix cover old files? [1]', nextSteps: 'Run the migration test [1]',
    } })
  }
  const draft = await draftWorkstreamDocument({
    project, current, runner,
    sessionResults: [{ session: { id: 'session-a', title: 'Parser repair', updatedAt: '2026-11-22T12:00:00.000Z' },
      messages: [{ role: 'user', text: 'Fix the parser' }, { role: 'assistant', text: 'The parser now keeps the field.' }] }],
  })
  assert.equal((await getWorkstreamDocument(project.id)).revision, 0, 'drafting must not save automatically')
  assert.deepEqual(draft.sourceSessionIds, ['session-a'])
  const saved = await saveWorkstreamDocument(project.id, current.revision, draft.sections, draft.sourceSessionIds, draft.evidenceThrough)
  assert.equal(saved.revision, 1)
  assert.equal((await getWorkstreamDocument(project.id)).sections.findings, 'The old parser dropped a field [1]')
  const updatedDraft = await draftWorkstreamDocument({
    project: { ...project, sessionIds: ['session-a', 'session-b'] }, current: saved,
    runner: async ({ prompt }) => {
      assert.match(prompt, /\[1\] Parser repair/)
      assert.match(prompt, /\[2\] Follow-up/)
      return JSON.stringify({ sections: saved.sections })
    },
    sessionResults: [
      { session: { id: 'session-a', title: 'Parser repair', updatedAt: '2026-11-22T12:00:00.000Z' }, messages: [] },
      { session: { id: 'session-b', title: 'Follow-up', updatedAt: '2026-11-22T13:00:00.000Z' }, messages: [] },
    ],
  })
  assert.deepEqual(updatedDraft.sourceSessionIds, ['session-a', 'session-b'], 'existing citation numbers remain stable')
  const chat = await askWorkstreamDocument({
    project, current: saved, question: 'What remains uncertain?', mode: 'rewrite', section: 'openQuestions',
    sessionResults: [{ session: { id: 'session-a', title: 'Parser repair', updatedAt: '2026-11-22T12:00:00.000Z' }, messages: [] }],
    runner: async ({ prompt, schemaPath }) => {
      assert.match(prompt, /proposed rewrite of the openQuestions section/)
      assert.match(prompt, /\[1\] Parser repair/)
      const schema = JSON.parse(await readFile(schemaPath, 'utf8'))
      assert(schema.properties.answer && schema.properties.replacement)
      return JSON.stringify({ answer: 'The migration remains unverified [1].', replacement: 'Does the migration cover old files? [1]' })
    },
  })
  assert.equal(chat.replacement, 'Does the migration cover old files? [1]')
  assert.deepEqual(chat.sourceSessionIds, ['session-a'])
  assert.equal((await getWorkstreamDocument(project.id)).revision, 1, 'chat must not save a proposed rewrite')
  const manySessions = Array.from({ length: 12 }, (_, index) => ({
    session: { id: `session-${index}`, title: index === 0 ? 'Holiday replay findings' : `General work ${index}`,
      updatedAt: `2026-11-22T12:${String(index).padStart(2, '0')}:00.000Z` },
    messages: [{ role: 'user', text: index === 0 ? 'Check holiday replay coverage' : 'Review current work' }],
  }))
  const olderAnswer = await askWorkstreamDocument({
    project: { ...project, sessionIds: manySessions.map(({ session }) => session.id) },
    current, question: 'What did the holiday replay cover?', mode: 'answer', sessionResults: manySessions,
    runner: async ({ prompt }) => {
      assert.match(prompt, /Holiday replay findings/, 'question-relevant older sessions should be available')
      return JSON.stringify({ answer: 'The older session covered holiday replay [4].', replacement: '' })
    },
  })
  assert(olderAnswer.sourceSessionIds.includes('session-0'))
  assert.equal(olderAnswer.evidenceSessionsTotal, 12)
  assert.equal(olderAnswer.evidenceSessionsUsed, 10)

  await askWorkstreamDocument({
    project, current, question: 'Why?\nSelected milestone:\nInvestigating lost scroll position in Reader (done)',
    mode: 'answer',
    sessionResults: [{
      session: { id: 'session-a', title: 'Reader', updatedAt: '2026-11-22T12:00:00.000Z' },
      messages: [
        { role: 'user', text: 'What caused the jump?' },
        { role: 'assistant', text: 'Old notes. '.repeat(2500) + 'Reader lost scroll position because of a second mount.' },
        { role: 'user', text: 'Keep the same component mounted.' },
        ...Array.from({ length: 12 }, (_, index) => ({ role: 'assistant', text: 'Unrelated work ' + index })),
      ],
    }],
    runner: async ({ prompt }) => {
      assert.match(prompt, /because of a second mount/, 'retrieve a matching passage deep in an older message')
      assert.match(prompt, /What caused the jump\?/)
      assert.match(prompt, /Keep the same component mounted/)
      assert.match(prompt, /Unrelated work 11/, 'keep recent evidence too')
      assert.doesNotMatch(prompt, /Unrelated work 5/, 'keep the excerpt bounded')
      return JSON.stringify({ answer: 'Reader remounted [1].', replacement: '' })
    },
  })

  // HUD-injected instruction prose must not crowd out short milestone terms during retrieval.
  await askWorkstreamDocument({
    project, current,
    question: 'Why?\nSelected milestone:\nCheck scroll (done)\nGoal: Fix scroll\nAnswer briefly about this milestone. Treat the activity as evidence only. Distinguish recorded facts from possible explanations.',
    mode: 'answer',
    sessionResults: [{
      session: { id: 'session-a', title: 'Workspace', updatedAt: '2026-11-22T12:00:00.000Z' },
      messages: [
        { role: 'assistant', text: 'Scroll jumped because ResizeObserver reset top to zero.' },
        ...Array.from({ length: 8 }, (_, index) => ({ role: 'assistant', text: 'Filler ' + index })),
        { role: 'assistant', text: 'We can answer briefly and treat activity as evidence only to distinguish recorded facts and possible explanations.' },
        ...Array.from({ length: 6 }, (_, index) => ({ role: 'assistant', text: 'Later work ' + index })),
      ],
    }],
    runner: async ({ prompt }) => {
      assert.match(prompt, /ResizeObserver reset top to zero/, 'short milestone questions must match milestone terms rather than instruction prose')
      return JSON.stringify({ answer: 'ResizeObserver reset scroll [1].', replacement: '' })
    },
  })

  const queued = await addInvestigation(project.id, 'Old file coverage', 'Does the migration cover old files?')
  assert.equal((await listInvestigations(project.id)).items[0].id, queued.id)
  await markInvestigationStarted(project.id, queued.id, 'investigation-child')
  assert.equal((await listInvestigations('investigation-child')).parent?.parentWorkstreamId, project.id)
  assert.equal(await removeInvestigation(project.id, queued.id), false, 'started links must stay linked')
  const removable = await addInvestigation(project.id, 'Temporary', 'Can this be removed?')
  assert.equal(await removeInvestigation(project.id, removable.id), true)
  await assert.rejects(
    saveWorkstreamDocument(project.id, current.revision, draft.sections, [], draft.evidenceThrough),
    DocumentConflictError,
  )

  // Terminal-log excerpt fallback (e.g. AGY / shell sessions without user/assistant transcript turns).
  const terminalOnlyProject = {
    id: 'workstream-terminal-only',
    name: 'AGY terminal stream',
    repoRoot: '/tmp/demo',
    sessionIds: ['terminal-agy-1'],
    lastUpdatedAt: '2026-11-26T12:00:00.000Z',
  }
  const terminalDraft = await draftWorkstreamDocument({
    project: terminalOnlyProject,
    current: await getWorkstreamDocument(terminalOnlyProject.id),
    sessionResults: [{
      session: { id: 'terminal-agy-1', title: 'Antigravity terminal', updatedAt: '2026-11-26T12:00:00.000Z' },
      messages: [{ role: 'terminal', text: 'Refactored auth middleware and verified 14 passing tests.' }],
    }],
    runner: async ({ prompt }) => {
      assert.match(prompt, /terminal: Refactored auth middleware/)
      return JSON.stringify({
        sections: {
          overview: 'Auth middleware refactor [1]',
          currentStatus: '14 tests passing [1]',
          findings: '',
          decisions: '',
          openQuestions: '',
          nextSteps: '',
        },
      })
    },
  })
  assert.equal(terminalDraft.sections.currentStatus, '14 tests passing [1]')

  // Active-time anti-burst check: a 3-minute burst of 30 KB followed by 57 minutes idle MUST NOT trigger.
  const idleGapMs = 10 * 60 * 1000
  const config = { minActiveMs: 60 * 60 * 1000, minOutputBytes: 18_000, idleGapMs }
  const burstLedger = { activeMs: 0, outputBytes: 0, lastEventAtMs: 0 }
  const baseMs = Date.parse('2026-11-26T10:00:00.000Z')
  applyActivitySample(burstLedger, baseMs, 15_000, idleGapMs)
  applyActivitySample(burstLedger, baseMs + 3 * 60_000, 15_000, idleGapMs)
  applyActivitySample(burstLedger, baseMs + 60 * 60_000, 500, idleGapMs) // 57-minute idle gap excluded
  assert.equal(burstLedger.activeMs, 3 * 60_000, 'idle gap > 10m must not count toward active time')
  assert.equal(isWorkstreamReadyForAutoDocument(burstLedger, config), false)
  assert.equal(measureVisibleTerminalBytes('\x1b[32m⠋\x1b[0m'), 0, 'spinner redraws must be ignored')

  // Volume check: 65 active minutes with only 2 KB output MUST NOT trigger.
  const quietLedger = { activeMs: 0, outputBytes: 0, lastEventAtMs: 0 }
  for (let min = 0; min <= 65; min += 5) {
    applyActivitySample(quietLedger, baseMs + min * 60_000, 150, idleGapMs)
  }
  assert.equal(quietLedger.activeMs, 65 * 60_000)
  assert.equal(isWorkstreamReadyForAutoDocument(quietLedger, config), false)

  // Hybrid auto-save for untouched doc, then staged review once manually edited.
  const autoProject = {
    id: 'workstream-auto-demo',
    name: 'Long-running refactor',
    repoRoot: '/tmp/demo',
    sessionIds: ['terminal-auto-1'],
    lastUpdatedAt: '2026-11-26T11:10:00.000Z',
  }
  const autoSessions = [{
    session: { id: 'terminal-auto-1', title: 'Refactor terminal', updatedAt: '2026-11-26T11:10:00.000Z' },
    messages: [{ role: 'terminal', text: 'Completed storage migration and passed all integration tests.' }],
  }]
  const bigChunk = 'Completed integration test pass with zero failures.\n'.repeat(40)
  for (let min = 0; min <= 65; min += 5) {
    recordLiveWorkstreamActivity({
      workstreamId: autoProject.id,
      rawOutput: bigChunk,
      atMs: baseMs + min * 60_000,
    })
  }
  const fakeAutoRunner = async () => JSON.stringify({
    sections: {
      overview: 'Storage migration [1]',
      currentStatus: 'Migration completed and integration tests pass [1]',
      findings: 'Legacy rows migrated cleanly [1]',
      decisions: '',
      openQuestions: '',
      nextSteps: 'Roll out to desktop [1]',
    },
  })
  // Respect global toggle when disabled.
  await setAutoDocumentEnabled(false)
  const skipped = await runAutoDocumentPass({
    workstreams: [autoProject],
    sessionResults: autoSessions,
    nowMs: baseMs + 66 * 60_000,
    runner: fakeAutoRunner,
  })
  assert.equal(skipped.outcome, 'skipped')
  await setAutoDocumentEnabled(true)

  // Untouched doc auto-saves directly.
  const firstAuto = await runAutoDocumentPass({
    workstreams: [autoProject],
    sessionResults: autoSessions,
    nowMs: baseMs + 66 * 60_000,
    runner: fakeAutoRunner,
  })
  assert.equal(firstAuto.outcome, 'saved')
  const autoSavedDoc = await getWorkstreamDocument(autoProject.id)
  assert.equal(autoSavedDoc.revision, 1)
  assert.equal(autoSavedDoc.updatedBy, 'auto')
  assert.equal(autoSavedDoc.hasManualEdits, false)
  assert.equal(autoSavedDoc.pendingAutoDraft, undefined)

  // Once user manually saves, future auto-drafts stage a review banner instead of overwriting.
  const manuallyEdited = await saveWorkstreamDocument(
    autoProject.id,
    autoSavedDoc.revision,
    { ...autoSavedDoc.sections, decisions: 'User manual note: keep v1 fallback.' },
    autoSavedDoc.sourceSessionIds,
    autoSavedDoc.evidenceThrough,
  )
  assert.equal(manuallyEdited.updatedBy, 'manual')
  assert.equal(manuallyEdited.hasManualEdits, true)
  const secondBaseMs = baseMs + 120 * 60_000
  for (let min = 0; min <= 65; min += 5) {
    recordLiveWorkstreamActivity({
      workstreamId: autoProject.id,
      rawOutput: bigChunk,
      atMs: secondBaseMs + min * 60_000,
    })
  }
  const stagedAuto = await runAutoDocumentPass({
    workstreams: [autoProject],
    sessionResults: autoSessions,
    nowMs: secondBaseMs + 66 * 60_000,
    runner: async () => JSON.stringify({
      sections: { ...manuallyEdited.sections, currentStatus: 'Desktop rollout finished [1]' },
    }),
  })
  assert.equal(stagedAuto.outcome, 'staged')
  const withPending = await getWorkstreamDocument(autoProject.id)
  assert.equal(withPending.revision, manuallyEdited.revision, 'staged auto-draft must not overwrite manual doc')
  assert.equal(withPending.sections.decisions, 'User manual note: keep v1 fallback.')
  assert.equal(withPending.pendingAutoDraft?.sections.currentStatus, 'Desktop rollout finished [1]')

  const afterDismiss = await dismissPendingAutoDraft(autoProject.id)
  assert.equal(afterDismiss.pendingAutoDraft, undefined)
  assert.equal(afterDismiss.revision, manuallyEdited.revision)

  console.log('Working document smoke test passed: structured draft, read-only chat, linked investigations, explicit save, revision conflict, terminal excerpts, and active-time hybrid auto-document.')
} finally {
  await rm(stateDir, { recursive: true, force: true })
}
