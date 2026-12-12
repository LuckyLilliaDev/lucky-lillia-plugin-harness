import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context, h, Schema, type Bot, type Session } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiProvider, ChatMessage, ChatOptions, ChatResult, StreamChunk, ToolCall } from '../src/ai.js'
import { DailyBudget } from '../src/agent/budget.js'
import { AgentSession, SessionManager, type ChatBinding } from '../src/agent/index.js'
import { ApprovalGate } from '../src/chat/approval.js'
import { chatKey, plainText, registerChat } from '../src/chat/index.js'
import { Outbox, PART_LENGTH, splitText } from '../src/chat/outbox.js'
import { matchesOwner, Owners } from '../src/chat/owners.js'
import { ToolService } from '../src/tools-service/index.js'
import type { ApprovalRequest } from '../src/tools-service/guard.js'
import type { DeployPaths } from '../src/tools/framework/deploy.js'
import type { PluginsApi, PluginStatus } from '../src/tools/framework/plugins.js'
import type { ToolDefinition } from '../src/types.js'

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

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

async function makeTempDir(prefix = 'harness-chat-test-'): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), prefix))
  const dir = await realpath(raw)
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function makeToolDef(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: 'test_tool',
    description: 'A test tool',
    parameters: Schema.object({}),
    policy: 'ask',
    execute: async () => ({ content: 'ok' }),
    ...overrides,
  }
}

function makeAgentSession(chat = 'test:bot/private:owner1'): AgentSession {
  const binding: ChatBinding = {
    send: async () => {},
    approve: async () => ({ allowed: true }),
  }
  return new AgentSession(chat, '/tmp/workspace', 'fake/model', binding)
}

function makeApprovalRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    tool: makeToolDef(),
    call: { id: 'call_1', name: 'test_tool', arguments: '{}' },
    args: {},
    text: 'Run test_tool with {}',
    signal: new AbortController().signal,
    ...overrides,
  }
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
    get: () => ({ name: 'fake', models: ['fake-model'], proxy: false, tools: true }),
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
      if (!step) throw new Error('Scripted AI queue exhausted')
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

function makeFakeBot(options: {
  features?: Bot['features']
  send?: (channelId: string, content: any) => Promise<any>
} = {}) {
  const calls: { channelId: string; content: any }[] = []
  const bot = {
    platform: 'test',
    selfId: 'bot',
    sid: 'test:bot',
    features: options.features ?? [],
    async sendMessage(channelId: string, content: any) {
      calls.push({ channelId, content })
      if (options.send) return options.send(channelId, content)
      return []
    },
  } as unknown as Bot
  return { bot, calls }
}

describe('owners', () => {
  it('matchesOwner handles bare userId, platform:userId, luckylillia/ntqq normalization, non-matching and missing userId', () => {
    expect(matchesOwner(['10001'], 'ntqq', '10001')).toBe(true)
    expect(matchesOwner(['10001'], 'discord', '10001')).toBe(true)

    expect(matchesOwner(['qq:20002'], 'qq', '20002')).toBe(true)
    expect(matchesOwner(['qq:20002'], 'ntqq', '20002')).toBe(false)

    // luckylillia <-> ntqq normalization in both owner list and session platform
    expect(matchesOwner(['luckylillia:30003'], 'ntqq', '30003')).toBe(true)
    expect(matchesOwner(['ntqq:30003'], 'luckylillia', '30003')).toBe(true)
    expect(matchesOwner(['luckylillia:30003'], 'luckylillia', '30003')).toBe(true)
    expect(matchesOwner(['luckylillia:30003'], 'qq', '30003')).toBe(false)

    // Non-matching and missing userId
    expect(matchesOwner(['10001', 'ntqq:20002'], 'ntqq', '99999')).toBe(false)
    expect(matchesOwner([], 'ntqq', '10001')).toBe(false)
    expect(matchesOwner(['10001'], 'ntqq', undefined)).toBe(false)
    expect(matchesOwner(['10001'], 'ntqq', '')).toBe(false)
  })

  it('Owners.list() reads live ctx.commands settings and reflects changes immediately', async () => {
    const app = await createTestApp()
    cleanups.push(() => app.dispose())

    app.commands.owners = ['ownerA']
    const owners = new Owners(app.ctx)
    expect(await owners.list()).toEqual(['ownerA'])

    app.commands.owners.push('ntqq:ownerB')
    expect(await owners.list()).toEqual(['ownerA', 'ntqq:ownerB'])
    expect(await owners.is({ platform: 'luckylillia', userId: 'ownerB' } as Session)).toBe(true)
    expect(await owners.is({ platform: 'ntqq', userId: 'stranger' } as Session)).toBe(false)
  })

  it('Owners.list() falls back to ctx.plugins.describe("builtin:commands") when live settings are absent', async () => {
    const ctx = new Context()
    const describeSpy = vi.fn(async () => ({
      schema: undefined,
      effective: { owners: ['fallback1', 42, 'luckylillia:fallback2'] },
      rev: '1',
    }))
    const mockPlugins: Partial<PluginsApi> = {
      list: () => [
        {
          id: 'entry-commands',
          name: 'builtin:commands',
          manifest: {},
          disabled: false,
          state: 'active',
          missingDeps: [],
          reloadCount: 0,
          service: { required: [], optional: [], implements: ['commands'] },
        } as PluginStatus,
      ],
      describe: describeSpy,
    }
    ctx.provide('plugins', mockPlugins)
    // Provide a commands stub without settings.current.owners so live() returns undefined
    ctx.provide('commands', {})

    const owners = new Owners(ctx)
    const first = await owners.list()
    expect(first).toEqual(['fallback1', 'luckylillia:fallback2'])
    expect(describeSpy).toHaveBeenCalledTimes(1)
    expect(describeSpy).toHaveBeenCalledWith('entry-commands')

    // Cached within REFRESH TTL
    const second = await owners.list()
    expect(second).toEqual(['fallback1', 'luckylillia:fallback2'])
    expect(describeSpy).toHaveBeenCalledTimes(1)
    expect(await owners.is({ platform: 'ntqq', userId: 'fallback2' } as Session)).toBe(true)
  })
})

describe('outbox', () => {
  it('splitText splits on newlines when >= half size and on hard boundaries otherwise', () => {
    expect(splitText('   ')).toEqual([])
    expect(splitText('  hello  ')).toEqual(['hello'])

    // Newline at index 7 (>= 10 / 2): splits cleanly on the newline
    const textWithNewline = '1234567\nabcdefgh'
    expect(splitText(textWithNewline, 10)).toEqual(['1234567', 'abcdefgh'])

    // Newline only at index 2 (< 10 / 2): falls back to hard cut at 10
    const earlyNewline = 'ab\ncdefghijklmno'
    expect(splitText(earlyNewline, 10)).toEqual(['ab\ncdefghi', 'jklmno'])

    // No newlines at all: hard boundary splits
    expect(splitText('abcdefghijklmno', 5)).toEqual(['abcde', 'fghij', 'klmno'])
  })

  it('Outbox bursts and merges messages queued while a send is in flight, and drain waits for completion', async () => {
    const firstEntered = deferred()
    const releaseFirst = deferred()
    const sentTexts: string[] = []
    let sendCount = 0

    const { bot } = makeFakeBot({
      async send(_channelId, content) {
        sendCount++
        const elem = content as h
        sentTexts.push(elem.type === 'markdown' ? elem.children.map(String).join('') : String(content))
        if (sendCount === 1) {
          firstEntered.resolve()
          await releaseFirst.promise
        }
      },
    })

    const outbox = new Outbox({ bot, channelId: 'private:1' }, 5)
    // Whitespace-only message is ignored
    await outbox.send('   ')
    expect(sendCount).toBe(0)

    const p1 = outbox.send('first')
    await firstEntered.promise

    // Queue two more while the first send is still in flight
    const p2 = outbox.send('second')
    const p3 = outbox.send('third')
    const drained = outbox.drain()

    releaseFirst.resolve()
    await Promise.all([p1, p2, p3, drained])

    expect(sentTexts).toEqual(['first', 'second\n\nthird'])
  })

  it('Outbox uses forwarded message when parts > 3 and bot supports message.forward', async () => {
    const { bot, calls } = makeFakeBot({ features: ['message.forward'] })
    const outbox = new Outbox({ bot, channelId: 'private:fwd' }, 0)

    // 4 full parts (> FORWARD_OVER = 3)
    const longText = [
      'A'.repeat(PART_LENGTH),
      'B'.repeat(PART_LENGTH),
      'C'.repeat(PART_LENGTH),
      'D'.repeat(200),
    ].join('\n')

    await outbox.send(longText)
    await outbox.drain()

    expect(calls).toHaveLength(1)
    expect(calls[0].channelId).toBe('private:fwd')
    const elem = calls[0].content as h
    expect(elem.type).toBe('message')
    expect(elem.attrs.forward).toBe(true)
    expect(elem.children).toHaveLength(4)
    expect(elem.children.every(child => child.type === 'message')).toBe(true)
  })

  it('Outbox falls back to multiple messages when message.forward is unavailable or parts <= 3', async () => {
    // Without message.forward feature -> 4 separate messages
    const noFwd = makeFakeBot({ features: [] })
    const outboxNoFwd = new Outbox({ bot: noFwd.bot, channelId: 'private:plain' }, 0)
    const fourParts = [
      'A'.repeat(PART_LENGTH),
      'B'.repeat(PART_LENGTH),
      'C'.repeat(PART_LENGTH),
      'D'.repeat(100),
    ].join('\n')
    await outboxNoFwd.send(fourParts)
    await outboxNoFwd.drain()
    expect(noFwd.calls).toHaveLength(4)
    expect(noFwd.calls.every(call => (call.content as h).type === 'markdown')).toBe(true)

    // With message.forward feature but only 3 parts (<= 3) -> 3 separate markdown messages
    const withFwd = makeFakeBot({ features: ['message.forward'] })
    const outboxThree = new Outbox({ bot: withFwd.bot, channelId: 'private:three' }, 0)
    const threeParts = [
      'X'.repeat(PART_LENGTH),
      'Y'.repeat(PART_LENGTH),
      'Z'.repeat(100),
    ].join('\n')
    await outboxThree.send(threeParts)
    await outboxThree.drain()
    expect(withFwd.calls).toHaveLength(3)
    expect(withFwd.calls.every(call => (call.content as h).type === 'markdown')).toBe(true)
  })

  it('Outbox falls back to plain text when sending markdown throws', async () => {
    const attempted: string[] = []
    const { bot } = makeFakeBot({
      async send(_channelId, content) {
        const elem = content as h
        attempted.push(elem.type)
        if (elem.type === 'markdown') throw new Error('markdown not permitted')
      },
    })
    const outbox = new Outbox({ bot, channelId: 'private:fallback' }, 0)
    await outbox.send('**hello**')
    await outbox.drain()
    expect(attempted).toEqual(['markdown', 'text'])
  })

  it('Outbox.sendRich falls back to text when rich message with buttons is rejected', async () => {
    const sent: unknown[] = []
    const { bot } = makeFakeBot({
      async send(_channelId, content) {
        sent.push(content)
        if (Array.isArray(content)) throw new Error('buttons not allowed')
      },
    })
    const outbox = new Outbox({ bot, channelId: 'private:btn' }, 0)
    await outbox.sendRich(
      [h('markdown', {}, h.text('confirm?')), h('button-group', {}, [h('button', { type: 'input', text: '/y 1' }, '同意')])],
      'confirm?\n回复 /y 1 同意',
    )
    await outbox.drain()
    expect(sent).toHaveLength(2)
    expect(Array.isArray(sent[0])).toBe(true)
    expect((sent[1] as h).type).toBe('markdown')
  })

  it('Outbox retargets subsequent messages to the new bot and channel', async () => {
    const bot1 = makeFakeBot()
    const bot2 = makeFakeBot()
    const outbox = new Outbox({ bot: bot1.bot, channelId: 'private:old' }, 0)

    await outbox.send('to old')
    await outbox.drain()

    outbox.retarget({ bot: bot2.bot, channelId: 'private:new' })
    await outbox.send('to new')
    await outbox.drain()

    expect(bot1.calls).toHaveLength(1)
    expect(bot1.calls[0].channelId).toBe('private:old')
    expect(bot2.calls).toHaveLength(1)
    expect(bot2.calls[0].channelId).toBe('private:new')
  })
})

describe('ApprovalGate', () => {
  it('ask() sends preview with short ID and instructions, omitting /y! when sessionApproval is false', async () => {
    const gate = new ApprovalGate(() => 5_000)
    const session = makeAgentSession()
    const sent: string[] = []

    const p1 = gate.ask('chat:1', session, makeApprovalRequest({
      tool: makeToolDef({ name: 'plugin_enable' }),
      text: 'Enable demo plugin',
    }), async (text) => { sent.push(text) })

    const p2 = gate.ask('chat:1', session, makeApprovalRequest({
      tool: makeToolDef({ name: 'plugin_deploy', sessionApproval: false }),
      text: 'Deploy @harness/demo',
    }), async (text) => { sent.push(text) })

    expect(sent).toHaveLength(2)
    expect(sent[0]).toContain('#1')
    expect(sent[0]).toContain('plugin_enable')
    expect(sent[0]).toContain('Enable demo plugin')
    expect(sent[0]).toContain('/y 1')
    expect(sent[0]).toContain('/n 1')
    expect(sent[0]).toContain('/y! 1')

    expect(sent[1]).toContain('#2')
    expect(sent[1]).toContain('plugin_deploy')
    expect(sent[1]).toContain('Deploy @harness/demo')
    expect(sent[1]).toContain('/y 2')
    expect(sent[1]).toContain('/n 2')
    expect(sent[1]).not.toContain('/y!')

    gate.dispose()
    await Promise.all([p1, p2])
  })

  it('decide() handles explicit ID, omitted ID (none/single/multiple), and cross-chat isolation', async () => {
    const gate = new ApprovalGate(() => 5_000)
    const sA = makeAgentSession('chat:A')
    const sB = makeAgentSession('chat:B')

    expect(gate.decide('chat:A', undefined, 'allow')).toContain('没有待确认')
    expect(gate.decide('chat:A', '99', 'allow')).toContain('没有编号为 99')

    // Single pending on chat:A -> omitted ID resolves it
    const p1 = gate.ask('chat:A', sA, makeApprovalRequest({ tool: makeToolDef({ name: 'tool_one' }) }), async () => {})
    // Cross-chat isolation: chat:B cannot approve chat:A's request by ID or omitted ID
    expect(gate.decide('chat:B', '1', 'allow', 'other')).toContain('不是当前对话的请求')
    expect(gate.decide('chat:B', undefined, 'allow', 'other')).toContain('没有待确认')
    expect(gate.pendingOf('chat:A')).toHaveLength(1)
    expect(gate.pendingOf('chat:B')).toHaveLength(0)

    const msg1 = gate.decide('chat:A', undefined, 'allow', 'ownerA')
    expect(msg1).toContain('已同意 #1')
    expect(await p1).toEqual({ allowed: true })

    // Multiple pending on chat:A -> omitted ID asks for explicit ID without settling
    const p2 = gate.ask('chat:A', sA, makeApprovalRequest({ tool: makeToolDef({ name: 'tool_two' }) }), async () => {})
    const p3 = gate.ask('chat:A', sA, makeApprovalRequest({ tool: makeToolDef({ name: 'tool_three' }) }), async () => {})
    const ambig = gate.decide('chat:A', undefined, 'allow', 'ownerA')
    expect(ambig).toContain('2 个待确认请求')
    expect(ambig).toContain('#2')
    expect(ambig).toContain('#3')
    expect(gate.pendingOf('chat:A')).toHaveLength(2)

    // Explicit ID with leading # and plain numeric ID both work
    expect(gate.decide('chat:A', '#2', 'allow', 'ownerA')).toContain('已同意 #2')
    expect(await p2).toEqual({ allowed: true })
    expect(gate.decide('chat:A', '3', 'deny', 'ownerA')).toContain('已拒绝 #3')
    expect(await p3).toEqual({ allowed: false, reason: '主人拒绝了这次操作' })

    const logs = sA.events.filter(e => e.type === 'approval')
    expect(logs.map(l => ({ id: l.id, decision: l.decision, by: l.by }))).toEqual([
      { id: '1', decision: 'allowed', by: 'ownerA' },
      { id: '2', decision: 'allowed', by: 'ownerA' },
      { id: '3', decision: 'denied', by: 'ownerA' },
    ])
  })

  it('/y! adds tool to session.allowed, but refuses sessionApproval === false and keeps pending open for /y', async () => {
    const gate = new ApprovalGate(() => 5_000)
    const session = makeAgentSession('chat:1')

    // Tool allowing sessionApproval
    const p1 = gate.ask('chat:1', session, makeApprovalRequest({
      tool: makeToolDef({ name: 'plugin_config_set', sessionApproval: true }),
    }), async () => {})
    const r1 = gate.decide('chat:1', '1', 'allow-session', 'owner1')
    expect(r1).toContain('本会话内这个工具不再询问')
    expect(await p1).toEqual({ allowed: true })
    expect(session.allowed.has('plugin_config_set')).toBe(true)

    // Tool with sessionApproval === false (plugin_deploy)
    const p2 = gate.ask('chat:1', session, makeApprovalRequest({
      tool: makeToolDef({ name: 'plugin_deploy', sessionApproval: false }),
    }), async () => {})
    const refused = gate.decide('chat:1', '2', 'allow-session', 'owner1')
    expect(refused).toContain('plugin_deploy 不能在本会话内批量放行')
    expect(refused).toContain('/y 2')
    expect(session.allowed.has('plugin_deploy')).toBe(false)
    // Still pending so /y works
    expect(gate.pendingOf('chat:1')).toEqual([{ id: '2', chat: 'chat:1', tool: 'plugin_deploy' }])

    const okMsg = gate.decide('chat:1', '2', 'allow', 'owner1')
    expect(okMsg).toContain('已同意 #2')
    expect(await p2).toEqual({ allowed: true })
    expect(gate.pendingOf('chat:1')).toHaveLength(0)
  })

  it('handles timeout, AbortSignal abort (live and pre-aborted), and dispose()', async () => {
    const gate = new ApprovalGate(() => 5_000)
    const session = makeAgentSession('chat:lifecycle')

    // Timeout
    const timeoutAnswer = await gate.ask(
      'chat:lifecycle',
      session,
      makeApprovalRequest({ tool: makeToolDef({ name: 'slow_tool' }) }),
      async () => {},
      25,
    )
    expect(timeoutAnswer.allowed).toBe(false)
    expect(timeoutAnswer.reason).toContain('超时')

    // Abort while pending
    const ac = new AbortController()
    const abortPromise = gate.ask(
      'chat:lifecycle',
      session,
      makeApprovalRequest({ tool: makeToolDef({ name: 'abort_tool' }), signal: ac.signal }),
      async () => {},
    )
    ac.abort(new Error('stopped'))
    const abortAnswer = await abortPromise
    expect(abortAnswer).toEqual({ allowed: false, reason: '已取消' })

    // Pre-aborted signal resolves immediately without calling send
    const preAborted = new AbortController()
    preAborted.abort()
    const sendSpy = vi.fn(async () => {})
    const preAnswer = await gate.ask(
      'chat:lifecycle',
      session,
      makeApprovalRequest({ tool: makeToolDef({ name: 'pre_abort_tool' }), signal: preAborted.signal }),
      sendSpy,
    )
    expect(preAnswer).toEqual({ allowed: false, reason: '已取消' })
    expect(sendSpy).not.toHaveBeenCalled()

    // dispose() cancels remaining pending requests
    const pendingPromise = gate.ask(
      'chat:lifecycle',
      session,
      makeApprovalRequest({ tool: makeToolDef({ name: 'dispose_tool' }) }),
      async () => {},
    )
    expect(gate.pendingOf()).toHaveLength(1)
    gate.dispose()
    expect(gate.pendingOf()).toHaveLength(0)
    const disposeAnswer = await pendingPromise
    expect(disposeAnswer.allowed).toBe(false)
    expect(disposeAnswer.reason).toContain('已取消')

    const logs = session.events.filter(e => e.type === 'approval')
    expect(logs.map(l => ({ tool: l.tool, decision: l.decision }))).toEqual([
      { tool: 'slow_tool', decision: 'timeout' },
      { tool: 'abort_tool', decision: 'cancelled' },
      { tool: 'pre_abort_tool', decision: 'cancelled' },
      { tool: 'dispose_tool', decision: 'cancelled' },
    ])
  })
})

describe('chat/index (registerChat)', () => {
  async function setupChatEnv(
    script: ScriptStep[] = [],
    options: { ownerOnly?: boolean; allowGroups?: boolean; queueNotice?: () => string } = {},
  ) {
    const app: TestApp = await createTestApp()
    app.commands.owners = ['owner1']

    const dir = await makeTempDir('harness-chat-env-')
    const workspace = path.join(dir, 'workspace')
    const backups = path.join(dir, 'backups')
    const pluginRoot = path.join(dir, 'plugins')
    await mkdir(workspace, { recursive: true })
    await mkdir(backups, { recursive: true })
    await mkdir(pluginRoot, { recursive: true })

    const paths: DeployPaths = { workspace, backups }
    const scripted = createScriptedAi(script)
    const daily = new DailyBudget(path.join(dir, 'daily.json'), () => 100_000)

    const mockEntries = new Map<string, PluginStatus>()
    const reloadCalls: string[] = []
    const mockPlugins: PluginsApi = {
      config: { roots: [pluginRoot] },
      list: () => [...mockEntries.values()],
      get: (id: string) => {
        const found = mockEntries.get(id)
        if (!found) throw new Error(`missing ${id}`)
        return found
      },
      dependencies: () => ({ dependencies: [], packages: [], conflicts: [] }),
      describe: async () => ({ schema: undefined, effective: {}, rev: '1', secrets: [] }),
      patchConfig: async (id: string) => mockEntries.get(id)!,
      enable: async (id: string) => {
        const cur = mockEntries.get(id)!
        const next: PluginStatus = { ...cur, disabled: false, state: 'active' }
        mockEntries.set(id, next)
        return next
      },
      disable: async (id: string) => {
        const cur = mockEntries.get(id)!
        const next: PluginStatus = { ...cur, disabled: true, state: 'disposed' }
        mockEntries.set(id, next)
        return next
      },
      scan: async () => {},
      add: async (name: string) => {
        const entry: PluginStatus = {
          id: `entry-${name}`,
          name,
          manifest: {},
          disabled: false,
          state: 'active',
          missingDeps: [],
          reloadCount: 0,
          service: { required: [], optional: [], implements: [] },
        }
        mockEntries.set(entry.id, entry)
        return entry
      },
      reload: async (id: string) => {
        reloadCalls.push(id)
        const cur = mockEntries.get(id)
        if (cur) mockEntries.set(id, { ...cur, reloadCount: cur.reloadCount + 1 })
        return { status: 'reloaded' }
      },
      withPackageMutation: async (_root, task) => task(),
    }
    app.ctx.provide('plugins', mockPlugins)

    await app.ctx.plugin(ToolService, { current: { policies: {}, outputLimit: 50_000 } })
    const tools = app.ctx.get('tools') as ToolService

    const manager = new SessionManager({
      workspace,
      model: () => 'fake/fake-model',
      maxConcurrent: () => 2,
      ai: () => scripted.ai,
      tools,
      system: () => 'system prompt',
      settings: () => ({ ai: 'fake', model: 'fake-model', maxSteps: 10, turnTokenBudget: 100_000 }),
      daily,
    })
    const approvals = new ApprovalGate(() => 10_000)

    registerChat(app.ctx, {
      manager,
      approvals,
      daily,
      dailyBudget: () => 100_000,
      paths,
      model: () => 'fake/fake-model',
      ownerOnly: () => options.ownerOnly ?? true,
      allowGroups: () => options.allowGroups ?? false,
      queueNotice: options.queueNotice,
      outboxInterval: 0,
    })

    const bot = app.bot({ platform: 'test', selfId: 'bot' })

    cleanups.push(async () => {
      approvals.dispose()
      manager.dispose()
      await manager.idle()
      await app.ctx.registry.delete(ToolService)
      await app.dispose()
    })

    return { app, bot, tools, manager, approvals, daily, paths, pluginRoot, mockEntries, reloadCalls, scripted }
  }

  it('plainText and chatKey extract plain text and build stable keys', () => {
    expect(plainText('<p>hello<br/>world</p>')).toBe('hello\nworld')
    expect(plainText('<image url="https://example.com/a.png"/>')).toBe('')
    expect(chatKey({ platform: 'ntqq', selfId: '100', channelId: 'private:42' } as Session)).toBe('ntqq:100/private:42')
  })

  it('ignores non-owner private messages, group messages, and empty messages, passing them to downstream middleware', async () => {
    const env = await setupChatEnv([{ text: 'should not be called' }])
    const downstream: string[] = []
    env.app.ctx.on('bot/message', async (session) => {
      downstream.push(`${session.userId}@${session.guildId ?? 'dm'}:${session.stripped.content}`)
    })

    // Non-owner private message
    await env.bot.receive('hello from stranger', { userId: 'stranger' })
    // Owner message in a group (guildId set)
    await env.bot.receive('hello in group', { userId: 'owner1', guildId: 'group1' })
    // Owner private message with only an unsupported non-text/non-image element
    await env.bot.receive('<face id="13"/>', { userId: 'owner1' })

    expect(downstream).toEqual([
      'stranger@dm:hello from stranger',
      'owner1@group1:hello in group',
      'owner1@dm:<face id="13"/>',
    ])
    expect(env.scripted.received).toHaveLength(0)
    expect(env.manager.all()).toHaveLength(0)
  })

  it('forwards private images (both mixed text+image and image-only) as ChatPart[] data URLs to the model', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const env = await setupChatEnv([
      { text: '看到了状态面板截图' },
      { text: '看到了纯图片' },
    ])
    vi.spyOn(env.app.ctx.http, 'fetch').mockResolvedValueOnce(
      new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } }),
    )

    await env.bot.receive('状态面板<img src="https://multimedia.nt.qq.com.cn/download?fileid=abc"/>', { userId: 'owner1' })
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('看到了状态面板截图')))

    const firstUser = env.scripted.received[0].messages.find(m => m.role === 'user')!
    expect(firstUser.content).toEqual([
      { type: 'text', text: '状态面板' },
      { type: 'image', url: `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}` },
    ])

    await env.bot.receive('<image url="data:image/png;base64,AAAA"/>', { userId: 'owner1' })
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('看到了纯图片')))

    const userMessages = env.scripted.received[1].messages.filter(m => m.role === 'user')
    expect(userMessages.at(-1)!.content).toEqual([
      { type: 'image', url: 'data:image/png;base64,AAAA' },
    ])
  })

  it('handles group messages only when allowGroups is true and the bot is @-mentioned, respecting ownerOnly', async () => {
    const env = await setupChatEnv([
      { text: 'group owner reply' },
      { text: 'group member reply' },
    ], { allowGroups: true, ownerOnly: false })

    const downstream: string[] = []
    env.app.ctx.on('bot/message', async (session) => {
      downstream.push(session.stripped.content)
    })

    // Group message without @bot -> ignored and passed downstream
    await env.bot.receive('random group chatter', { userId: 'owner1', guildId: 'g1' })
    expect(downstream).toEqual(['random group chatter'])
    expect(env.scripted.received).toHaveLength(0)

    // Group message mentioning @bot -> processed with sender prefix and marked isGroup
    await env.bot.receive('<at id="bot"/> 看看日志', { userId: 'owner1', name: '林老板', guildId: 'g1' })
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('group owner reply')))
    expect(env.manager.of('test:bot/g1')?.isGroup).toBe(true)
    const userMsg1 = env.scripted.received[0].messages.find(m => m.role === 'user')!
    expect(userMsg1.content).toBe('[林老板(owner1)] 看看日志')

    // Another member mentioning @bot in the middle of the message also works
    await env.bot.receive('麻烦 <at id="bot"/> 查一下状态', { userId: 'u2', name: '群友A', guildId: 'g1' })
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('group member reply')))
    const userMsgs2 = env.scripted.received[1].messages.filter(m => m.role === 'user')
    expect(userMsgs2.at(-1)!.content).toBe('[群友A(u2)] 麻烦  查一下状态')
  })

  it('responds to non-owner private messages when ownerOnly is false', async () => {
    const env = await setupChatEnv([{ text: 'hi stranger' }], { ownerOnly: false })
    await env.bot.receive('hello', { userId: 'stranger' })
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('hi stranger')))
    expect(env.scripted.received).toHaveLength(1)
  })

  it('supports /new, /status (model, step, todo, usage), /stop, and /rollback commands', async () => {
    const stepStarted = deferred()
    const releaseStep = deferred()
    const env = await setupChatEnv([
      {
        toolCalls: [{ id: 't1', name: 'hold_task', arguments: '{}' }],
        usage: { input: 120, output: 30 },
      },
      {
        text: 'finished task',
        usage: { input: 200, output: 50 },
      },
    ])

    env.app.ctx.tool({
      name: 'hold_task',
      description: 'Holds until released and sets progress + todo',
      parameters: Schema.object({}),
      readonly: true,
      async execute(_, { session, progress, signal }) {
        progress('working hard')
        ;(session as AgentSession).todo.push(
          { content: 'Create files', status: 'done' },
          { content: 'Run tests', status: 'in_progress' },
          { content: 'Deploy', status: 'pending' },
        )
        stepStarted.resolve()
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve()
          const onAbort = () => resolve()
          signal.addEventListener('abort', onAbort, { once: true })
          releaseStep.promise.then(() => {
            signal.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        return { content: 'task-done' }
      },
    })

    // Non-owner cannot use owner commands
    const denied = await env.bot.receive('/status', { userId: 'stranger' })
    expect(denied[0]).toContain('没有权限')

    // /status before any session
    const initialStatus = await env.bot.receive('/status', { userId: 'owner1' })
    expect(initialStatus[0]).toContain('模型：fake/fake-model')
    expect(initialStatus[0]).toContain('会话：暂无')
    expect(initialStatus[0]).toContain('今日用量：0 / 100000 token')

    // /stop when idle
    expect(await env.bot.receive('/stop', { userId: 'owner1' })).toEqual(['当前没有正在运行的任务'])

    // /new creates first session
    expect(await env.bot.receive('/new', { userId: 'owner1' })).toEqual(['已开启新会话'])
    const firstId = env.manager.of('test:bot/private:owner1')?.id
    expect(firstId).toBeTruthy()

    // Start a turn that pauses inside hold_task
    await env.bot.receive('build it', { userId: 'owner1' })
    await stepStarted.promise

    // /status while running shows step, progress, usage and todo list
    const runningStatus = await env.bot.receive('/status', { userId: 'owner1' })
    expect(runningStatus[0]).toContain('模型：fake/fake-model')
    expect(runningStatus[0]).toContain('状态：运行中（第 1 步，working hard）')
    expect(runningStatus[0]).toContain('本会话用量：输入 120 / 输出 30 token')
    expect(runningStatus[0]).toContain('今日用量：150 / 100000 token')
    expect(runningStatus[0]).toContain('[x] Create files')
    expect(runningStatus[0]).toContain('[~] Run tests')
    expect(runningStatus[0]).toContain('[ ] Deploy')

    // Release and wait for completion
    releaseStep.resolve()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('finished task')))
    await env.manager.idle()

    // /status when idle shows accumulated usage
    const idleStatus = await env.bot.receive('/status', { userId: 'owner1' })
    expect(idleStatus[0]).toContain('状态：空闲')
    expect(idleStatus[0]).toContain('本会话用量：输入 320 / 输出 80 token')

    // /new resets existing session
    expect(await env.bot.receive('/new', { userId: 'owner1' })).toEqual(['已开启新会话，之前的上下文已清空'])
    const secondId = env.manager.of('test:bot/private:owner1')?.id
    expect(secondId).toBeTruthy()
    expect(secondId).not.toBe(firstId)

    // /rollback command restores a backup and reloads the deployed plugin
    const backupDir = path.join(env.paths.backups, 'demo', '0.1.0')
    await mkdir(path.join(backupDir, 'lib'), { recursive: true })
    await writeFile(path.join(backupDir, 'package.json'), JSON.stringify({ name: '@harness/demo', version: '0.1.0', main: 'lib/index.js', llbot: {} }))
    await writeFile(path.join(backupDir, 'lib', 'index.js'), 'export const v = "0.1.0"\n')
    await writeFile(path.join(backupDir, '.backup.json'), JSON.stringify({ version: '0.1.0', time: Date.now() }))
    env.mockEntries.set('entry-demo', {
      id: 'entry-demo',
      name: '@harness/demo',
      version: '0.2.0',
      manifest: {},
      disabled: false,
      state: 'active',
      missingDeps: [],
      reloadCount: 0,
      service: { required: [], optional: [], implements: [] },
    })

    const rollbackReply = await env.bot.receive('/rollback demo', { userId: 'owner1' })
    expect(rollbackReply[0]).toContain('已回滚 @harness/demo 到 0.1.0')
    expect(rollbackReply[0]).toContain('已重载')
    expect(env.reloadCalls).toEqual(['entry-demo'])
    const restored = await readFile(path.join(env.pluginRoot, '@harness', 'demo', 'lib', 'index.js'), 'utf8')
    expect(restored).toContain('0.1.0')

    // Invalid name rejected by /rollback
    const badRollback = await env.bot.receive('/rollback BAD_NAME', { userId: 'owner1' })
    expect(badRollback[0]).toContain('插件名 BAD_NAME 不对')
  })

  it('handles /y, /n, /y! commands through chat during tool approval', async () => {
    const env = await setupChatEnv([
      { toolCalls: [{ id: 'c1', name: 'risky_op', arguments: '{"item":"first"}' }] },
      { toolCalls: [{ id: 'c2', name: 'risky_op', arguments: '{"item":"second"}' }] },
      { toolCalls: [{ id: 'c3', name: 'risky_op', arguments: '{"item":"third"}' }] },
      { text: 'all three handled' },
    ])

    const executed: string[] = []
    env.app.ctx.tool({
      name: 'risky_op',
      description: 'Requires approval',
      parameters: Schema.object({ item: Schema.string().required() }),
      policy: 'ask',
      preview: ({ item }) => `Run risky_op on ${item}`,
      async execute({ item }) {
        executed.push(item)
        return { content: `done:${item}` }
      },
    })

    await env.bot.receive('run risky ops', { userId: 'owner1' })

    // Wait for first approval prompt
    await waitFor(() => env.bot.sent.some(m => m.content.includes('需要确认 #1')))
    const statusWithPending = await env.bot.receive('/status', { userId: 'owner1' })
    expect(statusWithPending[0]).toContain('待确认：#1 risky_op')

    // Deny #1 with /n
    const denyReply = await env.bot.receive('/n 1', { userId: 'owner1' })
    expect(denyReply[0]).toContain('已拒绝 #1')

    // Wait for second approval prompt -> allow-session with /y!
    await waitFor(() => env.bot.sent.some(m => m.content.includes('需要确认 #2')))
    const allowSessionReply = await env.bot.receive('/y! 2', { userId: 'owner1' })
    expect(allowSessionReply[0]).toContain('已同意 #2')
    expect(allowSessionReply[0]).toContain('不再询问')

    // Third call should pass automatically without a #3 approval prompt
    await waitFor(() => env.bot.sent.some(m => m.content.includes('all three handled')))
    await env.manager.idle()

    expect(executed).toEqual(['second', 'third'])
    expect(env.bot.sent.some(m => m.content.includes('需要确认 #3'))).toBe(false)
  })

  it('queues interjection while a turn is running without blocking /y or /stop', async () => {
    // Part A: interjection queued while waiting on approval does not block /y
    const env = await setupChatEnv([
      { toolCalls: [{ id: 'a1', name: 'gated_tool', arguments: '{}' }] },
      { text: 'handled interjection after approval' },
    ])

    env.app.ctx.tool({
      name: 'gated_tool',
      description: 'Approval-gated tool',
      parameters: Schema.object({}),
      policy: 'ask',
      preview: () => 'Run gated_tool',
      async execute() {
        return { content: 'gated-ok' }
      },
    })

    await env.bot.receive('start gated task', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('需要确认 #1')))

    // Send follow-up interjection while paused on approval
    await env.bot.receive('also mention bananas', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已收到，会在下一步一并处理')))

    const statusDuringWait = await env.bot.receive('/status', { userId: 'owner1' })
    expect(statusDuringWait[0]).toContain('排队消息：1 条')
    expect(statusDuringWait[0]).toContain('待确认：#1 gated_tool')

    // /y still works immediately and unblocks the turn
    const approveReply = await env.bot.receive('/y 1', { userId: 'owner1' })
    expect(approveReply[0]).toContain('已同意 #1')

    await waitFor(() => env.bot.sent.some(m => m.content.includes('handled interjection after approval')))
    await env.manager.idle()

    // Second AI request should include the interjected user message
    const secondReqMessages = env.scripted.received[1].messages
    expect(secondReqMessages.at(-1)).toEqual({ role: 'user', content: 'also mention bananas' })

    // Part B: interjection while a request is in flight does not block /stop
    const reqStarted = deferred()
    env.scripted.push({
      text: 'never finishes',
      async beforeYield(_messages, options) {
        reqStarted.resolve()
        await new Promise<void>((_, reject) => {
          if (options?.signal?.aborted) return reject(new Error('aborted'))
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      },
    })

    await env.bot.receive('long running task', { userId: 'owner1' })
    await reqStarted.promise

    await env.bot.receive('queued note before stop', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已收到，会在下一步一并处理')))
    const stopReply = await env.bot.receive('/stop', { userId: 'owner1' })
    expect(stopReply).toContain('正在停止当前任务')

    await waitFor(() => env.bot.sent.some(m => m.content.includes('已停止')))
    await env.manager.idle()
    expect(env.manager.of('test:bot/private:owner1')?.queue).toEqual([])
  })

  it('supports custom queueNotice text and disabling queueNotice when empty', async () => {
    let notice = '收到，稍后一起看'
    const started = deferred()
    const release = deferred()
    const env = await setupChatEnv([
      {
        text: 'done',
        async beforeYield() {
          started.resolve()
          await release.promise
        },
      },
      { text: 'follow-up done' },
    ], { queueNotice: () => notice })

    await env.bot.receive('first task', { userId: 'owner1' })
    await started.promise

    await env.bot.receive('interject 1', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('收到，稍后一起看')))

    const countBefore = env.bot.sent.length
    notice = ''
    await env.bot.receive('interject 2', { userId: 'owner1' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(env.bot.sent.length).toBe(countBefore)

    release.resolve()
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('follow-up done')))
  })
})
