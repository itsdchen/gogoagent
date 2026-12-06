#!/usr/bin/env node

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sidecarModule = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/workstreamFiles.js')
const rendererModule = path.join(root, 'apps/desktop/dist/renderer/markdownReader.js')
const { extractTerminalMarkdownPaths, listWorkstreamReadableFiles, readWorkstreamTextFile } = await import(pathToFileURL(sidecarModule).href)
const { renderMarkdownReader } = await import(pathToFileURL(rendererModule).href)
const base = await mkdtemp(path.join(os.tmpdir(), 'gogoagent-reader-'))

try {
  const workstreamRoot = path.join(base, 'workstream')
  const agyBrainRoot = path.join(base, 'brain')
  await mkdir(workstreamRoot)
  await mkdir(agyBrainRoot)
  await writeFile(path.join(workstreamRoot, 'notes.md'), '# Notes\n\nRead this.\n')
  const agyDoc = path.join(agyBrainRoot, 'plan.txt')
  await writeFile(agyDoc, 'Agent plan')
  const privateFile = path.join(base, 'private.txt')
  await writeFile(privateFile, 'private')
  await symlink(privateFile, path.join(workstreamRoot, 'escape.txt'))
  await writeFile(path.join(workstreamRoot, 'binary.dat'), Buffer.from([0, 1, 2]))
  await writeFile(path.join(workstreamRoot, 'invalid.txt'), Buffer.from([0xff]))
  await writeFile(path.join(workstreamRoot, 'huge.txt'), 'x'.repeat(2 * 1024 * 1024 + 1))

  const input = { workstreamRoot, agyBrainRoot }
  assert.equal((await readWorkstreamTextFile({ ...input, selectedPath: 'notes.md' })).kind, 'markdown')
  assert.equal((await readWorkstreamTextFile({ ...input, selectedPath: agyDoc })).content, 'Agent plan')
  assert.equal((await readWorkstreamTextFile({ ...input, selectedPath: '**plan.txt#overview**' })).content, 'Agent plan')
  await mkdir(path.join(workstreamRoot, 'docs', 'deep'), { recursive: true })
  await writeFile(path.join(workstreamRoot, 'docs', 'deep', 'nested-guide.md'), '# Nested Guide\n')
  await writeFile(path.join(workstreamRoot, '[id].md'), '# Dynamic Route\n')
  const outsideCwd = path.join(base, 'outside-cwd')
  await mkdir(outsideCwd)
  await writeFile(path.join(outsideCwd, 'notes.md'), '# Outside Shadow\n')
  assert.match((await readWorkstreamTextFile({ ...input, selectedPath: 'nested-guide.md:12' })).content, /Nested Guide/)
  assert.match((await readWorkstreamTextFile({ ...input, selectedPath: '[id].md' })).content, /Dynamic Route/)
  assert.match((await readWorkstreamTextFile({ ...input, terminalCwd: outsideCwd, selectedPath: 'notes.md' })).content, /Read this\./)
  await assert.rejects(readWorkstreamTextFile({ ...input, selectedPath: privateFile }), /outside/)
  await assert.rejects(readWorkstreamTextFile({ ...input, selectedPath: '../private.txt' }), /outside/)
  await assert.rejects(readWorkstreamTextFile({ ...input, selectedPath: 'escape.txt' }), /outside/)
  await assert.rejects(readWorkstreamTextFile({ ...input, selectedPath: 'binary.dat' }), /binary/)
  await assert.rejects(readWorkstreamTextFile({ ...input, selectedPath: 'invalid.txt' }), /UTF-8/)
  await assert.rejects(readWorkstreamTextFile({ ...input, selectedPath: 'huge.txt' }), /too large/)

  const html = renderMarkdownReader([
    '# Plan',
    '',
    '## Architecture',
    '',
    'See [notes](./notes.md) and [bad](javascript:alert(1)) and [section](#architecture).',
    '',
    '```bash',
    'echo hi',
    '```',
    '',
    '| Step | State |',
    '|---|---|',
    '| Read | Done |',
    '',
    '<script>alert(1)</script>',
  ].join('\n'))
  assert.match(html, /<h1>Plan<\/h1>/)
  assert.match(html, /data-reader-href="\.\/notes\.md"/)
  assert.match(html, /href="#reader-heading-architecture"/)
  assert.match(html, /data-copy-code/)
  assert.match(html, /data-reader-section-action/)
  assert.doesNotMatch(html, /javascript:/)
  assert.match(html, /<table>/)
  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /&lt;script&gt;/)

  // Readable-file indexing: AGY docs, git untracked/modified files, transcript files, and terminal mentions.
  execFileSync('git', ['init', '-q'], { cwd: workstreamRoot })
  await writeFile(path.join(workstreamRoot, 'agent-notes.md'), '# Agent Notes\n')
  await writeFile(path.join(workstreamRoot, 'report.html'), '<!doctype html><html><body><h1>Report</h1></body></html>\n')
  await writeFile(path.join(workstreamRoot, 'code.ts'), 'export const x = 1\n')
  await writeFile(path.join(agyBrainRoot, 'walkthrough.md'), '# Walkthrough\n')
  await writeFile(path.join(agyBrainRoot, 'walkthrough.md.metadata.json'), '{}')
  await writeFile(path.join(agyBrainRoot, 'walkthrough.md.resolved'), '# old\n')
  const htmlFile = await readWorkstreamTextFile({ ...input, selectedPath: 'report.html' })
  assert.equal(htmlFile.kind, 'html')
  const mentioned = extractTerminalMarkdownPaths('\x1b[32mWrote docs: agent-notes.md, report.html, and file:///tmp/nope.md\x1b[0m')
  assert.ok(mentioned.includes('agent-notes.md'))
  assert.ok(mentioned.includes('report.html'))

  const listed = await listWorkstreamReadableFiles({
    workstreamRoot,
    agyBrainRoots: [agyBrainRoot],
    transcriptFiles: [
      { path: path.join(workstreamRoot, 'code.ts'), evidence: 'touched' },
      { path: privateFile, evidence: 'touched' },
    ],
    terminalMentions: mentioned.map((rawPath) => ({ rawPath, cwd: workstreamRoot })),
  })
  const names = listed.map((file) => file.name)
  assert.ok(names.includes('walkthrough.md'), 'expected AGY markdown doc')
  assert.ok(names.includes('agent-notes.md'), 'expected git untracked markdown doc')
  assert.ok(names.includes('report.html'), 'expected HTML report doc')
  assert.equal(listed.find((file) => file.name === 'report.html')?.kind, 'html')
  assert.ok(names.includes('code.ts'), 'expected transcript-touched text file')
  assert.ok(!names.includes('private.txt'), 'must exclude files outside allowed roots')
  assert.ok(!names.includes('walkthrough.md.metadata.json'), 'must skip AGY metadata sidecar files')
  assert.ok(!names.includes('walkthrough.md.resolved'), 'must skip AGY resolved backups')
  assert.ok(names.indexOf('walkthrough.md') < names.indexOf('code.ts'), 'markdown docs should sort ahead of plain code files')
  assert.ok(names.indexOf('report.html') < names.indexOf('code.ts'), 'HTML docs should sort ahead of plain code files')

  process.stdout.write('Workstream file reader smoke passed.\n')
} finally {
  await rm(base, { recursive: true, force: true })
}
