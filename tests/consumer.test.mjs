import assert from 'node:assert/strict'
import { access, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { verifyPackage } from '../dist/index.mjs'
import { runNode } from '../dist/process.js'
import { example, fixture, repo, status } from './helpers.mjs'

test('installs and imports an ESM-only package, including exported patterns', async () => {
  const report = await verifyPackage({
    cwd: example('esm-package'),
    runSmokeTests: true,
    strict: true,
    smoke: {
      exports: { import: { '.': ['answer', 'default'], './features/public': ['feature'] } },
    },
  })
  assert.equal(report.verdict, 'READY', JSON.stringify(report.diagnostics))
  assert.equal(status(report, 'CONSUMER_INSTALL_FAILED'), 'PASS')
  assert.equal(status(report, 'CJS_REQUIRE_FAILED'), 'SKIPPED')
  assert.equal(report.checks.find((item) => item.id === 'ESM_IMPORT_FAILED').probes.length, 2)
})

test('actually requires CommonJS and confirms configured runtime export contracts', async () => {
  const cwd = example('commonjs-package')
  const report = await verifyPackage({
    cwd,
    runSmokeTests: true,
    smoke: { exports: { require: { '.': ['notThere'] } } },
  })
  assert.equal(status(report, 'ESM_IMPORT_FAILED'), 'PASS')
  assert.equal(status(report, 'CJS_REQUIRE_FAILED'), 'ERROR')
  const probe = report.checks.find((item) => item.id === 'CJS_REQUIRE_FAILED').probes[0]
  assert.match(probe.process.stderr, /Expected exports are missing/)
  assert.equal(probe.process.exitCode, 1)
  assert.equal(report.verdict, 'NOT READY')
})

test('tests a dual package with NodeNext and Bundler TypeScript configurations', async () => {
  const report = await verifyPackage({ cwd: example('typescript-package'), runSmokeTests: true })
  assert.equal(report.verdict, 'READY', JSON.stringify(report.checks))
  for (const id of ['ESM_IMPORT_FAILED', 'CJS_REQUIRE_FAILED', 'TYPESCRIPT_COMPILE_FAILED'])
    assert.equal(status(report, id), 'PASS')
  assert.equal(
    report.checks.find((item) => item.id === 'TYPESCRIPT_COMPILE_FAILED').probes.length,
    2,
  )
})

test('executes the installed CLI shim only when its safe argument is configured', async (t) => {
  const okay = await verifyPackage({ cwd: example('cli-package'), runSmokeTests: true })
  assert.equal(status(okay, 'CLI_SMOKE_FAILED'), 'PASS', JSON.stringify(okay.checks))
  assert.equal(okay.verdict, 'READY')
  const report = await verifyPackage({
    cwd: example('cli-package'),
    runSmokeTests: true,
    smoke: { cli: {} },
  })
  assert.equal(status(report, 'CLI_SMOKE_FAILED'), 'SKIPPED')
  assert.equal(report.smoke, 'partial')

  const cwd = await fixture(
    t,
    { bin: { 'rp-broken': './bin.cjs' } },
    {
      'bin.cjs': '#!/usr/bin/env node\nconsole.error("CLI fixture failed")\nprocess.exitCode = 9\n',
    },
  )
  const broken = await verifyPackage({
    cwd,
    runSmokeTests: true,
    smoke: { cli: { 'rp-broken': '--help' } },
  })
  const probe = broken.checks.find((item) => item.id === 'CLI_SMOKE_FAILED').probes[0]
  assert.equal(probe.status, 'ERROR')
  assert.equal(probe.process.exitCode, 9)
  assert.match(probe.process.stderr, /CLI fixture failed/)
})

test('does not run lifecycle scripts or propagate project node_modules or arbitrary environment variables', async (t) => {
  const cwd = await fixture(
    t,
    {
      exports: { import: './index.mjs' },
      scripts: {
        prepack: 'node marker.cjs',
        prepare: 'node marker.cjs',
        postinstall: 'node marker.cjs',
      },
    },
    {
      'marker.cjs': 'require("node:fs").writeFileSync("ran-lifecycle", "yes")\n',
      'node_modules/local-only/index.js': 'module.exports = true\n',
      'index.mjs': `import fs from 'node:fs';
if (fs.existsSync(new URL('./ran-lifecycle', import.meta.url))) throw new Error('lifecycle ran');
if (process.env.RELEASE_PROOF_TEST_PRIVATE) throw new Error('environment leaked');
try { await import('local-only'); throw new Error('local module leaked') }
catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error }
export default true;
`,
    },
  )
  process.env.RELEASE_PROOF_TEST_PRIVATE = 'private-value'
  t.after(() => {
    delete process.env.RELEASE_PROOF_TEST_PRIVATE
  })
  const report = await verifyPackage({ cwd, runSmokeTests: true })
  assert.equal(status(report, 'ESM_IMPORT_FAILED'), 'PASS', JSON.stringify(report.checks))
  await assert.rejects(access(join(cwd, 'ran-lifecycle')), { code: 'ENOENT' })
})

test('offline mode installs from the local artifact and skips target execution', async () => {
  const report = await verifyPackage({
    cwd: example('valid-package'),
    runSmokeTests: true,
    offline: true,
  })
  assert.equal(status(report, 'CONSUMER_INSTALL_FAILED'), 'PASS', JSON.stringify(report.checks))
  assert.equal(status(report, 'ESM_IMPORT_FAILED'), 'SKIPPED')
  assert.equal(report.smoke, 'partial')
})

test('times out a hanging package entry and bounds subprocess output', async (t) => {
  const cwd = await fixture(
    t,
    { exports: { import: './index.mjs' } },
    {
      'index.mjs': 'setInterval(() => {}, 1000); await new Promise(() => {});\n',
    },
  )
  const report = await verifyPackage({ cwd, runSmokeTests: true, timeout: 3500 })
  const probe = report.checks.find((item) => item.id === 'ESM_IMPORT_FAILED').probes?.[0]
  assert.equal(probe?.process?.timedOut, true, JSON.stringify(report.checks))
  const bounded = await runNode(['-e', 'console.log("a".repeat(100000))'], {
    cwd: repo,
    timeout: 2000,
    redact: String,
  })
  assert.equal(bounded.truncated, true)
  assert.ok(bounded.stdout.length < 65_536)
})

test('cleans temp directories by default and exposes requested retained directories', async (t) => {
  const cwd = example('valid-package')
  const kept = await verifyPackage({ cwd, keepTemp: true })
  t.after(() => rm(kept.tempDirectory, { recursive: true, force: true }))
  await access(kept.tempDirectory)
  const cleaned = await verifyPackage({ cwd })
  assert.equal(cleaned.tempDirectory, undefined)
})

test('cancels running subprocesses and handles a pre-aborted verification', async () => {
  const controller = new AbortController()
  const working = runNode(['-e', 'setInterval(() => {}, 1000)'], {
    cwd: repo,
    timeout: 4000,
    signal: controller.signal,
    redact: String,
  })
  controller.abort(new Error('cancel fixture'))
  await assert.rejects(working, /cancel fixture/)
  await assert.rejects(verifyPackage({ signal: controller.signal }), /cancel fixture/)
})

test('distinguishes an install rejection from an offline cache miss', async (t) => {
  const wrongPlatform = await fixture(t, { os: ['release-proof-test-unsupported-os'] })
  const rejected = await verifyPackage({ cwd: wrongPlatform, runSmokeTests: true })
  assert.equal(
    status(rejected, 'CONSUMER_INSTALL_FAILED'),
    'ERROR',
    JSON.stringify(rejected.checks),
  )
  assert.equal(rejected.verdict, 'NOT READY')

  const unavailable = await fixture(t, {
    dependencies: { 'release-proof-test-cache-miss-44f2bc3e': '1.0.0' },
  })
  const offline = await verifyPackage({ cwd: unavailable, runSmokeTests: true, offline: true })
  const check = offline.checks.find((item) => item.id === 'CONSUMER_INSTALL_FAILED')
  assert.equal(check.status, 'SKIPPED', JSON.stringify(check))
  assert.match(check.reason, /cache lacks/)
})

test('reports compiler diagnostics after declarations pass structural checks', async (t) => {
  const cwd = await fixture(
    t,
    {
      files: ['index.mjs', 'index.d.mts'],
      exports: { import: { types: './index.d.mts', default: './index.mjs' } },
    },
    {
      'index.mjs': 'export const answer = 42\n',
      'index.d.mts': 'export declare const answer: UnknownTypeInFixture\n',
    },
  )
  const report = await verifyPackage({
    cwd,
    runSmokeTests: true,
    smoke: { typescript: ['nodenext'] },
  })
  assert.equal(status(report, 'TYPE_DECLARATION_MISSING'), 'PASS')
  assert.equal(status(report, 'ESM_IMPORT_FAILED'), 'PASS')
  assert.equal(status(report, 'TYPESCRIPT_COMPILE_FAILED'), 'ERROR', JSON.stringify(report.checks))
  const compile = report.checks.find((item) => item.id === 'TYPESCRIPT_COMPILE_FAILED')
  assert.match(compile.probes[0].process.stdout, /Cannot find name 'UnknownTypeInFixture'/)
})

test('reports unresolvable configured probes and skips published file dependency specs', async (t) => {
  const report = await verifyPackage({
    cwd: example('commonjs-package'),
    runSmokeTests: true,
    smoke: { cli: { unknown: '--version' }, exports: { require: { './lost': ['default'] } } },
  })
  assert.equal(status(report, 'CLI_SMOKE_FAILED'), 'ERROR')
  assert.equal(status(report, 'CJS_REQUIRE_FAILED'), 'ERROR')
  const cwd = await fixture(t, { dependencies: { local: 'file:../local' } })
  const invalid = await verifyPackage({ cwd, runSmokeTests: true })
  assert.equal(status(invalid, 'DEPENDENCY_SPEC_INVALID'), 'ERROR')
  assert.equal(status(invalid, 'CONSUMER_INSTALL_FAILED'), 'SKIPPED')
})
