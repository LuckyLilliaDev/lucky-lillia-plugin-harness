import { Context, Service } from '@luckylillia-dev/plugin-sdk'
import type { ToolSpec } from '../ai.js'
import type { ToolDefinition, Tools } from '../types.js'
import { toJsonSchema } from './schema.js'

export const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/

interface Entry {
  def: ToolDefinition
  spec: ToolSpec
}

/**
 * Harness's own `ctx.tools` and `ctx.tool()`, provided only on a Bot whose core has no `tools` registry. It behaves as
 * the core's does: it keeps tools and their JSON Schema, and runs nothing (ToolExecutor does that for harness).
 * Called through ctx, `this.ctx` is the caller's context, which a tool belongs to; those calls run on a shadow of the
 * instance, so fields are changed in place, never reassigned.
 */
export class ToolRegistry extends Service implements Tools {
  private readonly entries = new Map<string, Entry>()

  constructor(ctx: Context) {
    super(ctx, 'tools')
    // reflect.mixin: newer cordis drops ctx.mixin
    ctx.reflect.mixin('tools', ['tool'])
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

  get(name: string): ToolDefinition | undefined {
    return this.entries.get(name)?.def
  }

  specs(filter?: (tool: ToolDefinition) => boolean): ToolSpec[] {
    const all = this.sorted()
    return (filter ? all.filter(entry => filter(entry.def)) : all).map(entry => structuredClone(entry.spec))
  }

  private sorted(): Entry[] {
    return [...this.entries.values()].sort((a, b) => a.def.name < b.def.name ? -1 : a.def.name > b.def.name ? 1 : 0)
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
