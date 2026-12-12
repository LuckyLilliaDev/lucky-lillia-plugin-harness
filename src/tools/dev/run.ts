import { spawn } from 'node:child_process'

export interface RunResult {
  /** null when it was killed */
  code: number | null
  output: string
  timedOut: boolean
  aborted: boolean
}

const MAX_OUTPUT = 200_000
// The bot's environment may carry credentials; a child gets only what tsc, vitest and npm-less node need
const ENV_KEYS = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL']

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

export function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NO_COLOR: '1', FORCE_COLOR: '0', CI: '1' }
  for (const key of ENV_KEYS) if (process.env[key] !== undefined) env[key] = process.env[key]
  return env
}

/** `process.execPath ...args` in `cwd`, killed (with its children) after `timeout` ms or on `signal` */
export function runNode(args: string[], options: { cwd: string; timeout: number; signal?: AbortSignal }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return resolve({ code: null, output: '', timedOut: false, aborted: true })
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // Its own process group, so a kill reaches what it started (tsc runs a native compiler)
      detached: process.platform !== 'win32',
    })
    // Keep the start and the end: tsc's errors come first, vitest's summary last
    const half = MAX_OUTPUT / 2
    let head = ''
    let tail = ''
    let dropped = 0
    const collect = (chunk: Buffer) => {
      let text = chunk.toString('utf8')
      if (head.length < half) {
        const taken = text.slice(0, half - head.length)
        head += taken
        text = text.slice(taken.length)
      }
      if (!text) return
      tail += text
      if (tail.length > half) {
        dropped += tail.length - half
        tail = tail.slice(-half)
      }
    }
    child.stdout!.on('data', collect)
    child.stderr!.on('data', collect)
    let timedOut = false
    let aborted = false
    const kill = () => killTree(child.pid)
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, options.timeout)
    const onAbort = () => {
      aborted = true
      kill()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (error) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      const output = head + (dropped ? `\n[中间省略了 ${dropped} 个字符的输出]\n` : '') + tail
      resolve({ code, output: output.replace(ANSI, '').replace(/\r\n/g, '\n').trimEnd(), timedOut, aborted })
    })
  })
}

function killTree(pid: number | undefined) {
  if (!pid) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {})
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
}
