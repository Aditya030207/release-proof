# ReleaseProof

![ReleaseProof. Ship packages, not surprises.](assets/releaseproof.svg)

ReleaseProof checks what consumers will install. It verifies the actual npm tarball, then optionally installs those same bytes in a temporary consumer and tests the published entry points.

A package can pass its repository tests with untracked build output, hoisted workspace dependencies, or a local TypeScript configuration. ReleaseProof looks for those gaps before the tarball goes to the registry.

## Quick start

Requires Node.js **22.20+ on the 22 line, 24, or 26**, plus npm when packing or running installation probes. [Node.js release schedule](https://github.com/nodejs/Release/blob/main/schedule.json)

Install ReleaseProof in the project you want to check.

```sh
npm install --save-dev tarball-release-check
npx release-proof check
```

To try a fresh checkout with the bundled examples, build the CLI first.

```sh
npm ci
npm run build
node dist/cli.js check examples/valid-package --strict
node dist/cli.js check examples/esm-package --strict --run-smoke
```

To use this build in another project, run `npm pack --ignore-scripts` from the ReleaseProof checkout. Then install the resulting tarball from the project you want to check.

```sh
npm install --save-dev /path/to/release-proof/tarball-release-check-0.1.0.tgz
npx release-proof check
```

Add a script if your project runs the check regularly.

```json
{
  "scripts": {
    "check:release": "release-proof check --strict"
  }
}
```

Build before verification. ReleaseProof packs with npm lifecycle scripts disabled and reports omissions from the archive it receives. Check the package's `files` list, `.npmignore`, and `.gitignore` as applicable when a built file is missing.

An illustrative failing check looks like this.

```text
ERROR EXPORT_TARGET_MISSING · package.json
  exports["./helpers"] points to a missing or invalid target "./dist/helpers.js".
  Suggested fix: Include the generated target in the tarball or update the mapping.

NOT READY
```

## CLI

| Command                                              | Purpose                                                  |
| ---------------------------------------------------- | -------------------------------------------------------- |
| `release-proof` or `release-proof check [directory]` | Pack and inspect a project                               |
| `release-proof check --tarball ./package.tgz`        | Inspect a gzip npm tarball                               |
| `release-proof check --workspace packages/core`      | Pack a declared npm workspace                            |
| `release-proof explain [RULE_ID]`                    | List rules or explain a particular finding               |
| `release-proof init`                                 | Create a starter JSON config, failing if the file exists |
| `release-proof --help` / `--version`                 | Show help or the installed version                       |

| Flag                                      | Behavior                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `--strict`                                | Treat warnings as policy violations                                       |
| `--run-smoke`                             | Opt into isolated installation and runtime probes                         |
| `--offline`                               | Use npm's offline cache for installation and skip consumer code execution |
| `--timeout <ms>`                          | Per-process timeout, 1–600000 ms                                          |
| `--checks <list>` / `--skip <list>`       | Filter comma-separated category names and rule IDs                        |
| `--config <file>`                         | Load JSON config relative to the check directory                          |
| `--format <format>` / `--report <format>` | Choose `terminal`, `json`, `markdown`, or `html`                          |
| `--output <file>`                         | Create a new report file relative to the invoking directory               |
| `--keep-temp`                             | Preserve pack and consumer files for inspection                           |
| `--verbose` / `--quiet`                   | Include probe output or show a compact terminal summary                   |
| `--no-color`                              | Turn off terminal colors. Setting `NO_COLOR` has the same effect          |

The exit codes are **0** for findings within policy, **1** for findings that violate policy, and **2** for invalid configuration, arguments, or operational failures. Interruptions use **130** for SIGINT and **143** for SIGTERM. Skipped checks can produce a provisional verdict even with exit 0. CI that requires runtime coverage can also enforce `verdict === 'READY'` from the JSON report.

```sh
npx release-proof check --format json
npx release-proof check --report html --output release-report.html
npx release-proof explain EXPORT_TARGET_MISSING
```

JSON and HTML go to stdout unless supplied an output path. HTML includes theme switching, a status filter, text search, expandable details, and a size breakdown. It works locally with no remote assets.

## Configuration

```json
{
  "strict": false,
  "timeout": 30000,
  "maxPackageSize": "500KB",
  "runSmokeTests": false,
  "offline": false,
  "checks": { "exports": true, "secrets": true },
  "rules": { "DEV_DEPENDENCY_USED_AT_RUNTIME": "ERROR" },
  "ignoreRules": [],
  "allowedFiles": [],
  "reports": { "format": "terminal", "score": true },
  "smoke": {
    "cli": { "my-command": "--help" },
    "exports": { "import": { ".": ["default", "createClient"] } },
    "typescript": ["nodenext", "bundler"]
  }
}
```

| Setting                              | Default and effect                                                                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `strict`, `runSmokeTests`, `offline` | All default to false                                                                                                                             |
| `timeout`                            | 30000 milliseconds per subprocess                                                                                                                |
| `maxPackageSize`                     | Zero disables the compressed size budget. Bytes, decimal units, and IEC units are accepted.                                                      |
| `checks`                             | All categories enabled by default. `metadata`, `artifact`, `exports`, `typescript`, `dependencies`, `cli`, `secrets`, `packageSize`, `consumer`. |
| `rules`                              | Individual IDs accept a boolean or an override of `"WARNING"` or `"ERROR"`                                                                       |
| `ignoreRules`                        | Empty list of disabled rule IDs                                                                                                                  |
| `allowedFiles`                       | Empty list of exact archive-relative paths to exclude from sensitive-file findings. Redaction still applies.                                     |
| `reports`                            | Terminal format and scoring off                                                                                                                  |
| `smoke.cli`                          | Empty map of installed bin names to `--help` or `--version`                                                                                      |
| `smoke.exports`                      | Empty map of module modes to subpaths and expected own export names. Use `"."` for the root.                                                     |
| `smoke.typescript`                   | Empty list. Choose `nodenext`, `bundler`, or both. The verifier looks for an existing compiler.                                                  |

Built-in defaults load first. Next comes the explicit `--config`, or `release-proof.config.json` from the selected workspace if present, or from the check directory. CLI and API overrides win. Nested settings merge one level and lists replace previous values. Selectors and `ignoreRules` take precedence over rule and category settings. An individual rule setting can override its category. Artifact safety is mandatory.

## What gets verified

| Area         | Checks                                                                                                                                   |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Artifact     | Gzip and tar integrity, manifest, traversal and portability, size and largest files                                                      |
| Entry points | Legacy `main` and `module`, conditional `exports` and `imports`, wildcard assets, module format and obvious broken references            |
| TypeScript   | Published declarations, format and relative references, optional compile with NodeNext and Bundler                                       |
| Dependencies | AST-based analysis of literal imports and requires, development-only dependencies, optional fallbacks, npm specs and workspace protocols |
| CLI          | Packaged `bin` targets, names, shebangs and executable metadata, optional installed npm shim invocation                                  |
| Hygiene      | Sensitive file and token heuristics, large source maps, archives and native binaries                                                     |
| Consumer     | Installation, actual ESM imports and CommonJS requires, configurable export assertions                                                   |

A check is `PASS` only after it runs. `WARNING` marks advisory or uncertain findings. `ERROR` marks a policy failure. `SKIPPED` records a disabled check, absent prerequisite, or an inapplicable check. A verdict of **STATIC CHECKS PASSED — RUNTIME UNVERIFIED** means runtime coverage is incomplete. A verdict of **VERIFICATION INCOMPLETE** means static rules were deliberately omitted. **NOT READY** takes precedence if a result violates policy.

Scoring is optional. Each recorded check contributes 1 point for a pass, 0.5 for a warning, and 0 for an error or skip. Overall and category percentages divide by all checks in scope and round to the nearest whole number. Skips, including inapplicable checks, earn zero. The score is informational and provides no security certification.

[Rule reference](docs/rules.md)

## API

```ts
import { verifyPackage, renderReport } from 'tarball-release-check'

const report = await verifyPackage({
  cwd: process.cwd(),
  strict: true,
  runSmokeTests: true,
})

console.log(report.verdict)
console.log(renderReport(report, 'json'))
process.exitCode = report.exitCode
```

CommonJS consumers can use `require('tarball-release-check')`. Other exports include `inspectTarball`, `parsePackageMetadata`, `runRules`, `listRules`, and `ReleaseProofError`. [API reference](docs/api.md)

## Workspaces

```sh
npm run build --workspace packages/core
npx release-proof check --workspace packages/core --run-smoke
npx release-proof check --workspace packages/utils --strict
```

`--workspace` accepts a directory inside the repository that matches the root npm workspace patterns. Workspace-only dependency protocols in the tarball need to be rewritten to portable ranges. pnpm and Yarn users can verify the tarball generated by their own pack command with `--tarball`. Native pnpm and Yarn workspace behavior is outside the tested matrix.

## CI and release

In a GitHub Actions verification job, install dependencies with `npm ci`, build and test, then call ReleaseProof with strict policy. Upload the JSON report with an `if: always()` step. Put any publishing job downstream of verification so findings that violate policy block it.

Building explicitly before packing keeps lifecycle hooks predictable. Teams using a prepublication script can run `release-proof check --strict` there. ReleaseProof's inner pack disables lifecycle scripts to prevent recursive invocation. [Publishing checklist](docs/publishing.md)

## Security and limits

Static checks read the tarball in memory and use npm pack with lifecycle scripts disabled. Smoke tests also disable npm install scripts. They run trusted package code with user privileges and a restricted environment. Temporary projects isolate ordinary dependency resolution from the source repository. Use a disposable runner or a separate sandbox for code you do not trust. Smoke npm commands use the public registry or npm's default cache. Private registry credentials and project npm configuration are excluded from the consumer. Git dependencies that need an external subprocess cannot be installed by the smoke runner.

Static resolution covers common Node.js conditions and literal references. Bundler-specific conditions, computed requires, custom loaders, TypeScript `typesVersions` routing, and transitive import graphs can require additional tools or tests. The verifier caps runtime and TypeScript subpath probes at 40 per mode and reports remaining entries as skipped. Native packages requiring a lifecycle build can fail smoke testing when npm scripts are disabled.

Heuristic secret detection samples up to 1 MiB per file and redacts recognized values. It cannot guarantee detection of every secret. Smoke output can contain data generated by the tested program, so review reports before sharing them. The archive limits are 100 MiB compressed, 192 MiB expanded, and 100,000 members. JavaScript syntax analysis stops at 5 MiB per file. ReleaseProof has no telemetry. [Security policy](SECURITY.md)

## Troubleshooting

- **Pack failed or an entry is missing.** Build first, then compare `npm pack --dry-run --ignore-scripts` with the verifier's paths.
- **An offline install was skipped.** The npm cache may lack a package or metadata entry. Run the smoke checks online in a trusted environment.
- **TypeScript was skipped.** Install TypeScript 5 or newer in your project and configure `smoke.typescript`.
- **No CommonJS probe.** An ESM-only export is valid. Add a `require` mapping only if you intend to support that entry.
- **An installed bin failed.** Check the configured argument, portable shebang and npm shim. Pass `--verbose` for redacted stdout and stderr.

## Related tools

| Tool                 | Focus                                                                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| ReleaseProof         | Artifact hygiene and opt-in consumer installation and execution                                                                                     |
| publint              | Static package compatibility across consumers and bundlers [publint](https://publint.dev/)                                                          |
| Are the Types Wrong? | TypeScript type-resolution and module-format diagnosis across resolver modes [ATTW](https://github.com/arethetypeswrong/arethetypeswrong.github.io) |
| npm pack             | Creates and lists the distributable tarball [npm pack](https://docs.npmjs.com/cli/v11/commands/npm-pack/)                                           |
| npm audit            | Checks dependencies for known vulnerabilities [npm audit](https://docs.npmjs.com/cli/v11/commands/npm-audit/)                                       |

The tools answer different release questions and can run together.

## Local development

```sh
npm ci
npm run format:check
npm run lint
npm run typecheck
npm test
npm run test:coverage
npm run check:release
```

[Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
