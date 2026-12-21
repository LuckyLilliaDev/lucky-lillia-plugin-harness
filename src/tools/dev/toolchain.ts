// Everything about where the toolchain comes from lives here, so it can be swapped as a whole.
//
// The bot ships a bare node, no npm. typescript and vitest are harness's own dependencies, which the market installs
// with it; they run as `process.execPath <bin>`. Packages the host shares with plugins (cordis, plugin-sdk...) are
// never installed into a plugin: the host's copies are used. A workspace plugin's node_modules is a directory of
// links to those package directories. plugin-sdk and @cordisjs/plugin-timer are copied instead: they import shared
// packages at test time, which Node resolves from where the files really are, and next to the host's copy (or
// harness's) the others may be missing.
import { existsSync, readFileSync } from 'node:fs'
import { cp, lstat, mkdir, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export class ToolchainError extends Error {}

export interface Toolchain {
  /** plugin-sdk's `luckylillia-plugin` bin */
  scaffold: string
  /** Package name -> directory a workspace plugin's node_modules links to */
  links: Map<string, string>
  /** Package name -> directory copied into it */
  copies: Map<string, string>
}

export interface Compiler {
  tsc: string
  vitest: string
}

const SDK = '@luckylillia-dev/plugin-sdk'
/** What the template's code and tests import, as the host shares them */
const SHARED = ['cordis', 'cosmokit', 'schemastery', '@standard-schema/spec', '@satorijs/element', '@satorijs/protocol']
const HERE = path.dirname(fileURLToPath(import.meta.url))
/** harness's package root: src/tools/dev or lib/tools/dev */
const PACKAGE_ROOT = path.resolve(HERE, '../../..')
const MARKER = '.harness-copy.json'

/** Where Node would find the bare name `name` from `from`: the package directory */
export function findPackage(name: string, from: string): string | undefined {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name)
    if (existsSync(path.join(candidate, 'package.json'))) return candidate
    if (path.dirname(dir) === dir) return
  }
}

function packageRootOf(file: string, name: string): string | undefined {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        if (JSON.parse(readFileSync(manifest, 'utf8')).name === name) return dir
      } catch {}
    }
    if (path.dirname(dir) === dir) return
  }
}

/** The host's copy of a shared package (its module hook pins the name for plugins), else one next to harness */
export function sharedPackage(name: string): string | undefined {
  try {
    const url = import.meta.resolve(name)
    if (url.startsWith('file:')) {
      const root = packageRootOf(fileURLToPath(url), name)
      if (root) return root
    }
  } catch {}
  return findPackage(name, HERE)
}

function binOf(dir: string, name: string): string {
  const { bin } = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
  const file = typeof bin === 'string' ? bin : bin?.[name]
  if (typeof file !== 'string') throw new ToolchainError(`${path.basename(dir)} 没有 ${name} 命令`)
  return path.join(dir, file)
}

/** What plugin_create and the workspace links need; tsc and vitest are resolveCompiler()'s */
export function resolveToolchain(): Toolchain {
  const sdk = sharedPackage(SDK)
  if (!sdk) throw new ToolchainError(`找不到 ${SDK}，无法创建插件`)
  // The bot's own SDK copy has only lib/: the published harness carries the scaffold in vendor/
  const scaffold = [findPackage(SDK, HERE), sdk, path.join(PACKAGE_ROOT, 'vendor', 'plugin-sdk')]
    .filter((dir): dir is string => !!dir)
    .map(dir => path.join(dir, 'bin', 'luckylillia-plugin.mjs'))
    .find(file => existsSync(file) && existsSync(path.join(file, '..', '..', 'template', 'package.json')))
  if (!scaffold) throw new ToolchainError(`找不到 ${SDK} 的插件模板（luckylillia-plugin create），无法创建插件`)
  const links = new Map<string, string>()
  for (const name of [...SHARED, 'undici']) {
    const dir = sharedPackage(name)
    if (dir) links.set(name, dir)
  }
  for (const name of ['cordis', 'schemastery', '@satorijs/element']) {
    if (!links.has(name)) throw new ToolchainError(`找不到 ${name}，无法准备开发区`)
  }
  for (const name of ['typescript', 'vitest', '@types/node']) {
    const dir = findPackage(name, HERE)
    if (dir) links.set(name, dir)
  }
  const copies = new Map<string, string>([[SDK, sdk]])
  const walkRuntimeDeps = (pkgName: string, fromDir: string) => {
    const found = findPackage(pkgName, fromDir) ?? findPackage(pkgName, HERE) ?? findPackage(pkgName, sdk)
    if (!found || copies.has(pkgName) || links.has(pkgName)) return
    if (pkgName.startsWith('@cordisjs/')) copies.set(pkgName, found)
    else links.set(pkgName, found)
    try {
      const depMeta = JSON.parse(readFileSync(path.join(found, 'package.json'), 'utf8'))
      for (const child of Object.keys(depMeta.dependencies ?? {})) {
        walkRuntimeDeps(child, found)
      }
    } catch {}
  }
  for (const runtimePkg of ['@cordisjs/timer', '@cordisjs/http', '@cordisjs/plugin-timer']) {
    walkRuntimeDeps(runtimePkg, HERE)
  }
  return { scaffold, links, copies }
}

export function resolveCompiler(): Compiler {
  if (process.platform === 'android') throw new ToolchainError('这个平台（Android）上还不能编译和测试插件：TypeScript 7 没有 Android 版的编译器')
  const typescript = findPackage('typescript', HERE)
  const vitest = findPackage('vitest', HERE)
  if (!typescript || !vitest) throw new ToolchainError('找不到 TypeScript 或 vitest：Harness 的依赖没有装全，请重新安装这个插件')
  // TypeScript 7 is a native program, one package per platform
  const native = `@typescript/typescript-${process.platform}-${process.arch}`
  if (!findPackage(native, typescript)) {
    throw new ToolchainError(`这个平台（${process.platform}-${process.arch}）上还不能编译和测试插件：没有 TypeScript 7 的编译器 ${native}`)
  }
  return { tsc: binOf(typescript, 'tsc'), vitest: binOf(vitest, 'vitest') }
}

/** Real paths of the linked packages: the file tools may read their type declarations */
export async function readableDirs(toolchain: Toolchain): Promise<string[]> {
  const dirs = [...toolchain.links.entries()].filter(([name]) => name !== 'typescript' && name !== 'vitest').map(([, dir]) => dir)
  return (await Promise.all(dirs.map(dir => realpath(dir).catch(() => undefined)))).filter((dir): dir is string => !!dir)
}

/** Fills `<dir>/node_modules`: links, and fresh copies; what is already right stays */
export async function prepareWorkspace(dir: string, toolchain: Toolchain) {
  const modules = path.join(dir, 'node_modules')
  const existing = await lstat(modules).catch(() => undefined)
  if (existing && !existing.isDirectory()) await removeEntry(modules)
  await mkdir(modules, { recursive: true })
  for (const [name, target] of toolchain.links) await link(path.join(modules, name), target)
  for (const [name, source] of toolchain.copies) await copyPackage(source, path.join(modules, name))
}

async function removeEntry(at: string) {
  const info = await lstat(at).catch(() => undefined)
  if (!info) return
  // A link (a junction too) goes by itself, never what it points to
  if (info.isSymbolicLink()) await unlink(at)
  else await rm(at, { recursive: true, force: true })
}

async function link(at: string, target: string) {
  const info = await lstat(at).catch(() => undefined)
  if (info?.isSymbolicLink()) {
    const [current, wanted] = await Promise.all([realpath(at).catch(() => ''), realpath(target)])
    if (samePath(current, wanted)) return
  }
  if (info) await removeEntry(at)
  await mkdir(path.dirname(at), { recursive: true })
  await symlink(target, at, process.platform === 'win32' ? 'junction' : 'dir')
}

async function copyPackage(source: string, target: string) {
  const { version } = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'))
  const marker = JSON.stringify({ source: path.resolve(source), version })
  if (await readFile(path.join(target, MARKER), 'utf8').catch(() => '') === marker) return
  await removeEntry(target)
  const root = path.resolve(source)
  await cp(root, target, {
    recursive: true,
    dereference: true,
    // What runs and type-checks: no dependencies, sources, scaffold or docs
    filter: (file) => {
      if (path.dirname(path.resolve(file)) !== root) return true
      const name = path.basename(file)
      return !['node_modules', 'bin', 'template', 'src'].includes(name) && !name.endsWith('.md')
    },
  })
  await writeFile(path.join(target, MARKER), marker)
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}
