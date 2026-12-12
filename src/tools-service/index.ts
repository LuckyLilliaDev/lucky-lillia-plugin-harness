import { Context, Service } from '@luckylillia-dev/plugin-sdk'
import type { ToolCall, ToolSpec } from '../ai.js'
import type { AgentSession, ToolBeforeEvent, ToolContext, ToolDefinition, ToolPolicy, ToolResult, Tools } from '../types.js'
import { assertHarnessSession } from './guard.js'
import { toJsonSchema } from './schema.js'
import { truncateResult } from './truncate.js'

export const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/
const DEFAULT_TIMEOUT = 60_000

export type DefaultToolPolicy = 'default' | ToolPolicy

export interface ToolSettings {
  /** Fallback policy for tools without a per-tool override; 'default' uses each tool's own default */
  defaultPolicy?: DefaultToolPolicy
  /** By tool name, over defaultPolicy and the tools' own */
  policies: Record<string, ToolPolicy>
  /** Characters of a result the model gets */
  outputLimit: number
}

interface Entry {
  def: ToolDefinition
  spec: ToolSpec
}

export const fail = (content: string, details?: unknown): ToolResult => ({ content, isError: true, ...details === undefined ? {} : { details } })

export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

/**
 * `ctx.tools` and `ctx.tool()`. Called through ctx, `this.ctx` is the caller's context, which a tool belongs to;
 * events go out from `home`. Those calls run on a shadow of the instance: fields are changed in place.
 */
export class ToolService extends Service implements Tools {
  private readonly entries = new Map<string, Entry>()
  private readonly home: Context

  constructor(ctx: Context, private readonly settings: { current: ToolSettings }) {
    super(ctx, 'tools')
    this.home = ctx
    ctx.mixin('tools', ['tool'])
  }

  tool<A>(def: ToolDefinition<A>): () => void {
    return this.register(def)
  }

  register<A>(def: ToolDefinition<A>): () => void {
    const spec = specOf(def)
    if (this.entries.has(def.name)) throw new Error(`a tool named ${def.name} is registered already`)
    const entry: Entry = { def, spec }
    const dispose = this.ctx.effect(() => {
      if (this.entries.has(def.name)) throw new Error(`a tool named ${def.name} is registered already`)
      this.entries.set(def.name, entry)
      return () => {
        if (this.entries.get(def.name) === entry) this.entries.delete(def.name)
      }
    }, `ctx.tool(${JSON.stringify(def.name)})`)
    return () => void dispose()
  }

  list(filter?: (tool: ToolDefinition) => boolean): ToolDefinition[] {
    const all = this.sorted().map(entry => entry.def)
    return filter ? all.filter(filter) : all
  }

  specs(filter?: (tool: ToolDefinition) => boolean): ToolSpec[] {
    const all = this.sorted()
    return (filter ? all.filter(entry => filter(entry.def)) : all).map(entry => entry.spec)
  }

  get(name: string): ToolDefinition | undefined {
    return this.entries.get(name)?.def
  }

  policyOf(def: ToolDefinition): ToolPolicy {
    const override = this.settings.current.policies[def.name]
    if (override) return override
    const globalDefault = this.settings.current.defaultPolicy
    if (globalDefault && globalDefault !== 'default') return globalDefault
    return def.policy ?? (def.readonly ? 'allow' : 'ask')
  }

  async execute(session: AgentSession, call: ToolCall, signal: AbortSignal): Promise<ToolResult> {
    assertHarnessSession(session)
    const entry = this.entries.get(call.name)
    if (!entry) return fail(`没有叫 ${call.name} 的工具。能用的工具：${[...this.entries.keys()].join('、')}`)
    const { def } = entry
    let args: unknown
    try {
      args = call.arguments.trim() ? JSON.parse(call.arguments) : {}
    } catch (error) {
      return fail(`参数不是合法的 JSON（${errorText(error)}）。请重新调用，参数写成一个 JSON 对象`)
    }
    try {
      args = def.parameters(args)
    } catch (error) {
      return fail(`参数不对：${errorText(error)}`)
    }
    const event: ToolBeforeEvent = { session, tool: def, call, args }
    const blocked = await this.home.waterfall('harness/tool-before', event, async () => {})
    if (blocked && blocked.block) return fail(blocked.reason || '这次调用被拦截了')
    if (event.args !== args) {
      try {
        event.args = def.parameters(event.args)
      } catch (error) {
        return fail(`参数被改写后不对：${errorText(error)}`)
      }
    }
    const context: ToolContext = { session, call, signal, progress: text => session.progress(text) }
    const policy = this.policyOf(def)
    if (policy === 'deny') return fail(`工具 ${def.name} 已被禁用，别再调用它`)
    if (policy === 'ask') {
      let mustAsk = true
      if (def.needsApproval) {
        try {
          mustAsk = await def.needsApproval(event.args, context)
        } catch (error) {
          return fail(`检查审批策略时出错：${errorText(error)}`)
        }
      }
      if (mustAsk) {
        let text: string
        try {
          text = def.preview ? await def.preview(event.args, context) : defaultPreview(def, event.args)
        } catch (error) {
          return fail(`准备审批内容时出错：${errorText(error)}`)
        }
        const answer = await session.approve({ tool: def, call, args: event.args, text, signal })
        if (!answer.allowed) return fail(answer.reason ?? '主人没有同意')
      }
    }
    const result = await this.run(def, event.args, context)
    const after = await this.home.waterfall('harness/tool-after', { ...event, result }, async () => result)
    return truncateResult(after ?? result, this.settings.current.outputLimit)
  }

  private sorted(): Entry[] {
    return [...this.entries.values()].sort((a, b) => a.def.name < b.def.name ? -1 : a.def.name > b.def.name ? 1 : 0)
  }

  /** With its own signal: aborted by the turn's, or when it runs out of time */
  private async run(def: ToolDefinition, args: unknown, context: ToolContext): Promise<ToolResult> {
    const outer = context.signal
    if (outer.aborted) return fail('已取消')
    const controller = new AbortController()
    const timeout = def.timeout ?? DEFAULT_TIMEOUT
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort!: () => void
    const stopped = new Promise<ToolResult>((resolve) => {
      onAbort = () => {
        controller.abort(outer.reason)
        resolve(fail('已取消'))
      }
      outer.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        controller.abort(new Error('timeout'))
        resolve(fail(`超时：${Math.round(timeout / 1000)} 秒内没有完成`))
      }, timeout)
    })
    try {
      const running = Promise.resolve().then(() => def.execute(args, { ...context, signal: controller.signal }))
      const result = await Promise.race([running, stopped])
      running.catch(() => {})
      return normalize(result)
    } catch (error) {
      return fail(`出错了：${errorText(error)}`)
    } finally {
      clearTimeout(timer)
      outer.removeEventListener('abort', onAbort)
    }
  }
}

function specOf(def: ToolDefinition): ToolSpec {
  if (!def || typeof def !== 'object') throw new TypeError('a tool is an object')
  if (typeof def.name !== 'string' || !TOOL_NAME.test(def.name)) {
    throw new TypeError(`tool name ${JSON.stringify(def.name)} must match ${TOOL_NAME}`)
  }
  if (typeof def.description !== 'string' || !def.description.trim()) throw new TypeError(`tool ${def.name} needs a description`)
  if (typeof def.execute !== 'function') throw new TypeError(`tool ${def.name} needs execute()`)
  if (typeof def.parameters !== 'function' || def.parameters.type !== 'object') {
    throw new TypeError(`the parameters of tool ${def.name} must be a Schema.object()`)
  }
  const parameters = toJsonSchema(def.parameters, def.name)
  delete parameters.default
  delete parameters.description
  return { name: def.name, description: def.description.trim(), parameters }
}

function defaultPreview(def: ToolDefinition, args: unknown): string {
  return `${def.name} ${JSON.stringify(args, null, 2)}`
}

function normalize(result: ToolResult | string | undefined): ToolResult {
  if (typeof result === 'string') return { content: result }
  if (!result || (typeof result.content !== 'string' && !Array.isArray(result.content))) return { content: '（工具没有返回内容）' }
  return result
}
