import { mkdir, realpath } from 'node:fs/promises'
import path from 'node:path'

/** Where the file tools may read and write (design §8.3) */
export interface Sandbox {
  /** Real path: everything relative resolves against it, and writes stay inside it */
  workspace: string
  /** Real paths readable besides the workspace: the configured read-only directories, the toolchain's packages */
  readable: string[]
  /** Real paths never written even when inside the workspace, e.g. the backups and the plugin roots */
  readonly: string[]
}

export class PathError extends Error {}

export interface ResolvedPath {
  /** What the model asked for, resolved but with links unfollowed */
  absolute: string
  /** Links followed; for a file not there yet, its nearest existing parent's real path joined with the rest */
  real: string
  /** For messages: relative to the workspace when inside it */
  display: string
}

export async function createSandbox(workspace: string, readable: string[] = [], readonly: string[] = []): Promise<Sandbox> {
  await mkdir(workspace, { recursive: true })
  const real = async (dirs: string[]) => (await Promise.all(dirs.map(dir => realpath(dir).catch(() => undefined))))
    .filter((dir): dir is string => !!dir)
  return { workspace: await realpath(workspace), readable: await real(readable), readonly: await real(readonly) }
}

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return !relative || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** Real path of `target`, or of its nearest existing parent joined with the missing part */
export async function realOrParent(target: string): Promise<string> {
  const missing: string[] = []
  let current = target
  for (;;) {
    try {
      return path.join(await realpath(current), ...missing)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = path.dirname(current)
      if (parent === current) throw error
      missing.unshift(path.basename(current))
      current = parent
    }
  }
}

export function displayPath(sandbox: Sandbox, real: string): string {
  if (!isInside(sandbox.workspace, real)) return real.split(path.sep).join('/')
  return path.relative(sandbox.workspace, real).split(path.sep).join('/') || '.'
}

/** `input` relative to the workspace or absolute; throws PathError when it leads outside what `mode` allows */
export async function resolvePath(sandbox: Sandbox, input: string, mode: 'read' | 'write'): Promise<ResolvedPath> {
  if (typeof input !== 'string' || !input.trim()) throw new PathError('路径不能为空')
  if (input.includes('\0')) throw new PathError('路径里不能有 NUL 字符')
  const absolute = path.resolve(sandbox.workspace, input.trim())
  const real = await realOrParent(absolute)
  const inWorkspace = isInside(sandbox.workspace, real)
  if (mode === 'write') {
    if (!inWorkspace) throw new PathError(`只能写开发区（${sandbox.workspace}）里的文件：${input}`)
    if (sandbox.readonly.some(dir => isInside(dir, real))) throw new PathError(`这个目录只能读，不能直接写：${input}`)
    if (path.relative(sandbox.workspace, real).split(path.sep).includes('node_modules')) {
      throw new PathError(`node_modules 由工具链管理，不能直接写：${input}`)
    }
  } else if (!inWorkspace && !sandbox.readable.some(dir => isInside(dir, real))) {
    throw new PathError(`不能读开发区和只读目录以外的文件：${input}`)
  }
  return { absolute, real, display: displayPath(sandbox, real) }
}
