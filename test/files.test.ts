import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@luckylillia-dev/plugin-sdk'
import { AgentSession } from '../src/agent/session.js'
import { ToolExecutor, ToolRegistry, type ToolSettings } from '../src/tools-service/index.js'
import { applyEdit, registerFileTools } from '../src/tools/files/index.js'
import { createSandbox, PathError, resolvePath, type Sandbox } from '../src/tools/files/paths.js'

describe('createSandbox and resolvePath', () => {
  let rootDir: string
  let workspaceDir: string
  let readableDir: string
  let readonlyDir: string
  let outsideDir: string
  let sandbox: Sandbox

  beforeEach(async () => {
    rootDir = await mkdtemp(path.join(os.tmpdir(), 'harness-paths-'))
    workspaceDir = path.join(rootDir, 'workspace')
    readableDir = path.join(rootDir, 'readable')
    readonlyDir = path.join(workspaceDir, 'locked')
    outsideDir = path.join(rootDir, 'outside')

    await mkdir(workspaceDir, { recursive: true })
    await mkdir(readableDir, { recursive: true })
    await mkdir(readonlyDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    sandbox = await createSandbox(workspaceDir, [readableDir], [readonlyDir])
  })

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true })
  })

  it('resolves relative paths inside workspace', async () => {
    await writeFile(path.join(workspaceDir, 'hello.txt'), 'hi')
    const resolved = await resolvePath(sandbox, 'hello.txt', 'read')
    expect(resolved.real).toBe(path.join(sandbox.workspace, 'hello.txt'))
    expect(resolved.display).toBe('hello.txt')

    const rootResolved = await resolvePath(sandbox, '.', 'read')
    expect(rootResolved.real).toBe(sandbox.workspace)
    expect(rootResolved.display).toBe('.')
  })

  it('throws PathError on .. escape for read and write', async () => {
    await writeFile(path.join(outsideDir, 'secret.txt'), 'secret')
    await expect(resolvePath(sandbox, '../outside/secret.txt', 'read')).rejects.toThrow(PathError)
    await expect(resolvePath(sandbox, '../outside/secret.txt', 'write')).rejects.toThrow(PathError)
    await expect(resolvePath(sandbox, 'a/../../outside/secret.txt', 'read')).rejects.toThrow(PathError)
  })

  it('throws PathError when symlink or junction points outside workspace', async () => {
    await writeFile(path.join(outsideDir, 'escape.txt'), 'escaped')
    const dirLink = path.join(workspaceDir, 'escape-dir')

    // On Windows, directory junctions work without elevated privileges; on POSIX, use dir symlink
    let dirLinkCreated = false
    try {
      await symlink(outsideDir, dirLink, process.platform === 'win32' ? 'junction' : 'dir')
      dirLinkCreated = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EACCES') throw error
    }

    if (dirLinkCreated) {
      await expect(resolvePath(sandbox, 'escape-dir/escape.txt', 'read')).rejects.toThrow(PathError)
      await expect(resolvePath(sandbox, 'escape-dir/new.txt', 'write')).rejects.toThrow(PathError)
    }

    const fileLink = path.join(workspaceDir, 'escape-file.txt')
    let fileLinkCreated = false
    try {
      await symlink(path.join(outsideDir, 'escape.txt'), fileLink, 'file')
      fileLinkCreated = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EACCES') throw error
    }

    if (fileLinkCreated) {
      await expect(resolvePath(sandbox, 'escape-file.txt', 'read')).rejects.toThrow(PathError)
      await expect(resolvePath(sandbox, 'escape-file.txt', 'write')).rejects.toThrow(PathError)
    }
  })

  it('validates nearest existing parent for non-existent nested file', async () => {
    const resolved = await resolvePath(sandbox, 'deep/nested/new-file.ts', 'write')
    expect(resolved.real).toBe(path.join(sandbox.workspace, 'deep', 'nested', 'new-file.ts'))
    expect(resolved.display).toBe('deep/nested/new-file.ts')
  })

  it('rejects writing to node_modules and sandbox.readonly while allowing reads', async () => {
    await mkdir(path.join(workspaceDir, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(path.join(workspaceDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1')
    await writeFile(path.join(readonlyDir, 'keep.txt'), 'readonly')

    await expect(resolvePath(sandbox, 'node_modules/pkg/index.js', 'write')).rejects.toThrow(PathError)
    await expect(resolvePath(sandbox, 'sub/node_modules/a.js', 'write')).rejects.toThrow(PathError)
    await expect(resolvePath(sandbox, 'locked/keep.txt', 'write')).rejects.toThrow(PathError)

    await expect(resolvePath(sandbox, 'node_modules/pkg/index.js', 'read')).resolves.toMatchObject({
      display: 'node_modules/pkg/index.js',
    })
    await expect(resolvePath(sandbox, 'locked/keep.txt', 'read')).resolves.toMatchObject({
      display: 'locked/keep.txt',
    })
  })

  it('allows reading from sandbox.readable and rejects writing to it', async () => {
    const readableFile = path.join(readableDir, 'ref.md')
    await writeFile(readableFile, '# Reference')

    const readResolved = await resolvePath(sandbox, readableFile, 'read')
    expect(readResolved.real).toBe(path.join(sandbox.readable[0], 'ref.md'))

    await expect(resolvePath(sandbox, readableFile, 'write')).rejects.toThrow(PathError)
  })

  it('rejects empty paths and NUL characters', async () => {
    await expect(resolvePath(sandbox, '', 'read')).rejects.toThrow(PathError)
    await expect(resolvePath(sandbox, '   ', 'write')).rejects.toThrow(PathError)
    await expect(resolvePath(sandbox, 'foo\0bar.txt', 'read')).rejects.toThrow(PathError)
    await expect(resolvePath(sandbox, 'foo\0bar.txt', 'write')).rejects.toThrow(PathError)
  })
})

describe('Built-in file tools via ToolExecutor and AgentSession', () => {
  let rootDir: string
  let workspaceDir: string
  let readableDir: string
  let ctx: Context
  let tools: ToolExecutor
  let session: AgentSession
  let callCounter = 0

  beforeEach(async () => {
    callCounter = 0
    rootDir = await mkdtemp(path.join(os.tmpdir(), 'harness-files-tools-'))
    workspaceDir = path.join(rootDir, 'workspace')
    readableDir = path.join(rootDir, 'readable')
    await mkdir(workspaceDir, { recursive: true })
    await mkdir(readableDir, { recursive: true })

    const sandbox = await createSandbox(workspaceDir, [readableDir])

    ctx = new Context()
    const settings: { current: ToolSettings } = {
      current: { policies: {}, outputLimit: 50_000 },
    }
    await ctx.plugin(ToolRegistry)
    tools = new ToolExecutor(ctx, () => ctx.get('tools'), settings)
    registerFileTools(ctx, sandbox)

    session = new AgentSession('qq:100/200', sandbox.workspace, 'test-model', {
      send: async () => {},
      approve: async () => ({ allowed: true }),
    })
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    await rm(rootDir, { recursive: true, force: true })
  })

  function exec(name: string, args: Record<string, unknown> = {}) {
    callCounter++
    return tools.execute(
      session,
      { id: `call-${callCounter}`, name, arguments: JSON.stringify(args) },
      new AbortController().signal,
    )
  }

  describe('read', () => {
    it('returns numbered lines and handles offset/limit pagination', async () => {
      await writeFile(path.join(workspaceDir, 'lines.txt'), 'one\ntwo\nthree\nfour\nfive\n')

      const full = await exec('read', { path: 'lines.txt' })
      expect(full.isError).toBeFalsy()
      expect(full.content).toBe('1\tone\n2\ttwo\n3\tthree\n4\tfour\n5\tfive')

      const page1 = await exec('read', { path: 'lines.txt', offset: 2, limit: 2 })
      expect(page1.isError).toBeFalsy()
      expect(page1.content).toBe('2\ttwo\n3\tthree\n\n[第 2-3 行，共 5 行；接着读用 offset=4]')

      const lastPage = await exec('read', { path: 'lines.txt', offset: 4, limit: 5 })
      expect(lastPage.isError).toBeFalsy()
      expect(lastPage.content).toBe('4\tfour\n5\tfive\n\n[第 4-5 行，共 5 行]')

      const pastEnd = await exec('read', { path: 'lines.txt', offset: 10 })
      expect(pastEnd.isError).toBeFalsy()
      expect(pastEnd.content).toBe('文件只有 5 行')
    })

    it('truncates lines longer than 2000 characters', async () => {
      const longLine = 'x'.repeat(2100)
      await writeFile(path.join(workspaceDir, 'long.txt'), longLine)

      const res = await exec('read', { path: 'long.txt' })
      expect(res.isError).toBeFalsy()
      expect(typeof res.content).toBe('string')
      const text = res.content as string
      expect(text.startsWith(`1\t${'x'.repeat(2000)}…[本行太长，已截断]`)).toBe(true)
    })

    it('returns ChatPart[] with base64 data URL for image files', async () => {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      await writeFile(path.join(workspaceDir, 'pixel.png'), pngBytes)

      const res = await exec('read', { path: 'pixel.png' })
      expect(res.isError).toBeFalsy()
      expect(Array.isArray(res.content)).toBe(true)
      const parts = res.content as Array<{ type: string; text?: string; url?: string }>
      expect(parts).toHaveLength(2)
      expect(parts[0].type).toBe('text')
      expect(parts[0].text).toContain('pixel.png')
      expect(parts[1]).toEqual({
        type: 'image',
        url: `data:image/png;base64,${pngBytes.toString('base64')}`,
      })
    })

    it('reads empty files and files inside sandbox.readable', async () => {
      await writeFile(path.join(workspaceDir, 'empty.txt'), '')
      const emptyRes = await exec('read', { path: 'empty.txt' })
      expect(emptyRes.isError).toBeFalsy()
      expect(emptyRes.content).toBe('（空文件）')

      const refFile = path.join(readableDir, 'guide.txt')
      await writeFile(refFile, 'reference line')
      const refRes = await exec('read', { path: refFile })
      expect(refRes.isError).toBeFalsy()
      expect(refRes.content).toBe('1\treference line')
    })

    it('rejects binary files with NUL bytes and rejects directories', async () => {
      await writeFile(path.join(workspaceDir, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42, 0x43]))
      await mkdir(path.join(workspaceDir, 'subdir'))

      const binRes = await exec('read', { path: 'bin.dat' })
      expect(binRes.isError).toBe(true)

      const dirRes = await exec('read', { path: 'subdir' })
      expect(dirRes.isError).toBe(true)
      expect(dirRes.content).toContain('list')
    })
  })

  describe('write', () => {
    it('creates new file with missing parent directories', async () => {
      const res = await exec('write', { path: 'a/b/new.txt', content: 'hello\nworld' })
      expect(res.isError).toBeFalsy()
      expect(res.content).toContain('已新建')
      expect(await readFile(path.join(workspaceDir, 'a', 'b', 'new.txt'), 'utf8')).toBe('hello\nworld')
    })

    it('requires prior read and unchanged mtime to overwrite an existing file', async () => {
      const target = path.join(workspaceDir, 'existing.txt')
      await writeFile(target, 'v1')

      // Overwrite without reading fails
      const noRead = await exec('write', { path: 'existing.txt', content: 'v2' })
      expect(noRead.isError).toBe(true)
      expect(noRead.content).toContain('read')

      // Read first
      const r1 = await exec('read', { path: 'existing.txt' })
      expect(r1.isError).toBeFalsy()

      // External modification changes mtime
      await writeFile(target, 'v1-external')
      const shifted = new Date(Date.now() + 10_000)
      await utimes(target, shifted, shifted)

      const stale = await exec('write', { path: 'existing.txt', content: 'v2' })
      expect(stale.isError).toBe(true)
      expect(stale.content).toContain('重新 read')

      // Fresh read then overwrite succeeds
      const r2 = await exec('read', { path: 'existing.txt' })
      expect(r2.isError).toBeFalsy()

      const ok = await exec('write', { path: 'existing.txt', content: 'v2-final' })
      expect(ok.isError).toBeFalsy()
      expect(ok.content).toContain('已覆盖')
      expect(await readFile(target, 'utf8')).toBe('v2-final')
    })
  })

  describe('edit', () => {
    it('requires prior read and unchanged mtime', async () => {
      const target = path.join(workspaceDir, 'doc.txt')
      await writeFile(target, 'hello world')

      const beforeRead = await exec('edit', { path: 'doc.txt', old: 'world', new: 'harness' })
      expect(beforeRead.isError).toBe(true)

      await exec('read', { path: 'doc.txt' })
      await writeFile(target, 'hello world!')
      const shifted = new Date(Date.now() + 10_000)
      await utimes(target, shifted, shifted)

      const afterExternal = await exec('edit', { path: 'doc.txt', old: 'world', new: 'harness' })
      expect(afterExternal.isError).toBe(true)

      await exec('read', { path: 'doc.txt' })
      const ok = await exec('edit', { path: 'doc.txt', old: 'world', new: 'harness' })
      expect(ok.isError).toBeFalsy()
      expect(await readFile(target, 'utf8')).toBe('hello harness!')
    })

    it('rejects missing match or ambiguous match, and supports replaceAll', async () => {
      const target = path.join(workspaceDir, 'repeat.txt')
      await writeFile(target, 'foo bar foo baz foo')
      await exec('read', { path: 'repeat.txt' })

      const notFound = await exec('edit', { path: 'repeat.txt', old: 'missing', new: 'x' })
      expect(notFound.isError).toBe(true)

      const ambiguous = await exec('edit', { path: 'repeat.txt', old: 'foo', new: 'qux' })
      expect(ambiguous.isError).toBe(true)
      expect(ambiguous.content).toContain('3 次')

      const all = await exec('edit', { path: 'repeat.txt', old: 'foo', new: 'qux', replaceAll: true })
      expect(all.isError).toBeFalsy()
      expect(all.content).toContain('3 处')
      expect(await readFile(target, 'utf8')).toBe('qux bar qux baz qux')
    })

    it('preserves CRLF line endings via edit tool', async () => {
      const target = path.join(workspaceDir, 'crlf.txt')
      await writeFile(target, 'line1\r\nline2\r\nline3\r\n', 'utf8')
      await exec('read', { path: 'crlf.txt' })

      const res = await exec('edit', { path: 'crlf.txt', old: 'line1\nline2', new: 'first\nsecond' })
      expect(res.isError).toBeFalsy()

      const raw = await readFile(target, 'utf8')
      expect(raw).toBe('first\r\nsecond\r\nline3\r\n')
    })

    it('preserves UTF-8 BOM and CRLF line endings via edit tool and applyEdit', async () => {
      const target = path.join(workspaceDir, 'bom-crlf.txt')
      await writeFile(target, '\uFEFFline1\r\nline2\r\nline3\r\n', 'utf8')
      const readRes = await exec('read', { path: 'bom-crlf.txt' })
      expect(readRes.isError).toBeFalsy()
      expect(readRes.content).toBe('1\tline1\n2\tline2\n3\tline3')

      const res = await exec('edit', { path: 'bom-crlf.txt', old: 'line1\nline2', new: 'first\nsecond' })
      expect(res.isError).toBeFalsy()
      expect(await readFile(target, 'utf8')).toBe('\uFEFFfirst\r\nsecond\r\nline3\r\n')

      const edited = applyEdit('\uFEFFline1\r\nline2\r\nline3\r\n', 'line1\nline2', 'first\nsecond')
      expect('error' in edited).toBe(false)
      if (!('error' in edited)) {
        expect(edited.count).toBe(1)
        expect(edited.text.startsWith('\uFEFF')).toBe(true)
        expect(edited.text).toBe('\uFEFFfirst\r\nsecond\r\nline3\r\n')
      }
    })
  })

  describe('list, glob, and grep', () => {
    beforeEach(async () => {
      await mkdir(path.join(workspaceDir, 'src', 'sub'), { recursive: true })
      await mkdir(path.join(workspaceDir, 'node_modules', 'dep'), { recursive: true })
      await mkdir(path.join(workspaceDir, '.git', 'objects'), { recursive: true })
      await mkdir(path.join(workspaceDir, 'lib'), { recursive: true })

      await writeFile(path.join(workspaceDir, 'package.json'), '{"name":"demo"}\n')
      await writeFile(path.join(workspaceDir, 'src', 'a.ts'), 'export const Alpha = 1\n')
      await writeFile(path.join(workspaceDir, 'src', 'sub', 'b.ts'), 'export const beta = "alpha"\n')
      await writeFile(path.join(workspaceDir, 'node_modules', 'dep', 'index.ts'), 'export const Alpha = 2\n')
      await writeFile(path.join(workspaceDir, '.git', 'HEAD'), 'ref: Alpha\n')
      await writeFile(path.join(workspaceDir, 'lib', 'out.js'), 'const Alpha = 3\n')
    })

    it('list skips node_modules, .git, and lib and respects depth', async () => {
      const d1 = await exec('list', { depth: 1 })
      expect(d1.isError).toBeFalsy()
      const text1 = d1.content as string
      expect(text1).toContain('package.json')
      expect(text1).toContain('src/')
      expect(text1).not.toContain('a.ts')
      expect(text1).not.toContain('node_modules')
      expect(text1).not.toContain('.git')
      expect(text1).not.toContain('lib/')

      const d3 = await exec('list', { depth: 3 })
      const text3 = d3.content as string
      expect(text3).toContain('a.ts')
      expect(text3).toContain('b.ts')
      expect(text3).not.toContain('node_modules')
      expect(text3).not.toContain('.git')
      expect(text3).not.toContain('lib')
    })

    it('glob skips ignored dirs and sorts matching files by mtime descending', async () => {
      const fOld = path.join(workspaceDir, 'src', 'a.ts')
      const fMid = path.join(workspaceDir, 'src', 'sub', 'b.ts')
      const fNew = path.join(workspaceDir, 'src', 'c.ts')
      await writeFile(fNew, 'export const c = 3\n')

      const base = Math.floor(Date.now() / 1000) - 100
      await utimes(fOld, base, base)
      await utimes(fMid, base + 10, base + 10)
      await utimes(fNew, base + 20, base + 20)

      const res = await exec('glob', { pattern: '**/*.ts' })
      expect(res.isError).toBeFalsy()
      expect(res.content).toBe('src/c.ts\nsrc/sub/b.ts\nsrc/a.ts')
    })

    it('grep supports regex, glob filter, ignoreCase, skips ignored dirs, and rejects invalid regex', async () => {
      const caseSensitive = await exec('grep', { pattern: 'Alpha' })
      expect(caseSensitive.isError).toBeFalsy()
      expect(caseSensitive.content).toBe('src/a.ts:1: export const Alpha = 1')

      const caseInsensitive = await exec('grep', { pattern: 'alpha', ignoreCase: true })
      expect(caseInsensitive.isError).toBeFalsy()
      const lines = (caseInsensitive.content as string).split('\n')
      expect(lines).toHaveLength(2)
      expect(lines).toContain('src/a.ts:1: export const Alpha = 1')
      expect(lines).toContain('src/sub/b.ts:1: export const beta = "alpha"')

      const filtered = await exec('grep', { pattern: 'demo|Alpha', glob: '*.json' })
      expect(filtered.isError).toBeFalsy()
      expect(filtered.content).toBe('package.json:1: {"name":"demo"}')

      const badRegex = await exec('grep', { pattern: '[unclosed' })
      expect(badRegex.isError).toBe(true)
      expect(badRegex.content).toContain('正则表达式不对')
    })
  })

  describe('todo', () => {
    it('replaces session.todo in place and formats status markers', async () => {
      const r1 = await exec('todo', {
        items: [
          { content: 'read spec', status: 'done' },
          { content: 'write tests', status: 'in_progress' },
          { content: 'run vitest', status: 'pending' },
        ],
      })
      expect(r1.isError).toBeFalsy()
      expect(r1.content).toBe('[x] read spec\n[~] write tests\n[ ] run vitest')
      expect(session.todo).toEqual([
        { content: 'read spec', status: 'done' },
        { content: 'write tests', status: 'in_progress' },
        { content: 'run vitest', status: 'pending' },
      ])

      const r2 = await exec('todo', { items: [] })
      expect(r2.isError).toBeFalsy()
      expect(r2.content).toBe('任务清单已清空')
      expect(session.todo).toEqual([])
    })
  })
})
