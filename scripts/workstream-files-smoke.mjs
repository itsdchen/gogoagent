#!/usr/bin/env node

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sidecarModule = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/workstreamFiles.js')
const rendererModule = path.join(root, 'apps/desktop/dist/renderer/markdownReader.js')
const { extractTerminalReaderPaths, listWorkstreamReadableFiles, listWorkstreamReadableFilesWithMeta, readWorkstreamFile } = await import(pathToFileURL(sidecarModule).href)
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
  assert.equal((await readWorkstreamFile({ ...input, selectedPath: 'notes.md' })).kind, 'markdown')
  assert.equal((await readWorkstreamFile({ ...input, selectedPath: agyDoc })).content, 'Agent plan')
  assert.equal((await readWorkstreamFile({ ...input, selectedPath: '**plan.txt#overview**' })).content, 'Agent plan')
  await mkdir(path.join(workstreamRoot, 'docs', 'deep'), { recursive: true })
  await writeFile(path.join(workstreamRoot, 'docs', 'deep', 'nested-guide.md'), '# Nested Guide\n')
  await writeFile(path.join(workstreamRoot, '[id].md'), '# Dynamic Route\n')
  const outsideCwd = path.join(base, 'outside-cwd')
  await mkdir(outsideCwd)
  await writeFile(path.join(outsideCwd, 'notes.md'), '# Outside Shadow\n')
  assert.match((await readWorkstreamFile({ ...input, selectedPath: 'nested-guide.md:12' })).content, /Nested Guide/)
  assert.match((await readWorkstreamFile({ ...input, selectedPath: '[id].md' })).content, /Dynamic Route/)
  assert.match((await readWorkstreamFile({ ...input, terminalCwd: outsideCwd, selectedPath: 'notes.md' })).content, /Read this\./)
  await assert.rejects(readWorkstreamFile({ ...input, selectedPath: privateFile }), /outside/)
  await assert.rejects(readWorkstreamFile({ ...input, selectedPath: '../private.txt' }), /outside/)
  await assert.rejects(readWorkstreamFile({ ...input, selectedPath: 'escape.txt' }), /outside/)
  await assert.rejects(readWorkstreamFile({ ...input, selectedPath: 'binary.dat' }), /binary/)
  await assert.rejects(readWorkstreamFile({ ...input, selectedPath: 'invalid.txt' }), /UTF-8/)
  await assert.rejects(readWorkstreamFile({ ...input, selectedPath: 'huge.txt' }), /too large/)

  // Image previews use the same path resolution and protections as text reads.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const imagePath = path.join(workstreamRoot, 'docs', 'deep', 'plot 1.PNG')
  await writeFile(imagePath, png)
  const image = await readWorkstreamFile({ ...input, selectedPath: 'docs/deep/plot%201.PNG' })
  assert.equal(image.kind, 'image')
  assert.equal(image.mimeType, 'image/png')
  assert.equal(image.size, png.length)
  assert.deepEqual(Buffer.from(image.base64, 'base64'), png)
  assert.equal((await readWorkstreamFile({ ...input, selectedPath: 'plot 1.PNG' })).path, image.path)
  await writeFile(path.join(agyBrainRoot, 'screen.png'), png)
  assert.equal((await readWorkstreamFile({ ...input, selectedPath: 'screen.png' })).kind, 'image')
  await writeFile(path.join(workstreamRoot, 'fake.png'), '<script>bad()</script>')
  await assert.rejects(readWorkstreamFile({ ...input, selectedPath: 'fake.png' }), /unsupported/)
  // AVIF files with either direct `avif` major brand or `mif1` major brand + compatible `avif` brand.
  const directAvif = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypavif\x00\x00\x00\x00avif', 'latin1')])
  const mif1Avif = Buffer.concat([Buffer.from([0, 0, 0, 28]), Buffer.from('ftypmif1\x00\x00\x00\x00miafavif', 'latin1')])
  const nonAvifBmff = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmif1\x00\x00\x00\x00heic', 'latin1')])
  await writeFile(path.join(workstreamRoot, 'direct.avif'), directAvif)
  await writeFile(path.join(workstreamRoot, 'mif1.avif'), mif1Avif)
  await writeFile(path.join(workstreamRoot, 'heic-fake.avif'), nonAvifBmff)
  assert.equal((await readWorkstreamFile({ ...input, selectedPath: 'direct.avif' })).mimeType, 'image/avif')
  assert.equal((await readWorkstreamFile({ ...input, selectedPath: 'mif1.avif' })).mimeType, 'image/avif')
  await assert.rejects(readWorkstreamFile({ ...input, selectedPath: 'heic-fake.avif' }), /unsupported/)
  // Local editor launcher: fast exit-0 resolves, fast failure rejects, foregrounded binary resolves after grace window.
  const localEditorsMod = path.join(root, 'apps/desktop/dist/electron/localEditors.js')
  const { openLocalEditor } = await import(pathToFileURL(localEditorsMod).href)
  await openLocalEditor({ executable: process.execPath, args: ['-e', 'process.exit(0)'] }, workstreamRoot, process.env, { startupGraceMs: 120 })
  await assert.rejects(
    openLocalEditor({ executable: process.execPath, args: ['-e', 'process.exit(1)'] }, workstreamRoot, process.env, { startupGraceMs: 500 }),
    /failed to start/,
  )
  const fgStarted = Date.now()
  await openLocalEditor({ executable: process.execPath, args: ['-e', 'setTimeout(() => process.exit(1), 600)'] }, workstreamRoot, process.env, { startupGraceMs: 120 })
  assert.ok(Date.now() - fgStarted < 500, 'foregrounded editor must resolve after startup grace window without hanging')
  await writeFile(path.join(workstreamRoot, '.env.secret.png'), png)
  await assert.rejects(readWorkstreamFile({ ...input, selectedPath: '.env.secret.png' }), /protected/)
  await writeFile(path.join(base, 'outside.png'), png)
  await symlink(path.join(base, 'outside.png'), path.join(workstreamRoot, 'escape.png'))
  await assert.rejects(readWorkstreamFile({ ...input, selectedPath: 'escape.png' }), /outside/)
  const largeImage = path.join(workstreamRoot, 'large.png')
  await writeFile(largeImage, png)
  await truncate(largeImage, 3 * 1024 * 1024)
  assert.equal((await readWorkstreamFile({ ...input, selectedPath: largeImage })).size, 3 * 1024 * 1024)
  await truncate(largeImage, 12 * 1024 * 1024 + 1)
  await assert.rejects(readWorkstreamFile({ ...input, selectedPath: largeImage }), /too large/)
  assert.deepEqual(extractTerminalReaderPaths('Saved: out/result.PNG, graph.jpeg and view.webp'), ['out/result.PNG', 'graph.jpeg', 'view.webp'])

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
  const imageLinks = renderMarkdownReader('![](figures/result.png) ![Remote](https://example.org/plot.png)')
  assert.match(imageLinks, /data-reader-href="figures\/result\.png"[^>]*>View image</)
  assert.doesNotMatch(imageLinks, /<img|data-reader-href="https:/)

  // Readable-file indexing: AGY docs, git untracked/modified files, transcript files, and terminal mentions.
  execFileSync('git', ['init', '-q'], { cwd: workstreamRoot })
  await writeFile(path.join(workstreamRoot, 'agent-notes.md'), '# Agent Notes\n')
  await writeFile(path.join(workstreamRoot, 'report.html'), '<!doctype html><html><body><h1>Report</h1></body></html>\n')
  await writeFile(path.join(workstreamRoot, 'code.ts'), 'export const x = 1\n')
  await writeFile(path.join(agyBrainRoot, 'walkthrough.md'), '# Walkthrough\n')
  await writeFile(path.join(agyBrainRoot, 'walkthrough.md.metadata.json'), '{}')
  await writeFile(path.join(agyBrainRoot, 'walkthrough.md.resolved'), '# old\n')
  const htmlFile = await readWorkstreamFile({ ...input, selectedPath: 'report.html' })
  assert.equal(htmlFile.kind, 'html')
  const mentioned = extractTerminalReaderPaths('\x1b[32mWrote docs: agent-notes.md, report.html, and file:///tmp/nope.md\x1b[0m')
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
  const suggestion = listed.find(file => file.name === 'plot 1.PNG')
  assert.equal(suggestion?.kind, 'image')
  assert.ok(!('base64' in suggestion), 'suggestions contain metadata only')
  assert.equal(listed.find(file => file.name === 'screen.png')?.source, 'agy_doc')
  assert.ok(!names.some(name => ['large.png', '.env.secret.png', 'escape.png'].includes(name)))
  assert.ok(!names.includes('private.txt'), 'must exclude files outside allowed roots')
  assert.ok(!names.includes('walkthrough.md.metadata.json'), 'must skip AGY metadata sidecar files')
  assert.ok(!names.includes('walkthrough.md.resolved'), 'must skip AGY resolved backups')
  assert.ok(names.indexOf('walkthrough.md') < names.indexOf('code.ts'), 'markdown docs should sort ahead of plain code files')
  assert.ok(names.indexOf('report.html') < names.indexOf('code.ts'), 'HTML docs should sort ahead of plain code files')

  // Large untracked dataset (>512 KiB git status output): streaming must find a late README,
  // handle renames, exclude sensitive paths, and stay bounded.
  const largeRepo = path.join(base, 'large-dataset-repo')
  const datasetDir = path.join(largeRepo, 'datasets', 'batch')
  await mkdir(datasetDir, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: largeRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: largeRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: largeRepo })
  await writeFile(path.join(largeRepo, 'old-guide.md'), '# Guide\n')
  execFileSync('git', ['add', 'old-guide.md'], { cwd: largeRepo })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: largeRepo })
  execFileSync('git', ['mv', 'old-guide.md', 'renamed-guide.md'], { cwd: largeRepo })
  // Create 20,000 untracked CSV files so `git status -z -uall` exceeds 512 KiB (~700 KiB+).
  for (let batch = 0; batch < 200; batch += 1) {
    await Promise.all(Array.from({ length: 100 }, (_, offset) => {
      const idx = batch * 100 + offset
      return writeFile(path.join(datasetDir, `row_${String(idx).padStart(5, '0')}_sample_data.csv`), 'a,b\n1,2\n')
    }))
  }
  await writeFile(path.join(largeRepo, 'zzz-README.md'), '# Late README\n')
  await writeFile(path.join(largeRepo, 'zzz-chart.png'), png)
  await writeFile(path.join(largeRepo, '.env'), 'SECRET=1\n')
  const largeScan = await listWorkstreamReadableFilesWithMeta({ workstreamRoot: largeRepo, gitStatusTimeoutMs: 10_000 })
  const largeNames = largeScan.files.map((file) => file.name)
  assert.equal(largeScan.partial, false, 'full streamed scan should complete without truncation')
  assert.ok(largeNames.includes('zzz-README.md'), 'late README beyond 512 KiB git status output must appear')
  assert.ok(largeNames.includes('zzz-chart.png'), 'a chart should survive a large dataset scan')
  assert.ok(largeNames.includes('renamed-guide.md'), 'renamed markdown doc must be preserved')
  assert.ok(!largeNames.includes('old-guide.md'), 'original path of renamed file must not appear')
  assert.ok(!largeNames.includes('.env'), 'sensitive .env file must stay excluded')

  // Timeout regression: a git process that ignores SIGTERM must still be SIGKILLed
  // while returning partial: true with any already-streamed usable suggestions.
  const stubBinDir = path.join(base, 'stub-bin')
  const stubRepo = path.join(base, 'stub-timeout-repo')
  const pidFile = path.join(base, 'stub-git.pid')
  await mkdir(stubBinDir, { recursive: true })
  await mkdir(stubRepo, { recursive: true })
  await writeFile(path.join(stubRepo, 'partial-doc.md'), '# Partial doc\n')
  const stubGitPath = path.join(stubBinDir, 'git')
  await writeFile(stubGitPath, `#!${process.execPath}
const fs = require('node:fs')
process.on('SIGTERM', () => {})
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8')
process.stdout.write('?? partial-doc.md\\0')
setInterval(() => {}, 1000)
`, 'utf8')
  await chmod(stubGitPath, 0o755)
  const originalPath = process.env.PATH ?? ''
  process.env.PATH = `${stubBinDir}${path.delimiter}${originalPath}`
  let stubPid = 0
  try {
    const partialScan = await listWorkstreamReadableFilesWithMeta({
      workstreamRoot: stubRepo,
      gitStatusTimeoutMs: 120,
    })
    assert.equal(partialScan.partial, true, 'timed-out git status must return partial: true')
    assert.ok(partialScan.files.some((file) => file.name === 'partial-doc.md'), 'partial scan must retain streamed suggestions')
    stubPid = Number((await readFile(pidFile, 'utf8')).trim())
    assert.ok(Number.isInteger(stubPid) && stubPid > 0, 'stub git should have recorded its pid')
    const killDeadline = Date.now() + 1500
    let alive = true
    while (Date.now() < killDeadline) {
      try {
        process.kill(stubPid, 0)
        await new Promise((resolve) => setTimeout(resolve, 50))
      } catch {
        alive = false
        break
      }
    }
    assert.equal(alive, false, 'SIGTERM-ignoring git child must be terminated by SIGKILL fallback')
  } finally {
    process.env.PATH = originalPath
    if (stubPid > 0) {
      try { process.kill(stubPid, 'SIGKILL') } catch { /* already dead */ }
    }
  }

  process.stdout.write('Workstream file reader smoke passed.\n')
} finally {
  await rm(base, { recursive: true, force: true })
}
