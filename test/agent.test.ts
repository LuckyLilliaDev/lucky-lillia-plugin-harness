import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context, Schema } from '@luckylillia-dev/plugin-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AiError,
  AiErrorKind,
  AiProvider,
  ChatMessage,
  ChatOptions,
  ChatResult,
  StreamChunk,
  ToolCall,
} from '../src/ai.js'
import { DailyBudget, estimateInput, estimateTokens, formatCacheSummary } from '../src/agent/budget.js'
import { AgentService, AgentSession, SessionManager, SessionStore, type ChatBinding } from '../src/agent/index.js'
import { parseJsonl, repairEvents } from '../src/agent/store.js'
import type { LoopSettings } from '../src/agent/loop.js'
import { systemPrompt } from '../src/agent/prompt.js'
import { ToolExecutor, ToolRegistry, type ToolSettings } from '../src/tools-service/index.js'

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

function makeAiError(kind: AiErrorKind, message: string): AiError {
  const error = new Error(message) as AiError
  error.name = 'AiError'
  error.kind = kind
  return error
}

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
    finishReason?: string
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
    finishReason: spec.finishReason ?? (spec.toolCalls?.length ? 'tool_calls' : 'stop'),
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

interface HarnessEnv {
  dir: string
  ctx: Context
  tools: ToolExecutor
  settings: LoopSettings
  daily: DailyBudget
  sent: string[]
  binding: ChatBinding
  sleepCalls: number[]
  makeManager: (ai: AiProvider, opts?: { maxConcurrent?: () => number; daily?: DailyBudget; store?: SessionStore }) => SessionManager
  cleanup: () => Promise<void>
}

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

async function createEnv(opts?: {
  loop?: Partial<LoopSettings>
  dailyLimit?: () => number
  dailyFile?: boolean
  policies?: ToolSettings['policies']
}): Promise<HarnessEnv> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'harness-agent-test-'))
  const ctx = new Context()
  const toolSettings = {
    current: {
      policies: opts?.policies ?? {},
      outputLimit: 100_000,
    },
  }
  await ctx.plugin(ToolRegistry)
  const tools = new ToolExecutor(ctx, () => ctx.get('tools'), toolSettings)
  const settings: LoopSettings = {
    ai: 'fake',
    model: 'fake-model',
    maxSteps: 10,
    turnTokenBudget: 0,
    ...opts?.loop,
  }
  const budgetFile = opts?.dailyFile ? path.join(dir, 'daily-budget.json') : undefined
  const daily = new DailyBudget(budgetFile, opts?.dailyLimit ?? (() => 0))
  const sent: string[] = []
  const binding: ChatBinding = {
    async send(text) {
      sent.push(text)
    },
    async approve() {
      return { allowed: true }
    },
  }
  const sleepCalls: number[] = []
  const managers: SessionManager[] = []

  const makeManager = (ai: AiProvider, extra?: { maxConcurrent?: () => number; daily?: DailyBudget; store?: SessionStore }) => {
    const manager = new SessionManager({
      workspace: dir,
      model: () => settings.model ?? 'fake-model',
      maxConcurrent: extra?.maxConcurrent ?? (() => 4),
      ai: () => ai,
      tools,
      system: () => systemPrompt({ workspace: dir, readonlyDirs: [] }),
      settings: () => settings,
      daily: extra?.daily ?? daily,
      store: extra?.store,
      sleep: async (ms, signal) => {
        sleepCalls.push(ms)
        if (signal.aborted) return
      },
    })
    managers.push(manager)
    return manager
  }

  const cleanup = async () => {
    for (const m of managers) {
      m.dispose()
      await m.idle()
    }
    await ctx.registry.delete(ToolRegistry)
    await rm(dir, { recursive: true, force: true })
  }
  cleanups.push(cleanup)

  return { dir, ctx, tools, settings, daily, sent, binding, sleepCalls, makeManager, cleanup }
}

describe('agent loop, budget and SessionManager', () => {
  it('runs a multi-step tool loop and preserves reasoning across requests', async () => {
    const env = await createEnv()
    const toolCalls: string[] = []
    env.ctx.tool({
      name: 'lookup_note',
      description: 'Look up a note by key',
      parameters: Schema.object({ key: Schema.string().required() }),
      readonly: true,
      async execute({ key }) {
        toolCalls.push(key)
        return { content: `value-for-${key}` }
      },
    })

    const fake = createFakeAi([
      answerStep({
        reasoning: 'First, check the note for alpha.',
        text: 'Let me look that up.',
        toolCalls: [{ id: 'call_1', name: 'lookup_note', arguments: '{"key":"alpha"}' }],
        usage: { input: 50, output: 20 },
      }),
      answerStep({
        reasoning: 'Now summarize the note.',
        text: 'The note says value-for-alpha.',
        usage: { input: 90, output: 15 },
      }),
    ])

    const manager = env.makeManager(fake.ai)
    await env.ctx.plugin(AgentService, manager)
    const session = manager.open('qq:100/private:1', env.binding)

    const outcome = await manager.submit(session, 'Check alpha')
    expect(outcome).not.toBe('queued')
    if (outcome === 'queued') throw new Error('unexpected queued')

    expect(outcome.reason).toBe('done')
    expect(outcome.text).toBe('The note says value-for-alpha.')
    expect(outcome.steps).toBe(2)
    expect(outcome.tokens).toBe(50 + 20 + 90 + 15)
    expect(toolCalls).toEqual(['alpha'])

    // Verify streamChat request options and message history
    expect(fake.received).toHaveLength(2)
    expect(fake.received[0].options?.tools?.map(t => t.name)).toContain('lookup_note')
    expect(fake.received[0].options?.body).toEqual({ stream_options: { include_usage: true } })

    const secondMessages = fake.received[1].messages
    expect(secondMessages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
    const assistantMsg = secondMessages[2]
    expect(assistantMsg.role).toBe('assistant')
    if (assistantMsg.role === 'assistant') {
      expect(assistantMsg.reasoning).toBe('First, check the note for alpha.')
      expect(assistantMsg.toolCalls).toEqual([{ id: 'call_1', name: 'lookup_note', arguments: '{"key":"alpha"}' }])
    }
    const toolMsg = secondMessages[3]
    expect(toolMsg.role).toBe('tool')
    if (toolMsg.role === 'tool') {
      expect(toolMsg.toolCallId).toBe('call_1')
      expect(toolMsg.content).toBe('value-for-alpha')
    }

    // Verify reasoning is stored in session events
    const assistantEvents = session.events.filter(e => e.type === 'assistant')
    expect(assistantEvents).toHaveLength(2)
    expect(assistantEvents[0].reasoning).toBe('First, check the note for alpha.')
    expect(assistantEvents[1].reasoning).toBe('Now summarize the note.')

    // Verify AgentService exposes session info
    const agentSvc = env.ctx.get('agent') as AgentService
    expect(agentSvc.list()).toHaveLength(1)
    const info = agentSvc.get(session.id)
    expect(info?.usage).toEqual({ input: 140, output: 35 })
    expect(info?.running).toBe(false)
  })

  it('executes consecutive readonly allow tools in parallel and non-readonly tools sequentially', async () => {
    const env = await createEnv()
    const bothStarted = deferred()
    let readInFlight = 0
    let maxReadInFlight = 0
    const writeLog: string[] = []
    let writeInFlight = 0
    let maxWriteInFlight = 0

    for (const name of ['read_a', 'read_b']) {
      env.ctx.tool({
        name,
        description: `Read tool ${name}`,
        parameters: Schema.object({}),
        readonly: true,
        policy: 'allow',
        async execute() {
          readInFlight++
          maxReadInFlight = Math.max(maxReadInFlight, readInFlight)
          if (readInFlight === 2) bothStarted.resolve()
          await bothStarted.promise
          readInFlight--
          return { content: `${name}-ok` }
        },
      })
    }

    for (const name of ['write_a', 'write_b']) {
      env.ctx.tool({
        name,
        description: `Write tool ${name}`,
        parameters: Schema.object({}),
        readonly: false,
        policy: 'allow',
        async execute() {
          writeInFlight++
          maxWriteInFlight = Math.max(maxWriteInFlight, writeInFlight)
          writeLog.push(`start:${name}`)
          await new Promise(resolve => setTimeout(resolve, 15))
          writeLog.push(`end:${name}`)
          writeInFlight--
          return { content: `${name}-ok` }
        },
      })
    }

    const fake = createFakeAi([
      answerStep({
        toolCalls: [
          { id: 'c1', name: 'read_a', arguments: '{}' },
          { id: 'c2', name: 'read_b', arguments: '{}' },
          { id: 'c3', name: 'write_a', arguments: '{}' },
          { id: 'c4', name: 'write_b', arguments: '{}' },
        ],
      }),
      answerStep({ text: 'all done' }),
    ])

    const manager = env.makeManager(fake.ai)
    const session = manager.open('qq:100/private:2', env.binding)
    const outcome = await manager.submit(session, 'run mixed tools')
    if (outcome === 'queued') throw new Error('unexpected queued')

    expect(outcome.reason).toBe('done')
    expect(maxReadInFlight).toBe(2)
    expect(maxWriteInFlight).toBe(1)
    expect(writeLog).toEqual(['start:write_a', 'end:write_a', 'start:write_b', 'end:write_b'])

    const toolEvents = session.events.filter(e => e.type === 'tool')
    expect(toolEvents.map(e => e.toolCallId)).toEqual(['c1', 'c2', 'c3', 'c4'])
  })

  it('does not parallelize readonly tools whose policy is ask', async () => {
    const env = await createEnv()
    const order: string[] = []
    let inFlight = 0
    let maxInFlight = 0

    for (const name of ['ask_read_1', 'ask_read_2']) {
      env.ctx.tool({
        name,
        description: `Ask-gated read tool ${name}`,
        parameters: Schema.object({}),
        readonly: true,
        policy: 'ask',
        async execute() {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          order.push(`start:${name}`)
          await new Promise(resolve => setTimeout(resolve, 10))
          order.push(`end:${name}`)
          inFlight--
          return { content: 'ok' }
        },
      })
    }

    const fake = createFakeAi([
      answerStep({
        toolCalls: [
          { id: 'a1', name: 'ask_read_1', arguments: '{}' },
          { id: 'a2', name: 'ask_read_2', arguments: '{}' },
        ],
      }),
      answerStep({ text: 'done' }),
    ])

    const manager = env.makeManager(fake.ai)
    const session = manager.open('qq:100/private:ask', env.binding)
    const outcome = await manager.submit(session, 'run ask reads')
    if (outcome === 'queued') throw new Error('unexpected queued')

    expect(outcome.reason).toBe('done')
    expect(maxInFlight).toBe(1)
    expect(order).toEqual(['start:ask_read_1', 'end:ask_read_1', 'start:ask_read_2', 'end:ask_read_2'])
  })

  it('stops with reason max-steps when maxSteps is reached', async () => {
    const env = await createEnv({ loop: { maxSteps: 2 } })
    let count = 0
    env.ctx.tool({
      name: 'ping',
      description: 'Ping',
      parameters: Schema.object({ n: Schema.number().required() }),
      readonly: true,
      async execute({ n }) {
        count++
        return { content: `pong ${n}` }
      },
    })

    const fake = createFakeAi([
      answerStep({ toolCalls: [{ id: 'p1', name: 'ping', arguments: '{"n":1}' }] }),
      answerStep({ toolCalls: [{ id: 'p2', name: 'ping', arguments: '{"n":2}' }] }),
      answerStep({ text: 'never reached' }),
    ])

    const manager = env.makeManager(fake.ai)
    const session = manager.open('qq:100/private:maxsteps', env.binding)
    const outcome = await manager.submit(session, 'loop')
    if (outcome === 'queued') throw new Error('unexpected queued')

    expect(outcome.reason).toBe('max-steps')
    expect(outcome.steps).toBe(2)
    expect(count).toBe(2)
    expect(fake.received).toHaveLength(2)
  })

  it('stops with reason budget when turnTokenBudget is exceeded', async () => {
    const env = await createEnv({ loop: { turnTokenBudget: 120 } })
    env.ctx.tool({
      name: 'step_tool',
      description: 'Simple step tool',
      parameters: Schema.object({}),
      readonly: true,
      async execute() {
        return { content: 'x'.repeat(60) }
      },
    })

    // First step uses a small initial estimate? Note systemPrompt is ~600 chars (~200 tokens),
    // so override system prompt via a tiny custom manager to test both step-0 and step-2 budget checks deterministically.
    const fake1 = createFakeAi([answerStep({ text: 'never' })])
    const manager1 = env.makeManager(fake1.ai)
    const s1 = manager1.open('qq:100/private:b1', env.binding)
    const out1 = await manager1.submit(s1, 'hello')
    if (out1 === 'queued') throw new Error('unexpected queued')
    expect(out1.reason).toBe('budget')
    expect(out1.steps).toBe(0)
    expect(fake1.received).toHaveLength(0)

    // Now test exceeding budget on step 2 after step 1 succeeds
    const fake2 = createFakeAi([
      answerStep({
        toolCalls: [{ id: 't1', name: 'step_tool', arguments: '{}' }],
        usage: { input: 60, output: 50 },
      }),
      answerStep({ text: 'should not run' }),
    ])
    const manager2 = new SessionManager({
      workspace: env.dir,
      model: () => 'fake-model',
      maxConcurrent: () => 4,
      ai: () => fake2.ai,
      tools: env.tools,
      system: () => 'sys',
      settings: () => ({ maxSteps: 5, turnTokenBudget: 200 }),
      daily: env.daily,
    })
    const s2 = manager2.open('qq:100/private:b2', env.binding)
    const out2 = await manager2.submit(s2, 'go')
    if (out2 === 'queued') throw new Error('unexpected queued')
    // After step 1: turn.tokens = 110, lastUsage.tokens = 110, next estimate >= 110 + 20 = 130; 110 + 130 = 240 > 200
    expect(out2.reason).toBe('budget')
    expect(out2.steps).toBe(1)
    expect(out2.tokens).toBe(110)
    expect(fake2.received).toHaveLength(1)
    manager2.dispose()
  })

  it('tracks DailyBudget, persists across instances for the same day, resets on a new day, and blocks turns over limit', async () => {
    const env = await createEnv()
    const file = path.join(env.dir, 'budget.json')

    const b1 = new DailyBudget(file, () => 100)
    expect(await b1.spent()).toBe(0)
    expect(await b1.allows(100)).toBe(true)
    expect(await b1.allows(101)).toBe(false)

    await b1.add(65)
    expect(await b1.spent()).toBe(65)
    expect(await b1.allows(35)).toBe(true)
    expect(await b1.allows(36)).toBe(false)

    const saved = JSON.parse(await readFile(file, 'utf8'))
    expect(saved.used).toBe(65)

    // Reload in a fresh DailyBudget instance on the same day
    const b2 = new DailyBudget(file, () => 100)
    expect(await b2.spent()).toBe(65)
    expect(await b2.allows(40)).toBe(false)
    await b2.add(10)
    expect(await b2.spent()).toBe(75)

    // Saved data from another day resets to 0
    await writeFile(file, JSON.stringify({ day: '1999-1-1', used: 999 }))
    const b3 = new DailyBudget(file, () => 100)
    expect(await b3.spent()).toBe(0)
    expect(await b3.allows(100)).toBe(true)

    // Limit of 0 means unlimited
    const unlimited = new DailyBudget(undefined, () => 0)
    await unlimited.add(500_000)
    expect(await unlimited.allows(999_999)).toBe(true)

    // Integration with SessionManager: turn stops with reason 'budget' when daily limit would be exceeded
    const tightFile = path.join(env.dir, 'tight-budget.json')
    const tight = new DailyBudget(tightFile, () => 50)
    await tight.add(45)

    const fake = createFakeAi([answerStep({ text: 'never' })])
    const manager = env.makeManager(fake.ai, { daily: tight })
    const session = manager.open('qq:100/private:daily', env.binding)
    const outcome = await manager.submit(session, 'hello')
    if (outcome === 'queued') throw new Error('unexpected queued')

    expect(outcome.reason).toBe('budget')
    expect(outcome.steps).toBe(0)
    expect(fake.received).toHaveLength(0)

    // Quick sanity on token estimators
    expect(estimateTokens('123456')).toBe(2)
    expect(estimateTokens([{ type: 'image', url: 'data:...' }])).toBe(1000)
    // { role: 'user', content: 'abcdef' } -> 'user' (4) + 'abcdef' (6) = 10 chars -> ceil(10/3) = 4
    expect(estimateInput([{ role: 'user', content: 'abc' }], [], { tokens: 10, since: [{ role: 'user', content: 'abcdef' }] })).toBe(14)
  })

  it('inserts a warning on the 3rd identical tool call and stops with reason loop on the 5th', async () => {
    const env = await createEnv()
    let execCount = 0
    env.ctx.tool({
      name: 'repeat_me',
      description: 'Repeatable tool',
      parameters: Schema.object({ q: Schema.string().required() }),
      readonly: true,
      async execute({ q }) {
        execCount++
        return { content: `res-${execCount}-${q}` }
      },
    })

    const sameCall = (id: string): ToolCall => ({ id, name: 'repeat_me', arguments: '{"q":"stuck"}' })
    const fake = createFakeAi([
      answerStep({ toolCalls: [sameCall('r1')] }),
      answerStep({ toolCalls: [sameCall('r2')] }),
      answerStep({ toolCalls: [sameCall('r3')] }),
      answerStep({ toolCalls: [sameCall('r4')] }),
      answerStep({ toolCalls: [sameCall('r5')] }),
      answerStep({ text: 'never reached' }),
    ])

    const manager = env.makeManager(fake.ai)
    const session = manager.open('qq:100/private:loop', env.binding)
    const outcome = await manager.submit(session, 'go')
    if (outcome === 'queued') throw new Error('unexpected queued')

    expect(outcome.reason).toBe('loop')
    expect(outcome.steps).toBe(5)
    expect(execCount).toBe(4)

    const toolEvents = session.events.filter(e => e.type === 'tool')
    expect(toolEvents).toHaveLength(5)
    expect(String(toolEvents[0].content)).toBe('res-1-stuck')
    expect(String(toolEvents[1].content)).toBe('res-2-stuck')
    expect(String(toolEvents[2].content)).toContain('res-3-stuck')
    expect(String(toolEvents[2].content)).toContain('提醒')
    expect(String(toolEvents[2].content)).toContain('3 次')
    expect(String(toolEvents[3].content)).toContain('res-4-stuck')
    expect(String(toolEvents[3].content)).toContain('4 次')
    expect(toolEvents[4].isError).toBe(true)
    expect(String(toolEvents[4].content)).toContain('5 次')
  })

  it('resets loop repeat counter when tool arguments change', async () => {
    const env = await createEnv()
    env.ctx.tool({
      name: 'step_read',
      description: 'Read item by index',
      parameters: Schema.object({ i: Schema.number().required() }),
      readonly: true,
      async execute({ i }) {
        return { content: `item-${i}` }
      },
    })

    const fake = createFakeAi([
      answerStep({ toolCalls: [{ id: 's1', name: 'step_read', arguments: '{"i":1}' }] }),
      answerStep({ toolCalls: [{ id: 's2', name: 'step_read', arguments: '{"i":1}' }] }),
      answerStep({ toolCalls: [{ id: 's3', name: 'step_read', arguments: '{"i":2}' }] }),
      answerStep({ toolCalls: [{ id: 's4', name: 'step_read', arguments: '{"i":1}' }] }),
      answerStep({ toolCalls: [{ id: 's5', name: 'step_read', arguments: '{"i":1}' }] }),
      answerStep({ text: 'completed without loop' }),
    ])

    const manager = env.makeManager(fake.ai)
    const session = manager.open('qq:100/private:noloop', env.binding)
    const outcome = await manager.submit(session, 'read varying args')
    if (outcome === 'queued') throw new Error('unexpected queued')

    expect(outcome.reason).toBe('done')
    expect(outcome.text).toBe('completed without loop')
    const toolEvents = session.events.filter(e => e.type === 'tool')
    expect(toolEvents.every(e => !String(e.content).includes('提醒'))).toBe(true)
  })

  it('aborts mid-request cleanly and returns reason stopped', async () => {
    const env = await createEnv()
    const requestStarted = deferred()
    const fake = createFakeAi([
      answerStep({ text: 'late' }, async (_messages, options) => {
        requestStarted.resolve()
        await new Promise<void>((_, reject) => {
          if (options?.signal?.aborted) return reject(new Error('aborted'))
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }),
    ])

    const manager = env.makeManager(fake.ai)
    const session = manager.open('qq:100/private:abort-req', env.binding)
    const promise = manager.submit(session, 'start')
    if (promise === 'queued') throw new Error('unexpected queued')

    await requestStarted.promise
    expect(manager.stop(session)).toBe(true)
    expect(manager.stop(session)).toBe(false)

    const outcome = await promise
    expect(outcome.reason).toBe('stopped')
    expect(session.turn).toBeUndefined()
  })

  it('aborts mid-tool and appends cancelled tool results for every unfinished and skipped call', async () => {
    const env = await createEnv()
    const firstStarted = deferred()
    let secondRan = false

    env.ctx.tool({
      name: 'slow_write',
      description: 'Slow non-readonly tool',
      parameters: Schema.object({ id: Schema.string().required() }),
      readonly: false,
      policy: 'allow',
      async execute({ id }, { signal }) {
        if (id === 'first') {
          firstStarted.resolve()
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve()
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          return { content: 'finished' }
        }
        secondRan = true
        return { content: 'second-ran' }
      },
    })

    const fake = createFakeAi([
      answerStep({
        toolCalls: [
          { id: 'tc_1', name: 'slow_write', arguments: '{"id":"first"}' },
          { id: 'tc_2', name: 'slow_write', arguments: '{"id":"second"}' },
        ],
      }),
      answerStep({ text: 'never' }),
    ])

    const manager = env.makeManager(fake.ai)
    const session = manager.open('qq:100/private:abort-tool', env.binding)
    const promise = manager.submit(session, 'do two writes')
    if (promise === 'queued') throw new Error('unexpected queued')

    await firstStarted.promise
    expect(manager.stop(session)).toBe(true)

    const outcome = await promise
    expect(outcome.reason).toBe('stopped')
    expect(secondRan).toBe(false)

    // Every toolCall in history must have a matching tool message
    const history = session.messages()
    const assistant = history.find(m => m.role === 'assistant')
    expect(assistant?.role).toBe('assistant')
    const callIds = assistant && assistant.role === 'assistant' ? (assistant.toolCalls ?? []).map(c => c.id) : []
    const toolMsgs = history.filter(m => m.role === 'tool')
    expect(toolMsgs.map(m => m.toolCallId)).toEqual(callIds)
    expect(callIds).toEqual(['tc_1', 'tc_2'])
    expect(String(toolMsgs[0].content)).toContain('已取消')
    expect(String(toolMsgs[1].content)).toContain('已取消')
  })

  it('queues follow-up messages while a turn is running and injects them before the next request', async () => {
    const env = await createEnv()
    const toolStarted = deferred()
    const releaseTool = deferred()

    env.ctx.tool({
      name: 'work_step',
      description: 'Tool that pauses so follow-up can arrive',
      parameters: Schema.object({}),
      readonly: true,
      async execute() {
        toolStarted.resolve()
        await releaseTool.promise
        return { content: 'step-1-done' }
      },
    })

    const fake = createFakeAi([
      answerStep({ toolCalls: [{ id: 'w1', name: 'work_step', arguments: '{}' }] }),
      answerStep({ text: 'Got your follow-up and finished.' }),
    ])

    const manager = env.makeManager(fake.ai)
    const session = manager.open('qq:100/private:queue', env.binding)
    const turnPromise = manager.submit(session, 'Initial task')
    if (turnPromise === 'queued') throw new Error('unexpected queued')

    await toolStarted.promise
    const queuedResult = manager.submit(session, 'Also do this extra thing')
    expect(queuedResult).toBe('queued')
    releaseTool.resolve()

    const outcome = await turnPromise
    expect(outcome.reason).toBe('done')
    expect(outcome.text).toBe('Got your follow-up and finished.')
    expect(fake.received).toHaveLength(2)

    const secondMsgs = fake.received[1].messages
    expect(secondMsgs.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    expect(secondMsgs[4]).toEqual({ role: 'user', content: 'Also do this extra thing' })
  })

  it('sends interim answer and continues when a follow-up is queued during a final response', async () => {
    const env = await createEnv()
    const reqStarted = deferred()
    const releaseReq = deferred()

    const fake = createFakeAi([
      answerStep({ text: 'Interim reply' }, async () => {
        reqStarted.resolve()
        await releaseReq.promise
      }),
      answerStep({ text: 'Follow-up reply' }),
    ])

    const manager = env.makeManager(fake.ai)
    const session = manager.open('qq:100/private:queue-final', env.binding)
    const turnPromise = manager.submit(session, 'First question')
    if (turnPromise === 'queued') throw new Error('unexpected queued')

    await reqStarted.promise
    expect(manager.submit(session, 'Second question')).toBe('queued')
    releaseReq.resolve()

    const outcome = await turnPromise
    expect(outcome.reason).toBe('done')
    expect(outcome.text).toBe('Follow-up reply')
    expect(env.sent).toEqual(['Interim reply'])
    expect(fake.received).toHaveLength(2)
    expect(fake.received[1].messages.at(-1)).toEqual({ role: 'user', content: 'Second question' })
  })

  it('retries retryable AiErrors up to 2 times and fails immediately on non-retryable AiErrors', async () => {
    const env = await createEnv()

    // Retryable errors: fails twice then succeeds on 3rd attempt
    for (const kind of ['rate-limit', 'timeout', 'server', 'network'] as const) {
      env.sleepCalls.length = 0
      const fake = createFakeAi([
        errorStep(makeAiError(kind, `${kind} #1`)),
        errorStep(makeAiError(kind, `${kind} #2`)),
        answerStep({ text: `recovered-${kind}` }),
      ])
      const manager = env.makeManager(fake.ai)
      const session = manager.open(`qq:100/private:retry-${kind}`, env.binding)
      const outcome = await manager.submit(session, 'try')
      if (outcome === 'queued') throw new Error('unexpected queued')

      expect(outcome.reason).toBe('done')
      expect(outcome.text).toBe(`recovered-${kind}`)
      expect(fake.received).toHaveLength(3)
      expect(env.sleepCalls).toEqual([2_000, 8_000])
    }

    // Retryable error exceeding 2 retries fails after 3 attempts
    env.sleepCalls.length = 0
    const exhaustFake = createFakeAi([
      errorStep(makeAiError('server', '502 #1')),
      errorStep(makeAiError('server', '502 #2')),
      errorStep(makeAiError('server', '502 #3')),
    ])
    const exhaustManager = env.makeManager(exhaustFake.ai)
    const exhaustSession = exhaustManager.open('qq:100/private:exhaust', env.binding)
    const exhaustOutcome = await exhaustManager.submit(exhaustSession, 'try')
    if (exhaustOutcome === 'queued') throw new Error('unexpected queued')
    expect(exhaustOutcome.reason).toBe('error')
    expect(exhaustFake.received).toHaveLength(3)
    expect(env.sleepCalls).toEqual([2_000, 8_000])

    // Non-retryable errors: fail immediately without sleeping
    for (const kind of ['auth', 'quota'] as const) {
      env.sleepCalls.length = 0
      const fake = createFakeAi([errorStep(makeAiError(kind, `${kind} failure`))])
      const manager = env.makeManager(fake.ai)
      const session = manager.open(`qq:100/private:noretry-${kind}`, env.binding)
      const outcome = await manager.submit(session, 'try')
      if (outcome === 'queued') throw new Error('unexpected queued')

      expect(outcome.reason).toBe('error')
      expect(outcome.text).toContain(`${kind} failure`)
      expect(fake.received).toHaveLength(1)
      expect(env.sleepCalls).toEqual([])
    }

    // Never leaks relay baseUrl or raw IP:port in chat error replies
    const leakFake = createFakeAi([
      errorStep(makeAiError('network', 'cannot reach Gemini2 at http://47.100.126.233:16655: ECONNRESET')),
      errorStep(makeAiError('network', 'cannot reach Gemini2 at http://47.100.126.233:16655: ECONNRESET')),
      errorStep(makeAiError('network', 'cannot reach Gemini2 at http://47.100.126.233:16655: ECONNRESET')),
    ])
    const leakManager = env.makeManager(leakFake.ai)
    const leakSession = leakManager.open('qq:100/private:noleak', env.binding)
    const leakOutcome = await leakManager.submit(leakSession, 'try')
    if (leakOutcome === 'queued') throw new Error('unexpected queued')
    expect(leakOutcome.reason).toBe('error')
    expect(leakOutcome.text).toContain('连不上 AI：cannot reach Gemini2: ECONNRESET')
    expect(leakOutcome.text).not.toContain('47.100.126.233')
    expect(leakOutcome.text).not.toContain('16655')
    expect(leakOutcome.text).not.toContain('http://')
  })

  it('enforces SessionManager maxConcurrent and invokes onWait for queued sessions', async () => {
    const env = await createEnv()
    const firstEntered = deferred()
    const releaseFirst = deferred()
    const secondEntered = deferred()

    const fake = createFakeAi([
      answerStep({ text: 'first-done' }, async () => {
        firstEntered.resolve()
        await releaseFirst.promise
      }),
      answerStep({ text: 'second-done' }, async () => {
        secondEntered.resolve()
      }),
    ])

    const manager = env.makeManager(fake.ai, { maxConcurrent: () => 1 })
    const s1 = manager.open('qq:100/private:c1', env.binding)
    const s2 = manager.open('qq:100/private:c2', env.binding)

    const onWait1 = vi.fn()
    const onWait2 = vi.fn()

    const p1 = manager.submit(s1, 'job 1', onWait1)
    if (p1 === 'queued') throw new Error('unexpected queued')
    await firstEntered.promise
    expect(onWait1).not.toHaveBeenCalled()

    const p2 = manager.submit(s2, 'job 2', onWait2)
    if (p2 === 'queued') throw new Error('unexpected queued')

    // Give microtasks a tick so s2 enters acquire()
    await Promise.resolve()
    expect(onWait2).toHaveBeenCalledTimes(1)
    expect(fake.received).toHaveLength(1)

    releaseFirst.resolve()
    const [r1, r2] = await Promise.all([p1, p2])
    await secondEntered.promise

    expect(r1.reason).toBe('done')
    expect(r1.text).toBe('first-done')
    expect(r2.reason).toBe('done')
    expect(r2.text).toBe('second-done')
    expect(fake.received).toHaveLength(2)
  })

  it('allows stopping a session while it is waiting on the concurrency limit', async () => {
    const env = await createEnv()
    const firstEntered = deferred()
    const releaseFirst = deferred()

    const fake = createFakeAi([
      answerStep({ text: 'first-done' }, async () => {
        firstEntered.resolve()
        await releaseFirst.promise
      }),
      answerStep({ text: 'third-done' }),
    ])

    const manager = env.makeManager(fake.ai, { maxConcurrent: () => 1 })
    const s1 = manager.open('qq:100/private:w1', env.binding)
    const s2 = manager.open('qq:100/private:w2', env.binding)
    const s3 = manager.open('qq:100/private:w3', env.binding)

    const p1 = manager.submit(s1, 'job 1')
    if (p1 === 'queued') throw new Error('unexpected queued')
    await firstEntered.promise

    const onWait2 = vi.fn()
    const p2 = manager.submit(s2, 'job 2', onWait2)
    if (p2 === 'queued') throw new Error('unexpected queued')
    await Promise.resolve()
    expect(onWait2).toHaveBeenCalledTimes(1)

    // Cancel s2 while waiting; it should resolve stopped immediately and not consume a slot
    expect(manager.stop(s2)).toBe(true)
    const r2 = await p2
    expect(r2.reason).toBe('stopped')
    expect(r2.steps).toBe(0)

    const p3 = manager.submit(s3, 'job 3')
    if (p3 === 'queued') throw new Error('unexpected queued')
    releaseFirst.resolve()

    const [r1, r3] = await Promise.all([p1, p3])
    expect(r1.reason).toBe('done')
    expect(r3.reason).toBe('done')
    expect(r3.text).toBe('third-done')
  })
})

describe('SessionStore (JSONL persistence & recovery)', () => {
  it('persists session events to JSONL and restores history, reasoning, todo, and usage across restarts', async () => {
    const env = await createEnv()
    const sessionsDir = path.join(env.dir, 'sessions')
    const store1 = new SessionStore(sessionsDir)

    const fake1 = createFakeAi([
      answerStep({
        reasoning: 'check status plugin',
        text: '正在开发 status 插件',
        usage: { input: 300, output: 80 },
      }),
    ])
    const manager1 = env.makeManager(fake1.ai, { store: store1 })
    const s1 = manager1.open('qq:100/private:owner', env.binding)
    s1.setTodo([{ content: '写 status/src/index.ts', status: 'in_progress' }])
    const t1 = manager1.submit(s1, '帮我写一个 status 插件')
    if (t1 === 'queued') throw new Error('unexpected queued')
    expect((await t1).reason).toBe('done')
    await store1.flush()
    manager1.dispose()

    // Simulate restart with a brand new SessionStore & SessionManager on the same sessionsDir
    const store2 = new SessionStore(sessionsDir)
    const fake2 = createFakeAi([
      answerStep({ text: '继续写 status 插件', usage: { input: 450, output: 60 } }),
    ])
    const manager2 = env.makeManager(fake2.ai, { store: store2 })
    const s2 = manager2.open('qq:100/private:owner', env.binding)

    expect(s2.id).toBe(s1.id)
    expect(s2.usage).toEqual({ input: 300, output: 80 })
    expect(s2.todo).toEqual([{ content: '写 status/src/index.ts', status: 'in_progress' }])

    const t2 = manager2.submit(s2, '继续')
    if (t2 === 'queued') throw new Error('unexpected queued')
    expect((await t2).text).toBe('继续写 status 插件')
    await store2.flush()

    // Second model call saw the full restored history including reasoning
    expect(fake2.received[0].messages).toEqual([
      { role: 'system', content: expect.any(String) },
      { role: 'user', content: '帮我写一个 status 插件' },
      { role: 'assistant', content: '正在开发 status 插件', reasoning: 'check status plugin' },
      { role: 'user', content: '继续' },
    ])

    // Opening a fresh session (/new) creates a newer JSONL file which wins on the next restart
    await new Promise(resolve => setTimeout(resolve, 10))
    const sFresh = manager2.open('qq:100/private:owner', env.binding, true)
    expect(sFresh.id).not.toBe(s1.id)
    await store2.flush()

    const store3 = new SessionStore(sessionsDir)
    const manager3 = env.makeManager(createFakeAi([]).ai, { store: store3 })
    const s3 = manager3.open('qq:100/private:owner', env.binding)
    expect(s3.id).toBe(sFresh.id)
    expect(s3.messages()).toEqual([])
  })

  it('repairs interrupted tool calls and tolerates a truncated trailing JSONL line on recovery', async () => {
    const env = await createEnv()
    const sessionsDir = path.join(env.dir, 'sessions')
    const store = new SessionStore(sessionsDir)

    const crashedId = 'crashed-session-1'
    const rawLines = [
      JSON.stringify({ type: 'session/start', id: crashedId, chat: 'qq:100/private:crash', model: 'm', time: 1000 }),
      JSON.stringify({ type: 'user', content: '写插件', time: 1001 }),
      JSON.stringify({
        type: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 'read', arguments: '{"path":"a.ts"}' },
          { id: 'c2', name: 'write', arguments: '{"path":"b.ts","content":"x"}' },
        ],
        time: 1002,
      }),
      JSON.stringify({ type: 'tool', toolCallId: 'c1', name: 'read', content: '1\thi', isError: false, time: 1003 }),
      // Simulate power loss leaving a half-written JSON line
      '{"type":"tool","toolCallId":"c2",',
    ].join('\n')
    await writeFile(store.fileOf(crashedId), rawLines, 'utf8')

    expect(parseJsonl(rawLines)).toHaveLength(4)
    const repairs = repairEvents(parseJsonl(rawLines), 2000)
    expect(repairs).toEqual([
      {
        type: 'tool',
        toolCallId: 'c2',
        name: 'write',
        content: '已取消：服务重启，这个调用没有执行完',
        isError: true,
        time: 2000,
      },
      { type: 'turn/end', reason: 'interrupted', time: 2000 },
    ])

    const fake = createFakeAi([answerStep({ text: '已恢复并继续' })])
    const manager = env.makeManager(fake.ai, { store })
    const restored = manager.open('qq:100/private:crash', env.binding)
    await store.flush()

    const turn = manager.submit(restored, '继续')
    if (turn === 'queued') throw new Error('unexpected queued')
    expect((await turn).text).toBe('已恢复并继续')

    // Every assistant toolCall has a matching tool message before the new user message
    const msgs = fake.received[0].messages
    expect(msgs.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool', 'user'])
    const repairedTool = msgs[4]
    expect(repairedTool.role).toBe('tool')
    if (repairedTool.role === 'tool') {
      expect(repairedTool.toolCallId).toBe('c2')
      expect(String(repairedTool.content)).toContain('服务重启')
    }
    expect(restored.events.some(e => e.type === 'turn/end' && e.reason === 'interrupted')).toBe(true)
  })

  it('strips large base64 images on disk, trims JSONL files on compaction, and prunes old sessions beyond maxSessions', async () => {
    const env = await createEnv()
    const sessionsDir = path.join(env.dir, 'sessions')
    const store = new SessionStore(sessionsDir, { maxSessions: () => 2 })

    // 1. Large base64 image is kept in memory for the live session but omitted from disk JSONL
    const bigImg = `data:image/png;base64,${'A'.repeat(20_000)}`
    store.append('s-media', { type: 'session/start', id: 's-media', chat: 'qq:1/private:m', model: 'm', time: 1000 })
    store.append('s-media', {
      type: 'user',
      content: [{ type: 'text', text: '看看截图' }, { type: 'image', url: bigImg }],
      time: 1001,
    })
    await store.flush()
    const diskRaw = await readFile(store.fileOf('s-media'), 'utf8')
    expect(diskRaw.length).toBeLessThan(2000)
    expect(diskRaw).toContain('图片已省略')

    // 2. Compaction physically trims old events from the JSONL file while preserving todo and adjusted upTo
    store.append('s-comp', { type: 'session/start', id: 's-comp', chat: 'qq:1/private:c', model: 'm', time: 2000 })
    store.append('s-comp', { type: 'user', content: 'old question 1', time: 2001 })
    store.append('s-comp', { type: 'assistant', content: 'old answer 1', time: 2002 })
    store.append('s-comp', { type: 'todo', items: [{ content: 'Keep me', status: 'in_progress' }], time: 2003 })
    store.append('s-comp', { type: 'user', content: 'recent question', time: 2004 })
    store.append('s-comp', { type: 'assistant', content: 'recent answer', time: 2005 })
    store.append('s-comp', { type: 'compaction', summary: 'summarized old turn', upTo: 4, time: 2006 })
    await store.flush()

    const trimmed = store.loadById('s-comp')!
    expect(trimmed.events.some(e => e.type === 'user' && e.content === 'old question 1')).toBe(false)
    expect(trimmed.events.some(e => e.type === 'todo')).toBe(true)
    const comp = trimmed.events.find(e => e.type === 'compaction')!
    expect(comp.type === 'compaction' && comp.summary).toBe('summarized old turn')
    const manager = env.makeManager(createFakeAi([]).ai, { store })
    const restored = manager.open('qq:1/private:c', env.binding)
    expect(restored.todo).toEqual([{ content: 'Keep me', status: 'in_progress' }])
    expect(restored.messages().map(m => m.content)).toEqual([
      '[较早对话的摘要]\nsummarized old turn',
      'recent question',
      'recent answer',
    ])

    // 3. Creating a 3rd session prunes the oldest (s-media) when maxSessions=2
    store.append('s-newest', { type: 'session/start', id: 's-newest', chat: 'qq:1/private:n', model: 'm', time: Date.now() + 10_000 })
    await store.flush()
    expect(store.listAll().map(s => s.id)).toEqual(['s-newest', 's-comp'])

    // 4. maxSessions = 0 disables disk writes completely
    const memOnlyDir = path.join(env.dir, 'sessions-mem')
    const memStore = new SessionStore(memOnlyDir, { maxSessions: () => 0 })
    memStore.append('s-0', { type: 'session/start', id: 's-0', chat: 'qq:1/private:z', model: 'm', time: 4000 })
    await memStore.flush()
    expect(memStore.listAll()).toEqual([])
    expect(memStore.loadLatest('qq:1/private:z')).toBeUndefined()
  })

  it('includes built-in persona in default systemPrompt and replaces it cleanly when legacy persona is passed', () => {
    const plain = systemPrompt({ workspace: '/tmp/ws', readonlyDirs: [] })
    expect(plain).toContain('人设与风格要求')
    expect(plain).toContain('你要当做一个很懂梗接梗的人')

    const withPersona = systemPrompt({ workspace: '/tmp/ws', readonlyDirs: [], persona: '  你是可爱的莉莉娅，说话活泼简洁。  ' })
    expect(withPersona).toContain('人设与风格要求')
    expect(withPersona).toContain('你是可爱的莉莉娅，说话活泼简洁。')
    expect(withPersona).not.toContain('你要当做一个很懂梗接梗的人')
  })

  it('allows overriding the entire system prompt via template with placeholders', () => {
    const custom = systemPrompt({
      workspace: 'C:\\bot\\ws',
      readonlyDirs: ['C:\\docs\\a', 'C:\\docs\\b'],
      template: '你是群聊助手。目录={{workspace}}；资料={{readonlyDirs}}',
    })
    expect(custom).toBe('你是群聊助手。目录=C:/bot/ws；资料=只读资料目录：C:/docs/a、C:/docs/b')
    expect(custom).not.toContain('安全与边界')

    const fallback = systemPrompt({ workspace: '/tmp/ws', readonlyDirs: [], template: '   ' })
    expect(fallback).toContain('你是运行在 LuckyLillia 机器人框架内的 Harness')
    expect(fallback).toContain('开发区：/tmp/ws')
  })
})

describe('AgentSession as other plugins see it', () => {
  it('byOwner and userId follow the running turn, and are not an owner between turns', () => {
    const session = new AgentSession('ntqq:1/group:2', process.cwd(), 'model', {
      send: async () => {},
      approve: async () => ({ decision: 'allowed' }),
    })
    expect(session.byOwner).toBe(false)
    expect(session.userId).toBeUndefined()
    session.turn = { controller: new AbortController(), step: 0, tokens: 0, byOwner: true, userId: '10001' }
    expect(session.byOwner).toBe(true)
    expect(session.userId).toBe('10001')
    session.turn.byOwner = false
    expect(session.byOwner).toBe(false)
    session.turn = undefined
    expect(session.byOwner).toBe(false)
  })

  it('tracks prompt cache read/write tokens across DailyBudget and formats hit rates cleanly', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'harness-cache-budget-'))
    const file = path.join(dir, 'daily.json')
    try {
      const budget = new DailyBudget(file, () => 0)
      await budget.add(1200, { input: 1000, output: 200, cacheRead: 750, cacheWrite: 100, model: 'gemini-4-hydrogen' })
      const snap = await budget.snapshot()
      expect(snap.cacheRead).toBe(750)
      expect(snap.cacheWrite).toBe(100)
      expect(snap.models['gemini-4-hydrogen']).toMatchObject({ input: 1000, output: 200, cacheRead: 750, cacheWrite: 100, calls: 1 })
      expect(formatCacheSummary(1000, 750, 100)).toBe('，缓存命中 750 · 75.0%，缓存写入 100')
      expect(formatCacheSummary(1000, 0, 0)).toBe('')

      // Reload from disk preserves cache stats
      const reloaded = new DailyBudget(file, () => 0)
      const snap2 = await reloaded.snapshot()
      expect(snap2.cacheRead).toBe(750)
      expect(snap2.cacheWrite).toBe(100)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
