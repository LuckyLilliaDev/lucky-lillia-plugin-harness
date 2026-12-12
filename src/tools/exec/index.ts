import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { Context, Schema } from '@luckylillia-dev/plugin-sdk'
import { assertHarnessSession } from '../../tools-service/guard.js'
import { errorText, fail } from '../../tools-service/index.js'
import { PLUGIN_NAME, workspacePlugin } from '../dev/index.js'
import { childEnv, type RunResult } from '../dev/run.js'
import { PathError, resolvePath, type Sandbox } from '../files/paths.js'

const MAX_OUTPUT = 200_000
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
const SHELL_META = /[;&|`$><\r\n\0]/
const PKG_INFO_TIMEOUT = 4_000
const INSTALL_TIMEOUT = 210_000

const SAFE_GIT_BRANCH_FLAGS = new Set([
  '-a',
  '-r',
  '-v',
  '-vv',
  '--all',
  '--remotes',
  '--list',
  '--show-current',
  '--verbose',
  '--merged',
  '--no-merged',
  '--no-color',
  '--color=never',
  '--abbrev',
  '--no-abbrev',
  '--contains',
  '--no-contains',
  '--points-at',
])

const GIT_BRANCH_VALUE_FLAGS = new Set([
  '--list',
  '--contains',
  '--no-contains',
  '--points-at',
  '--merged',
  '--no-merged',
  '--format',
  '--sort',
])

/**
 * Validates standard npm package specifiers (e.g. `dayjs`, `@scope/pkg`, `dayjs@^1.11.0`, `@scope/pkg@1.2.3`).
 * Rejects spaces, flags starting with `-`, shell metacharacters, `..`, `file:`, `git+`, and URLs.
 */
export const VALID_NPM_PACKAGE = /^(?!.*\.\.)(?:@[a-z0-9][a-z0-9._-]{0,100}\/)?[a-z0-9][a-z0-9._-]{0,213}(?:@[a-zA-Z0-9^~][a-zA-Z0-9._+-]{0,63})?$/

export interface PackageInfo {
  name: string
  version?: string
  unpackedSize?: number
}

export interface ExecToolOptions {
  runShell?: typeof runShell
  fetchPkg?: typeof fetchPackageInfo
  runInstall?: (dir: string, packages: string[], signal: AbortSignal) => Promise<RunResult>
}

/**
 * Returns true only for safe read-only single commands with no shell chaining, redirection, or subshells.
 * Everything else returns false and requires owner approval.
 */
export function isWhitelistedCommand(command: string): boolean {
  if (typeof command !== 'string') return false
  const trimmed = command.trim()
  if (!trimmed) return false
  if (SHELL_META.test(trimmed)) return false
  if (trimmed.includes('&&') || trimmed.includes('||') || trimmed.includes('$(')) return false

  const tokens = trimmed.split(/\s+/)
  const [cmd, sub, ...rest] = tokens

  switch (cmd) {
    case 'node':
      return tokens.length === 2 && (sub === '-v' || sub === '--version')
    case 'npm':
      if (tokens.length === 2 && (sub === '-v' || sub === '--version')) return true
      return sub === 'ls' || sub === 'list'
    case 'git':
      return isSafeGitCommand(sub, rest)
    case 'ls':
    case 'dir':
    case 'echo':
    case 'which':
    case 'where':
      return true
    case 'pwd':
      return tokens.length === 1 || (tokens.length === 2 && (sub === '-L' || sub === '-P'))
    case 'whoami':
      return tokens.length === 1
    case 'tsc':
      return tokens.length === 2 && (sub === '-v' || sub === '--version')
    case 'vitest':
      return tokens.length === 2 && (sub === '--version' || sub === '-v')
    default:
      return false
  }
}

function isSafeGitCommand(sub: string | undefined, args: string[]): boolean {
  if (!sub) return false
  if (sub === 'status' || sub === 'diff' || sub === 'log' || sub === 'show' || sub === 'rev-parse') {
    for (const arg of args) {
      if (arg === '--output' || arg.startsWith('--output=') || arg === '--ext-diff') return false
    }
    return true
  }
  if (sub === 'branch') {
    let expectsValue = false
    for (const arg of args) {
      if (expectsValue) {
        if (arg.startsWith('-')) return false
        expectsValue = false
        continue
      }
      if (!arg.startsWith('-')) return false
      if (arg.startsWith('--format=') || arg.startsWith('--sort=') || arg.startsWith('--abbrev=')) continue
      if (GIT_BRANCH_VALUE_FLAGS.has(arg)) {
        expectsValue = arg !== '--merged' && arg !== '--no-merged' && arg !== '--list'
        continue
      }
      if (!SAFE_GIT_BRANCH_FLAGS.has(arg)) return false
    }
    return !expectsValue
  }
  return false
}

/** Spawns a shell command in `cwd`, merging stdout/stderr with head/tail cap and killing its tree on timeout or abort */
export function runShell(command: string, options: { cwd: string; timeout: number; signal?: AbortSignal }): Promise<RunResult> {
  return runProcess(command, [], { ...options, shell: true })
}

function runProcess(
  bin: string,
  args: string[],
  options: { cwd: string; timeout: number; signal?: AbortSignal; shell: boolean },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return resolve({ code: null, output: '', timedOut: false, aborted: true })
    const child = spawn(bin, args, {
      cwd: options.cwd,
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: options.shell,
      windowsHide: true,
      detached: process.platform !== 'win32',
    })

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

/** Finds `npm-cli.js` next to `process.execPath`, else falls back to `npm` (or `npm.cmd` on win32) on `PATH` */
export function resolveNpmCli(): { bin: string; argsPrefix: string[] } | undefined {
  const execDir = path.dirname(process.execPath)
  const bundled = [
    path.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  for (const candidate of bundled) {
    if (existsSync(candidate)) return { bin: process.execPath, argsPrefix: [candidate] }
  }

  const rawPath = process.env.PATH ?? process.env.Path ?? ''
  const names = process.platform === 'win32' ? ['npm.cmd', 'npm.exe', 'npm'] : ['npm']
  for (const dir of rawPath.split(path.delimiter)) {
    const clean = dir.trim().replace(/^"|"$/g, '')
    if (!clean) continue
    for (const name of names) {
      const candidate = path.join(clean, name)
      if (!existsSync(candidate)) continue
      const siblingCli = path.join(clean, 'node_modules', 'npm', 'bin', 'npm-cli.js')
      if (existsSync(siblingCli)) return { bin: process.execPath, argsPrefix: [siblingCli] }
      return { bin: candidate, argsPrefix: [] }
    }
  }
  return undefined
}

function parsePackageSpec(spec: string): { name: string; tagOrVersion: string } {
  const trimmed = spec.trim()
  const at = trimmed.indexOf('@', 1)
  if (at <= 0) return { name: trimmed, tagOrVersion: 'latest' }
  const name = trimmed.slice(0, at)
  const raw = trimmed.slice(at + 1)
  // Registry version endpoint accepts exact versions or dist-tags, not semver ranges like ^1.11.0
  const tagOrVersion = !raw || /^[~^]/.test(raw) ? 'latest' : raw
  return { name, tagOrVersion }
}

/** Queries npm registry metadata with a short timeout; always resolves gracefully on network failure */
export async function fetchPackageInfo(spec: string, signal?: AbortSignal): Promise<PackageInfo> {
  const { name, tagOrVersion } = parsePackageSpec(spec)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), PKG_INFO_TIMEOUT)
  const onAbort = () => controller.abort(signal?.reason)
  if (signal?.aborted) {
    clearTimeout(timer)
    return { name }
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(tagOrVersion)}`
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
    if (!response.ok) return { name }
    const data = await response.json() as { version?: unknown; dist?: { unpackedSize?: unknown } }
    const info: PackageInfo = { name }
    if (typeof data.version === 'string' && data.version) info.version = data.version
    if (typeof data.dist?.unpackedSize === 'number' && Number.isFinite(data.dist.unpackedSize)) {
      info.unpackedSize = data.dist.unpackedSize
    }
    return info
  } catch {
    return { name }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024
    return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function validatePackages(packages: string[]): string | undefined {
  for (const pkg of packages) {
    if (typeof pkg !== 'string' || !VALID_NPM_PACKAGE.test(pkg)) {
      return `非法的 npm 包名：${JSON.stringify(pkg)}。只允许标准包名与版本号（如 dayjs、@scope/pkg@^1.2.3），不能包含空格、路径、URL、shell 特殊字符或命令行参数`
    }
  }
  return undefined
}

async function defaultRunInstall(dir: string, packages: string[], signal: AbortSignal): Promise<RunResult> {
  const npm = resolveNpmCli()
  if (!npm) throw new Error('找不到 npm，无法安装依赖；请确认运行环境已安装 npm')
  const installArgs = ['install', '--save', '--no-audit', '--no-fund', '--legacy-peer-deps', ...packages]
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(npm.bin)
  const finalArgs = isWinCmd
    ? [...npm.argsPrefix, ...installArgs.map(arg => arg.replace(/\^/g, '^^'))]
    : [...npm.argsPrefix, ...installArgs]
  return runProcess(npm.bin, finalArgs, {
    cwd: dir,
    timeout: INSTALL_TIMEOUT,
    signal,
    shell: isWinCmd,
  })
}

export function registerExecTools(ctx: Context, sandbox: Sandbox, options: ExecToolOptions = {}) {
  const execShell = options.runShell ?? runShell
  const fetchPkg = options.fetchPkg ?? fetchPackageInfo
  const runInstall = options.runInstall ?? defaultRunInstall

  ctx.tool<{ command: string; cwd?: string; timeoutSeconds: number }>({
    name: 'exec',
    description: '在开发区目录下执行一条 shell 命令。安全的只读命令（如 git status、node -v、ls、pwd）自动放行，其余命令需要管理员审批。优先使用专用工具（read、edit、plugin_build、plugin_test）而不是 exec。',
    parameters: Schema.object({
      command: Schema.string().required().min(1).max(2000).description('要执行的命令'),
      cwd: Schema.string().description('工作目录，开发区内的相对路径，默认开发区根目录'),
      timeoutSeconds: Schema.natural().min(1).max(300).default(60).description('超时时间（秒），默认 60，最大 300'),
    }),
    policy: 'ask',
    timeout: 330_000,
    needsApproval: ({ command }) => !isWhitelistedCommand(command),
    preview({ command, cwd }) {
      const dir = cwd?.trim() || '.'
      return `执行命令（工作目录：\`${dir}\`）：\n\`\`\`sh\n${command}\n\`\`\``
    },
    async execute({ command, cwd, timeoutSeconds }, { session, signal }) {
      assertHarnessSession(session)
      let target
      try {
        target = await resolvePath(sandbox, cwd?.trim() || '.', 'write')
      } catch (error) {
        return fail(error instanceof PathError ? error.message : `工作目录无效：${errorText(error)}`)
      }
      try {
        const info = await stat(target.real)
        if (!info.isDirectory()) return fail(`工作目录不是文件夹：${target.display}`)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return fail(`工作目录不存在：${target.display}`)
        }
        return fail(`无法访问工作目录：${errorText(error)}`)
      }

      try {
        const run = await execShell(command, {
          cwd: target.real,
          timeout: timeoutSeconds * 1000,
          signal,
        })
        if (run.aborted) return fail('已取消')
        const output = run.output || '（没有输出）'
        const details = { command, cwd: target.display, code: run.code, timedOut: run.timedOut }
        if (run.timedOut) return fail(`命令超时：${timeoutSeconds} 秒内没有完成\n${output}`, details)
        if (run.code !== 0) return fail(`命令执行失败（退出码 ${run.code}）：\n${output}`, details)
        return { content: output, details }
      } catch (error) {
        return fail(`执行命令失败：${errorText(error)}`)
      }
    },
  })

  ctx.tool<{ name: string; packages: string[] }>({
    name: 'deps_add',
    description: '给开发区里的插件安装运行时 npm 依赖（npm install --save）。每次都需要管理员审批，审批时会展示包名、版本和解压体积。',
    parameters: Schema.object({
      name: Schema.string().pattern(PLUGIN_NAME).required().description('开发区里的插件名，即 @harness/<name> 的 <name>'),
      packages: Schema.array(Schema.string().required()).min(1).max(10).required().description('要安装的 npm 包列表，例如 ["dayjs", "@scope/pkg@^1.2.3"]'),
    }),
    policy: 'ask',
    sessionApproval: false,
    timeout: 240_000,
    async preview({ name, packages }, { signal }) {
      const invalid = validatePackages(packages)
      if (invalid) throw new Error(invalid)
      const infos = await Promise.all(
        packages.map(spec => fetchPkg(spec, signal).catch(() => ({ name: parsePackageSpec(spec).name } as PackageInfo))),
      )
      const lines = infos.map((info, index) => {
        const spec = packages[index]
        const meta: string[] = []
        if (info.version) meta.push(`版本 \`${info.version}\``)
        if (info.unpackedSize !== undefined) meta.push(`体积 ${formatBytes(info.unpackedSize)}`)
        return `- \`${spec}\`${meta.length ? `（${meta.join('，')}）` : ''}`
      })
      return `为插件 \`@harness/${name}\` 安装运行时依赖：\n${lines.join('\n')}`
    },
    async execute({ name, packages }, { session, signal }) {
      assertHarnessSession(session)
      const invalid = validatePackages(packages)
      if (invalid) return fail(invalid)
      const dir = await workspacePlugin(sandbox, name)
      if (typeof dir !== 'string') return dir

      try {
        const run = await runInstall(dir, packages, signal)
        if (run.aborted) return fail('已取消')
        const output = run.output || '（没有输出）'
        const details = { name, packages, code: run.code, timedOut: run.timedOut }
        if (run.timedOut) return fail(`安装依赖超时：${Math.round(INSTALL_TIMEOUT / 1000)} 秒内没有完成\n${output}`, details)
        if (run.code !== 0) return fail(`安装依赖失败（退出码 ${run.code}）：\n${output}`, details)
        return {
          content: `已为 ${name} 安装依赖：${packages.join('、')}。\n注意：部署插件（plugin_deploy）时会把运行时依赖一并打包进去。\n${output}`,
          details,
        }
      } catch (error) {
        return fail(`安装依赖失败：${errorText(error)}`)
      }
    },
  })
}
