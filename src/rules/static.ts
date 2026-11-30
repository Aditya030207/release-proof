import { isBuiltin } from 'node:module'
import npmArg from 'npm-package-arg'
import semver from 'semver'
import spdx from 'spdx-expression-parse'
import validateName from 'validate-npm-package-name'
import { object, own, string } from '../errors.js'
import {
  binEntries,
  declaration,
  findDeclaration,
  invalidConditions,
  isBundled,
  leaves,
  localPath,
  mapEntries,
  moduleFormat,
  patternValues,
  publicEntries,
  resolveLocal,
  resolveMapping,
} from '../resolution.js'
import { relativeReference, scanSources } from '../source.js'
import { safeBinName } from '../config.js'
import type { Artifact, Category, Metadata, Rule, RuleOutcome, Severity } from '../types.js'
import { createRedactor, secretMatches, sensitivePath } from '../secrets.js'

type Finding = NonNullable<RuleOutcome['findings']>[number]
const manifest = (message: string): Finding => ({ message, file: 'package.json' })
export const dependencyFields = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'devDependencies',
] as const
export function deps(metadata: Metadata, field: (typeof dependencyFields)[number]): Metadata {
  const value = metadata[field]
  return object(value) ? value : {}
}

export function installedDependency(metadata: Metadata, name: string): boolean {
  return dependencyFields.slice(0, 3).some((field) => own(deps(metadata, field), name))
}

export function rule(
  id: string,
  name: string,
  category: Category,
  severity: Severity,
  description: string,
  fix: string,
  check: Rule['check'] = () => ({}),
  prerequisite: Rule['prerequisite'] = 'artifact',
): Rule {
  return {
    id,
    name,
    category,
    severity,
    description,
    fix,
    check,
    prerequisite,
    documentation:
      'https://github.com/Aditya030207/release-proof/blob/main/docs/rules.md#' +
      id.toLowerCase().replaceAll('_', '-'),
  }
}

function workspaceList(value: unknown): string[] | undefined {
  const list = object(value) ? value.packages : value
  return Array.isArray(list) &&
    list.every(
      (item) =>
        string(item) &&
        item &&
        !item.startsWith('/') &&
        !/[\\:\x00-\x1f]/.test(item) &&
        !item.split('/').includes('..'),
    )
    ? list
    : undefined
}

export function validPackageName(value: unknown): value is string {
  return string(value) && validateName(value).validForNewPackages
}

const metadataRules = [
  rule(
    'PACKAGE_METADATA_INVALID',
    'Package metadata',
    'metadata',
    'ERROR',
    'Validates name, version, module type, engines, workspace and packing fields.',
    'Correct the indicated package.json field and rebuild the tarball.',
    ({ artifact: { metadata: pkg } }) => {
      const findings: Finding[] = []
      if (!validPackageName(pkg.name))
        findings.push(manifest('Package name must be a valid npm name.'))
      const version = string(pkg.version) ? semver.parse(pkg.version) : null
      const canonical =
        version && version.version + (version.build.length ? '+' + version.build.join('.') : '')
      if (!version || pkg.version !== canonical)
        findings.push(manifest('Package version must be a canonical semantic version.'))
      if (pkg.type !== undefined && pkg.type !== 'module' && pkg.type !== 'commonjs')
        findings.push(manifest('type must be "module" or "commonjs".'))
      if (pkg.private !== undefined && typeof pkg.private !== 'boolean')
        findings.push(manifest('private must be boolean.'))
      if (pkg.workspaces !== undefined && !workspaceList(pkg.workspaces))
        findings.push(manifest('workspaces must list repository-relative package patterns.'))
      if (
        pkg.files !== undefined &&
        (!Array.isArray(pkg.files) ||
          !pkg.files.every(
            (v) =>
              string(v) &&
              v.length > 0 &&
              !v.startsWith('/') &&
              !/[\\:\x00-\x1f]/.test(v) &&
              !v.split('/').includes('..'),
          ))
      )
        findings.push(manifest('files must contain relative package paths or patterns.'))
      if (
        pkg.engines !== undefined &&
        (!object(pkg.engines) ||
          Object.entries(pkg.engines).some(
            ([key, value]) => !string(value) || (key === 'node' && !semver.validRange(value)),
          ))
      )
        findings.push(manifest('engines must be an object with a valid semver range for Node.js.'))
      return { findings }
    },
  ),
  rule(
    'PACKAGE_METADATA_RECOMMENDED',
    'Publication metadata and documentation',
    'metadata',
    'WARNING',
    'Reviews license and repository metadata and essential documentation.',
    'Add accurate metadata and include relevant documentation in the tarball.',
    ({ artifact: { metadata: pkg, files } }) => {
      const findings: Finding[] = []
      if (pkg.private === true)
        findings.push(manifest('This package is marked private and npm will reject publication.'))
      if (
        pkg.repository !== undefined &&
        !(string(pkg.repository) && pkg.repository.trim()) &&
        !(object(pkg.repository) && string(pkg.repository.url) && pkg.repository.url.trim())
      )
        findings.push(
          manifest('repository must be a nonempty URL/shorthand or an object with a URL.'),
        )
      if (![...files.keys()].some((file) => /^readme(?:\.[^/]+)?$/i.test(file)))
        findings.push(manifest('No root README is included.'))
      if (pkg.license !== 'UNLICENSED') {
        const license = pkg.license
        if (string(license) && license.startsWith('SEE LICENSE IN ')) {
          if (!files.has(license.slice(15)))
            findings.push(manifest('The file referenced by license is missing.'))
        } else {
          try {
            if (!string(license) || !spdx(license)) throw new Error()
          } catch {
            findings.push(
              manifest('Use a valid SPDX license expression or SEE LICENSE IN <filename>.'),
            )
          }
          if (
            ![...files.keys()].some((file) => /^(?:licen[cs]e|copying)(?:[.-][^/]+)?$/i.test(file))
          )
            findings.push(manifest('No root license file is included.'))
        }
      }
      return { findings }
    },
  ),
]

const exportRules = [
  rule(
    'ENTRY_POINT_MISSING',
    'Legacy entry points',
    'exports',
    'ERROR',
    'Validates main and module against the published files.',
    'Build first, then check files, .npmignore and .gitignore, or correct the entry point.',
    ({ artifact }) => {
      const findings: Finding[] = []
      for (const field of ['main', 'module']) {
        const value = artifact.metadata[field]
        if (value === undefined) continue
        const target = string(value) ? localPath(value) : undefined
        if (!target || !resolveLocal(artifact, target, field === 'main'))
          findings.push(
            manifest(
              `The ${field} entry ${string(value) ? JSON.stringify(value) : '<invalid>'} is missing or invalid.`,
            ),
          )
      }
      return { findings }
    },
  ),
  rule(
    'EXPORT_TARGET_MISSING',
    'Published exports and imports',
    'exports',
    'ERROR',
    'Validates package mappings, condition trees and wildcard targets.',
    'Include the generated target in the tarball or update the mapping. Use null to block a subpath.',
    ({ artifact }) => {
      const findings: Finding[] = []
      for (const field of ['exports', 'imports'] as const) {
        const value = artifact.metadata[field]
        if (value === undefined) continue
        const imports = field === 'imports'
        if (imports && !object(value)) {
          findings.push(manifest('imports must be an object.'))
          continue
        }
        for (const [key, target] of mapEntries(value, imports)) {
          const location = `${field}[${JSON.stringify(key)}]`
          const valid = imports
            ? key.startsWith('#') && key.length > 1 && !key.startsWith('#/')
            : key === '.' || (key.startsWith('./') && !!localPath(key, true))
          if (!valid || key.split('*').length > 2) {
            findings.push(manifest(`${location} is an invalid or mixed condition/subpath key.`))
            continue
          }
          for (const condition of invalidConditions(target, location))
            findings.push(manifest(`${condition} is an invalid condition key.`))
          for (const leaf of leaves(target, key, location)) {
            if (leaf.value === null || (object(leaf.value) && Object.keys(leaf.value).length === 0))
              continue
            const relative = string(leaf.value) ? localPath(leaf.value, true) : undefined
            if (
              relative &&
              (!relative.includes('*') || key.includes('*')) &&
              patternValues(relative, artifact.files).length
            )
              continue
            if (
              imports &&
              string(leaf.value) &&
              !leaf.value.startsWith('./') &&
              (isBuiltin(leaf.value) ||
                installedDependency(artifact.metadata, packageName(leaf.value)))
            )
              continue
            findings.push({
              ...manifest(
                `${leaf.location} points to a missing or invalid target ${JSON.stringify(leaf.value) ?? '<invalid>'}.`,
              ),
              severity:
                leaf.underArray || (relative?.includes('*') && key.includes('*'))
                  ? 'WARNING'
                  : undefined,
            })
          }
        }
      }
      return { findings }
    },
  ),
  rule(
    'MODULE_FORMAT_MISMATCH',
    'Published JavaScript module formats',
    'exports',
    'WARNING',
    'Looks for parse issues and a synchronous require target that uses top-level await.',
    'Align file extensions and type metadata with the delivered JavaScript and exercise the advertised entry points.',
    ({ artifact }) => {
      const sources = new Map(scanSources(artifact).map((source) => [source.file, source]))
      const entries = publicEntries(artifact)
      const findings: Finding[] = []
      for (const file of new Set(entries.map((entry) => entry.file))) {
        const source = sources.get(file)
        if (source?.unparsed)
          findings.push({ message: `Public JavaScript ${source.unparsed}.`, file })
        if (
          source?.topLevelAwait &&
          entries.some((entry) => entry.file === file && entry.mode === 'require')
        )
          findings.push({
            message: 'A require target uses top-level await and cannot load synchronously.',
            file,
            severity: 'ERROR',
          })
      }
      return entries.length
        ? { findings }
        : { skipped: 'No JavaScript module entry was identified.' }
    },
  ),
]

function optionalPeer(metadata: Metadata, name: string): boolean {
  const peers = metadata.peerDependenciesMeta
  if (!object(peers) || !own(peers, name) || !own(deps(metadata, 'peerDependencies'), name))
    return false
  const entry = peers[name]
  return object(entry) && entry.optional === true
}

function packageName(specifier: string): string {
  return specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/')
}

function checkDeclarations(artifact: Artifact): RuleOutcome {
  const { metadata, files } = artifact
  const findings: Finding[] = []
  const top = metadata.types ?? metadata.typings
  const typed =
    top !== undefined ||
    metadata.typesVersions !== undefined ||
    [...files.keys()].some((file) => declaration.test(file) && !isBundled(file)) ||
    mapEntries(metadata.exports).some(([key, value]) =>
      [...leaves(value, key, key)].some((leaf) => /\.types(?:\.|$)/.test(leaf.location)),
    )
  if (!typed)
    return { skipped: 'Package does not advertise or include bundled TypeScript declarations.' }
  for (const key of ['types', 'typings']) {
    const value = metadata[key]
    if (value === undefined) continue
    const file = string(value) ? localPath(value) : undefined
    if (!file || !declaration.test(file) || !files.has(file))
      findings.push(manifest(`${key} must reference a packaged declaration file.`))
  }
  for (const entry of publicEntries(artifact)) {
    const explicit = own(metadata, 'exports')
      ? resolveMapping(metadata.exports, entry.key, entry.mode, true)
      : undefined
    const target =
      explicit && explicit.conditions.includes('types')
        ? localPath(explicit.target, true)
        : undefined
    const fallback =
      !own(metadata, 'exports') && entry.key === '.' && string(top) ? localPath(top) : undefined
    const found = target ?? fallback ?? findDeclaration(artifact, entry.file)
    if (!found || !declaration.test(found) || !files.has(found)) {
      findings.push({
        ...manifest(`No packaged declarations resolved for ${entry.key} (${entry.mode}).`),
        severity: target || fallback ? 'ERROR' : 'WARNING',
      })
    } else {
      const js = moduleFormat(artifact, entry.file)
      const dts = moduleFormat(artifact, found)
      if (js !== 'auto' && js !== 'asset' && dts !== 'auto' && js !== dts)
        findings.push({
          message: `Declaration format ${dts} differs from ${js} JavaScript for ${entry.key} (${entry.mode}).`,
          file: found,
          severity: 'WARNING',
        })
    }
  }
  for (const source of scanSources(artifact).filter(({ file }) => declaration.test(file))) {
    if (source.unparsed)
      findings.push({
        message: `Declaration ${source.unparsed}.`,
        file: source.file,
        severity: 'WARNING',
      })
    for (const ref of source.references) {
      if (!ref.specifier.startsWith('./') && !ref.specifier.startsWith('../')) continue
      const target = relativeReference(source.file, ref.specifier)
      if (!target || (!findDeclaration(artifact, target, true) && !files.has(target)))
        findings.push({
          message: `Declaration references unavailable file ${JSON.stringify(ref.specifier)}.`,
          file: source.file,
        })
    }
  }
  return { findings }
}

export function classifySpec(
  name: string,
  value: unknown,
): 'valid' | 'invalid' | 'local' | 'workspace' | 'remote' {
  if (!validPackageName(name) || !string(value) || !value.trim()) return 'invalid'
  if (/^(?:workspace|catalog):/.test(value)) return 'workspace'
  if (/^(?:link|portal):/.test(value)) return 'local'
  try {
    const parsed = npmArg.resolve(name, value)
    if (parsed.type === 'directory' || parsed.type === 'file') return 'local'
    if (parsed.type === 'git' || parsed.type === 'remote') return 'remote'
    return 'valid'
  } catch {
    return 'invalid'
  }
}

const dependencyRules = [
  rule(
    'DEPENDENCY_SPEC_INVALID',
    'Dependency metadata',
    'dependencies',
    'ERROR',
    'Checks npm dependency declarations and flags nonportable local/workspace specs.',
    'Use a valid npm package name and published dependency spec. Rewrite workspace protocols before packing.',
    ({ artifact: { metadata } }) => {
      const findings: Finding[] = []
      for (const field of dependencyFields) {
        if (metadata[field] === undefined) continue
        if (!object(metadata[field])) {
          findings.push(manifest(`${field} must be an object.`))
          continue
        }
        for (const [name, value] of Object.entries(deps(metadata, field))) {
          const kind = classifySpec(name, value)
          if (kind === 'valid' || kind === 'remote') continue
          findings.push({
            ...manifest(`${field} contains a ${kind} spec for ${JSON.stringify(name)}.`),
            severity:
              field === 'devDependencies' && (kind === 'local' || kind === 'workspace')
                ? 'WARNING'
                : undefined,
          })
        }
      }
      if (metadata.peerDependenciesMeta !== undefined) {
        const config = metadata.peerDependenciesMeta
        if (!object(config)) findings.push(manifest('peerDependenciesMeta must be an object.'))
        else
          for (const [name, entry] of Object.entries(config)) {
            if (
              !object(entry) ||
              (entry.optional !== undefined && typeof entry.optional !== 'boolean')
            )
              findings.push(manifest(`Invalid peer metadata for ${JSON.stringify(name)}.`))
            if (!own(deps(metadata, 'peerDependencies'), name))
              findings.push({
                ...manifest(
                  `Peer metadata for ${JSON.stringify(name)} has no peer dependency declaration.`,
                ),
                severity: 'WARNING',
              })
          }
      }
      return { findings }
    },
  ),
]

type DependencyFindings = Record<
  | 'RUNTIME_DEPENDENCY_UNDECLARED'
  | 'DEV_DEPENDENCY_USED_AT_RUNTIME'
  | 'RUNTIME_REFERENCE_MISSING'
  | 'DEPENDENCY_USAGE_UNCERTAIN',
  Finding[]
>
const dependencyCache = new WeakMap<Artifact, DependencyFindings>()
function analyzeDependencies(artifact: Artifact): DependencyFindings {
  const cached = dependencyCache.get(artifact)
  if (cached) return cached
  const findings: DependencyFindings = {
    RUNTIME_DEPENDENCY_UNDECLARED: [],
    DEV_DEPENDENCY_USED_AT_RUNTIME: [],
    RUNTIME_REFERENCE_MISSING: [],
    DEPENDENCY_USAGE_UNCERTAIN: [],
  }
  const used = new Set<string>()
  const { metadata, files } = artifact
  for (const file of files.keys()) {
    const bundled = /(?:^|\/)node_modules\/(@[^/]+\/[^/]+|[^/]+)/.exec(file)
    if (bundled) used.add(bundled[1]!)
  }
  for (const [key, value] of mapEntries(metadata.imports, true))
    for (const leaf of leaves(value, key, key))
      if (string(leaf.value) && !leaf.value.startsWith('.')) used.add(packageName(leaf.value))
  const sources = scanSources(artifact)
  let incomplete = false
  for (const source of sources) {
    if (source.unparsed && !declaration.test(source.file)) {
      incomplete = true
      findings.DEPENDENCY_USAGE_UNCERTAIN.push({
        message: `Dependency analysis ${source.unparsed}.`,
        file: source.file,
      })
    }
    const seen = new Set<string>()
    for (const ref of source.references) {
      const { specifier: spec } = ref
      const fingerprint = [spec, ref.typeOnly, ref.mode].join('\u0000')
      if (seen.has(fingerprint) && ref.optional) continue
      seen.add(fingerprint)
      const location = { file: source.file }
      if (isBuiltin(spec)) continue
      if (spec.startsWith('./') || spec.startsWith('../')) {
        if (ref.typeOnly) continue
        const target = relativeReference(source.file, spec)
        const legacy = ref.mode === 'require'
        if (!target || !resolveLocal(artifact, target, legacy))
          findings.RUNTIME_REFERENCE_MISSING.push({
            ...location,
            message: `Relative reference ${JSON.stringify(spec)} is absent from the tarball.`,
            severity: ref.optional ? 'WARNING' : undefined,
          })
        continue
      }
      if (spec.startsWith('#')) {
        const alias = resolveMapping(metadata.imports, spec, ref.mode, ref.typeOnly, true)
        if (
          !alias ||
          (alias.target.startsWith('./') && !files.has(localPath(alias.target, true) ?? ''))
        )
          findings.RUNTIME_REFERENCE_MISSING.push({
            ...location,
            message: `Package alias ${JSON.stringify(spec)} has no matching root imports mapping.`,
            severity: 'WARNING',
          })
        else if (!alias.target.startsWith('.')) used.add(packageName(alias.target))
        continue
      }
      if (spec.startsWith('node:')) {
        findings.RUNTIME_REFERENCE_MISSING.push({
          ...location,
          message: `Builtin ${JSON.stringify(spec)} is unknown to the verifier's Node.js version.`,
          severity: 'WARNING',
        })
        continue
      }
      if (spec.startsWith('/') || /^(?:file:|[A-Za-z]:[\\/])/.test(spec)) {
        findings.RUNTIME_REFERENCE_MISSING.push({
          ...location,
          message: 'Runtime reference depends on an absolute local file.',
          severity: ref.optional ? 'WARNING' : undefined,
        })
        continue
      }
      if (/^[a-z][a-z+.-]*:/i.test(spec)) continue
      const name = packageName(spec)
      used.add(name)
      if (name === metadata.name && own(metadata, 'exports')) {
        const selected = resolveMapping(
          metadata.exports,
          spec === name ? '.' : '.' + spec.slice(name.length),
          ref.mode,
          ref.typeOnly,
        )
        if (!selected)
          findings.RUNTIME_REFERENCE_MISSING.push({
            ...location,
            message: `Self-reference ${JSON.stringify(spec)} is not exported for ${ref.mode}.`,
            severity: ref.optional || ref.typeOnly ? 'WARNING' : undefined,
          })
      } else if (
        !installedDependency(metadata, name) &&
        !files.has(`node_modules/${name}/package.json`)
      ) {
        const id = own(deps(metadata, 'devDependencies'), name)
          ? 'DEV_DEPENDENCY_USED_AT_RUNTIME'
          : 'RUNTIME_DEPENDENCY_UNDECLARED'
        findings[id].push({
          ...location,
          message: `${ref.typeOnly ? 'Declaration' : 'Runtime source'} references ${JSON.stringify(spec)} without an installed dependency declaration${id === 'DEV_DEPENDENCY_USED_AT_RUNTIME' ? ' (listed only in devDependencies)' : ''}.`,
        })
      } else if (
        (own(deps(metadata, 'optionalDependencies'), name) || optionalPeer(metadata, name)) &&
        !ref.optional &&
        !ref.typeOnly
      ) {
        findings.DEPENDENCY_USAGE_UNCERTAIN.push({
          ...location,
          message: `Optional dependency ${JSON.stringify(name)} appears to load without a fallback.`,
        })
      }
    }
  }
  if (sources.length && !incomplete)
    for (const name of Object.keys(deps(metadata, 'dependencies'))) {
      if (!used.has(name))
        findings.DEPENDENCY_USAGE_UNCERTAIN.push(
          manifest(
            `${JSON.stringify(name)} was not seen in literal imports. Check dynamic loading and configuration before removing it.`,
          ),
        )
    }
  dependencyCache.set(artifact, findings)
  return findings
}

const dependencyDiagnostics = [
  [
    'RUNTIME_DEPENDENCY_UNDECLARED',
    'Undeclared dependencies',
    'WARNING',
    'Finds literal package references absent from installed dependency sections.',
  ],
  [
    'DEV_DEPENDENCY_USED_AT_RUNTIME',
    'Development-only dependencies in published code',
    'WARNING',
    'Finds published references to development-only dependencies.',
  ],
  [
    'RUNTIME_REFERENCE_MISSING',
    'Published module references',
    'ERROR',
    'Checks relative modules, package aliases and self-references.',
  ],
  [
    'DEPENDENCY_USAGE_UNCERTAIN',
    'Dependency usage and optional fallbacks',
    'WARNING',
    'Reports analysis gaps, possible unused dependencies and unguarded optional imports.',
  ],
] as const

const cliRule = rule(
  'CLI_ENTRY_MISSING',
  'Published CLI executables',
  'cli',
  'ERROR',
  'Validates bin paths, Node shebangs and portable command names.',
  'Package the executable with a portable Node shebang and executable permission.',
  ({ artifact: { metadata, files } }) => {
    if (metadata.bin === undefined) return { skipped: 'Package declares no bin commands.' }
    const findings: Finding[] = []
    const names = new Set<string>()
    const entries = binEntries(metadata.bin, metadata.name)
    if (!entries.length && !object(metadata.bin))
      findings.push(manifest('bin must be a string or a mapping.'))
    for (const [name, value] of entries) {
      if (!safeBinName(name) || names.has(name.toLowerCase()))
        findings.push(
          manifest(
            `bin command ${JSON.stringify(name)} is unsafe or collides on case-insensitive systems.`,
          ),
        )
      names.add(name.toLowerCase())
      const target = string(value) ? localPath(value) : undefined
      const file = target && files.get(target)
      if (!file) {
        findings.push(
          manifest(`bin command ${JSON.stringify(name)} does not point to a published file.`),
        )
        continue
      }
      const firstLine = file.data.subarray(0, 256).toString('utf8').split('\n')[0] ?? ''
      if (
        !/^#![ \t]*(?:\/usr\/bin\/env[ \t]+(?:-S[ \t]+)?node(?:[ \t]|$)|(?:\/[^ \t]+)*\/node(?:[ \t]|$))/.test(
          firstLine,
        )
      )
        findings.push({
          message:
            'Executable lacks a supported Node.js shebang. Other interpreters may be platform-specific.',
          file: file.path,
          severity: 'WARNING',
        })
      else if (firstLine.endsWith('\r') || !/^#!\/usr\/bin\/env node$/.test(firstLine))
        findings.push({
          message: 'Use #!/usr/bin/env node with LF line endings for portability.',
          file: file.path,
          severity: 'WARNING',
        })
      if (!(file.mode & 0o111))
        findings.push({
          message: 'Archive mode has no executable bit. npm may repair it during install.',
          file: file.path,
          severity: 'WARNING',
        })
      if (/\.(?:ts|jsx|tsx|exe|cmd|bat|ps1)$/i.test(file.path))
        findings.push({
          message:
            'Executable extension may require a platform-specific interpreter or build step.',
          file: file.path,
          severity: 'WARNING',
        })
    }
    return { findings }
  },
)

export const staticRules: Rule[] = [
  ...metadataRules,
  ...exportRules,
  rule(
    'TYPE_DECLARATION_MISSING',
    'Published TypeScript declarations',
    'typescript',
    'ERROR',
    'Checks advertised declaration files, conditional resolution, formats and relative declaration references.',
    'Package the generated declarations, use format-specific types mappings and run a TypeScript consumer probe.',
    ({ artifact }) => checkDeclarations(artifact),
  ),
  ...dependencyRules,
  ...dependencyDiagnostics.map(([id, name, severity, description]) =>
    rule(
      id,
      name,
      'dependencies',
      severity,
      description,
      'Correct the published reference or dependency declaration. Confirm optional and computed references in a consumer.',
      ({ artifact }) => ({ findings: analyzeDependencies(artifact)[id] }),
    ),
  ),
  cliRule,
  rule(
    'SENSITIVE_FILE_INCLUDED',
    'Potential sensitive content',
    'secrets',
    'WARNING',
    'Detects common sensitive filenames and recognizable credential patterns.',
    'Remove the file from the package and rotate any exposed credentials. Allowlist reviewed paths as needed.',
    ({ artifact, config }) => {
      const findings: Finding[] = []
      const excluded = new Set(config.allowedFiles)
      const redact = createRedactor(artifact)
      for (const entry of artifact.files.values()) {
        if (excluded.has(entry.path)) continue
        if (sensitivePath(entry.path))
          findings.push({
            message: 'Filename suggests local or sensitive data.',
            file: redact(entry.path),
          })
        if (secretMatches(entry.data).length)
          findings.push({
            message: 'Recognized credential or private-key pattern. Value redacted.',
            file: redact(entry.path),
            severity: 'ERROR',
          })
      }
      return { findings }
    },
  ),
  rule(
    'PACKAGE_SIZE_EXCEEDED',
    'Compressed size budget',
    'packageSize',
    'WARNING',
    'Compares compressed archive bytes with the configured budget.',
    'Review the largest files and narrow the files allowlist or remove unnecessary generated assets.',
    ({ artifact, config }) => {
      if (!config.maxPackageSize)
        return { skipped: 'No compressed package size budget is configured.' }
      const actual = artifact.size.compressed
      return {
        findings:
          actual > config.maxPackageSize
            ? [
                {
                  message: `Compressed archive is ${actual} B against a ${config.maxPackageSize} B budget (${actual - config.maxPackageSize} B over).`,
                },
              ]
            : [],
      }
    },
  ),
  rule(
    'PACKAGE_CONTENT_REVIEW',
    'Large generated and binary files',
    'packageSize',
    'WARNING',
    'Highlights large maps, unexpected binary files and nested package archives.',
    'Review whether consumers need these artifacts and exclude them if appropriate.',
    ({ artifact }) => {
      const findings: Finding[] = []
      for (const { path: file, size } of artifact.files.values()) {
        if (isBundled(file)) continue
        if (size >= 250_000 && file.endsWith('.map'))
          findings.push({ message: 'Large source map contributes to package size.', file })
        if (/\.(?:tgz|tar|zip|dmg|exe|dll|so|node)$/i.test(file))
          findings.push({
            message:
              'Archive or native binary is included. Confirm consumer and platform requirements.',
            file,
          })
      }
      return { findings }
    },
  ),
]
