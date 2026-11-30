import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { extname } from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { Parser, type ReadEntry } from 'tar'
import { object, ReleaseProofError } from './errors.js'
import type { ArchiveFile, Artifact, Metadata } from './types.js'

const unzip = promisify(gunzip)
const maxCompressed = 100 * 1024 * 1024
const maxExpanded = 192 * 1024 * 1024
const maxEntries = 100_000

export function parsePackageMetadata(input: string | Buffer): Metadata {
  let data: unknown
  try {
    data = JSON.parse(input.toString().replace(/^\uFEFF/, ''))
  } catch {
    throw new ReleaseProofError('package.json contains invalid JSON.', 'PACKAGE_JSON_INVALID')
  }
  if (!object(data))
    throw new ReleaseProofError('package.json must contain a JSON object.', 'PACKAGE_JSON_INVALID')
  return data
}

export async function readTarball(filename: string): Promise<Buffer> {
  if (!(await lstat(filename)).isFile())
    throw new ReleaseProofError('Tarball input must be a regular file.', 'ARCHIVE_INVALID')
  const file = await open(
    filename,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    const info = await file.stat()
    const { size } = info
    if (!Number.isSafeInteger(size) || size > maxCompressed || size < 2 || !info.isFile())
      throw new ReleaseProofError(
        'Expected a gzip tarball between 2 bytes and 100 MiB.',
        'ARCHIVE_INVALID',
      )
    const data = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await file.read(data, offset, size - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const end = await file.read(Buffer.alloc(1), 0, 1, size)
    if (offset !== size || end.bytesRead)
      throw new ReleaseProofError('Tarball changed while it was being read.', 'ARCHIVE_INVALID')
    return data
  } finally {
    await file.close()
  }
}

const unsafePart =
  /[<>:"|?*\\\x00-\x1f\x7f\uFFFD]|[ .]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i

function archivePath(entry: ReadEntry): string[] {
  const path = (entry.header.path ?? '').replace(entry.type === 'Directory' ? /\/$/ : /$^/, '')
  const parts = path.split('/')
  if (
    parts[0] !== 'package' ||
    parts.some((part) => !part || part === '.' || unsafePart.test(part)) ||
    entry.path.replace(/\/$/, '') !== path ||
    parts.length > 100 ||
    (parts.length === 1 && entry.type !== 'Directory')
  )
    throw new ReleaseProofError(
      'The tarball contains a path that is unsafe or outside package/.',
      'UNSAFE_ARCHIVE_PATH',
    )
  return parts.slice(1)
}

export async function inspectBytes(compressed: Buffer): Promise<Artifact> {
  if (compressed[0] !== 0x1f || compressed[1] !== 0x8b)
    throw new ReleaseProofError('Expected a gzip-compressed npm tarball.', 'ARCHIVE_INVALID')
  const files = new Map<string, ArchiveFile>()
  const paths = new Map<string, { path: string; kind: 'file' | 'directory'; explicit: boolean }>()
  let eof = false
  let entries = 0
  let error: Error | undefined
  const parser = new Parser({ strict: true })
  parser.on('error', () => {
    error ??= new ReleaseProofError(
      'Tar archive contains an invalid header or truncated entry.',
      'ARCHIVE_INVALID',
    )
  })
  parser.on('ignoredEntry', () => {
    error ??= new ReleaseProofError(
      'Unsupported tar entry or oversized tar metadata.',
      'ARCHIVE_INVALID',
    )
  })
  parser.on('eof', () => {
    eof = true
  })
  parser.on('entry', (entry: ReadEntry) => {
    try {
      if (error) return
      if (++entries > maxEntries)
        throw new ReleaseProofError('Tar archive exceeds the entry limit.', 'ARCHIVE_INVALID')
      const isDirectory = entry.type === 'Directory'
      if (!isDirectory && entry.type !== 'File' && entry.type !== 'OldFile')
        throw new ReleaseProofError(
          'Tar links, devices, and special entries are unsupported.',
          'UNSAFE_ARCHIVE_PATH',
        )
      if (
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        entry.size > maxExpanded ||
        (isDirectory && entry.size !== 0)
      )
        throw new ReleaseProofError('Invalid tar entry size.', 'ARCHIVE_INVALID')
      const parts = archivePath(entry)
      if (!parts.length) return
      let path = ''
      for (const [index, part] of parts.entries()) {
        path = path ? path + '/' + part : part
        const key = path.normalize('NFC').toLowerCase()
        const explicit = index === parts.length - 1
        const kind = explicit && !isDirectory ? 'file' : 'directory'
        const prior = paths.get(key)
        if (prior && (prior.path !== path || prior.kind !== kind || (prior.explicit && explicit)))
          throw new ReleaseProofError(
            'Tar archive contains conflicting or duplicate paths.',
            'UNSAFE_ARCHIVE_PATH',
          )
        if (!prior || explicit) paths.set(key, { path, kind, explicit })
      }
      if (isDirectory) return
      const chunks: Buffer[] = []
      entry.on('data', (chunk: Buffer) => chunks.push(chunk))
      entry.on('end', () => {
        const data = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
        files.set(path, { path, data, size: data.length, mode: entry.mode ?? 0 })
      })
    } catch (cause) {
      error = cause as Error
    } finally {
      entry.resume()
    }
  })
  try {
    const expanded = await unzip(compressed, { maxOutputLength: maxExpanded })
    parser.end(expanded)
  } catch (cause) {
    throw new ReleaseProofError(
      'Could not decode tarball within archive limits.',
      'ARCHIVE_INVALID',
      { cause },
    )
  }
  if (error) throw error
  if (!eof) throw new ReleaseProofError('Tar archive is missing its end marker.', 'ARCHIVE_INVALID')
  const manifest = files.get('package.json')
  if (!manifest || manifest.size > 2 * 1024 * 1024)
    throw new ReleaseProofError(
      'A package/package.json file up to 2 MiB is required.',
      'PACKAGE_JSON_INVALID',
    )
  const byExtension: Record<string, number> = Object.create(null)
  let unpacked = 0
  let bundledBytes = 0
  for (const { path, size } of files.values()) {
    const extension = extname(path).toLowerCase() || '(none)'
    byExtension[extension] = (byExtension[extension] ?? 0) + size
    unpacked += size
    if (path.startsWith('node_modules/')) bundledBytes += size
  }
  return {
    files,
    metadata: parsePackageMetadata(manifest.data),
    sha256: createHash('sha256').update(compressed).digest('hex'),
    size: {
      compressed: compressed.length,
      unpacked,
      fileCount: files.size,
      bundledBytes,
      byExtension,
      largest: [...files.values()]
        .sort((a, b) => b.size - a.size || a.path.localeCompare(b.path))
        .slice(0, 10)
        .map(({ path, size }) => ({ path, size })),
    },
  }
}

export async function inspectTarball(filename: string): Promise<Artifact> {
  return inspectBytes(await readTarball(filename))
}
