import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Context, Schema } from '@luckylillia-dev/plugin-sdk'
import type { ChatPart } from '../../ai.js'
import { assertHarnessSession, type HarnessSession } from '../../tools-service/guard.js'
import { errorText, fail } from '../../tools-service/index.js'
import type { TodoItem, ToolResult } from '../../types.js'
import { displayPath, PathError, resolvePath, type Sandbox } from './paths.js'
import { globToRegExp, mtimeOf, walk } from './walk.js'

export const READ_LINES = 2000
const LINE_LENGTH = 2000
const MAX_TEXT = 20 * 1024 * 1024
const MAX_IMAGE = 5 * 1024 * 1024
const MAX_RESULTS = 200
const MAX_LIST = 500
const IMAGES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }

const STATUS: Record<TodoItem['status'], string> = { pending: '[ ]', in_progress: '[~]', done: '[x]' }
const LANGS: Record<string, string> = {
  '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx',
  '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'jsx',
  '.json': 'json', '.md': 'md', '.css': 'css', '.html': 'html',
  '.sh': 'sh', '.yml': 'yaml', '.yaml': 'yaml',
}

function codeBlock(filePath: string, content: string, maxLines: number, maxChars: number): string {
  const normalized = content.replace(/\r\n/g, '\n')
  const allLines = normalized.split('\n')
  let snippet = allLines.slice(0, maxLines).join('\n')
  let truncated = allLines.length > maxLines
  if (snippet.length > maxChars) {
    snippet = snippet.slice(0, maxChars)
    truncated = true
  }
  const backticks = snippet.match(/`{3,}/g)
  const fence = '`'.repeat(Math.max(3, ...(backticks?.map(m => m.length + 1) ?? [])))
  const lang = LANGS[path.extname(filePath).toLowerCase()] ?? ''
  const tail = truncated ? `\n……（共 ${allLines.length} 行，预览已截断）` : ''
  return `${fence}${lang}\n${snippet}${tail}\n${fence}`
}

/** Path problems and missing files go back to the model as tool errors */
async function guarded(task: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await task()
  } catch (error) {
    if (error instanceof PathError) return fail(error.message)
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return fail(`文件或目录不存在：${(error as NodeJS.ErrnoException).path ?? ''}`)
    if (code === 'EISDIR') return fail('这是目录，不是文件；看目录用 list')
    return fail(`出错了：${errorText(error)}`)
  }
}

/** Text when it is UTF-8 without NUL bytes, undefined for anything else */
export function decodeText(data: Buffer): string | undefined {
  if (data.subarray(0, 8000).includes(0)) return
  try {
    // Keep UTF-8 BOM so edit can preserve it on write-back
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
  } catch {
    return undefined
  }
}

/** write and edit may change an existing file only if this session read it and nobody changed it since */
async function assertFresh(session: HarnessSession, real: string, display: string) {
  const seen = session.reads.get(real)
  if (seen === undefined) throw new PathError(`改 ${display} 之前要先用 read 读一遍`)
  if (await mtimeOf(real) !== seen) throw new PathError(`${display} 在你读过之后被改过了，请重新 read 再改`)
}

export function registerFileTools(ctx: Context, sandbox: Sandbox) {
  ctx.tool({
    name: 'read',
    description: `读文件。path 是开发区里的相对路径，或只读目录里的绝对路径。文本按行返回，每行开头是行号和一个制表符（它们不是文件内容）；默认从第 1 行起最多 ${READ_LINES} 行，过长的行会截断，大文件用 offset（从 1 数的行号）和 limit 分段读。图片按图片返回，其他二进制文件不能读。write 覆盖已有文件、edit 修改文件之前，必须先用它读过。`,
    parameters: Schema.object({
      path: Schema.string().required().description('文件路径'),
      offset: Schema.natural().min(1).description('从第几行开始读，从 1 数'),
      limit: Schema.natural().min(1).max(READ_LINES).description(`最多读几行，默认 ${READ_LINES}`),
    }),
    readonly: true,
    execute: ({ path: input, offset, limit }, { session }) => guarded(async () => {
      assertHarnessSession(session)
      const target = await resolvePath(sandbox, input, 'read')
      const info = await stat(target.real)
      if (info.isDirectory()) return fail(`${target.display} 是目录，看目录用 list`)
      const mime = IMAGES[path.extname(target.real).toLowerCase()]
      if (mime) {
        if (info.size > MAX_IMAGE) return fail(`图片太大（${info.size} 字节），最多 ${MAX_IMAGE} 字节`)
        const data = await readFile(target.real)
        session.reads.set(target.real, info.mtimeMs)
        const content: ChatPart[] = [
          { type: 'text', text: `图片 ${target.display}（${info.size} 字节）` },
          { type: 'image', url: `data:${mime};base64,${data.toString('base64')}` },
        ]
        return { content, details: { path: target.display, image: true } }
      }
      if (info.size > MAX_TEXT) return fail(`文件太大（${info.size} 字节），不能读`)
      const text = decodeText(await readFile(target.real))
      if (text === undefined) return fail(`${target.display} 不是 UTF-8 文本（二进制文件，或 GBK 等编码），不能读`)
      session.reads.set(target.real, info.mtimeMs)
      return { content: numberLines(text, offset ?? 1, limit ?? READ_LINES), details: { path: target.display } }
    }),
  })

  ctx.tool({
    name: 'write',
    description: '写文件：新建文件，或者整个覆盖已有文件（覆盖之前必须在本会话用 read 读过，而且读过之后没被改过）。只能写开发区里的文件，不能写 node_modules。只改一部分时用 edit。上级目录不存在会自动创建。',
    parameters: Schema.object({
      path: Schema.string().required().description('文件路径，开发区里的相对路径'),
      content: Schema.string().required().description('完整的文件内容'),
    }),
    preview({ path: input, content }) {
      const lines = content ? content.split('\n').length : 0
      return `写入 \`${input}\`（${lines} 行）\n${codeBlock(input, content, 35, 1200)}`
    },
    execute: ({ path: input, content }, { session }) => guarded(async () => {
      assertHarnessSession(session)
      const target = await resolvePath(sandbox, input, 'write')
      const existing = await stat(target.real).catch(() => undefined)
      if (existing?.isDirectory()) return fail(`${target.display} 是目录`)
      if (existing) await assertFresh(session, target.real, target.display)
      await mkdir(path.dirname(target.real), { recursive: true })
      await writeFile(target.real, content)
      session.reads.set(target.real, await mtimeOf(target.real))
      const lines = content ? content.split('\n').length : 0
      return { content: `${existing ? '已覆盖' : '已新建'} ${target.display}（${lines} 行）`, details: { path: target.display, created: !existing } }
    }),
  })

  ctx.tool({
    name: 'edit',
    description: '改文件里的一段：把 old 原样换成 new。old 必须和文件内容一字不差（包括缩进、空格；不要带 read 输出里的行号），并且在文件里只出现一次，否则多带几行上下文；要替换所有出现的地方就设 replaceAll。改之前必须在本会话用 read 读过这个文件。文件原来的换行符（CRLF 或 LF）会保持不变。',
    parameters: Schema.object({
      path: Schema.string().required().description('文件路径，开发区里的相对路径'),
      old: Schema.string().required().description('要替换的原文'),
      new: Schema.string().required().description('替换成的内容'),
      replaceAll: Schema.boolean().default(false).description('替换所有出现的地方'),
    }),
    preview({ path: input, old, new: replacement, replaceAll }) {
      return [
        `修改 \`${input}\`${replaceAll ? '（全部替换）' : ''}`,
        '替换前：',
        codeBlock(input, old, 18, 500),
        '替换为：',
        codeBlock(input, replacement, 18, 500),
      ].join('\n')
    },
    execute: ({ path: input, old, new: replacement, replaceAll }, { session }) => guarded(async () => {
      assertHarnessSession(session)
      const target = await resolvePath(sandbox, input, 'write')
      await assertFresh(session, target.real, target.display)
      const data = await readFile(target.real)
      const decoded = decodeText(data)
      if (decoded === undefined) return fail(`${target.display} 不是 UTF-8 文本，不能用 edit 改`)
      const result = applyEdit(decoded, old, replacement, replaceAll)
      if ('error' in result) return fail(result.error)
      await writeFile(target.real, result.text)
      session.reads.set(target.real, await mtimeOf(target.real))
      return { content: `已修改 ${target.display}：替换了 ${result.count} 处`, details: { path: target.display, count: result.count } }
    }),
  })

  ctx.tool({
    name: 'list',
    description: `列出目录树。path 默认是开发区根目录，depth 是展开几层（默认 2，最多 5）。跳过 node_modules、.git、lib，最多 ${MAX_LIST} 项。`,
    parameters: Schema.object({
      path: Schema.string().description('目录路径，默认开发区根目录'),
      depth: Schema.natural().min(1).max(5).default(2).description('展开几层'),
    }),
    readonly: true,
    execute: ({ path: input, depth }) => guarded(async () => {
      const target = await resolvePath(sandbox, input || '.', 'read')
      if (!(await stat(target.real)).isDirectory()) return fail(`${target.display} 不是目录`)
      const lines: string[] = []
      let more = false
      for await (const entry of walk(target.real, { maxDepth: depth })) {
        if (lines.length >= MAX_LIST) {
          more = true
          break
        }
        lines.push(`${'  '.repeat(entry.depth)}${path.basename(entry.path)}${entry.dir ? '/' : ''}`)
      }
      if (!lines.length) return { content: `${target.display}/ 是空目录` }
      return { content: [`${target.display}/`, ...lines.map(line => `  ${line}`), ...more ? [`（只列出前 ${MAX_LIST} 项）`] : []].join('\n') }
    }),
  })

  ctx.tool({
    name: 'glob',
    description: `按路径模式找文件，例如 **/*.ts、src/*.ts、*.json（不带 / 的模式匹配任何一层的文件名）。path 是在哪个目录下找，默认开发区根目录。结果按修改时间从新到旧，最多 ${MAX_RESULTS} 个。跳过 node_modules、.git、lib。`,
    parameters: Schema.object({
      pattern: Schema.string().required().description('路径模式'),
      path: Schema.string().description('在哪个目录下找，默认开发区根目录'),
    }),
    readonly: true,
    execute: ({ pattern, path: input }) => guarded(async () => {
      const target = await resolvePath(sandbox, input || '.', 'read')
      const regex = globToRegExp(pattern)
      const found: { relative: string; mtime: number }[] = []
      for await (const entry of walk(target.real)) {
        if (entry.dir || !regex.test(entry.relative)) continue
        found.push({ relative: entry.relative, mtime: await mtimeOf(entry.path).catch(() => 0) })
      }
      if (!found.length) return { content: `${target.display} 下没有匹配 ${pattern} 的文件` }
      found.sort((a, b) => b.mtime - a.mtime)
      const base = target.display === '.' ? '' : `${target.display}/`
      const shown = found.slice(0, MAX_RESULTS).map(item => base + item.relative)
      if (found.length > MAX_RESULTS) shown.push(`（共 ${found.length} 个，只列出最新的 ${MAX_RESULTS} 个）`)
      return { content: shown.join('\n') }
    }),
  })

  ctx.tool({
    name: 'grep',
    description: `按正则表达式（JavaScript 语法）搜索文件内容，返回「路径:行号: 内容」。path 是文件或目录，默认开发区根目录；glob 只搜路径匹配的文件，例如 *.ts。最多 ${MAX_RESULTS} 条，跳过 node_modules、.git、lib 和二进制文件。`,
    parameters: Schema.object({
      pattern: Schema.string().required().description('正则表达式'),
      path: Schema.string().description('文件或目录，默认开发区根目录'),
      glob: Schema.string().description('只搜路径匹配这个模式的文件'),
      ignoreCase: Schema.boolean().default(false).description('不分大小写'),
    }),
    readonly: true,
    execute: ({ pattern, path: input, glob, ignoreCase }) => guarded(async () => {
      let regex: RegExp
      try {
        regex = new RegExp(pattern, ignoreCase ? 'i' : '')
      } catch (error) {
        return fail(`正则表达式不对：${errorText(error)}`)
      }
      const target = await resolvePath(sandbox, input || '.', 'read')
      const filter = glob ? globToRegExp(glob) : undefined
      const files: string[] = []
      if ((await stat(target.real)).isDirectory()) {
        for await (const entry of walk(target.real)) {
          if (!entry.dir && (!filter || filter.test(entry.relative))) files.push(entry.path)
        }
      } else {
        files.push(target.real)
      }
      const matches: string[] = []
      let total = 0
      for (const file of files) {
        const info = await stat(file).catch(() => undefined)
        if (!info || info.size > 2 * 1024 * 1024) continue
        const text = decodeText(await readFile(file).catch(() => Buffer.alloc(0)))
        if (!text) continue
        const lines = text.split('\n')
        for (let i = 0; i < lines.length; i++) {
          if (!regex.test(lines[i])) continue
          total++
          if (matches.length < MAX_RESULTS) {
            const line = lines[i].replace(/\r$/, '')
            matches.push(`${displayPath(sandbox, file)}:${i + 1}: ${line.length > 300 ? `${line.slice(0, 300)}…` : line}`)
          }
        }
      }
      if (!matches.length) return { content: `没有找到匹配 ${pattern} 的内容` }
      if (total > matches.length) matches.push(`（共 ${total} 处，只列出前 ${MAX_RESULTS} 处）`)
      return { content: matches.join('\n') }
    }),
  })

  ctx.tool({
    name: 'todo',
    description: '整体替换任务清单：每次都传完整的列表，每项是内容和状态（pending 没开始、in_progress 进行中、done 完成）。多步骤的任务先列清单，做完一项就更新，帮你保持方向；主人用 /status 也能看到。',
    parameters: Schema.object({
      items: Schema.array(Schema.object({
        content: Schema.string().required().description('要做的事'),
        status: Schema.union(['pending', 'in_progress', 'done'] as const).default('pending').description('状态'),
      })).required().description('完整的任务清单'),
    }),
    readonly: true,
    async execute({ items }, { session }) {
      assertHarnessSession(session)
      const next = items.map((item: TodoItem) => ({ content: item.content, status: item.status }))
      if (session.setTodo) session.setTodo(next)
      else session.todo.splice(0, session.todo.length, ...next)
      return { content: formatTodo(session.todo) || '任务清单已清空' }
    },
  })
}

export function formatTodo(items: readonly TodoItem[]): string {
  return items.map(item => `${STATUS[item.status]} ${item.content}`).join('\n')
}

/** Lines `offset` to `offset + limit - 1`, numbered, with how to read on */
export function numberLines(text: string, offset: number, limit: number): string {
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text
  if (!clean) return '（空文件）'
  const lines = clean.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  const total = lines.length
  if (offset > total) return `文件只有 ${total} 行`
  const end = Math.min(total, offset + limit - 1)
  const body = lines.slice(offset - 1, end).map((line, index) => {
    const content = line.replace(/\r$/, '')
    return `${offset + index}\t${content.length > LINE_LENGTH ? `${content.slice(0, LINE_LENGTH)}…[本行太长，已截断]` : content}`
  })
  if (offset > 1 || end < total) body.push(`\n[第 ${offset}-${end} 行，共 ${total} 行${end < total ? `；接着读用 offset=${end + 1}` : ''}]`)
  return body.join('\n')
}

/** CRLF when every line break is one: then edits work on LF and go back to CRLF */
export function normalizeEol(text: string): { text: string; crlf: boolean } {
  const crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text)
  return { text: crlf ? text.replace(/\r\n/g, '\n') : text, crlf }
}

function countOf(text: string, part: string): number {
  if (!part) return 0
  let count = 0
  for (let index = text.indexOf(part); index >= 0; index = text.indexOf(part, index + part.length)) count++
  return count
}

/** The new text, or why not */
export function applyEdit(text: string, old: string, replacement: string, replaceAll = false): { text: string; count: number } | { error: string } {
  if (!old) return { error: 'old 不能为空；新建文件用 write' }
  if (old === replacement) return { error: 'old 和 new 一样，不用改' }
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const { text: body, crlf } = normalizeEol(bom ? text.slice(1) : text)
  const from = crlf ? old.replace(/\r\n/g, '\n') : old
  const to = crlf ? replacement.replace(/\r\n/g, '\n') : replacement
  const count = countOf(body, from)
  if (!count) return { error: '文件里没有找到 old。先用 read 看原文，注意缩进、空格和换行，不要带行号' }
  if (count > 1 && !replaceAll) return { error: `old 在文件里出现了 ${count} 次。多带几行上下文让它只出现一次，或者设 replaceAll 全部替换` }
  const changed = replaceAll ? body.split(from).join(to) : body.replace(from, () => to)
  return { text: bom + (crlf ? changed.replace(/\n/g, '\r\n') : changed), count: replaceAll ? count : 1 }
}
