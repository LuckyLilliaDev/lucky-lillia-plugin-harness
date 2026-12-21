import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Schema } from '@luckylillia-dev/plugin-sdk'
import { createTestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { afterEach, describe, expect, it } from 'vitest'
import type { AiProvider, ChatMessage, ChatOptions, ChatResult, StreamChunk, ToolCall } from '../src/ai.js'
import { DailyBudget } from '../src/agent/budget.js'
import { SessionManager, SessionStore, type ChatBinding } from '../src/agent/index.js'
import type { SessionEvent } from '../src/agent/session.js'
import { ApprovalGate } from '../src/chat/approval.js'
import { Owners } from '../src/chat/owners.js'
import type { ApprovalRequest } from '../src/tools-service/guard.js'
import { ToolExecutor, ToolRegistry } from '../src/tools-service/index.js'
import type { ToolDefinition } from '../src/types.js'
import { createHarnessApiHandler } from '../src/webui/api.js'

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

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

async function makeTempDir(prefix = 'harness-webui-api-test-'): Promise<string> {
  const raw = await mkdtemp(path.join(os.tmpdir(), prefix))
  const dir = await realpath(raw)
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function makeToolDef(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: 'sample_tool',
    description: 'Sample tool description',
    parameters: Schema.object({}),
    policy: 'ask',
    execute: async () => ({ content: 'ok' }),
    ...overrides,
  }
}

interface ScriptStep {
  text?: string
  toolCalls?: ToolCall[]
  usage?: { input: number; output: number }
  beforeYield?: (messages: ChatMessage[], options?: ChatOptions) => Promise<void>
}

function createScriptedAi(steps: ScriptStep[]): AiProvider {
  const queue = [...steps]
  return {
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
}

async function setupApiEnv(options: { script?: ScriptStep[]; owners?: string[]; dailyBudget?: number } = {}) {
  const app = await createTestApp()
  app.commands.owners = options.owners ?? ['owner1', 'owner2']

  const dir = await makeTempDir()
  const workspace = path.join(dir, 'workspace')
  const sessionsDir = path.join(dir, 'sessions')
  const store = new SessionStore(sessionsDir)
  const dailyBudgetLimit = options.dailyBudget ?? 500_000
  const daily = new DailyBudget(path.join(dir, 'daily-budget.json'), () => dailyBudgetLimit)

  if (!app.ctx.get('tools', false)) await app.ctx.plugin(ToolRegistry)
  const tools = new ToolExecutor(app.ctx, () => app.ctx.get('tools'), { current: { policies: {}, outputLimit: 30_000 } })
  const ai = createScriptedAi(options.script ?? [])
  const manager = new SessionManager({
    workspace,
    model: () => 'fake/fake-model',
    maxConcurrent: () => 2,
    ai: () => ai,
    tools,
    system: () => 'system prompt',
    settings: () => ({ ai: 'fake', model: 'fake-model', maxSteps: 10, turnTokenBudget: 100_000 }),
    daily,
    store,
  })
  const approvals = new ApprovalGate(() => 10_000)
  const owners = new Owners(app.ctx)

  const handle = createHarnessApiHandler({
    tools,
    manager,
    approvals,
    owners,
    daily,
    dailyBudget: () => dailyBudgetLimit,
    store,
  })

  cleanups.push(async () => {
    approvals.dispose()
    manager.dispose()
    await manager.idle()
    await store.flush()
    await app.ctx.registry.delete(ToolRegistry)
    await app.dispose()
  })

  const callJson = async (pathname: string, init?: RequestInit) => {
    const res = await handle(new Request(`http://localhost${pathname}`, init))
    const body = await res.json() as { success: boolean; message?: string; data?: any }
    return { status: res.status, body }
  }

  return { app, dir, store, daily, tools, manager, approvals, owners, handle, callJson }
}

async function writeDiskSession(store: SessionStore, id: string, events: SessionEvent[]) {
  const content = `${events.map(event => JSON.stringify(event)).join('\n')}\n`
  await writeFile(store.fileOf(id), content, 'utf8')
}

describe('SessionStore extensions', () => {
  it('supports listAll, loadById, delete, and rejects unsafe IDs', async () => {
    const dir = await makeTempDir('harness-store-ext-')
    const store = new SessionStore(dir)

    await writeDiskSession(store, 'older-session', [
      { type: 'session/start', id: 'older-session', chat: 'ntqq:1/private:u1', model: 'm1', time: 1000 },
      { type: 'user', content: 'first prompt', time: 1500 },
      { type: 'assistant', content: 'first answer', usage: { input: 10, output: 5 }, time: 2000 },
    ])
    await writeDiskSession(store, 'newer-session', [
      { type: 'session/start', id: 'newer-session', chat: 'ntqq:1/g99', model: 'm2', isGroup: true, time: 3000 },
      { type: 'user', content: [{ type: 'text', text: 'check screenshot' }, { type: 'image', url: 'data:image/png;base64,AAA' }], time: 3500 },
      { type: 'assistant', content: 'looks good', usage: { input: 40, output: 20 }, time: 4000 },
    ])

    const all = store.listAll()
    expect(all.map(s => s.id)).toEqual(['newer-session', 'older-session'])
    expect(all[0]).toMatchObject({
      id: 'newer-session',
      chat: 'ntqq:1/g99',
      model: 'm2',
      isGroup: true,
      createdAt: 3000,
      updatedAt: 4000,
      eventCount: 3,
      usage: { input: 40, output: 20 },
      lastUser: 'check screenshot [图片]',
    })
    expect(all[1]).toMatchObject({
      id: 'older-session',
      isGroup: false,
      usage: { input: 10, output: 5 },
      lastUser: 'first prompt',
    })

    expect(store.loadById('older-session')?.events).toHaveLength(3)
    expect(store.loadById('../escape')).toBeUndefined()
    expect(store.loadById('a/b')).toBeUndefined()
    expect(store.loadById('a\\b')).toBeUndefined()
    expect(store.loadById('bad\0id')).toBeUndefined()

    expect(store.delete('../escape')).toBe(false)
    expect(store.delete('nonexistent')).toBe(false)
    expect(store.delete('older-session')).toBe(true)
    expect(store.loadById('older-session')).toBeUndefined()
    expect(store.listAll().map(s => s.id)).toEqual(['newer-session'])
  })
})

describe('WebUI Harness API', () => {
  it('GET /api/harness/tools and GET /api/harness/status return registered tools and runtime stats', async () => {
    const env = await setupApiEnv({ owners: ['owner1', 'owner2'], dailyBudget: 250_000 })
    env.app.ctx.tool(makeToolDef({
      name: 'read_info',
      description: 'Reads info',
      readonly: true,
      policy: 'allow',
    }))
    env.app.ctx.tool(makeToolDef({
      name: 'plugin_deploy',
      description: 'Deploys plugin',
      readonly: false,
      policy: 'ask',
      sessionApproval: false,
    }))
    await env.daily.add(1234)

    const toolsRes = await env.callJson('/api/harness/tools')
    expect(toolsRes.status).toBe(200)
    expect(toolsRes.body.success).toBe(true)
    expect(toolsRes.body.data.tools).toEqual([
      {
        name: 'plugin_deploy',
        description: 'Deploys plugin',
        readonly: false,
        defaultPolicy: 'ask',
        sessionApproval: false,
      },
      {
        name: 'read_info',
        description: 'Reads info',
        readonly: true,
        defaultPolicy: 'allow',
        sessionApproval: true,
      },
    ])

    const binding: ChatBinding = { send: async () => {}, approve: async () => ({ allowed: true }) }
    const session = env.manager.open('ntqq:1/private:owner1', binding)
    const pendingPromise = env.approvals.ask(
      session.chat,
      session,
      {
        tool: makeToolDef({ name: 'plugin_deploy', sessionApproval: false }),
        call: { id: 'c1', name: 'plugin_deploy', arguments: '{}' },
        args: {},
        text: 'Deploy demo',
        signal: new AbortController().signal,
      },
      async () => {},
    )

    const statusRes = await env.callJson('/api/harness/status')
    expect(statusRes.status).toBe(200)
    expect(statusRes.body).toEqual({
      success: true,
      data: {
        ownersCount: 2,
        activeSessions: 1,
        runningSessions: 0,
        pendingApprovals: 1,
        dailySpent: 1234,
        dailyBudget: 250_000,
      },
    })

    env.approvals.dispose()
    await pendingPromise

    const notFound = await env.callJson('/api/harness/unknown')
    expect(notFound.status).toBe(404)
    expect(notFound.body.success).toBe(false)
  })

  it('GET /api/harness/sessions merges live and disk sessions and GET /api/harness/sessions/:id returns details + sanitizes huge images', async () => {
    const env = await setupApiEnv()
    const now = Date.now()
    const bigDataUrl = `data:image/png;base64,${'A'.repeat(550 * 1024)}`
    const smallDataUrl = 'data:image/png;base64,iVBORw0KGgo='

    await writeDiskSession(env.store, 'disk-only-1', [
      { type: 'session/start', id: 'disk-only-1', chat: 'ntqq:1/private:old', model: 'disk/model', time: now - 10_000 },
      {
        type: 'user',
        content: [
          { type: 'text', text: 'check both images' },
          { type: 'image', url: smallDataUrl },
          { type: 'image', url: bigDataUrl },
        ],
        time: now - 9_000,
      },
      { type: 'todo', items: [{ content: 'Finish task', status: 'done' }], time: now - 8_500 },
      { type: 'assistant', content: 'done', usage: { input: 50, output: 15 }, time: now - 8_000 },
      { type: 'turn/end', reason: 'done', time: now - 7_500 },
    ])

    const binding: ChatBinding = { send: async () => {}, approve: async () => ({ allowed: true }) }
    const live = env.manager.open('ntqq:1/g100', binding, true, { isGroup: true })
    live.log({ type: 'user', content: 'live hello' })
    live.setTodo([{ content: 'Inspect logs', status: 'in_progress' }])
    live.usage.input = 300
    live.usage.output = 90
    live.turn = { controller: new AbortController(), step: 2, tokens: 390, status: 'reading logs' }
    live.queue.push('queued note')
    await env.store.flush()

    const listRes = await env.callJson('/api/harness/sessions')
    expect(listRes.status).toBe(200)
    const sessions = listRes.body.data.sessions
    expect(sessions).toHaveLength(2)
    // Deduplicated by id, sorted by updatedAt desc (live is newer)
    expect(sessions[0]).toMatchObject({
      id: live.id,
      chat: 'ntqq:1/g100',
      isGroup: true,
      active: true,
      running: true,
      step: 2,
      status: 'reading logs',
      queued: 1,
      usage: { input: 300, output: 90 },
      lastUser: 'live hello',
      todo: [{ content: 'Inspect logs', status: 'in_progress' }],
    })
    expect(sessions[1]).toMatchObject({
      id: 'disk-only-1',
      active: false,
      running: false,
      step: 0,
      usage: { input: 50, output: 15 },
      lastUser: 'check both images [图片] [图片]',
    })

    // Live session detail
    const liveDetail = await env.callJson(`/api/harness/sessions/${encodeURIComponent(live.id)}`)
    expect(liveDetail.status).toBe(200)
    expect(liveDetail.body.data.session.id).toBe(live.id)
    expect(liveDetail.body.data.session.running).toBe(true)
    expect(liveDetail.body.data.events.length).toBeGreaterThanOrEqual(3)

    // Disk-only session detail: small image preserved, >500KB image replaced with placeholder
    const diskDetail = await env.callJson('/api/harness/sessions/disk-only-1')
    expect(diskDetail.status).toBe(200)
    expect(diskDetail.body.data.session.todo).toEqual([{ content: 'Finish task', status: 'done' }])
    const userEvent = diskDetail.body.data.events.find((e: SessionEvent) => e.type === 'user')
    expect(userEvent.content[0]).toEqual({ type: 'text', text: 'check both images' })
    expect(userEvent.content[1]).toEqual({ type: 'image', url: smallDataUrl })
    expect(userEvent.content[2].type).toBe('text')
    expect(userEvent.content[2].text).toContain('[图片已省略')

    // Missing and path-traversal IDs return 404
    expect((await env.callJson('/api/harness/sessions/does-not-exist')).status).toBe(404)
    expect((await env.callJson('/api/harness/sessions/..%2Fsecret')).status).toBe(404)

    live.turn = undefined
  })

  it('POST /api/harness/sessions/:id/stop aborts a running turn and returns false when idle', async () => {
    const started = deferred()
    const env = await setupApiEnv({
      script: [
        {
          text: 'never completes',
          async beforeYield(_messages, options) {
            started.resolve()
            await new Promise<void>((_, reject) => {
              if (options?.signal?.aborted) return reject(new Error('aborted'))
              options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
            })
          },
        },
      ],
    })

    const binding: ChatBinding = { send: async () => {}, approve: async () => ({ allowed: true }) }
    const session = env.manager.open('ntqq:1/private:owner1', binding, true)

    // Idle session -> stopped: false
    const idleStop = await env.callJson(`/api/harness/sessions/${encodeURIComponent(session.id)}/stop`, { method: 'POST' })
    expect(idleStop.status).toBe(200)
    expect(idleStop.body).toEqual({ success: true, data: { stopped: false } })

    const turnPromise = env.manager.submit(session, 'run long task')
    expect(turnPromise).not.toBe('queued')
    await started.promise

    const runningStop = await env.callJson(`/api/harness/sessions/${encodeURIComponent(session.id)}/stop`, { method: 'POST' })
    expect(runningStop.status).toBe(200)
    expect(runningStop.body).toEqual({ success: true, data: { stopped: true } })

    const outcome = await (turnPromise as Promise<{ reason: string }>)
    expect(outcome.reason).toBe('stopped')
    await env.manager.idle()
  })

  it('DELETE /api/harness/sessions/:id closes live sessions and removes persisted JSONL files', async () => {
    const env = await setupApiEnv()
    const binding: ChatBinding = { send: async () => {}, approve: async () => ({ allowed: true }) }
    const live = env.manager.open('ntqq:1/private:owner1', binding, true)
    live.log({ type: 'user', content: 'to be deleted' })
    await env.store.flush()
    expect(existsSync(env.store.fileOf(live.id))).toBe(true)

    const delLive = await env.callJson(`/api/harness/sessions/${encodeURIComponent(live.id)}`, { method: 'DELETE' })
    expect(delLive.status).toBe(200)
    expect(delLive.body).toEqual({ success: true, data: { deleted: true } })
    expect(env.manager.of('ntqq:1/private:owner1')).toBeUndefined()
    expect(live.closed).toBe(true)
    expect(existsSync(env.store.fileOf(live.id))).toBe(false)

    // Deleting a disk-only session
    await writeDiskSession(env.store, 'disk-del', [
      { type: 'session/start', id: 'disk-del', chat: 'ntqq:1/private:old', model: 'm', time: 1000 },
    ])
    const delDisk = await env.callJson('/api/harness/sessions/disk-del', { method: 'DELETE' })
    expect(delDisk.status).toBe(200)
    expect(delDisk.body).toEqual({ success: true, data: { deleted: true } })
    expect(existsSync(env.store.fileOf('disk-del'))).toBe(false)

    // Deleting missing session returns deleted: false
    const delMissing = await env.callJson('/api/harness/sessions/missing-id', { method: 'DELETE' })
    expect(delMissing.status).toBe(200)
    expect(delMissing.body).toEqual({ success: true, data: { deleted: false } })
  })

  it('GET /api/harness/approvals and POST /api/harness/approvals/:id handle allow, deny, allow-session, and sessionApproval: false', async () => {
    const env = await setupApiEnv()
    const binding: ChatBinding = { send: async () => {}, approve: async () => ({ allowed: true }) }
    const session = env.manager.open('ntqq:1/private:owner1', binding, true)
    const sentToChat: string[] = []

    const askOne = (tool: ToolDefinition, text: string) => {
      const req: ApprovalRequest = {
        tool,
        call: { id: `call_${tool.name}`, name: tool.name, arguments: '{}' },
        args: {},
        text,
        signal: new AbortController().signal,
      }
      return env.approvals.ask(session.chat, session, req, async (msg) => { sentToChat.push(msg) })
    }

    const p1 = askOne(makeToolDef({ name: 'tool_allow', sessionApproval: true }), 'Allow me')
    const p2 = askOne(makeToolDef({ name: 'tool_deny', sessionApproval: true }), 'Deny me')
    const p3 = askOne(makeToolDef({ name: 'tool_session', sessionApproval: true }), 'Session allow me')
    const p4 = askOne(makeToolDef({ name: 'plugin_deploy', sessionApproval: false }), 'Deploy @harness/demo')

    const listRes = await env.callJson('/api/harness/approvals')
    expect(listRes.status).toBe(200)
    expect(listRes.body.data.approvals).toHaveLength(4)
    expect(listRes.body.data.approvals[0]).toMatchObject({
      id: '1',
      chat: 'ntqq:1/private:owner1',
      sessionId: session.id,
      tool: 'tool_allow',
      text: 'Allow me',
      sessionApproval: true,
    })
    expect(typeof listRes.body.data.approvals[0].createdAt).toBe('number')
    expect(listRes.body.data.approvals[3]).toMatchObject({
      id: '4',
      tool: 'plugin_deploy',
      sessionApproval: false,
    })

    // 1. allow
    const allowRes = await env.callJson('/api/harness/approvals/1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'allow' }),
    })
    expect(allowRes.status).toBe(200)
    expect(allowRes.body.success).toBe(true)
    expect(await p1).toEqual({ allowed: true })
    expect(sentToChat).toContain('已在 WebUI 同意 #1（tool_allow）')

    // 2. deny
    const denyRes = await env.callJson('/api/harness/approvals/2', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'deny' }),
    })
    expect(denyRes.status).toBe(200)
    expect(denyRes.body.success).toBe(true)
    expect(await p2).toEqual({ allowed: false, reason: '主人拒绝了这次操作' })
    expect(sentToChat).toContain('已在 WebUI 拒绝 #2（tool_deny）')

    // 3. allow-session on a tool permitting sessionApproval
    const sessionAllowRes = await env.callJson('/api/harness/approvals/3', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'allow-session' }),
    })
    expect(sessionAllowRes.status).toBe(200)
    expect(sessionAllowRes.body.success).toBe(true)
    expect(await p3).toEqual({ allowed: true })
    expect(session.allowed.has('tool_session')).toBe(true)
    expect(sentToChat).toContain('已在 WebUI 同意 #3（tool_session）')

    // 4. allow-session rejected when sessionApproval === false; stays pending so allow still succeeds
    const refusedRes = await env.callJson('/api/harness/approvals/4', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'allow-session' }),
    })
    expect(refusedRes.status).toBe(400)
    expect(refusedRes.body.success).toBe(false)
    expect(refusedRes.body.message).toContain('plugin_deploy 不能在本会话内批量放行')
    expect(session.allowed.has('plugin_deploy')).toBe(false)
    expect(env.approvals.list()).toHaveLength(1)

    const allowDeployRes = await env.callJson('/api/harness/approvals/4', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'allow' }),
    })
    expect(allowDeployRes.status).toBe(200)
    expect(await p4).toEqual({ allowed: true })
    expect(sentToChat).toContain('已在 WebUI 同意 #4（plugin_deploy）')

    // Invalid action, malformed JSON, and missing ID -> 400
    const badAction = await env.callJson('/api/harness/approvals/99', {
      method: 'POST',
      body: JSON.stringify({ action: 'invalid' }),
    })
    expect(badAction.status).toBe(400)

    const badJson = await env.callJson('/api/harness/approvals/99', {
      method: 'POST',
      body: '{not-json',
    })
    expect(badJson.status).toBe(400)

    const missingApproval = await env.callJson('/api/harness/approvals/99', {
      method: 'POST',
      body: JSON.stringify({ action: 'allow' }),
    })
    expect(missingApproval.status).toBe(400)
    expect(missingApproval.body.success).toBe(false)

    // Verify approval events logged with by: 'webui'
    const approvalEvents = session.events.filter(e => e.type === 'approval')
    expect(approvalEvents.map(e => ({ id: e.id, tool: e.tool, decision: e.decision, by: e.by }))).toEqual([
      { id: '1', tool: 'tool_allow', decision: 'allowed', by: 'webui' },
      { id: '2', tool: 'tool_deny', decision: 'denied', by: 'webui' },
      { id: '3', tool: 'tool_session', decision: 'allowed', by: 'webui' },
      { id: '4', tool: 'plugin_deploy', decision: 'allowed', by: 'webui' },
    ])
  })

  it('supports pagination for GET /api/harness/sessions and GET /api/harness/sessions/:id (including page=last)', async () => {
    const env = await setupApiEnv()
    const now = Date.now()
    for (let i = 1; i <= 5; i++) {
      await writeDiskSession(env.store, `sess-${i}`, [
        { type: 'session/start', id: `sess-${i}`, chat: `ntqq:1/private:u${i}`, model: 'm', time: now + i * 1000 },
        ...Array.from({ length: 12 }, (_, k) => ({
          type: 'user' as const,
          content: `msg-${k + 1}`,
          time: now + i * 1000 + k + 1,
        })),
      ])
    }

    const sPage1 = await env.callJson('/api/harness/sessions?page=1&pageSize=2')
    expect(sPage1.status).toBe(200)
    expect(sPage1.body.data.total).toBe(5)
    expect(sPage1.body.data.totalPages).toBe(3)
    expect(sPage1.body.data.page).toBe(1)
    expect(sPage1.body.data.sessions.map((s: any) => s.id)).toEqual(['sess-5', 'sess-4'])

    const sPage3 = await env.callJson('/api/harness/sessions?page=3&pageSize=2')
    expect(sPage3.body.data.sessions.map((s: any) => s.id)).toEqual(['sess-1'])

    // Session has 13 events (1 session/start + 12 user) -> 3 pages at pageSize=5
    const eFirst = await env.callJson('/api/harness/sessions/sess-1?page=1&pageSize=5')
    expect(eFirst.status).toBe(200)
    expect(eFirst.body.data.totalEvents).toBe(13)
    expect(eFirst.body.data.totalPages).toBe(3)
    expect(eFirst.body.data.page).toBe(1)
    expect(eFirst.body.data.offset).toBe(0)
    expect(eFirst.body.data.events).toHaveLength(5)

    const eLast = await env.callJson('/api/harness/sessions/sess-1?page=last&pageSize=5')
    expect(eLast.status).toBe(200)
    expect(eLast.body.data.page).toBe(3)
    expect(eLast.body.data.offset).toBe(10)
    expect(eLast.body.data.events).toHaveLength(3)
    expect(eLast.body.data.events.at(-1).content).toBe('msg-12')
  })
})
