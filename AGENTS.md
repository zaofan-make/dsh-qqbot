# AGENTS.md — Repository Guide for Coding Agents

This file summarizes the architecture, build/test commands, and engineering invariants of `@zaofan/dsh-qqbot` for AI coding agents and human contributors.

## Overview

`@zaofan/dsh-qqbot` is a Cordis plugin for DeepSeek Harness (`dsh`) that bridges official IM platforms (Tencent QQ Official Bot API + DSH Official IM Connector for Feishu/Lark and Telegram) into per-chat isolated `dsh` agent sessions, complete with an extension SDK and a bundled Web Settings UI.

## Key Commands

```bash
pnpm install                                # Install dependencies
npm run build                               # Compile TypeScript (tsc) to dist/
npm run check:package                       # Verify single-package bundle integrity
node --check settings-host.js               # Syntax-check host HTTP settings bridge
node --check client/qqbot-settings.js       # Syntax-check Web UI settings bundle
npx vitest run <test-file>                  # Run targeted Vitest suite
npm test                                    # Run full Vitest suite
```

## Architecture Map

- `src/index.ts` — Plugin entry point & Cordis lifecycle wiring
- `src/gateway/` — Official QQ Bot gateway, debounce/aggregation, middleware setup, `QQBotSender`
- `src/im-bridge/` — Official DSH IM connector bridge (Feishu/Lark, Telegram, capability probing, reaction/thread handling)
- `src/session/` — `SessionManager`, deterministic peer routing, two-phase `delivery-journal.ts`, idle eviction
- `src/transport/` — Inbound/outbound pipelines, Markdown chunking, rich media & interactive cards
- `src/features/` — Extension SDK (`ext-capabilities.ts`, `ext-inbound*.ts`, `ext-outbound.ts`, `ext-hooks.ts`), message history ledger (`msg-history.ts`), memory, stickers, schedules
- `src/channel-tools.ts` — Built-in agent tools (group moderation, recall/search, cross-session messaging, media)
- `settings-host.js` — Host-side authenticated HTTP endpoints for the Web UI
- `client/qqbot-settings.js` — Single-file React/browser settings panel & floating chat dock
- `docs/MAINTAINER-NOTES.md` — Detailed design history, PR postmortems, and regression notes
- `docs/extension-contract.md` — Public contract for user extensions

## Engineering Invariants

1. **Keep `dist/` out of feature PR diffs** — although legacy `dist/` files remain tracked in git history, feature/doc PRs should only touch source/test/doc files; CI and `prepublishOnly` build and validate `dist/` cleanly via `npm run prepublishOnly`.
2. **Never commit secrets or real user IDs** — use synthetic placeholders in all tests and fixtures.
3. **Preserve strict fail-closed security boundaries** — role checks on group moderation/recall, path-traversal guards on file/history routes, `markdownImagesToPlainPlaceholder` path sanitization on plain-text outbound, and no blind retries on `isUncertainNetworkError`.
4. **Keep `settings-host.js` and `client/qqbot-settings.js` syntax-clean** — run `node --check` on both after any edit.
5. **Cover fixes with regression tests** — prefer deterministic offline Vitest unit tests using temporary directories (`mkdtempSync`).
