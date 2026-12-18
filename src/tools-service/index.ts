import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { ToolCall, ToolSpec } from '../ai.js'
import type { AgentSession, ToolBeforeEvent, ToolContext, ToolDefinition, ToolPolicy, ToolResult, Tools } from '../types.js'
import { assertHarnessSession } from './guard.js'
import { ToolRegistry } from './registry.js'
import { truncateResult } from './truncate.js'

export { TOOL_NAME, ToolRegistry } from './registry.js'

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

export const fail = (content: string, details?: unknown): ToolResult => ({ content, isError: true, ...details === undefined ? {} : { details } })

export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

/** The entry of the core's tools registry on newer Bots */
export const CORE_TOOLS_ENTRY = 'builtin:tools'

/**
 * Whether the Bot has a tools registry of its own. Newer cores list their builtin:tools entry in ctx.plugins from the
 * host's scan on, before any entry starts, while its `tools` service only comes up a moment later (after a
 * macrotask): looking for the service alone could miss it. A `tools` service there already (in any state) counts too.
 */
export function coreHasTools(ctx: Context): boolean {
  if (ctx.get('tools', false)) return true
  const plugins = ctx.get('plugins') as { list(): { name: string }[] } | undefined
  return !!plugins?.list().some(entry => entry.name === CORE_TOOLS_ENTRY)
}

/**
 * Which registry `ctx.tools` is for harness: the Bot's own when it has one (coreHasTools), else harness's, provided
 * under the same name, for older cores. Decided once, as harness starts. With a core registry harness provides none,
 * not even while the core's is still starting, so the two never clash; it uses the core's whenever that is up.
 */
export function setupTools(ctx: Context, settings: { current: ToolSettings }): { executor: ToolExecutor; provided: boolean } {
  if (coreHasTools(ctx)) {
    return { executor: new ToolExecutor(ctx, () => ctx.get('tools'), settings), provided: false }
  }
  const own = new ToolRegistry(ctx)
  return { executor: new ToolExecutor(ctx, () => own, settings), provided: true }
}

/**
 * Runs the model's calls for harness sessions over whichever registry `ctx.tools` is: arguments, the
 * harness/tool-before and harness/tool-after hooks (sent from `home`), policies and the owner's approval, timeouts and
 * the output limit. The registry only keeps tools; none of this is in it.
 */
export class ToolExecutor {
  constructor(
    private readonly home: Context,
    private readonly registry: () => Tools | undefined,
    private readonly settings: { current: ToolSettings },
  ) {}

  list(filter?: (tool: ToolDefinition) => boolean): ToolDefinition[] {
    return this.registry()?.list(filter) ?? []
  }

  specs(filter?: (tool: ToolDefinition) => boolean): ToolSpec[] {
    return this.registry()?.specs(filter) ?? []
  }

  get(name: string): ToolDefinition | undefined {
    return this.registry()?.get(name)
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
    const def = this.get(call.name)
    if (!def) return fail(`没有叫 ${call.name} 的工具。能用的工具：${this.list().map(tool => tool.name).join('、')}`)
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

function defaultPreview(def: ToolDefinition, args: unknown): string {
  return `${def.name} ${JSON.stringify(args, null, 2)}`
}

function normalize(result: ToolResult | string | undefined): ToolResult {
  if (typeof result === 'string') return { content: result }
  if (!result || (typeof result.content !== 'string' && !Array.isArray(result.content))) return { content: '（工具没有返回内容）' }
  return result
}
