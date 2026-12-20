#!/usr/bin/env node

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, mkdir, readFile, rename, rm, symlink, truncate, unlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sidecarModule = path.join(root, 'services/sidecar/dist/services/sidecar/src/lib/workstreamFiles.js')
const rendererModule = path.join(root, 'apps/desktop/dist/renderer/markdownReader.js')
const {
  clearWorkstreamFileIndexCache,
  extractTerminalReaderPaths,
  listWorkstreamReadableFiles,
  listWorkstreamReadableFilesWithMeta,
  readWorkstreamFile,
  searchWorkstreamFiles,
} = await import(pathToFileURL(sidecarModule).href)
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

  // Untracked image ranking regression: 25 untracked PNGs with increasing mtimes
  // must place output-24.png first (with partial: false), and exceeding the bounded
  // image candidate cap must surface partial: true so incomplete ranking is flagged.
  const imageBurstRepo = path.join(base, 'image-burst-repo')
  await mkdir(imageBurstRepo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: imageBurstRepo })
  const baseEpochSec = Math.floor(Date.now() / 1000) - 600
  for (let i = 0; i < 25; i += 1) {
    const filePath = path.join(imageBurstRepo, `output-${String(i).padStart(2, '0')}.png`)
    await writeFile(filePath, png)
    const stamp = new Date((baseEpochSec + i * 2) * 1000)
    await utimes(filePath, stamp, stamp)
  }
  const imageBurstScan = await listWorkstreamReadableFilesWithMeta({
    workstreamRoot: imageBurstRepo,
    gitStatusTimeoutMs: 10_000,
  })
  assert.equal(imageBurstScan.partial, false, '25 untracked PNGs should fit cleanly within the bounded image scan')
  assert.equal(imageBurstScan.files[0]?.name, 'output-24.png', 'newest image output-24.png must lead the list')
  assert.equal(imageBurstScan.files[1]?.name, 'output-23.png', 'second newest image output-23.png must rank second')

  // Overflowing the bounded image scan (> 160 images) must flag partial: true.
  for (let i = 25; i < 170; i += 1) {
    const filePath = path.join(imageBurstRepo, `output-${String(i).padStart(3, '0')}.png`)
    await writeFile(filePath, png)
    const stamp = new Date((baseEpochSec + i * 2) * 1000)
    await utimes(filePath, stamp, stamp)
  }
  const imageOverflowScan = await listWorkstreamReadableFilesWithMeta({
    workstreamRoot: imageBurstRepo,
    gitStatusTimeoutMs: 10_000,
  })
  assert.equal(imageOverflowScan.partial, true, 'exceeding the bounded image candidate cap must set partial: true')
  assert.ok(imageOverflowScan.files.length > 0, 'bounded image overflow should still return usable image suggestions')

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

  // Workstream filename index & search tests (docs/WORKSTREAM_DOCUMENT_SEARCH.md).
  const searchRepo = path.join(base, 'search-repo')
  const outsideSearchFile = path.join(base, 'outside-secret-doc.md')
  await writeFile(outsideSearchFile, '# Outside Secret\n')
  await mkdir(path.join(searchRepo, 'api'), { recursive: true })
  await mkdir(path.join(searchRepo, 'web'), { recursive: true })
  await mkdir(path.join(searchRepo, 'reports'), { recursive: true })
  await mkdir(path.join(searchRepo, 'ignored-dir'), { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: searchRepo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: searchRepo })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: searchRepo })
  await writeFile(path.join(searchRepo, '.gitignore'), 'ignored-dir/\n*.ignored.md\n')
  await writeFile(path.join(searchRepo, 'committed-spec.md'), '# Committed Spec\n')
  await writeFile(path.join(searchRepo, 'api', 'README.md'), '# API Readme\n')
  await writeFile(path.join(searchRepo, 'web', 'README.md'), '# Web Readme\n')
  await writeFile(path.join(searchRepo, 'rename-me.md'), '# Rename Me\n')
  await writeFile(path.join(searchRepo, 'delete-me.md'), '# Delete Me\n')
  execFileSync('git', ['add', '.gitignore', 'committed-spec.md', 'api/README.md', 'web/README.md', 'rename-me.md', 'delete-me.md'], { cwd: searchRepo })
  execFileSync('git', ['commit', '-q', '-m', 'seed docs'], { cwd: searchRepo })

  // Ignored, sensitive, and out-of-scope symlink fixtures.
  await writeFile(path.join(searchRepo, 'ignored-dir', 'hidden-ignored.md'), '# Ignored\n')
  await writeFile(path.join(searchRepo, 'skip.ignored.md'), '# Ignored\n')
  await writeFile(path.join(searchRepo, '.env'), 'API_KEY=secret\n')
  await writeFile(path.join(searchRepo, 'cert.pem'), '-----BEGIN PRIVATE KEY-----\n')
  await symlink(outsideSearchFile, path.join(searchRepo, 'escape-doc.md'))

  // Create 30 untracked Markdown reports with increasing mtimes so report-00.md falls outside the 24 recent list.
  const reportBaseSec = Math.floor(Date.now() / 1000) - 500
  for (let i = 0; i < 30; i += 1) {
    const reportPath = path.join(searchRepo, 'reports', `report-${String(i).padStart(2, '0')}.md`)
    await writeFile(reportPath, `# Report ${i}\n`)
    const stamp = new Date((reportBaseSec + i * 2) * 1000)
    await utimes(reportPath, stamp, stamp)
  }

  // 1) Committed file with clean git status is found by exact filename.
  const committedSearch = await searchWorkstreamFiles({ workstreamRoot: searchRepo, query: 'committed-spec.md' })
  assert.equal(committedSearch.files[0]?.displayPath, 'committed-spec.md', 'committed tracked file must be searchable')

  // 2) Oldest of 30 reports (outside 24 recent cap) is found by exact filename.
  const oldestReportSearch = await searchWorkstreamFiles({ workstreamRoot: searchRepo, query: 'report-00.md' })
  assert.equal(oldestReportSearch.files[0]?.displayPath, 'reports/report-00.md', 'oldest of 30 reports must match by exact filename')

  // 3) Duplicate filenames distinguish relative paths; saved file breaks ties & deduplicates when also in recent/mentions.
  const webReadmeAbs = path.join(searchRepo, 'web', 'README.md')
  const dupSearch = await searchWorkstreamFiles({
    workstreamRoot: searchRepo,
    query: 'README.md',
    savedPaths: [webReadmeAbs],
    terminalMentions: [{ rawPath: 'web/README.md', cwd: searchRepo }],
  })
  const dupPaths = dupSearch.files.map((f) => f.displayPath)
  assert.equal(dupPaths[0], 'web/README.md', 'saved README.md must break tie ahead of unsaved duplicate')
  assert.ok(dupPaths.includes('api/README.md'), 'both duplicate READMEs must appear')
  assert.equal(dupPaths.filter((p) => p === 'web/README.md').length, 1, 'saved + recent file must appear only once')
  assert.equal(dupSearch.files[0]?.saved, true)

  const exactPathSearch = await searchWorkstreamFiles({ workstreamRoot: searchRepo, query: 'api/README.md' })
  assert.equal(exactPathSearch.files[0]?.displayPath, 'api/README.md', 'exact relative path must rank first')

  // 4) Gitignored, sensitive, and out-of-scope symlinks stay hidden (even if passed in savedPaths!).
  assert.equal((await searchWorkstreamFiles({ workstreamRoot: searchRepo, query: 'hidden-ignored.md' })).files.length, 0)
  assert.equal((await searchWorkstreamFiles({ workstreamRoot: searchRepo, query: 'skip.ignored.md' })).files.length, 0)
  assert.equal((await searchWorkstreamFiles({ workstreamRoot: searchRepo, query: '.env', savedPaths: [path.join(searchRepo, '.env')] })).files.length, 0)
  assert.equal((await searchWorkstreamFiles({ workstreamRoot: searchRepo, query: 'cert.pem' })).files.length, 0)
  assert.equal((await searchWorkstreamFiles({
    workstreamRoot: searchRepo,
    query: 'escape-doc.md',
    savedPaths: [path.join(searchRepo, 'escape-doc.md'), outsideSearchFile],
  })).files.length, 0, 'out-of-scope symlinks and external saved paths must stay hidden')

  // 5) Rename and deletion reflect immediately even when the index is warm.
  await rename(path.join(searchRepo, 'rename-me.md'), path.join(searchRepo, 'renamed-target.md'))
  await unlink(path.join(searchRepo, 'delete-me.md'))
  assert.equal((await searchWorkstreamFiles({ workstreamRoot: searchRepo, query: 'rename-me.md' })).files.length, 0, 'old name after rename must disappear')
  assert.equal((await searchWorkstreamFiles({ workstreamRoot: searchRepo, query: 'renamed-target.md' })).files[0]?.displayPath, 'renamed-target.md', 'new name after rename must appear')
  assert.equal((await searchWorkstreamFiles({ workstreamRoot: searchRepo, query: 'delete-me.md' })).files.length, 0, 'deleted file must disappear immediately')

  // 6) Non-Git directory fallback walk + bounded partial flag.
  const nonGitDir = path.join(base, 'non-git-search')
  await mkdir(path.join(nonGitDir, 'notes'), { recursive: true })
  await writeFile(path.join(nonGitDir, 'notes', 'standalone-guide.md'), '# Standalone\n')
  const nonGitResult = await searchWorkstreamFiles({ workstreamRoot: nonGitDir, query: 'standalone-guide.md' })
  assert.equal(nonGitResult.files[0]?.displayPath, 'notes/standalone-guide.md', 'non-Git fallback walk must find nested files')

  clearWorkstreamFileIndexCache(searchRepo)
  const partialIndexResult = await searchWorkstreamFiles({ workstreamRoot: searchRepo, query: 'report', maxIndexedFiles: 5 })
  assert.equal(partialIndexResult.partial, true, 'exceeding maxIndexedFiles must flag partial: true')

  // 7) Partial index fallback probe still finds a committed file pushed past maxIndexedFiles,
  // while continuing to respect .gitignore (unsaved ignored files stay hidden; saved files stay visible).
  const partialCommittedHit = await searchWorkstreamFiles({
    workstreamRoot: searchRepo,
    query: 'committed-spec.md',
    maxIndexedFiles: 5,
  })
  assert.equal(partialCommittedHit.partial, true)
  assert.equal(partialCommittedHit.files[0]?.displayPath, 'committed-spec.md', 'partial index must still find committed file via targeted probe')

  const partialIgnoredRoot = await searchWorkstreamFiles({
    workstreamRoot: searchRepo,
    query: 'skip.ignored.md',
    maxIndexedFiles: 5,
  })
  assert.equal(partialIgnoredRoot.files.length, 0, 'partial index must keep unsaved gitignored root file hidden')

  const partialIgnoredDir = await searchWorkstreamFiles({
    workstreamRoot: searchRepo,
    query: 'ignored-dir/hidden-ignored.md',
    maxIndexedFiles: 5,
  })
  assert.equal(partialIgnoredDir.files.length, 0, 'partial index must keep unsaved gitignored nested file hidden')

  const partialSavedIgnored = await searchWorkstreamFiles({
    workstreamRoot: searchRepo,
    query: 'skip.ignored.md',
    savedPaths: [path.join(searchRepo, 'skip.ignored.md')],
    maxIndexedFiles: 5,
  })
  assert.equal(partialSavedIgnored.files[0]?.displayPath, 'skip.ignored.md', 'explicitly saved file must remain searchable in partial index')

  // 8) 96 empty files named review-doc.md must not crowd out a readable copy in a deeper folder.
  const crowdedRepo = path.join(base, 'crowded-empty-repo')
  await mkdir(crowdedRepo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: crowdedRepo })
  for (let i = 0; i < 96; i += 1) {
    const emptyDir = path.join(crowdedRepo, `a-empty-${String(i).padStart(2, '0')}`)
    await mkdir(emptyDir, { recursive: true })
    await writeFile(path.join(emptyDir, 'review-doc.md'), '')
  }
  const deepValidDir = path.join(crowdedRepo, 'zzz-deep', 'nested')
  await mkdir(deepValidDir, { recursive: true })
  await writeFile(path.join(deepValidDir, 'review-doc.md'), '# Readable review document\n')
  const crowdedSearch = await searchWorkstreamFiles({ workstreamRoot: crowdedRepo, query: 'review-doc.md' })
  assert.equal(
    crowdedSearch.files[0]?.displayPath,
    'zzz-deep/nested/review-doc.md',
    '96 empty files must not crowd out the readable deeper copy',
  )
  clearWorkstreamFileIndexCache()

  process.stdout.write('Workstream file reader smoke passed.\n')
} finally {
  await rm(base, { recursive: true, force: true })
}
