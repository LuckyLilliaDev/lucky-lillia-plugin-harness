import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

/** Never listed or searched: dependencies, git, build output */
export const SKIPPED_DIRS = new Set(['node_modules', '.git', 'lib'])

export interface WalkEntry {
  path: string
  /** From the walk's root, with forward slashes */
  relative: string
  dir: boolean
  depth: number
}

/**
 * Files and directories under `root`, depth first, sorted by name. Links (and Windows junctions) are not followed,
 * so a walk never leaves the directory it started in.
 */
export async function* walk(root: string, options: { maxDepth?: number; skip?: Set<string> } = {}): AsyncGenerator<WalkEntry> {
  const skip = options.skip ?? SKIPPED_DIRS
  const maxDepth = options.maxDepth ?? Infinity
  async function* visit(dir: string, depth: number): AsyncGenerator<WalkEntry> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      const relative = path.relative(root, full).split(path.sep).join('/')
      if (entry.isDirectory()) {
        if (skip.has(entry.name)) continue
        yield { path: full, relative, dir: true, depth }
        if (depth + 1 < maxDepth) yield* visit(full, depth + 1)
      } else if (entry.isFile()) {
        yield { path: full, relative, dir: false, depth }
      }
    }
  }
  yield* visit(root, 0)
}

/** `*` within a segment, `**` across segments, `?`, `{a,b}`; a pattern without `/` matches the file name anywhere */
export function globToRegExp(pattern: string): RegExp {
  const source = pattern.replace(/\\/g, '/').replace(/^\.\//, '')
  let regex = ''
  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    if (char === '*') {
      if (source[i + 1] === '*') {
        const slash = source[i + 2] === '/'
        regex += slash ? '(?:.*/)?' : '.*'
        i += slash ? 2 : 1
      } else {
        regex += '[^/]*'
      }
    } else if (char === '?') {
      regex += '[^/]'
    } else if (char === '{') {
      const end = source.indexOf('}', i)
      if (end < 0) {
        regex += '\\{'
        continue
      }
      regex += `(?:${source.slice(i + 1, end).split(',').map(escape).join('|')})`
      i = end
    } else {
      regex += escape(char)
    }
  }
  const anywhere = !source.includes('/')
  return new RegExp(`${anywhere ? '(?:^|/)' : '^'}${regex}$`, process.platform === 'win32' ? 'i' : '')
}

function escape(text: string): string {
  return text.replace(/[.+^${}()|[\]\\*?]/g, '\\$&')
}

export async function mtimeOf(file: string): Promise<number> {
  return (await stat(file)).mtimeMs
}
