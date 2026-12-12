import type { ToolCall } from '../ai.js'
import type { AgentSession, TodoItem, ToolDefinition } from '../types.js'

export interface ApprovalRequest {
  tool: ToolDefinition
  call: ToolCall
  args: unknown
  /** What the owner reads */
  text: string
  signal: AbortSignal
}

export interface ApprovalAnswer {
  allowed: boolean
  /** Why not, for the model */
  reason?: string
}

/** A session harness made: what the tool service needs of it beyond the public AgentSession */
export interface HarnessSession extends AgentSession {
  /** Files read in this session, by real path: their mtime then. write and edit need one that still holds */
  readonly reads: Map<string, number>
  /** Changed in place by the todo tool */
  readonly todo: TodoItem[]
  /** Replaces todo items and records them in the session log */
  setTodo?(items: readonly TodoItem[]): void
  approve(request: ApprovalRequest): Promise<ApprovalAnswer>
  progress(text: string): void
}

// Only the agent module adds to it, so another plugin cannot make up a session that runs tools
const sessions = new WeakSet<object>()

export function admitSession(session: HarnessSession) {
  sessions.add(session)
}

export function isHarnessSession(value: unknown): value is HarnessSession {
  return typeof value === 'object' && value !== null && sessions.has(value)
}

export function assertHarnessSession(value: unknown): asserts value is HarnessSession {
  if (!isHarnessSession(value)) throw new Error('harness tools only run in sessions harness made')
}
