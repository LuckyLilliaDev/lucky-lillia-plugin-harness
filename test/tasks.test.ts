import { Schema } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { afterEach, describe, expect, it } from 'vitest'
import type { AiProvider, ChatMessage, ChatOptions, ChatResult, StreamChunk, ToolCall } from '../src/ai.js'
import { DailyBudget } from '../src/agent/budget.js'
import { AgentSession, type ChatBinding, type ReplyRef } from '../src/agent/session.js'
import { BackgroundTaskManager, formatMilestoneText, MAX_PROGRESS_CHARS } from '../src/agent/tasks.js'
import { ToolExecutor, ToolRegistry } from '../src/tools-service/index.js'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await fn()
  }
})

function deferred<T = void>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

interface Step {
  text?: string
  toolCalls?: ToolCall[]
  beforeYield?: () => Promise<void>
}

function scriptedAi(steps: Step[]): AiProvider {
  const queue = [...steps]
  return {
    list: () => [{ name: 'OpenAI2', models: ['gpt-6-astra'], proxy: false, tools: true }],
    get: () => ({ name: 'OpenAI2', models: ['gpt-6-astra'], proxy: false, tools: true }),
    async chat() { throw new Error('unexpected') },
    async *stream() { throw new Error('unexpected') },
    async *streamChat(_input: string | ChatMessage[], options?: ChatOptions): AsyncIterable<StreamChunk> {
      const step = queue.shift()
      if (!step) throw new Error('exhausted')
      if (step.beforeYield) await step.beforeYield()
      if (options?.signal?.aborted) throw new Error('aborted')
      const result: ChatResult = {
        text: step.text ?? '',
        ai: 'OpenAI2',
        model: 'gpt-6-astra',
        usage: { input: 100, output: 40 },
        ...(step.toolCalls?.length ? { toolCalls: step.toolCalls } : {}),
        raw: {},
      }
      if (step.text) yield { type: 'text', text: step.text }
      for (const call of step.toolCalls ?? []) yield { type: 'tool-call', call }
      yield { type: 'done', result }
    },
  }
}

describe('BackgroundTaskManager (parallel background tasks + 25% <=30-char milestones)', () => {
  it('formatMilestoneText always stays within 30 characters without task ID prefix', () => {
    const samples = [
      formatMilestoneText(25, '模型深度思考中'),
      formatMilestoneText(50, '正在渲染高清鹈鹕骑钻石自行车三维模型图片以及后期光影处理与抗锯齿导出'),
      formatMilestoneText(75, '  构建 并 测试 全部 插件 模块  '),
    ]
    for (const text of samples) {
      expect([...text].length).toBeLessThanOrEqual(MAX_PROGRESS_CHARS)
      expect(text).toMatch(/^(25|50|75)% /)
      expect(text).not.toMatch(/^#/)
    }
  })

  it('emits 25%/50%/75% milestones (each <=20 chars) and delivers final result quoting original message', async () => {
    const app: TestApp = await createTestApp()
    cleanups.push(() => app.dispose())
    if (!app.ctx.get('tools', false)) await app.ctx.plugin(ToolRegistry)
    const tools = new ToolExecutor(app.ctx, () => app.ctx.get('tools'), { current: { defaultPolicy: 'allow', policies: {}, outputLimit: 20_000 } })

    app.ctx.tool({
      name: 'step_work',
      description: 'Dummy work step',
      parameters: Schema.object({ n: Schema.number().required() }),
      readonly: true,
      async execute({ n }) {
        return { content: `done ${n}` }
      },
    })

    const sent: Array<{ text: string; reply?: ReplyRef }> = []
    const binding: ChatBinding = {
      send: async (text, reply) => { sent.push({ text, reply }) },
      approve: async () => ({ allowed: true }),
    }
    const parent = new AgentSession('qq:bot/g1#u:owner1', '/tmp/ws', 'Claude/opus', binding, { isGroup: true })
    parent.turn = {
      controller: new AbortController(),
      step: 1,
      tokens: 0,
      byOwner: true,
      reply: { messageId: 'msg-origin', referrer: 'ref-origin' },
    }

    const ai = scriptedAi([
      { toolCalls: [{ id: 'c1', name: 'step_work', arguments: '{"n":1}' }] },
      { toolCalls: [{ id: 'c2', name: 'step_work', arguments: '{"n":2}' }] },
      { toolCalls: [{ id: 'c3', name: 'step_work', arguments: '{"n":3}' }] },
      { text: '全部画好了：![图](draw/pelican.png)' },
    ])

    const manager = new BackgroundTaskManager({ tickIntervalMs: 50_000 })
    cleanups.push(async () => manager.dispose())

    const started = manager.start({
      parent,
      ai: 'OpenAI2',
      model: 'gpt-6-astra',
      label: 'OpenAI2/gpt-6-astra',
      task: '画鹈鹕骑车',
      maxSteps: 4,
      deps: {
        ai: () => ai,
        tools,
        system: () => 'sys',
        settings: () => ({ maxSteps: 10, turnTokenBudget: 100_000 }),
        daily: new DailyBudget(undefined, () => 0),
      },
    })
    expect(started.status).toBe('running')
    await manager.idle()

    const milestones = sent.filter(m => /^(25|50|75)% /.test(m.text))
    expect(milestones.map(m => m.text.match(/(25|50|75)%/)?.[0])).toEqual(['25%', '50%', '75%'])
    for (const m of milestones) {
      expect([...m.text].length).toBeLessThanOrEqual(MAX_PROGRESS_CHARS)
      expect(m.reply).toEqual({ messageId: 'msg-origin', referrer: 'ref-origin' })
    }

    const finalMsg = sent.at(-1)!
    expect(finalMsg.text).toContain('后台任务 #1 完成')
    expect(finalMsg.text).toContain('![图](draw/pelican.png)')
    expect(finalMsg.reply).toEqual({ messageId: 'msg-origin', referrer: 'ref-origin' })
  })

  it('emits time-based 25%/50%/75% milestones during a slow single-step reasoning call and supports cancellation', async () => {
    const app: TestApp = await createTestApp()
    cleanups.push(() => app.dispose())
    if (!app.ctx.get('tools', false)) await app.ctx.plugin(ToolRegistry)
    const tools = new ToolExecutor(app.ctx, () => app.ctx.get('tools'), { current: { defaultPolicy: 'allow', policies: {}, outputLimit: 20_000 } })

    const sent: string[] = []
    const binding: ChatBinding = {
      send: async text => { sent.push(text) },
      approve: async () => ({ allowed: true }),
    }
    const parent = new AgentSession('qq:bot/g1#u:owner1', '/tmp/ws', 'Claude/opus', binding)
    parent.turn = { controller: new AbortController(), step: 1, tokens: 0, byOwner: true }

    const hold = deferred()
    const ai = scriptedAi([
      {
        text: 'slow result',
        async beforeYield() {
          await hold.promise
        },
      },
    ])

    const manager = new BackgroundTaskManager({ tickIntervalMs: 60 })
    cleanups.push(async () => manager.dispose())

    manager.start({
      parent,
      ai: 'OpenAI2',
      model: 'gpt-6-astra',
      label: 'OpenAI2/gpt-6-astra',
      task: '深度推理',
      estimatedMs: 1000,
      deps: {
        ai: () => ai,
        tools,
        system: () => 'sys',
        settings: () => ({ maxSteps: 5, turnTokenBudget: 100_000 }),
        daily: new DailyBudget(undefined, () => 0),
      },
    })

    // Wait enough for 25% (250ms) and 50% (500ms) time-based milestones
    await new Promise(resolve => setTimeout(resolve, 620))
    expect(sent.some(t => t.startsWith('25% '))).toBe(true)
    expect(sent.some(t => t.startsWith('50% '))).toBe(true)
    for (const msg of sent) expect([...msg].length).toBeLessThanOrEqual(MAX_PROGRESS_CHARS)

    // Cancel running task cleanly
    const cancelled = manager.cancel('1')
    expect(cancelled?.status).toBe('cancelled')
    hold.resolve()
    await manager.idle()
    expect(manager.list()[0].status).toBe('cancelled')
  })
})
