import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context, Schema } from '@luckylillia-dev/plugin-sdk'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  AiProvider,
  ChatMessage,
  ChatOptions,
  ChatPart,
  ChatResult,
  StreamChunk,
  ToolCall,
} from '../src/ai.js'
import { DailyBudget } from '../src/agent/budget.js'
import {
  compactSession,
  DEFAULT_COMPACT_AT,
  DEFAULT_CONTEXT_WINDOW,
  findSplitIndex,
  renderForSummary,
} from '../src/agent/compact.js'
import { SessionManager, SessionStore, type ChatBinding } from '../src/agent/index.js'
import type { LoopSettings } from '../src/agent/loop.js'
import { AgentSession, messagesOf, type SessionEvent } from '../src/agent/session.js'
import { ToolExecutor, ToolRegistry } from '../src/tools-service/index.js'

interface RecordedRequest {
  messages: ChatMessage[]
  options?: ChatOptions
}

type ScriptEntry =
  | { kind: 'chunks'; chunks: StreamChunk[]; beforeYield?: (messages: ChatMessage[], options?: ChatOptions) => Promise<void> }
  | { kind: 'error'; error: Error; beforeThrow?: (messages: ChatMessage[], options?: ChatOptions) => Promise<void> }

function answerStep(
  spec: {
    text?: string
    reasoning?: string
    toolCalls?: ToolCall[]
    usage?: { input: number; output: number }
  },
  beforeYield?: (messages: ChatMessage[], options?: ChatOptions) => Promise<void>,
): ScriptEntry {
  const chunks: StreamChunk[] = []
  if (spec.reasoning) chunks.push({ type: 'reasoning', text: spec.reasoning })
  if (spec.text) chunks.push({ type: 'text', text: spec.text })
  for (const call of spec.toolCalls ?? []) chunks.push({ type: 'tool-call', call })
  const result: ChatResult = {
    text: spec.text ?? '',
    ai: 'fake',
    model: 'fake-model',
    ...(spec.reasoning ? { reasoning: spec.reasoning } : {}),
    ...(spec.toolCalls?.length ? { toolCalls: spec.toolCalls } : {}),
    ...(spec.usage ? { usage: spec.usage } : {}),
    finishReason: spec.toolCalls?.length ? 'tool_calls' : 'stop',
    raw: {},
  }
  chunks.push({ type: 'done', result })
  return { kind: 'chunks', chunks, beforeYield }
}

function errorStep(
  error: Error,
  beforeThrow?: (messages: ChatMessage[], options?: ChatOptions) => Promise<void>,
): ScriptEntry {
  return { kind: 'error', error, beforeThrow }
}

function createFakeAi(script: ScriptEntry[]) {
  const queue = [...script]
  const received: RecordedRequest[] = []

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
      const next = queue.shift()
      if (!next) throw new Error('Fake AiProvider script exhausted')
      if (next.kind === 'error') {
        if (next.beforeThrow) await next.beforeThrow(messages, options)
        throw next.error
      }
      if (next.beforeYield) await next.beforeYield(messages, options)
      for (const chunk of next.chunks) {
        if (options?.signal?.aborted) throw new Error('aborted')
        yield chunk
      }
    },
    async request() {
      throw new Error('request() not expected')
    },
  }

  return { ai, received, push: (...entries: ScriptEntry[]) => queue.push(...entries) }
}

const dummyBinding: ChatBinding = {
  async send() {},
  async approve() {
    return { allowed: true }
  },
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

async function createEnv(loop?: Partial<LoopSettings>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'harness-compact-test-'))
  const ctx = new Context()
  await ctx.plugin(ToolRegistry)
  const tools = new ToolExecutor(ctx, () => ctx.get('tools'), { current: { policies: {}, outputLimit: 100_000 } })
  const settings: LoopSettings = {
    ai: 'fake',
    model: 'fake-model',
    maxSteps: 10,
    turnTokenBudget: 0,
    ...loop,
  }
  const daily = new DailyBudget(undefined, () => 0)
  const managers: SessionManager[] = []

  const makeManager = (ai: AiProvider, extra?: { store?: SessionStore; daily?: DailyBudget; system?: () => string }) => {
    const manager = new SessionManager({
      workspace: dir,
      model: () => settings.model ?? 'fake-model',
      maxConcurrent: () => 4,
      ai: () => ai,
      tools,
      system: extra?.system ?? (() => 'sys'),
      settings: () => settings,
      daily: extra?.daily ?? daily,
      store: extra?.store,
      sleep: async () => {},
    })
    managers.push(manager)
    return manager
  }

  cleanups.push(async () => {
    for (const m of managers) {
      m.dispose()
      await m.idle()
    }
    await ctx.registry.delete(ToolRegistry)
    await rm(dir, { recursive: true, force: true })
  })

  return { dir, ctx, tools, settings, daily, binding: dummyBinding, makeManager }
}

describe('messagesOf() with compaction', () => {
  it('keeps append-only verbatim messages (including old images) when no compaction event exists', () => {
    const img1: ChatPart = { type: 'image', url: 'data:image/png;base64,OLD1' }
    const img2: ChatPart = { type: 'image', url: 'data:image/png;base64,NEW2' }
    const events: SessionEvent[] = [
      { type: 'session/start', id: 's1', chat: 'c', model: 'm', time: 1 },
      { type: 'user', content: [{ type: 'text', text: 'turn 1' }, img1], time: 2 },
      { type: 'assistant', content: 'reply 1', reasoning: 'think 1', time: 3 },
      { type: 'user', content: [{ type: 'text', text: 'turn 2' }, img2], time: 4 },
    ]

    const msgs = messagesOf(events)
    expect(msgs).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'turn 1' }, img1] },
      { role: 'assistant', content: 'reply 1', reasoning: 'think 1' },
      { role: 'user', content: [{ type: 'text', text: 'turn 2' }, img2] },
    ])
  })

  it('rebuilds history from summary + tail starting at upTo for a single compaction', () => {
    const events: SessionEvent[] = [
      { type: 'session/start', id: 's1', chat: 'c', model: 'm', time: 1 },
      { type: 'user', content: 'turn 1', time: 2 },
      { type: 'assistant', content: 'reply 1', time: 3 },
      { type: 'user', content: 'turn 2', time: 4 },
      { type: 'assistant', content: 'reply 2', time: 5 },
      { type: 'compaction', summary: '已讨论 turn 1 的需求', upTo: 3, time: 6 },
      { type: 'user', content: 'turn 3', time: 7 },
    ]

    const msgs = messagesOf(events)
    expect(msgs).toEqual([
      { role: 'user', content: '[较早对话的摘要]\n已讨论 turn 1 的需求' },
      { role: 'user', content: 'turn 2' },
      { role: 'assistant', content: 'reply 2' },
      { role: 'user', content: 'turn 3' },
    ])
  })

  it('uses only the latest compaction event when chained compactions exist and guards out-of-range upTo', () => {
    const events: SessionEvent[] = [
      { type: 'session/start', id: 's1', chat: 'c', model: 'm', time: 1 },
      { type: 'user', content: 'turn 1', time: 2 },
      { type: 'assistant', content: 'reply 1', time: 3 },
      { type: 'user', content: 'turn 2', time: 4 },
      { type: 'assistant', content: 'reply 2', time: 5 },
      { type: 'compaction', summary: '第一版摘要', upTo: 3, time: 6 },
      { type: 'user', content: 'turn 3', time: 7 },
      { type: 'assistant', content: 'reply 3', time: 8 },
      { type: 'user', content: 'turn 4', time: 9 },
      { type: 'compaction', summary: '第二版合并摘要', upTo: 6, time: 10 },
      { type: 'assistant', content: 'reply 4', time: 11 },
    ]

    const msgs = messagesOf(events)
    expect(msgs).toEqual([
      { role: 'user', content: '[较早对话的摘要]\n第二版合并摘要' },
      { role: 'user', content: 'turn 3' },
      { role: 'assistant', content: 'reply 3' },
      { role: 'user', content: 'turn 4' },
      { role: 'assistant', content: 'reply 4' },
    ])

    // Guard against upTo exceeding events.length
    const clamped = messagesOf([
      { type: 'user', content: 'u1', time: 1 },
      { type: 'compaction', summary: 'all summarized', upTo: 999, time: 2 },
    ])
    expect(clamped).toEqual([
      { role: 'user', content: '[较早对话的摘要]\nall summarized' },
    ])
  })

  it('strips old images after compaction while preserving images in the latest user message and following tool messages', () => {
    const oldUserParts: ChatPart[] = [
      { type: 'text', text: 'earlier screenshot' },
      { type: 'image', url: 'data:image/png;base64,OLD_USER_IMG' },
    ]
    const oldToolParts: ChatPart[] = [
      { type: 'text', text: 'earlier tool output' },
      { type: 'image', data: new Uint8Array([1, 2, 3]), mime: 'image/png' },
    ]
    const latestUserParts: ChatPart[] = [
      { type: 'text', text: 'latest screenshot' },
      { type: 'image', url: 'data:image/png;base64,LATEST_USER_IMG' },
    ]
    const latestToolParts: ChatPart[] = [
      { type: 'text', text: 'latest tool output' },
      { type: 'image', url: 'data:image/png;base64,LATEST_TOOL_IMG' },
    ]

    const events: SessionEvent[] = [
      { type: 'session/start', id: 's1', chat: 'c', model: 'm', time: 1 },
      { type: 'user', content: 'very old', time: 2 },
      { type: 'assistant', content: 'very old reply', time: 3 },
      { type: 'user', content: oldUserParts, time: 4 },
      {
        type: 'assistant',
        content: '',
        toolCalls: [{ id: 'c1', name: 'read', arguments: '{"path":"a.png"}' }],
        time: 5,
      },
      { type: 'tool', toolCallId: 'c1', name: 'read', content: oldToolParts, isError: false, time: 6 },
      { type: 'assistant', content: 'saw old image', time: 7 },
      { type: 'user', content: latestUserParts, time: 8 },
      {
        type: 'assistant',
        content: '',
        toolCalls: [{ id: 'c2', name: 'read', arguments: '{"path":"b.png"}' }],
        time: 9,
      },
      { type: 'tool', toolCallId: 'c2', name: 'read', content: latestToolParts, isError: false, time: 10 },
      { type: 'compaction', summary: '摘要', upTo: 3, time: 11 },
    ]

    const msgs = messagesOf(events)
    // msgs[0]: summary
    // msgs[1]: oldUser (image stripped)
    // msgs[2]: assistant c1
    // msgs[3]: oldTool (image stripped)
    // msgs[4]: assistant reply
    // msgs[5]: latestUser (image KEPT)
    // msgs[6]: assistant c2
    // msgs[7]: latestTool (image KEPT)
    expect(msgs).toHaveLength(8)
    expect(msgs[1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'earlier screenshot' },
        { type: 'text', text: '[较早的图片已省略]' },
      ],
    })
    expect(msgs[3]).toEqual({
      role: 'tool',
      toolCallId: 'c1',
      name: 'read',
      content: [
        { type: 'text', text: 'earlier tool output' },
        { type: 'text', text: '[较早的图片已省略]' },
      ],
    })
    expect(msgs[5]).toEqual({ role: 'user', content: latestUserParts })
    expect(msgs[7]).toEqual({ role: 'tool', toolCallId: 'c2', name: 'read', content: latestToolParts })

    // Original event arrays must not be mutated
    expect(oldUserParts[1].type).toBe('image')
    expect(oldToolParts[1].type).toBe('image')
  })
})

describe('findSplitIndex() and renderForSummary()', () => {
  it('exports expected default constants', () => {
    expect(DEFAULT_CONTEXT_WINDOW).toBe(128_000)
    expect(DEFAULT_COMPACT_AT).toBe(0.8)
  })

  it('returns undefined when fewer than 2 user turns or fewer than 2 conversation events to summarize', () => {
    expect(findSplitIndex([])).toBeUndefined()
    expect(findSplitIndex([
      { type: 'session/start', id: 's1', chat: 'c', model: 'm', time: 1 },
      { type: 'user', content: 'only one turn', time: 2 },
      { type: 'assistant', content: 'reply', time: 3 },
    ])).toBeUndefined()

    // Two consecutive user events with no assistant reply -> only 1 conversation event before index 2
    expect(findSplitIndex([
      { type: 'session/start', id: 's1', chat: 'c', model: 'm', time: 1 },
      { type: 'user', content: 'u1', time: 2 },
      { type: 'user', content: 'u2', time: 3 },
    ])).toBeUndefined()
  })

  it('keeps keepRecentTurns turns when available and at least 1 turn when only 2 turns exist', () => {
    const twoTurns: SessionEvent[] = [
      { type: 'session/start', id: 's1', chat: 'c', model: 'm', time: 1 },
      { type: 'user', content: 'u1', time: 2 },
      { type: 'assistant', content: 'a1', time: 3 },
      { type: 'user', content: 'u2', time: 4 },
    ]
    // With keepRecentTurns=2 and 2 turns, falls back to keeping latest turn (index 3)
    expect(findSplitIndex(twoTurns, 2)).toBe(3)

    const fourTurns: SessionEvent[] = [
      ...twoTurns,
      { type: 'assistant', content: 'a2', time: 5 },
      { type: 'user', content: 'u3', time: 6 },
      { type: 'assistant', content: 'a3', time: 7 },
      { type: 'user', content: 'u4', time: 8 },
    ]
    // Keep latest 2 turns (u3 at 5, u4 at 7)
    expect(findSplitIndex(fourTurns, 2)).toBe(5)
    // Keep latest 1 turn (u4 at 7)
    expect(findSplitIndex(fourTurns, 1)).toBe(7)
  })

  it('never splits inside an assistant(toolCalls) -> tool sequence', () => {
    const events: SessionEvent[] = [
      { type: 'session/start', id: 's1', chat: 'c', model: 'm', time: 1 },
      { type: 'user', content: 'u1', time: 2 },
      {
        type: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc1', name: 'read', arguments: '{"path":"a.ts"}' }],
        time: 3,
      },
      // Interleaved user event before tc1 tool result arrives
      { type: 'user', content: 'mid-tool-user', time: 4 },
      { type: 'tool', toolCallId: 'tc1', name: 'read', content: 'file content', isError: false, time: 5 },
      { type: 'assistant', content: 'done 1', time: 6 },
      { type: 'user', content: 'u2', time: 7 },
    ]

    // Must skip index 3 (inside tc1) and split at index 6 (u2)
    expect(findSplitIndex(events, 2)).toBe(6)

    // If the only second user event is inside an unanswered tool call pair, return undefined
    const onlyUnfinished = events.slice(0, 5)
    expect(findSplitIndex(onlyUnfinished, 2)).toBeUndefined()
  })

  it('respects previous compaction upTo and advances cleanly on chained compaction', () => {
    const events: SessionEvent[] = [
      { type: 'session/start', id: 's1', chat: 'c', model: 'm', time: 1 },
      { type: 'user', content: 'u1', time: 2 },
      { type: 'assistant', content: 'a1', time: 3 },
      { type: 'user', content: 'u2', time: 4 },
      { type: 'assistant', content: 'a2', time: 5 },
      { type: 'compaction', summary: 'S1', upTo: 3, time: 6 },
    ]
    // Only one user turn (u2 at index 3) after prev upTo=3 -> cannot compact again yet
    expect(findSplitIndex(events, 2)).toBeUndefined()

    events.push(
      { type: 'user', content: 'u3', time: 7 },
      { type: 'assistant', content: 'a3', time: 8 },
      { type: 'user', content: 'u4', time: 9 },
    )
    // User turns from index 3 onward: [3 (u2), 6 (u3), 8 (u4)]. Keep latest 2 -> split at 6 (u3)
    expect(findSplitIndex(events, 2)).toBe(6)
  })

  it('renderForSummary includes previousSummary, omits image base64 URLs, and truncates huge tool outputs', () => {
    const longOutput = 'Z'.repeat(3000)
    const events: SessionEvent[] = [
      {
        type: 'user',
        content: [
          { type: 'text', text: 'check this image' },
          { type: 'image', url: 'data:image/png;base64,SUPER_SECRET_BASE64_PAYLOAD' },
        ],
        time: 1,
      },
      {
        type: 'assistant',
        content: 'reading file',
        toolCalls: [{ id: 'c1', name: 'read', arguments: '{"path":"src/index.ts"}' }],
        time: 2,
      },
      {
        type: 'tool',
        toolCallId: 'c1',
        name: 'read',
        content: longOutput,
        isError: false,
        time: 3,
      },
    ]

    const rendered = renderForSummary(events, '旧摘要内容')
    expect(rendered).toContain('[之前的摘要]\n旧摘要内容')
    expect(rendered).toContain('[图片]')
    expect(rendered).not.toContain('SUPER_SECRET_BASE64_PAYLOAD')
    expect(rendered).toContain('[调用工具 read]')
    expect(rendered).toContain('已截断')
    expect(rendered.length).toBeLessThan(2500)
  })
})

describe('compactSession()', () => {
  it('calls AI without tools, writes compaction event, resets lastUsage, and updates session & daily usage', async () => {
    const daily = new DailyBudget(undefined, () => 0)
    const session = new AgentSession('qq:100/private:1', '/tmp/ws', 'fake-model', dummyBinding)
    session.log({ type: 'user', content: '创建 hello 插件' })
    session.log({ type: 'assistant', content: '已创建 workspace/hello/src/index.ts', usage: { input: 100, output: 30 } })
    session.log({ type: 'user', content: '跑一下测试' })
    session.log({ type: 'assistant', content: '测试全部通过', usage: { input: 200, output: 40 } })
    session.log({ type: 'user', content: '现在帮我部署' })
    session.usage.input = 300
    session.usage.output = 70
    session.lastUsage = { tokens: 240, messages: 4 }

    const fake = createFakeAi([
      answerStep({
        text: '目标：创建并部署 hello 插件。\n已完成：创建 workspace/hello/src/index.ts。',
        usage: { input: 150, output: 45 },
      }),
    ])
    const settings: LoopSettings = { ai: 'fake', model: 'fake-model', maxSteps: 10, turnTokenBudget: 0 }

    const result = await compactSession(
      session,
      { ai: () => fake.ai, settings: () => settings, daily },
      new AbortController().signal,
    )

    expect(result).toEqual({
      compacted: true,
      summary: '目标：创建并部署 hello 插件。\n已完成：创建 workspace/hello/src/index.ts。',
      upTo: 3,
    })
    expect(fake.received).toHaveLength(1)
    expect(fake.received[0].options?.tools).toBeUndefined()
    expect(session.lastUsage).toBeUndefined()
    expect(session.usage).toEqual({ input: 450, output: 115 })
    expect(await daily.spent()).toBe(195)

    const compactionEvent = session.events.at(-1)
    expect(compactionEvent?.type).toBe('compaction')
    if (compactionEvent?.type === 'compaction') {
      expect(compactionEvent.upTo).toBe(3)
      expect(compactionEvent.summary).toContain('hello 插件')
    }

    // Rebuilt history starts with summary followed by turns 2 and 3
    const msgs = session.messages()
    expect(msgs[0]).toEqual({
      role: 'user',
      content: '[较早对话的摘要]\n目标：创建并部署 hello 插件。\n已完成：创建 workspace/hello/src/index.ts。',
    })
    expect(msgs.slice(1).map(m => m.content)).toEqual(['跑一下测试', '测试全部通过', '现在帮我部署'])
  })

  it('falls back to ai.chat() when streamChat is not available', async () => {
    const daily = new DailyBudget(undefined, () => 0)
    const session = new AgentSession('qq:100/private:chatonly', '/tmp/ws', 'fake-model', dummyBinding)
    session.log({ type: 'user', content: 'turn 1' })
    session.log({ type: 'assistant', content: 'reply 1' })
    session.log({ type: 'user', content: 'turn 2' })

    let chatCalled = false
    const chatOnlyAi = {
      list: () => [],
      get: () => undefined,
      async chat(): Promise<ChatResult> {
        chatCalled = true
        return {
          text: '来自 chat() 的摘要',
          ai: 'fake',
          model: 'fake-model',
          usage: { input: 40, output: 12 },
          raw: {},
        }
      },
      async *stream() {},
      async request() {
        throw new Error('not used')
      },
    } as unknown as AiProvider

    const settings: LoopSettings = { ai: 'fake', model: 'fake-model', maxSteps: 10, turnTokenBudget: 0 }
    const res = await compactSession(
      session,
      { ai: () => chatOnlyAi, settings: () => settings, daily },
      new AbortController().signal,
    )

    expect(chatCalled).toBe(true)
    expect(res.compacted).toBe(true)
    expect(res.summary).toBe('来自 chat() 的摘要')
    expect(await daily.spent()).toBe(52)
  })
})

describe('runTurn() automatic context compaction and SessionStore persistence', () => {
  it('automatically compacts when estimate >= contextWindow * compactAt and rebuilds messages for the model', async () => {
    const env = await createEnv({
      contextWindow: 1000,
      compactAt: 0.8,
      turnTokenBudget: 900,
    })

    const fake = createFakeAi([
      // Turn 1 answer (reports large usage so subsequent turn crosses 800-token compaction threshold)
      answerStep({ text: '已完成第一步代码', usage: { input: 600, output: 250 } }),
      // Turn 2 triggers compaction before main model call!
      // Request 2: summarization call (no tools)
      answerStep({ text: '摘要：已完成第一步代码', usage: { input: 120, output: 30 } }),
      // Request 3: main turn 2 model call with compacted messages
      answerStep({ text: '基于摘要继续完成第二步', usage: { input: 100, output: 25 } }),
    ])

    const manager = env.makeManager(fake.ai)
    const session = manager.open('qq:100/private:auto-compact', env.binding)

    const t1 = manager.submit(session, '第一步：实现核心逻辑')
    if (t1 === 'queued') throw new Error('unexpected queued')
    expect((await t1).reason).toBe('done')

    // Now lastUsage.tokens = 850 >= 1000 * 0.8 (800). Also turnTokenBudget is 900,
    // so without compaction the turn would exceed budget; after compaction estimate drops far below 900!
    const t2 = manager.submit(session, '第二步：补充边界处理')
    if (t2 === 'queued') throw new Error('unexpected queued')
    const out2 = await t2

    expect(out2.reason).toBe('done')
    expect(out2.text).toBe('基于摘要继续完成第二步')
    expect(out2.steps).toBe(1)

    expect(fake.received).toHaveLength(3)
    // Call 1 (index 1) was the compaction request (no tools)
    expect(fake.received[1].options?.tools).toBeUndefined()
    expect(fake.received[1].messages[0].role).toBe('system')
    expect(String(fake.received[1].messages[1].content)).toContain('第一步：实现核心逻辑')

    // Call 2 (index 2) was the main request with compacted history: system + summary + turn 2 user
    expect(fake.received[2].messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: '[较早对话的摘要]\n摘要：已完成第一步代码' },
      { role: 'user', content: '第二步：补充边界处理' },
    ])

    expect(session.events.some(e => e.type === 'compaction')).toBe(true)
    expect(session.lastUsage).toEqual({ tokens: 125, messages: 3 })
  })

  it('falls back gracefully and completes the turn if the compaction model call throws', async () => {
    const env = await createEnv({
      contextWindow: 500,
      compactAt: 0.8,
    })

    const fake = createFakeAi([
      // Turn 1: pushes lastUsage to 450 >= 400
      answerStep({ text: 'turn 1 done', usage: { input: 350, output: 100 } }),
      // Turn 2: compaction call throws an error
      errorStep(new Error('summarizer temporarily down')),
      // Turn 2: main request still proceeds with uncompacted history
      answerStep({ text: 'turn 2 still worked', usage: { input: 470, output: 20 } }),
    ])

    const manager = env.makeManager(fake.ai)
    const session = manager.open('qq:100/private:fallback', env.binding)

    const t1 = manager.submit(session, 'first')
    if (t1 === 'queued') throw new Error('unexpected queued')
    expect((await t1).reason).toBe('done')

    const t2 = manager.submit(session, 'second')
    if (t2 === 'queued') throw new Error('unexpected queued')
    const out2 = await t2

    expect(out2.reason).toBe('done')
    expect(out2.text).toBe('turn 2 still worked')
    expect(fake.received).toHaveLength(3)
    // No compaction event written
    expect(session.events.some(e => e.type === 'compaction')).toBe(false)
    // Main request received full uncompacted history
    expect(fake.received[2].messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'turn 1 done' },
      { role: 'user', content: 'second' },
    ])
  })

  it('persists compaction events via SessionStore and restores compacted history and lastUsage across restart', async () => {
    const env = await createEnv({
      contextWindow: 1000,
      compactAt: 0.8,
    })
    const sessionsDir = path.join(env.dir, 'sessions')
    const store1 = new SessionStore(sessionsDir)

    const fake1 = createFakeAi([
      answerStep({ text: 'turn 1 reply', usage: { input: 700, output: 150 } }),
      // Turn 2 compaction + answer
      answerStep({ text: '持久化摘要内容', usage: { input: 90, output: 20 } }),
      answerStep({ text: 'turn 2 reply', usage: { input: 110, output: 30 } }),
    ])

    const manager1 = env.makeManager(fake1.ai, { store: store1 })
    const s1 = manager1.open('qq:100/private:persist-compact', env.binding)

    const t1 = manager1.submit(s1, 'turn 1 question')
    if (t1 === 'queued') throw new Error('unexpected queued')
    expect((await t1).reason).toBe('done')

    const t2 = manager1.submit(s1, 'turn 2 question')
    if (t2 === 'queued') throw new Error('unexpected queued')
    expect((await t2).reason).toBe('done')

    await store1.flush()
    manager1.dispose()

    // Restart with a fresh SessionStore and SessionManager
    const store2 = new SessionStore(sessionsDir)
    const fake2 = createFakeAi([
      answerStep({ text: 'turn 3 reply', usage: { input: 160, output: 20 } }),
    ])
    const manager2 = env.makeManager(fake2.ai, { store: store2 })
    const s2 = manager2.open('qq:100/private:persist-compact', env.binding)

    expect(s2.id).toBe(s1.id)
    expect(s2.events.some(e => e.type === 'compaction')).toBe(true)
    // Hydrated messages: [summary, turn 2 user, turn 2 assistant] -> length 3
    expect(s2.messages()).toEqual([
      { role: 'user', content: '[较早对话的摘要]\n持久化摘要内容' },
      { role: 'user', content: 'turn 2 question' },
      { role: 'assistant', content: 'turn 2 reply' },
    ])
    // Hydrated lastUsage reflects post-compaction assistant message count (3) and tokens (140)
    expect(s2.lastUsage).toEqual({ tokens: 140, messages: 3 })

    // Turn 3 sends compacted history + turn 3 question without re-triggering compaction
    const t3 = manager2.submit(s2, 'turn 3 question')
    if (t3 === 'queued') throw new Error('unexpected queued')
    expect((await t3).text).toBe('turn 3 reply')
    expect(fake2.received).toHaveLength(1)
    expect(fake2.received[0].messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: '[较早对话的摘要]\n持久化摘要内容' },
      { role: 'user', content: 'turn 2 question' },
      { role: 'assistant', content: 'turn 2 reply' },
      { role: 'user', content: 'turn 3 question' },
    ])

    // Verify hydration when compaction is the final event (no assistant after it): lastUsage must be undefined
    const trailingCompaction = new AgentSession('qq:100/private:tail', env.dir, 'fake-model', dummyBinding, {
      id: 'tail-compaction',
      events: [
        { type: 'session/start', id: 'tail-compaction', chat: 'qq:100/private:tail', model: 'fake-model', time: 1 },
        { type: 'user', content: 'u1', time: 2 },
        { type: 'assistant', content: 'a1', usage: { input: 500, output: 100 }, time: 3 },
        { type: 'user', content: 'u2', time: 4 },
        { type: 'compaction', summary: 'S', upTo: 3, time: 5 },
      ],
    })
    expect(trailingCompaction.lastUsage).toBeUndefined()
    expect(trailingCompaction.messages()).toEqual([
      { role: 'user', content: '[较早对话的摘要]\nS' },
      { role: 'user', content: 'u2' },
    ])
  })

  it('compacts cleanly mid-turn when tool results grow past the threshold and keeps active tool call intact', async () => {
    const env = await createEnv({
      contextWindow: 1000,
      compactAt: 0.8,
    })

    env.ctx.tool({
      name: 'big_read',
      description: 'Returns a large chunk of text',
      parameters: Schema.object({}),
      readonly: true,
      async execute() {
        return { content: 'A'.repeat(2400) } // ~800 tokens
      },
    })

    const fake = createFakeAi([
      // Turn 1
      answerStep({ text: 'turn 1 ok', usage: { input: 100, output: 50 } }),
      // Turn 2 step 1: calls big_read
      answerStep({
        toolCalls: [{ id: 'b1', name: 'big_read', arguments: '{}' }],
        usage: { input: 200, output: 30 },
      }),
      // Turn 2 step 2: estimate = 230 + ~800 >= 800 -> triggers compaction of Turn 1!
      answerStep({ text: '摘要：turn 1 已完成', usage: { input: 60, output: 15 } }),
      // Turn 2 step 2 main call: sees summary + Turn 2 (user + assistant(b1) + tool(b1))
      answerStep({ text: '读完并总结好了', usage: { input: 850, output: 20 } }),
    ])

    const manager = env.makeManager(fake.ai)
    const session = manager.open('qq:100/private:midturn', env.binding)

    const t1 = manager.submit(session, 'turn 1')
    if (t1 === 'queued') throw new Error('unexpected queued')
    expect((await t1).reason).toBe('done')

    const t2 = manager.submit(session, 'turn 2 read big')
    if (t2 === 'queued') throw new Error('unexpected queued')
    const out2 = await t2

    expect(out2.reason).toBe('done')
    expect(out2.text).toBe('读完并总结好了')
    expect(fake.received).toHaveLength(4)

    const finalMsgs = fake.received[3].messages
    expect(finalMsgs.map(m => m.role)).toEqual(['system', 'user', 'user', 'assistant', 'tool'])
    expect(finalMsgs[1]).toEqual({ role: 'user', content: '[较早对话的摘要]\n摘要：turn 1 已完成' })
    expect(finalMsgs[2]).toEqual({ role: 'user', content: 'turn 2 read big' })
  })

  it('returns stopped cleanly when aborted during compaction', async () => {
    const env = await createEnv({
      contextWindow: 500,
      compactAt: 0.8,
    })

    let resolveStarted!: () => void
    const compactionStarted = new Promise<void>(resolve => { resolveStarted = resolve })

    const fake = createFakeAi([
      answerStep({ text: 'turn 1 done', usage: { input: 350, output: 100 } }),
      answerStep({ text: 'late summary' }, async (_messages, options) => {
        resolveStarted()
        await new Promise<void>((_, reject) => {
          if (options?.signal?.aborted) return reject(new Error('aborted'))
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }),
    ])

    const manager = env.makeManager(fake.ai)
    const session = manager.open('qq:100/private:abort-compact', env.binding)

    const t1 = manager.submit(session, 'first')
    if (t1 === 'queued') throw new Error('unexpected queued')
    expect((await t1).reason).toBe('done')

    const t2 = manager.submit(session, 'second')
    if (t2 === 'queued') throw new Error('unexpected queued')
    await compactionStarted
    expect(manager.stop(session)).toBe(true)

    const out2 = await t2
    expect(out2.reason).toBe('stopped')
    expect(out2.steps).toBe(0)
    expect(session.events.some(e => e.type === 'compaction')).toBe(false)
  })
})
