import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { Header } from 'tar'

const exec = promisify(execFile)
export const repo = fileURLToPath(new URL('..', import.meta.url))
export const example = (name) => join(repo, 'examples', name)
export const status = (report, id) => report.checks.find((item) => item.id === id)?.status

export async function fixture(t, metadata = {}, files = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'release-proof-test-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const pkg = {
    name: 'rp-test-fixture',
    version: '1.0.0',
    license: 'MIT',
    type: 'commonjs',
    ...metadata,
  }
  const entries = {
    'package.json': JSON.stringify(pkg),
    'README.md': '# Fixture\n',
    LICENSE: 'MIT\n',
    ...files,
  }
  await Promise.all(
    Object.entries(entries).map(async ([file, contents]) => {
      const path = join(cwd, file)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, contents, { mode: file.startsWith('bin') ? 0o755 : 0o644 })
    }),
  )
  return cwd
}

export function archive(records, terminator = true) {
  const chunks = []
  for (const { path, content = '', type = 'File', linkpath } of records) {
    const body = Buffer.from(content)
    const header = new Header({
      path,
      type,
      linkpath,
      size: body.length,
      mode: 0o644,
      uid: 0,
      gid: 0,
      mtime: new Date(0),
    })
    header.encode()
    const block = Buffer.alloc(Math.ceil(body.length / 512) * 512)
    body.copy(block)
    chunks.push(header.block, block)
  }
  if (terminator) chunks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(chunks))
}

export async function cli(args, cwd = repo) {
  try {
    const result = await exec(process.execPath, [join(repo, 'dist/cli.js'), ...args], { cwd })
    return { ...result, code: 0 }
  } catch (error) {
    if (typeof error.code !== 'number') throw error
    return { code: error.code, stdout: error.stdout, stderr: error.stderr }
  }
}
