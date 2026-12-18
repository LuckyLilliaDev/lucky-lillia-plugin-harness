import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context, Schema, type LogQuery, type LogRecord, type Logs } from '@luckylillia-dev/plugin-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentSession, type ChatBinding } from '../src/agent/session.js'
import { ToolExecutor, ToolRegistry } from '../src/tools-service/index.js'
import {
  approvalText,
  deploy,
  DeployError,
  entryOf,
  injectOf,
  lineDiff,
  planDeploy,
  rollback,
  scanCode,
  type DeployPaths,
  type DeployPlan,
} from '../src/tools/framework/deploy.js'
import { registerFrameworkTools, rollbackCommand, schemaSummary, SELF } from '../src/tools/framework/index.js'
import type {
  ConfigSetPatch,
  DependencyReport,
  PluginDescription,
  PluginsApi,
  PluginStatus,
  ReloadResult,
} from '../src/tools/framework/plugins.js'

class PluginTrustRequiredError extends Error {
  constructor(name: string) {
    super(`Plugin ${name} has not been trusted`)
  }
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

async function makeTempDir(prefix = 'harness-deploy-test-'): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), prefix))
  const dir = await realpath(raw)
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function makeStatus(overrides: Partial<PluginStatus> & { id: string; name: string }): PluginStatus {
  return {
    version: '0.1.0',
    manifest: {},
    disabled: false,
    state: 'active',
    missingDeps: [],
    reloadCount: 0,
    service: { required: [], optional: [], implements: [] },
    ...overrides,
  }
}

interface MockPluginsState {
  api: PluginsApi & { entrySettings: ReturnType<typeof vi.fn> }
  entries: Map<string, PluginStatus>
  descriptions: Map<string, PluginDescription>
  reports: Map<string, DependencyReport>
  mutationCalls: string[]
  scanCalls: number
  addCalls: unknown[][]
  enableCalls: unknown[][]
  disableCalls: unknown[][]
  reloadCalls: string[]
  patchCalls: { id: string; patches: readonly ConfigSetPatch[] }[]
  nextAddError?: Error
  nextEnableError?: Error
  nextReloadResult: ReloadResult
  onScan?: () => void
}

function createMockPlugins(root: string, initial: PluginStatus[] = []): MockPluginsState {
  const entries = new Map<string, PluginStatus>(initial.map(e => [e.id, e]))
  const descriptions = new Map<string, PluginDescription>()
  const reports = new Map<string, DependencyReport>()
  const entrySettings = vi.fn(() => {
    throw new Error('entrySettings() must never be called')
  })

  const state: MockPluginsState = {
    api: null as any,
    entries,
    descriptions,
    reports,
    mutationCalls: [],
    scanCalls: 0,
    addCalls: [],
    enableCalls: [],
    disableCalls: [],
    reloadCalls: [],
    patchCalls: [],
    nextReloadResult: { status: 'reloaded' },
  }

  state.api = {
    config: { roots: [root] },
    entrySettings,
    list: () => [...entries.values()],
    get: (id: string) => {
      const found = entries.get(id)
      if (!found) throw new Error(`missing entry ${id}`)
      return found
    },
    dependencies: (id: string) =>
      reports.get(id) ?? { dependencies: [], packages: [], conflicts: [] },
    describe: async (id: string) =>
      descriptions.get(id) ?? { schema: undefined, effective: {}, rev: '1', secrets: [] },
    patchConfig: async (id: string, patches: readonly ConfigSetPatch[]) => {
      state.patchCalls.push({ id, patches })
      const current = entries.get(id)
      if (!current) throw new Error(`missing entry ${id}`)
      return current
    },
    enable: async (...args: unknown[]) => {
      state.enableCalls.push(args)
      const id = args[0] as string
      if (state.nextEnableError) {
        const err = state.nextEnableError
        state.nextEnableError = undefined
        throw err
      }
      const current = entries.get(id)
      if (!current) throw new Error(`missing entry ${id}`)
      const next: PluginStatus = { ...current, disabled: false, state: 'active' }
      entries.set(id, next)
      return next
    },
    disable: async (...args: unknown[]) => {
      state.disableCalls.push(args)
      const id = args[0] as string
      const current = entries.get(id)
      if (!current) throw new Error(`missing entry ${id}`)
      const next: PluginStatus = { ...current, disabled: true, state: 'disposed' }
      entries.set(id, next)
      return next
    },
    scan: async () => {
      state.scanCalls++
      state.onScan?.()
    },
    add: async (...args: unknown[]) => {
      state.addCalls.push(args)
      const name = args[0] as string
      if (state.nextAddError) {
        const err = state.nextAddError
        state.nextAddError = undefined
        // Mirror host behavior: untrusted package still appears as disabled/untrusted entry after scan
        if (![...entries.values()].some(e => e.name === name)) {
          const entry = makeStatus({ id: `entry-${name}`, name, disabled: true, trusted: false, state: 'disposed' })
          entries.set(entry.id, entry)
        }
        throw err
      }
      const entry = makeStatus({ id: `entry-${name}`, name, disabled: false, trusted: true, state: 'active' })
      entries.set(entry.id, entry)
      return entry
    },
    reload: async (id: string) => {
      state.reloadCalls.push(id)
      const current = entries.get(id)
      if (current) entries.set(id, { ...current, reloadCount: current.reloadCount + 1 })
      return state.nextReloadResult
    },
    withPackageMutation: async <T>(r: string, task: () => Promise<T>): Promise<T> => {
      state.mutationCalls.push(r)
      return task()
    },
  }

  return state
}

async function writeWorkspacePlugin(
  workspace: string,
  name: string,
  opts?: {
    pkg?: Record<string, any>
    libIndex?: string
    srcIndex?: string
    extraFiles?: Record<string, string | Buffer>
    srcNewerByMs?: number
  },
) {
  const dir = path.join(workspace, name)
  await mkdir(path.join(dir, 'src'), { recursive: true })
  await mkdir(path.join(dir, 'lib'), { recursive: true })

  const pkg = opts?.pkg ?? {
    name: `@harness/${name}`,
    version: '0.1.0',
    type: 'module',
    main: 'lib/index.js',
    llbot: {
      title: name,
      service: { required: ['commands'], optional: [], implements: [] },
    },
  }
  await writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2))

  const srcFile = path.join(dir, 'src', 'index.ts')
  const libFile = path.join(dir, 'lib', 'index.js')
  await writeFile(srcFile, opts?.srcIndex ?? 'export const name = "demo"\n')
  if (opts?.libIndex !== undefined) {
    await writeFile(libFile, opts.libIndex)
  } else {
    await writeFile(libFile, 'export const inject = ["commands"]\nexport function apply() {}\n')
  }

  for (const [rel, content] of Object.entries(opts?.extraFiles ?? {})) {
    const full = path.join(dir, rel)
    await mkdir(path.dirname(full), { recursive: true })
    await writeFile(full, content)
  }

  // Deterministic timestamps: by default lib is newer than src
  const now = Date.now()
  if (opts?.srcNewerByMs !== undefined) {
    const libTime = new Date(now - opts.srcNewerByMs - 5000)
    const srcTime = new Date(now)
    await utimes(libFile, libTime, libTime)
    await utimes(srcFile, srcTime, srcTime)
  } else {
    const srcTime = new Date(now - 5000)
    const libTime = new Date(now)
    await utimes(srcFile, srcTime, srcTime)
    await utimes(libFile, libTime, libTime)
  }

  return dir
}

describe('deploy helper functions', () => {
  it('lineDiff counts added and removed lines as multisets and ignores moves', () => {
    expect(lineDiff('a\nb\nc\n', 'a\nb\nc\n')).toEqual({ added: 0, removed: 0 })
    expect(lineDiff('a\nb\nc\n', 'c\na\nb\n')).toEqual({ added: 0, removed: 0 })
    expect(lineDiff('a\nb\n', 'a\nb\nc\nd\n')).toEqual({ added: 2, removed: 0 })
    expect(lineDiff('a\nb\nc\n', 'a\n')).toEqual({ added: 0, removed: 2 })
    expect(lineDiff('a\r\nb\r\n', 'a\nc\n')).toEqual({ added: 1, removed: 1 })
    expect(lineDiff('', 'x\ny')).toEqual({ added: 2, removed: 0 })
    expect(lineDiff('x\ny', '')).toEqual({ added: 0, removed: 2 })
  })

  it('scanCode detects risky vs safe Node built-ins and risky runtime signals', () => {
    const result = scanCode([
      {
        file: 'lib/a.js',
        text: [
          `import { exec } from 'node:child_process'`,
          `import path from 'node:path'`,
          `import fs from 'fs'`,
          `const net = require('net')`,
          `import { randomUUID } from 'node:crypto'`,
          `import { Context } from '@luckylillia-dev/plugin-sdk'`,
          `import './helper.js'`,
          `const secret = process.env.API_KEY`,
        ].join('\n'),
      },
      {
        file: 'lib/b.js',
        text: [
          `const mod = await import('node:fs/promises')`,
          `eval('1 + 1')`,
          `const fn = new Function('return 2')`,
        ].join('\n'),
      },
    ])

    const byName = new Map(result.modules.map(m => [m.name, m]))
    expect(byName.get('child_process')).toEqual({ name: 'child_process', risky: true, files: ['lib/a.js'] })
    expect(byName.get('fs')).toEqual({ name: 'fs', risky: true, files: ['lib/a.js'] })
    expect(byName.get('fs/promises')).toEqual({ name: 'fs/promises', risky: true, files: ['lib/b.js'] })
    expect(byName.get('net')).toEqual({ name: 'net', risky: true, files: ['lib/a.js'] })
    expect(byName.get('path')).toEqual({ name: 'path', risky: false, files: ['lib/a.js'] })
    expect(byName.get('crypto')).toEqual({ name: 'crypto', risky: false, files: ['lib/a.js'] })
    expect(byName.has('@luckylillia-dev/plugin-sdk')).toBe(false)

    // Risky modules are sorted before safe modules
    const firstSafeIndex = result.modules.findIndex(m => !m.risky)
    const lastRiskyIndex = result.modules.map(m => m.risky).lastIndexOf(true)
    expect(lastRiskyIndex).toBeLessThan(firstSafeIndex)

    expect(result.signals).toEqual([
      { name: 'process.env', files: ['lib/a.js'] },
      { name: 'eval()', files: ['lib/b.js'] },
      { name: 'new Function()', files: ['lib/b.js'] },
    ])
  })

  it('injectOf extracts array, object, typed, and identifier inject declarations', () => {
    expect(injectOf(`export const inject = ['http', 'storage']`)).toBe(`['http', 'storage']`)
    expect(injectOf(`export const inject: string[] = [\n  'http',\n  'logs'\n]`)).toBe(`[ 'http', 'logs' ]`)
    expect(injectOf(`export const inject = {\n  required: ['http'],\n  optional: ['logs']\n}`)).toBe(
      `{ required: ['http'], optional: ['logs'] }`,
    )
    expect(injectOf(`export const inject = SERVICES\nexport function apply() {}`)).toBe('SERVICES')
    expect(injectOf(`export function apply() {}`)).toBeUndefined()
  })

  it('entryOf resolves exports string, dot/conditional exports, main, and default fallback', () => {
    expect(entryOf({ exports: './lib/str.js' })).toBe('./lib/str.js')
    expect(entryOf({ exports: { '.': './lib/dot.js' } })).toBe('./lib/dot.js')
    expect(entryOf({ exports: { '.': { import: './lib/esm.js', default: './lib/def.js' } } })).toBe('./lib/esm.js')
    expect(entryOf({ exports: { '.': { default: './lib/def.js' } } })).toBe('./lib/def.js')
    expect(entryOf({ exports: { node: './lib/node.js' } })).toBe('./lib/node.js')
    expect(entryOf({ main: 'lib/main.js' })).toBe('lib/main.js')
    expect(entryOf({})).toBe('index.js')
  })

  it('approvalText renders changes, truncation, services, risky modules, signals, and warnings', () => {
    const plan: DeployPlan = {
      name: 'demo',
      packageName: '@harness/demo',
      version: '0.2.0',
      source: '/ws/demo',
      files: ['package.json', 'lib/index.js'],
      fingerprint: 'abc',
      previous: { version: '0.1.0' },
      changes: [
        { file: 'lib/index.js', kind: 'modified', added: 5, removed: 2 },
        { file: 'assets/icon.png', kind: 'added', added: 0, removed: 0, binary: true },
        { file: 'lib/old.js', kind: 'removed', added: 0, removed: 10 },
      ],
      dependencies: ['foo@^1.0.0'],
      services: { inject: `['http']`, required: ['http'], optional: ['logs'], implements: ['demo'] },
      modules: [
        { name: 'child_process', risky: true, files: ['lib/index.js'] },
        { name: 'path', risky: false, files: ['lib/index.js'] },
      ],
      signals: [{ name: 'process.env', files: ['lib/index.js'] }],
      warnings: ['部署不会安装 dependencies（foo）'],
    }
    const text = approvalText(plan)
    expect(text).toContain('部署 @harness/demo 0.2.0（现在部署的是 0.1.0）')
    expect(text).toContain('修改 lib/index.js  +5 -2')
    expect(text).toContain('新增 assets/icon.png  二进制')
    expect(text).toContain('删除 lib/old.js  -10')
    expect(text).toContain('新增或改动的依赖：foo@^1.0.0')
    expect(text).toContain(`inject ['http']`)
    expect(text).toContain('需要 http')
    expect(text).toContain('可选 logs')
    expect(text).toContain('提供 demo')
    expect(text).toContain('【高风险】node:child_process（lib/index.js）')
    expect(text).toContain('  node:path（lib/index.js）')
    expect(text).toContain('【高风险】用到 process.env（lib/index.js）')
    expect(text).toContain('注意：部署不会安装 dependencies（foo）')

    // First deploy with > 30 files truncates list
    const manyChanges = Array.from({ length: 35 }, (_, i) => ({
      file: `lib/f${i}.js`,
      kind: 'added' as const,
      added: 1,
      removed: 0,
    }))
    const firstText = approvalText({ ...plan, previous: undefined, changes: manyChanges })
    expect(firstText).toContain('（第一次部署）')
    expect(firstText).toContain('……还有 5 个')
  })

  it('schemaSummary formats schemastery JSON schemas with types, nesting, secrets, and hidden skipping', () => {
    const configSchema = Schema.intersect([
      Schema.object({
        greeting: Schema.string().description('Greeting text'),
        port: Schema.natural().description('Listen port'),
        ratio: Schema.number().description('Scale factor'),
        enabled: Schema.boolean().description('Turn on'),
        tags: Schema.array(Schema.string()).description('Tag list'),
        mode: Schema.union([Schema.const('fast'), Schema.const('safe')]).description('Run mode'),
        apiKey: Schema.string().role('secret').description('API secret'),
        internal: Schema.string().hidden().description('Should not show'),
        http: Schema.object({
          timeout: Schema.natural().description('Request timeout'),
        }).description('HTTP options'),
      }),
    ])

    const lines = schemaSummary(configSchema.toJSON())
    expect(lines).toContain('greeting（字符串）：Greeting text')
    expect(lines).toContain('port（整数）：Listen port')
    expect(lines).toContain('ratio（数字）：Scale factor')
    expect(lines).toContain('enabled（开关）：Turn on')
    expect(lines).toContain('tags（字符串列表）：Tag list')
    expect(lines).toContain('mode（"fast" | "safe"）：Run mode')
    expect(lines).toContain('apiKey（字符串，密文）：API secret')
    expect(lines).toContain('http（对象）：HTTP options')
    expect(lines).toContain('http.timeout（整数）：Request timeout')
    expect(lines.some(l => l.includes('internal'))).toBe(false)
    expect(schemaSummary(null)).toEqual([])
  })
})

describe('planDeploy validation', () => {
  it('rejects invalid plugin names, missing plugin, malformed package.json, wrong name, missing llbot, bad entry, missing lib, and stale lib', async () => {
    const base = await makeTempDir()
    const workspace = path.join(base, 'workspace')
    const root = path.join(base, 'plugins')
    const backups = path.join(base, 'backups')
    await mkdir(workspace, { recursive: true })
    await mkdir(root, { recursive: true })
    const paths: DeployPaths = { workspace, backups }
    const mock = createMockPlugins(root)

    // Invalid name
    await expect(planDeploy(mock.api, paths, 'Bad_Name')).rejects.toThrow(DeployError)

    // Missing plugin
    await expect(planDeploy(mock.api, paths, 'missing')).rejects.toThrow(/没有插件/)

    // Malformed package.json
    await mkdir(path.join(workspace, 'bad-json'), { recursive: true })
    await writeFile(path.join(workspace, 'bad-json', 'package.json'), '{not-json')
    await expect(planDeploy(mock.api, paths, 'bad-json')).rejects.toThrow(/package\.json/)

    // Wrong package name
    await writeWorkspacePlugin(workspace, 'wrong-name', {
      pkg: { name: 'not-harness-name', version: '0.1.0', main: 'lib/index.js', llbot: {} },
    })
    await expect(planDeploy(mock.api, paths, 'wrong-name')).rejects.toThrow(/@harness\/wrong-name/)

    // Missing llbot
    await writeWorkspacePlugin(workspace, 'no-llbot', {
      pkg: { name: '@harness/no-llbot', version: '0.1.0', main: 'lib/index.js' },
    })
    await expect(planDeploy(mock.api, paths, 'no-llbot')).rejects.toThrow(/llbot/)

    // Entry outside lib/
    await writeWorkspacePlugin(workspace, 'bad-entry', {
      pkg: { name: '@harness/bad-entry', version: '0.1.0', main: 'src/index.js', llbot: {} },
    })
    await expect(planDeploy(mock.api, paths, 'bad-entry')).rejects.toThrow(/不在 lib\//)

    // Missing built entry
    await writeWorkspacePlugin(workspace, 'no-lib', {
      pkg: { name: '@harness/no-lib', version: '0.1.0', main: 'lib/index.js', llbot: {} },
    })
    await rm(path.join(workspace, 'no-lib', 'lib', 'index.js'))
    await expect(planDeploy(mock.api, paths, 'no-lib')).rejects.toThrow(/不存在/)

    // src/ newer than lib/
    await writeWorkspacePlugin(workspace, 'stale-lib', { srcNewerByMs: 5000 })
    await expect(planDeploy(mock.api, paths, 'stale-lib')).rejects.toThrow(/src 在上次构建之后又改过/)

    // Valid plugin with unmanaged dependency produces warning
    await writeWorkspacePlugin(workspace, 'with-dep', {
      pkg: {
        name: '@harness/with-dep',
        version: '0.1.0',
        main: 'lib/index.js',
        dependencies: { '@luckylillia-dev/plugin-sdk': '^1.3.0', 'left-pad': '^1.0.0' },
        llbot: { title: 'With Dep' },
      },
    })
    const plan = await planDeploy(mock.api, paths, 'with-dep')
    expect(plan.warnings.some(w => w.includes('left-pad'))).toBe(true)
    expect(plan.warnings.some(w => w.includes('plugin-sdk'))).toBe(false)
  })
})

describe('deploy and rollback lifecycle', () => {
  it('deploys first version with llbot assets, never passes trust, and handles PluginTrustRequiredError', async () => {
    const base = await makeTempDir()
    const workspace = path.join(base, 'workspace')
    const root = path.join(base, 'plugins')
    const backups = path.join(base, 'backups')
    await mkdir(workspace, { recursive: true })
    await mkdir(root, { recursive: true })
    const paths: DeployPaths = { workspace, backups }
    const mock = createMockPlugins(root)

    await writeWorkspacePlugin(workspace, 'hello', {
      pkg: {
        name: '@harness/hello',
        version: '0.1.0',
        type: 'module',
        main: 'lib/index.js',
        llbot: {
          title: 'Hello',
          icon: './assets/icon.png',
          details: './docs/readme.md',
          screenshots: [{ src: './assets/shot.png' }],
          webui: './webui/entry.js',
        },
      },
      libIndex: 'export const version = 1\n',
      extraFiles: {
        'assets/icon.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
        'assets/shot.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
        'docs/readme.md': '# Hello\n',
        'webui/entry.js': 'export default {}\n',
        'webui/helper.js': 'export const x = 1\n',
      },
    })

    // Simulate untrusted third-party package error on first add()
    mock.nextAddError = new PluginTrustRequiredError('@harness/hello')

    const plan = await planDeploy(mock.api, paths, 'hello')
    const outcome = await deploy(mock.api, paths, plan)

    expect(outcome.ok).toBe(true)
    expect(outcome.text).toContain('WebUI')
    expect(outcome.text).toContain('信任')
    expect((outcome.details as any).waitingTrust).toBe(true)

    // Verify copied files (package.json, lib/, llbot assets, NO src/)
    const target = path.join(root, '@harness', 'hello')
    expect(existsSync(path.join(target, 'package.json'))).toBe(true)
    expect(await readFile(path.join(target, 'lib', 'index.js'), 'utf8')).toBe('export const version = 1\n')
    expect(existsSync(path.join(target, 'assets', 'icon.png'))).toBe(true)
    expect(existsSync(path.join(target, 'assets', 'shot.png'))).toBe(true)
    expect(existsSync(path.join(target, 'docs', 'readme.md'))).toBe(true)
    expect(existsSync(path.join(target, 'webui', 'entry.js'))).toBe(true)
    expect(existsSync(path.join(target, 'webui', 'helper.js'))).toBe(true)
    expect(existsSync(path.join(target, 'src', 'index.ts'))).toBe(false)

    // Verify API calls and that add() trusts the deployed package by default
    expect(mock.mutationCalls).toEqual([root])
    expect(mock.scanCalls).toBe(1)
    expect(mock.addCalls).toEqual([['@harness/hello', undefined, { trust: true }]])
  })

  it('backs up previous version on subsequent deploy, reloads, and rolls back cleanly', async () => {
    const base = await makeTempDir()
    const workspace = path.join(base, 'workspace')
    const root = path.join(base, 'plugins')
    const backups = path.join(base, 'backups')
    await mkdir(workspace, { recursive: true })
    await mkdir(root, { recursive: true })
    const paths: DeployPaths = { workspace, backups }
    const mock = createMockPlugins(root)

    // Deploy v0.1.0
    await writeWorkspacePlugin(workspace, 'greeter', {
      pkg: { name: '@harness/greeter', version: '0.1.0', main: 'lib/index.js', llbot: { title: 'Greeter' } },
      libIndex: 'export const v = "0.1.0"\n',
    })
    const plan1 = await planDeploy(mock.api, paths, 'greeter')
    const out1 = await deploy(mock.api, paths, plan1)
    expect(out1.ok).toBe(true)
    expect(mock.addCalls).toEqual([['@harness/greeter', undefined, { trust: true }]])
    expect(mock.reloadCalls).toEqual([])

    // Update workspace to v0.2.0 and deploy again
    await writeWorkspacePlugin(workspace, 'greeter', {
      pkg: { name: '@harness/greeter', version: '0.2.0', main: 'lib/index.js', llbot: { title: 'Greeter' } },
      libIndex: 'export const v = "0.2.0"\n',
    })
    const plan2 = await planDeploy(mock.api, paths, 'greeter')
    expect(plan2.previous).toEqual({ version: '0.1.0' })
    const out2 = await deploy(mock.api, paths, plan2)
    expect(out2.ok).toBe(true)
    expect(out2.text).toContain('旧版本备份在')
    expect(out2.text).toContain('已重载')
    expect(mock.reloadCalls).toEqual(['entry-@harness/greeter'])

    const target = path.join(root, '@harness', 'greeter')
    expect(await readFile(path.join(target, 'lib', 'index.js'), 'utf8')).toBe('export const v = "0.2.0"\n')

    const backupDir = path.join(backups, 'greeter', '0.1.0')
    expect(existsSync(path.join(backupDir, '.backup.json'))).toBe(true)
    expect(await readFile(path.join(backupDir, 'lib', 'index.js'), 'utf8')).toBe('export const v = "0.1.0"\n')

    // Rollback restores v0.1.0, deletes that backup, and reloads
    const rb = await rollback(mock.api, paths, 'greeter')
    expect(rb.ok).toBe(true)
    expect(rb.text).toContain('已回滚 @harness/greeter 到 0.1.0')
    expect(await readFile(path.join(target, 'lib', 'index.js'), 'utf8')).toBe('export const v = "0.1.0"\n')
    expect(existsSync(path.join(target, '.backup.json'))).toBe(false)
    expect(existsSync(backupDir)).toBe(false)
    expect(mock.reloadCalls).toEqual(['entry-@harness/greeter', 'entry-@harness/greeter'])

    // No backup left -> rollback throws DeployError
    await expect(rollback(mock.api, paths, 'greeter')).rejects.toThrow(DeployError)
    const remainingBackups = await readdir(path.join(backups, 'greeter'))
    expect(remainingBackups).toEqual([])
  })

  it('calls enable without trust when scan lists a disabled entry on first deploy and reports restart-required on reload', async () => {
    const base = await makeTempDir()
    const workspace = path.join(base, 'workspace')
    const root = path.join(base, 'plugins')
    const backups = path.join(base, 'backups')
    await mkdir(workspace, { recursive: true })
    await mkdir(root, { recursive: true })
    const paths: DeployPaths = { workspace, backups }
    const mock = createMockPlugins(root)

    await writeWorkspacePlugin(workspace, 'scanned', {
      pkg: { name: '@harness/scanned', version: '0.1.0', main: 'lib/index.js', llbot: { title: 'Scanned' } },
      libIndex: 'export const v = 1\n',
    })

    // Host scan() discovers the newly copied package as a disabled entry before goLive() runs
    mock.onScan = () => {
      if (!mock.entries.has('scan-entry')) {
        mock.entries.set('scan-entry', makeStatus({ id: 'scan-entry', name: '@harness/scanned', disabled: true, trusted: true, state: 'disposed' }))
      }
    }

    const plan1 = await planDeploy(mock.api, paths, 'scanned')
    const out1 = await deploy(mock.api, paths, plan1)
    expect(out1.ok).toBe(true)
    expect(mock.addCalls).toEqual([])
    expect(mock.enableCalls).toEqual([['scan-entry', { trust: true }]])

    // Second deploy with restart-required reload response
    await writeWorkspacePlugin(workspace, 'scanned', {
      pkg: { name: '@harness/scanned', version: '0.2.0', main: 'lib/index.js', llbot: { title: 'Scanned' } },
      libIndex: 'export const v = 2\n',
    })
    mock.nextReloadResult = { status: 'restart-required', reason: 'service schema changed' }
    const plan2 = await planDeploy(mock.api, paths, 'scanned')
    const out2 = await deploy(mock.api, paths, plan2)
    expect(out2.ok).toBe(true)
    expect(out2.text).toContain('需要重启 Bot 才能生效：service schema changed')
  })
})

describe('registerFrameworkTools via ToolRegistry and ToolExecutor', () => {
  async function setupFrameworkTools(opts?: {
    entries?: PluginStatus[]
    logs?: LogRecord[]
    approve?: ChatBinding['approve']
  }) {
    const base = await makeTempDir()
    const workspace = path.join(base, 'workspace')
    const root = path.join(base, 'plugins')
    const backups = path.join(base, 'backups')
    await mkdir(workspace, { recursive: true })
    await mkdir(root, { recursive: true })

    const paths: DeployPaths = { workspace, backups }
    const mock = createMockPlugins(root, opts?.entries ?? [])
    const logQueries: (LogQuery | undefined)[] = []
    const logRecords = opts?.logs ?? []
    const logsApi: Logs = {
      recent(query?: LogQuery) {
        logQueries.push(query)
        let list = [...logRecords]
        if (query?.plugin) {
          list = list.filter(r => r.plugin?.id === query.plugin || r.plugin?.name === query.plugin)
        }
        if (query?.types?.length) {
          list = list.filter(r => query.types!.includes(r.type))
        }
        if (query?.since !== undefined) {
          list = list.filter(r => r.timestamp > query.since!)
        }
        if (query?.limit !== undefined && list.length > query.limit) {
          list = list.slice(list.length - query.limit)
        }
        return list
      },
    }

    const ctx = new Context()
    ctx.provide('plugins', mock.api)
    ctx.provide('logs', logsApi)
    await ctx.plugin(ToolRegistry)
    await ctx.plugin({
      name: 'framework-tools-test',
      inject: ['tools', 'plugins'],
      apply(c) {
        registerFrameworkTools(c, paths)
      },
    })
    // Allow child ctx.inject(['logs'], ...) fiber to settle
    await new Promise(resolve => setImmediate(resolve))

    const tools = new ToolExecutor(ctx, () => ctx.get('tools'), { current: { policies: {}, outputLimit: 100_000 } })
    const binding: ChatBinding = {
      send: async () => {},
      approve: opts?.approve ?? (async () => ({ allowed: true })),
    }
    const session = new AgentSession('qq:1/private:owner', workspace, 'test-model', binding)

    cleanups.push(async () => {
      await ctx.registry.delete(ToolRegistry)
    })

    const runTool = (name: string, args: Record<string, unknown> = {}, id = `call_${Math.random().toString(36).slice(2)}`) =>
      tools.execute(session, { id, name, arguments: JSON.stringify(args) }, new AbortController().signal)

    return { ctx, tools, session, paths, root, mock, logQueries, runTool }
  }

  it('plugin_deploy previews plan and refuses if files change between preview and execute', async () => {
    const previews: string[] = []
    let mutateDuringApprove = false
    let wsDir = ''

    const env = await setupFrameworkTools({
      approve: async (req) => {
        previews.push(req.text)
        if (mutateDuringApprove) {
          const libFile = path.join(wsDir, 'app', 'lib', 'index.js')
          await writeFile(libFile, 'export const tampered = true\n')
          const future = new Date(Date.now() + 2000)
          await utimes(libFile, future, future)
        }
        return { allowed: true }
      },
    })
    wsDir = env.paths.workspace
    await writeWorkspacePlugin(wsDir, 'app', { libIndex: 'export const ok = true\n' })

    // 1. Tamper between preview and execute -> deploy refused
    mutateDuringApprove = true
    const tamperedResult = await env.runTool('plugin_deploy', { name: 'app' })
    expect(tamperedResult.isError).toBe(true)
    expect(String(tamperedResult.content)).toContain('审批之后文件又变了')
    expect(previews[0]).toContain('部署 @harness/app 0.1.0（第一次部署）')
    expect(env.mock.mutationCalls).toEqual([])

    // 2. Without tampering -> deploy succeeds
    mutateDuringApprove = false
    const okResult = await env.runTool('plugin_deploy', { name: 'app' })
    expect(okResult.isError).toBe(false)
    expect(String(okResult.content)).toContain('已部署 @harness/app 0.1.0')
    expect(env.mock.mutationCalls).toEqual([env.root])

    // 3. Deploy v0.2.0 then rollback via plugin_rollback tool
    await writeWorkspacePlugin(wsDir, 'app', {
      pkg: { name: '@harness/app', version: '0.2.0', main: 'lib/index.js', llbot: { title: 'App' } },
      libIndex: 'export const ok = 2\n',
    })
    const v2Result = await env.runTool('plugin_deploy', { name: 'app' })
    expect(v2Result.isError).toBe(false)
    const rbResult = await env.runTool('plugin_rollback', { name: 'app' })
    expect(rbResult.isError).toBe(false)
    expect(String(rbResult.content)).toContain('已回滚 @harness/app 到 0.1.0')
  })

  it('plugin_list and plugin_details report statuses, flags, dependencies, and conflicts', async () => {
    const p1 = makeStatus({
      id: 'p1',
      name: '@harness/echo',
      version: '1.2.3',
      title: 'Echo Bot',
      description: 'Echoes messages',
      state: 'pending',
      missingDeps: ['http'],
      reloadCount: 2,
      service: { required: ['http'], optional: ['logs'], implements: ['echo'] },
      listenerError: { at: Date.now(), message: 'boom', count: 3 },
    })
    const p2 = makeStatus({
      id: 'p2',
      name: 'builtin:commands',
      builtin: true,
      disabled: false,
      state: 'active',
    })
    const p3 = makeStatus({
      id: 'p3',
      name: '@third/untrusted',
      disabled: true,
      trusted: false,
      state: 'failed',
      error: 'bad init',
    })

    const env = await setupFrameworkTools({ entries: [p1, p2, p3] })
    env.mock.reports.set('p1', {
      dependencies: [
        { name: 'http', required: true, available: false, candidates: ['builtin:http'] },
        { name: 'logs', required: false, available: true, provider: 'builtin:logs', candidates: [] },
      ],
      packages: [{ name: '@luckylillia-dev/plugin-aiprovider', range: '^1.1.0', version: '1.1.0', entries: ['ai1'], state: 'ok' }],
      conflicts: [{ service: 'echo', with: ['p9'] }],
    })

    const listRes = await env.runTool('plugin_list')
    expect(listRes.isError).toBeFalsy()
    const listText = String(listRes.content)
    expect(listText).toContain('p1  Echo Bot  @harness/echo@1.2.3  pending')
    expect(listText).toContain('builtin:commands')
    expect(listText).toContain('内置')
    expect(listText).toContain('已停用、未信任')
    expect(listText).toContain('错误：bad init')

    // Lookup by unique package name
    const detailRes = await env.runTool('plugin_details', { plugin: '@harness/echo' })
    expect(detailRes.isError).toBeFalsy()
    const detailText = String(detailRes.content)
    expect(detailText).toContain('说明：Echoes messages')
    expect(detailText).toContain('在等这些服务：http')
    expect(detailText).toContain('最近的消息处理错误（共 3 次）：boom')
    expect(detailText).toContain('重载过 2 次')
    expect(detailText).toContain('提供的服务：echo')
    expect(detailText).toContain('http：不可用；能提供的条目：builtin:http')
    expect(detailText).toContain('logs（可选）：可用，由 builtin:logs 提供')
    expect(detailText).toContain('需要插件包 @luckylillia-dev/plugin-aiprovider@^1.1.0：ok（已装 1.1.0）')
    expect(detailText).toContain('服务 echo 和这些条目冲突：p9')

    // Missing plugin
    const missingRes = await env.runTool('plugin_details', { plugin: 'nope' })
    expect(missingRes.isError).toBe(true)
  })

  it('plugin_enable and plugin_disable protect harness itself, never pass trust, and handle trust errors', async () => {
    const selfEntry = makeStatus({ id: 'self-1', name: SELF, title: 'Harness' })
    const thirdEntry = makeStatus({ id: 'third-1', name: '@third/demo', disabled: true, trusted: false, state: 'disposed' })
    const normalEntry = makeStatus({ id: 'norm-1', name: '@harness/demo', disabled: false, state: 'active' })

    const env = await setupFrameworkTools({ entries: [selfEntry, thirdEntry, normalEntry] })

    // Refuse disabling harness itself
    const selfDisable = await env.runTool('plugin_disable', { plugin: 'self-1' })
    expect(selfDisable.isError).toBe(true)
    expect(String(selfDisable.content)).toContain('不能停用 Harness 自己')
    expect(env.mock.disableCalls).toEqual([])

    // Refuse enabling harness itself too
    const selfEnable = await env.runTool('plugin_enable', { plugin: SELF })
    expect(selfEnable.isError).toBe(true)
    expect(env.mock.enableCalls).toEqual([])

    // Normal disable works
    const normDisable = await env.runTool('plugin_disable', { plugin: 'norm-1' })
    expect(normDisable.isError).toBe(false)
    expect(String(normDisable.content)).toContain('已停用')
    expect(env.mock.disableCalls).toEqual([['norm-1']])

    // Normal enable works and passes `{ trust: true }` so owner approval trusts & enables in one step
    const normEnable = await env.runTool('plugin_enable', { plugin: 'norm-1' })
    expect(normEnable.isError).toBe(false)
    expect(String(normEnable.content)).toContain('已启用')
    expect(env.mock.enableCalls).toEqual([['norm-1', { trust: true }]])

    // Trust error on enable still produces friendly WebUI fallback message if host refuses
    env.mock.nextEnableError = new PluginTrustRequiredError('@third/demo')
    const trustFail = await env.runTool('plugin_enable', { plugin: 'third-1' })
    expect(trustFail.isError).toBe(true)
    expect(String(trustFail.content)).toContain('WebUI')
    expect(String(trustFail.content)).toContain('信任')
    expect(env.mock.enableCalls[1]).toEqual(['third-1', { trust: true }])
  })

  it('plugin_config_get uses describe() only, outputs masked config and secrets notice', async () => {
    const entry = makeStatus({ id: 'cfg-1', name: '@harness/cfg', title: 'Cfg Plugin' })
    const env = await setupFrameworkTools({ entries: [entry] })

    const schema = Schema.object({
      greeting: Schema.string().description('Say hi'),
      token: Schema.string().role('secret').description('Auth token'),
    })
    env.mock.descriptions.set('cfg-1', {
      schema: schema.toJSON(),
      effective: { greeting: 'hello', token: '******' },
      rev: 'r1',
      secrets: ['token'],
    })

    const res = await env.runTool('plugin_config_get', { plugin: 'cfg-1' })
    expect(res.isError).toBeFalsy()
    const text = String(res.content)
    expect(text).toContain('"greeting": "hello"')
    expect(text).toContain('"token": "******"')
    expect(text).toContain('密文字段（看不到也不能改）：token')
    expect(text).toContain('greeting（字符串）：Say hi')
    expect(text).toContain('token（字符串，密文）：Auth token')
    expect(env.mock.api.entrySettings).not.toHaveBeenCalled()
  })

  it('plugin_config_set blocks protected plugins and secret fields, and patches normal fields', async () => {
    const selfEntry = makeStatus({ id: 'self-1', name: SELF, title: 'Harness' })
    const cmdEntry = makeStatus({ id: 'cmd-1', name: 'builtin:commands', title: 'Commands' })
    const appEntry = makeStatus({ id: 'app-1', name: '@harness/app', title: 'My App' })

    const previews: string[] = []
    const env = await setupFrameworkTools({
      entries: [selfEntry, cmdEntry, appEntry],
      approve: async (req) => {
        previews.push(req.text)
        return { allowed: true }
      },
    })

    env.mock.descriptions.set('app-1', {
      schema: undefined,
      effective: { http: { port: 3000 }, auth: { apiKey: '******' } },
      rev: 'r1',
      secrets: ['auth.apiKey'],
    })

    // Protected: harness itself
    const rSelf = await env.runTool('plugin_config_set', { plugin: 'self-1', path: 'foo', value: 'bar' })
    expect(rSelf.isError).toBe(true)
    expect(String(rSelf.content)).toContain('不能由 AI 修改')

    // Protected: builtin:commands
    const rCmd = await env.runTool('plugin_config_set', { plugin: 'builtin:commands', path: 'owners', value: '[]' })
    expect(rCmd.isError).toBe(true)
    expect(String(rCmd.content)).toContain('不能由 AI 修改')

    // Secret field (exact match, parent object, nested child)
    for (const secretPath of ['auth.apiKey', 'auth', 'auth.apiKey.sub']) {
      const rSec = await env.runTool('plugin_config_set', { plugin: 'app-1', path: secretPath, value: 'stolen' })
      expect(rSec.isError).toBe(true)
      expect(String(rSec.content)).toContain('密文字段')
    }
    expect(env.mock.patchCalls).toEqual([])

    // Normal field succeeds and preview shows old -> new
    const rOk = await env.runTool('plugin_config_set', { plugin: 'app-1', path: 'http.port', value: '8080' })
    expect(rOk.isError).toBe(false)
    expect(String(rOk.content)).toContain('已保存 http.port')
    expect(previews.at(-1)).toContain('3000 → 8080')
    expect(env.mock.patchCalls).toEqual([
      { id: 'app-1', patches: [{ kind: 'set', path: ['http', 'port'], raw: '8080' }] },
    ])
  })

  it('logs_read filters by plugin/types/sinceMinutes/limit and truncates overly long lines and output', async () => {
    const now = Date.now()
    const records: LogRecord[] = [
      {
        timestamp: now - 30 * 60_000,
        type: 'error',
        source: 'echo',
        plugin: { id: 'p1', name: '@harness/echo', title: 'Echo' },
        content: 'old error',
        dateTimeStr: '2026-12-10 09:00:00',
      },
      {
        timestamp: now - 2 * 60_000,
        type: 'info',
        source: 'echo',
        plugin: { id: 'p1', name: '@harness/echo', title: 'Echo' },
        content: 'recent info',
        dateTimeStr: '2026-12-10 09:28:00',
      },
      {
        timestamp: now - 60_000,
        type: 'error',
        source: 'echo',
        plugin: { id: 'p1', name: '@harness/echo', title: 'Echo' },
        content: `long-${'x'.repeat(600)}`,
        dateTimeStr: '2026-12-10 09:29:00',
      },
      {
        timestamp: now - 30_000,
        type: 'warn',
        source: 'other',
        plugin: { id: 'p2', name: '@harness/other', title: 'Other' },
        content: 'other warn',
        dateTimeStr: '2026-12-10 09:29:30',
      },
    ]

    const env = await setupFrameworkTools({ logs: records })

    // Filter by plugin, types, sinceMinutes, limit
    const filtered = await env.runTool('logs_read', {
      plugin: '@harness/echo',
      types: ['error'],
      sinceMinutes: 10,
      limit: 5,
    })
    expect(filtered.isError).toBeFalsy()
    const text = String(filtered.content)
    expect(text).toContain('Echo(p1)')
    expect(text).toContain('[error]')
    expect(text).not.toContain('old error')
    expect(text).not.toContain('recent info')
    expect(text).not.toContain('other warn')
    // Single line > 500 chars gets truncated with ellipsis
    expect(text).toContain('…')
    expect(text.length).toBeLessThan(600)

    const lastQuery = env.logQueries.at(-1)
    expect(lastQuery?.plugin).toBe('@harness/echo')
    expect(lastQuery?.types).toEqual(['error'])
    expect(lastQuery?.limit).toBe(5)
    expect(typeof lastQuery?.since).toBe('number')

    // Empty result
    const empty = await env.runTool('logs_read', { plugin: 'nonexistent' })
    expect(String(empty.content)).toBe('没有符合条件的日志')

    // Overall truncation past 20,000 chars keeps newest and notes omitted older count
    const hugeLogs: LogRecord[] = Array.from({ length: 80 }, (_, i) => ({
      timestamp: now - (80 - i) * 1000,
      type: 'info',
      source: 'spam',
      content: `msg-${String(i).padStart(3, '0')}-${'a'.repeat(400)}`,
      dateTimeStr: '2026-12-10 10:00:00',
    }))
    const hugeEnv = await setupFrameworkTools({ logs: hugeLogs })
    const hugeRes = await hugeEnv.runTool('logs_read', { limit: 80 })
    const hugeText = String(hugeRes.content)
    expect(hugeText).toMatch(/更早的 \d+ 条超出长度上限，省略了/)
    expect(hugeText).toContain('msg-079-')
    expect(hugeText).not.toContain('msg-000-')

    // rollbackCommand sanity check for invalid name
    const badRollback = await rollbackCommand(env.ctx, env.paths, 'BAD_NAME')
    expect(badRollback).toContain('插件名 BAD_NAME 不对')
  })
})
