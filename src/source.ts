import { parse } from '@babel/parser'
import { posix as path } from 'node:path'
import { object, string } from './errors.js'
import { declaration, isBundled, javascript, moduleFormat } from './resolution.js'
import type { Artifact, ModuleMode } from './types.js'

export interface Reference {
  specifier: string
  mode: ModuleMode
  optional: boolean
  typeOnly: boolean
}
interface Source {
  file: string
  references: Reference[]
  unparsed?: string
  topLevelAwait?: boolean
}
const sourceCache = new WeakMap<Artifact, Source[]>()

export function scanSources(artifact: Artifact): Source[] {
  const prior = sourceCache.get(artifact)
  if (prior) return prior
  const sources: Source[] = []
  sourceCache.set(artifact, sources)
  for (const [file, entry] of artifact.files) {
    const types = declaration.test(file)
    if (isBundled(file) || (!types && !javascript.test(file))) continue
    const source: Source = { file, references: [] }
    sources.push(source)
    if (entry.size > 5 * 1024 * 1024) {
      source.unparsed = 'exceeds the 5 MiB source-analysis limit'
      continue
    }
    const input = entry.data.toString('utf8')
    const format = moduleFormat(artifact, file)
    let tree: unknown
    try {
      const result = parse(input, {
        sourceType: types
          ? 'unambiguous'
          : format === 'esm'
            ? 'module'
            : format === 'cjs'
              ? 'commonjs'
              : 'unambiguous',
        plugins: types ? [['typescript', { dts: true }]] : file.endsWith('.jsx') ? ['jsx'] : [],
        createImportExpressions: true,
        attachComment: false,
        errorRecovery: true,
      })
      if (result.errors?.length && !types)
        source.unparsed = 'contains syntax the declared module format cannot parse'
      if (result.errors?.length && types)
        source.unparsed = 'contains declaration syntax the parser could not validate'
      tree = result.program
    } catch {
      source.unparsed = 'contains syntax the parser could not analyze'
      continue
    }
    const visit = (value: unknown, optional = false, functionScope = false) => {
      if (!object(value)) return
      const add = (literal: unknown, mode: ModuleMode, typeOnly = types) => {
        if (!object(literal)) return
        if (literal.type === 'StringLiteral' && string(literal.value)) {
          source.references.push({ specifier: literal.value, mode, optional, typeOnly })
        } else if (
          literal.type === 'TemplateLiteral' &&
          Array.isArray(literal.expressions) &&
          !literal.expressions.length &&
          Array.isArray(literal.quasis)
        ) {
          const part: unknown = literal.quasis[0]
          if (object(part) && object(part.value) && string(part.value.cooked))
            source.references.push({ specifier: part.value.cooked, mode, optional, typeOnly })
        }
      }
      const { type } = value
      if (type === 'AwaitExpression' && !functionScope) source.topLevelAwait = true
      if (
        type === 'ImportDeclaration' ||
        type === 'ExportNamedDeclaration' ||
        type === 'ExportAllDeclaration'
      )
        add(
          value.source,
          'import',
          types || value.importKind === 'type' || value.exportKind === 'type',
        )
      if (type === 'ImportExpression') add(value.source, 'import')
      if (type === 'TSImportType') add(value.argument, 'import', true)
      if (type === 'TSExternalModuleReference') add(value.expression, 'require', true)
      if (type === 'CallExpression' && object(value.callee) && Array.isArray(value.arguments)) {
        const callee = value.callee
        if (callee.type === 'Identifier' && callee.name === 'require')
          add(value.arguments[0], 'require')
        if (
          callee.type === 'MemberExpression' &&
          object(callee.object) &&
          callee.object.name === 'require' &&
          object(callee.property) &&
          (callee.property.name === 'resolve' || callee.property.value === 'resolve')
        )
          add(value.arguments[0], 'require')
      }
      const insideFunction = functionScope || /Function|Method/.test(String(type))
      for (const [key, child] of Object.entries(value)) {
        if (key === 'loc' || key === 'extra') continue
        const guarded =
          optional ||
          (type === 'TryStatement' && key === 'block' && !!value.handler) ||
          ((type === 'IfStatement' || type === 'ConditionalExpression') &&
            (key === 'consequent' || key === 'alternate')) ||
          (type === 'LogicalExpression' && key === 'right')
        if (Array.isArray(child)) child.forEach((item) => visit(item, guarded, insideFunction))
        else if (object(child) && string(child.type)) visit(child, guarded, insideFunction)
      }
    }
    try {
      visit(tree)
    } catch {
      source.unparsed = 'exceeds the syntax-tree analysis limit'
    }
    if (types)
      for (const match of input.matchAll(/^\s*\/\/\/\s*<reference\s+path=["']([^"']+)["']/gm)) {
        const name = match[1]!
        source.references.push({
          specifier: name.startsWith('.') ? name : './' + name,
          mode: 'import',
          optional: false,
          typeOnly: true,
        })
      }
    if (types)
      for (const match of input.matchAll(/^\s*\/\/\/\s*<reference\s+types=["']([^"']+)["']/gm)) {
        const name = match[1]!
        const definite = name === 'node' || name.startsWith('@types/')
        source.references.push({
          specifier: name === 'node' ? '@types/node' : name,
          mode: 'import',
          optional: !definite,
          typeOnly: true,
        })
      }
  }
  return sources
}

export function relativeReference(file: string, specifier: string): string | undefined {
  const url = specifier.replace(/[?#].*$/, '')
  let relative: string
  try {
    relative = decodeURIComponent(url)
  } catch {
    return
  }
  if (/[\\\x00-\x1f]/.test(relative) || /%(?:2f|5c)/i.test(url)) return
  const target = path.normalize(path.join(path.dirname(file), relative))
  if (!target.startsWith('../') && target !== '..') return target
}
