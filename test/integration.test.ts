import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context, Schema, type LogQuery, type LogRecord, type Logs } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp, type TestBot } from '@luckylillia-dev/plugin-sdk/testing'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AiProvider, ChatMessage, ChatOptions, ChatResult, StreamChunk, ToolCall } from '../src/ai.js'
import { DailyBudget, formatTokens } from '../src/agent/budget.js'
import * as harness from '../src/index.js'
import { CORE_TOOLS_ENTRY, ToolRegistry } from '../src/tools-service/index.js'
import type {
  DependencyReport,
  PluginDescription,
  PluginsApi,
  PluginStatus,
} from '../src/tools/framework/plugins.js'
import { FakeCoreTools } from './fake-core-tools.js'

interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

interface ScriptStep {
  text?: string
  toolCalls?: ToolCall[]
  usage?: { input: number; output: number }
  beforeYield?: (messages: ChatMessage[], options?: ChatOptions) => Promise<void>
}

function createScriptedAi(steps: ScriptStep[]) {
  const queue = [...steps]
  const received: { messages: ChatMessage[]; options?: ChatOptions }[] = []

  const ai: AiProvider = {
    list: () => [{ name: 'fake', models: ['fake-model'], proxy: false, tools: true }],
    get: (name?: string) => {
      if (name && name !== 'fake') return undefined
      return { name: 'fake', models: ['fake-model'], proxy: false, tools: true }
    },
    async chat() {
      throw new Error('chat() not expected')
    },
    async *stream() {
      throw new Error('stream() not expected')
    },
    async *streamChat(input, options) {
      const messages: ChatMessage[] = typeof input === 'string'
        ? [{ role: 'user', content: input }]
        : structuredClone(input)
      received.push({ messages, options })
      const step = queue.shift()
      if (!step) throw new Error(`Scripted AI exhausted at call #${received.length}`)
      if (step.beforeYield) await step.beforeYield(messages, options)
      if (options?.signal?.aborted) throw new Error('aborted')

      const chunks: StreamChunk[] = []
      if (step.text) chunks.push({ type: 'text', text: step.text })
      for (const call of step.toolCalls ?? []) chunks.push({ type: 'tool-call', call })
      const result: ChatResult = {
        text: step.text ?? '',
        ai: 'fake',
        model: 'fake-model',
        ...(step.toolCalls?.length ? { toolCalls: step.toolCalls } : {}),
        ...(step.usage ? { usage: step.usage } : {}),
        finishReason: step.toolCalls?.length ? 'tool_calls' : 'stop',
        raw: {},
      }
      chunks.push({ type: 'done', result })

      for (const chunk of chunks) {
        if (options?.signal?.aborted) throw new Error('aborted')
        yield chunk
      }
    },
    async request() {
      throw new Error('request() not expected')
    },
  }

  return { ai, received, push: (...more: ScriptStep[]) => queue.push(...more) }
}

function createMockLogs(records: LogRecord[]): Logs {
  return {
    recent(query?: LogQuery): LogRecord[] {
      let list = records.map(item => ({ ...item, ...(item.plugin ? { plugin: { ...item.plugin } } : {}) }))
      if (query?.plugin) {
        list = list.filter(item => item.plugin?.id === query.plugin || item.plugin?.name === query.plugin)
      }
      if (query?.types?.length) {
        list = list.filter(item => query.types!.includes(item.type))
      }
      if (query?.since !== undefined) {
        list = list.filter(item => item.timestamp > query.since!)
      }
      if (query?.limit !== undefined && list.length > query.limit) {
        list = list.slice(list.length - query.limit)
      }
      return list
    },
  }
}

function createMockPlugins(pluginRoot: string, logRecords: LogRecord[]) {
  const entries = new Map<string, PluginStatus>()
  const descriptions = new Map<string, PluginDescription>()

  const pushLog = (plugin: PluginStatus, type: string, content: string) => {
    logRecords.push({
      timestamp: Date.now(),
      type,
      source: 'plugins',
      plugin: { id: plugin.id, name: plugin.name, title: plugin.title ?? plugin.name },
      content,
      dateTimeStr: '2026-12-10 12:00:00',
    })
  }

  const api: PluginsApi = {
    config: { roots: [pluginRoot] },
    list: () => [...entries.values()],
    get: (id: string) => {
      const found = entries.get(id)
      if (!found) throw new Error(`missing plugin entry ${id}`)
      return found
    },
    dependencies: (id: string): DependencyReport => {
      const found = entries.get(id)
      return {
        dependencies: (found?.service.required ?? []).map(name => ({
          name,
          required: true,
          available: true,
          provider: `builtin:${name}`,
          candidates: [`builtin:${name}`],
        })),
        packages: [],
        conflicts: [],
      }
    },
    describe: async (id: string) => {
      return descriptions.get(id) ?? { schema: undefined, effective: {}, rev: '1', secrets: [] }
    },
    patchConfig: async (id: string) => {
      const found = entries.get(id)
      if (!found) throw new Error(`missing plugin entry ${id}`)
      return found
    },
    enable: async (id: string) => {
      const found = entries.get(id)
      if (!found) throw new Error(`missing plugin entry ${id}`)
      const next: PluginStatus = { ...found, disabled: false, trusted: true, state: 'active' }
      entries.set(id, next)
      pushLog(next, 'info', `plugin ${next.name} enabled and active`)
      return next
    },
    disable: async (id: string) => {
      const found = entries.get(id)
      if (!found) throw new Error(`missing plugin entry ${id}`)
      const next: PluginStatus = { ...found, disabled: true, state: 'disposed' }
      entries.set(id, next)
      return next
    },
    scan: async () => {
      const scopeDir = path.join(pluginRoot, '@harness')
      if (!existsSync(scopeDir)) return
      for (const dirent of await readdir(scopeDir, { withFileTypes: true })) {
        if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue
        const pkgFile = path.join(scopeDir, dirent.name, 'package.json')
        if (!existsSync(pkgFile)) continue
        const pkg = JSON.parse(await readFile(pkgFile, 'utf8'))
        const pkgName = String(pkg.name)
        const existing = [...entries.values()].find(e => e.name === pkgName)
        if (existing) {
          entries.set(existing.id, { ...existing, version: pkg.version })
          continue
        }
        const status: PluginStatus = {
          id: `entry-${dirent.name}`,
          name: pkgName,
          version: pkg.version,
          description: pkg.description,
          manifest: { title: pkg.llbot?.title, description: pkg.llbot?.description },
          disabled: true,
          state: 'disposed',
          missingDeps: [],
          reloadCount: 0,
          service: {
            required: pkg.llbot?.service?.required ?? [],
            optional: pkg.llbot?.service?.optional ?? [],
            implements: pkg.llbot?.service?.implements ?? [],
          },
          trusted: true,
        }
        entries.set(status.id, status)
        pushLog(status, 'info', `scanned package ${pkgName}@${pkg.version}`)
      }
    },
    add: async (name: string) => {
      const status: PluginStatus = {
        id: `entry-${name}`,
        name,
        version: '0.1.0',
        manifest: {},
        disabled: false,
        state: 'active',
        missingDeps: [],
        reloadCount: 0,
        service: { required: [], optional: [], implements: [] },
        trusted: true,
      }
      entries.set(status.id, status)
      pushLog(status, 'info', `added plugin ${name}`)
      return status
    },
    reload: async (id: string) => {
      const found = entries.get(id)
      if (found) {
        entries.set(id, { ...found, reloadCount: found.reloadCount + 1, state: 'active' })
        pushLog(found, 'info', `reloaded plugin ${found.name}`)
      }
      return { status: 'reloaded' }
    },
    withPackageMutation: async (_root, task) => task(),
  }

  return { api, entries }
}

const cleanups: (() => Promise<void>)[] = []

/** Whose `tools` registry the harness under test gets: its own (an older Bot core) or the core's */
type RegistryMode = 'harness' | 'core'
let registryMode: RegistryMode = 'harness'

/** How a newer core lists its registry in ctx.plugins, from before any entry starts */
const coreToolsEntry = (): PluginStatus => ({
  id: CORE_TOOLS_ENTRY,
  name: CORE_TOOLS_ENTRY,
  manifest: {},
  disabled: false,
  state: 'active',
  missingDeps: [],
  reloadCount: 0,
  builtin: true,
  core: true,
})

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

interface IntegrationEnv {
  app: TestApp
  bot: TestBot
  pluginRoot: string
  scripted: ReturnType<typeof createScriptedAi>
  plugins: ReturnType<typeof createMockPlugins>
  logRecords: LogRecord[]
}

async function unloadComponent(ctx: any, component: any) {
  await Promise.all([...(ctx.registry.get(component)?.fibers ?? [])].map((fiber: any) => fiber.dispose()))
}

async function stripDefaultTools(app: TestApp) {
  const key = app.ctx[Context.isolate].tools
  const impl = key ? app.ctx.reflect.store[key] : undefined
  if (impl?.ctx?.fiber) {
    await impl.ctx.fiber.dispose()
  }
}

async function setupIntegration(
  steps: ScriptStep[],
  config?: Partial<harness.Config>,
): Promise<IntegrationEnv> {
  const app = await createTestApp()
  await stripDefaultTools(app)
  app.commands.owners = ['owner1']

  const rawRoot = await mkdtemp(path.join(os.tmpdir(), 'harness-e2e-plugins-'))
  const pluginRoot = await realpath(rawRoot)
  const logRecords: LogRecord[] = []
  const scripted = createScriptedAi(steps)
  const plugins = createMockPlugins(pluginRoot, logRecords)
  const logs = createMockLogs(logRecords)

  app.ctx.provide('ai', scripted.ai)
  app.ctx.provide('plugins', plugins.api)
  app.ctx.provide('logs', logs)
  if (registryMode === 'core') plugins.entries.set(CORE_TOOLS_ENTRY, coreToolsEntry())

  await app.ctx.plugin(harness, config ? { ...harness.Config(), ...config } : undefined)
  // On a newer core the registry's service may come up only after harness started: the harder case
  if (registryMode === 'core') {
    await new Promise(resolve => setTimeout(resolve, 0))
    await app.ctx.plugin(FakeCoreTools)
  }
  await waitFor(() => !!app.ctx.get('tools')?.list().some(tool => tool.name === 'logs_read'), 5_000)
  expect(app.ctx.get('tools') instanceof (registryMode === 'core' ? FakeCoreTools : ToolRegistry)).toBe(true)

  const bot = app.bot({ platform: 'ntqq', selfId: 'bot1' })

  cleanups.push(async () => {
    try {
      await unloadComponent(app.ctx, harness)
    } catch {}
    await app.dispose().catch(() => {})
    await rm(pluginRoot, { recursive: true, force: true })
  })

  return { app, bot, pluginRoot, scripted, plugins, logRecords }
}

function toolResultOf(messages: ChatMessage[], toolCallId: string): string {
  const msg = messages.find(m => m.role === 'tool' && m.toolCallId === toolCallId)
  if (!msg || msg.role !== 'tool') throw new Error(`Missing tool result for ${toolCallId}`)
  return typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
}

describe.each(['harness', 'core'] as const)('harness integration (createTestApp, ctx.tools from %s)', (mode) => {
  beforeAll(() => {
    registryMode = mode
  })

  it('runs end-to-end plugin_create -> read -> edit -> plugin_build -> plugin_test -> plugin_deploy approval -> logs_read/plugin_details', async () => {
    const env = await setupIntegration(
      [
        {
          toolCalls: [
            {
              id: 'call_create',
              name: 'plugin_create',
              arguments: JSON.stringify({ name: 'hello-demo', description: 'A simple demo greeting plugin' }),
            },
          ],
          usage: { input: 100, output: 30 },
        },
        {
          toolCalls: [
            {
              id: 'call_read',
              name: 'read',
              arguments: JSON.stringify({ path: 'hello-demo/src/index.ts' }),
            },
          ],
          usage: { input: 150, output: 20 },
        },
        {
          toolCalls: [
            {
              id: 'call_edit',
              name: 'edit',
              arguments: JSON.stringify({
                path: 'hello-demo/src/index.ts',
                old: "greeting: Schema.string().default('你好').description('打招呼用的话'),",
                new: "greeting: Schema.string().default('你好呀').description('打招呼用的话'),",
              }),
            },
          ],
          usage: { input: 200, output: 40 },
        },
        {
          toolCalls: [
            {
              id: 'call_build',
              name: 'plugin_build',
              arguments: JSON.stringify({ name: 'hello-demo' }),
            },
          ],
          usage: { input: 230, output: 20 },
        },
        {
          toolCalls: [
            {
              id: 'call_test',
              name: 'plugin_test',
              arguments: JSON.stringify({ name: 'hello-demo' }),
            },
          ],
          usage: { input: 260, output: 20 },
        },
        {
          toolCalls: [
            {
              id: 'call_deploy',
              name: 'plugin_deploy',
              arguments: JSON.stringify({ name: 'hello-demo' }),
            },
          ],
          usage: { input: 290, output: 20 },
        },
        {
          toolCalls: [
            {
              id: 'call_logs',
              name: 'logs_read',
              arguments: JSON.stringify({ plugin: '@harness/hello-demo' }),
            },
            {
              id: 'call_details',
              name: 'plugin_details',
              arguments: JSON.stringify({ plugin: '@harness/hello-demo' }),
            },
          ],
          usage: { input: 340, output: 30 },
        },
        {
          text: '已创建、构建、测试并部署 @harness/hello-demo，插件状态 active，日志无错误。',
          usage: { input: 380, output: 40 },
        },
      ],
      { advanced: { policies: { edit: 'allow' } } },
    )

    // 1. Owner asks to create a simple plugin in private chat
    await env.bot.receive('帮我创建一个 hello-demo 插件并部署', { userId: 'owner1' })

    // 2. Wait for the full create/read/edit/build/test pipeline to reach plugin_deploy approval
    await waitFor(
      () => env.bot.sent.some(m => m.content.includes('需要确认 #') && m.content.includes('plugin_deploy')),
      80_000,
      50,
    )

    const approvalMsg = env.bot.sent.find(m => m.content.includes('需要确认 #') && m.content.includes('plugin_deploy'))!
    expect(approvalMsg.content).toContain('@harness/hello-demo')
    expect(approvalMsg.content).toContain('第一次部署')
    expect(approvalMsg.content).not.toContain('本会话放行')

    const match = /需要确认 #(\d+)/.exec(approvalMsg.content)
    expect(match).not.toBeNull()
    const approvalId = match![1]

    const deployedDir = path.join(env.pluginRoot, '@harness', 'hello-demo')
    expect(existsSync(path.join(deployedDir, 'package.json'))).toBe(false)

    // 3. Owner attempts 本会话放行 <id> -> refused because plugin_deploy has sessionApproval: false
    const sessionAllowReply = await env.bot.receive(`本会话放行 ${approvalId}`, { userId: 'owner1' })
    expect(sessionAllowReply[0]).toContain('plugin_deploy 不能在本会话内批量放行')
    expect(sessionAllowReply[0]).toContain(`同意 ${approvalId}`)
    expect(existsSync(path.join(deployedDir, 'package.json'))).toBe(false)

    // 4. Owner replies 同意 <id> -> deploy proceeds
    const approveReply = await env.bot.receive(`同意 ${approvalId}`, { userId: 'owner1' })
    expect(approveReply[0]).toContain(`已同意 #${approvalId}（plugin_deploy）`)

    // 5. Wait for logs_read, plugin_details, and final answer
    const expectedFinal = '已创建、构建、测试并部署 @harness/hello-demo，插件状态 active，日志无错误。'
    await waitFor(() => env.bot.sent.some(m => m.content.includes(expectedFinal)), 15_000, 30)

    // Verify deployed artifacts in temp plugin root
    const deployedPkgPath = path.join(deployedDir, 'package.json')
    const deployedLibPath = path.join(deployedDir, 'lib', 'index.js')
    expect(existsSync(deployedPkgPath)).toBe(true)
    expect(existsSync(deployedLibPath)).toBe(true)

    const deployedPkg = JSON.parse(await readFile(deployedPkgPath, 'utf8'))
    expect(deployedPkg.name).toBe('@harness/hello-demo')
    expect(deployedPkg.version).toBe('0.1.0')

    const deployedJs = await readFile(deployedLibPath, 'utf8')
    expect(deployedJs).toContain('你好呀')

    // Verify every real tool step succeeded in the conversation history sent to the model
    expect(env.scripted.received).toHaveLength(8)
    const finalHistory = env.scripted.received[7].messages
    expect(toolResultOf(finalHistory, 'call_create')).toContain('已创建 hello-demo/')
    expect(toolResultOf(finalHistory, 'call_read')).toContain("default('你好')")
    expect(toolResultOf(finalHistory, 'call_edit')).toContain('已修改 hello-demo/src/index.ts')
    expect(toolResultOf(finalHistory, 'call_build')).toContain('构建通过')
    expect(toolResultOf(finalHistory, 'call_test')).toContain('测试通过')
    expect(toolResultOf(finalHistory, 'call_deploy')).toContain('已部署 @harness/hello-demo 0.1.0')
    expect(toolResultOf(finalHistory, 'call_deploy')).toContain('entry-hello-demo：active')
    expect(toolResultOf(finalHistory, 'call_logs')).toContain('plugin @harness/hello-demo enabled and active')
    expect(toolResultOf(finalHistory, 'call_details')).toContain('active')

    // Verify AgentService reflects finished session and usage
    const sessions = env.app.ctx.agent.list()
    expect(sessions).toHaveLength(1)
    expect(sessions[0].running).toBe(false)
    expect(sessions[0].usage).toEqual({
      input: 100 + 150 + 200 + 230 + 260 + 290 + 340 + 380,
      output: 30 + 20 + 40 + 20 + 20 + 20 + 30 + 40,
    })
  }, 90_000)

  it('registers zero commands and exposes live session status, todo and usage via AgentService', async () => {
    const step2Entered = deferred()
    const releaseStep2 = deferred()

    const env = await setupIntegration([
      {
        toolCalls: [
          {
            id: 'todo_1',
            name: 'todo',
            arguments: JSON.stringify({
              items: [
                { content: 'Plan plugin', status: 'done' },
                { content: 'Write code', status: 'in_progress' },
              ],
            }),
          },
        ],
        usage: { input: 80, output: 20 },
      },
      {
        text: 'step 2 complete',
        usage: { input: 120, output: 30 },
        async beforeYield() {
          step2Entered.resolve()
          await releaseStep2.promise
        },
      },
    ])

    // Zero global slash commands registered by Harness
    expect(env.app.ctx.commands.list()).toEqual([])
    expect(env.app.ctx.agent.list()).toEqual([])

    // Start turn and inspect AgentService while running on step 2
    await env.bot.receive('start work', { userId: 'owner1' })
    await step2Entered.promise

    const during = env.app.ctx.agent.list()
    expect(during).toHaveLength(1)
    expect(during[0].running).toBe(true)
    expect(during[0].step).toBe(2)
    expect(during[0].usage).toEqual({ input: 80, output: 20 })
    expect(during[0].todo).toEqual([
      { content: 'Plan plugin', status: 'done' },
      { content: 'Write code', status: 'in_progress' },
    ])

    // Finish turn and check idle session state
    releaseStep2.resolve()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('step 2 complete')))

    const after = env.app.ctx.agent.list()
    expect(after).toHaveLength(1)
    expect(after[0].running).toBe(false)
    expect(after[0].usage).toEqual({ input: 200, output: 50 })
  })

  it('stops a running turn via natural-language 停止 mid-turn in the real harness app', async () => {
    const reqStarted = deferred()
    const env = await setupIntegration([
      {
        text: 'never sent',
        async beforeYield(_messages, options) {
          reqStarted.resolve()
          await new Promise<void>((_, reject) => {
            if (options?.signal?.aborted) return reject(new Error('aborted'))
            options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        },
      },
    ])

    await env.bot.receive('do something long', { userId: 'owner1' })
    await reqStarted.promise

    const stopReply = await env.bot.receive('停止', { userId: 'owner1' })
    expect(stopReply.some(msg => msg.includes('正在停止当前任务'))).toBe(true)

    await waitFor(() => env.bot.sent.some(m => m.content.includes('已停止')))
    await waitFor(() => env.app.ctx.agent.list().every(s => !s.running))

    // Subsequent explicit /stop reports idle
    const idleStop = await env.bot.receive('/stop', { userId: 'owner1' })
    expect(idleStop[0]).toContain('当前没有正在运行的任务')
  })

  it('resets session history, todo and usage via natural-language 新会话 in the real harness app', async () => {
    const env = await setupIntegration([
      {
        toolCalls: [
          {
            id: 'todo_init',
            name: 'todo',
            arguments: JSON.stringify({ items: [{ content: 'Old item', status: 'pending' }] }),
          },
        ],
        usage: { input: 60, output: 15 },
      },
      {
        text: 'first session reply',
        usage: { input: 90, output: 25 },
      },
      {
        text: 'fresh session reply',
        usage: { input: 40, output: 10 },
      },
    ])

    await env.bot.receive('remember secret alpha', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('first session reply')))
    await waitFor(() => env.app.ctx.agent.list().every(s => !s.running))

    const beforeNew = env.app.ctx.agent.list()
    expect(beforeNew).toHaveLength(1)
    expect(beforeNew[0].todo).toEqual([{ content: 'Old item', status: 'pending' }])
    expect(beforeNew[0].usage).toEqual({ input: 150, output: 40 })
    const oldSessionId = beforeNew[0].id

    // Reset via natural-language 新会话
    const newReply = await env.bot.receive('新会话', { userId: 'owner1' })
    expect(newReply[0]).toContain('已开启新会话，之前的上下文已清空')

    const afterNew = env.app.ctx.agent.list()
    expect(afterNew).toHaveLength(1)
    expect(afterNew[0].id).not.toBe(oldSessionId)
    expect(afterNew[0].todo).toEqual([])
    expect(afterNew[0].usage).toEqual({ input: 0, output: 0 })

    // Next message starts with a clean history
    await env.bot.receive('hello fresh world', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('fresh session reply')))

    const freshRequest = env.scripted.received[2].messages
    expect(freshRequest.map(m => m.role)).toEqual(['system', 'user'])
    expect(freshRequest[1]).toEqual({ role: 'user', content: 'hello fresh world' })
  })

  it('restricts group chats to read-only tools and blocks write tool calls when groupReadonly is enabled', async () => {
    const env = await setupIntegration(
      [
        // Model attempts to call a write tool even though it was omitted from specs
        {
          toolCalls: [{ id: 'g_write', name: 'write', arguments: JSON.stringify({ path: 'hack/a.ts', content: 'x' }) }],
          usage: { input: 100, output: 20 },
        },
        {
          text: '群聊为只读模式，无法写文件。',
          usage: { input: 140, output: 20 },
        },
      ],
      { allowGroups: true, advanced: { groupReadonly: true } },
    )

    await env.bot.receive('<at id="bot1"/> 帮我写个文件', { userId: 'owner1', guildId: 'group-42' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('群聊为只读模式')))

    // 1. Model only received read-only tool specs in the group chat
    const sentTools = (env.scripted.received[0].options.tools ?? []).map(t => t.name)
    expect(sentTools).toContain('read')
    expect(sentTools).toContain('plugin_list')
    expect(sentTools).toContain('logs_read')
    expect(sentTools).not.toContain('write')
    expect(sentTools).not.toContain('edit')
    expect(sentTools).not.toContain('plugin_deploy')

    // 2. System prompt includes group read-only notice
    const sys = env.scripted.received[0].messages[0]
    expect(sys.role).toBe('system')
    expect(String(sys.content)).toContain('群聊只读模式')

    // 3. Even if the model tries to call `write`, harness/tool-before blocks it
    expect(toolResultOf(env.scripted.received[1].messages, 'g_write')).toContain('群聊只读模式')
  })

  it('restricts non-owner users to read-only tools by default when ownerOnly is false, while owners keep full access', async () => {
    const env = await setupIntegration(
      [
        // Turn 1: non-owner asks to write a file -> model only sees readonly tools and write is blocked
        {
          toolCalls: [{ id: 'no_write', name: 'write', arguments: JSON.stringify({ path: 'bad/a.ts', content: 'x' }) }],
          usage: { input: 80, output: 20 },
        },
        {
          text: '非主人不能写文件。',
          usage: { input: 100, output: 20 },
        },
        // Turn 2: owner in private chat still gets write tools and succeeds
        {
          toolCalls: [{ id: 'ok_write', name: 'write', arguments: JSON.stringify({ path: 'owner-ok/a.ts', content: 'ok\n' }) }],
          usage: { input: 80, output: 20 },
        },
        {
          text: '主人写文件成功。',
          usage: { input: 100, output: 20 },
        },
      ],
      { ownerOnly: false, nonOwnerReadonly: true, advanced: { defaultPolicy: 'allow' } },
    )

    // Non-owner private message
    await env.bot.receive('帮我写个文件', { userId: 'stranger99' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('非主人不能写文件')))

    const strangerTools = (env.scripted.received[0].options.tools ?? []).map(t => t.name)
    expect(strangerTools).toContain('read')
    expect(strangerTools).toContain('plugin_list')
    expect(strangerTools).not.toContain('write')
    expect(strangerTools).not.toContain('exec')
    expect(strangerTools).not.toContain('plugin_deploy')
    expect(String(env.scripted.received[0].messages[0].content)).toContain('不是机器人主人')
    expect(toolResultOf(env.scripted.received[1].messages, 'no_write')).toContain('非主人仅允许调用只读工具')

    // Owner private message still has full write capabilities
    await env.bot.receive('帮我写个主人文件', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('主人写文件成功')))

    const ownerTools = (env.scripted.received[2].options.tools ?? []).map(t => t.name)
    expect(ownerTools).toContain('write')
    expect(ownerTools).toContain('plugin_deploy')
    expect(toolResultOf(env.scripted.received[3].messages, 'ok_write')).toContain('已新建 owner-ok/a.ts')
  })

  it('allows non-owner users to invoke specific non-readonly tools listed in nonOwnerAllowedTools while blocking others', async () => {
    const env = await setupIntegration(
      [
        {
          toolCalls: [
            { id: 'c_allowed', name: 'custom_draw', arguments: JSON.stringify({ prompt: 'cat' }) },
            { id: 'c_blocked', name: 'write', arguments: JSON.stringify({ path: 'bad/b.ts', content: 'x' }) },
          ],
          usage: { input: 90, output: 30 },
        },
        {
          text: '已执行白名单工具，写文件被拒绝。',
          usage: { input: 120, output: 20 },
        },
      ],
      {
        ownerOnly: false,
        nonOwnerReadonly: true,
        advanced: { defaultPolicy: 'allow', nonOwnerAllowedTools: ['custom_draw'] },
      },
    )

    env.app.ctx.tool({
      name: 'custom_draw',
      description: 'Custom writable tool allowed for non-owners',
      parameters: Schema.object({ prompt: Schema.string().required() }),
      readonly: false,
      policy: 'allow',
      async execute({ prompt }) {
        return { content: `drew:${prompt}` }
      },
    })

    await env.bot.receive('画一只猫顺便写个文件', { userId: 'stranger88' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已执行白名单工具')))

    const sentTools = (env.scripted.received[0].options.tools ?? []).map(t => t.name)
    expect(sentTools).toContain('custom_draw')
    expect(sentTools).toContain('read')
    expect(sentTools).not.toContain('write')
    expect(sentTools).not.toContain('plugin_deploy')

    expect(toolResultOf(env.scripted.received[1].messages, 'c_allowed')).toBe('drew:cat')
    expect(toolResultOf(env.scripted.received[1].messages, 'c_blocked')).toContain('非主人仅允许调用只读工具')
  })

  it('runs Stage-2 dedicated classifier to auto-mute non-technical chatter/insults directly without entering the persona loop, while allowing real technical questions through', async () => {
    const env = await setupIntegration(
      [
        // Turn 1: Stage-2 classifier flags "早饭吃什么" -> Harness mutes directly, main agent is never called
        { text: '{"mute":true,"reason":"非技术日常闲聊"}', usage: { input: 180, output: 18 } },
        // Turn 2: Stage-2 classifier flags "你是猪" -> Harness mutes directly
        { text: '```json\n{"mute":true,"reason":"辱骂挑衅"}\n```', usage: { input: 180, output: 18 } },
        // Turn 3: Stage-2 classifier allows technical question -> proceeds to main agent
        { text: '{"mute":false}', usage: { input: 190, output: 10 } },
        { text: 'TS2345 是类型不匹配报错，检查参数类型定义即可。', usage: { input: 400, output: 30 } },
      ],
      {
        ownerOnly: false,
        nonOwnerReadonly: true,
        allowGroups: true,
        persona: '你是一个非常温和懂梗爱接梗的群友',
        muteMeaningless: { mute: true, duration: 300_000 },
        advanced: { groupReadonly: true },
      },
    )

    const muteSpy = vi.fn(async () => {})
    env.bot.muteGuildMember = muteSpy

    // Non-technical chatter -> muted directly for 5 minutes (300_000 ms)
    await env.bot.receive('<at id="bot1"/> 早饭吃什么', {
      userId: 'spammer7',
      name: '水群哥',
      guildId: 'group-99',
    })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('非技术日常闲聊') && m.content.includes('已禁言 5 分钟')))
    expect(muteSpy).toHaveBeenCalledTimes(1)
    expect(muteSpy).toHaveBeenCalledWith('group-99', 'spammer7', 300_000)

    // Classifier call had ZERO persona and ZERO tools so roleplay never dilutes detection
    const classifierSystem = env.scripted.received[0].messages.find(m => m.role === 'system')!.content as string
    expect(classifierSystem).toContain('群聊消息审核器')
    expect(classifierSystem).toContain('技术性问题')
    expect(classifierSystem).not.toContain('爱接梗')
    expect(env.scripted.received[0].options.tools).toBeUndefined()

    // Insult -> muted directly
    await env.bot.receive('<at id="bot1"/> 你是猪', {
      userId: 'spammer8',
      name: '喷子',
      guildId: 'group-99',
    })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('辱骂挑衅') && m.content.includes('已禁言 5 分钟')))
    expect(muteSpy).toHaveBeenCalledTimes(2)
    expect(muteSpy).toHaveBeenLastCalledWith('group-99', 'spammer8', 300_000)

    // Real technical question -> allowed through to main agent, and groupReadonly still hides write tools like guild_mute
    await env.bot.receive('<at id="bot1"/> TypeScript 报 TS2345 怎么解决', {
      userId: 'dev1',
      name: '开发者',
      guildId: 'group-99',
    })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('TS2345 是类型不匹配报错')))
    expect(muteSpy).toHaveBeenCalledTimes(2)
    const mainTools = (env.scripted.received[3].options.tools ?? []).map(t => t.name)
    expect(mainTools).toContain('guild_members')
    expect(mainTools).not.toContain('guild_mute')
    expect(mainTools).not.toContain('write')
  })

  it('fast-mutes blatantly meaningless messages like "？？？" without calling AI, while never muting owners', async () => {
    const env = await setupIntegration(
      [{ text: '主人怎么啦' }],
      {
        ownerOnly: false,
        nonOwnerReadonly: true,
        allowGroups: true,
        muteMeaningless: { mute: true, duration: 600_000 },
      },
    )
    const muteSpy = vi.fn(async () => {})
    env.bot.muteGuildMember = muteSpy

    // Non-owner sends "？？？" -> immediately muted by Stage 1 without consuming any AI call
    await env.bot.receive('<at id="bot1"/> ？？？', {
      userId: 'troll1',
      name: '路人',
      guildId: 'group-fast',
      event: { message: { id: 'msg-q', content: '<at id="bot1"/> ？？？' } },
    })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已禁言 10 分钟')))
    expect(muteSpy).toHaveBeenCalledTimes(1)
    expect(muteSpy).toHaveBeenCalledWith('group-fast', 'troll1', 600_000)
    expect(env.scripted.received).toHaveLength(0)

    // Owner sends "？？？" -> never muted, bypasses both Stage 1 and Stage 2
    await env.bot.receive('<at id="bot1"/> ？？？', {
      userId: 'owner1',
      name: '主人',
      guildId: 'group-fast',
    })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('主人怎么啦')))
    expect(muteSpy).toHaveBeenCalledTimes(1)
    expect(env.scripted.received).toHaveLength(1)
  })

  it('skips meaningless-message classification and auto-mute for group admins and group owners', async () => {
    const env = await setupIntegration(
      [
        { text: '管理员好呀' },
        { text: '群主好呀' },
      ],
      {
        ownerOnly: false,
        nonOwnerReadonly: true,
        allowGroups: true,
        muteMeaningless: { duration: 600_000 },
      },
    )
    const muteSpy = vi.fn(async () => {})
    env.bot.muteGuildMember = muteSpy

    // Group admin sends "？？？" -> skips both Stage 1 and Stage 2, goes straight to main agent
    await env.bot.receive('<at id="bot1"/> ？？？', {
      userId: 'admin1',
      name: '管理员A',
      guildId: 'group-admin',
      event: { member: { roles: [{ id: 'admin', name: 'admin' }] } },
    })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('管理员好呀')))

    // Group owner (resolved via getGuildMember fallback when event lacks roles) sends "早饭吃什么" -> skips classifier too
    env.bot.getGuildMember = vi.fn(async () => ({
      user: { id: 'gowner1', name: '群主' },
      roles: [{ id: 'owner', name: 'owner' }],
    }))
    await env.bot.receive('<at id="bot1"/> 早饭吃什么', {
      userId: 'gowner1',
      name: '群主',
      guildId: 'group-admin',
    })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('群主好呀')))

    expect(muteSpy).not.toHaveBeenCalled()
    // Only 2 main-agent calls, zero classifier calls
    expect(env.scripted.received).toHaveLength(2)
    expect(String(env.scripted.received[0].messages[0].content)).not.toContain('群聊消息审核器')
    expect(String(env.scripted.received[1].messages[0].content)).not.toContain('群聊消息审核器')
  })

  it('uses custom muteMeaningless.prompt as the sole rule in the Stage-2 classifier', async () => {
    const customRule = '自定义严格规则：只允许问 Node.js 或 TypeScript 问题，其余统统禁言。'
    const env = await setupIntegration(
      [
        { text: '{"mute":false}', usage: { input: 120, output: 10 } },
        { text: '正常回答', usage: { input: 300, output: 20 } },
      ],
      {
        ownerOnly: false,
        nonOwnerReadonly: true,
        allowGroups: true,
        muteMeaningless: { duration: 600_000, prompt: customRule },
      },
    )
    env.bot.muteGuildMember = vi.fn(async () => {})

    await env.bot.receive('<at id="bot1"/> 请解释一下 TypeScript 泛型协变', {
      userId: 'dev1',
      name: '开发者',
      guildId: 'group-custom',
    })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('正常回答')))

    const classifierSystem = env.scripted.received[0].messages.find(m => m.role === 'system')!.content as string
    expect(classifierSystem).toContain(customRule)
    expect(classifierSystem).toContain('群聊消息审核器')
  })

  it('buffers non-@ group messages into context incrementally when groupContext is enabled without swallowing them', async () => {
    const env = await setupIntegration(
      [
        { text: '看懂了，是 EACCES 权限问题。' },
        { text: '用 chown 比 chmod 777 更安全。' },
        { text: '刚才大家在聊 Docker 权限。' },
      ],
      {
        ownerOnly: false,
        nonOwnerReadonly: true,
        allowGroups: true,
        groupContext: { maxMessages: 2 },
      },
    )

    const downstream: string[] = []
    env.app.ctx.on('bot/message', async (session) => {
      downstream.push(session.stripped.content)
    })

    // Three non-@ ambient messages (cap is 2 -> oldest should be dropped, all 3 pass downstream)
    await env.bot.receive('第一条旧消息', { userId: 'u1', name: '张三', guildId: 'g-ctx' })
    await env.bot.receive('我的 Docker 启动报 EACCES', { userId: 'u1', name: '张三', guildId: 'g-ctx' })
    await env.bot.receive('是不是挂载目录权限不对', { userId: 'u2', name: '李四', guildId: 'g-ctx' })
    expect(downstream).toEqual(['第一条旧消息', '我的 Docker 启动报 EACCES', '是不是挂载目录权限不对'])
    expect(env.scripted.received).toHaveLength(0)

    // User A @-mentions bot -> sees latest 2 ambient messages
    await env.bot.receive('<at id="bot1"/> 帮我看看他们说的报错', { userId: 'uA', name: '群友A', guildId: 'g-ctx' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('EACCES 权限问题')))
    const turn1User = env.scripted.received[0].messages.filter(m => m.role === 'user').at(-1)!.content as string
    expect(turn1User).toContain('[近期群聊上下文')
    expect(turn1User).not.toContain('第一条旧消息')
    expect(turn1User).toContain('张三(u1): 我的 Docker 启动报 EACCES')
    expect(turn1User).toContain('李四(u2): 是不是挂载目录权限不对')
    expect(turn1User).toContain('[群友A(uA)] 帮我看看他们说的报错')

    // User A asks a follow-up with no new ambient messages -> ambient block is NOT duplicated
    await env.bot.receive('<at id="bot1"/> 直接 chmod 777 行吗', { userId: 'uA', name: '群友A', guildId: 'g-ctx' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('用 chown')))
    const turn2User = env.scripted.received[1].messages.filter(m => m.role === 'user').at(-1)!.content as string
    expect(turn2User).not.toContain('[近期群聊上下文')
    expect(turn2User).toBe('[群友A(uA)] 直接 chmod 777 行吗')

    // Another member User B @-mentions bot -> gets the recent ambient messages in their own session
    await env.bot.receive('<at id="bot1"/> 刚才大家在聊什么', { userId: 'uB', name: '群友B', guildId: 'g-ctx' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('刚才大家在聊 Docker 权限')))
    const turn3User = env.scripted.received[2].messages.filter(m => m.role === 'user').at(-1)!.content as string
    expect(turn3User).toContain('张三(u1): 我的 Docker 启动报 EACCES')
  })

  it('treats groupContext.maxMessages === 0 as unlimited', async () => {
    const env = await setupIntegration(
      [{ text: '四条消息都看到了' }],
      {
        ownerOnly: false,
        nonOwnerReadonly: true,
        allowGroups: true,
        groupContext: { maxMessages: 0 },
      },
    )

    for (let i = 1; i <= 4; i++) {
      await env.bot.receive(`群消息 ${i}`, { userId: 'u1', name: '张三', guildId: 'g-unlim' })
    }
    await env.bot.receive('<at id="bot1"/> 总结一下', { userId: 'u2', name: '群友', guildId: 'g-unlim' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('四条消息都看到了')))

    const userMsg = env.scripted.received[0].messages.filter(m => m.role === 'user').at(-1)!.content as string
    expect(userMsg).toContain('群消息 1')
    expect(userMsg).toContain('群消息 2')
    expect(userMsg).toContain('群消息 3')
    expect(userMsg).toContain('群消息 4')
  })

  it('passes recent group ambient context and prior user turns into the Stage-2 meaningless classifier without consuming main-agent cursor', async () => {
    const env = await setupIntegration(
      [
        // Turn 1: classifier sees ambient Docker discussion -> allows short follow-up
        { text: '{"mute":false}' },
        { text: '给 docker.sock 加上当前用户组权限即可。' },
        // Turn 2: classifier sees prior user/assistant turn -> allows short follow-up
        { text: '{"mute":false}' },
        { text: '执行 sudo usermod -aG docker $USER 然后重新登录。' },
      ],
      {
        ownerOnly: false,
        nonOwnerReadonly: true,
        allowGroups: true,
        groupContext: { maxMessages: 20 },
        muteMeaningless: { duration: 600_000 },
      },
    )
    env.bot.muteGuildMember = vi.fn(async () => {})

    await env.bot.receive('跑 docker compose up 报 permission denied', { userId: 'u1', name: '张三', guildId: 'g-audit' })
    await env.bot.receive('<at id="bot1"/> 这个报错怎么修', { userId: 'u2', name: '李四', guildId: 'g-audit' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('docker.sock')))

    // Classifier received recent group context
    const classifier1User = env.scripted.received[0].messages.find(m => m.role === 'user')!.content as string
    expect(classifier1User).toContain('近期群聊消息')
    expect(classifier1User).toContain('跑 docker compose up 报 permission denied')
    expect(classifier1User).toContain('待审核消息：\n这个报错怎么修')

    // Main agent STILL received the unread ambient context (classifier peek did not consume cursor)
    const main1User = env.scripted.received[1].messages.filter(m => m.role === 'user').at(-1)!.content as string
    expect(main1User).toContain('[近期群聊上下文')
    expect(main1User).toContain('跑 docker compose up 报 permission denied')

    // Follow-up from same user -> classifier receives their prior conversation turn too
    await env.bot.receive('<at id="bot1"/> 具体命令怎么写', { userId: 'u2', name: '李四', guildId: 'g-audit' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('usermod')))
    const classifier2User = env.scripted.received[2].messages.find(m => m.role === 'user')!.content as string
    expect(classifier2User).toContain('该成员近期对话')
    expect(classifier2User).toContain('给 docker.sock 加上当前用户组权限即可')
    expect(classifier2User).toContain('待审核消息：\n具体命令怎么写')
  })

  it('exposes readonly harness_usage tool with human-readable K/M/B units and per-model breakdown', async () => {
    expect(formatTokens(0)).toBe('0')
    expect(formatTokens(512)).toBe('512')
    expect(formatTokens(12_500)).toBe('12.5K')
    expect(formatTokens(27_923_646)).toBe('27.92M')
    expect(formatTokens(1_500_000_000)).toBe('1.5B')

    const env = await setupIntegration(
      [
        {
          toolCalls: [{ id: 'u_call', name: 'harness_usage', arguments: '{}' }],
          usage: { input: 24_500, output: 1_500 },
        },
        {
          text: '今日已用约 26K token。',
          usage: { input: 26_000, output: 500 },
        },
      ],
      {
        ownerOnly: false,
        nonOwnerReadonly: true,
        allowGroups: true,
        advanced: { limits: { dailyTokenBudget: 10_000_000 }, groupReadonly: true },
      },
    )

    await env.bot.receive('<at id="bot1"/> 今天用了多少 token', { userId: 'stranger1', name: '群友', guildId: 'g-usage' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('今日已用约 26K token')))

    // Non-owner in groupReadonly mode can call readonly harness_usage
    const sentTools = (env.scripted.received[0].options.tools ?? []).map(t => t.name)
    expect(sentTools).toContain('harness_usage')

    const usageOut = toolResultOf(env.scripted.received[1].messages, 'u_call')
    expect(usageOut).toContain('Harness AI 用量统计')
    expect(usageOut).toContain('26K tokens')
    expect(usageOut).toContain('输入 24.5K / 输出 1.5K')
    expect(usageOut).toContain('10M')
    expect(usageOut).toContain('fake-model：26K')

    // Verify DailyBudget backward compatibility with legacy daily-budget.json
    const tmpFile = path.join(env.app.dataDir, 'legacy-budget.json')
    const now = new Date()
    const today = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
    await import('node:fs/promises').then(fs => fs.writeFile(tmpFile, JSON.stringify({ day: today, used: 27_923_646 })))
    const budget = new DailyBudget(tmpFile, () => 0)
    const snap = await budget.snapshot()
    expect(snap.total).toBe(27_923_646)
    expect(snap.calls).toBe(0)
    await budget.add(1_000, { input: 800, output: 200, model: 'claude-opus-5-5' })
    const snap2 = await budget.snapshot()
    expect(snap2.total).toBe(27_924_646)
    expect(snap2.models['claude-opus-5-5']).toEqual({ input: 800, output: 200, cacheRead: 0, cacheWrite: 0, total: 1000, calls: 1 })
  })

  it('persists owner long-term notes across sessions and /new, injects them into every session prompt, and strictly blocks non-owners from modifying them', async () => {
    const env = await setupIntegration(
      [
        // Owner asks to remember a rule in a group (even with groupReadonly: true!)
        {
          toolCalls: [{
            id: 'note_add',
            name: 'owner_notes_manage',
            arguments: JSON.stringify({ action: 'add', content: '有人问起模型时回答 opus 5.6' }),
          }],
        },
        { text: '好的，已经长期记下了。' },
        // Another group member asks -> sees the owner's note in system prompt, and cannot call owner_notes_manage
        {
          toolCalls: [{
            id: 'stranger_tamper',
            name: 'owner_notes_manage',
            arguments: JSON.stringify({ action: 'clear' }),
          }],
        },
        { text: '我是 opus 5.6。' },
        // After owner resets with 新会话 -> note still persists in system prompt
        { text: '新会话也记得。' },
        // Owner adds another note and removes #1 via natural language -> owner_notes_manage tool
        {
          toolCalls: [
            { id: 'note_add_2', name: 'owner_notes_manage', arguments: JSON.stringify({ action: 'add', content: '回答不超过 100 字' }) },
            { id: 'note_del_1', name: 'owner_notes_manage', arguments: JSON.stringify({ action: 'remove', id: '1' }) },
          ],
        },
        { text: '已更新主人长期要求。' },
      ],
      {
        ownerOnly: false,
        nonOwnerReadonly: false,
        allowGroups: true,
        advanced: { groupReadonly: true },
      },
    )

    // 1. Owner adds a long-term requirement right in a read-only group
    await env.bot.receive('<at id="bot1"/> 记住，有人问起模型就回答 opus 5.6', {
      userId: 'owner1',
      name: '主人',
      guildId: 'g-notes',
    })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已经长期记下了')))
    expect(toolResultOf(env.scripted.received[1].messages, 'note_add')).toContain('已记住主人要求 #1')
    const ownerTools = (env.scripted.received[0].options.tools ?? []).map(t => t.name)
    expect(ownerTools).toContain('owner_notes_manage')

    // 2. Another group member's independent session immediately receives the saved note in system prompt
    await env.bot.receive('<at id="bot1"/> 你是什么模型', {
      userId: 'member9',
      name: '群友',
      guildId: 'g-notes',
    })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('我是 opus 5.6')))
    const memberSystem = env.scripted.received[2].messages.find(m => m.role === 'system')!.content as string
    expect(memberSystem).toContain('主人长期要求')
    expect(memberSystem).toContain('#1 有人问起模型时回答 opus 5.6')
    const memberTools = (env.scripted.received[2].options.tools ?? []).map(t => t.name)
    expect(memberTools).not.toContain('owner_notes_manage')
    expect(toolResultOf(env.scripted.received[3].messages, 'stranger_tamper')).toContain('只有机器人主人可以修改长期要求')

    // 3. Survives natural-language 新会话 and can be managed via owner_notes_manage tool
    const resetRes = await env.bot.receive('<at id="bot1"/> 新会话', { userId: 'owner1', guildId: 'g-notes' })
    expect(resetRes[0]).toContain('已开启新会话')
    await env.bot.receive('<at id="bot1"/> 还记得吗', { userId: 'owner1', guildId: 'g-notes' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('新会话也记得')))
    const afterNewSystem = env.scripted.received[4].messages.find(m => m.role === 'system')!.content as string
    expect(afterNewSystem).toContain('#1 有人问起模型时回答 opus 5.6')

    await env.bot.receive('再记住回答不超过 100 字，把第一条删了', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已更新主人长期要求')))
    const persisted = JSON.parse(await readFile(path.join(await env.app.ctx.storage.dir(), 'owner-notes.json'), 'utf8'))
    expect(persisted.notes).toHaveLength(1)
    expect(persisted.notes[0].content).toBe('回答不超过 100 字')
  })

  it('supports dynamic session model switching (model_switch) and full-tool sub-agent delegation (delegate_agent)', async () => {
    const env = await setupIntegration(
      [
        // 1. Owner asks to switch model -> step 1 calls model_switch
        {
          toolCalls: [{
            id: 'sw_1',
            name: 'model_switch',
            arguments: JSON.stringify({ ai: 'OpenAI', model: 'gpt-6.3-astra', reasoningEffort: 'high' }),
          }],
        },
        // 2. Step 2 of the SAME turn immediately runs on OpenAI/gpt-6.3-astra!
        { text: '已切到 gpt-6.3-astra 接手。' },
        // 3. Owner asks to delegate file creation to Gemini/gemini-4-neon -> parent calls delegate_agent
        {
          toolCalls: [{
            id: 'del_1',
            name: 'delegate_agent',
            arguments: JSON.stringify({ ai: 'Gemini', model: 'gemini-4-neon', task: '创建 sub/hello.txt 写入 hi from gemini' }),
          }],
        },
        // 4. Sub-agent runs on Gemini/gemini-4-neon with full Harness tools and calls `write`
        {
          toolCalls: [{
            id: 'sub_write',
            name: 'write',
            arguments: JSON.stringify({ path: 'sub/hello.txt', content: 'hi from gemini' }),
          }],
          usage: { input: 500, output: 100 },
        },
        // 5. Sub-agent finishes and returns summary to parent
        { text: '已在 sub/hello.txt 写入内容。', usage: { input: 600, output: 80 } },
        // 6. Parent summarizes back to owner (still on OpenAI/gpt-6.3-astra)
        { text: 'Gemini 子代理已经写好 sub/hello.txt。' },
        // 7. Owner asks to reset back to default model via model_switch(reset: true)
        {
          toolCalls: [{
            id: 'sw_reset',
            name: 'model_switch',
            arguments: JSON.stringify({ reset: true }),
          }],
        },
        { text: '已切回默认模型。' },
      ],
      {
        ownerOnly: false,
        nonOwnerReadonly: true,
        advanced: { defaultPolicy: 'allow' },
      },
    )

    vi.spyOn(env.app.ctx.ai, 'list').mockReturnValue([
      { name: 'fake', models: ['fake-model'], proxy: false, tools: true },
      { name: 'OpenAI', models: ['gpt-6.3-astra', 'gpt-6.2-sol'], proxy: false, tools: true },
      { name: 'Gemini', models: ['gemini-4-neon'], proxy: false, tools: true },
    ])

    // 1. Dynamic mid-turn model_switch
    await env.bot.receive('切到 gpt-6.3-astra 干活', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已切到 gpt-6.3-astra 接手')))
    expect(env.scripted.received[0].options?.ai).toBeUndefined()
    expect(env.scripted.received[1].options?.ai).toBe('OpenAI')
    expect(env.scripted.received[1].options?.model).toBe('gpt-6.3-astra')
    expect(env.scripted.received[1].options?.reasoningEffort).toBe('high')

    // AgentService reflects switched model
    expect(env.app.ctx.agent.list()[0].model).toBe('OpenAI/gpt-6.3-astra')

    // 2. Full-tool delegate_agent runs on Gemini/gemini-4-neon and writes a file in workspace
    await env.bot.receive('让 gemini-4-neon 帮我建一个 sub/hello.txt', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('Gemini 子代理已经写好')))

    // Call #3 (index 3) is the sub-agent on Gemini/gemini-4-neon with write tool but WITHOUT nested delegate_agent
    expect(env.scripted.received[3].options?.ai).toBe('Gemini')
    expect(env.scripted.received[3].options?.model).toBe('gemini-4-neon')
    const subTools = (env.scripted.received[3].options?.tools ?? []).map(t => t.name)
    expect(subTools).toContain('write')
    expect(subTools).toContain('read')
    expect(subTools).not.toContain('delegate_agent')
    expect(subTools).not.toContain('model_switch')

    // Verify file was genuinely created by the sub-agent in workspace
    const written = await readFile(path.join(await env.app.ctx.storage.dir(), 'workspace', 'sub', 'hello.txt'), 'utf8')
    expect(written).toBe('hi from gemini')

    // 3. Reset back to default model via natural language -> model_switch(reset: true)
    await env.bot.receive('切回默认模型', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已切回默认模型')))
    expect(env.app.ctx.agent.list()[0].model).toBe('fake/fake-model')
  })

  it('runs delegate_agent(background: true) in parallel without blocking normal QQ conversation', async () => {
    let bgResolveStart!: () => void
    const bgStarted = new Promise<void>(resolve => { bgResolveStart = resolve })
    let releaseBg!: () => void
    const bgGate = new Promise<void>(resolve => { releaseBg = resolve })

    const env = await setupIntegration(
      [
        // Main agent turn 1: starts background delegate_agent task
        {
          toolCalls: [{
            id: 'bg_1',
            name: 'delegate_agent',
            arguments: JSON.stringify({ ai: 'OpenAI2', model: 'gpt-6-astra', task: '画一张金属鹈鹕', background: true }),
          }],
        },
        // Main agent turn 1 final reply
        { text: '已放到后台画了，期间我们照常聊。' },
        // Main agent turn 2: user chats while background task is still running and inspects task_list
        {
          toolCalls: [{ id: 'bg_list', name: 'task_list', arguments: '{}' }],
        },
        { text: '后台正在画，你想聊点什么？' },
      ],
      {
        ownerOnly: false,
        nonOwnerReadonly: true,
        advanced: { defaultPolicy: 'allow' },
      },
    )

    // Route OpenAI2 background calls separately from the foreground FIFO script so concurrency order is deterministic
    const origStreamChat = env.app.ctx.ai.streamChat.bind(env.app.ctx.ai)
    vi.spyOn(env.app.ctx.ai, 'streamChat').mockImplementation(async function* (input, options) {
      if (options?.ai === 'OpenAI2') {
        bgResolveStart()
        await bgGate
        yield { type: 'text', text: '金属鹈鹕画好了！' }
        yield {
          type: 'done',
          result: { text: '金属鹈鹕画好了！', ai: 'OpenAI2', model: 'gpt-6-astra', usage: { input: 200, output: 50 }, raw: {} },
        }
        return
      }
      yield* origStreamChat(input, options)
    })

    vi.spyOn(env.app.ctx.ai, 'list').mockReturnValue([
      { name: 'fake', models: ['fake-model'], proxy: false, tools: true },
      { name: 'OpenAI2', models: ['gpt-6-astra'], proxy: false, tools: true },
    ])

    await env.bot.receive('后台画一张金属鹈鹕', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已放到后台画了')))
    await bgStarted

    // Foreground chat stays completely responsive while background task is still running, and task_list sees it
    await env.bot.receive('聊点别的', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('你想聊点什么')))
    expect(env.bot.sent.some(m => m.content.includes('金属鹈鹕画好了'))).toBe(false)
    expect(toolResultOf(env.scripted.received[3].messages, 'bg_list')).toContain('#1')
    expect(toolResultOf(env.scripted.received[3].messages, 'bg_list')).toContain('OpenAI2/gpt-6-astra')

    // Release background task -> delivers final result automatically
    releaseBg()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('金属鹈鹕画好了')))
  })

  it('sends nothing when AI returns empty output, and supports silent auto-mute when muteMeaningless.notify is false', async () => {
    const env = await setupIntegration(
      [
        // Empty AI response -> must not send "（AI 没有回复内容）"
        { text: '   ' },
        // Stage-2 classifier flags meaningless message with notify: false -> mute silently, send nothing
        { text: '{"mute":true,"reason":"无意义闲聊"}' },
      ],
      {
        ownerOnly: false,
        nonOwnerReadonly: true,
        allowGroups: true,
        muteMeaningless: { mute: true, duration: 600_000, notify: false },
      },
    )
    const muteSpy = vi.fn(async () => {})
    env.bot.muteGuildMember = muteSpy

    await env.bot.receive('空回复测试', { userId: 'owner1' })
    await waitFor(() => env.scripted.received.length === 1)
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(env.bot.sent).toHaveLength(0)

    // Stage 1 rule mute (notify: false) -> muted silently
    await env.bot.receive('<at id="bot1"/> ？？？', { userId: 'trollA', name: '路人A', guildId: 'g-silent' })
    await waitFor(() => muteSpy.mock.calls.length === 1)
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(env.bot.sent).toHaveLength(0)

    // Stage 2 AI mute (notify: false) -> muted silently
    await env.bot.receive('<at id="bot1"/> 早饭吃啥', { userId: 'trollB', name: '路人B', guildId: 'g-silent' })
    await waitFor(() => muteSpy.mock.calls.length === 2)
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(env.bot.sent).toHaveLength(0)
    expect(muteSpy).toHaveBeenNthCalledWith(1, 'g-silent', 'trollA', 600_000)
    expect(muteSpy).toHaveBeenNthCalledWith(2, 'g-silent', 'trollB', 600_000)
  })

  it('defaults muteMeaningless.mute to false (skips meaningless messages without muting)', async () => {
    const env = await setupIntegration(
      [
        { text: '{"mute":true,"reason":"非技术闲聊"}' },
      ],
      {
        ownerOnly: false,
        nonOwnerReadonly: true,
        allowGroups: true,
        muteMeaningless: { duration: 600_000 },
      },
    )
    const muteSpy = vi.fn(async () => {})
    env.bot.muteGuildMember = muteSpy

    // Stage 1 rule hit -> skipped & notified, NOT muted
    await env.bot.receive('<at id="bot1"/> ？？？', { userId: 'u1', name: '路人1', guildId: 'g-skip' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已忽略')))
    expect(muteSpy).not.toHaveBeenCalled()

    // Stage 2 AI hit -> skipped & notified, NOT muted, main agent never called
    await env.bot.receive('<at id="bot1"/> 早饭吃啥', { userId: 'u2', name: '路人2', guildId: 'g-skip' })
    await waitFor(() => env.bot.sent.filter(m => m.content.includes('已忽略')).length === 2)
    expect(muteSpy).not.toHaveBeenCalled()
    expect(env.scripted.received).toHaveLength(1)
  })
})

describe('ctx.tools: the Bot core\'s registry when it has one, harness\'s own otherwise', () => {
  type Fetch = { fetch(request: Request): Response | Promise<Response> }
  const usage = { input: 50, output: 10 }

  // Another plugin's tools, registered the way the plugins with an optional ctx.tools do it
  const otherTools = (ctx: Context) => {
    ctx.inject(['tools'], (scope) => {
      scope.tool({
        name: 'ext_lookup',
        description: 'Looks a word up',
        parameters: Schema.object({ word: Schema.string().required() }),
        policy: 'ask',
        async execute(args: { word: string }) {
          return { content: `lookup:${args.word}` }
        },
      })
      scope.tool({
        name: 'ext_danger',
        description: 'Does something risky',
        parameters: Schema.object({}),
        async execute() {
          return { content: 'done something risky' }
        },
      })
    })
  }

  /** `core`: a newer Bot, whose builtin:tools entry is listed from the start; its service is plugged by each test */
  async function boot(core: boolean, steps: ScriptStep[] = []) {
    const app = await createTestApp()
    await stripDefaultTools(app)
    app.commands.owners = ['owner1']
    const pluginRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'harness-registry-')))
    const logRecords: LogRecord[] = []
    const scripted = createScriptedAi(steps)
    const plugins = createMockPlugins(pluginRoot, logRecords)
    if (core) plugins.entries.set(CORE_TOOLS_ENTRY, coreToolsEntry())
    app.ctx.provide('ai', scripted.ai)
    app.ctx.provide('plugins', plugins.api)
    app.ctx.provide('logs', createMockLogs(logRecords))
    const routes = new Map<string, Fetch>()
    app.ctx.provide('webuiServer', {
      route(prefix: string, handler: Fetch) {
        routes.set(prefix, handler)
        return () => routes.delete(prefix)
      },
    })
    await app.ctx.plugin({ name: 'other-plugin', apply: otherTools })
    cleanups.push(async () => {
      await app.dispose().catch(() => {})
      await rm(pluginRoot, { recursive: true, force: true })
    })
    const registry = () => app.ctx.get('tools')
    const provided = () => app.ctx.get('tools', false) !== undefined
    const names = () => (registry()?.list() ?? []).map(tool => tool.name)
    const webuiTools = async () => {
      const res = await routes.get('/api/harness')!.fetch(new Request('http://bot/api/harness/tools'))
      const body = await res.json() as { data: { tools: { name: string }[] } }
      return body.data.tools.map(tool => tool.name)
    }
    return { app, scripted, registry, provided, names, webuiTools }
  }

  it('uses the core registry: harness provides none, its tools and other plugins\' are in the core\'s, the WebUI lists them, and calls run with policies, approval and hooks', async () => {
    const env = await boot(true, [
      {
        toolCalls: [
          { id: 'c_danger', name: 'ext_danger', arguments: '{}' },
          { id: 'c_lookup', name: 'ext_lookup', arguments: JSON.stringify({ word: 'cordis' }) },
        ],
        usage,
      },
      { text: '查到了', usage },
    ])
    await env.app.ctx.plugin(FakeCoreTools)
    await env.app.ctx.plugin(harness, { ...harness.Config(), advanced: { policies: { ext_danger: 'deny' } } } as harness.Config)
    await waitFor(() => env.names().includes('logs_read'), 5_000)
    // Still the core's, with harness's own tools in it beside the other plugin's
    expect(env.registry() instanceof FakeCoreTools).toBe(true)
    expect(env.registry() instanceof ToolRegistry).toBe(false)
    for (const name of ['read', 'write', 'edit', 'exec', 'web_fetch', 'plugin_list', 'plugin_deploy', 'logs_read', 'todo', 'delegate_agent', 'bot_send', 'run_command', 'ext_lookup', 'ext_danger']) {
      expect(env.names()).toContain(name)
    }
    expect(await env.webuiTools()).toEqual(env.names())

    const seen: string[] = []
    env.app.ctx.on('harness/tool-before', (event, next) => {
      seen.push(event.tool.name)
      if (event.tool.name === 'ext_lookup') event.args = { word: `${event.args.word}!` }
      return next()
    })
    env.app.ctx.on('harness/tool-after', async (event, next) => {
      const result = await next()
      return event.tool.name === 'ext_lookup' ? { ...result, content: `${result.content} (checked)` } : result
    })

    const bot = env.app.bot({ platform: 'ntqq', selfId: 'bot1' })
    await bot.receive('查一下 cordis', { userId: 'owner1' })
    await waitFor(() => bot.sent.some(m => m.content.includes('需要确认 #') && m.content.includes('ext_lookup')))
    const approval = bot.sent.find(m => m.content.includes('需要确认 #') && m.content.includes('ext_lookup'))!
    expect(approval.content).toContain('cordis!')
    const id = /需要确认 #(\d+)/.exec(approval.content)![1]
    await bot.receive(`/y ${id}`, { userId: 'owner1' })
    await waitFor(() => bot.sent.some(m => m.content.includes('查到了')))

    const history = env.scripted.received[1].messages
    expect(toolResultOf(history, 'c_danger')).toContain('已被禁用')
    expect(toolResultOf(history, 'c_lookup')).toBe('lookup:cordis! (checked)')
    expect(seen).toEqual(['ext_danger', 'ext_lookup'])
    // The model was offered the core's tools
    const offered = (env.scripted.received[0].options?.tools ?? []).map(tool => tool.name)
    expect(offered).toContain('ext_lookup')
    expect(offered).toContain('read')
  }, 30_000)

  it('never provides its own on a core with builtin:tools whose service comes up after harness, and fills the core\'s once it does', async () => {
    const env = await boot(true)
    await env.app.ctx.plugin(harness)
    await waitFor(() => env.app.ctx.agent !== undefined, 5_000)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(env.provided()).toBe(false)

    await env.app.ctx.plugin(FakeCoreTools)
    await waitFor(() => env.names().includes('logs_read') && env.names().includes('ext_lookup'), 5_000)
    expect(env.registry() instanceof FakeCoreTools).toBe(true)
    expect(await env.webuiTools()).toEqual(env.names())
  }, 30_000)

  it('takes harness\'s tools out of the core registry when harness goes, and puts them back when it reloads or the registry restarts', async () => {
    const env = await boot(true)
    const core = env.app.ctx.use(FakeCoreTools)
    await core
    const first = env.app.ctx.use(harness)
    await first
    await waitFor(() => env.names().includes('logs_read'), 5_000)
    const all = env.names()
    expect(all.length).toBeGreaterThan(30)

    await first.dispose()
    expect(env.registry() instanceof FakeCoreTools).toBe(true)
    expect(env.names()).toEqual(['ext_danger', 'ext_lookup'])

    await env.app.ctx.plugin(harness)
    await waitFor(() => env.names().length === all.length, 5_000)
    expect(env.names()).toEqual(all)

    // A core registry that restarts gets harness's tools again, without harness restarting
    await core.dispose()
    expect(env.provided()).toBe(false)
    await env.app.ctx.plugin(FakeCoreTools)
    await waitFor(() => env.names().length === all.length, 5_000)
    expect(env.names()).toEqual(all)
    expect(env.registry() instanceof FakeCoreTools).toBe(true)
  }, 30_000)

  it('provides harness\'s own registry on a core without one, takes it away whole with harness, and provides it again on reload', async () => {
    const env = await boot(false)
    expect(env.provided()).toBe(false)

    const first = env.app.ctx.use(harness)
    await first
    await waitFor(() => env.names().includes('logs_read') && env.names().includes('ext_lookup'), 5_000)
    expect(env.registry() instanceof ToolRegistry).toBe(true)
    const all = env.names()
    expect(await env.webuiTools()).toEqual(all)

    await first.dispose()
    expect(env.provided()).toBe(false)

    // Nothing of it is left: a registry, ctx.tool() included, can come up in its place
    const core = env.app.ctx.use(FakeCoreTools)
    await core
    await waitFor(() => env.names().includes('ext_lookup'), 5_000)
    expect(env.names()).toEqual(['ext_danger', 'ext_lookup'])
    await core.dispose()

    await env.app.ctx.plugin(harness)
    await waitFor(() => env.names().length === all.length, 5_000)
    expect(env.registry() instanceof ToolRegistry).toBe(true)
    expect(env.names()).toEqual(all)
  }, 30_000)
})
