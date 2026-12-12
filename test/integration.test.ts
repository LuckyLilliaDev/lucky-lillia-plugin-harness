import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { LogQuery, LogRecord, Logs } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp, type TestBot } from '@luckylillia-dev/plugin-sdk/testing'
import { afterEach, describe, expect, it } from 'vitest'
import type { AiProvider, ChatMessage, ChatOptions, ChatResult, StreamChunk, ToolCall } from '../src/ai.js'
import * as harness from '../src/index.js'
import type {
  DependencyReport,
  PluginDescription,
  PluginsApi,
  PluginStatus,
} from '../src/tools/framework/plugins.js'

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

async function setupIntegration(
  steps: ScriptStep[],
  config?: Partial<harness.Config>,
): Promise<IntegrationEnv> {
  const app = await createTestApp()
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

  await app.ctx.plugin(harness, config ? { ...harness.Config(), ...config } : undefined)
  await waitFor(() => app.ctx.tools.list().some(tool => tool.name === 'logs_read'), 5_000)

  const bot = app.bot({ platform: 'ntqq', selfId: 'bot1' })

  cleanups.push(async () => {
    try {
      await app.ctx.registry.delete(harness)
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

describe('harness integration (createTestApp)', () => {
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
    expect(approvalMsg.content).not.toContain('/y!')

    const match = /需要确认 #(\d+)/.exec(approvalMsg.content)
    expect(match).not.toBeNull()
    const approvalId = match![1]

    const deployedDir = path.join(env.pluginRoot, '@harness', 'hello-demo')
    expect(existsSync(path.join(deployedDir, 'package.json'))).toBe(false)

    // 3. Owner attempts /y! <id> -> refused because plugin_deploy has sessionApproval: false
    const sessionAllowReply = await env.bot.receive(`/y! ${approvalId}`, { userId: 'owner1' })
    expect(sessionAllowReply[0]).toContain('plugin_deploy 不能在本会话内批量放行')
    expect(sessionAllowReply[0]).toContain(`/y ${approvalId}`)
    expect(existsSync(path.join(deployedDir, 'package.json'))).toBe(false)

    // 4. Owner replies /y <id> -> deploy proceeds
    const approveReply = await env.bot.receive(`/y ${approvalId}`, { userId: 'owner1' })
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

  it('reports live /status with model, step, todo and usage in the real harness app', async () => {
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

    // Before any session
    const before = await env.bot.receive('/status', { userId: 'owner1' })
    expect(before[0]).toContain('模型：fake/fake-model')
    expect(before[0]).toContain('会话：暂无')

    // Start turn and inspect /status while running on step 2
    await env.bot.receive('start work', { userId: 'owner1' })
    await step2Entered.promise

    const during = await env.bot.receive('/status', { userId: 'owner1' })
    expect(during[0]).toContain('模型：fake/fake-model')
    expect(during[0]).toContain('状态：运行中（第 2 步）')
    expect(during[0]).toContain('本会话用量：输入 80 / 输出 20 token')
    expect(during[0]).toContain('[x] Plan plugin')
    expect(during[0]).toContain('[~] Write code')

    // Finish turn and check idle /status
    releaseStep2.resolve()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('step 2 complete')))

    const after = await env.bot.receive('/status', { userId: 'owner1' })
    expect(after[0]).toContain('状态：空闲')
    expect(after[0]).toContain('本会话用量：输入 200 / 输出 50 token')
  })

  it('stops a running turn via /stop mid-turn in the real harness app', async () => {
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

    const stopReply = await env.bot.receive('/stop', { userId: 'owner1' })
    expect(stopReply).toEqual(['正在停止当前任务'])

    await waitFor(() => env.bot.sent.some(m => m.content.includes('已停止')))
    await waitFor(() => env.app.ctx.agent.list().every(s => !s.running))

    // Subsequent /stop reports idle
    expect(await env.bot.receive('/stop', { userId: 'owner1' })).toEqual(['当前没有正在运行的任务'])
  })

  it('resets session history, todo and usage via /new in the real harness app', async () => {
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

    // Reset via /new
    const newReply = await env.bot.receive('/new', { userId: 'owner1' })
    expect(newReply).toEqual(['已开启新会话，之前的上下文已清空'])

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
})
