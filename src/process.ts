import { spawn } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { ReleaseProofError } from './errors.js'
import type { ProcessResult } from './types.js'

const outputLimit = 64 * 1024
const windows = process.platform === 'win32'

export function childEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of [
    'SystemRoot',
    'WINDIR',
    'SystemDrive',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
  ]) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  const paths = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  env.PATH = [dirname(process.execPath), ...paths].join(delimiter)
  env.NO_COLOR = '1'
  return env
}

export async function findNpm(): Promise<string> {
  const candidates = []
  if (process.env.npm_execpath && isAbsolute(process.env.npm_execpath))
    candidates.push(process.env.npm_execpath)
  for (const directory of (childEnvironment().PATH ?? '').split(delimiter)) {
    candidates.push(join(directory, 'node_modules/npm/bin/npm-cli.js'))
    candidates.push(join(directory, '../lib/node_modules/npm/bin/npm-cli.js'))
    if (!windows) candidates.push(join(directory, 'npm'))
  }
  for (const candidate of candidates) {
    try {
      const actual = await realpath(candidate)
      const script = /[\\/]npm-cli\.js$/.test(actual) ? actual : join(dirname(actual), 'npm-cli.js')
      if ((await stat(script)).isFile()) return script
    } catch {
      // Keep looking for an npm installation.
    }
  }
  throw new ReleaseProofError(
    'Cannot locate npm-cli.js. Install Node.js with npm and put it on PATH.',
    'NPM_UNAVAILABLE',
  )
}

export function runNpm(
  npm: string,
  command: 'pack' | 'install',
  scratch: string,
  args: string[],
  options: ProcessOptions,
): Promise<ProcessResult> {
  return runNode(
    ['--require', join(__dirname, 'npm-guard.js'), npm, command, ...npmOptions(scratch), ...args],
    options,
  )
}

function npmOptions(scratch: string): string[] {
  return [
    '--ignore-scripts',
    '--script-shell=' + join(scratch, 'release-proof-disabled-shell'),
    '--no-fund',
    '--no-audit',
    '--no-update-notifier',
    '--loglevel=error',
    '--userconfig=' + join(scratch, 'empty.npmrc'),
    '--globalconfig=' + join(scratch, 'empty-global.npmrc'),
    '--cache=' +
      (windows
        ? join(process.env.LOCALAPPDATA ?? homedir(), 'npm-cache')
        : join(homedir(), '.npm')),
    '--fetch-retries=0',
  ]
}

export function offlineCacheMiss(result: ProcessResult): boolean {
  return /\b(?:ENOTCACHED|ENETUNREACHOFFLINE)\b|only-if-cached/i.test(result.stderr + result.stdout)
}

interface ProcessOptions {
  cwd: string
  timeout: number
  signal?: AbortSignal
  redact: (value: string) => string
}

export function runNode(args: string[], options: ProcessOptions): Promise<ProcessResult> {
  return runExecutable(process.execPath, args, options)
}

export function runExecutable(
  executable: string,
  args: string[],
  options: ProcessOptions,
): Promise<ProcessResult> {
  options.signal?.throwIfAborted()
  return new Promise((resolveResult, reject) => {
    const started = performance.now()
    const proc = spawn(executable, args, {
      cwd: options.cwd,
      env: childEnvironment(),
      shell: false,
      windowsHide: true,
      detached: !windows,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let timedOut = false
    let truncated = false
    let cancelled = false
    const capture = (stream: NodeJS.ReadableStream) => {
      const chunks: Buffer[] = []
      let stored = 0
      stream.on('data', (data: Buffer) => {
        const chunk = data.subarray(0, Math.max(0, outputLimit - stored))
        if (chunk.length < data.length) truncated = true
        if (chunk.length) chunks.push(chunk)
        stored += chunk.length
      })
      // Scrub before exposing any process output. Drop the segment that could contain a partial token.
      return () =>
        stored === outputLimit && truncated
          ? '[output omitted after reaching capture limit]'
          : options.redact(Buffer.concat(chunks).toString('utf8'))
    }
    const stdout = capture(proc.stdout)
    const stderr = capture(proc.stderr)
    let force: NodeJS.Timeout | undefined
    function stop() {
      if (proc.pid === undefined) return
      if (windows) {
        const taskkill = resolve(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'taskkill.exe')
        const tree = spawn(taskkill, ['/PID', String(proc.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          shell: false,
        })
        tree.on('error', () => proc.kill())
        tree.on('exit', (code) => {
          if (code !== 0) proc.kill()
        })
      } else {
        try {
          process.kill(-proc.pid, 'SIGTERM')
        } catch {
          proc.kill()
        }
        const pid = proc.pid
        force = setTimeout(() => {
          try {
            process.kill(-pid, 'SIGKILL')
          } catch {
            proc.kill('SIGKILL')
          }
        }, 400)
        force.unref()
      }
    }
    const abort = () => {
      cancelled = true
      stop()
    }
    const timeout = setTimeout(() => {
      timedOut = true
      stop()
    }, options.timeout)
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
    function finish() {
      clearTimeout(timeout)
      if (!timedOut && !cancelled) clearTimeout(force)
      options.signal?.removeEventListener('abort', abort)
    }
    proc.once('error', (error) => {
      finish()
      reject(
        new ReleaseProofError('Failed to start subprocess.', 'SUBPROCESS_FAILED', { cause: error }),
      )
    })
    proc.once('close', (exitCode, signal) => {
      finish()
      if (cancelled) {
        reject(options.signal?.reason)
        return
      }
      resolveResult({
        exitCode,
        signal,
        timedOut,
        truncated,
        stdout: stdout(),
        stderr: stderr(),
        durationMs: Math.round(performance.now() - started),
      })
    })
  })
}
