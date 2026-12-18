import { Context, Service } from '@luckylillia-dev/plugin-sdk'
import type { ToolSpec } from '../src/ai.js'
import { toJsonSchema } from '../src/tools-service/schema.js'
import type { ToolDefinition } from '../src/types.js'

/**
 * A stand-in for the `tools` registry newer Bot cores have built in (loaded before any plugin): register / tool /
 * list / get / specs and the ctx.tool() mixin, and no execute(). Written apart from harness's ToolRegistry, so a test
 * that runs harness on it does not compare harness with itself.
 */
export class FakeCoreTools extends Service {
  readonly defs = new Map<string, { def: ToolDefinition; spec: ToolSpec }>()

  constructor(ctx: Context) {
    super(ctx, 'tools')
    ctx.reflect.mixin('tools', ['tool'])
  }

  tool<A>(def: ToolDefinition<A>): () => void {
    return this.register(def)
  }

  register<A>(def: ToolDefinition<A>): () => void {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(def.name)) throw new TypeError(`bad tool name ${def.name}`)
    if (typeof def.execute !== 'function' || def.parameters?.type !== 'object') throw new TypeError(`bad tool ${def.name}`)
    if (this.defs.has(def.name)) throw new Error(`a tool named ${def.name} is registered already`)
    const entry = { def, spec: { name: def.name, description: def.description.trim(), parameters: toJsonSchema(def.parameters, def.name) } }
    delete entry.spec.parameters.default
    delete entry.spec.parameters.description
    // this.ctx is the caller's here: the tool goes with the plugin that registered it
    const dispose = this.ctx.effect(() => {
      if (this.defs.has(def.name)) throw new Error(`a tool named ${def.name} is registered already`)
      this.defs.set(def.name, entry)
      return () => {
        if (this.defs.get(def.name) === entry) this.defs.delete(def.name)
      }
    }, `core ctx.tool(${JSON.stringify(def.name)})`)
    return () => void dispose()
  }

  list(filter?: (tool: ToolDefinition) => boolean): ToolDefinition[] {
    const all = [...this.defs.values()].map(entry => entry.def).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    return filter ? all.filter(filter) : all
  }

  get(name: string): ToolDefinition | undefined {
    return this.defs.get(name)?.def
  }

  specs(filter?: (tool: ToolDefinition) => boolean): ToolSpec[] {
    return this.list(filter).map(def => structuredClone(this.defs.get(def.name)!.spec))
  }
}
