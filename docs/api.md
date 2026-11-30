# Library API

ReleaseProof exposes the same API in ESM and CommonJS. Its declarations describe the report schema, rule outcomes, process results, and verification options.

| Export                                    | Behavior                                                                                                                                                                                                               |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verifyPackage(options?)`                 | Returns a `Promise<Report>` after verifying the selected directory, workspace or tarball. Options take the same fields as JSON configuration, plus input paths, rule selectors, `keepTemp`, `signal` and `onProgress`. |
| `inspectTarball(path)`                    | Inspects a gzip tarball without extracting. Returns manifest, archive file map, digest and size statistics. Treat raw file contents as sensitive.                                                                      |
| `parsePackageMetadata(json)`              | Parses a string or Buffer to a metadata object. Semantic checks belong to the rule engine.                                                                                                                             |
| `runRules(artifact, options?)`            | Runs static rules directly on an inspected artifact. Supports rule selection, severity overrides, and caller-supplied `customRules`.                                                                                   |
| `listRules()`                             | Returns rule metadata including IDs, default severity, fix and prerequisites.                                                                                                                                          |
| `renderReport(report, format?, options?)` | Returns a report string. Terminal rendering accepts `color`, `verbose` and `quiet`.                                                                                                                                    |

Artifact validation failures returned by `verifyPackage` have a verdict of `NOT READY` and exit code 1. `inspectTarball` and `parsePackageMetadata` throw `ReleaseProofError` for invalid data. Input/output, missing files, cancellation and subprocess startup can throw errors. Handle thrown exceptions and always check the returned verdict independently of exceptions.

Use an AbortSignal for cancellation. Always run arbitrary consumer code only in an environment authorized to execute it. The library's functions leave process exit behavior to the caller.

Custom rules use an uppercase unique ID, a category, severity, prerequisites, a description, a remediation and a documentation URL. An artifact rule receives `{ artifact, config }` and returns findings or a skipped reason. Custom rules are trusted code passed by the API caller. JSON configuration contains data only.

The current report schema version is `1`. JSON contains `package`, `checks`, `diagnostics`, `summary`, `size`, `sha256`, `verdict`, `exitCode`, `timestamp`, `durationMs`, `smoke` and optional score and scratch-directory fields. Smoke status `complete` means required probes ran. Consult probe statuses and the verdict for the outcome.
