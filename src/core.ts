import { access, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { inspectBytes, parsePackageMetadata, readTarball } from './artifact.js'
import { configName, loadConfig } from './config.js'
import { runConsumer, smokeRules, type SmokeResult } from './consumer.js'
import { object, own, ReleaseProofError, string } from './errors.js'
import { findNpm, runNpm } from './process.js'
import { binEntries, publicEntries } from './resolution.js'
import { createRedactor } from './secrets.js'
import { rule, staticRules, validPackageName } from './rules/static.js'
import {
  categories,
  type Artifact,
  type CheckResult,
  type Report,
  type ResolvedConfig,
  type Rule,
  type RuleOutcome,
  type VerifyOptions,
  type SizeSummary,
  type Category,
  type Format,
} from './types.js'

const integrity = rule(
  'TARBALL_INTEGRITY',
  'Tarball integrity',
  'artifact',
  'ERROR',
  'Checks gzip, tar headers and portable file paths without extracting the archive.',
  'Rebuild a valid npm tarball with npm pack.',
)
const archiveRules = [
  integrity,
  rule(
    'ARCHIVE_INVALID',
    'Invalid tarball',
    'artifact',
    'ERROR',
    'The input could not be decoded safely as an npm tarball.',
    'Rebuild with npm pack or check the tarball for corruption.',
  ),
  rule(
    'UNSAFE_ARCHIVE_PATH',
    'Unsafe archive entry',
    'artifact',
    'ERROR',
    'Rejects unsafe paths, links, special files and conflicting paths.',
    'Repack with regular files and portable package-relative paths.',
  ),
  rule(
    'PACKAGE_JSON_INVALID',
    'Missing or invalid packaged manifest',
    'artifact',
    'ERROR',
    'The tarball needs a readable JSON object at package/package.json.',
    'Fix package.json, then rebuild the tarball.',
  ),
]
const rules = [...staticRules, ...smokeRules]
const knownRules = [...archiveRules, ...rules]
export function listRules(): Omit<Rule, 'check'>[] {
  return knownRules.map(
    ({ id, name, description, category, severity, prerequisite, fix, documentation }) => ({
      id,
      name,
      description,
      category,
      severity,
      prerequisite,
      fix,
      documentation,
    }),
  )
}

function inside(root: string, candidate: string): boolean {
  const path = relative(root, candidate)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

async function existing(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function workspaceRoot(root: string, workspace: string): Promise<string> {
  if (isAbsolute(workspace) || workspace.split(/[\\/]/).includes('..') || !workspace.trim())
    throw new ReleaseProofError(
      'Workspace must be a relative path inside the project.',
      'INVALID_WORKSPACE',
    )
  const candidate = await realpath(resolve(root, workspace))
  if (candidate === root || !inside(root, candidate))
    throw new ReleaseProofError(
      'Workspace must resolve to a child directory inside the project.',
      'INVALID_WORKSPACE',
    )
  const pkg = parsePackageMetadata(await readFile(join(root, 'package.json')))
  const declared = object(pkg.workspaces) ? pkg.workspaces.packages : pkg.workspaces
  const target = relative(root, candidate).split(sep).join('/')
  let matched = false
  if (Array.isArray(declared))
    for (const pattern of declared) {
      if (!string(pattern)) continue
      const positive = !pattern.startsWith('!')
      const value = (positive ? pattern : pattern.slice(1)).replace(/^\.\//, '').replace(/\/$/, '')
      if (matchesGlob(target, value)) matched = positive
    }
  if (!matched)
    throw new ReleaseProofError(
      'Workspace directory does not match the root package.json workspaces configuration.',
      'INVALID_WORKSPACE',
    )
  if (!(await stat(join(candidate, 'package.json'))).isFile())
    throw new ReleaseProofError('Workspace must contain package.json.', 'INVALID_WORKSPACE')
  return candidate
}

async function configFor(
  options: VerifyOptions,
  root: string,
  target: string,
): Promise<ResolvedConfig> {
  const {
    cwd: _cwd,
    workspace: _workspace,
    tarball: _tarball,
    config,
    only: _only,
    skip: _skip,
    keepTemp: _keepTemp,
    signal: _signal,
    onProgress: _progress,
    ...overrides
  } = options
  const configRoot = root !== target && (await existing(join(target, configName))) ? target : root
  return loadConfig(configRoot, config === undefined ? undefined : resolve(root, config), overrides)
}

function selection(
  config: ResolvedConfig,
  options: Pick<VerifyOptions, 'only' | 'skip'>,
  candidates: Rule[],
) {
  const ids = new Set(candidates.map((item) => item.id))
  const idsOrCategories = (items: string[] = []) => {
    if (
      !Array.isArray(items) ||
      items.some((item) => !ids.has(item) && !categories.includes(item as Category))
    )
      throw new ReleaseProofError(
        'Check selectors must be supported rule IDs or categories. Run release-proof explain to list rule IDs.',
        'INVALID_CONFIG',
      )
    return new Set(items)
  }
  const only = idsOrCategories(options.only)
  const skip = idsOrCategories(options.skip)
  for (const id of [...config.ignoreRules, ...Object.keys(config.rules)])
    if (!ids.has(id))
      throw new ReleaseProofError(`Unknown rule ID "${id}" in configuration.`, 'INVALID_CONFIG')
  const allowed = (item: Rule) => {
    if (only.size && !only.has(item.id) && !only.has(item.category)) return false
    if (skip.has(item.id) || skip.has(item.category) || config.ignoreRules.includes(item.id))
      return false
    const override = own(config.rules, item.id) ? config.rules[item.id] : undefined
    return override === undefined ? config.checks[item.category] !== false : override !== false
  }
  return allowed
}

function result(
  item: Rule,
  outcome: RuleOutcome & { durationMs?: number },
  config: ResolvedConfig,
  redact: (text: string) => string,
  mandatory = false,
): CheckResult {
  const severity = config.rules[item.id]
  const findings = (outcome.findings ?? []).map((finding) => ({
    ruleId: item.id,
    category: item.category,
    severity:
      !mandatory && (severity === 'WARNING' || severity === 'ERROR')
        ? severity
        : (finding.severity ?? item.severity),
    message: redact(finding.message),
    file: finding.file === undefined ? undefined : redact(finding.file),
    fix: redact(finding.fix ?? item.fix),
    documentation: item.documentation,
  }))
  const errors = findings.filter((item) => item.severity === 'ERROR')
  const warnings = findings.filter((item) => item.severity === 'WARNING')
  const diagnostics = [...errors.slice(0, 200), ...warnings.slice(0, 200)]
  if (diagnostics.length < findings.length)
    diagnostics.push({
      ruleId: item.id,
      category: item.category,
      severity: errors.length > 200 ? 'ERROR' : 'WARNING',
      message: `${findings.length - diagnostics.length} additional findings were omitted.`,
      documentation: item.documentation,
      fix: item.fix,
      file: undefined,
    })
  const status = diagnostics.some((diagnostic) => diagnostic.severity === 'ERROR')
    ? 'ERROR'
    : diagnostics.length
      ? 'WARNING'
      : outcome.skipped
        ? 'SKIPPED'
        : 'PASS'
  return {
    id: item.id,
    name: item.name,
    category: item.category,
    status,
    durationMs: Math.round(outcome.durationMs ?? 0),
    reason: outcome.skipped,
    diagnostics,
    probes: outcome.probes?.map((entry) => ({ ...entry, name: redact(entry.name) })),
  }
}

async function runSelected(
  artifact: Artifact,
  config: ResolvedConfig,
  allowed: (rule: Rule) => boolean,
  redact: (text: string) => string,
  smoke: SmokeResult,
  candidates: Rule[],
  signal?: AbortSignal,
): Promise<CheckResult[]> {
  const results = []
  for (const item of candidates) {
    signal?.throwIfAborted()
    const started = performance.now()
    let outcome: RuleOutcome & { durationMs?: number }
    if (!allowed(item)) outcome = { skipped: 'Disabled by rule selection or configuration.' }
    else if (item.prerequisite === 'smoke')
      outcome = smoke.get(item.id) ?? {
        skipped: config.runSmokeTests
          ? 'A successful consumer installation is required.'
          : 'Consumer smoke tests are opt-in.',
      }
    else outcome = await item.check({ artifact, config })
    results.push(
      result(item, { durationMs: performance.now() - started, ...outcome }, config, redact),
    )
  }
  return results
}

export interface RunRulesOptions extends Pick<
  VerifyOptions,
  'only' | 'skip' | 'checks' | 'ignoreRules' | 'allowedFiles' | 'rules' | 'maxPackageSize'
> {
  customRules?: Rule[]
}

export async function runRules(
  artifact: Artifact,
  options: RunRulesOptions = {},
): Promise<CheckResult[]> {
  const { customRules = [], only, skip, ...overrides } = options
  const candidates = [...staticRules, ...customRules]
  if (
    new Set([...knownRules, ...customRules].map((item) => item.id)).size !==
      knownRules.length + customRules.length ||
    customRules.some((item) => !/^[A-Z][A-Z0-9_]*$/.test(item.id))
  )
    throw new ReleaseProofError('Custom rules require unique uppercase rule IDs.', 'INVALID_CONFIG')
  const config = await loadConfig('', undefined, overrides, false)
  const allowed = selection(config, { only, skip }, [...knownRules, ...customRules])
  return runSelected(artifact, config, allowed, createRedactor(artifact), new Map(), candidates)
}

function score(checks: CheckResult[]): NonNullable<Report['score']> {
  const points = { PASS: 1, WARNING: 0.5, ERROR: 0, SKIPPED: 0 }
  const percent = (items: CheckResult[]) =>
    items.length
      ? Math.round(
          (100 * items.reduce((total, item) => total + points[item.status], 0)) / items.length,
        )
      : 0
  const categoryScores: Partial<Record<Category, number>> = {}
  for (const category of categories) {
    const group = checks.filter((item) => item.category === category)
    if (group.length) categoryScores[category] = percent(group)
  }
  return { overall: percent(checks), categories: categoryScores }
}

function smokeCompletion(
  artifact: Artifact | undefined,
  checks: CheckResult[],
  config: ResolvedConfig,
): Report['smoke'] {
  if (!config.runSmokeTests) return 'not-requested'
  if (!artifact || config.offline) return 'partial'
  const entries = publicEntries(artifact)
  const required = new Set(['CONSUMER_INSTALL_FAILED'])
  if (
    entries.some((entry) => entry.mode === 'import') ||
    Object.keys(config.smoke.exports.import ?? {}).length
  )
    required.add('ESM_IMPORT_FAILED')
  if (
    entries.some((entry) => entry.mode === 'require') ||
    Object.keys(config.smoke.exports.require ?? {}).length
  )
    required.add('CJS_REQUIRE_FAILED')
  const bins = binEntries(artifact.metadata.bin, artifact.metadata.name)
  if (bins.length || Object.keys(config.smoke.cli).length) required.add('CLI_SMOKE_FAILED')
  if (config.smoke.typescript.length) required.add('TYPESCRIPT_COMPILE_FAILED')
  const configuredAllBins = bins.every(([name]) => own(config.smoke.cli, name))
  return configuredAllBins &&
    [...required].every((id) =>
      checks.some(
        (item) =>
          item.id === id &&
          item.status !== 'SKIPPED' &&
          item.probes?.every((probe) => probe.status !== 'SKIPPED'),
      ),
    )
    ? 'complete'
    : 'partial'
}

function makeReport(
  checks: CheckResult[],
  config: ResolvedConfig,
  started: number,
  timestamp: string,
  artifact: Artifact | undefined,
  scratch?: string,
): Report {
  const redact = createRedactor(artifact)
  const summary = { PASS: 0, WARNING: 0, ERROR: 0, SKIPPED: 0 }
  for (const item of checks) summary[item.status]++
  const diagnostics = checks.flatMap((item) => item.diagnostics)
  const smoke = smokeCompletion(artifact, checks, config)
  const fail = diagnostics.some((item) => item.severity === 'ERROR' || config.strict)
  const disabled = checks.some(
    (check) =>
      check.reason === 'Disabled by rule selection or configuration.' &&
      check.category !== 'consumer' &&
      !smokeRules.some((rule) => rule.id === check.id),
  )
  const size: SizeSummary | undefined = artifact && {
    ...artifact.size,
    byExtension: Object.fromEntries(
      Object.entries(artifact.size.byExtension).map(([extension, bytes]) => [
        redact(extension),
        bytes,
      ]),
    ),
    largest: artifact.size.largest.map((item) => ({ ...item, path: redact(item.path) })),
  }
  return {
    schemaVersion: 1,
    timestamp,
    package: {
      name: redact(
        string(artifact?.metadata.name) && validPackageName(artifact.metadata.name)
          ? artifact.metadata.name
          : '(unknown)',
      ),
      version: redact(string(artifact?.metadata.version) ? artifact.metadata.version : '(unknown)'),
    },
    sha256: artifact?.sha256,
    durationMs: Math.round(performance.now() - started),
    checks,
    diagnostics,
    summary,
    size,
    verdict: fail
      ? 'NOT READY'
      : disabled
        ? 'VERIFICATION INCOMPLETE'
        : smoke === 'complete'
          ? 'READY'
          : 'STATIC CHECKS PASSED — RUNTIME UNVERIFIED',
    exitCode: fail ? 1 : 0,
    smoke,
    score: config.reports.score ? score(checks) : undefined,
    tempDirectory: scratch && redact(scratch),
  }
}

export function verifyPackage(options: VerifyOptions = {}): Promise<Report> {
  return verify(options)
}

export async function verifyForCli(
  options: VerifyOptions,
  onFormat: (format: Format) => void,
): Promise<{ report: Report; format: Format }> {
  let format: Format = 'terminal'
  const report = await verify(options, (value) => {
    format = value
    onFormat(value)
  })
  return { report, format }
}

async function verify(
  options: VerifyOptions,
  onFormat?: (format: Format) => void,
): Promise<Report> {
  const started = performance.now()
  const timestamp = new Date().toISOString()
  options.signal?.throwIfAborted()
  const root = await realpath(resolve(options.cwd ?? process.cwd()))
  if (options.workspace !== undefined && options.tarball !== undefined)
    throw new ReleaseProofError(
      'Choose either a workspace or an existing tarball.',
      'INVALID_CONFIG',
    )
  if (options.tarball === '' || options.config === '')
    throw new ReleaseProofError('Tarball and config paths must be nonempty.', 'INVALID_CONFIG')
  const target =
    options.workspace === undefined ? root : await workspaceRoot(root, options.workspace)
  const config = await configFor(options, root, target)
  onFormat?.(config.reports.format)
  const allowed = selection(config, options, knownRules)
  let scratch: string | undefined
  let artifact: Artifact | undefined
  try {
    let tarball = options.tarball === undefined ? undefined : resolve(root, options.tarball)
    const packageRoot = target
    const shouldInstall = config.runSmokeTests && smokeRules.some(allowed)
    if (!tarball || shouldInstall) {
      let parent = await realpath(tmpdir())
      if ((root !== sep && inside(root, parent)) || (target !== sep && inside(target, parent))) {
        parent = await realpath(
          process.platform === 'win32'
            ? join(process.env.SystemRoot ?? 'C:/Windows', 'Temp')
            : '/tmp',
        )
        if (inside(root, parent) || inside(target, parent))
          throw new ReleaseProofError(
            'Choose a TMPDIR outside the package repository.',
            'CONSUMER_ISOLATION_FAILED',
          )
      }
      scratch = await mkdtemp(join(parent, 'release-proof-'))
    }
    let npm: string | undefined
    if (!tarball) {
      options.onProgress?.('Packing package with npm lifecycle scripts disabled')
      npm = await findNpm()
      const pack = await runNpm(
        npm,
        'pack',
        scratch!,
        ['--offline', '--workspaces=false', '--json', '--pack-destination', scratch!],
        {
          cwd: packageRoot,
          timeout: config.timeout,
          signal: options.signal,
          redact: createRedactor(),
        },
      )
      if (pack.exitCode !== 0 || pack.timedOut)
        throw new ReleaseProofError(
          pack.timedOut
            ? 'npm pack timed out.'
            : `npm pack failed. Build the package before verification. ${pack.stderr.trim()}`,
          'PACK_FAILED',
        )
      const files = (await readdir(scratch!)).filter((name) => name.endsWith('.tgz'))
      if (files.length !== 1)
        throw new ReleaseProofError('npm pack did not produce exactly one tarball.', 'PACK_FAILED')
      tarball = join(scratch!, files[0]!)
    }
    options.onProgress?.('Inspecting the exact npm tarball')
    const inspectionStarted = performance.now()
    let bytes: Buffer
    try {
      bytes = await readTarball(tarball)
      artifact = await inspectBytes(bytes)
    } catch (error) {
      if (!(error instanceof ReleaseProofError)) throw error
      const issue = archiveRules.find((item) => item.id === error.code)
      if (!issue) throw error
      const check = result(
        issue,
        {
          findings: [{ message: error.message }],
          durationMs: performance.now() - inspectionStarted,
        },
        config,
        createRedactor(),
        true,
      )
      return makeReport(
        [check],
        config,
        started,
        timestamp,
        undefined,
        options.keepTemp ? scratch : undefined,
      )
    }
    const redact = createRedactor(artifact)
    const artifactCheck = result(
      integrity,
      { durationMs: performance.now() - inspectionStarted },
      config,
      redact,
      true,
    )
    const staticChecks = await runSelected(
      artifact,
      config,
      allowed,
      redact,
      new Map(),
      staticRules,
      options.signal,
    )
    let smoke: SmokeResult = new Map()
    if (shouldInstall) {
      npm ??= await findNpm()
      const verifiedPath = join(scratch!, 'verified.tgz')
      await writeFile(verifiedPath, bytes, { flag: 'wx' })
      smoke = await runConsumer({
        npm,
        artifact,
        config,
        root: target,
        scratch: scratch!,
        tarball: verifiedPath,
        enabled: allowed,
        redact,
        signal: options.signal,
        progress: options.onProgress,
      })
    }
    const smokeChecks = await runSelected(
      artifact,
      config,
      allowed,
      redact,
      smoke,
      smokeRules,
      options.signal,
    )
    return makeReport(
      [artifactCheck, ...staticChecks, ...smokeChecks],
      config,
      started,
      timestamp,
      artifact,
      options.keepTemp ? scratch : undefined,
    )
  } finally {
    if (scratch && !options.keepTemp)
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}
