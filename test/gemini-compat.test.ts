import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as AiProviderPlugin from '@luckylillia-dev/plugin-aiprovider'
import { Schema } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DailyBudget, estimateTokens } from '../src/agent/budget.js'
import { runTurn } from '../src/agent/loop.js'
import { AgentSession, type SessionEvent } from '../src/agent/session.js'
import { ToolExecutor, ToolRegistry } from '../src/tools-service/index.js'
import { createHarnessApiHandler } from '../src/webui/api.js'

interface CapturedCall {
  path: string
  headers: IncomingHttpHeaders
  json: any
}

async function startStrictGeminiServer(handler: (call: CapturedCall) => { status?: number; sse?: string[]; json?: unknown }) {
  const calls: CapturedCall[] = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const json = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
      const call: CapturedCall = { path: req.url!, headers: req.headers, json }
      calls.push(call)
      const reply = handler(call)
      if (reply.sse) {
        res.writeHead(reply.status ?? 200, { 'content-type': 'text/event-stream' })
        for (const item of reply.sse) res.write(`data: ${item}\n\n`)
        res.end()
        return
      }
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply.json ?? {}))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    url,
    calls,
    close: () => new Promise<void>(resolve => {
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}

describe('Harness x Gemini native API end-to-end', () => {
  let app: TestApp | undefined
  let server: Awaited<ReturnType<typeof startStrictGeminiServer>> | undefined

  afterEach(async () => {
    await app?.dispose()
    await server?.close()
    app = undefined
    server = undefined
  })

  it('completes a multi-step tool loop enforcing Gemini thoughtSignature, sanitized schemas, and WebUI/budget hygiene', async () => {
    let step = 0
    server = await startStrictGeminiServer((call) => {
      // Enforce strict Gemini 3/4 rules: no OpenAI fields, no additionalProperties, no empty properties, x-goog-api-key auth
      expect(call.headers['x-goog-api-key']).toBe('gemini-secret')
      expect(call.headers.authorization).toBeUndefined()
      expect(call.json.stream_options).toBeUndefined()
      for (const decl of call.json.tools[0].functionDeclarations) {
        if (decl.parameters) {
          expect(decl.parameters).not.toHaveProperty('additionalProperties')
          if (decl.parameters.type === 'object') {
            expect(Object.keys(decl.parameters.properties ?? {}).length).toBeGreaterThan(0)
          }
        }
      }

      step++
      if (step === 1) {
        // Step 1: Gemini returns thinking + 2 parallel tool calls, first carries thoughtSignature
        return {
          sse: [
            JSON.stringify({
              modelVersion: 'gemini-4-neon',
              candidates: [{ content: { role: 'model', parts: [{ text: '先列插件并读配置', thought: true }] } }],
            }),
            JSON.stringify({
              modelVersion: 'gemini-4-neon',
              candidates: [{
                content: {
                  role: 'model',
                  parts: [
                    { functionCall: { name: 'zero_arg_list', args: {} }, thoughtSignature: 'sig-step-1-base64-payload' },
                    { functionCall: { name: 'echo_param', args: { text: 'hello' } } },
                  ],
                },
                finishReason: 'STOP',
              }],
              usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 25, thoughtsTokenCount: 15 },
            }),
          ],
        }
      }

      // Step 2: strictly validate that thoughtSignature came back on the first functionCall and both functionResponses are batched in one user turn!
      const modelTurn = call.json.contents.find((c: any) => c.role === 'model')
      expect(modelTurn.parts[0].thoughtSignature).toBe('sig-step-1-base64-payload')
      const toolTurn = call.json.contents.at(-1)
      expect(toolTurn.role).toBe('user')
      expect(toolTurn.parts).toEqual([
        { functionResponse: { name: 'zero_arg_list', response: { result: '["aiprovider","harness"]' } } },
        { functionResponse: { name: 'echo_param', response: { result: 'echo:hello' } } },
      ])

      return {
        sse: [
          JSON.stringify({
            modelVersion: 'gemini-4-neon',
            candidates: [{
              content: {
                role: 'model',
                parts: [{ text: '已完成检查。', thoughtSignature: 'sig-final-text' }],
              },
              finishReason: 'STOP',
            }],
            usageMetadata: { promptTokenCount: 140, candidatesTokenCount: 12, thoughtsTokenCount: 8 },
          }),
        ],
      }
    })

    app = await createTestApp()
    // Published aiprovider@1.2.0 still injects legacy `http`, while SDK 1.3.0's createTestApp provides `std:http`.
    if (!app.ctx.get('http' as never)) {
      const stdHttp = (app.ctx as any).std.http
      app.ctx.provide('http' as never, {
        fetch: (url: string | URL, init: RequestInit = {}, opts: Record<string, any> = {}) => {
          const headers = init.headers instanceof Headers
            ? Object.fromEntries(init.headers.entries())
            : Array.isArray(init.headers)
              ? Object.fromEntries(init.headers)
              : (init.headers as Record<string, string> | undefined)
          return stdHttp(String(url), {
            ...opts,
            method: init.method,
            headers,
            ...(init.body !== undefined && init.body !== null ? { data: init.body } : {}),
            signal: init.signal ?? opts.signal ?? undefined,
          })
        },
      })
    }
    await app.ctx.plugin(AiProviderPlugin, {
      ais: [{
        name: 'gemini-native',
        apiType: 'gemini',
        baseUrl: `${server.url}/v1beta`,
        apiKey: 'gemini-secret',
        models: ['gemini-4-neon'],
        proxy: false,
      }],
      default: 'gemini-native',
    })
    await vi.waitFor(() => expect(app.ctx.get('ai')).toBeTruthy())

    const registry = app.ctx.get('tools') ?? new ToolRegistry(app.ctx)
    const tools = new ToolExecutor(app.ctx, () => registry, { current: { policies: {}, outputLimit: 10_000 } })
    registry.register({
      name: 'zero_arg_list',
      description: '列出插件（无参数）',
      readonly: true,
      parameters: Schema.object({}),
      async execute() {
        return { content: '["aiprovider","harness"]' }
      },
    })
    registry.register({
      name: 'echo_param',
      description: '回显参数',
      readonly: true,
      parameters: Schema.object({ text: Schema.string().required().description('内容') }),
      async execute(args) {
        return { content: `echo:${args.text}` }
      },
    })

    const session = new AgentSession('qq:1001', process.cwd(), 'gemini-4-neon', {
      send: async () => {},
      approve: async () => ({ decision: 'allowed' }),
    })
    session.turn = { controller: new AbortController(), step: 0, tokens: 0, byOwner: true }
    session.log({ type: 'user', content: '检查插件并回显' })

    const outcome = await runTurn(session, {
      ai: () => app!.ctx.ai,
      tools,
      system: () => '你是测试助手',
      settings: () => ({
        ai: 'gemini-native',
        model: 'gemini-4-neon',
        reasoningEffort: 'medium',
        maxSteps: 5,
        turnTokenBudget: 100_000,
      }),
      daily: new DailyBudget(undefined, () => 0),
    })

    expect(outcome).toMatchObject({ reason: 'done', text: '已完成检查。', steps: 2 })
    expect(server.calls).toHaveLength(2)
    expect(server.calls[0].path).toBe('/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse')
    expect(server.calls[0].json.generationConfig).toEqual({ thinkingConfig: { thinkingLevel: 'MEDIUM', includeThoughts: true } })

    // Verify thoughtSignature is persisted on session events (for future turns / restart recovery)
    const assistantEvents = session.events.filter((e): e is Extract<SessionEvent, { type: 'assistant' }> => e.type === 'assistant')
    expect(assistantEvents[0].toolCalls?.[0].thoughtSignature).toBe('sig-step-1-base64-payload')
    expect(assistantEvents[1].thoughtSignature).toBe('sig-final-text')

    // Verify budget estimation ignores opaque thoughtSignature length
    const hugeSig = 'A'.repeat(12_000)
    const withSig = estimateTokens({ role: 'assistant', content: 'ok', thoughtSignature: hugeSig, toolCalls: [{ id: '1', name: 'a', arguments: '{}', thoughtSignature: hugeSig }] })
    const withoutSig = estimateTokens({ role: 'assistant', content: 'ok', toolCalls: [{ id: '1', name: 'a', arguments: '{}' }] })
    expect(withSig).toBe(withoutSig)

    // Verify WebUI session detail API strips opaque thoughtSignature before sending to browser
    const api = createHarnessApiHandler({
      tools,
      manager: { all: () => [session], of: () => session } as any,
      approvals: { list: () => [] } as any,
      owners: { list: async () => [] } as any,
      daily: new DailyBudget(undefined, () => 0),
      dailyBudget: () => 0,
    })
    const res = await api(new Request(`http://bot/api/harness/sessions/${session.id}`))
    const payload = await res.json() as { success: boolean; data: { events: SessionEvent[] } }
    expect(payload.success).toBe(true)
    expect(JSON.stringify(payload.data.events)).not.toContain('sig-step-1-base64-payload')
    expect(JSON.stringify(payload.data.events)).not.toContain('sig-final-text')
  })
})
