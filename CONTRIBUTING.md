# Contributing

Use Node.js 22.20+, 24, or 26. Run `npm ci`, `npm run build`, and `npm test`. Before opening a pull request run `npm run format:check`, `npm run lint`, `npm run typecheck`, and `npm run check:release`.

Add a focused test and fixture for new rules and regressions. Include the expected status, the problematic file and the suggested fix. Use generated dummy data for sensitive-file tests and keep package lifecycle scripts disabled.

Report security issues privately through the channel in [SECURITY.md](SECURITY.md).
