import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listRules, runRules, verifyPackage } from '../dist/index.mjs'
import { inspectBytes } from '../dist/artifact.js'
import { archive, example, fixture, status } from './helpers.mjs'

test('valid ESM, CJS and dual packages pass relevant static checks', async () => {
  for (const name of ['esm-package', 'commonjs-package', 'typescript-package']) {
    const report = await verifyPackage({ cwd: example(name), strict: true })
    assert.equal(report.exitCode, 0, JSON.stringify(report.diagnostics))
    assert.equal(report.smoke, 'not-requested')
    assert.equal(status(report, 'EXPORT_TARGET_MISSING'), 'PASS')
    assert.equal(
      status(report, 'TYPE_DECLARATION_MISSING'),
      name === 'typescript-package' ? 'PASS' : 'SKIPPED',
    )
    assert.equal(status(report, 'CONSUMER_INSTALL_FAILED'), 'SKIPPED')
  }
})

test('uses the packed file list and reports missing files, declarations and development-only imports', async () => {
  const report = await verifyPackage({ cwd: example('broken-package') })
  assert.equal(report.exitCode, 1)
  assert.equal(status(report, 'EXPORT_TARGET_MISSING'), 'ERROR')
  assert.equal(status(report, 'TYPE_DECLARATION_MISSING'), 'ERROR')
  assert.equal(status(report, 'RUNTIME_REFERENCE_MISSING'), 'ERROR')
  assert.equal(status(report, 'DEV_DEPENDENCY_USED_AT_RUNTIME'), 'WARNING')
  assert.equal(
    report.diagnostics.some((item) => item.message.includes('hidden.mjs')),
    true,
  )
})

test('flags dependency problems and understands scoped packages, dynamic imports, aliases and builtins', async (t) => {
  const cwd = await fixture(
    t,
    {
      main: './index.cjs',
      imports: { '#config': './config.cjs' },
      dependencies: { '@sample/used': '^1.0.0', unused: '^1.0.0', core: 'workspace:*' },
      optionalDependencies: { optional: '^2.0.0', feature: '^1.0.0' },
      peerDependencies: { missing: 'file:../local' },
    },
    {
      'index.cjs': `require('node:path');
require('@sample/used/feature');
require('#config');
try { require('optional') } catch {}
require('feature');
import('absent');
`,
      'config.cjs': 'module.exports = true\n',
    },
  )
  const report = await verifyPackage({ cwd })
  assert.equal(status(report, 'DEPENDENCY_SPEC_INVALID'), 'ERROR')
  assert.equal(status(report, 'RUNTIME_DEPENDENCY_UNDECLARED'), 'WARNING')
  const findings = report.diagnostics.map(({ message }) => message).join('\n')
  for (const word of ['core', 'missing', 'absent', 'unused', 'feature'])
    assert.match(findings, new RegExp(word))
  assert.doesNotMatch(findings, /"optional"|"@sample\/used"|"node:path"|"#config"/)
})

test('validates metadata, invalid conditions, file types and targeted overrides', async () => {
  const artifact = await inspectBytes(
    archive([
      {
        path: 'package/package.json',
        content: JSON.stringify({
          name: 'INVALID',
          version: '1.0',
          type: 'other',
          files: ['../x'],
          exports: { '.': { 1: './x.js' }, module: './index.js' },
          imports: { '#': './x.js' },
          main: './lost.js',
          module: true,
          engines: { node: 'invalid' },
          repository: { url: 2 },
          license: 'Bad license',
          bin: { 'bad;name': './x.js' },
          private: 'yes',
          workspaces: ['../repo'],
        }),
      },
      { path: 'package/x.js', content: 'module.exports = true;' },
    ]),
  )
  const checks = await runRules(artifact, { rules: { PACKAGE_METADATA_INVALID: 'WARNING' } })
  assert.equal(checks.find((item) => item.id === 'PACKAGE_METADATA_INVALID').status, 'WARNING')
  assert.equal(checks.find((item) => item.id === 'EXPORT_TARGET_MISSING').status, 'ERROR')
  assert.equal(checks.find((item) => item.id === 'CLI_ENTRY_MISSING').status, 'ERROR')
  assert.equal(checks.find((item) => item.id === 'ENTRY_POINT_MISSING').status, 'ERROR')
  assert.ok(checks.find((item) => item.id === 'PACKAGE_METADATA_INVALID').diagnostics.length >= 6)
})

test('checks declaration references and format, with actionable severity', async (t) => {
  const cwd = await fixture(
    t,
    {
      type: 'module',
      exports: {
        '.': { import: { types: './index.d.cts', default: './index.js' } },
        './extra': './extra.js',
      },
    },
    {
      'index.js': 'export const answer = 42\n',
      'extra.js': 'export default true\n',
      'index.d.cts': "export { Hello } from './missing.cjs'\n",
    },
  )
  const report = await verifyPackage({ cwd })
  const declarations = report.checks.find((item) => item.id === 'TYPE_DECLARATION_MISSING')
  assert.equal(declarations.status, 'ERROR')
  assert.ok(declarations.diagnostics.some((item) => item.message.includes('differs from')))
  assert.ok(declarations.diagnostics.some((item) => item.message.includes('./extra')))
  assert.ok(declarations.diagnostics.some((item) => item.message.includes('missing.cjs')))
})

test('reports redacted fake secrets, size excess and hygiene concerns', async (t) => {
  const fake = 'ghp_' + 'A'.repeat(36)
  const cwd = await fixture(
    t,
    { files: ['.env', '.env.example', 'build.js.map', 'local.log', 'nested.tgz'] },
    {
      '.env': `API_KEY=${fake}\n`,
      '.env.example': 'API_KEY=replace_me\n',
      'local.log': 'debug log\n',
      'build.js.map': ' '.repeat(300_000),
      'nested.tgz': 'fixture marker\n',
    },
  )
  const report = await verifyPackage({ cwd, maxPackageSize: '32B', allowedFiles: ['local.log'] })
  assert.equal(status(report, 'SENSITIVE_FILE_INCLUDED'), 'ERROR')
  assert.equal(status(report, 'PACKAGE_SIZE_EXCEEDED'), 'WARNING')
  assert.equal(status(report, 'PACKAGE_CONTENT_REVIEW'), 'WARNING')
  const result = JSON.stringify(report)
  assert.doesNotMatch(result, new RegExp(fake))
  assert.equal(
    report.diagnostics.some(({ file }) => file === 'local.log' || file === '.env.example'),
    false,
  )
  assert.ok(report.size.unpacked >= 300_000)
})

test('allows selected caller-provided rules and lists stable rule identifiers', async () => {
  const artifact = await inspectBytes(archive([{ path: 'package/package.json', content: '{}' }]))
  const id = 'CUSTOM_FIXTURE_RULE'
  const customRules = [
    {
      id,
      name: 'Fixture rule',
      description: 'Fixture',
      category: 'metadata',
      severity: 'WARNING',
      prerequisite: 'artifact',
      fix: 'Example fix',
      documentation: 'https://example.com/rule',
      check: () => ({ findings: [{ message: 'Custom finding' }] }),
    },
  ]
  const report = await runRules(artifact, { customRules, only: [id] })
  assert.equal(report.find((item) => item.id === id).status, 'WARNING')
  assert.ok(report.filter((item) => item.id !== id).every((item) => item.status === 'SKIPPED'))
  assert.ok(listRules().find((rule) => rule.id === 'UNSAFE_ARCHIVE_PATH'))
  await assert.rejects(runRules(artifact, { customRules: [...customRules, ...customRules] }), {
    code: 'INVALID_CONFIG',
  })
})
