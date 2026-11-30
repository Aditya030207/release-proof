import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { object, ReleaseProofError, string } from './errors.js'
import { categories, type Config, type Format, type ResolvedConfig } from './types.js'

export const configName = 'release-proof.config.json'
export const starter: Config = {
  strict: false,
  timeout: 30000,
  maxPackageSize: '500KB',
  runSmokeTests: false,
  checks: {
    exports: true,
    dependencies: true,
    typescript: true,
    cli: true,
    secrets: true,
    packageSize: true,
  },
  ignoreRules: [],
  allowedFiles: [],
  reports: { format: 'terminal', score: false },
  smoke: { cli: {}, exports: {}, typescript: [] },
}
const defaults: ResolvedConfig = {
  strict: false,
  timeout: 30000,
  maxPackageSize: 0,
  runSmokeTests: false,
  offline: false,
  checks: {},
  rules: {},
  ignoreRules: [],
  allowedFiles: [],
  reports: { format: 'terminal', score: false },
  smoke: { cli: {}, exports: {}, typescript: [] },
}
export const formats = ['terminal', 'json', 'markdown', 'html'] as const

function invalid(key: string, expected: string): never {
  throw new ReleaseProofError(`Configuration "${key}" must be ${expected}.`, 'INVALID_CONFIG')
}

export function bytes(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  if (string(value)) {
    const match = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|KiB|MiB|GiB)$/i.exec(value.trim())
    if (match) {
      const units = ['b', 'kb', 'mb', 'gb', '', 'kib', 'mib', 'gib']
      const unit = units.indexOf(match[2]!.toLowerCase())
      const result = Math.round(Number(match[1]) * (unit > 4 ? 1024 ** (unit - 4) : 1000 ** unit))
      if (Number.isSafeInteger(result)) return result
    }
  }
  return invalid('maxPackageSize', 'a nonnegative byte count or a size such as "500KB"')
}

export function safeBinName(value: string): boolean {
  return (
    /^[a-z0-9_-][a-z0-9._-]*$/i.test(value) &&
    !value.endsWith('.') &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value) &&
    !/\.(?:cmd|exe|bat|ps1)$/i.test(value)
  )
}

export function validateConfig(value: unknown, label = 'root'): Config {
  if (!object(value)) invalid(label, 'an object')
  for (const [key, item] of Object.entries(value)) {
    switch (key) {
      case 'strict':
      case 'offline':
      case 'runSmokeTests':
        if (typeof item !== 'boolean') invalid(key, 'a boolean')
        break
      case 'timeout':
        if (typeof item !== 'number' || !Number.isInteger(item) || item < 1 || item > 600_000)
          invalid(key, 'an integer from 1 to 600000 milliseconds')
        break
      case 'maxPackageSize':
        bytes(item)
        break
      case 'ignoreRules':
      case 'allowedFiles':
        if (!Array.isArray(item) || !item.every((entry) => string(entry) && entry.length > 0))
          invalid(key, 'an array of nonempty strings')
        break
      case 'checks':
        if (!object(item)) invalid(key, 'an object')
        for (const [name, enabled] of Object.entries(item))
          if (!categories.some((category) => category === name) || typeof enabled !== 'boolean')
            invalid(`checks.${name}`, 'a boolean under a supported category')
        break
      case 'rules':
        if (!object(item)) invalid(key, 'an object')
        for (const [id, severity] of Object.entries(item))
          if (typeof severity !== 'boolean' && severity !== 'WARNING' && severity !== 'ERROR')
            invalid(`rules.${id}`, 'a boolean, "WARNING", or "ERROR"')
        break
      case 'reports':
        if (!object(item)) invalid(key, 'an object')
        for (const [name, setting] of Object.entries(item)) {
          if (name === 'format' && formats.includes(setting as Format)) continue
          if (name === 'score' && typeof setting === 'boolean') continue
          invalid(`reports.${name}`, 'a supported report format or a boolean score option')
        }
        break
      case 'smoke':
        if (!object(item)) invalid(key, 'an object')
        for (const [name, setting] of Object.entries(item)) {
          if (
            name === 'cli' &&
            object(setting) &&
            Object.entries(setting).every(
              ([bin, arg]) => safeBinName(bin) && (arg === '--help' || arg === '--version'),
            )
          )
            continue
          if (
            name === 'exports' &&
            object(setting) &&
            Object.entries(setting).every(
              ([mode, entries]) =>
                (mode === 'import' || mode === 'require') &&
                object(entries) &&
                Object.entries(entries).every(
                  ([key, names]) =>
                    (key === '.' || key.startsWith('./')) &&
                    Array.isArray(names) &&
                    names.every((name) => string(name) && name.length > 0),
                ),
            )
          )
            continue
          if (
            name === 'typescript' &&
            Array.isArray(setting) &&
            setting.every((mode) => mode === 'nodenext' || mode === 'bundler')
          )
            continue
          invalid(
            `smoke.${name}`,
            'CLI names mapped to "--help"/"--version", or TypeScript resolution modes',
          )
        }
        break
      default:
        invalid(key, 'a supported configuration key')
    }
  }
  return value as Config
}

export async function loadConfig(
  root: string,
  explicit: string | undefined,
  overrides: Config,
  readDefault = true,
): Promise<ResolvedConfig> {
  const path = explicit ?? resolve(root, configName)
  let source: string | undefined
  try {
    if (explicit || readDefault) source = await readFile(path, 'utf8')
  } catch (error) {
    if (explicit || (error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new ReleaseProofError(`Cannot read configuration at ${path}.`, 'INVALID_CONFIG', {
        cause: error,
      })
  }
  let config: Config = {}
  if (source !== undefined) {
    let data: unknown
    try {
      data = JSON.parse(source)
    } catch {
      throw new ReleaseProofError(`Invalid JSON in configuration at ${path}.`, 'INVALID_CONFIG')
    }
    config = validateConfig(data)
  }
  validateConfig(overrides)
  const merged = { ...defaults, ...config, ...overrides }
  return {
    ...merged,
    maxPackageSize: bytes(merged.maxPackageSize),
    checks: { ...config.checks, ...overrides.checks },
    rules: { ...config.rules, ...overrides.rules },
    reports: { ...defaults.reports, ...config.reports, ...overrides.reports },
    smoke: { ...defaults.smoke, ...config.smoke, ...overrides.smoke },
  }
}
