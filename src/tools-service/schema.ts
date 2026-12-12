import type { Schema } from '@luckylillia-dev/plugin-sdk'

export type JsonSchema = Record<string, unknown>

/**
 * The subset of schemastery a tool's parameters may use, as JSON Schema: object, string, number / natural /
 * integer, boolean, array, dict and a union of constants, with their description and default. Anything else throws,
 * so a tool fails when it is registered rather than when the model calls it.
 */
export function toJsonSchema(schema: Schema, path = 'parameters'): JsonSchema {
  const meta = schema.meta ?? {}
  const result = convert(schema, path)
  const description = typeof meta.description === 'string' ? meta.description
    : meta.description && typeof meta.description === 'object' ? (meta.description as Record<string, string>).zh ?? Object.values(meta.description)[0]
      : undefined
  if (description) result.description = description
  if (meta.default !== undefined && typeof meta.default !== 'function') result.default = meta.default
  return result
}

function convert(schema: Schema, path: string): JsonSchema {
  const meta = schema.meta ?? {}
  switch (schema.type) {
    case 'string': {
      const result: JsonSchema = { type: 'string' }
      if (meta.pattern) result.pattern = meta.pattern.source
      if (meta.min !== undefined) result.minLength = meta.min
      if (meta.max !== undefined) result.maxLength = meta.max
      return result
    }
    case 'number': {
      // natural() is number().step(1).min(0)
      const result: JsonSchema = { type: meta.step === 1 ? 'integer' : 'number' }
      if (meta.min !== undefined) result.minimum = meta.min
      if (meta.max !== undefined) result.maximum = meta.max
      return result
    }
    case 'boolean':
      return { type: 'boolean' }
    case 'const':
      return { enum: [schema.value] }
    case 'array': {
      const result: JsonSchema = { type: 'array', items: toJsonSchema(schema.inner!, `${path}[]`) }
      if (meta.min !== undefined) result.minItems = meta.min
      if (meta.max !== undefined) result.maxItems = meta.max
      return result
    }
    case 'dict':
      return { type: 'object', additionalProperties: toJsonSchema(schema.inner!, `${path}{}`) }
    case 'object': {
      const properties: Record<string, JsonSchema> = {}
      const required: string[] = []
      for (const [key, inner] of Object.entries(schema.dict ?? {})) {
        properties[key] = toJsonSchema(inner, `${path}.${key}`)
        if (inner.meta?.required) required.push(key)
      }
      return { type: 'object', properties, ...required.length ? { required } : {}, additionalProperties: false }
    }
    case 'union': {
      const values = (schema.list ?? []).map((item) => {
        if (item.type !== 'const') throw new TypeError(`${path}: only a union of constants is supported, got ${item.type}`)
        return item.value
      })
      if (!values.length) throw new TypeError(`${path}: an empty union`)
      const types = [...new Set(values.map(value => typeof value))]
      return types.length === 1 && ['string', 'number', 'boolean'].includes(types[0]) ? { type: types[0], enum: values } : { enum: values }
    }
    default:
      throw new TypeError(`${path}: schemastery type ${schema.type} cannot be given to a model`)
  }
}
