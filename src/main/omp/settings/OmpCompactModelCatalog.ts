type CatalogObject = Record<string, unknown>
export type CatalogRow = { providerId: string; entry: CatalogObject }

const catalogObject = (value: unknown): value is CatalogObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export function isCompactModelCatalog(value: CatalogObject): boolean {
  return typeof value.version === 'number' || Array.isArray(value.providers) || Array.isArray(value.nodes)
}

function invalid(): never {
  throw new Error('Invalid compact model catalog')
}

function indexOf(value: unknown, size: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value >= size) invalid()
  return value
}

/** OMP compact catalog v1. Resolve the compatibility flag that affects image input. */
export function compactModelRows(data: CatalogObject): CatalogRow[] | null {
  const { version, keys, booleanShapes, nodes, compat, providers } = data
  if (version !== 1 || !Array.isArray(keys) || !keys.every(key => typeof key === 'string') ||
      !Array.isArray(booleanShapes) || !Array.isArray(nodes) || !Array.isArray(compat) || !Array.isArray(providers)) return null

  const catalogNodes = nodes
  const shapes = booleanShapes
  const decoded = new Map<number, unknown>()
  const decoding = new Set<number>()
  const keyAt = (index: unknown): string => keys[indexOf(index, keys.length)]

  function decode(value: unknown): unknown {
    if (!Array.isArray(value)) {
      if (value === null || ['number', 'boolean', 'string'].includes(typeof value)) return value
      return invalid()
    }
    if (value.length !== 1) return invalid()
    if (value[0] === -1) return undefined
    const id = indexOf(value[0], catalogNodes.length)
    if (decoded.has(id)) return decoded.get(id)
    if (decoding.has(id) || decoding.size >= 64) return invalid()
    decoding.add(id)
    const node = catalogNodes[id]
    if (!Array.isArray(node) || !Array.isArray(node[1])) return invalid()

    let result: unknown
    if (node[0] === 1 && node.length === 2) {
      result = node[1].map(decode)
    } else if (node[0] === 0 && node.length === 4) {
      const fields: CatalogObject = Object.create(null)
      const properties = node[1]
      const shape = shapes[indexOf(node[2], shapes.length)]
      const masks = node[3]
      if (properties.length % 2 !== 0 || !Array.isArray(shape) || !Array.isArray(masks) ||
          masks.length > Math.ceil(shape.length / 32) ||
          !masks.every(mask => Number.isInteger(mask) && mask >= 0 && mask <= 0xffffffff)) return invalid()
      for (let i = 0; i < properties.length; i += 2) {
        fields[keyAt(properties[i])] = decode(properties[i + 1])
      }
      for (let i = 0; i < shape.length; i++) {
        fields[keyAt(shape[i])] = (((masks[i >>> 5] ?? 0) >>> (i % 32)) & 1) === 1
      }
      result = fields
    } else {
      return invalid()
    }
    decoding.delete(id)
    decoded.set(id, result)
    return result
  }

  try {
    const compatBases = new Map<string, unknown>(compat)
    const rows: CatalogRow[] = []
    const providerIds = new Set<string>()
    for (const provider of providers) {
      if (!Array.isArray(provider) || provider.length !== 3 ||
          typeof provider[0] !== 'string' || !provider[0] || !Array.isArray(provider[2]) || providerIds.has(provider[0])) return null
      const [providerId, constants, models] = provider
      providerIds.add(providerId)
      const common = decode(constants)
      if (!catalogObject(common)) return null
      const ids = new Set<string>()
      for (const model of models) {
        if (!Array.isArray(model) || model.length < 2 || model.length > 3 ||
            typeof model[0] !== 'string' || !model[0] || ids.has(model[0])) return null
        const [id, fields] = model
        ids.add(id)
        const specific = decode(fields)
        if (!catalogObject(specific)) return null
        const entry: CatalogObject = { id, provider: providerId, ...common, ...specific }
        if (typeof entry.id !== 'string' || !entry.id || typeof entry.provider !== 'string' || !entry.provider) return null
        const delta = model[2]
        if (entry.api === 'openai-completions' && Array.isArray(entry.input) && entry.input.includes('image')) {
          let stripImageInput = catalogObject(entry.compat) && entry.compat.stripImageInput === true
          if (delta !== undefined) {
            if (!Array.isArray(delta) || delta.length !== 2 || !Array.isArray(delta[0])) return null
            const base = decode(compatBases.get(entry.api))
            const changes = decode(delta[1])
            if (!catalogObject(base) || !catalogObject(changes)) return null
            stripImageInput = Object.hasOwn(changes, 'stripImageInput') ? changes.stripImageInput === true :
              base.stripImageInput === true && !delta[0].some(key => keyAt(key) === 'stripImageInput')
          }
          if (stripImageInput) entry.input = entry.input.filter(input => input !== 'image')
        }
        rows.push({ providerId, entry })
      }
    }
    return rows.length ? rows : null
  } catch {
    return null
  }
}
