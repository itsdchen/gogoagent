import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const editors = [
  { name: 'VS Code', command: 'code', bundle: 'Visual Studio Code.app' },
  { name: 'Cursor', command: 'cursor', bundle: 'Cursor.app' },
  { name: 'Antigravity', command: 'antigravity', bundle: 'Antigravity.app' },
] as const
export type LocalEditor = typeof editors[number]['name']
export type LocalEditorOption = { name: LocalEditor; available: boolean }
type Launcher = { executable: string; args: string[] }

async function findLauncher(editor: typeof editors[number]): Promise<Launcher | undefined> {
  // Apps started from Finder often lack editor CLIs on PATH.
  if (process.platform === 'darwin' && process.env.GOGOAGENT_TEST_PATH_ONLY_EDITORS !== '1') {
    for (const base of ['/Applications', path.join(os.homedir(), 'Applications')]) {
      const bundle = path.join(base, editor.bundle)
      if (await stat(bundle).then(s => s.isDirectory(), () => false)) {
        return { executable: '/usr/bin/open', args: ['-a', bundle] }
      }
    }
  }
  for (const dir of new Set(process.env.PATH?.split(path.delimiter))) {
    if (!path.isAbsolute(dir) || path.basename(dir) === 'remote-cli') continue
    const executable = path.join(dir, editor.command)
    try {
      await access(executable, constants.X_OK)
      if ((await stat(executable)).isFile()) return { executable, args: [] }
    } catch {
      // Try the next PATH entry.
    }
  }
}

export async function findLocalEditors() {
  const result = new Map<LocalEditor, Launcher>()
  if (process.env.GOGOAGENT_REMOTE_ATTACH === '1') return result
  const launchers = await Promise.all(editors.map(findLauncher))
  editors.forEach(({ name }, index) => {
    const launcher = launchers[index]
    if (launcher) result.set(name, launcher)
  })
  return result
}

export async function openLocalEditor(
  launcher: Launcher,
  directory: string,
  env: NodeJS.ProcessEnv,
  options: { startupGraceMs?: number } = {},
) {
  if (!path.isAbsolute(directory) || !await stat(directory).then(s => s.isDirectory(), () => false)) {
    throw new Error('The workstream folder is missing or inaccessible.')
  }
  const startupGraceMs = options.startupGraceMs ?? 1500
  // Pass the absolute folder as one argument. Never run a shell in the workstream.
  await new Promise<void>((resolve, reject) => {
    let settled = false
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const child = spawn(launcher.executable, [...launcher.args, directory], {
      env, detached: true, stdio: 'ignore',
    })
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      if (graceTimer) clearTimeout(graceTimer)
      child.unref()
      if (error) reject(error)
      else resolve()
    }
    child.once('error', error => finish(error))
    child.once('spawn', () => {
      // Foregrounded editor binaries/AppImages stay running after opening a window.
      // Catch immediate startup failures without leaving IPC pending until the IDE closes.
      graceTimer = setTimeout(() => finish(), Math.max(0, startupGraceMs))
    })
    child.once('exit', (code, signal) => {
      if (code === 0 && !signal) finish()
      else finish(new Error('The editor failed to start.'))
    })
  })
}
