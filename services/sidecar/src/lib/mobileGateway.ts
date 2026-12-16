import { spawn, type ChildProcess } from 'node:child_process'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const CONTROL_PREFIX = '[gogoagent/mobile-control] '
const moduleDirectory = path.dirname(fileURLToPath(import.meta.url))

interface MobileControlPayload {
  connections: Array<{ url: string; label: string }>
  pairingCode: string
  pairingToken: string
  pairingTokenExpiresAt: string
  pairedDevices: number
}

export interface MobileGatewayStatus {
  running: boolean
  connections: MobileControlPayload['connections']
  pairingCode?: string
  pairingToken?: string
  pairingTokenExpiresAt?: string
  pairedDevices?: number
  error?: string
}

let gateway: ChildProcess | null = null
let status: MobileGatewayStatus = { running: false, connections: [] }
let starting: Promise<MobileGatewayStatus> | null = null
let stopping: Promise<MobileGatewayStatus> | null = null

async function mobileEntryPath() {
  const candidates = [
    process.env.GOGOAGENT_MOBILE_ENTRY,
    path.resolve(moduleDirectory, '../../../mobile/dist/index.js'),
    path.resolve(moduleDirectory, '../../../../../../mobile/dist/index.js'),
  ].filter((candidate): candidate is string => Boolean(candidate))
  for (const candidate of candidates) {
    try {
      await access(candidate)
      return candidate
    } catch {
      // Try the source or compiled workspace layout.
    }
  }
  throw new Error('Phone gateway build is missing on this host. Run corepack pnpm --filter @gogoagent/mobile build.')
}

export function getMobileGatewayStatus(): MobileGatewayStatus {
  return { ...status, connections: status.connections.map((connection) => ({ ...connection })) }
}

let stopEpoch = 0

function isProcessAlive(child: ChildProcess | null): child is ChildProcess {
  return Boolean(child && child.exitCode === null && child.signalCode === null)
}

export function startMobileGateway(): Promise<MobileGatewayStatus> {
  if (!stopping && isProcessAlive(gateway) && status.running) return Promise.resolve(getMobileGatewayStatus())
  if (starting) return starting

  starting = (async () => {
    if (stopping) await stopping.catch(() => undefined)
    if (isProcessAlive(gateway) && status.running) return getMobileGatewayStatus()
    const startEpoch = stopEpoch
    const entry = await mobileEntryPath()
    if (startEpoch !== stopEpoch) {
      throw new Error('Phone access start was cancelled.')
    }
    return new Promise<MobileGatewayStatus>((resolve, reject) => {
      const child = spawn(process.execPath, [entry], {
        cwd: path.dirname(entry),
        env: {
          ...process.env,
          GOGOAGENT_MOBILE_HOST: process.env.GOGOAGENT_MOBILE_HOST?.trim() || '0.0.0.0',
          GOGOAGENT_MOBILE_PORT: process.env.GOGOAGENT_MOBILE_PORT?.trim() || '0',
          GOGOAGENT_MOBILE_ALLOW_REMOTE: '1',
          GOGOAGENT_MOBILE_CONTROL: '1',
          GOGOAGENT_MOBILE_PARENT_PID: String(process.pid),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      gateway = child
      status = { running: false, connections: [] }
      let output = ''
      let errors = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        if (gateway === child) gateway = null
        child.kill('SIGTERM')
        setTimeout(() => {
          if (isProcessAlive(child)) child.kill('SIGKILL')
        }, 1500).unref()
        reject(new Error('Phone access did not become ready in time.'))
      }, 12_000)

      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        output = `${output}${chunk}`.slice(-65_536)
        const lines = output.split('\n')
        output = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.startsWith(CONTROL_PREFIX)) continue
          try {
            const payload = JSON.parse(line.slice(CONTROL_PREFIX.length)) as Partial<MobileControlPayload>
            if (gateway !== child) continue
            if (!payload || !Array.isArray(payload.connections)) continue
            const connections = payload.connections
              .filter((c): c is { url: string; label: string } =>
                Boolean(c && typeof c.url === 'string' && typeof c.label === 'string'))
              .map((c) => ({ url: c.url, label: c.label }))
            status = {
              running: true,
              connections,
              pairingCode: typeof payload.pairingCode === 'string' ? payload.pairingCode : undefined,
              pairingToken: typeof payload.pairingToken === 'string' ? payload.pairingToken : undefined,
              pairingTokenExpiresAt: typeof payload.pairingTokenExpiresAt === 'string' ? payload.pairingTokenExpiresAt : undefined,
              pairedDevices: typeof payload.pairedDevices === 'number' ? payload.pairedDevices : undefined,
            }
            if (!settled) {
              settled = true
              clearTimeout(timer)
              resolve(getMobileGatewayStatus())
            }
          } catch {
            // Keep waiting for a valid control message.
          }
        }
      })
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => { errors = `${errors}${chunk}`.slice(-4000) })
      child.once('error', (error) => {
        if (gateway === child) {
          gateway = null
          status = { running: false, connections: [], error: error.message }
        }
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
      child.once('exit', (code, signal) => {
        if (gateway === child) {
          gateway = null
          const failed = (code !== null && code !== 0) || Boolean(signal)
          const exitDetail = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`
          status = {
            running: false,
            connections: [],
            ...(failed ? { error: errors.trim() || `Phone gateway exited with ${exitDetail}.` } : {}),
          }
        }
        if (!settled) {
          settled = true
          clearTimeout(timer)
          const exitDetail = signal ? `signal ${signal}` : `${code ?? 'unknown'}`
          reject(new Error(errors.trim() || `Phone gateway exited before it was ready (${exitDetail}).`))
        }
      })
    })
  })().finally(() => { starting = null })
  return starting
}

export function stopMobileGateway(): Promise<MobileGatewayStatus> {
  if (stopping) return stopping
  stopEpoch += 1
  stopping = (async () => {
    const killChild = async (child: ChildProcess | null) => {
      if (!isProcessAlive(child)) return
      child.kill('SIGTERM')
      await Promise.race([
        new Promise<void>((resolve) => child.once('exit', () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ])
      if (isProcessAlive(child)) child.kill('SIGKILL')
    }
    const initialChild = gateway
    gateway = null
    status = { running: false, connections: [] }
    await killChild(initialChild)
    if (starting) await starting.catch(() => undefined)
    if (gateway) {
      const lateChild = gateway
      gateway = null
      status = { running: false, connections: [] }
      await killChild(lateChild)
    }
    return getMobileGatewayStatus()
  })().finally(() => { stopping = null })
  return stopping
}

export function stopMobileGatewayOnExit() {
  stopEpoch += 1
  if (isProcessAlive(gateway)) gateway.kill('SIGTERM')
}
