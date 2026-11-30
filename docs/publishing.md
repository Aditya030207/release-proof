# Publishing 0.1.0

Build and test the checkout, then pack the tarball into a fresh directory. The commands below use a POSIX shell.

```sh
npm ci
npm run format:check
npm run lint
npm run typecheck
npm test

release_dir=$(mktemp -d)
tarball="$release_dir/tarball-release-check-0.1.0.tgz"
report="$release_dir/tarball-release-check-0.1.0.json"
npm pack --ignore-scripts --pack-destination "$release_dir"
node dist/cli.js check --tarball "$tarball" --strict --run-smoke --format json --output "$report"
```

Review the JSON report. Before publishing, require a `READY` verdict, completed smoke tests, and a matching tarball digest. A successful CLI exit can still leave some checks unverifiable.

```sh
node -e '
  const { readFileSync } = require("node:fs")
  const { createHash } = require("node:crypto")
  const [tarball, report] = process.argv.slice(1)
  const bytes = readFileSync(tarball)
  const result = JSON.parse(readFileSync(report, "utf8"))
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  if (result.verdict !== "READY" || result.smoke !== "complete" || result.sha256 !== sha256) {
    console.error("The exact tarball needs a completed READY report before publication.")
    process.exitCode = 1
  } else {
    console.log("sha512-" + createHash("sha512").update(bytes).digest("base64"))
  }
' "$tarball" "$report"
```

Check the npm account with `npm whoami`. Once the digest check succeeds and the maintainer is ready to publish, run `npm publish "$tarball" --access public --ignore-scripts` and complete any npm authentication prompt. [npm publishing requirements](https://docs.npmjs.com/requiring-2fa-for-package-publishing-and-settings-modification/)

After publishing, run `npm view tarball-release-check@0.1.0 version dist.integrity` and compare the registry integrity with the `sha512-` value printed above. Install `tarball-release-check@0.1.0` in a clean project and run `npx release-proof --version`.
