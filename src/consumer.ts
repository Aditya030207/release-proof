import { access, mkdir, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { ReleaseProofError, string } from './errors.js'
import { safeBinName } from './config.js'
import { childEnvironment, runNpm, offlineCacheMiss, runExecutable, runNode } from './process.js'
import { binEntries, localPath, publicEntries } from './resolution.js'
import { classifySpec, dependencyFields, deps, rule, validPackageName } from './rules/static.js'
import type { Artifact, Probe, ProcessResult, ResolvedConfig, Rule, RuleOutcome } from './types.js'

export const smokeRules: Rule[] = [
  rule(
    'CONSUMER_INSTALL_FAILED',
    'Isolated consumer installation',
    'consumer',
    'ERROR',
    'Installs the exact tarball in a clean consumer project.',
    'Review npm output and publish portable dependency specs.',
    undefined,
    'smoke',
  ),
  rule(
    'ESM_IMPORT_FAILED',
    'Consumer ESM imports',
    'consumer',
    'ERROR',
    'Loads public runtime entries using ESM imports.',
    'Build and package the advertised ESM target and its dependencies.',
    undefined,
    'smoke',
  ),
  rule(
    'CJS_REQUIRE_FAILED',
    'Consumer CommonJS require',
    'consumer',
    'ERROR',
    'Loads supported public runtime entries with require.',
    'Fix advertised CommonJS resolution or mark the package ESM-only.',
    undefined,
    'smoke',
  ),
  rule(
    'CLI_SMOKE_FAILED',
    'Installed CLI smoke commands',
    'cli',
    'ERROR',
    'Runs explicitly configured help or version commands through installed npm shims.',
    'Fix the published command entry and run the configured argument in a clean install.',
    undefined,
    'smoke',
  ),
  rule(
    'TYPESCRIPT_COMPILE_FAILED',
    'Installed TypeScript consumer',
    'typescript',
    'ERROR',
    'Compiles a temporary TypeScript consumer against the installed package.',
    'Fix declaration resolution and include required declaration dependencies.',
    undefined,
    'smoke',
  ),
]

interface SmokeOptions {
  artifact: Artifact
  config: ResolvedConfig
  npm: string
  root: string
  scratch: string
  tarball: string
  signal?: AbortSignal
  redact: (value: string) => string
  enabled: (rule: Rule) => boolean
  progress?: (phase: string) => void
}

export const smokeIds = smokeRules.map((item) => item.id)
const [installId, esmId, cjsId, cliId, tscId] = smokeIds as [string, string, string, string, string]
export type SmokeResult = Map<string, RuleOutcome & { durationMs?: number }>

function completed(result: ProcessResult): boolean {
  return result.exitCode === 0 && !result.timedOut
}

function probe(name: string, process: ProcessResult, reason?: string): Probe {
  return {
    name,
    status: reason ? 'SKIPPED' : completed(process) ? 'PASS' : 'ERROR',
    process,
    reason:
      reason ??
      (process.timedOut
        ? 'Execution exceeded the subprocess timeout.'
        : completed(process)
          ? undefined
          : `Process exited with ${process.exitCode ?? process.signal ?? 'no exit code'}.`),
  }
}

function reportProbes(probes: Probe[]): RuleOutcome & { durationMs: number } {
  return {
    durationMs: probes.reduce((total, item) => total + (item.process?.durationMs ?? 0), 0),
    probes,
    skipped: probes.every((item) => item.status === 'SKIPPED') ? probes[0]?.reason : undefined,
    findings: probes.flatMap((item) =>
      item.status === 'ERROR' ? [{ message: `${item.name}: ${item.reason}` }] : [],
    ),
  }
}

async function checkAncestors(directory: string): Promise<void> {
  for (let current = dirname(directory); ; current = dirname(current)) {
    try {
      await access(join(current, 'node_modules'))
      throw new ReleaseProofError(
        'The temporary consumer has an ancestor node_modules directory. Choose a clean TMPDIR.',
        'CONSUMER_ISOLATION_FAILED',
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (current === dirname(current)) break
  }
}

async function findCompiler(root: string): Promise<string | undefined> {
  for (const origin of [join(root, 'package.json'), __filename]) {
    try {
      return createRequire(origin).resolve('typescript/lib/tsc.js')
    } catch {
      /* try another installation */
    }
  }
  const separator = process.platform === 'win32' ? ';' : ':'
  for (const directory of (childEnvironment().PATH ?? '').split(separator)) {
    try {
      const executable = await realpath(join(directory, 'tsc'))
      if (executable.endsWith(join('typescript', 'bin', 'tsc'))) return executable
    } catch {
      /* try next directory */
    }
  }
}

const maxProbes = 40
const asSpecifier = (name: string, key: string) => (key === '.' ? name : name + key.slice(1))

export async function runConsumer(options: SmokeOptions): Promise<SmokeResult> {
  const { artifact, config, root, scratch, npm, tarball, signal, redact, enabled, progress } =
    options
  const results: SmokeResult = new Map()
  const isEnabled = (id: string) => enabled(smokeRules.find((item) => item.id === id)!)
  const skip = (id: string, reason: string) => {
    results.set(id, { skipped: reason })
  }
  if (!config.runSmokeTests || !smokeRules.some(enabled)) return results
  const name = artifact.metadata.name
  if (!isEnabled(installId) || !validPackageName(name)) {
    skip(installId, 'A valid npm name and an enabled installation check are required.')
    return results
  }
  const unsafeSpecs = dependencyFields
    .slice(0, 3)
    .some((field) =>
      Object.entries(deps(artifact.metadata, field)).some(([dependency, spec]) =>
        ['local', 'workspace', 'invalid'].includes(classifySpec(dependency, spec)),
      ),
    )
  if (unsafeSpecs) {
    skip(
      installId,
      'Published local, workspace or invalid dependency specs must be corrected before isolated installation.',
    )
    return results
  }
  const consumer = join(scratch, 'consumer')
  await mkdir(consumer)
  await checkAncestors(consumer)
  await writeFile(
    join(consumer, 'package.json'),
    '{"name":"release-proof-consumer","version":"0.0.0","private":true}\n',
  )
  const processOptions = { cwd: consumer, timeout: config.timeout, signal, redact }
  progress?.('Installing tarball into a temporary consumer')
  const install = await runNpm(
    npm,
    'install',
    scratch,
    [
      '--package-lock=false',
      '--workspaces=false',
      '--install-strategy=hoisted',
      ...(config.offline ? ['--offline'] : []),
      relative(consumer, tarball).replaceAll('\\', '/'),
    ],
    processOptions,
  )
  const installProbe = probe(
    'npm install',
    install,
    config.offline && offlineCacheMiss(install)
      ? 'Offline npm cache lacks a required dependency.'
      : undefined,
  )
  results.set(installId, reportProbes([installProbe]))
  if (!completed(install)) return results
  const entries = publicEntries(artifact)
  const bins = new Map(binEntries(artifact.metadata.bin, name))
  if (config.offline) {
    for (const id of [esmId, cjsId, cliId, tscId])
      skip(id, 'Offline mode skips consumer code execution.')
    return results
  }
  progress?.('Running installed package import and CLI probes')
  for (const [mode, id] of [
    ['import', esmId],
    ['require', cjsId],
  ] as const) {
    if (!isEnabled(id)) continue
    const candidates = entries.filter((entry) => entry.mode === mode)
    const expected = config.smoke.exports[mode] ?? {}
    const resultsForMode: Probe[] = Object.keys(expected)
      .filter((key) => !candidates.some((entry) => entry.key === key))
      .map((key) => ({
        name: `${mode} ${asSpecifier(name, key)}`,
        status: 'ERROR',
        reason: 'Configured export assertions require a published runtime entry.',
      }))
    if (!candidates.length && !resultsForMode.length) {
      skip(id, `No ${mode} runtime entry is advertised or detected.`)
      continue
    }
    for (const entry of candidates.slice(0, maxProbes)) {
      const specifier = asSpecifier(name, entry.key)
      const literal = JSON.stringify(specifier)
      const statement =
        mode === 'import' ? `import * as pkg from ${literal};` : `const pkg = require(${literal});`
      const assertions = JSON.stringify(
        Object.hasOwn(expected, entry.key) ? expected[entry.key] : [],
      )
      const source = `${statement}
const names = Object.getOwnPropertyNames(Object(pkg));
console.log(JSON.stringify({ exports: names }));
const missing = ${assertions}.filter((name) => !names.includes(name));
if (missing.length) {
  console.error('Expected exports are missing: ' + JSON.stringify(missing));
  process.exitCode = 1;
}
`
      const file = join(consumer, mode === 'import' ? 'probe.mjs' : 'probe.cjs')
      await writeFile(file, source)
      resultsForMode.push(probe(`${mode} ${specifier}`, await runNode([file], processOptions)))
    }
    if (candidates.length > maxProbes)
      resultsForMode.push({
        name: 'Additional subpaths',
        status: 'SKIPPED',
        reason: `Only the first ${maxProbes} entries are probed per module mode.`,
      })
    results.set(id, reportProbes(resultsForMode))
  }
  if (isEnabled(cliId)) {
    const configured = Object.entries(config.smoke.cli)
    if (!configured.length)
      skip(
        cliId,
        bins.size
          ? 'Configure smoke.cli to exercise an installed command.'
          : 'Package declares no bin commands.',
      )
    else {
      const commands: Probe[] = []
      for (const [name, arg] of configured.slice(0, maxProbes)) {
        const raw = bins.get(name)
        const file = string(raw) ? localPath(raw) : undefined
        if (!file || !artifact.files.has(file) || !safeBinName(name)) {
          commands.push({
            name,
            status: 'ERROR',
            reason: 'Configured command has no safe, published bin target.',
          })
          continue
        }
        const windows = process.platform === 'win32'
        const shim = windows
          ? `node_modules\\.bin\\${name}.cmd`
          : join(consumer, 'node_modules', '.bin', name)
        const executable = windows
          ? resolve(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'cmd.exe')
          : shim
        // cmd.exe receives only a validated command name and an allowlisted argument.
        try {
          await access(windows ? join(consumer, shim) : shim)
          commands.push(
            probe(
              `${name} ${arg}`,
              await runExecutable(
                executable,
                windows ? ['/d', '/c', shim, arg] : [arg],
                processOptions,
              ),
            ),
          )
        } catch (error) {
          signal?.throwIfAborted()
          if (!(error instanceof ReleaseProofError) && !('code' in (error as object))) throw error
          commands.push({
            name,
            status: 'ERROR',
            reason: 'Installed npm command shim is missing or could not be launched.',
          })
        }
      }
      if (configured.length > maxProbes)
        commands.push({
          name: 'Additional commands',
          status: 'SKIPPED',
          reason: `Only the first ${maxProbes} commands are probed.`,
        })
      results.set(cliId, reportProbes(commands))
    }
  }
  if (isEnabled(tscId)) {
    const modes = [...new Set(config.smoke.typescript)]
    if (!modes.length || !entries.length) {
      skip(
        tscId,
        modes.length
          ? 'No public JavaScript entry to compile against.'
          : 'Configure smoke.typescript to compile consumer imports.',
      )
    } else {
      const compiler = await findCompiler(root)
      if (!compiler)
        skip(
          tscId,
          'TypeScript was not found in the project, verifier, or PATH. Install TypeScript 5 or newer.',
        )
      else {
        progress?.('Compiling TypeScript consumers')
        const probes: Probe[] = []
        for (const mode of modes) {
          const files: string[] = []
          for (const kind of ['import', 'require'] as const) {
            if (mode === 'bundler' && kind === 'require') continue
            const candidates = entries.filter((item) => item.mode === kind)
            if (!candidates.length) continue
            const filename = kind === 'import' ? 'types.mts' : 'types.cts'
            files.push(filename)
            const source = candidates
              .slice(0, maxProbes)
              .map((entry, index) => {
                const nameLiteral = JSON.stringify(asSpecifier(name, entry.key))
                return kind === 'import'
                  ? `import * as entry${index} from ${nameLiteral};`
                  : `import entry${index} = require(${nameLiteral});`
              })
              .join('\n')
            await writeFile(join(consumer, filename), source)
            if (candidates.length > maxProbes)
              probes.push({
                name: `${mode} ${kind} subpaths`,
                status: 'SKIPPED',
                reason: `Only the first ${maxProbes} entries are compiled per module mode.`,
              })
          }
          if (!files.length) {
            probes.push({
              name: mode,
              status: 'SKIPPED',
              reason: 'No entries for this TypeScript mode.',
            })
            continue
          }
          const configPath = join(consumer, 'tsconfig.json')
          await writeFile(
            configPath,
            JSON.stringify({
              compilerOptions: {
                strict: true,
                noEmit: true,
                types: [],
                target: 'ES2022',
                module: mode === 'nodenext' ? 'NodeNext' : 'ESNext',
                moduleResolution: mode === 'nodenext' ? 'NodeNext' : 'Bundler',
              },
              files,
            }),
          )
          probes.push(
            probe(
              `tsc --noEmit (${mode})`,
              await runNode(
                [compiler, '--project', configPath, '--pretty', 'false'],
                processOptions,
              ),
            ),
          )
        }
        results.set(tscId, reportProbes(probes))
      }
    }
  }
  return results
}
