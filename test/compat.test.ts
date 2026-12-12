import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { matchesOwner } from '../src/chat/owners.js'
import { entryOf } from '../src/tools/framework/deploy.js'
import { schemaSummary } from '../src/tools/framework/index.js'
import { isTrustError, type DependencyReport, type PluginDescription, type PluginStatus, type ReloadResult } from '../src/tools/framework/plugins.js'

const execFileAsync = promisify(execFile)

const HARNESS_ROOT = path.resolve(import.meta.dirname, '..')
const DEFAULT_BOT_DIR = path.resolve(import.meta.dirname, '../../../LuckyLillia.Bot')
const BOT_DIR = process.env.LUCKY_LILLIA_BOT ? path.resolve(process.env.LUCKY_LILLIA_BOT) : DEFAULT_BOT_DIR
const REQUIRE_COMPAT = process.env.HARNESS_COMPAT === '1'
const HAS_BOT = existsSync(path.join(BOT_DIR, 'src/plugin/host/index.ts'))
  && existsSync(path.join(BOT_DIR, 'src/universal/commands.ts'))

const REQUIRED_PLUGINS_API_METHODS = [
  'list',
  'get',
  'dependencies',
  'describe',
  'patchConfig',
  'enable',
  'disable',
  'scan',
  'add',
  'reload',
  'withPackageMutation',
] as const

interface OwnerCase {
  owners: string[]
  platform: string
  userId: string | undefined
}

const OWNER_CASES: OwnerCase[] = [
  { owners: ['ntqq:12345'], platform: 'ntqq', userId: '12345' },
  { owners: ['ntqq:12345'], platform: 'luckylillia', userId: '12345' },
  { owners: ['ntqq:12345'], platform: 'ntqq', userId: '99999' },
  { owners: ['ntqq:12345'], platform: 'qq', userId: '12345' },
  { owners: ['ntqq:12345'], platform: 'luckylillia-other', userId: '12345' },
  { owners: ['luckylillia:12345'], platform: 'ntqq', userId: '12345' },
  { owners: ['luckylillia:12345'], platform: 'luckylillia', userId: '12345' },
  { owners: ['luckylillia:12345'], platform: 'qq', userId: '12345' },
  { owners: ['12345'], platform: 'ntqq', userId: '12345' },
  { owners: ['12345'], platform: 'luckylillia', userId: '12345' },
  { owners: ['12345'], platform: 'qq', userId: '12345' },
  { owners: ['12345'], platform: 'ntqq', userId: '99999' },
  { owners: ['qq:openid-abc'], platform: 'qq', userId: 'openid-abc' },
  { owners: ['qq:openid-abc'], platform: 'ntqq', userId: 'openid-abc' },
  { owners: ['ntqq:12345', '12345'], platform: 'ntqq', userId: undefined },
  { owners: ['ntqq:12345', '12345'], platform: 'ntqq', userId: '' },
  { owners: [], platform: 'ntqq', userId: '12345' },
]

const ENTRY_PKGS: Record<string, any>[] = [
  { exports: './lib/index.js' },
  { exports: { '.': { import: './lib/esm.js', default: './lib/cjs.js' } } },
  { exports: { '.': { development: './src/index.ts', default: './lib/index.js' } } },
  { exports: { '.': { node: './lib/node.js' } } },
  { main: 'lib/main.js' },
  {},
]

interface ProbeReport {
  pluginRoot: string
  roots: string[]
  methods: Record<string, string>
  mutationResult: string
  scannedNames: string[]
  listedDemo: PluginStatus
  gotDemo: PluginStatus
  demoDeps: DependencyReport
  trustErrors: {
    constructed: { name: string; message: string; isTrust: boolean }
    fromEnable: { name: string; message: string; isTrust: boolean }
    fromAdd: { name: string; message: string; isTrust: boolean }
    notFound: { name: string; message: string; isTrust: boolean }
  }
  lifecycle: {
    afterTrustEnable: PluginStatus
    afterDisable: PluginStatus
    afterReEnable: PluginStatus
    afterAddSecond: PluginStatus
    reloadResult: ReloadResult
  }
  config: {
    beforePatch: PluginDescription
    afterPatch: PluginDescription
    patchedStatus: PluginStatus
    secretStoredAfterPatch: string | undefined
  }
  commands: {
    builtinFound: boolean
    builtinEntryId: string
    liveOwnersInitial: string[]
    liveOwnersAfterPatch: string[]
    describedOwnersAfterPatch: unknown
    ownersClassLive: string[]
    ownersClassFallback: string[]
    ownerParity: {
      owners: string[]
      platform: string
      userId: string | undefined
      botAllowed: boolean
      botIsOwner: boolean
    }[]
  }
  logs: {
    records: {
      timestamp: number
      type: string
      source: string
      plugin?: { id: string; name: string; title: string }
      content: string
      dateTimeStr: string
    }[]
  }
  entryResolution: { bot: string; harness: string }[]
}

function buildProbeSource(): string {
  const harnessPluginsUrl = pathToFileURL(path.join(HARNESS_ROOT, 'src/tools/framework/plugins.ts')).href
  const harnessOwnersUrl = pathToFileURL(path.join(HARNESS_ROOT, 'src/chat/owners.ts')).href

  return `
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const botDir = process.env.COMPAT_BOT_DIR!
const workDir = process.env.COMPAT_WORK_DIR!
const ownerCases = JSON.parse(process.env.COMPAT_OWNER_CASES!)
const entryPkgs = JSON.parse(process.env.COMPAT_ENTRY_PKGS!)

const botRequire = createRequire(path.join(botDir, 'package.json'))
const botFile = (rel: string) => pathToFileURL(path.join(botDir, rel)).href
const botPkg = (spec: string) => pathToFileURL(botRequire.resolve(spec)).href

const { Context } = await import(botPkg('cordis'))
const { default: TimerService } = await import(botPkg('@cordisjs/plugin-timer'))
const schemasteryUrl = botPkg('schemastery')

const { default: PluginService, PluginTrustRequiredError } = await import(botFile('src/plugin/host/index.ts'))
const { resolveMain } = await import(botFile('src/plugin/host/manifest.ts'))
const { default: BotsService } = await import(botFile('src/universal/bots.ts'))
const { builtin: commandsBuiltin } = await import(botFile('src/plugin/internal/service/commands/builtin.ts'))
const { default: Log } = await import(botFile('src/main/log.ts'))
const { isTrustError } = await import(${JSON.stringify(harnessPluginsUrl)})
const { Owners } = await import(${JSON.stringify(harnessOwnersUrl)})

const pluginRoot = path.join(workDir, 'plugins')
const pluginsJson = path.join(workDir, 'instance', 'plugins.json')
mkdirSync(pluginRoot, { recursive: true })
mkdirSync(path.dirname(pluginsJson), { recursive: true })

const ctx = new Context()
const exporter = new Log(ctx)
exporter.exportFile = false
await ctx.plugin(TimerService)
await ctx.plugin(BotsService)
await ctx.plugin(PluginService, {
  file: pluginsJson,
  roots: [pluginRoot],
  resolver: false,
  trust: true,
  builtins: [commandsBuiltin],
})

const plugins = ctx.plugins

const methods: Record<string, string> = {}
for (const name of ${JSON.stringify(REQUIRED_PLUGINS_API_METHODS)}) {
  methods[name] = typeof (plugins as any)[name]
}

// Install a scoped @harness/<name> plugin and a dot-named staging directory inside withPackageMutation
const mutationResult = await plugins.withPackageMutation(pluginRoot, async () => {
  const scopeDir = path.join(pluginRoot, '@harness')
  const demoDir = path.join(scopeDir, 'compat-demo')
  const stagingDir = path.join(scopeDir, '.deploy-compat-demo-1234')
  mkdirSync(path.join(demoDir, 'lib'), { recursive: true })
  mkdirSync(path.join(stagingDir, 'lib'), { recursive: true })

  const pkgJson = {
    name: '@harness/compat-demo',
    version: '1.2.3',
    type: 'module',
    exports: { '.': { default: './lib/index.js' } },
    description: 'Compatibility probe plugin',
    llbot: {
      title: { zh: '兼容探针', en: 'Compat Demo' },
      service: { required: ['logs'], optional: ['commands'], implements: ['compatProbe'] },
    },
  }
  const indexJs = [
    \`import Schema from \${JSON.stringify(schemasteryUrl)}\`,
    \`export const name = 'compat-demo'\`,
    \`export const inject = ['logs']\`,
    \`export const provide = ['compatProbe']\`,
    \`export const Config = Schema.object({\`,
    \`  greeting: Schema.string().default('hi').description('Greeting text'),\`,
    \`  enabled: Schema.boolean().default(false).description('Feature switch'),\`,
    \`  count: Schema.natural().default(1).description('Repeat count'),\`,
    \`  http: Schema.object({\`,
    \`    port: Schema.natural().default(3000).description('HTTP port'),\`,
    \`  }).description('HTTP settings'),\`,
    \`  apiKey: Schema.string().role('secret').default('').description('API secret'),\`,
    \`})\`,
    \`export function apply(ctx, config) {\`,
    \`  if (!ctx.get('compatProbe')) ctx.provide('compatProbe', { greeting: config.greeting })\`,
    \`  ctx.logger('compat-demo').info('compat-demo-started:' + config.greeting)\`,
    \`}\`,
  ].join('\\n')

  writeFileSync(path.join(demoDir, 'package.json'), JSON.stringify(pkgJson, null, 2))
  writeFileSync(path.join(demoDir, 'lib', 'index.js'), indexJs)
  writeFileSync(path.join(stagingDir, 'package.json'), JSON.stringify({ ...pkgJson, name: '@harness/staged-should-ignore' }, null, 2))
  writeFileSync(path.join(stagingDir, 'lib', 'index.js'), indexJs)

  await plugins.scan()
  return 'mutated'
})

const scannedNames = plugins.list().map(status => status.name)
const listedDemo = plugins.list().find(status => status.name === '@harness/compat-demo')!
const gotDemo = plugins.get(listedDemo.id)
const demoDeps = plugins.dependencies(listedDemo.id)

const captureError = async (fn: () => unknown) => {
  try {
    await fn()
    return { name: '', message: 'did not throw', isTrust: false }
  } catch (error) {
    return {
      name: error instanceof Error ? error.constructor.name : typeof error,
      message: error instanceof Error ? error.message : String(error),
      isTrust: isTrustError(error),
    }
  }
}

const constructedErr = new PluginTrustRequiredError('@harness/compat-demo')
const trustErrors = {
  constructed: {
    name: constructedErr.constructor.name,
    message: constructedErr.message,
    isTrust: isTrustError(constructedErr),
  },
  fromEnable: await captureError(() => plugins.enable(listedDemo.id)),
  fromAdd: await captureError(() => plugins.add('@harness/compat-demo')),
  notFound: await captureError(() => plugins.get('nonexistent-entry-id')),
}

// Trust and verify lifecycle methods
const afterTrustEnable = await plugins.enable(listedDemo.id, { trust: true })
const afterDisable = await plugins.disable(listedDemo.id)
const afterReEnable = await plugins.enable(listedDemo.id)
const afterAddSecond = await plugins.add('@harness/compat-demo')
const reloadResult = await plugins.reload(listedDemo.id)

// Config describe() secret masking and patchConfig()
await plugins.patchConfig(listedDemo.id, [{ kind: 'set', path: ['apiKey'], raw: 'sk-super-secret-value' }])
const beforePatch = await plugins.describe(listedDemo.id)
const patchedStatus = await plugins.patchConfig(listedDemo.id, [
  { kind: 'set', path: ['greeting'], raw: 'updated' },
  { kind: 'set', path: ['enabled'], raw: 'true' },
  { kind: 'set', path: ['count'], raw: '42' },
  { kind: 'set', path: ['http', 'port'], raw: '8080' },
])
const afterPatch = await plugins.describe(listedDemo.id)
const secretStoredAfterPatch = (plugins.entrySettings('@harness/compat-demo')?.config as any)?.apiKey

// Commands builtin, live settings.current.owners, Owners class, and isOwner parity
const commandsEntry = plugins.list().find(status => status.name === 'builtin:commands')
const cmdService = ctx.get('commands') as any
const liveOwnersInitial = [...(cmdService?.settings?.current?.owners ?? [])]

if (commandsEntry) {
  await plugins.patchConfig(commandsEntry.id, [
    { kind: 'set', path: ['owners'], raw: '["ntqq:10001","luckylillia:20002","30003"]' },
  ])
}
const liveOwnersAfterPatch = [...(cmdService?.settings?.current?.owners ?? [])]
const describedOwnersAfterPatch = commandsEntry ? (await plugins.describe(commandsEntry.id)).effective : undefined

const ownersHelper = new Owners(ctx)
const ownersClassLive = await ownersHelper.list()

// Fallback path when ctx.get('commands') is absent
const fallbackCtx = {
  get(name: string) {
    return name === 'plugins' ? plugins : undefined
  },
} as any
const ownersClassFallback = await new Owners(fallbackCtx).list()

// Verify Bot CommandService owner check across the full test matrix
ctx.command('compat-owner-check', '', { authority: 'owner' }).action(() => 'allowed')
const ownerParity = []
for (const tc of ownerCases) {
  cmdService.settings.current = { ...cmdService.settings.current, owners: tc.owners, denyNotice: false }
  const sent: string[] = []
  const bot: any = {
    platform: tc.platform,
    selfId: 'bot-1',
    sid: tc.platform + ':bot-1',
    status: 1,
    features: [],
    sendMessage: async (_channel: string, content: unknown) => {
      sent.push(String(content))
      return []
    },
  }
  const event: any = {
    sn: 1,
    type: 'message-created',
    self_id: bot.selfId,
    platform: tc.platform,
    timestamp: Date.now(),
    user: tc.userId !== undefined ? { id: tc.userId } : undefined,
    channel: { id: 'c1', type: 1 },
    message: { id: 'm1', content: '/compat-owner-check' },
  }
  await ctx.bots.dispatch(bot, event)
  const botIsOwner = Boolean(cmdService.isOwner({ platform: tc.platform, userId: tc.userId }))
  ownerParity.push({
    owners: tc.owners,
    platform: tc.platform,
    userId: tc.userId,
    botAllowed: sent.includes('allowed'),
    botIsOwner,
  })
}

const logRecords = ctx.logs.recent({ plugin: listedDemo.id, types: ['info'], limit: 10 })
const entryResolution = entryPkgs.map((pkg: Record<string, any>) => ({
  bot: resolveMain(pkg, undefined, false),
  harness: '',
}))

await ctx.fiber.dispose()

const report = {
  pluginRoot,
  roots: plugins.config.roots,
  methods,
  mutationResult,
  scannedNames,
  listedDemo,
  gotDemo,
  demoDeps,
  trustErrors,
  lifecycle: {
    afterTrustEnable,
    afterDisable,
    afterReEnable,
    afterAddSecond,
    reloadResult,
  },
  config: {
    beforePatch,
    afterPatch,
    patchedStatus,
    secretStoredAfterPatch,
  },
  commands: {
    builtinFound: Boolean(commandsEntry),
    builtinEntryId: commandsEntry?.id ?? '',
    liveOwnersInitial,
    liveOwnersAfterPatch,
    describedOwnersAfterPatch,
    ownersClassLive,
    ownersClassFallback,
    ownerParity,
  },
  logs: {
    records: logRecords,
  },
  entryResolution,
}

process.stdout.write('__COMPAT_REPORT__' + JSON.stringify(report) + '__COMPAT_END__')
`
}

if (REQUIRE_COMPAT && !HAS_BOT) {
  describe('LuckyLillia.Bot compatibility (HARNESS_COMPAT=1)', () => {
    it('locates the LuckyLillia.Bot repository', () => {
      expect.fail(`HARNESS_COMPAT=1 is set, but LuckyLillia.Bot was not found at ${BOT_DIR}`)
    })
  })
}

describe.skipIf(!HAS_BOT)('LuckyLillia.Bot compatibility', () => {
  let tmpDir: string
  let report: ProbeReport

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'harness-compat-'))
    const workDir = path.join(tmpDir, 'work')
    const dataDir = path.join(tmpDir, 'bot-data')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(dataDir, { recursive: true })

    const probeFile = path.join(tmpDir, 'probe.mts')
    writeFileSync(probeFile, buildProbeSource(), 'utf8')

    const tsxCli = path.join(BOT_DIR, 'node_modules/tsx/dist/cli.mjs')
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [tsxCli, '--tsconfig', path.join(BOT_DIR, 'tsconfig.json'), probeFile],
      {
        cwd: BOT_DIR,
        timeout: 30_000,
        env: {
          ...process.env,
          LLBOT_DATA_DIR: dataDir,
          LLBOT_LOG_DIR: path.join(dataDir, 'logs'),
          LLBOT_TEMP_DIR: path.join(dataDir, 'temp'),
          LLBOT_STATE_DIR: path.join(dataDir, 'state'),
          COMPAT_BOT_DIR: BOT_DIR,
          COMPAT_WORK_DIR: workDir,
          COMPAT_OWNER_CASES: JSON.stringify(OWNER_CASES),
          COMPAT_ENTRY_PKGS: JSON.stringify(ENTRY_PKGS),
        },
      },
    )

    const match = /__COMPAT_REPORT__(.*)__COMPAT_END__/s.exec(stdout)
    if (!match) {
      throw new Error(`Bot compatibility probe did not produce a report.\nstdout:\n${stdout}\nstderr:\n${stderr}`)
    }
    report = JSON.parse(match[1]) as ProbeReport
  }, 30_000)

  afterAll(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
  })

  it('type-checks harness PluginsApi and related types against Bot source', async () => {
    const checkDir = path.join(tmpDir, 'typecheck')
    mkdirSync(checkDir, { recursive: true })

    const slash = (p: string) => p.split(path.sep).join('/')
    const checkTs = [
      `import type PluginService from '${slash(path.join(BOT_DIR, 'src/plugin/host/index.ts'))}'`,
      `import type {`,
      `  PluginStatus as BotPluginStatus,`,
      `  PluginState as BotPluginState,`,
      `  DependencyReport as BotDependencyReport,`,
      `  PluginDescription as BotPluginDescription,`,
      `  ReloadResult as BotReloadResult,`,
      `  PluginTrustRequiredError,`,
      `} from '${slash(path.join(BOT_DIR, 'src/plugin/host/index.ts'))}'`,
      `import type { ConfigPatch as BotConfigPatch } from '${slash(path.join(BOT_DIR, 'src/common/schema/patch.ts'))}'`,
      `import type { CommandSettings } from '${slash(path.join(BOT_DIR, 'src/universal/commands.ts'))}'`,
      `import type {`,
      `  PluginsApi,`,
      `  PluginStatus,`,
      `  PluginState,`,
      `  DependencyReport,`,
      `  PluginDescription,`,
      `  ReloadResult,`,
      `  ConfigSetPatch,`,
      `} from '${slash(path.join(HARNESS_ROOT, 'src/tools/framework/plugins.ts'))}'`,
      ``,
      `declare const botPlugins: PluginService`,
      `export const apiCheck: PluginsApi = botPlugins`,
      `export const rootsCheck: readonly string[] = botPlugins.config.roots`,
      ``,
      `declare const botStatus: BotPluginStatus`,
      `export const statusCheck: PluginStatus = botStatus`,
      ``,
      `declare const botState: BotPluginState`,
      `export const stateCheck: PluginState = botState`,
      ``,
      `declare const botDeps: BotDependencyReport`,
      `export const depsCheck: DependencyReport = botDeps`,
      ``,
      `declare const botDesc: BotPluginDescription`,
      `export const descCheck: PluginDescription = botDesc`,
      ``,
      `declare const botReload: BotReloadResult`,
      `export const reloadCheck: ReloadResult = botReload`,
      ``,
      `declare const setPatch: ConfigSetPatch`,
      `export const patchCheck: BotConfigPatch = setPatch`,
      ``,
      `declare const trustErr: PluginTrustRequiredError`,
      `export const errCheck: Error = trustErr`,
      ``,
      `declare const cmdSettings: CommandSettings`,
      `export const ownersCheck: string[] = cmdSettings.owners`,
    ].join('\n')

    const tsconfig = {
      compilerOptions: {
        target: 'ESNext',
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        esModuleInterop: true,
        typeRoots: [slash(path.join(BOT_DIR, 'node_modules/@types'))],
        types: ['node'],
        paths: {
          '@/*': [`${slash(path.join(BOT_DIR, 'src'))}/*`],
          '@luckylillia-dev/plugin-sdk': [slash(path.join(BOT_DIR, 'packages/plugin-sdk/src/index.ts'))],
        },
      },
      files: [slash(path.join(checkDir, 'check.ts'))],
    }

    writeFileSync(path.join(checkDir, 'check.ts'), checkTs, 'utf8')
    writeFileSync(path.join(checkDir, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2), 'utf8')

    const botTsc = path.join(BOT_DIR, 'node_modules/typescript/bin/tsc')
    const harnessTsc = path.join(HARNESS_ROOT, 'node_modules/typescript/bin/tsc')
    const tscBin = existsSync(botTsc) ? botTsc : harnessTsc

    let failed: { stdout?: string; stderr?: string; message?: string } | undefined
    try {
      await execFileAsync(process.execPath, [tscBin, '--noEmit', '-p', path.join(checkDir, 'tsconfig.json')], {
        cwd: BOT_DIR,
        timeout: 30_000,
      })
    } catch (error: any) {
      failed = { stdout: error.stdout, stderr: error.stderr, message: error.message }
    }
    expect(failed, failed ? `TypeScript check failed:\n${failed.stdout ?? ''}\n${failed.stderr ?? ''}` : undefined).toBeUndefined()
  }, 30_000)

  it('exposes every PluginsApi method and config.roots on Bot PluginService', () => {
    expect(report.roots).toEqual([report.pluginRoot])
    for (const method of REQUIRED_PLUGINS_API_METHODS) {
      expect(report.methods[method], `PluginService.${method} should be a function`).toBe('function')
    }
  })

  it('supports withPackageMutation, scan of @harness/*, dot-dir skipping, list, get, and dependencies', () => {
    expect(report.mutationResult).toBe('mutated')
    expect(report.scannedNames).toContain('@harness/compat-demo')
    expect(report.scannedNames).not.toContain('@harness/staged-should-ignore')

    expect(report.listedDemo).toMatchObject({
      name: '@harness/compat-demo',
      version: '1.2.3',
      disabled: true,
      state: 'disposed',
      trusted: false,
      reloadCount: 0,
      missingDeps: [],
      service: {
        required: ['logs'],
        optional: ['commands'],
        implements: ['compatProbe'],
      },
    })
    expect(report.gotDemo).toEqual(report.listedDemo)
    expect(report.demoDeps).toMatchObject({
      dependencies: [
        { name: 'logs', required: true, available: true, candidates: [] },
        { name: 'commands', required: false, available: true },
      ],
      conflicts: [],
    })
  })

  it('matches PluginTrustRequiredError with harness isTrustError()', () => {
    for (const item of [report.trustErrors.constructed, report.trustErrors.fromEnable, report.trustErrors.fromAdd]) {
      expect(item.name).toBe('PluginTrustRequiredError')
      expect(item.message).toMatch(/has not been trusted/)
      expect(item.isTrust).toBe(true)
    }
    expect(report.trustErrors.notFound.name).toBe('PluginNotFoundError')
    expect(report.trustErrors.notFound.isTrust).toBe(false)
    // Also verify message fallback in harness's own process
    expect(isTrustError(new Error(report.trustErrors.fromEnable.message))).toBe(true)
    expect(isTrustError(new Error(report.trustErrors.notFound.message))).toBe(false)
  })

  it('handles enable, disable, add, and reload with expected return shapes', () => {
    expect(report.lifecycle.afterTrustEnable).toMatchObject({
      name: '@harness/compat-demo',
      disabled: false,
      state: 'active',
      trusted: true,
    })
    expect(report.lifecycle.afterDisable).toMatchObject({
      name: '@harness/compat-demo',
      disabled: true,
      state: 'disposed',
    })
    expect(report.lifecycle.afterReEnable).toMatchObject({
      name: '@harness/compat-demo',
      disabled: false,
      state: 'active',
    })
    expect(report.lifecycle.afterAddSecond).toMatchObject({
      name: '@harness/compat-demo',
      disabled: false,
      state: 'active',
    })
    expect(report.lifecycle.afterAddSecond.id).not.toBe(report.listedDemo.id)
    // With resolver: false in test mode, Bot returns restart-required with a reason string
    expect(report.lifecycle.reloadResult).toMatchObject({
      status: 'restart-required',
      reason: expect.any(String),
    })
  })

  it('masks secrets in describe() and updates config via patchConfig() without clobbering secrets', () => {
    const { beforePatch, afterPatch, patchedStatus, secretStoredAfterPatch } = report.config

    expect(beforePatch.schema).toBeTruthy()
    expect(typeof beforePatch.rev).toBe('string')
    expect(beforePatch.rev.length).toBeGreaterThan(0)
    expect(beforePatch.secrets).toEqual(['apiKey'])
    expect(beforePatch.effective).toMatchObject({
      greeting: 'hi',
      enabled: false,
      count: 1,
      http: { port: 3000 },
      apiKey: '********',
    })
    expect(JSON.stringify(beforePatch.effective)).not.toContain('sk-super-secret-value')

    // Harness schemaSummary() parses Bot's schemastery toJSON() output and marks secret fields
    const summary = schemaSummary(beforePatch.schema)
    expect(summary.some(line => line.startsWith('greeting（字符串）'))).toBe(true)
    expect(summary.some(line => line.startsWith('enabled（开关）'))).toBe(true)
    expect(summary.some(line => line.startsWith('http.port（整数）'))).toBe(true)
    expect(summary.some(line => line.startsWith('apiKey（字符串，密文）'))).toBe(true)

    expect(patchedStatus).toMatchObject({ id: report.listedDemo.id, state: 'active' })
    expect(afterPatch.rev).not.toBe(beforePatch.rev)
    expect(afterPatch.secrets).toEqual(['apiKey'])
    expect(afterPatch.effective).toMatchObject({
      greeting: 'updated',
      enabled: true,
      count: 42,
      http: { port: 8080 },
      apiKey: '********',
    })
    expect(secretStoredAfterPatch).toBe('sk-super-secret-value')
  })

  it('keeps command owners at settings.current.owners and builtin:commands, matching matchesOwner() with Bot isOwner()', () => {
    expect(report.commands.builtinFound).toBe(true)
    expect(report.commands.builtinEntryId).toBeTruthy()
    expect(report.commands.liveOwnersInitial).toEqual([])
    expect(report.commands.liveOwnersAfterPatch).toEqual(['ntqq:10001', 'ntqq:20002', '30003'])
    expect((report.commands.describedOwnersAfterPatch as { owners?: unknown })?.owners).toEqual([
      'ntqq:10001',
      'ntqq:20002',
      '30003',
    ])
    expect(report.commands.ownersClassLive).toEqual(['ntqq:10001', 'ntqq:20002', '30003'])
    expect(report.commands.ownersClassFallback).toEqual(['ntqq:10001', 'ntqq:20002', '30003'])

    for (const row of report.commands.ownerParity) {
      const harnessMatched = matchesOwner(row.owners, row.platform, row.userId)
      expect(
        harnessMatched,
        `matchesOwner(${JSON.stringify(row.owners)}, ${JSON.stringify(row.platform)}, ${JSON.stringify(row.userId)}) should match Bot isOwner()`,
      ).toBe(row.botIsOwner)
      expect(
        harnessMatched,
        `matchesOwner(${JSON.stringify(row.owners)}, ${JSON.stringify(row.platform)}, ${JSON.stringify(row.userId)}) should match Bot command dispatch`,
      ).toBe(row.botAllowed)
    }
  })

  it('exposes ctx.logs with the LogRecord shape expected by logs_read', () => {
    expect(report.logs.records.length).toBeGreaterThan(0)
    const entry = report.logs.records.find(record => record.content.includes('compat-demo-started:hi'))
    expect(entry).toMatchObject({
      timestamp: expect.any(Number),
      type: 'info',
      source: 'compat-demo',
      plugin: {
        id: report.listedDemo.id,
        name: '@harness/compat-demo',
        title: '兼容探针',
      },
      dateTimeStr: expect.any(String),
    })
  })

  it('matches deploy entryOf() with Bot release resolveMain()', () => {
    for (let i = 0; i < ENTRY_PKGS.length; i++) {
      expect(entryOf(ENTRY_PKGS[i])).toBe(report.entryResolution[i].bot)
    }
  })
})
