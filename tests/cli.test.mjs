import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { renderReport, verifyPackage } from '../dist/index.mjs'
import { bytes, validateConfig } from '../dist/config.js'
import { archive, cli, example, fixture, status } from './helpers.mjs'

test('supports help, version, explanations and protected config initialization', async (t) => {
  const cwd = await fixture(t)
  assert.match((await cli(['--help'], cwd)).stdout, /Usage/)
  assert.equal((await cli(['--version'], cwd)).stdout.trim(), '0.1.0')
  assert.match(
    (await cli(['explain', 'export_target_missing'], cwd)).stdout,
    /EXPORT_TARGET_MISSING/,
  )
  assert.match((await cli(['explain'], cwd)).stdout, /Archive|Tarball/)
  assert.equal((await cli(['explain', 'FAKE'], cwd)).code, 2)
  assert.equal((await cli(['init'], cwd)).code, 0)
  const contents = await readFile(join(cwd, 'release-proof.config.json'), 'utf8')
  assert.equal(JSON.parse(contents).runSmokeTests, false)
  assert.equal((await cli(['init'], cwd)).code, 2)
  assert.equal(await readFile(join(cwd, 'release-proof.config.json'), 'utf8'), contents)
})

test('reports exit codes and keeps machine output clean', async () => {
  const positive = await cli(['check', example('valid-package'), '--format', 'json', '--no-color'])
  assert.equal(positive.code, 0)
  assert.equal(positive.stderr, '')
  assert.equal(JSON.parse(positive.stdout).schemaVersion, 1)
  const negative = await cli(['check', example('broken-package'), '--format', 'json'])
  assert.equal(negative.code, 1)
  assert.equal(JSON.parse(negative.stdout).verdict, 'NOT READY')
  for (const args of [
    ['check', '--format', 'bad'],
    ['check', '--timeout', '-1'],
    ['check', '--checks', 'extra'],
    ['check', '--skip', 'cli,'],
    ['check', '--workspace', 'a', '--tarball', 'b'],
    ['check', '--verbose', '--quiet'],
    ['check', '--format', 'json', '--report', 'html'],
    ['check', '--unknown'],
    ['bad'],
    ['check', '--config', ''],
  ])
    assert.equal((await cli(args)).code, 2, args.join(' '))
})

test('generates HTML and Markdown with safely escaped content', async (t) => {
  const cwd = await fixture(t)
  const bytes = archive([
    {
      path: 'package/package.json',
      content: JSON.stringify({
        name: 'escape-fixture',
        version: '1.0.0',
        license: 'MIT',
        exports: '<img src=x onerror=alert(1)>',
      }),
    },
  ])
  await writeFile(join(cwd, 'fixture.tgz'), bytes)
  const execution = await cli(
    ['check', '--tarball', 'fixture.tgz', '--report', 'html', '--output', 'result.html'],
    cwd,
  )
  assert.equal(execution.code, 1)
  assert.equal(execution.stdout, '')
  const html = await readFile(join(cwd, 'result.html'), 'utf8')
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.doesNotMatch(html, /<img src=x/)
  assert.match(html, /<details data-status="ERROR" open/)
  assert.match(html, /<option>WARNING<\/option>/)
  assert.equal(
    (
      await cli(
        ['check', '--tarball', 'fixture.tgz', '--format', 'html', '--output', 'result.html'],
        cwd,
      )
    ).code,
    2,
  )
  const report = await verifyPackage({ cwd, tarball: 'fixture.tgz' })
  assert.match(renderReport(report, 'markdown'), /Rule documentation/)
  assert.match(renderReport(report, 'terminal', { quiet: true, color: true }), /\x1b\[31m/)
  assert.doesNotMatch(renderReport(report, 'terminal', { color: false }), /\x1b/)
})

test('validates config, size units, strict policy, scoring and overrides', async (t) => {
  assert.equal(bytes('1.5KiB'), 1536)
  assert.equal(bytes('1MB'), 1_000_000)
  assert.throws(() => bytes('1Gbps'), { code: 'INVALID_CONFIG' })
  for (const setting of [
    null,
    { timeout: 0 },
    { offline: 'yes' },
    { ignoreRules: '' },
    { checks: { typo: true } },
    { rules: { SOME: 'PASS' } },
    { reports: { format: 'yaml' } },
    { smoke: { cli: { hello: '--remove' } } },
    { smoke: { typescript: ['classic'] } },
    { surprise: true },
  ])
    assert.throws(() => validateConfig(setting), { code: 'INVALID_CONFIG' })
  const cwd = await fixture(
    t,
    {},
    {
      'release-proof.config.json':
        '{"strict":true,"maxPackageSize":"8B","reports":{"format":"json","score":true}}',
    },
  )
  const report = await verifyPackage({ cwd })
  assert.equal(report.exitCode, 1)
  assert.equal(status(report, 'PACKAGE_SIZE_EXCEEDED'), 'WARNING')
  assert.ok(report.score.overall < 100)
  assert.equal(JSON.parse((await cli([], cwd)).stdout).exitCode, 1)
  const overridden = await verifyPackage({ cwd, strict: false, skip: ['PACKAGE_SIZE_EXCEEDED'] })
  assert.equal(overridden.exitCode, 0)
  assert.equal(overridden.verdict, 'VERIFICATION INCOMPLETE')
  await writeFile(join(cwd, 'broken.json'), '[]')
  await assert.rejects(verifyPackage({ cwd, config: 'broken.json' }), { code: 'INVALID_CONFIG' })
})

test('packs the selected workspace and rejects unsafe or undeclared workspace paths', async (t) => {
  const cwd = await fixture(
    t,
    { name: 'root-fixture', private: true, workspaces: ['packages/*'] },
    {
      'packages/core/package.json':
        '{"name":"rp-workspace-core","version":"1.0.0","license":"MIT","main":"index.cjs"}',
      'packages/core/index.cjs': 'module.exports = true\n',
      'packages/core/LICENSE': 'MIT\n',
      'packages/core/README.md': '# Core\n',
      'other/package.json': '{"name":"other"}',
    },
  )
  const report = await verifyPackage({ cwd, workspace: 'packages/core', strict: true })
  assert.equal(report.package.name, 'rp-workspace-core')
  assert.equal(report.exitCode, 0, JSON.stringify(report.diagnostics))
  await assert.rejects(verifyPackage({ cwd, workspace: '../escape' }), {
    code: 'INVALID_WORKSPACE',
  })
  await assert.rejects(verifyPackage({ cwd, workspace: 'other' }), { code: 'INVALID_WORKSPACE' })
  await assert.rejects(verifyPackage({ cwd, workspace: 'packages/core', tarball: 'fixture.tgz' }), {
    code: 'INVALID_CONFIG',
  })
})
