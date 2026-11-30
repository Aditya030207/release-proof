/// <reference types="node" preserve="true" />
export const categories = [
  'metadata',
  'artifact',
  'exports',
  'typescript',
  'dependencies',
  'cli',
  'secrets',
  'packageSize',
  'consumer',
] as const
export type Category = (typeof categories)[number]
export type Status = 'PASS' | 'WARNING' | 'ERROR' | 'SKIPPED'
export type Severity = 'WARNING' | 'ERROR'
export type Format = 'terminal' | 'json' | 'markdown' | 'html'
export type ModuleMode = 'import' | 'require'
export type Metadata = Record<string, unknown>
export interface ArchiveFile {
  readonly path: string
  readonly size: number
  readonly mode: number
  readonly data: Buffer
}
export interface SizeSummary {
  compressed: number
  unpacked: number
  fileCount: number
  bundledBytes: number
  byExtension: Record<string, number>
  largest: { path: string; size: number }[]
}
export interface Artifact {
  readonly files: ReadonlyMap<string, ArchiveFile>
  readonly metadata: Metadata
  readonly size: SizeSummary
  readonly sha256: string
}
export interface Diagnostic {
  ruleId: string
  category: Category
  severity: Severity
  message: string
  fix: string
  documentation: string
  file?: string
}
export interface ProcessResult {
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  truncated: boolean
  stdout: string
  stderr: string
  durationMs: number
}
export interface Probe {
  name: string
  status: Status
  reason?: string
  process?: ProcessResult
}
export interface CheckResult {
  id: string
  name: string
  category: Category
  status: Status
  durationMs: number
  reason?: string
  diagnostics: Diagnostic[]
  probes?: Probe[]
}
export interface RuleOutcome {
  findings?: { message: string; file?: string; severity?: Severity; fix?: string }[]
  skipped?: string
  probes?: Probe[]
}
export interface RuleContext {
  artifact: Artifact
  config: ResolvedConfig
}
export interface Rule {
  id: string
  name: string
  description: string
  category: Category
  severity: Severity
  prerequisite: 'artifact' | 'smoke'
  fix: string
  documentation: string
  check(context: RuleContext): RuleOutcome | Promise<RuleOutcome>
}
export interface Config {
  strict?: boolean
  timeout?: number
  maxPackageSize?: string | number
  runSmokeTests?: boolean
  offline?: boolean
  checks?: Partial<Record<Category, boolean>>
  ignoreRules?: string[]
  allowedFiles?: string[]
  rules?: Record<string, boolean | Severity>
  reports?: { format?: Format; score?: boolean }
  smoke?: {
    cli?: Record<string, '--help' | '--version'>
    exports?: Partial<Record<ModuleMode, Record<string, string[]>>>
    typescript?: ('nodenext' | 'bundler')[]
  }
}
export interface ResolvedConfig extends Required<Config> {
  maxPackageSize: number
  reports: Required<NonNullable<Config['reports']>>
  smoke: Required<NonNullable<Config['smoke']>>
}
export interface VerifyOptions extends Config {
  cwd?: string
  workspace?: string
  tarball?: string
  config?: string
  only?: string[]
  skip?: string[]
  keepTemp?: boolean
  signal?: AbortSignal
  onProgress?: (phase: string) => void
}
export type Verdict =
  'READY' | 'NOT READY' | 'STATIC CHECKS PASSED — RUNTIME UNVERIFIED' | 'VERIFICATION INCOMPLETE'
export interface Report {
  schemaVersion: 1
  timestamp: string
  package: { name: string; version: string }
  sha256?: string
  durationMs: number
  checks: CheckResult[]
  diagnostics: Diagnostic[]
  summary: Record<Status, number>
  size?: SizeSummary
  verdict: Verdict
  exitCode: 0 | 1
  smoke: 'not-requested' | 'complete' | 'partial'
  score?: { overall: number; categories: Partial<Record<Category, number>> }
  tempDirectory?: string
}
