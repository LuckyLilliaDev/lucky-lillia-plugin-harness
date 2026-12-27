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
import { chatKey, plainText, registerChat, sessionKey } from '../src/chat/index.js'
import { findMarkdownImages, inspectImage, prepareMarkdownMedia } from '../src/chat/media.js'
import { Outbox, PART_LENGTH, splitText } from '../src/chat/outbox.js'
import { matchesOwner, Owners } from '../src/chat/owners.js'
import { ToolExecutor, ToolRegistry } from '../src/tools-service/index.js'
import type { ApprovalRequest } from '../src/tools-service/guard.js'
import { createSandbox } from '../src/tools/files/paths.js'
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

  it('Owners asks ctx.commands.isOwner() when the bot has it, instead of reading the list', async () => {
    const ctx = new Context()
    const isOwner = vi.fn((user: { platform: string; userId?: string }) => user.platform === 'ntqq' && user.userId === 'boss')
    // settings say otherwise: the command service's own answer wins
    ctx.provide('commands', { isOwner, settings: { current: { owners: ['stranger'] } } })
    const owners = new Owners(ctx)
    expect(await owners.is({ platform: 'ntqq', userId: 'boss' } as Session)).toBe(true)
    expect(await owners.is({ platform: 'ntqq', userId: 'stranger' } as Session)).toBe(false)
    expect(await owners.isUser('qq', 'boss')).toBe(false)
    expect(await owners.isUser('ntqq', undefined)).toBe(false)
    expect(isOwner).toHaveBeenCalledWith({ platform: 'ntqq', userId: 'boss' })
    expect(isOwner).toHaveBeenCalledTimes(3)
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
    expect(sent[0]).toContain('同意 1')
    expect(sent[0]).toContain('拒绝 1')
    expect(sent[0]).toContain('本会话放行 1')

    expect(sent[1]).toContain('#2')
    expect(sent[1]).toContain('plugin_deploy')
    expect(sent[1]).toContain('Deploy @harness/demo')
    expect(sent[1]).toContain('同意 2')
    expect(sent[1]).toContain('拒绝 2')
    expect(sent[1]).not.toContain('本会话放行')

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
    expect(refused).toContain('同意 2')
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
    options: {
      ownerOnly?: boolean
      allowGroups?: boolean
      queueNotice?: () => string
      atReplyProbability?: () => number
      proactiveReply?: () => false | { probability: number; cooldown: number; includeAt?: boolean }
      groupRateLimit?: () => false | { cooldown: number; maxReplies: number; window: number; exemptOwner: boolean }
      now?: () => number
      muteMeaningless?: () => false | { mute: boolean; duration: number; notify?: boolean; prompt?: string }
      random?: () => number
    } = {},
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

    if (!app.ctx.get('tools', false)) await app.ctx.plugin(ToolRegistry)
    const tools = new ToolExecutor(app.ctx, () => app.ctx.get('tools'), { current: { policies: {}, outputLimit: 50_000 } })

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
      atReplyProbability: options.atReplyProbability,
      proactiveReply: options.proactiveReply,
      groupRateLimit: options.groupRateLimit,
      now: options.now,
      muteMeaningless: options.muteMeaningless,
      random: options.random,
      queueNotice: options.queueNotice,
      outboxInterval: 0,
    })

    const bot = app.bot({ platform: 'test', selfId: 'bot' })

    cleanups.push(async () => {
      approvals.dispose()
      manager.dispose()
      await manager.idle()
      await app.ctx.registry.delete(ToolRegistry)
      await app.dispose()
    })

    return { app, bot, tools, manager, approvals, daily, paths, pluginRoot, mockEntries, reloadCalls, scripted }
  }

  it('plainText and chatKey extract plain text and build stable keys', () => {
    expect(plainText('<p>hello<br/>world</p>')).toBe('hello\nworld')
    expect(plainText('<image url="https://example.com/a.png"/>')).toBe('')
    // mentions keep whom they name: nickname and QQ number / openid
    expect(plainText('<at id="12345" name="张三"/> 你好')).toBe('@张三(12345) 你好')
    expect(plainText('看 <at id="OPENID_ABC"/>')).toBe('看 @OPENID_ABC')
    expect(plainText('<at name="@李四"/>')).toBe('@李四')
    expect(plainText('<at type="all"/> 开会')).toBe('@全体成员 开会')
    expect(plainText('<at id="7" name="7"/>')).toBe('@7')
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
    env.app.ctx.on('http/fetch', async () =>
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

    // Group message mentioning @bot -> processed with sender prefix and marked isGroup (isolated per user)
    // The @ of the bot only addresses it; the @ of someone else reaches the model with their name and id
    await env.bot.receive('<at id="bot"/> 看看 <at id="u3" name="小王"/> 的日志', { userId: 'owner1', name: '林老板', guildId: 'g1' })
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('group owner reply')))
    expect(env.manager.of('test:bot/g1#u:owner1')?.isGroup).toBe(true)
    const userMsg1 = env.scripted.received[0].messages.find(m => m.role === 'user')!
    expect(userMsg1.content).toBe('[林老板(owner1)] 看看 @小王(u3) 的日志')

    // Another member mentioning @bot in the middle of the message gets their own group session
    await env.bot.receive('麻烦 <at id="bot"/> 查一下状态', { userId: 'u2', name: '群友A', guildId: 'g1' })
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('group member reply')))
    expect(env.manager.of('test:bot/g1#u:u2')?.isGroup).toBe(true)
    const userMsgs2 = env.scripted.received[1].messages.filter(m => m.role === 'user')
    expect(userMsgs2).toHaveLength(1)
    expect(userMsgs2[0].content).toBe('[群友A(u2)] 麻烦  查一下状态')
  })

  it('responds to non-owner private messages when ownerOnly is false', async () => {
    const env = await setupChatEnv([{ text: 'hi stranger' }], { ownerOnly: false })
    await env.bot.receive('hello', { userId: 'stranger' })
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('hi stranger')))
    expect(env.scripted.received).toHaveLength(1)
  })

  it('registers zero slash commands and supports natural-language new-session and stop controls for owners', async () => {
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
      {
        text: 'idle stop passed to ai',
      },
    ])

    // Zero global slash commands registered
    expect(env.app.ctx.commands.list()).toEqual([])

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

    // Non-owner cannot trigger owner-only out-of-band controls
    expect(await env.bot.receive('新会话', { userId: 'stranger' })).toEqual([])

    // Explicit /stop when idle replies cleanly
    const idleSlashStop = await env.bot.receive('/stop', { userId: 'owner1' })
    expect(idleSlashStop[0]).toContain('当前没有正在运行的任务')

    // Natural "新会话" creates first session out-of-band
    const created = await env.bot.receive('新会话', { userId: 'owner1' })
    expect(created[0]).toContain('已开启新会话')
    const firstId = env.manager.of('test:bot/private:owner1')?.id
    expect(firstId).toBeTruthy()

    // Start a turn that pauses inside hold_task
    await env.bot.receive('build it', { userId: 'owner1' })
    await stepStarted.promise

    // Verify live session state directly
    const live = env.manager.of('test:bot/private:owner1')!
    expect(live.turn?.step).toBe(1)
    expect(live.turn?.status).toBe('working hard')
    expect(live.usage).toEqual({ input: 120, output: 30 })
    expect(live.todo).toHaveLength(3)

    // Release and wait for completion
    releaseStep.resolve()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('finished task')))
    await env.manager.idle()
    expect(live.usage).toEqual({ input: 320, output: 80 })

    // Natural "停止" when idle is NOT swallowed and goes to the AI normally
    await env.bot.receive('停止', { userId: 'owner1' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('idle stop passed to ai')))
    await env.manager.idle()

    // Natural "清空上下文" resets existing session
    const resetReply = await env.bot.receive('清空上下文', { userId: 'owner1' })
    expect(resetReply[0]).toContain('已开启新会话，之前的上下文已清空')
    const secondId = env.manager.of('test:bot/private:owner1')?.id
    expect(secondId).toBeTruthy()
    expect(secondId).not.toBe(firstId)
  })

  it('handles natural-language approvals (同意/拒绝/本会话放行) through chat during tool approval', async () => {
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
    expect(env.approvals.pendingOf('test:bot/private:owner1')).toEqual([{ id: '1', chat: 'test:bot/private:owner1', tool: 'risky_op' }])

    // Non-owner cannot approve or deny
    expect(await env.bot.receive('同意 1', { userId: 'stranger' })).toEqual([])
    expect(env.approvals.pendingOf('test:bot/private:owner1')).toHaveLength(1)

    // Deny #1 with natural Chinese reply
    const denyReply = await env.bot.receive('拒绝 1', { userId: 'owner1' })
    expect(denyReply[0]).toContain('已拒绝 #1')

    // Wait for second approval prompt -> allow-session with natural Chinese reply
    await waitFor(() => env.bot.sent.some(m => m.content.includes('需要确认 #2')))
    const allowSessionReply = await env.bot.receive('本会话放行 2', { userId: 'owner1' })
    expect(allowSessionReply[0]).toContain('已同意 #2')
    expect(allowSessionReply[0]).toContain('不再询问')

    // Third call should pass automatically without a #3 approval prompt
    await waitFor(() => env.bot.sent.some(m => m.content.includes('all three handled')))
    await env.manager.idle()

    expect(executed).toEqual(['second', 'third'])
    expect(env.bot.sent.some(m => m.content.includes('需要确认 #3'))).toBe(false)
  })

  it('queues interjection while a turn is running without blocking approval or emergency stop', async () => {
    // Part A: interjection queued while waiting on approval does not block approval reply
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

    expect(env.manager.of('test:bot/private:owner1')?.queue).toHaveLength(1)
    expect(env.approvals.pendingOf('test:bot/private:owner1')).toEqual([{ id: '1', chat: 'test:bot/private:owner1', tool: 'gated_tool' }])

    // Natural approval still works immediately and unblocks the turn
    const approveReply = await env.bot.receive('同意', { userId: 'owner1' })
    expect(approveReply[0]).toContain('已同意 #1')

    await waitFor(() => env.bot.sent.some(m => m.content.includes('handled interjection after approval')))
    await env.manager.idle()

    // Second AI request should include the interjected user message
    const secondReqMessages = env.scripted.received[1].messages
    expect(secondReqMessages.at(-1)).toEqual({ role: 'user', content: 'also mention bananas' })

    // Part B: interjection while a request is in flight does not block natural emergency stop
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
    const stopReply = await env.bot.receive('停止', { userId: 'owner1' })
    expect(stopReply.some(msg => msg.includes('正在停止当前任务'))).toBe(true)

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

  it('extracts quoted reply messages (inline children, images, cards, and bot.getMessage fallback)', async () => {
    const env = await setupChatEnv([
      { text: '已解析内嵌引用和图片' },
      { text: '已通过 getMessage 拉取引用' },
      { text: '已解析 event.message.quote' },
    ])

    await env.bot.receive(
      '<quote id="m1"><author name="张三"/>原消息文本 <card title="文档" desc="API 说明" url="https://example.com/api"/><img src="data:image/png;base64,QQQQ"/></quote> 帮我解析一下这条',
      { userId: 'owner1' },
    )
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已解析内嵌引用和图片')))

    const msg1 = env.scripted.received[0].messages.find(m => m.role === 'user')!
    expect(Array.isArray(msg1.content)).toBe(true)
    if (Array.isArray(msg1.content)) {
      expect(msg1.content[0]).toEqual({
        type: 'text',
        text: '[引用消息 · 张三]\n原消息文本 [卡片: 文档 | API 说明 | https://example.com/api]\n\n帮我解析一下这条',
      })
      expect(msg1.content[1]).toEqual({ type: 'image', url: 'data:image/png;base64,QQQQ' })
    }

    ;(env.bot as any).getMessage = vi.fn(async (_channelId: string, msgId: string) => ({
      id: msgId,
      content: '这是通过 getMessage 拉到的原消息',
      user: { name: '李四' },
    }))
    await env.bot.receive('<quote id="m2"/> 解释一下', { userId: 'owner1' })
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已通过 getMessage 拉取引用')))

    const userMsgs2 = env.scripted.received[1].messages.filter(m => m.role === 'user')
    expect(userMsgs2.at(-1)!.content).toBe('[引用消息 · 李四]\n这是通过 getMessage 拉到的原消息\n\n解释一下')

    await env.bot.receive('总结一下上面', {
      userId: 'owner1',
      event: {
        message: {
          content: '总结一下上面',
          quote: { id: 'm3', content: '来自 event.quote 的文本', user: { nick: '王五' } },
        },
      },
    })
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已解析 event.message.quote')))

    const userMsgs3 = env.scripted.received[2].messages.filter(m => m.role === 'user')
    expect(userMsgs3.at(-1)!.content).toBe('[引用消息 · 王五]\n来自 event.quote 的文本\n\n总结一下上面')
  })

  it('names who sent a quoted message with their id, and says so when it was the bot itself', async () => {
    const env = await setupChatEnv([{ text: 'ok1' }, { text: 'ok2' }, { text: 'ok3' }])
    const lastUser = (i: number) => env.scripted.received[i].messages.filter(m => m.role === 'user').at(-1)!.content

    await env.bot.receive('<quote id="m1"><author id="u42" name="张三"/>周五聚餐</quote> 同意', { userId: 'owner1' })
    await env.manager.idle()
    await waitFor(() => env.scripted.received.length === 1)
    expect(lastUser(0)).toBe('[引用消息 · 张三(u42)]\n周五聚餐\n\n同意')

    // the QQ official bot marks its own messages, whose id is not the platform account's
    await env.bot.receive('<quote id="m2"><author id="APPID" name="Claude" self/>我会记住的</quote> 你记得吗', { userId: 'owner1' })
    await env.manager.idle()
    await waitFor(() => env.scripted.received.length === 2)
    expect(lastUser(1)).toBe('[引用消息 · Claude(APPID) · 就是你自己发的]\n我会记住的\n\n你记得吗')

    await env.bot.receive(`<quote id="m3"><author id="${env.bot.selfId}"/>上一句</quote> 再说一遍`, { userId: 'owner1' })
    await env.manager.idle()
    await waitFor(() => env.scripted.received.length === 3)
    expect(lastUser(2)).toBe(`[引用消息 · ${env.bot.selfId} · 就是你自己发的]\n上一句\n\n再说一遍`)
  })

  it('attributes author-less quotes of bot-sent images/texts back to the bot itself via BotSentMemory, and marks truly unknown quotes clearly', async () => {
    const env = await setupChatEnv([{ text: '看到了' }, { text: '收到' }])
    const stickerBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x07,
    ])
    const dataUrl = `data:image/png;base64,${stickerBytes.toString('base64')}`

    // Simulate the bot sending a sticker/image into the group (passes through bot/before-send)
    await env.bot.sendMessage('g1', h.image(stickerBytes, 'image/png'))

    // Another user quotes that image WITHOUT any <author> element (exact QQ official bot media quote case)
    await env.bot.receive(`<quote id="REFIDX_media1"><img src="${dataUrl}"/></quote> 你为什么要发这个图`, {
      userId: 'owner1',
      channelId: 'g1',
      isDirect: true,
    })
    await env.manager.idle()
    await waitFor(() => env.scripted.received.length === 1)
    const msg0 = env.scripted.received[0].messages.filter(m => m.role === 'user').at(-1)!.content as Array<{ type: string; text?: string }>
    expect(msg0[0]?.text).toContain('就是你自己发的')
    expect(msg0[0]?.text).toContain('你为什么要发这个图')

    // Quoting an unknown message without <author> and not sent by the bot does NOT pretend it came from the speaker
    await env.bot.receive('<quote id="REFIDX_unknown">别人以前发的神秘内容</quote> 评价一下', {
      userId: 'owner1',
      channelId: 'g1',
      isDirect: true,
    })
    await env.manager.idle()
    await waitFor(() => env.scripted.received.length === 2)
    const msg1 = env.scripted.received[1].messages.filter(m => m.role === 'user').at(-1)!.content as string
    expect(msg1).toContain('[引用消息 · 原发送者未知，不一定是当前发言人]')
  })

  it('runs different users in the same group concurrently without blocking and binds each reply to its own quote target', async () => {
    const startedA = deferred()
    const releaseA = deferred()
    const env = await setupChatEnv([
      {
        text: '物理题的回答',
        async beforeYield() {
          startedA.resolve()
          await releaseA.promise
        },
      },
      { text: '群主是某某' },
    ], { allowGroups: true, ownerOnly: false })

    const sendSpy = vi.spyOn(env.bot, 'sendMessage')

    await env.bot.receive('<at id="bot"/> 物理题怎么解', {
      userId: 'userA',
      name: '群友A',
      guildId: 'g-concurrent',
      event: { message: { id: 'msg-physics', content: '<at id="bot"/> 物理题怎么解' }, referrer: 'ref-A' },
    })
    await startedA.promise

    // User B asks while User A is still generating -> runs in parallel and finishes BEFORE User A releases
    await env.bot.receive('<at id="bot"/> 本群群主是谁', {
      userId: 'userB',
      name: '群友B',
      guildId: 'g-concurrent',
      event: { message: { id: 'msg-who', content: '<at id="bot"/> 本群群主是谁' }, referrer: 'ref-B' },
    })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('群主是某某')))

    // User B was never blocked or queued behind User A
    expect(env.bot.sent.some(m => m.content.includes('已收到'))).toBe(false)
    expect(env.bot.sent.some(m => m.content.includes('物理题的回答'))).toBe(false)

    releaseA.resolve()
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('物理题的回答')))

    const calls = sendSpy.mock.calls.map(([, content, opts]) => ({
      text: String(content),
      quote: (opts as any)?.quote,
      referrer: (opts as any)?.referrer,
    }))
    const physicsCall = calls.find(c => c.text.includes('物理题的回答'))!
    const whoCall = calls.find(c => c.text.includes('群主是某某'))!

    expect(whoCall).toMatchObject({ quote: 'msg-who', referrer: 'ref-B' })
    expect(physicsCall).toMatchObject({ quote: 'msg-physics', referrer: 'ref-A' })

    // Verify sessionKey isolates group members while keeping DM keys channel-scoped
    expect(sessionKey({ platform: 'qq', selfId: '1', channelId: 'g1', userId: 'u1', isDirect: false } as Session)).toBe('qq:1/g1#u:u1')
    expect(sessionKey({ platform: 'qq', selfId: '1', channelId: 'private:u1', userId: 'u1', isDirect: true } as Session)).toBe('qq:1/private:u1')
  })

  it('keeps quote targets separate when the same user queues a follow-up in a group', async () => {
    const started1 = deferred()
    const release1 = deferred()
    const env = await setupChatEnv([
      {
        text: '第一个问题的回答',
        async beforeYield() {
          started1.resolve()
          await release1.promise
        },
      },
      { text: '追问的回答' },
    ], { allowGroups: true, ownerOnly: false })

    const sendSpy = vi.spyOn(env.bot, 'sendMessage')

    await env.bot.receive('<at id="bot"/> 第一个问题', {
      userId: 'userA',
      name: '群友A',
      guildId: 'g-same-user',
      event: { message: { id: 'msg-1', content: '<at id="bot"/> 第一个问题' }, referrer: 'ref-1' },
    })
    await started1.promise

    await env.bot.receive('<at id="bot"/> 顺便再问一个', {
      userId: 'userA',
      name: '群友A',
      guildId: 'g-same-user',
      event: { message: { id: 'msg-2', content: '<at id="bot"/> 顺便再问一个' }, referrer: 'ref-2' },
    })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已收到，会在下一步一并处理')))

    release1.resolve()
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('追问的回答')))

    const calls = sendSpy.mock.calls.map(([, content, opts]) => ({
      text: String(content),
      quote: (opts as any)?.quote,
      referrer: (opts as any)?.referrer,
    }))
    expect(calls.find(c => c.text.includes('已收到'))).toMatchObject({ quote: 'msg-2', referrer: 'ref-2' })
    expect(calls.find(c => c.text.includes('第一个问题的回答'))).toMatchObject({ quote: 'msg-1', referrer: 'ref-1' })
    expect(calls.find(c => c.text.includes('追问的回答'))).toMatchObject({ quote: 'msg-2', referrer: 'ref-2' })
  })

  it('parses member roles from group messages and includes them in sender tags and ambient context', async () => {
    const env = await setupChatEnv([
      { text: '收到群主指令' },
      { text: '管理员你好' },
      { text: '普通群友你好' },
    ], { allowGroups: true, ownerOnly: false })

    // Group owner (also bot owner)
    await env.bot.receive('<at id="bot"/> 看看情况', {
      userId: 'owner1',
      name: '林老板',
      guildId: 'g-roles',
      event: { member: { roles: [{ id: 'owner', name: 'owner' }] } },
    })
    await env.manager.idle()
    expect(env.scripted.received[0].messages.find(m => m.role === 'user')!.content)
      .toBe('[林老板(owner1) · 机器人主人·群主] 看看情况')

    // Group admin (via raw _data.author.member_role fallback)
    await env.bot.receive('<at id="bot"/> 查下状态', {
      userId: 'u-admin',
      name: '管理A',
      guildId: 'g-roles',
      event: { _data: { author: { member_role: 'admin' } } },
    })
    await env.manager.idle()
    expect(env.scripted.received[1].messages.find(m => m.role === 'user')!.content)
      .toBe('[管理A(u-admin) · 管理员] 查下状态')

    // Regular group member
    await env.bot.receive('<at id="bot"/> 禁言别人', {
      userId: 'u-mem',
      name: '普通群友',
      guildId: 'g-roles',
      event: { member: { roles: [{ id: 'member', name: 'member' }] } },
    })
    await env.manager.idle()
    expect(env.scripted.received[2].messages.find(m => m.role === 'user')!.content)
      .toBe('[普通群友(u-mem) · 群成员] 禁言别人')
  })

  it('proactively replies in groups without @ according to probability, cooldown, and never triggers meaningless mute', async () => {
    const rolls = [0.9, 0.05, 0.01]
    let idx = 0
    const env = await setupChatEnv([
      { text: '哈哈我也觉得' },
    ], {
      allowGroups: true,
      ownerOnly: false,
      proactiveReply: () => ({ probability: 0.2, cooldown: 60_000 }),
      muteMeaningless: () => ({ mute: true, duration: 60_000, notify: true }),
      random: () => rolls[idx++] ?? 0.99,
    })

    // 1. Slash command never triggers proactive reply
    await env.bot.receive('/help', { userId: 'u1', guildId: 'g-pro' })
    expect(env.scripted.received).toHaveLength(0)

    // 2. Roll 0.9 >= 0.2 -> skipped
    await env.bot.receive('今天天气真不错', { userId: 'u1', guildId: 'g-pro' })
    expect(env.scripted.received).toHaveLength(0)

    // 3. Roll 0.05 < 0.2 -> triggers proactive reply even on casual chat, without meaningless mute
    await env.bot.receive('你好', { userId: 'u1', name: '群友1', guildId: 'g-pro' })
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('哈哈我也觉得')))
    expect(env.bot.sent.some(m => m.content.includes('无意义'))).toBe(false)
    const promptMsg = env.scripted.received[0].messages.find(m => m.role === 'user')!.content as string
    expect(promptMsg).toContain('[群聊主动发言')
    expect(promptMsg).toContain('你好')

    // 4. Immediately sending another message in the same group is blocked by 60s cooldown
    await env.bot.receive('再说一句', { userId: 'u2', guildId: 'g-pro' })
    await env.manager.idle()
    expect(env.scripted.received).toHaveLength(1)
  })

  it('applies independent atReplyProbability to group @bot mentions even when proactiveReply is off while preserving owner controls', async () => {
    const rolls = [0.85, 0.1]
    let idx = 0
    const env = await setupChatEnv([
      { text: '随机回你一句' },
    ], {
      allowGroups: true,
      ownerOnly: false,
      atReplyProbability: () => 0.25,
      proactiveReply: () => false,
      random: () => rolls[idx++] ?? 0.99,
    })

    // 1. Roll 0.85 >= 0.25 -> @bot mention is skipped even with proactiveReply disabled
    await env.bot.receive('<at id="bot"/> 叫你一下', { userId: 'u1', guildId: 'g-at' })
    expect(env.scripted.received).toHaveLength(0)

    // 2. Non-@ message is ignored because proactiveReply is false
    await env.bot.receive('普通群聊消息', { userId: 'u1', guildId: 'g-at' })
    expect(env.scripted.received).toHaveLength(0)

    // 3. Owner control command (`@bot /new`) still works regardless of atReplyProbability
    await env.bot.receive('<at id="bot"/> /new', { userId: 'owner1', guildId: 'g-at' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已开启新会话')))
    expect(env.scripted.received).toHaveLength(0)

    // 4. Roll 0.1 < 0.25 -> @bot mention triggers normally (without the "对方并未 @ 你" proactive prefix)
    await env.bot.receive('<at id="bot"/> 这次回我吗', { userId: 'u1', name: '群友1', guildId: 'g-at' })
    await env.manager.idle()
    await waitFor(() => env.bot.sent.some(m => m.content.includes('随机回你一句')))
    const promptMsg = env.scripted.received[0].messages.find(m => m.role === 'user')!.content as string
    expect(promptMsg).not.toContain('对方并未 @ 你')
    expect(promptMsg).toContain('这次回我吗')
  })

  it('enforces global groupRateLimit across both passive @bot and proactive replies, with window expiry and owner exemption', async () => {
    let clock = 1_000_000
    const env = await setupChatEnv([
      { text: '第1次被动回复' },
      { text: '第2次主动回复' },
      { text: '主人豁免回复' },
      { text: '窗口过期后回复' },
    ], {
      allowGroups: true,
      ownerOnly: false,
      proactiveReply: () => ({ probability: 1, cooldown: 0 }),
      groupRateLimit: () => ({ cooldown: 0, maxReplies: 2, window: 60_000, exemptOwner: true }),
      now: () => clock,
      random: () => 0.01,
    })

    // 1. Passive @bot reply (count = 1/2)
    await env.bot.receive('<at id="bot"/> 问题一', { userId: 'u1', guildId: 'g-rl' })
    await env.manager.idle()
    expect(env.scripted.received).toHaveLength(1)

    // 2. Proactive non-@ reply shares the same group quota (count = 2/2)
    clock += 1000
    await env.bot.receive('随便聊聊', { userId: 'u2', guildId: 'g-rl' })
    await env.manager.idle()
    expect(env.scripted.received).toHaveLength(2)

    // 3. Both passive @bot and proactive non-@ from regular members are now blocked by maxReplies=2
    clock += 1000
    await env.bot.receive('<at id="bot"/> 问题二应该被限频', { userId: 'u1', guildId: 'g-rl' })
    await env.bot.receive('非@也应该被限频', { userId: 'u3', guildId: 'g-rl' })
    await env.manager.idle()
    expect(env.scripted.received).toHaveLength(2)

    // 4. Owner bypasses when exemptOwner=true
    clock += 1000
    await env.bot.receive('<at id="bot"/> 主人不受限', { userId: 'owner1', guildId: 'g-rl' })
    await env.manager.idle()
    expect(env.scripted.received).toHaveLength(3)

    // 5. After sliding window passes (60s), regular member passive @bot works again
    clock += 65_000
    await env.bot.receive('<at id="bot"/> 冷却窗口已过', { userId: 'u1', guildId: 'g-rl' })
    await env.manager.idle()
    expect(env.scripted.received).toHaveLength(4)
  })

  it('enforces groupRateLimit cooldown on passive @bot and still allows owner control commands when exemptOwner is false', async () => {
    let clock = 2_000_000
    const env = await setupChatEnv([
      { text: '首条回复' },
      { text: '间隔后回复' },
    ], {
      allowGroups: true,
      ownerOnly: false,
      groupRateLimit: () => ({ cooldown: 30_000, maxReplies: 0, window: 600_000, exemptOwner: false }),
      now: () => clock,
    })

    // 1. First @bot reply succeeds
    await env.bot.receive('<at id="bot"/> 第一条', { userId: 'owner1', guildId: 'g-cd' })
    await env.manager.idle()
    expect(env.scripted.received).toHaveLength(1)

    // 2. Second @bot within 30s cooldown is blocked even for owner when exemptOwner=false
    clock += 10_000
    await env.bot.receive('<at id="bot"/> 间隔不够', { userId: 'owner1', guildId: 'g-cd' })
    await env.manager.idle()
    expect(env.scripted.received).toHaveLength(1)

    // 3. Owner control command (`/new`) is never blocked by rate limit
    await env.bot.receive('<at id="bot"/> /new', { userId: 'owner1', guildId: 'g-cd' })
    await waitFor(() => env.bot.sent.some(m => m.content.includes('已开启新会话')))
    expect(env.scripted.received).toHaveLength(1)

    // 4. After 30s cooldown elapses, @bot works again
    clock += 25_000
    await env.bot.receive('<at id="bot"/> 间隔到了', { userId: 'u1', guildId: 'g-cd' })
    await env.manager.idle()
    expect(env.scripted.received).toHaveLength(2)
  })
})

describe('chat/media (Markdown rich text + image replies)', () => {
  function makePng(width: number, height: number): Buffer {
    const buf = Buffer.alloc(32)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
    buf.writeUInt32BE(13, 8)
    buf.write('IHDR', 12, 'ascii')
    buf.writeUInt32BE(width, 16)
    buf.writeUInt32BE(height, 20)
    return buf
  }

  it('inspectImage reads PNG/GIF dimensions and findMarkdownImages skips fenced and inline code', () => {
    expect(inspectImage(makePng(640, 480))).toEqual({ mime: 'image/png', width: 640, height: 480 })
    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x01, 0xf0, 0x00, 0x00, 0x00])
    expect(inspectImage(gif)).toEqual({ mime: 'image/gif', width: 288, height: 240 })

    const md = [
      '看这张图：![截图](shots/a.png)',
      '行内示例 `![ignore](inline.png)`',
      '```md',
      '![ignore-block](block.png)',
      '```',
      '还有远程图 ![远程](https://example.com/b.jpg)',
    ].join('\n')
    expect(findMarkdownImages(md).map(m => ({ alt: m.alt, target: m.target }))).toEqual([
      { alt: '截图', target: 'shots/a.png' },
      { alt: '远程', target: 'https://example.com/b.jpg' },
    ])
  })

  it('uploads workspace images to QQ official media API with #Wpx #Hpx and cleans up after send', async () => {
    const app = await createTestApp()
    cleanups.push(() => app.dispose())
    const dir = await makeTempDir('harness-media-qq-')
    const workspace = path.join(dir, 'workspace')
    const sandbox = await createSandbox(workspace)
    await mkdir(path.join(workspace, 'shots'), { recursive: true })
    const png = makePng(320, 200)
    await writeFile(path.join(workspace, 'shots', 'preview.png'), png)

    const deleted: string[] = []
    const qqBot = {
      platform: 'qq',
      selfId: '1905402647',
      sid: 'qq:1905402647',
      status: 1,
      features: ['message.markdown'],
      internal: {
        prepareMediaImage: vi.fn(async () => ({ upload_id: 'up-1', presigned_url: 'https://upload.qq.test/put' })),
        completeMediaImage: vi.fn(async () => ({ image_id: 'img-1', url: 'qqbot-media://image/v1/abc123' })),
        deleteMediaImage: vi.fn(async (id: string) => { deleted.push(id) }),
      },
      sendMessage: vi.fn(async () => []),
    } as unknown as Bot

    app.ctx.on('http/fetch', async () =>
      new Response('', { status: 200 }),
    )

    const outbox = new Outbox({ bot: qqBot, channelId: 'private:u1' }, 0, undefined, { ctx: app.ctx, sandbox })
    await outbox.send('渲染完成：\n![效果预览](shots/preview.png)\n越界图忽略：![bad](../outside.png)')
    await outbox.drain()

    expect(qqBot.sendMessage).toHaveBeenCalledTimes(1)
    const sentElem = (qqBot.sendMessage as any).mock.calls[0][1] as h
    expect(sentElem.type).toBe('markdown')
    const sentMd = sentElem.children.map(c => c.attrs.content).join('')
    expect(sentMd).toContain('![效果预览 #320px #200px](qqbot-media://image/v1/abc123)')
    expect(sentMd).toContain('![bad](../outside.png)')
    expect(deleted).toEqual(['img-1'])
  })

  it('converts local images to data URLs on non-QQ bots and falls back to [text, h.image] if markdown send throws', async () => {
    const app = await createTestApp()
    cleanups.push(() => app.dispose())
    const dir = await makeTempDir('harness-media-plain-')
    const workspace = path.join(dir, 'workspace')
    const sandbox = await createSandbox(workspace)
    const png = makePng(64, 64)
    await writeFile(path.join(workspace, 'card.png'), png)

    const calls: unknown[] = []
    const { bot } = makeFakeBot({
      async send(_channelId, content) {
        calls.push(content)
        if (!Array.isArray(content) && (content as h).type === 'markdown') {
          throw new Error('markdown rejected')
        }
      },
    })

    const prepared = await prepareMarkdownMedia('结果：\n![卡片](card.png)', bot, { ctx: app.ctx, sandbox })
    expect(prepared.markdown).toContain(`data:image/png;base64,${png.toString('base64')}`)

    const outbox = new Outbox({ bot, channelId: 'private:u2' }, 0, undefined, { ctx: app.ctx, sandbox })
    await outbox.send('结果：\n![卡片](card.png)')
    await outbox.drain()

    expect(calls).toHaveLength(2)
    expect((calls[0] as h).type).toBe('markdown')
    expect(Array.isArray(calls[1])).toBe(true)
    const fallbackParts = calls[1] as h[]
    expect(fallbackParts.some(el => el.type === 'text' && String(el.attrs.content).includes('结果'))).toBe(true)
    expect(fallbackParts.some(el => el.type === 'img' || el.type === 'image')).toBe(true)
  })

  it('rasterizes SVG via optional puppeteer, drops SVG safely without puppeteer, rewrites @ mentions (blocking @all), and passes quote reply option', async () => {
    const app = await createTestApp()
    cleanups.push(() => app.dispose())
    const svgBase64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"></svg>').toString('base64')
    const svgDataUrl = `data:image/svg+xml;base64,${svgBase64}`

    const qqCalls: Array<{ content: unknown; options: unknown }> = []
    const qqBot = {
      platform: 'qq',
      selfId: '1905402647',
      sid: 'qq:1905402647',
      status: 1,
      features: ['message.markdown'],
      internal: {
        prepareMediaImage: vi.fn(async () => ({ upload_id: 'up-svg', presigned_url: 'https://upload.qq.test/svg' })),
        completeMediaImage: vi.fn(async () => ({ image_id: 'img-svg', url: 'qqbot-media://image/v1/svgpng' })),
        deleteMediaImage: vi.fn(async () => {}),
      },
      sendMessage: vi.fn(async (_ch: string, content: unknown, options: unknown) => {
        qqCalls.push({ content, options })
        return []
      }),
    } as unknown as Bot

    // 1. Without puppeteer: SVG is safely replaced with a text notice, <@!openid> becomes <qqbot-at-user>, <@all> is blocked, quote is sent
    const outboxNoPup = new Outbox({ bot: qqBot, channelId: 'g1', messageId: 'msg-42' }, 0, undefined, { ctx: app.ctx })
    await outboxNoPup.send('<@!81B214F44F2AA66B> 你好 <@all>\n![架构图](' + svgDataUrl + ')')
    await outboxNoPup.drain()

    expect(qqCalls).toHaveLength(1)
    expect(qqCalls[0].options).toEqual({ quote: 'msg-42' })
    const md1 = (qqCalls[0].content as h).children.map(c => c.attrs.content).join('')
    expect(md1).toContain('<qqbot-at-user id="81B214F44F2AA66B" />')
    expect(md1).not.toContain('qqbot-at-everyone')
    expect(md1).toContain('SVG 格式暂不支持直接发送')

    // 2. With puppeteer available: SVG is automatically rasterized to PNG and uploaded to QQ media API
    const png = makePng(200, 120)
    app.ctx.provide('puppeteer' as never, {
      renderHtml: vi.fn(async () => ({ buffer: png, width: 200, height: 120 })),
    })
    app.ctx.on('http/fetch', async () => new Response('', { status: 200 }))

    const outboxWithPup = new Outbox({ bot: qqBot, channelId: 'g1', messageId: 'msg-43' }, 0, undefined, { ctx: app.ctx })
    await outboxWithPup.send('流程图如下：\n![流程图](' + svgDataUrl + ')')
    await outboxWithPup.drain()

    expect(qqCalls).toHaveLength(2)
    expect(qqCalls[1].options).toEqual({ quote: 'msg-43' })
    const md2 = (qqCalls[1].content as h).children.map(c => c.attrs.content).join('')
    expect(md2).toContain('![流程图 #200px #120px](qqbot-media://image/v1/svgpng)')
  })

  it('automatically sends standalone single images and animated GIFs as native h.image() messages', async () => {
    const app = await createTestApp()
    cleanups.push(() => app.dispose())
    const root = await mkdtemp(path.join(os.tmpdir(), 'harness-native-img-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const workspace = await realpath(root)
    await mkdir(path.join(workspace, 'draw'), { recursive: true })
    await writeFile(path.join(workspace, 'draw', 'solo.png'), makePng(160, 120))
    // Minimal GIF89a header (16x16)
    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0x00, 0x10, 0x00, 0x00, 0x00, 0x00])
    await writeFile(path.join(workspace, 'draw', 'anim.gif'), gif)
    const sandbox = { workspace, readable: [], readonly: [] }

    const calls: Array<{ content: h.Fragment; options?: unknown }> = []
    const qqBot = {
      platform: 'qq',
      selfId: '1905402647',
      sid: 'qq:1905402647',
      status: 1,
      features: ['message.markdown'] as const,
      internal: {
        prepareMediaImage: vi.fn(),
        completeMediaImage: vi.fn(),
        deleteMediaImage: vi.fn(),
      },
      sendMessage: vi.fn(async (_ch: string, content: h.Fragment, options?: unknown) => {
        calls.push({ content, options })
        return []
      }),
    } as unknown as Bot

    const outbox = new Outbox({ bot: qqBot, channelId: 'g1' }, 0, undefined, { ctx: app.ctx, sandbox })

    // 1. Standalone PNG -> native h.image() directly, zero QQ Markdown media API call
    await outbox.send('![单图](draw/solo.png)', { messageId: 'm-solo', referrer: 'ref-solo' })
    // 2. Text + GIF -> text as Markdown + GIF as separate native h.image(image/gif) keeping animation
    await outbox.send('做好啦：\n![动图](draw/anim.gif)', { messageId: 'm-gif', referrer: 'ref-gif' })
    await outbox.drain()

    expect((qqBot.internal as any).prepareMediaImage).not.toHaveBeenCalled()
    expect(calls).toHaveLength(3)
    expect((calls[0].content as h).type).toBe('img')
    expect((calls[0].content as h).attrs.src).toContain('data:image/png;base64,')
    expect(calls[0].options).toEqual({ quote: 'm-solo', referrer: 'ref-solo' })

    expect((calls[1].content as h).type).toBe('markdown')
    expect(calls[1].options).toEqual({ quote: 'm-gif', referrer: 'ref-gif' })

    expect((calls[2].content as h).type).toBe('img')
    expect((calls[2].content as h).attrs.src).toContain('data:image/gif;base64,')
    expect(calls[2].options).toEqual({ referrer: 'ref-gif' })
  })
})
