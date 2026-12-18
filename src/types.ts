// What other plugins see of harness: `ctx.agent` to look at its sessions, and the tools registry, `ctx.tools` /
// `ctx.tool()`, that gives the AI tools. Newer Bots have that registry in the core; harness provides one of the same
// shape only on a Bot without it. Either way harness runs the calls of its sessions itself (policies, approval, the
// harness/tool-* hooks). Import the types only (`import type ... from '@luckylillia-dev/plugin-harness'`), never the code.
import type { Schema } from '@luckylillia-dev/plugin-sdk'
import type { ChatPart, ToolCall, ToolSpec } from './ai.js'

export type { ChatPart, ToolCall, ToolSpec }

/** `allow` runs it; `ask` waits for the owner's /y; `deny` refuses it. The harness config may override it per tool */
export type ToolPolicy = 'allow' | 'ask' | 'deny'

export interface ToolDefinition<A = any> {
  /** `a-z A-Z 0-9 _ -`, at most 64 characters, unique; snake_case by convention */
  name: string
  /** For the model: what it does, what the parameters mean, what it returns and when not to use it */
  description: string
  /** Turned into JSON Schema at registration: object, string, number / natural / integer, boolean, array, dict, a union of constants */
  parameters: Schema<any, A>
  /** Default: `allow` for a read-only tool, `ask` otherwise */
  policy?: ToolPolicy
  /** Reads only: may run in parallel with other read-only calls */
  readonly?: boolean
  /** Milliseconds, default 60 seconds */
  timeout?: number
  /** `/y!` may allow it for the rest of the session; default true */
  sessionApproval?: boolean
  /** When policy is `ask`, return false to auto-allow safe calls (e.g. whitelisted read-only exec commands) */
  needsApproval?(args: A, call: ToolContext): boolean | Promise<boolean>
  /** What the owner is asked to approve; default: the name and the arguments */
  preview?(args: A, call: ToolContext): string | Promise<string>
  execute(args: A, call: ToolContext): Promise<ToolResult>
}

export interface ToolContext {
  session: AgentSession
  call: ToolCall
  signal: AbortSignal
  /** Progress for the owner's /status, not for the model */
  progress(text: string): void
}

export interface ToolResult {
  /** For the model; cut to the configured limit */
  content: string | ChatPart[]
  /** For logs and pages */
  details?: unknown
  isError?: boolean
}

export interface AgentSession {
  readonly id: string
  /** `<platform>:<selfId>/<channelId>` */
  readonly chat: string
  /** The plugins under development live here */
  readonly workspace: string
  /**
   * Whether every message the running turn answers came from a bot owner, as `ctx.commands.isOwner()` (the command
   * settings' owners) has it; false between turns. Missing on older harness versions: treat that as not an owner
   */
  readonly byOwner?: boolean
  /** The user id of the message being answered now, on the chat's platform; missing between turns */
  readonly userId?: string
  /** Sends a message to the chat at once, e.g. progress */
  send(text: string): Promise<void>
}

/**
 * The tools registry, `ctx.tools`: the Bot core's, or harness's own on a Bot without one. It only keeps tools: it has
 * no execute(); harness runs the calls of its sessions, and an MCP server may run them its own way.
 */
export interface Tools {
  /** Returns its disposal; the registering plugin's disposal removes it anyway. A name taken already throws */
  register<A>(tool: ToolDefinition<A>): () => void
  /** The same as `ctx.tool()` and register() */
  tool<A>(tool: ToolDefinition<A>): () => void
  /** By name */
  list(filter?: (tool: ToolDefinition) => boolean): ToolDefinition[]
  get(name: string): ToolDefinition | undefined
  /** What a model is sent, by name */
  specs(filter?: (tool: ToolDefinition) => boolean): ToolSpec[]
}

export interface AgentSessionInfo {
  id: string
  chat: string
  model: string
  createdAt: number
  /** Whether a turn is running, and its step */
  running: boolean
  step: number
  queued: number
  todo: TodoItem[]
  usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number }
}

export interface TodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'done'
}

export interface Agent {
  list(): AgentSessionInfo[]
  get(id: string): AgentSessionInfo | undefined
}

export interface ToolBeforeEvent {
  session: AgentSession
  tool: ToolDefinition
  call: ToolCall
  /** Parsed and validated; a listener may replace fields, they are validated again */
  args: any
}

export interface ToolAfterEvent extends ToolBeforeEvent {
  result: ToolResult
}

export interface ToolBlock {
  block: true
  /** Goes back to the model as the tool's result */
  reason: string
}

declare module 'cordis' {
  interface Context {
    // Shaped exactly as the core registry: give way to the SDK's own declaration once harness builds against it
    tools: Tools
    /** Registers a tool for the AI; needs `tools` in `inject` (optional: an older Bot without harness has no registry) */
    tool<A>(tool: ToolDefinition<A>): () => void
    agent: Agent
  }
  interface Events {
    /**
     * @mode waterfall. Before a tool runs, after its arguments were checked: call next() to let it through (change
     * `event.args` first to rewrite them), or return `{ block: true, reason }`. The owner's approval comes after.
     */
    'harness/tool-before'(event: ToolBeforeEvent, next: () => Promise<ToolBlock | void>): ToolBlock | void | Promise<ToolBlock | void>
    /** @mode waterfall. After a tool ran: return next() or another result */
    'harness/tool-after'(event: ToolAfterEvent, next: () => Promise<ToolResult>): ToolResult | Promise<ToolResult>
  }
}
