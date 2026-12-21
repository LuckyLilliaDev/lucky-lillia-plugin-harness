import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Schema } from '@luckylillia-dev/plugin-sdk'
import { AgentSession, type ChatBinding } from '../src/agent/session.js'
import type { ToolCall } from '../src/ai.js'
import { CORE_TOOLS_ENTRY, coreHasTools, setupTools, ToolExecutor, ToolRegistry, type ToolSettings } from '../src/tools-service/index.js'
import { toJsonSchema } from '../src/tools-service/schema.js'
import { truncateResult, truncateText } from '../src/tools-service/truncate.js'
import type { AgentSession as PublicAgentSession, ToolDefinition } from '../src/types.js'
import { FakeCoreTools } from './fake-core-tools.js'

function makeCall(name: string, args: unknown = {}, id = 'call-1'): ToolCall {
  return {
    id,
    name,
    arguments: typeof args === 'string' ? args : JSON.stringify(args),
  }
}

function makeBinding(overrides: Partial<ChatBinding> = {}): ChatBinding {
  return {
    send: vi.fn(async () => {}),
    approve: vi.fn(async () => ({ allowed: true })),
    ...overrides,
  }
}

describe('toJsonSchema', () => {
  it('converts object with required and optional fields and sets additionalProperties false', () => {
    const schema = Schema.object({
      name: Schema.string().required(),
      age: Schema.number(),
    })
    expect(toJsonSchema(schema)).toEqual({
      type: 'object',
      properties: {
        name: { type: 'string' },
        age: { type: 'number' },
      },
      required: ['name'],
      additionalProperties: false,
      default: {},
    })
  })

  it('omits required array on object when all fields are optional', () => {
    const schema = Schema.object({
      note: Schema.string(),
    })
    expect(toJsonSchema(schema)).toEqual({
      type: 'object',
      properties: {
        note: { type: 'string' },
      },
      additionalProperties: false,
      default: {},
    })
  })

  it('converts string with pattern, min, and max', () => {
    const schema = Schema.string().pattern(/^[a-z]+$/).min(2).max(10)
    expect(toJsonSchema(schema)).toEqual({
      type: 'string',
      pattern: '^[a-z]+$',
      minLength: 2,
      maxLength: 10,
    })
  })

  it('converts number, integer step, and natural', () => {
    expect(toJsonSchema(Schema.number().min(-5).max(5))).toEqual({
      type: 'number',
      minimum: -5,
      maximum: 5,
    })
    expect(toJsonSchema(Schema.number().step(1))).toEqual({
      type: 'integer',
    })
    expect(toJsonSchema(Schema.natural())).toEqual({
      type: 'integer',
      minimum: 0,
    })
    expect(toJsonSchema(Schema.natural().min(1).max(100))).toEqual({
      type: 'integer',
      minimum: 1,
      maximum: 100,
    })
  })

  it('converts boolean, array, dict, and const', () => {
    expect(toJsonSchema(Schema.boolean())).toEqual({ type: 'boolean' })
    expect(toJsonSchema(Schema.array(Schema.string()).min(1).max(3))).toEqual({
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      maxItems: 3,
      default: [],
    })
    expect(toJsonSchema(Schema.dict(Schema.number()))).toEqual({
      type: 'object',
      additionalProperties: { type: 'number' },
      default: {},
    })
    expect(toJsonSchema(Schema.const('exact'))).toEqual({
      enum: ['exact'],
    })
  })

  it('converts union of constants to enum with inferred type', () => {
    expect(toJsonSchema(Schema.union(['a', 'b', 'c'] as const))).toEqual({
      type: 'string',
      enum: ['a', 'b', 'c'],
    })
    expect(toJsonSchema(Schema.union([1, 2, 3] as const))).toEqual({
      type: 'number',
      enum: [1, 2, 3],
    })
    expect(toJsonSchema(Schema.union([true, false] as const))).toEqual({
      type: 'boolean',
      enum: [true, false],
    })
    expect(toJsonSchema(Schema.union([Schema.const('a'), Schema.const(1)]))).toEqual({
      enum: ['a', 1],
    })
  })

  it('preserves description (string and locale object) and scalar default', () => {
    expect(toJsonSchema(Schema.string().description('simple text').default('hello'))).toEqual({
      type: 'string',
      description: 'simple text',
      default: 'hello',
    })
    expect(toJsonSchema(Schema.string().description({ zh: '中文说明', en: 'English desc' }))).toEqual({
      type: 'string',
      description: '中文说明',
    })
    expect(toJsonSchema(Schema.boolean().description({ en: 'English only' }).default(false))).toEqual({
      type: 'boolean',
      description: 'English only',
      default: false,
    })
  })

  it('throws on unsupported schema types and invalid unions', () => {
    expect(() => toJsonSchema(Schema.any())).toThrow(TypeError)
    expect(() => toJsonSchema(Schema.tuple([Schema.string()]))).toThrow(TypeError)
    expect(() => toJsonSchema(Schema.union([Schema.const('a'), Schema.string()]))).toThrow(TypeError)
    expect(() => toJsonSchema(Schema.union([]))).toThrow(TypeError)
  })
})

describe('truncateText and truncateResult', () => {
  it('leaves text unchanged when within or equal to limit', () => {
    expect(truncateText('hello', 10)).toBe('hello')
    expect(truncateText('hello', 5)).toBe('hello')
  })

  it('truncates text over limit with informative suffix', () => {
    const out = truncateText('abcdefghij', 4)
    expect(out.startsWith('abcd\n\n[')).toBe(true)
    expect(out).toContain('10')
    expect(out).toContain('4')
  })

  it('truncates string ToolResult while preserving metadata', () => {
    const res = truncateResult({ content: '0123456789', isError: true, details: { code: 1 } }, 5)
    expect(res.isError).toBe(true)
    expect(res.details).toEqual({ code: 1 })
    expect(typeof res.content).toBe('string')
    expect((res.content as string).startsWith('01234\n\n[')).toBe(true)
  })

  it('truncates text parts in ChatPart[] and preserves image parts', () => {
    const res = truncateResult({
      content: [
        { type: 'text', text: '123456' },
        { type: 'image', url: 'data:image/png;base64,AAAA' },
        { type: 'text', text: 'abcdef' },
      ],
    }, 8)

    expect(Array.isArray(res.content)).toBe(true)
    const parts = res.content as Array<{ type: string; text?: string; url?: string }>
    expect(parts[0]).toEqual({ type: 'text', text: '123456' })
    expect(parts[1]).toEqual({ type: 'image', url: 'data:image/png;base64,AAAA' })
    expect(parts[2].type).toBe('text')
    expect(parts[2].text?.startsWith('ab\n\n[')).toBe(true)
  })

  it('handles ChatPart[] when first text part already exceeds limit', () => {
    const res = truncateResult({
      content: [
        { type: 'text', text: 'abcdefghij' },
        { type: 'text', text: 'xyz' },
      ],
    }, 4)

    const parts = res.content as Array<{ type: string; text?: string }>
    expect(parts[0].text?.startsWith('abcd\n\n[')).toBe(true)
    expect(parts[1].text?.startsWith('\n\n[')).toBe(true)
    expect(parts[1].text).toContain('0')
  })
})

describe('ToolRegistry and ToolExecutor (harness\'s own registry)', () => {
  const contexts: Context[] = []
  let tools: ToolExecutor

  afterEach(async () => {
    while (contexts.length) {
      await contexts.pop()!.fiber.dispose()
    }
  })

  async function setup(overrides: Partial<ToolSettings> = {}) {
    const ctx = new Context()
    contexts.push(ctx)
    const settings: { current: ToolSettings } = {
      current: {
        policies: overrides.policies ?? {},
        outputLimit: overrides.outputLimit ?? 10_000,
      },
    }
    await ctx.plugin(ToolRegistry)
    tools = new ToolExecutor(ctx, () => ctx.get('tools'), settings)
    return { ctx, settings, tools }
  }

  function echoTool(overrides: Partial<ToolDefinition> = {}): ToolDefinition {
    return {
      name: 'echo',
      description: 'Echoes input text',
      parameters: Schema.object({
        text: Schema.string().required(),
      }),
      readonly: true,
      async execute({ text }) {
        return { content: text }
      },
      ...overrides,
    }
  }

  it('registers via ctx.tool() and ctx.tools.register(), sorts list() and specs(), and disposes cleanly', async () => {
    const { ctx } = await setup()
    const disposeZ = ctx.tool(echoTool({ name: 'zeta', description: '  Last tool  ' }))
    const disposeA = ctx.tools.register(echoTool({
      name: 'alpha',
      description: 'First tool',
      parameters: Schema.object({ text: Schema.string().required() }).description('root desc').default({ text: 'x' }),
    }))
    ctx.tool(echoTool({ name: 'mid', description: 'Middle tool' }))

    expect(ctx.tools.list().map(t => t.name)).toEqual(['alpha', 'mid', 'zeta'])
    expect(ctx.tools.specs().map(s => s.name)).toEqual(['alpha', 'mid', 'zeta'])

    const alphaSpec = ctx.tools.specs()[0]
    expect(alphaSpec.description).toBe('First tool')
    expect(alphaSpec.parameters).not.toHaveProperty('description')
    expect(alphaSpec.parameters).not.toHaveProperty('default')
    expect(ctx.tools.specs()[2].description).toBe('Last tool')

    disposeZ()
    expect(ctx.tools.list().map(t => t.name)).toEqual(['alpha', 'mid'])

    disposeA()
    expect(ctx.tools.list().map(t => t.name)).toEqual(['mid'])
  })

  it('removes tools automatically when a child plugin context is disposed', async () => {
    const { ctx } = await setup()
    ctx.tool(echoTool({ name: 'root_tool' }))

    const fiber = ctx.inject(['tools'], (child) => {
      child.tool(echoTool({ name: 'child_tool' }))
    })
    await fiber
    expect(ctx.tools.list().map(t => t.name)).toEqual(['child_tool', 'root_tool'])

    await fiber.dispose()
    expect(ctx.tools.list().map(t => t.name)).toEqual(['root_tool'])
  })

  it('rejects duplicate names, invalid names, empty description, and non-object schema', async () => {
    const { ctx } = await setup()
    ctx.tool(echoTool({ name: 'dup_tool' }))

    expect(() => ctx.tool(echoTool({ name: 'dup_tool' }))).toThrow(/registered already/)

    expect(() => ctx.tool(echoTool({ name: '' }))).toThrow(TypeError)
    expect(() => ctx.tool(echoTool({ name: '中文工具' }))).toThrow(TypeError)
    expect(() => ctx.tool(echoTool({ name: 'has space' }))).toThrow(TypeError)
    expect(() => ctx.tool(echoTool({ name: 'a'.repeat(65) }))).toThrow(TypeError)
    expect(() => ctx.tool(echoTool({ name: 'a.b' }))).toThrow(TypeError)

    // 64-character valid name is allowed
    expect(() => ctx.tool(echoTool({ name: 'a'.repeat(64) }))).not.toThrow()

    expect(() => ctx.tool(echoTool({ name: 'no_desc', description: '' }))).toThrow(TypeError)
    expect(() => ctx.tool(echoTool({ name: 'blank_desc', description: '   ' }))).toThrow(TypeError)

    expect(() => ctx.tool(echoTool({
      name: 'bad_schema',
      parameters: Schema.string() as unknown as Schema<any, any>,
    }))).toThrow(TypeError)

    expect(() => ctx.tool(echoTool({
      name: 'no_exec',
      execute: undefined as unknown as ToolDefinition['execute'],
    }))).toThrow(TypeError)
  })

  it('rejects forged sessions not created by harness', async () => {
    const { ctx } = await setup()
    ctx.tool(echoTool())
    const forged: PublicAgentSession = {
      id: 'fake',
      chat: 'qq:1/2',
      workspace: '/tmp',
      send: async () => {},
    }
    await expect(
      tools.execute(forged, makeCall('echo', { text: 'hi' }), new AbortController().signal),
    ).rejects.toThrow('harness tools only run in sessions harness made')
  })

  it('returns error listing available tools when tool name is unknown', async () => {
    const { ctx } = await setup()
    ctx.tool(echoTool({ name: 'alpha' }))
    ctx.tool(echoTool({ name: 'beta' }))
    const session = new AgentSession('qq:1/2', '/tmp', 'test-model', makeBinding())

    const res = await tools.execute(session, makeCall('missing', {}), new AbortController().signal)
    expect(res.isError).toBe(true)
    expect(res.content).toContain('missing')
    expect(res.content).toContain('alpha')
    expect(res.content).toContain('beta')
  })

  it('returns error for invalid JSON arguments or schema validation failure', async () => {
    const { ctx } = await setup()
    ctx.tool(echoTool())
    const session = new AgentSession('qq:1/2', '/tmp', 'test-model', makeBinding())

    const badJson = await tools.execute(session, makeCall('echo', '{not json'), new AbortController().signal)
    expect(badJson.isError).toBe(true)
    expect(badJson.content).toContain('JSON')

    const badArgs = await tools.execute(session, makeCall('echo', { text: 123 }), new AbortController().signal)
    expect(badArgs.isError).toBe(true)

    const missingRequired = await tools.execute(session, makeCall('echo', ''), new AbortController().signal)
    expect(missingRequired.isError).toBe(true)
  })

  it('supports harness/tool-before waterfall for blocking and rewriting arguments', async () => {
    const { ctx } = await setup()
    const execSpy = vi.fn(async ({ text }: { text: string }) => ({ content: `ran:${text}` }))
    ctx.tool(echoTool({ execute: execSpy }))
    const session = new AgentSession('qq:1/2', '/tmp', 'test-model', makeBinding())

    // Rewrite args
    const offRewrite = ctx.on('harness/tool-before', (event, next) => {
      event.args = { text: `rewritten:${event.args.text}` }
      return next()
    })
    const res1 = await tools.execute(session, makeCall('echo', { text: 'orig' }), new AbortController().signal)
    expect(res1.isError).toBeFalsy()
    expect(res1.content).toBe('ran:rewritten:orig')
    expect(execSpy).toHaveBeenCalledTimes(1)
    offRewrite()

    // Rewrite to invalid args fails re-validation
    const offBadRewrite = ctx.on('harness/tool-before', (event, next) => {
      event.args = { text: 999 }
      return next()
    })
    const resInvalid = await tools.execute(session, makeCall('echo', { text: 'orig' }), new AbortController().signal)
    expect(resInvalid.isError).toBe(true)
    expect(execSpy).toHaveBeenCalledTimes(1)
    offBadRewrite()

    // Block execution
    const offBlock = ctx.on('harness/tool-before', () => {
      return { block: true, reason: 'blocked by guard' }
    })
    const resBlocked = await tools.execute(session, makeCall('echo', { text: 'orig' }), new AbortController().signal)
    expect(resBlocked.isError).toBe(true)
    expect(resBlocked.content).toBe('blocked by guard')
    expect(execSpy).toHaveBeenCalledTimes(1)
    offBlock()
  })

  it('supports harness/tool-after waterfall to transform results before truncation', async () => {
    const { ctx } = await setup({ outputLimit: 10 })
    ctx.tool(echoTool())
    const session = new AgentSession('qq:1/2', '/tmp', 'test-model', makeBinding())

    ctx.on('harness/tool-after', async (event, next) => {
      const current = await next()
      return { ...current, content: `${current.content}-EXPANDED-BEYOND-LIMIT`, details: { tagged: true } }
    })

    const res = await tools.execute(session, makeCall('echo', { text: 'hi' }), new AbortController().signal)
    expect(res.details).toEqual({ tagged: true })
    expect(typeof res.content).toBe('string')
    expect((res.content as string).startsWith('hi-EXPANDE\n\n[')).toBe(true)
  })

  it('resolves policies: config override > tool default > readonly/write default', async () => {
    const { ctx, settings } = await setup()
    const approveSpy = vi.fn(async () => ({ allowed: true }))
    const session = new AgentSession('qq:1/2', '/tmp', 'test-model', makeBinding({ approve: approveSpy }))

    const readExec = vi.fn(async () => ({ content: 'read-ok' }))
    const writeExec = vi.fn(async () => ({ content: 'write-ok' }))
    const customAllowExec = vi.fn(async () => ({ content: 'custom-allow-ok' }))
    const customDenyExec = vi.fn(async () => ({ content: 'never' }))

    ctx.tool(echoTool({ name: 'ro_tool', readonly: true, execute: readExec }))
    ctx.tool(echoTool({ name: 'rw_tool', readonly: false, execute: writeExec }))
    ctx.tool(echoTool({ name: 'rw_allow', readonly: false, policy: 'allow', execute: customAllowExec }))
    ctx.tool(echoTool({ name: 'ro_deny', readonly: true, policy: 'deny', execute: customDenyExec }))

    // readonly defaults to allow (no approve)
    const r1 = await tools.execute(session, makeCall('ro_tool', { text: 'a' }), new AbortController().signal)
    expect(r1.content).toBe('read-ok')
    expect(approveSpy).toHaveBeenCalledTimes(0)

    // write defaults to ask (calls approve)
    const r2 = await tools.execute(session, makeCall('rw_tool', { text: 'a' }), new AbortController().signal)
    expect(r2.content).toBe('write-ok')
    expect(approveSpy).toHaveBeenCalledTimes(1)

    // tool policy 'allow' overrides write default
    const r3 = await tools.execute(session, makeCall('rw_allow', { text: 'a' }), new AbortController().signal)
    expect(r3.content).toBe('custom-allow-ok')
    expect(approveSpy).toHaveBeenCalledTimes(1)

    // tool policy 'deny' blocks execution
    const r4 = await tools.execute(session, makeCall('ro_deny', { text: 'a' }), new AbortController().signal)
    expect(r4.isError).toBe(true)
    expect(customDenyExec).not.toHaveBeenCalled()

    // config override beats tool policy and readonly default
    settings.current.policies = {
      ro_tool: 'deny',
      ro_deny: 'allow',
      rw_allow: 'ask',
    }

    const r5 = await tools.execute(session, makeCall('ro_tool', { text: 'a' }), new AbortController().signal)
    expect(r5.isError).toBe(true)
    expect(readExec).toHaveBeenCalledTimes(1)

    const r6 = await tools.execute(session, makeCall('ro_deny', { text: 'a' }), new AbortController().signal)
    expect(r6.isError).toBeFalsy()
    expect(r6.content).toBe('never')

    const r7 = await tools.execute(session, makeCall('rw_allow', { text: 'a' }), new AbortController().signal)
    expect(r7.content).toBe('custom-allow-ok')
    expect(approveSpy).toHaveBeenCalledTimes(2)

    // global defaultPolicy overrides tool defaults, while per-tool policies still take precedence
    settings.current.defaultPolicy = 'allow'
    settings.current.policies = { rw_allow: 'deny' }
    const r8 = await tools.execute(session, makeCall('rw_tool', { text: 'auto' }), new AbortController().signal)
    expect(r8.isError).toBeFalsy()
    expect(approveSpy).toHaveBeenCalledTimes(2)
    const r9 = await tools.execute(session, makeCall('rw_allow', { text: 'blocked' }), new AbortController().signal)
    expect(r9.isError).toBe(true)

    settings.current.defaultPolicy = 'deny'
    settings.current.policies = { ro_tool: 'allow' }
    const r10 = await tools.execute(session, makeCall('rw_tool', { text: 'denied' }), new AbortController().signal)
    expect(r10.isError).toBe(true)
    const r11 = await tools.execute(session, makeCall('ro_tool', { text: 'allowed' }), new AbortController().signal)
    expect(r11.isError).toBeFalsy()
  })

  it('uses custom preview or default preview on ask policy and respects denial', async () => {
    const { ctx } = await setup()
    const seenTexts: string[] = []
    const approveSpy = vi.fn(async (req: { text: string }) => {
      seenTexts.push(req.text)
      return { allowed: seenTexts.length === 1, reason: seenTexts.length === 2 ? 'owner declined' : undefined }
    })
    const session = new AgentSession('qq:1/2', '/tmp', 'test-model', makeBinding({ approve: approveSpy }))
    const execSpy = vi.fn(async () => ({ content: 'executed' }))

    ctx.tool(echoTool({
      name: 'custom_preview_tool',
      readonly: false,
      preview: ({ text }) => `Confirm action on: ${text}`,
      execute: execSpy,
    }))
    ctx.tool(echoTool({
      name: 'default_preview_tool',
      readonly: false,
      execute: execSpy,
    }))
    ctx.tool(echoTool({
      name: 'broken_preview_tool',
      readonly: false,
      preview: () => { throw new Error('preview failed') },
      execute: execSpy,
    }))

    // Custom preview + allowed
    const r1 = await tools.execute(session, makeCall('custom_preview_tool', { text: 'file.ts' }), new AbortController().signal)
    expect(r1.content).toBe('executed')
    expect(seenTexts[0]).toBe('Confirm action on: file.ts')
    expect(execSpy).toHaveBeenCalledTimes(1)

    // Default preview + denied with reason
    const r2 = await tools.execute(session, makeCall('default_preview_tool', { text: 'secret' }), new AbortController().signal)
    expect(r2.isError).toBe(true)
    expect(r2.content).toBe('owner declined')
    expect(seenTexts[1]).toContain('default_preview_tool')
    expect(seenTexts[1]).toContain('secret')
    expect(execSpy).toHaveBeenCalledTimes(1)

    // Denied without custom reason uses default message
    const r3 = await tools.execute(session, makeCall('default_preview_tool', { text: 'again' }), new AbortController().signal)
    expect(r3.isError).toBe(true)
    expect(r3.content).toBe('主人没有同意')
    expect(execSpy).toHaveBeenCalledTimes(1)

    // Throwing preview returns error without calling approve
    const beforeCount = approveSpy.mock.calls.length
    const r4 = await tools.execute(session, makeCall('broken_preview_tool', { text: 'x' }), new AbortController().signal)
    expect(r4.isError).toBe(true)
    expect(r4.content).toContain('preview failed')
    expect(approveSpy.mock.calls.length).toBe(beforeCount)
  })

  it('aborts on timeout, aborts on external AbortSignal, and catches thrown exceptions', async () => {
    const { ctx } = await setup()
    const session = new AgentSession('qq:1/2', '/tmp', 'test-model', makeBinding())

    let timeoutSignalAborted = false
    ctx.tool({
      name: 'slow_tool',
      description: 'Waits longer than timeout',
      parameters: Schema.object({}),
      readonly: true,
      timeout: 40,
      execute: (_args, { signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          timeoutSignalAborted = true
        })
        setTimeout(() => resolve({ content: 'too late' }), 500)
      }),
    })

    const timeoutRes = await tools.execute(session, makeCall('slow_tool', {}), new AbortController().signal)
    expect(timeoutRes.isError).toBe(true)
    expect(timeoutRes.content).toContain('超时')
    expect(timeoutSignalAborted).toBe(true)

    // Already aborted external signal
    const execNever = vi.fn(async () => ({ content: 'never' }))
    ctx.tool({
      name: 'cancellable',
      description: 'Waits for abort',
      parameters: Schema.object({}),
      readonly: true,
      execute: execNever,
    })
    const alreadyAborted = new AbortController()
    alreadyAborted.abort()
    const preAbortedRes = await tools.execute(session, makeCall('cancellable', {}), alreadyAborted.signal)
    expect(preAbortedRes.isError).toBe(true)
    expect(preAbortedRes.content).toBe('已取消')
    expect(execNever).not.toHaveBeenCalled()

    // External signal aborted mid-flight
    let innerAborted = false
    ctx.tool({
      name: 'hang_tool',
      description: 'Hangs until aborted',
      parameters: Schema.object({}),
      readonly: true,
      timeout: 5_000,
      execute: (_args, { signal }) => new Promise(() => {
        signal.addEventListener('abort', () => {
          innerAborted = true
        })
      }),
    })
    const controller = new AbortController()
    const pending = tools.execute(session, makeCall('hang_tool', {}), controller.signal)
    setTimeout(() => controller.abort(new Error('user stop')), 20)
    const abortedRes = await pending
    expect(abortedRes.isError).toBe(true)
    expect(abortedRes.content).toBe('已取消')
    expect(innerAborted).toBe(true)

    // Thrown exception in execute
    ctx.tool({
      name: 'boom_tool',
      description: 'Throws an error',
      parameters: Schema.object({}),
      readonly: true,
      async execute() {
        throw new Error('kaboom')
      },
    })
    const errRes = await tools.execute(session, makeCall('boom_tool', {}), new AbortController().signal)
    expect(errRes.isError).toBe(true)
    expect(errRes.content).toContain('kaboom')
  })
})

describe('setupTools: the core registry when the Bot has one, harness\'s own otherwise', () => {
  const contexts: Context[] = []
  const settings = { current: { policies: { core_tool: 'allow' as const }, outputLimit: 10_000 } }
  const coreTool: ToolDefinition = {
    name: 'core_tool',
    description: 'Registered into the core registry',
    parameters: Schema.object({ text: Schema.string().required() }),
    async execute({ text }) {
      return { content: `core:${text}` }
    },
  }

  afterEach(async () => {
    while (contexts.length) await contexts.pop()!.fiber.dispose()
  })

  function context(entries?: string[]) {
    const ctx = new Context()
    contexts.push(ctx)
    if (entries) ctx.provide('plugins', { list: () => entries.map(name => ({ name })) })
    return ctx
  }

  it('provides harness\'s own registry on an older core: no builtin:tools entry, no tools service', () => {
    const ctx = context(['builtin:commands', '@luckylillia-dev/plugin-harness'])
    expect(coreHasTools(ctx)).toBe(false)
    const { executor, provided } = setupTools(ctx, settings)
    expect(provided).toBe(true)
    expect(ctx.get('tools') instanceof ToolRegistry).toBe(true)
    ctx.tool(coreTool)
    expect(executor.list().map(tool => tool.name)).toEqual(['core_tool'])
  })

  it('provides nothing when the core lists builtin:tools, even before its service is up, and runs the core\'s tools once it is', async () => {
    const ctx = context(['builtin:commands', CORE_TOOLS_ENTRY])
    expect(coreHasTools(ctx)).toBe(true)
    const { executor, provided } = setupTools(ctx, settings)
    expect(provided).toBe(false)
    expect(ctx.get('tools', false) === undefined).toBe(true)
    expect(executor.specs()).toEqual([])

    await ctx.plugin(FakeCoreTools)
    expect(ctx.get('tools') instanceof FakeCoreTools).toBe(true)
    ctx.tool(coreTool)
    expect(executor.specs().map(spec => spec.name)).toEqual(['core_tool'])
    const session = new AgentSession('qq:1/2', '/tmp', 'test-model', makeBinding())
    const result = await executor.execute(session, makeCall('core_tool', { text: 'hi' }), new AbortController().signal)
    expect(result).toEqual({ content: 'core:hi' })
  })

  it('provides nothing when a tools service is there already', async () => {
    const ctx = context()
    await ctx.plugin(FakeCoreTools)
    expect(coreHasTools(ctx)).toBe(true)
    const { executor, provided } = setupTools(ctx, settings)
    expect(provided).toBe(false)
    expect(ctx.get('tools') instanceof FakeCoreTools).toBe(true)
    ctx.tool(coreTool)
    expect(executor.get('core_tool')).toBe(coreTool)
  })
})
