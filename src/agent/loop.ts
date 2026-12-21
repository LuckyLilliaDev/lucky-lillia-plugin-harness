import { cacheTokensOf, type AiError, type AiProvider, type ChatMessage, type ChatResult, type ReasoningEffort, type ToolCall } from '../ai.js'
import type { ToolExecutor } from '../tools-service/index.js'
import type { ToolDefinition, ToolResult } from '../types.js'
import { DailyBudget, estimateInput, estimateTokens } from './budget.js'
import { compactSession } from './compact.js'
import type { AgentSession, QueuedMessage, ReplyRef, TurnEndReason } from './session.js'

export interface LoopSettings {
  ai?: string
  model?: string
  reasoningEffort?: ReasoningEffort
  maxSteps: number
  /** Input and output tokens of one turn; 0 for no limit */
  turnTokenBudget: number
  /** Model context window in tokens; paired with compactAt to trigger context compaction */
  contextWindow?: number
  /** Fraction of contextWindow at which older turns are compacted (e.g. 0.8) */
  compactAt?: number
}

export interface LoopDeps {
  ai: () => AiProvider
  /** Runs calls over ctx.tools, whichever registry that is */
  tools: ToolExecutor
  system: (session: AgentSession) => string
  settings: () => LoopSettings
  daily: DailyBudget
  /** Restricts the session to read-only tools (e.g. group chats) */
  readonlyOnly?: (session: AgentSession) => boolean
  /** Fine-grained per-tool filter for this session (takes precedence over readonlyOnly when provided) */
  allowTool?: (session: AgentSession, tool: ToolDefinition) => boolean
  /** Waits before a retry; swapped by tests */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

export interface TurnOutcome {
  reason: TurnEndReason
  /** The final answer, or what went wrong, for the chat */
  text: string
  steps: number
  tokens: number
  /** The incoming message this final answer corresponds to */
  reply?: ReplyRef
}

const RETRYABLE = new Set(['rate-limit', 'timeout', 'server', 'network'])
const RETRY_DELAYS = [2_000, 8_000]
const REPEAT_WARN = 3
const REPEAT_STOP = 5
const CANCELLED = '已取消：轮次被中止，这个调用没有执行完'

const isAiError = (error: unknown): error is AiError => error instanceof Error && error.name === 'AiError' && 'kind' in error

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

/** Never expose private relay baseUrl, raw IP:port, or http(s) URLs in user-facing chat error replies */
export function redactErrorUrls(text: string): string {
  return text
    .replace(/\s+at\s+https?:\/\/[^\s)'"，。]*[^\s:)'"，。]/gi, '')
    .replace(/https?:\/\/[^\s)'"，。]*[^\s:)'"，。]/gi, '[已隐藏地址]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[已隐藏地址]')
}

function aiErrorText(error: unknown): string {
  if (!isAiError(error)) return redactErrorUrls(error instanceof Error ? error.message : String(error))
  const kinds: Record<string, string> = {
    config: 'AI 没有配置好',
    auth: 'AI 的 key 不对或没有权限',
    quota: 'AI 的余额或额度用完了',
    'rate-limit': 'AI 限流了',
    request: 'AI 拒绝了请求',
    server: 'AI 服务出错',
    network: '连不上 AI',
    timeout: 'AI 响应超时',
    response: 'AI 的回答读不懂',
  }
  return `${kinds[error.kind] ?? 'AI 出错'}：${redactErrorUrls(error.message)}`
}

function effectiveSettings(session: AgentSession, base: LoopSettings): LoopSettings {
  const override = session.modelOverride
  if (!override) return base
  return {
    ...base,
    ai: override.ai !== undefined ? (override.ai || undefined) : base.ai,
    model: override.model !== undefined ? (override.model || undefined) : base.model,
    reasoningEffort: override.reasoningEffort !== undefined ? override.reasoningEffort : base.reasoningEffort,
  }
}

/** The answer of one request, through streamChat: abortable, with the provider's per-piece timeout */
async function request(ai: AiProvider, messages: ChatMessage[], tools: ReturnType<ToolExecutor['specs']>, settings: LoopSettings, signal: AbortSignal): Promise<ChatResult> {
  let result: ChatResult | undefined
  for await (const chunk of ai.streamChat(messages, {
    ai: settings.ai || undefined,
    model: settings.model || undefined,
    ...settings.reasoningEffort ? { reasoningEffort: settings.reasoningEffort } : {},
    tools,
    signal,
    // Usage in the stream's last piece; without it the next step's input is estimated
    body: { stream_options: { include_usage: true } },
  })) {
    if (chunk.type === 'done') result = chunk.result
  }
  if (!result) throw new Error('AI 的回答没有结束就断了')
  return result
}

/** Calls of one answer in the order to run them: consecutive read-only calls that need no approval together */
function batches(tools: ToolExecutor, calls: ToolCall[]): ToolCall[][] {
  const parallel = (call: ToolCall) => {
    const def = tools.get(call.name)
    return !!def?.readonly && tools.policyOf(def) === 'allow'
  }
  const groups: ToolCall[][] = []
  for (const call of calls) {
    const last = groups[groups.length - 1]
    if (last && parallel(call) && parallel(last[0])) last.push(call)
    else groups.push([call])
  }
  return groups
}

/**
 * One turn (design §7): requests and tool calls until an answer without calls, a limit, an abort or an error.
 * Every call gets a result in the log, a cancelled one too, so the history stays valid for the next request.
 */
export async function runTurn(session: AgentSession, deps: LoopDeps): Promise<TurnOutcome> {
  const turn = session.turn
  if (!turn) throw new Error('runTurn() needs session.turn')
  const signal = turn.controller.signal
  const sleep = deps.sleep ?? defaultSleep
  let lastKey = ''
  let repeats = 0
  const finish = (reason: TurnEndReason, text: string): TurnOutcome => {
    session.log({ type: 'turn/end', reason })
    return { reason, text, steps: turn.step, tokens: turn.tokens, ...turn.reply ? { reply: turn.reply } : {} }
  }
  const used = () => `本轮用了 ${turn.step} 步、约 ${turn.tokens} token`
  const isQueuedMessage = (item: unknown): item is QueuedMessage =>
    typeof item === 'object' && item !== null && !Array.isArray(item) && 'content' in item

  while (true) {
    if (signal.aborted) return finish('stopped', '已停止')
    const settings = effectiveSettings(session, deps.settings())
    if (turn.step >= settings.maxSteps) return finish('max-steps', `到了每轮 ${settings.maxSteps} 步的上限，先停在这里。${used()}。回复“继续”接着做`)
    // Messages that came during the turn join it before the next request, updating reply target only when consumed
    for (const item of session.queue.splice(0)) {
      if (isQueuedMessage(item)) {
        session.log({ type: 'user', content: item.content })
        if (item.reply) turn.reply = item.reply
        if (item.userId !== undefined) turn.userId = item.userId
        if (item.userName !== undefined) turn.userName = item.userName
      } else {
        session.log({ type: 'user', content: item })
      }
    }

    let history = session.messages()
    let messages: ChatMessage[] = [{ role: 'system', content: deps.system(session) }, ...history]
    const specs = deps.allowTool
      ? deps.tools.specs(def => deps.allowTool!(session, def))
      : deps.readonlyOnly?.(session)
        ? deps.tools.specs(def => !!def.readonly)
        : deps.tools.specs()
    let last = session.lastUsage
    let estimate = estimateInput(messages, specs, last && { tokens: last.tokens, since: history.slice(last.messages) })
    if (settings.contextWindow && settings.compactAt && settings.compactAt > 0 && estimate >= settings.contextWindow * settings.compactAt) {
      try {
        const compacted = await compactSession(session, { ...deps, settings: () => settings }, signal)
        if (signal.aborted) return finish('stopped', '已停止')
        if (compacted.compacted) {
          history = session.messages()
          messages = [{ role: 'system', content: deps.system(session) }, ...history]
          last = session.lastUsage
          estimate = estimateInput(messages, specs, last && { tokens: last.tokens, since: history.slice(last.messages) })
        }
      } catch {
        if (signal.aborted) return finish('stopped', '已停止')
      }
    }
    if (settings.turnTokenBudget && turn.tokens + estimate > settings.turnTokenBudget) {
      return finish('budget', `这一轮快超过 ${settings.turnTokenBudget} token 的上限了，先停在这里。${used()}。回复「继续」开启新一轮接着做`)
    }
    if (!await deps.daily.allows(estimate)) return finish('budget', `今天的 token 用量到上限了（${await deps.daily.spent()}），明天再继续`)

    turn.step++
    let result: ChatResult | undefined
    for (let attempt = 0; ; attempt++) {
      try {
        result = await request(deps.ai(), messages, specs, settings, signal)
        break
      } catch (error) {
        if (signal.aborted) return finish('stopped', '已停止')
        if (isAiError(error) && RETRYABLE.has(error.kind) && attempt < RETRY_DELAYS.length) {
          await sleep(RETRY_DELAYS[attempt], signal)
          continue
        }
        return finish('error', `${aiErrorText(error)}。${used()}`)
      }
    }
    if (signal.aborted) return finish('stopped', '已停止')

    const input = result.usage?.input ?? estimate
    const output = result.usage?.output ?? estimateTokens([result.text, result.reasoning ?? '', ...(result.toolCalls ?? []).map(call => call.arguments)])
    const { cacheRead, cacheWrite } = cacheTokensOf(result.usage)
    turn.tokens += input + output
    session.usage.input += input
    session.usage.output += output
    if (cacheRead > 0) session.usage.cacheRead = (session.usage.cacheRead ?? 0) + cacheRead
    if (cacheWrite > 0) session.usage.cacheWrite = (session.usage.cacheWrite ?? 0) + cacheWrite
    await deps.daily.add(input + output, {
      input,
      output,
      cacheRead,
      cacheWrite,
      model: result.model || settings.model || session.model,
    })
    const calls = result.toolCalls ?? []
    session.log({
      type: 'assistant',
      content: result.text,
      ...result.reasoning ? { reasoning: result.reasoning } : {},
      ...result.thoughtSignature ? { thoughtSignature: result.thoughtSignature } : {},
      ...calls.length ? { toolCalls: calls } : {},
      usage: {
        input,
        output,
        ...cacheRead > 0 ? { cacheRead } : {},
        ...cacheWrite > 0 ? { cacheWrite } : {},
      },
    })
    // The answer is in the history now: the next estimate starts from its usage
    session.lastUsage = { tokens: input + output, messages: session.messages().length }

    if (!calls.length) {
      if (!session.queue.length) return finish('done', result.text.trim())
      // Someone wrote while the answer was being written: send it, then go on with what they wrote
      if (result.text.trim()) await session.send(result.text.trim()).catch(() => {})
      continue
    }

    let stopped: TurnEndReason | undefined
    for (const group of batches(deps.tools, calls)) {
      const results = await Promise.all(group.map(async (call): Promise<ToolResult> => {
        if (stopped || signal.aborted) return { content: CANCELLED, isError: true }
        const key = `${call.name}\0${call.arguments.trim()}`
        repeats = key === lastKey ? repeats + 1 : 1
        lastKey = key
        if (repeats >= REPEAT_STOP) {
          stopped = 'loop'
          return { content: `同样的调用已经连续 ${repeats} 次，轮次结束`, isError: true }
        }
        const outcome = await deps.tools.execute(session, call, signal)
        if (repeats < REPEAT_WARN) return outcome
        const note = `\n\n（提醒：你已经用同样的参数连续调用 ${call.name} ${repeats} 次了。换个做法，或者停下来问主人。）`
        return { ...outcome, content: typeof outcome.content === 'string' ? outcome.content + note : [...outcome.content, { type: 'text', text: note }] }
      }))
      group.forEach((call, index) => {
        const result = results[index]
        session.log({ type: 'tool', toolCallId: call.id, name: call.name, content: result.content, isError: !!result.isError, ...result.details === undefined ? {} : { details: result.details } })
      })
    }
    if (stopped === 'loop') return finish('loop', `AI 用同样的参数反复调用同一个工具，像是卡住了，这一轮先停下。${used()}`)
    if (signal.aborted) return finish('stopped', '已停止')
  }
}
