#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { configName, formats, starter } from './config.js'
import { listRules, verifyForCli } from './core.js'
import { ReleaseProofError } from './errors.js'
import { renderReport } from './reporters.js'
import { createRedactor } from './secrets.js'
import type { Format, VerifyOptions } from './types.js'

const version = (
  JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { version: string }
).version
const help = `ReleaseProof ${version}
Ship packages, not surprises.

Usage
  release-proof [check] [directory] [options]
  release-proof explain [RULE_ID]
  release-proof init

Check options
  --run-smoke          Install and probe the tarball in a temporary consumer
  --strict             Exit 1 for warnings
  --offline            Use cached npm packages and skip consumer code execution
  --workspace <path>   Check a declared npm workspace
  --tarball <file>     Inspect an existing npm tarball
  --config <file>      Load an explicit JSON config
  --checks <list>      Run comma-separated categories or rule IDs
  --skip <list>        Skip comma-separated categories or rule IDs
  --timeout <ms>       Limit each subprocess to this duration
  --format <format>    terminal, json, markdown, or html
  --report <format>    Alias for --format
  --output <file>      Create a new file for the selected report
  --keep-temp          Preserve temporary files for debugging
  --verbose            Include subprocess output in terminal reports
  --quiet              Show the terminal summary and diagnostics
  --no-color           Turn off color in terminal output
  -h, --help           Show help
  -v, --version        Show the version

Exit codes
  0   Completed under the selected policy
  1   Findings violate that policy
  2   Invalid arguments, configuration, or an operational failure
`

function argument(message: string): never {
  throw new ReleaseProofError(message, 'INVALID_ARGUMENT')
}

const controller = new AbortController()
const stop = (signal: NodeJS.Signals) => {
  controller.abort(new ReleaseProofError('Verification interrupted.', 'INTERRUPTED'))
  process.exitCode = signal === 'SIGINT' ? 130 : 143
}
const interrupt = () => stop('SIGINT')
const terminate = () => stop('SIGTERM')
process.once('SIGINT', interrupt)
process.once('SIGTERM', terminate)

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      strict: { type: 'boolean' },
      quiet: { type: 'boolean' },
      verbose: { type: 'boolean' },
      'run-smoke': { type: 'boolean' },
      offline: { type: 'boolean' },
      'keep-temp': { type: 'boolean' },
      'no-color': { type: 'boolean' },
      format: { type: 'string' },
      report: { type: 'string' },
      output: { type: 'string' },
      config: { type: 'string' },
      workspace: { type: 'string' },
      tarball: { type: 'string' },
      timeout: { type: 'string' },
      checks: { type: 'string' },
      skip: { type: 'string' },
    },
  })
  if (values.help || values.version) {
    process.stdout.write(values.help ? help : version + '\n')
    return 0
  }
  const [command = 'check', target, extra] = positionals
  if (extra !== undefined || !['check', 'explain', 'init'].includes(command))
    argument('Choose check, explain, or init. Run release-proof --help.')
  if (command !== 'check' && Object.keys(values).length)
    argument(`${command} does not accept check options.`)
  if (command === 'init') {
    if (target !== undefined) argument('init does not accept a directory argument.')
    try {
      await writeFile(configName, JSON.stringify(starter, null, 2) + '\n', { flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        argument(`${configName} already exists.`)
      throw error
    }
    process.stdout.write(`Created ${configName}\n`)
    return 0
  }
  if (command === 'explain') {
    const rules = listRules()
    if (!target) {
      process.stdout.write(rules.map((rule) => `${rule.id}  ${rule.name}`).join('\n') + '\n')
      return 0
    }
    const rule = rules.find((rule) => rule.id === target.toUpperCase())
    if (!rule)
      argument(`Unknown rule ${target}. Run release-proof explain to list supported rules.`)
    process.stdout.write(
      `${rule.id} · ${rule.severity}\n${rule.name}\n${rule.description}\n\nSuggested fix: ${rule.fix}\n${rule.documentation}\n`,
    )
    return 0
  }
  if (values.quiet && values.verbose) argument('Choose either --quiet or --verbose.')
  if (values.format && values.report && values.format !== values.report)
    argument('--format and --report must match when used together.')
  if (values.tarball !== undefined && values.workspace !== undefined)
    argument('Choose either --tarball or --workspace.')
  for (const [key, value] of Object.entries(values))
    if (typeof value === 'string' && !value.trim()) argument(`--${key} must be nonempty.`)
  const format = values.format ?? values.report
  if (format !== undefined && !formats.includes(format as Format))
    argument('Report format must be terminal, json, markdown, or html.')
  if (values.timeout !== undefined && !/^\d+$/.test(values.timeout))
    argument('--timeout must be an integer in milliseconds.')
  function selectors(items: string | undefined): string[] | undefined {
    if (items === undefined) return
    const result = items.split(',').map((name) => name.trim())
    if (result.some((name) => !name))
      argument('Check selectors must be a comma-separated list of IDs or categories.')
    return result
  }
  const options: VerifyOptions = {
    cwd: target,
    workspace: values.workspace,
    tarball: values.tarball,
    config: values.config,
    only: selectors(values.checks),
    skip: selectors(values.skip),
    keepTemp: values['keep-temp'],
    signal: controller.signal,
    ...(values.strict && { strict: true }),
    ...(values['run-smoke'] && { runSmokeTests: true }),
    ...(values.offline && { offline: true }),
    ...(values.timeout && { timeout: Number(values.timeout) }),
    ...(format && { reports: { format: format as Format } }),
  }
  const { report, format: effective } = await verifyForCli(options, (format) => {
    if (
      format === 'terminal' &&
      !values.quiet &&
      process.stderr.isTTY &&
      (!values.output || values.verbose)
    )
      options.onProgress = (phase) => {
        process.stderr.write(`ReleaseProof · ${phase}\n`)
      }
  })
  const content = renderReport(report, effective, {
    quiet: values.quiet,
    verbose: values.verbose,
    color:
      effective === 'terminal' &&
      !values.output &&
      !!process.stdout.isTTY &&
      !values['no-color'] &&
      !Object.hasOwn(process.env, 'NO_COLOR'),
  })
  if (values.output) {
    const output = resolve(process.cwd(), values.output)
    await writeFile(output, content, { flag: 'wx' })
    if (effective === 'terminal' && !values.quiet && process.stderr.isTTY)
      process.stderr.write(`Report saved to ${output}\n`)
  } else process.stdout.write(content)
  return report.exitCode
}

void main()
  .then(
    (code) => {
      process.exitCode ??= code
    },
    (error: unknown) => {
      const redact = createRedactor()
      process.stderr.write(
        `ReleaseProof: ${redact(error instanceof Error ? error.message : String(error))}\n`,
      )
      process.exitCode ??= 2
    },
  )
  .finally(() => {
    process.removeListener('SIGINT', interrupt)
    process.removeListener('SIGTERM', terminate)
  })
