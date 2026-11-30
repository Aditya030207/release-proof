# Publishing 0.1.0

Install dependencies, verify the release, and review the exact publishing artifact.

```sh
npm ci
npm run format:check
npm run lint
npm run typecheck
npm test
npm pack --ignore-scripts
node dist/cli.js check --tarball release-proof-0.1.0.tgz --strict --run-smoke
```

Check the npm account with `npm whoami`. Complete npm's current account and two-factor requirements before publishing the reviewed tarball with `npm publish ./release-proof-0.1.0.tgz --access public --ignore-scripts`. Publishing is an explicit maintainer action. [npm publishing requirements](https://docs.npmjs.com/requiring-2fa-for-package-publishing-and-settings-modification/)

After publishing, check registry metadata and integrity using `npm view release-proof@0.1.0 version dist.integrity`. Install the registry version in a clean consumer and run `npx release-proof --version`.
