import { posix as path } from 'node:path'
import { parsePackageMetadata } from './artifact.js'
import { object, own, string } from './errors.js'
import type { Artifact, ModuleMode } from './types.js'

export type Target = { location: string; key: string; value: unknown; underArray: boolean }
const invalidTargetSegment = /^(?:\.{1,2}|node_modules)$/i
export const declaration = /\.d\.[cm]?ts$/
export const javascript = /\.[cm]?jsx?$/

export function localPath(value: string, mapped = false): string | undefined {
  if (mapped && !value.startsWith('./')) return
  const relative = value.replace(/^\.\//, '')
  let result: string
  try {
    result = mapped ? decodeURIComponent(relative) : relative
  } catch {
    return
  }
  if (
    !result ||
    /[\\:\x00-\x1f\x7f]/.test(result) ||
    (mapped && (/%(?:2f|5c)/i.test(relative) || /[?#]/.test(relative))) ||
    result
      .split('/')
      .some(
        (part) =>
          !part || part === '..' || part === '.' || (mapped && invalidTargetSegment.test(part)),
      )
  )
    return
  return result
}

function mapRoot(value: unknown): Record<string, unknown> {
  return object(value) && Object.keys(value).some((key) => key.startsWith('.'))
    ? value
    : { '.': value }
}

export function mapEntries(value: unknown, imports = false): [string, unknown][] {
  return Object.entries(imports ? (object(value) ? value : {}) : mapRoot(value))
}

export function* leaves(
  value: unknown,
  key: string,
  location: string,
  underArray = false,
  depth = 0,
): Generator<Target> {
  if (depth > 32) {
    yield { value: undefined, key, location, underArray }
  } else if (Array.isArray(value)) {
    for (const [index, item] of value.entries())
      yield* leaves(item, key, `${location}[${index}]`, true, depth + 1)
  } else if (object(value) && Object.keys(value).length) {
    for (const [condition, item] of Object.entries(value))
      yield* leaves(item, key, location + '.' + condition, underArray, depth + 1)
  } else {
    yield { value, key, location, underArray }
  }
}

export function* invalidConditions(value: unknown, location: string, depth = 0): Generator<string> {
  if (depth > 32) return
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries())
      yield* invalidConditions(item, `${location}[${index}]`, depth + 1)
  } else if (object(value)) {
    for (const [key, item] of Object.entries(value)) {
      const field = location + '.' + key
      if (/^\.$|^[.#]|^(?:0|[1-9]\d*)$/.test(key) || key === '') yield field
      yield* invalidConditions(item, field, depth + 1)
    }
  }
}

export function patternValues(target: string, files: ReadonlyMap<string, unknown>): string[] {
  if (!target.includes('*')) return files.has(target) ? [''] : []
  const parts = target.split('*')
  const fixedLength = parts.reduce((total, part) => total + part.length, 0)
  const prefix = parts[0]!
  const suffix = parts.at(-1)!
  const found: string[] = []
  for (const file of files.keys()) {
    if (!file.startsWith(prefix) || !file.endsWith(suffix)) continue
    const wildcardLength = (file.length - fixedLength) / (parts.length - 1)
    if (wildcardLength < 1 || !Number.isInteger(wildcardLength)) continue
    const value = file.slice(prefix.length, prefix.length + wildcardLength)
    if (parts.join(value) === file) found.push(value)
  }
  return found
}

interface Selection {
  target: string
  conditions: string[]
}
function select(
  value: unknown,
  active: ReadonlySet<string>,
  imports: boolean,
  star: string,
  depth = 0,
): Selection | null | undefined {
  if (depth > 32) return
  if (value === null) return null
  if (string(value)) {
    const target = value.replaceAll('*', () => star)
    if (!localPath(target, true) && !(imports && !target.startsWith('./'))) return
    return { target, conditions: [] }
  }
  if (Array.isArray(value)) {
    if (!value.length) return null
    let blocked: null | undefined
    for (const item of value) {
      const result = select(item, active, imports, star, depth + 1)
      if (result) return result
      if (result === null) blocked = null
    }
    return blocked
  }
  if (object(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key !== 'default' && !active.has(key)) continue
      const result = select(item, active, imports, star, depth + 1)
      if (result === null) return null
      if (result) return { ...result, conditions: [key, ...result.conditions] }
    }
  }
}

export function resolveMapping(
  value: unknown,
  key: string,
  mode: ModuleMode,
  types = false,
  imports = false,
): Selection | undefined {
  const root = imports ? (object(value) ? value : {}) : mapRoot(value)
  const conditions = new Set(['node', 'node-addons', 'module-sync', mode])
  if (types) conditions.add('types')
  if (own(root, key) && !key.includes('*'))
    return select(root[key], conditions, imports, '') ?? undefined
  const patterns = Object.keys(root)
    .filter((pattern) => pattern.split('*').length === 2)
    .sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length)
  for (const pattern of patterns) {
    const [prefix, suffix] = pattern.split('*') as [string, string]
    if (
      key.startsWith(prefix) &&
      key.endsWith(suffix) &&
      key.length > prefix.length + suffix.length
    )
      return (
        select(
          root[pattern],
          conditions,
          imports,
          key.slice(prefix.length, key.length - suffix.length),
        ) ?? undefined
      )
  }
}

export function isBundled(path: string): boolean {
  return path.startsWith('node_modules/') || path.includes('/node_modules/')
}

const scopeCache = new WeakMap<Artifact, Map<string, 'module' | 'commonjs' | undefined>>()
export function moduleFormat(artifact: Artifact, file: string): 'esm' | 'cjs' | 'auto' | 'asset' {
  if (/\.(?:mjs|mts)$/.test(file)) return 'esm'
  if (/\.(?:cjs|cts)$/.test(file)) return 'cjs'
  if (!/\.(?:js|jsx|ts)$/.test(file)) return 'asset'
  let cached = scopeCache.get(artifact)
  if (!cached) {
    cached = new Map()
    scopeCache.set(artifact, cached)
  }
  for (let directory = path.dirname(file); directory !== '.'; directory = path.dirname(directory)) {
    if (!cached.has(directory)) {
      const manifest = artifact.files.get(directory + '/package.json')
      let format: 'module' | 'commonjs' | undefined
      if (manifest && manifest.size <= 2 * 1024 * 1024) {
        try {
          format = parsePackageMetadata(manifest.data).type === 'module' ? 'module' : 'commonjs'
        } catch {
          format = 'commonjs'
        }
      }
      cached.set(directory, format)
    }
    const type = cached.get(directory)
    if (type) return type === 'module' ? 'esm' : 'cjs'
  }
  return artifact.metadata.type === 'module'
    ? 'esm'
    : artifact.metadata.type === 'commonjs'
      ? 'cjs'
      : 'auto'
}

export function resolveLocal(
  artifact: Artifact,
  file: string,
  legacy: boolean,
): string | undefined {
  if (artifact.files.has(file)) return file
  if (legacy) {
    const nested = artifact.files.get(file + '/package.json')
    let main: string | undefined
    if (nested && nested.size <= 2 * 1024 * 1024) {
      try {
        const value = parsePackageMetadata(nested.data).main
        if (string(value) && localPath(value)) main = path.join(file, value)
      } catch {
        /* metadata rule reports root metadata errors */
      }
    }
    const candidates = [file, ...(main ? [main] : file === '.' ? [] : [file + '/index'])]
    if (main) candidates.push(file + '/index')
    for (const stem of candidates) {
      for (const candidate of [stem, stem + '.js', stem + '.json', stem + '.node'])
        if (artifact.files.has(candidate)) return candidate
    }
  }
}

export interface PublicEntry {
  key: string
  mode: ModuleMode
  file: string
  advertised: boolean
}
export function publicEntries(artifact: Artifact): PublicEntry[] {
  const { metadata, files } = artifact
  if (!own(metadata, 'exports')) {
    const main = string(metadata.main) ? localPath(metadata.main) : 'index.js'
    const file =
      (main && resolveLocal(artifact, main, true)) ||
      (main && main !== 'index.js' ? main : undefined)
    if (!file) return []
    return moduleFormat(artifact, file) === 'esm'
      ? [{ key: '.', mode: 'import', file, advertised: true }]
      : [
          { key: '.', mode: 'import', file, advertised: true },
          { key: '.', mode: 'require', file, advertised: true },
        ]
  }
  const keys = new Set<string>()
  for (const [key, value] of mapEntries(metadata.exports)) {
    if (!key.includes('*')) {
      keys.add(key)
      continue
    }
    for (const { value: target } of leaves(value, key, key)) {
      if (!string(target)) continue
      const local = localPath(target, true)
      if (local?.includes('*'))
        for (const star of patternValues(local, files)) keys.add(key.replace('*', () => star))
    }
  }
  const entries: PublicEntry[] = []
  for (const key of keys) {
    if (key !== '.' && !key.startsWith('./')) continue
    for (const mode of ['import', 'require'] as const) {
      const choice = resolveMapping(metadata.exports, key, mode)
      if (!choice) continue
      const file = localPath(choice.target, true)
      if (!file || !/\.(?:[cm]?js|node)$/.test(file)) continue
      const explicit = choice.conditions.includes(mode) || choice.conditions.includes('module-sync')
      if (mode === 'require' && moduleFormat(artifact, file) === 'esm' && !explicit) continue
      entries.push({ key, mode, file, advertised: explicit || mode === 'import' })
    }
  }
  return entries
}

export function findDeclaration(
  artifact: Artifact,
  file: string,
  legacy = false,
): string | undefined {
  const stem = file.replace(/\.[cm]?[jt]sx?$/, '')
  let candidates =
    file.endsWith('.mjs') || file.endsWith('.mts')
      ? [stem + '.d.mts']
      : file.endsWith('.cjs') || file.endsWith('.cts')
        ? [stem + '.d.cts']
        : [stem + '.d.ts']
  if (legacy && file === stem) candidates = [...candidates, file + '/index.d.ts']
  if (declaration.test(file)) candidates.unshift(file)
  return candidates.find((candidate) => artifact.files.has(candidate))
}

export function binEntries(value: unknown, name: unknown): [string, unknown][] {
  if (string(value) && string(name)) return [[name.split('/').at(-1)!, value]]
  return object(value) ? Object.entries(value) : []
}
