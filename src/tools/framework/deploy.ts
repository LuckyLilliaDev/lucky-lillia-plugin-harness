import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { isInside } from '../files/paths.js'
import { decodeText } from '../files/index.js'
import { walk } from '../files/walk.js'
import { HARNESS_SCOPE, PLUGIN_NAME } from '../dev/index.js'
import { isTrustError, type PluginsApi, type PluginStatus, type ReloadResult } from './plugins.js'

export class DeployError extends Error {}

export interface DeployPaths {
  /** Real path of the workspace */
  workspace: string
  /** `<storage>/backups` */
  backups: string
}

export interface FileChange {
  file: string
  kind: 'added' | 'removed' | 'modified'
  added: number
  removed: number
  binary?: boolean
}

export interface ModuleUse {
  /** Without `node:` */
  name: string
  risky: boolean
  files: string[]
}

export interface DeployPlan {
  name: string
  packageName: string
  version: string
  /** The workspace plugin */
  source: string
  /** Relative to the source, forward slashes */
  files: string[]
  /** Of the files' contents: the approval holds only for what was shown */
  fingerprint: string
  previous?: { version: string }
  changes: FileChange[]
  dependencies: string[]
  services: { inject?: string; required: string[]; optional: string[]; implements: string[] }
  modules: ModuleUse[]
  /** Other risky things the code does, e.g. reading process.env */
  signals: { name: string; files: string[] }[]
  warnings: string[]
}

export interface DeployOutcome {
  ok: boolean
  text: string
  details: unknown
}

/** Built-in modules that reach outside the process: files, processes, the network, other code */
const RISKY = new Set([
  'child_process', 'fs', 'fs/promises', 'net', 'http', 'https', 'http2', 'dgram', 'dns', 'dns/promises', 'tls', 'cluster',
  'worker_threads', 'vm', 'inspector', 'inspector/promises', 'module', 'v8', 'wasi',
])
const BUILTINS = new Set(builtinModules)
/** Shared with the host, never a dependency to install */
const SHARED = new Set(['@luckylillia-dev/plugin-sdk', '@luckylillia/plugin-sdk', 'cordis', '@cordisjs/http', '@cordisjs/timer', 'cosmokit', 'schemastery', '@standard-schema/spec', '@satorijs/element', '@satorijs/protocol'])
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\1/g
const SIGNALS: [string, RegExp][] = [['process.env', /\bprocess\.env\b/], ['eval()', /\beval\s*\(/], ['new Function()', /\bnew\s+Function\s*\(/]]
const BACKUP_MARKER = '.backup.json'
const SHOWN_FILES = 30

/** Where a deployed `@harness/<name>` lives */
export function deployTarget(plugins: PluginsApi, name: string): { root: string; scope: string; target: string } {
  const root = plugins.config.roots[0]
  if (!root) throw new DeployError('宿主没有插件目录，无法部署')
  const scope = path.join(root, HARNESS_SCOPE.slice(0, -1))
  return { root, scope, target: path.join(scope, name) }
}

function assertName(name: string) {
  if (!PLUGIN_NAME.test(name)) throw new DeployError(`插件名 ${name} 不对：只能用小写字母、数字和 -`)
}

/** The package's entry file, as the host picks it (exports import/default, else main) */
export function entryOf(pkg: Record<string, any>): string {
  const pick = (exports: unknown): string | undefined => {
    if (typeof exports === 'string') return exports
    if (!exports || typeof exports !== 'object') return
    const record = exports as Record<string, unknown>
    const target = '.' in record ? record['.'] : record
    if (typeof target === 'string') return target
    if (!target || typeof target !== 'object') return
    const conditions = target as Record<string, unknown>
    return pick(conditions.import ?? conditions.default ?? conditions.node)
  }
  return pick(pkg.exports) ?? (typeof pkg.main === 'string' ? pkg.main : 'index.js')
}

async function filesUnder(dir: string): Promise<string[]> {
  const files: string[] = []
  if (!existsSync(dir)) return files
  for await (const entry of walk(dir, { skip: new Set(['node_modules']) })) if (!entry.dir) files.push(entry.relative)
  return files
}

async function newest(dir: string): Promise<number> {
  let latest = 0
  for (const file of await filesUnder(dir)) latest = Math.max(latest, (await stat(path.join(dir, file))).mtimeMs)
  return latest
}

/** Collects installed non-shared runtime dependency files under `<dir>/node_modules` (installed via `deps_add`) */
async function runtimeDepFiles(dir: string, pkg: Record<string, any>): Promise<{ files: string[]; missing: string[] }> {
  const roots = Object.keys(pkg.dependencies ?? {}).filter(dep => !SHARED.has(dep))
  if (!roots.length) return { files: [], missing: [] }
  const modulesDir = path.join(dir, 'node_modules')
  const DEV_ONLY = new Set(['typescript', 'vitest', '@types/node', '@cordisjs/plugin-timer', '@cordisjs/timer', '@cordisjs/http'])
  const seen = new Set<string>()
  const queue: string[] = []
  const missing: string[] = []

  for (const dep of roots) {
    if (existsSync(path.join(modulesDir, dep, 'package.json'))) {
      queue.push(dep)
    } else {
      missing.push(dep)
    }
  }

  const files: string[] = []
  while (queue.length) {
    const dep = queue.shift()!
    if (seen.has(dep) || SHARED.has(dep) || DEV_ONLY.has(dep)) continue
    seen.add(dep)
    const depDir = path.join(modulesDir, dep)
    const depPkg = await readJson(path.join(depDir, 'package.json'))
    if (!depPkg) continue
    for await (const entry of walk(depDir, { skip: new Set(['.git']) })) {
      if (!entry.dir) files.push(`node_modules/${dep}/${entry.relative}`)
    }
    for (const child of Object.keys({ ...depPkg.dependencies, ...depPkg.optionalDependencies })) {
      if (!seen.has(child) && !SHARED.has(child) && !DEV_ONLY.has(child) && existsSync(path.join(modulesDir, child, 'package.json'))) {
        queue.push(child)
      }
    }
  }
  return { files, missing }
}

/** package.json, lib/, what llbot names (icon, details, screenshots, webui), and installed runtime dependencies */
async function packageFiles(dir: string, pkg: Record<string, any>): Promise<{ files: string[]; missingDeps: string[] }> {
  const files = new Set(['package.json', ...(await filesUnder(path.join(dir, 'lib'))).map(file => `lib/${file}`)])
  const llbot = pkg.llbot ?? {}
  const assets = [llbot.icon, llbot.details, ...(Array.isArray(llbot.screenshots) ? llbot.screenshots : []).map((item: any) => item?.src ?? item)]
  for (const asset of assets) {
    if (typeof asset !== 'string' || !/[./\\]/.test(asset)) continue
    const file = path.resolve(dir, asset)
    if (isInside(dir, file) && existsSync(file) && (await stat(file)).isFile()) files.add(path.relative(dir, file).split(path.sep).join('/'))
  }
  if (typeof llbot.webui === 'string') {
    const file = path.resolve(dir, llbot.webui)
    const base = path.dirname(file)
    if (isInside(dir, file) && existsSync(file)) {
      if (path.relative(dir, base)) {
        for (const item of await filesUnder(base)) files.add(path.relative(dir, path.join(base, item)).split(path.sep).join('/'))
      } else {
        files.add(path.relative(dir, file).split(path.sep).join('/'))
      }
    }
  }
  const runtime = await runtimeDepFiles(dir, pkg)
  for (const item of runtime.files) files.add(item)
  return { files: [...files].sort(), missingDeps: runtime.missing }
}

/** Lines added and removed, counted as multisets: moves are not changes */
export function lineDiff(before: string, after: string): { added: number; removed: number } {
  const split = (text: string) => text ? text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : []
  const counts = new Map<string, number>()
  for (const line of split(before)) counts.set(line, (counts.get(line) ?? 0) + 1)
  let added = 0
  for (const line of split(after)) {
    const left = counts.get(line) ?? 0
    if (left) counts.set(line, left - 1)
    else added++
  }
  let removed = 0
  for (const left of counts.values()) removed += left
  return { added, removed }
}

/** Every file of `after` against the deployed copy `before` */
export async function diffFiles(after: string, files: string[], before: string | undefined): Promise<FileChange[]> {
  const old = before ? await filesUnder(before) : []
  const changes: FileChange[] = []
  for (const file of new Set([...files, ...old.filter(file => file !== BACKUP_MARKER)])) {
    const next = files.includes(file) ? await readFile(path.join(after, file)) : undefined
    const prev = before && old.includes(file) ? await readFile(path.join(before, file)) : undefined
    if (next && prev && next.equals(prev)) continue
    const nextText = next && decodeText(next)
    const prevText = prev && decodeText(prev)
    const binary = (next && nextText === undefined) || (prev && prevText === undefined) || undefined
    const { added, removed } = binary ? { added: 0, removed: 0 } : lineDiff(prevText ?? '', nextText ?? '')
    changes.push({ file, kind: !prev ? 'added' : !next ? 'removed' : 'modified', added, removed, ...binary ? { binary } : {} })
  }
  return changes
}

/** Node built-ins the files import or require, the risky ones marked; and other risky signals */
export function scanCode(sources: { file: string; text: string }[]): { modules: ModuleUse[]; signals: { name: string; files: string[] }[] } {
  const modules = new Map<string, Set<string>>()
  const signals = new Map<string, Set<string>>()
  for (const { file, text } of sources) {
    for (const match of text.matchAll(IMPORT)) {
      const specifier = match[2]
      const name = specifier.startsWith('node:') ? specifier.slice(5) : BUILTINS.has(specifier) ? specifier : undefined
      if (!name) continue
      if (!modules.has(name)) modules.set(name, new Set())
      modules.get(name)!.add(file)
    }
    for (const [name, pattern] of SIGNALS) {
      if (!pattern.test(text)) continue
      if (!signals.has(name)) signals.set(name, new Set())
      signals.get(name)!.add(file)
    }
  }
  const risky = (name: string) => RISKY.has(name) || RISKY.has(name.split('/')[0])
  return {
    modules: [...modules].map(([name, files]) => ({ name, risky: risky(name), files: [...files] }))
      .sort((a, b) => Number(b.risky) - Number(a.risky) || (a.name < b.name ? -1 : 1)),
    signals: [...signals].map(([name, files]) => ({ name, files: [...files] })),
  }
}

/** `export const inject = ...` as written, brackets balanced */
export function injectOf(code: string): string | undefined {
  const match = /export\s+const\s+inject\s*(?::[^=]+)?=\s*/.exec(code)
  if (!match) return
  const start = match.index + match[0].length
  const open = code[start]
  if (open !== '[' && open !== '{') return code.slice(start, code.indexOf('\n', start)).trim() || undefined
  let depth = 0
  for (let i = start; i < code.length && i < start + 2000; i++) {
    if (code[i] === '[' || code[i] === '{') depth++
    else if (code[i] === ']' || code[i] === '}') depth--
    if (!depth) return code.slice(start, i + 1).replace(/\s+/g, ' ')
  }
}

async function readJson(file: string): Promise<Record<string, any> | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** What deploying the workspace plugin `name` would do; throws DeployError when it cannot */
export async function planDeploy(plugins: PluginsApi, paths: DeployPaths, name: string): Promise<DeployPlan> {
  assertName(name)
  const source = path.join(paths.workspace, name)
  const pkg = await readJson(path.join(source, 'package.json'))
  if (!pkg) throw new DeployError(`开发区里没有插件 ${name}（或者它的 package.json 不是合法的 JSON）`)
  const packageName = `${HARNESS_SCOPE}${name}`
  if (pkg.name !== packageName) throw new DeployError(`package.json 的 name 必须是 ${packageName}，现在是 ${JSON.stringify(pkg.name)}`)
  if (!pkg.llbot || typeof pkg.llbot !== 'object') throw new DeployError('package.json 缺少 llbot 字段，宿主不会把它当成插件')
  const entry = entryOf(pkg)
  const entryFile = path.resolve(source, entry)
  if (!isInside(path.join(source, 'lib'), entryFile)) throw new DeployError(`入口 ${entry} 不在 lib/ 里；部署只复制 package.json、lib/ 和 llbot 里的资源`)
  if (!existsSync(entryFile)) throw new DeployError(`入口 ${entry} 不存在，先用 plugin_build 构建`)
  if (await newest(path.join(source, 'src')) > await newest(path.join(source, 'lib')) + 1000) {
    throw new DeployError('src 在上次构建之后又改过，先用 plugin_build 构建')
  }
  const { files, missingDeps } = await packageFiles(source, pkg)
  const { target } = deployTarget(plugins, name)
  const deployed = existsSync(path.join(target, 'package.json')) ? await readJson(path.join(target, 'package.json')) : undefined
  if (deployed && deployed.name !== packageName) throw new DeployError(`${target} 里是另一个包 ${deployed.name}，不能覆盖`)
  const hash = createHash('sha256')
  const sources: { file: string; text: string }[] = []
  for (const file of files) {
    const data = await readFile(path.join(source, file))
    hash.update(file).update('\0').update(data).update('\0')
    if (!file.startsWith('node_modules/') && /\.(c|m)?js$/.test(file)) sources.push({ file, text: data.toString('utf8') })
  }
  const deps = { ...pkg.dependencies, ...pkg.llbot.dependencies } as Record<string, string>
  const oldDeps = { ...deployed?.dependencies, ...deployed?.llbot?.dependencies } as Record<string, string>
  const dependencies = Object.entries(deps).filter(([dep, range]) => oldDeps[dep] !== range).map(([dep, range]) => `${dep}@${range}`)
  const warnings: string[] = []
  if (missingDeps.length) warnings.push(`以下 dependencies 尚未安装到开发区 node_modules（${missingDeps.join('、')}），请先用 deps_add 安装，否则插件加载时可能找不到它们`)
  const service = pkg.llbot.service ?? {}
  const list = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  const entryText = sources.find(item => path.resolve(source, item.file) === entryFile)?.text ?? ''
  return {
    name,
    packageName,
    version: typeof pkg.version === 'string' ? pkg.version : '0.0.0',
    source,
    files,
    fingerprint: hash.digest('hex'),
    ...deployed ? { previous: { version: String(deployed.version ?? '0.0.0') } } : {},
    changes: await diffFiles(source, files, deployed ? target : undefined),
    dependencies,
    services: { inject: injectOf(entryText), required: list(service.required), optional: list(service.optional), implements: list(service.implements) },
    ...scanCode(sources),
    warnings,
  }
}

/** What the owner reads before /y (design §10) */
export function approvalText(plan: DeployPlan): string {
  const lines = [`部署 ${plan.packageName} ${plan.version}${plan.previous ? `（现在部署的是 ${plan.previous.version}）` : '（第一次部署）'}`]
  const kinds = { added: '新增', removed: '删除', modified: '修改' }
  if (!plan.changes.length) lines.push('文件：和已部署的完全一样')
  else {
    lines.push(`改动的文件（${plan.changes.length} 个）：`)
    for (const change of plan.changes.slice(0, SHOWN_FILES)) {
      const counts = change.binary ? '二进制' : [change.added ? `+${change.added}` : '', change.removed ? `-${change.removed}` : ''].filter(Boolean).join(' ')
      lines.push(`  ${kinds[change.kind]} ${change.file}${counts ? `  ${counts}` : ''}`)
    }
    if (plan.changes.length > SHOWN_FILES) lines.push(`  ……还有 ${plan.changes.length - SHOWN_FILES} 个`)
  }
  lines.push(`新增或改动的依赖：${plan.dependencies.length ? plan.dependencies.join('、') : '无'}`)
  const { inject, required, optional, implements: provides } = plan.services
  const services = [
    inject && `inject ${inject}`,
    required.length && `需要 ${required.join('、')}`,
    optional.length && `可选 ${optional.join('、')}`,
    provides.length && `提供 ${provides.join('、')}`,
  ].filter(Boolean)
  lines.push(`用到的服务：${services.length ? services.join('；') : '无'}`)
  if (!plan.modules.length) lines.push('Node 内置模块：无')
  else {
    lines.push('Node 内置模块：')
    for (const use of plan.modules) lines.push(`  ${use.risky ? '【高风险】' : ''}node:${use.name}（${use.files.join('、')}）`)
  }
  for (const signal of plan.signals) lines.push(`【高风险】用到 ${signal.name}（${signal.files.join('、')}）`)
  for (const warning of plan.warnings) lines.push(`注意：${warning}`)
  return lines.join('\n')
}

async function listBackups(backups: string, name: string): Promise<{ dir: string; version: string; time: number }[]> {
  const base = path.join(backups, name)
  if (!existsSync(base)) return []
  const found = []
  for (const entry of await readdir(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = path.join(base, entry.name)
    const marker = await readJson(path.join(dir, BACKUP_MARKER))
    found.push({ dir, version: String(marker?.version ?? entry.name), time: Number(marker?.time ?? (await stat(dir)).mtimeMs) })
  }
  return found.sort((a, b) => b.time - a.time)
}

/** Copies the deployed `target` to `backups/<name>/<version>/` */
async function backup(target: string, backups: string, name: string): Promise<string> {
  const version = String((await readJson(path.join(target, 'package.json')))?.version ?? '0.0.0')
  const safe = version.replace(/[^\w.+-]/g, '_')
  let dir = path.join(backups, name, safe)
  if (existsSync(dir)) dir = path.join(backups, name, `${safe}-${Date.now()}`)
  await mkdir(path.dirname(dir), { recursive: true })
  await cp(target, dir, { recursive: true })
  await writeFile(path.join(dir, BACKUP_MARKER), JSON.stringify({ version, time: Date.now() }))
  return dir
}

/** Puts `stage` where `target` is; the scanner skips the dot names used meanwhile */
async function swap(stage: string, target: string) {
  const old = path.join(path.dirname(target), `.old-${path.basename(target)}-${randomBytes(4).toString('hex')}`)
  let moved = false
  if (existsSync(target)) {
    try {
      await rename(target, old)
      moved = true
    } catch {
      // Windows refuses to move a directory something holds open: replace its contents instead
      await rm(target, { recursive: true, force: true })
    }
  }
  try {
    await rename(stage, target)
  } catch (error) {
    try {
      await cp(stage, target, { recursive: true })
    } catch {
      if (moved) await rename(old, target).catch(() => {})
      throw error
    }
  }
  if (moved) await rm(old, { recursive: true, force: true }).catch(() => {})
}

/** Copies `files` of `source` into a dot-named directory next to `target`, then swaps it in */
async function install(source: string, files: string[], target: string) {
  const stage = path.join(path.dirname(target), `.deploy-${path.basename(target)}-${randomBytes(4).toString('hex')}`)
  try {
    for (const file of files) {
      if (file === BACKUP_MARKER) continue
      const to = path.join(stage, file)
      await mkdir(path.dirname(to), { recursive: true })
      await copyFile(path.join(source, file), to)
    }
    await swap(stage, target)
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => {})
  }
}

function describeStatus(status: PluginStatus): string {
  const flags = [status.disabled ? '已停用' : '', status.trusted === false ? '未信任' : ''].filter(Boolean)
  return `${status.id}：${status.state}${flags.length ? `（${flags.join('、')}）` : ''}${status.error ? `，错误：${status.error}` : ''}`
}

/** After the files changed: start, reload or leave each entry, then say how they are */
async function goLive(plugins: PluginsApi, packageName: string, first: boolean, done: string): Promise<DeployOutcome> {
  const lines = [done]
  let ok = true
  let waitingTrust = false
  let reload: ReloadResult | undefined
  let entries = plugins.list().filter(status => status.name === packageName)
  try {
    if (!entries.length) {
      // scan() lists a package it sees first as a disabled entry; add() is for when it did not
      entries = [await plugins.add(packageName, undefined, { trust: true })]
    } else if (first && entries.every(status => status.disabled)) {
      await plugins.enable(entries[0].id, { trust: true })
    } else {
      const running = entries.find(status => !status.disabled)
      if (running) reload = await plugins.reload(running.id)
    }
  } catch (error) {
    if (isTrustError(error)) waitingTrust = true
    else {
      ok = false
      lines.push(`上线失败：${error instanceof Error ? error.message : String(error)}${first ? '' : '。重载失败时旧版本还在运行'}`)
    }
  }
  if (waitingTrust) lines.push('这是新的第三方包，要主人在 WebUI 的插件页确认信任并启用后才会运行')
  if (reload?.status === 'restart-required') lines.push(`需要重启 Bot 才能生效：${reload.reason}`)
  else if (reload) lines.push('已重载')
  const statuses = plugins.list().filter(status => status.name === packageName)
  for (const status of statuses) {
    if (status.state === 'failed' || status.state === 'incompatible' || (!status.disabled && status.error)) ok = false
    lines.push(`条目 ${describeStatus(status)}`)
  }
  if (!statuses.length) {
    ok = false
    lines.push('扫描后没有找到这个包的条目，请用 logs_read 看宿主的日志')
  }
  if (!ok) lines.push('用 plugin_details 和 logs_read 查原因；改好后重新构建、部署，或者用 plugin_rollback 回到上一版')
  return { ok, text: lines.join('\n'), details: { packageName, reload, waitingTrust, entries: statuses.map(status => ({ id: status.id, state: status.state, error: status.error })) } }
}

/** Copies the plan's files into `<roots[0]>/@harness/<name>/`, the old version backed up first, and puts it live */
export async function deploy(plugins: PluginsApi, paths: DeployPaths, plan: DeployPlan): Promise<DeployOutcome> {
  const { root, scope, target } = deployTarget(plugins, plan.name)
  let first = true
  let saved: string | undefined
  await plugins.withPackageMutation(root, async () => {
    await mkdir(scope, { recursive: true })
    first = !existsSync(path.join(target, 'package.json'))
    if (!first) saved = await backup(target, paths.backups, plan.name)
    await install(plan.source, plan.files, target)
    await plugins.scan()
  })
  const done = `已部署 ${plan.packageName} ${plan.version} 到 ${target}${saved ? `，旧版本备份在 ${saved}` : ''}`
  return goLive(plugins, plan.packageName, first, done)
}

/** Puts the newest backup back and reloads; that backup is used up, so the next rollback goes one further */
export async function rollback(plugins: PluginsApi, paths: DeployPaths, name: string): Promise<DeployOutcome> {
  assertName(name)
  const [latest] = await listBackups(paths.backups, name)
  if (!latest) throw new DeployError(`${name} 没有可以回滚的备份`)
  const { root, target } = deployTarget(plugins, name)
  const packageName = `${HARNESS_SCOPE}${name}`
  const pkg = await readJson(path.join(latest.dir, 'package.json'))
  if (pkg?.name !== packageName) throw new DeployError(`备份 ${latest.dir} 不是 ${packageName}`)
  await plugins.withPackageMutation(root, async () => {
    const files = (await filesUnder(latest.dir)).filter(file => file !== BACKUP_MARKER)
    await install(latest.dir, files, target)
    await plugins.scan()
  })
  await rm(latest.dir, { recursive: true, force: true })
  return goLive(plugins, packageName, false, `已回滚 ${packageName} 到 ${latest.version}`)
}
