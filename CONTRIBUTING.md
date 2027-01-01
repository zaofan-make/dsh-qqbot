# Contributing to `@zaofan/dsh-qqbot`

Thank you for your interest in contributing! Bug reports, regression tests, documentation improvements, and pull requests are all welcome.

## Prerequisites

- **Node.js** `^20.19.0 || >= 22.12.0` (matches Vite 8 / Vitest 4 toolchain requirements; CI runs on Node 22)
- **pnpm** `>= 9` (`lockfileVersion: 9.0`)

## Local Setup

```bash
git clone https://github.com/zaofan-make/dsh-qqbot.git
cd dsh-qqbot
pnpm install
```

## Build, Lint & Test

```bash
# TypeScript build + single-package integrity validation
npm run prepublishOnly

# Syntax check standalone host & client JS bundles
node --check settings-host.js
node --check client/qqbot-settings.js

# Run the CI offline test suite (125 files, zero external dependencies)
npx vitest run \
  --exclude src/slim/host-tools-drift.test.ts \
  --exclude src/features/classify-accuracy.test.ts \
  --exclude src/features/four-source.test.ts \
  --exclude src/session/phase1-reliability.test.ts \
  --exclude src/session/session-manager-fork.test.ts

# Run targeted test files
npx vitest run src/group-recall-batch.test.ts src/features/ext-caps-and-interject-fixes.test.ts

# Run the full local test suite (includes live-host/model/legacy-mock suites)
npm test
```

> **Note on test suites:** The 125-file offline command above mirrors `.github/workflows/ci.yml` and runs with zero external dependencies. `npm test` additionally includes environment-dependent suites (`host-tools-drift.test.ts`, `classify-accuracy.test.ts`, `four-source.test.ts`) and two legacy session suites (`phase1-reliability.test.ts`, `session-manager-fork.test.ts`) currently excluded from CI.

## Pull Request Guidelines

1. **Branch from `main`** and keep each PR focused on a single feature or bug fix.
2. **Do not commit build artifacts (`dist/`)** or real credentials/tokens/chat logs in PRs; always use synthetic placeholders in tests.
3. **Add regression tests** for bug fixes and edge cases (especially concurrency, authorization boundaries, and multi-platform routing).
4. **Ensure CI checks pass**: TypeScript compilation (`npm run build`), package check (`npm run check:package`), JS syntax checks, and the offline Vitest suite must all be green.
5. **Update documentation** when changing public configuration options or extension APIs (`README.md`, `README_EN.md`, `docs/extension-contract.md`, `CHANGELOG.md`).

## Reporting Bugs & Requesting Features

Please use the GitHub Issue templates under **Issues → New issue** so maintainers have the exact `@zaofan/dsh-qqbot` version, `dsh` version, platform, and reproduction logs.
