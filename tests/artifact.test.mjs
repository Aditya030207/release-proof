import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  inspectTarball,
  parsePackageMetadata,
  verifyPackage,
  ReleaseProofError,
} from '../dist/index.mjs'
import { archive, fixture, status } from './helpers.mjs'

const pkg = { path: 'package/package.json', content: '{"name":"sample","version":"1.0.0"}' }

test('reads tarball bytes, attributes and size without extracting', async (t) => {
  const cwd = await fixture(t)
  const file = join(cwd, 'valid.tgz')
  await writeFile(
    file,
    archive([
      pkg,
      { path: 'package/dist/index.js', content: 'exports.v = 1' },
      { path: 'package/node_modules/a/file', content: 'aa' },
    ]),
  )
  const inspected = await inspectTarball(file)
  assert.equal(inspected.metadata.name, 'sample')
  assert.equal(inspected.files.get('dist/index.js').data.toString(), 'exports.v = 1')
  assert.equal(inspected.size.bundledBytes, 2)
  assert.equal(inspected.size.fileCount, 3)
  assert.equal(inspected.size.byExtension['.js'], 13)
  assert.match(inspected.sha256, /^[0-9a-f]{64}$/)
  assert.equal((await verifyPackage({ cwd, tarball: file })).sha256, inspected.sha256)
})

test('rejects unsafe, conflicting and nonportable archive paths', async (t) => {
  const cwd = await fixture(t)
  const cases = [
    [{ path: 'package/../outside.txt' }],
    [{ path: 'not-package/unexpected.txt' }],
    [{ path: 'package/CON.txt' }],
    [{ path: 'package/folder/LINK', type: 'SymbolicLink', linkpath: 'relative' }],
    [{ path: 'package/file' }, { path: 'package/FILE' }],
    [{ path: 'package/item' }, { path: 'package/item/nested' }],
    [{ path: 'package/item' }, { path: 'package/item' }],
  ]
  for (const [index, entries] of cases.entries()) {
    const tarball = join(cwd, `unsafe-${index}.tgz`)
    await writeFile(tarball, archive([pkg, ...entries]))
    await assert.rejects(inspectTarball(tarball), { code: 'UNSAFE_ARCHIVE_PATH' })
    const report = await verifyPackage({ cwd, tarball, rules: { UNSAFE_ARCHIVE_PATH: false } })
    assert.equal(status(report, 'UNSAFE_ARCHIVE_PATH'), 'ERROR')
    assert.equal(report.verdict, 'NOT READY')
  }
})

test('rejects invalid gzip, missing terminator, manifest absence and invalid JSON', async (t) => {
  const cwd = await fixture(t)
  for (const [buffer, code] of [
    [Buffer.from('not gzip'), 'ARCHIVE_INVALID'],
    [Buffer.from([0x1f, 0x8b, 1]), 'ARCHIVE_INVALID'],
    [archive([pkg], false), 'ARCHIVE_INVALID'],
    [archive([{ path: 'package/index.js' }]), 'PACKAGE_JSON_INVALID'],
    [archive([{ ...pkg, content: 'null' }]), 'PACKAGE_JSON_INVALID'],
  ]) {
    const file = join(cwd, 'invalid.tgz')
    await writeFile(file, buffer)
    await assert.rejects(
      inspectTarball(file),
      (e) => e instanceof ReleaseProofError && e.code === code,
    )
  }
  assert.throws(() => parsePackageMetadata('['), { code: 'PACKAGE_JSON_INVALID' })
  assert.throws(() => parsePackageMetadata('[]'), { code: 'PACKAGE_JSON_INVALID' })
  assert.deepEqual(parsePackageMetadata(Buffer.from('\uFEFF{"value":42}')), { value: 42 })
})
