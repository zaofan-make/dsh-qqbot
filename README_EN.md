# @zaofan/dsh-qqbot

[![CI](https://github.com/zaofan-make/dsh-qqbot/actions/workflows/ci.yml/badge.svg)](https://github.com/zaofan-make/dsh-qqbot/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/%40zaofan%2Fdsh-qqbot?color=brightgreen)](https://www.npmjs.com/package/@zaofan/dsh-qqbot)
[![npm downloads](https://img.shields.io/npm/dw/%40zaofan%2Fdsh-qqbot?label=npm%20downloads)](https://www.npmjs.com/package/@zaofan/dsh-qqbot)
[![GitHub stars](https://img.shields.io/github/stars/zaofan-make/dsh-qqbot?style=flat)](https://github.com/zaofan-make/dsh-qqbot/stargazers)
[![License: AFL-3.0](https://img.shields.io/badge/License-AFL--3.0-blue.svg)](./LICENSE)

**English** | **[简体中文](./README.md)** | 📖 **[User Guide (ZH)](./docs/USER-GUIDE.md)** | 🧩 **[Extension Contract](./docs/extension-contract.md)** | 🔒 **[Security](./SECURITY.md)** | 🤝 **[Contributing](./CONTRIBUTING.md)**

An actively maintained **multi-platform IM gateway, session orchestrator, and extensible bot runtime plugin** for [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness), connecting bots via **official Bot APIs** (Tencent QQ Official Bot Open Platform API + DSH Official IM Connector for **Feishu / Lark** and **Telegram**).

> **Independent Maintenance Note:** Originally forked from `tencent-connect/dsh-qqbot`, `@zaofan/dsh-qqbot` has been independently developed and released through **v2.1.12** (190+ PRs, 130+ Vitest test files, and standalone npm distribution). Install `@zaofan/dsh-qqbot` directly — upgrading the upstream package will overwrite these features.

---

## Live Preview (Telegram Bot API Mode)

<table>
  <tr>
    <td align="center" width="33%">
      <img src="./docs/assets/telegram-poll-card.jpg" alt="Interactive inline-button poll card in Telegram" width="240" /><br />
      <sub><b>Interactive Inline-Button Card</b><br />Extension poll card rendered natively with inline buttons</sub>
    </td>
    <td align="center" width="33%">
      <img src="./docs/assets/telegram-poll-result.jpg" alt="Live poll settlement and tally in Telegram" width="240" /><br />
      <sub><b>Live Callback &amp; Tally Settlement</b><br />Real-time vote tracking &amp; AI-driven summary</sub>
    </td>
    <td align="center" width="33%">
      <img src="./docs/assets/telegram-media-reply.jpg" alt="Quoted media and sticker reply in Telegram" width="240" /><br />
      <sub><b>Local Sticker &amp; Quoted Reply</b><br />Multipart image delivery from local sticker library</sub>
    </td>
  </tr>
</table>

---

## Why `@zaofan/dsh-qqbot`

Most IM bot wrappers simply pipe chat messages into a single LLM call. `@zaofan/dsh-qqbot` focuses on **production reliability, token efficiency, multi-platform abstraction, and extensibility** for long-running AI agents inside real group chats and DMs:

### 1. Multi-Platform Official Bot API Gateway (QQ + Feishu/Lark + Telegram)
- **Official Bot messaging channels**: Connects via Tencent's official QQ Bot Open Platform SDK (`AppID` + `AppSecret`, zero personal-account messaging protocol reverse-engineering) and seamlessly claims bots configured in DSH's official IM connector (`@deepseek-ai/dsh-im-bundle`) for Feishu/Lark and Telegram (the independent, opt-in legacy `qq_group_admin` web helper is scoped separately below).
- **Per-chat & per-thread session isolation**: Deterministic session routing maps every group, direct message, and Feishu topic thread (`Thread-as-Chat`) to its own persistent `dsh` agent session with idle eviction and restart recovery.
- **Multi-bot & multi-instance support**: Run multiple independent bots/personas in one host with isolated credentials, data directories, stickers, schedules, and multi-bot attribution (preventing echo loops and cross-bot slash command collisions).

### 2. Delivery Reliability, Rate Limiting & Quota Protection
- **Two-phase delivery journal (`src/session/delivery-journal.ts`)**: Persists inbound delivery intent before dispatch and reconciles recent pending entries on restart (default 2-minute replay window so stale messages are discarded rather than replayed unexpectedly; disk write failures degrade gracefully without blocking live dispatch).
- **Adaptive outbound & quota fallback**: Automatically prefers passive reply anchors (`msg_id` / `event_id`), degrades cleanly to proactive or `is_wakeup` channels on quota rejection, blocks retries on uncertain network errors to prevent duplicates, and chunks long Markdown replies safely around code blocks and tables.
- **Role-aware group moderation**: Uses official QQ Bot moderation APIs (`mute`, `recall`, `removeMembers`, join-request approval) with strict admin vs. member time-window enforcement and fail-closed verification against local history.

### 3. Token-Efficient Context & Memory Pipeline
- **Inbound debounce, cooldown & local value scoring**: Coalesces rapid bursts of group messages and optionally scores conversational value locally (`bge-small-zh` ONNX model or zero-dependency rule fallback) so the LLM is only woken when relevant.
- **On-demand media & compact history**: Keeps media compact (`im-media:#seq.index`), aggregates burst images, supports per-session context folding, and maintains human-readable Markdown profiles (`.qqbot/people/<openid>.md`) injected only when topically relevant.
- **Streaming & interactive cards**: Translates interactive button cards, remote tool-approval cards, `/model`, and `/preset` switchers across QQ and Feishu (with in-place card updates and native Feishu `<form>` cards).

### 4. Hot-Reloadable Extension SDK & Web Control Panel
- **Six extension surfaces** under `{dataRoot}/.qqbot-extensions/`:
  - `commands/` — Multi-line slash commands
  - `tools/` — Custom LLM tools (including cross-channel `expose: 'all'` tools)
  - `inbound/` & `outbound/` — Ordered message middleware pipelines with async attribution isolation
  - `hooks/` — Startup lifecycle hooks & gateway event listeners (`IM_REACTION`, `IM_SELECT`, `IM_CHECK`)
  - `botplay/` & `ui/` — Interactive card games/workflows and dock/settings UI cards
- **Submodule hot-reload (`caps.importFresh`)**: Reload helper modules cleanly on `/tools-reload` without restarting the host.
- **Built-in Web Settings Panel & Precision Preset Editor**: Bundled single-package UI (`settings-host.js` + `client/qqbot-settings.js`) with live config editing, QR onboarding, floating chat dock, official IM bundle installer, and a visual preset toolset inspector/repair tool.

---

## Official Bot API vs. Unofficial Protocol Bridges

| Aspect | `@zaofan/dsh-qqbot` (Official Bot API) | Unofficial Protocol Bridges |
|---|---|---|
| **Authentication** | Official `AppID` / `AppSecret` (or official DSH IM connector) | Personal account QR login & keep-alive |
| **Compliance & Account Safety** | Core messaging, cards, moderation, and official kick/mute/recall use documented official Bot APIs only | Violates platform ToS; risk of account bans |
| **Resource Footprint** | Lightweight Node.js HTTP/WebSocket; runs on low-spec VPS or Android/Termux | Heavy resident client/emulator required |
| **Platform Limits** | Explicitly respects official quotas, rate limits, and permission scopes | Unpredictable breakage on protocol updates |

> **Platform limitations & optional web admin note**: Official QQ Bot APIs enforce passive-reply quotas, 2-minute recall windows for non-admin/bot-authored messages, and platform content moderation. `@zaofan/dsh-qqbot` surfaces these constraints transparently via structured fallbacks, delivery diagnostics (`ext-deliver.log`), and role-aware tool guards. Separately, the repository retains an **opt-in legacy web group-admin helper (`qq_group_admin`)** for QQ-number lookup/management; it stays inactive unless explicitly invoked via `login` (which can authorize automatically when a local QQ desktop login session is active, or via QR scan), storing its session cookie locally in `{dataRoot}/qun-cookie.json` shared between the Web panel and that tool.

---

## Installation

> **Host Requirement:** `v2.1.x` targets **DSH `>= 0.4.0-alpha.1`** (install into the `web` profile so the Web Settings UI loads). For legacy DSH `0.2.2` / `0.3.x`, pin `@zaofan/dsh-qqbot@2.0.2`.

### Option 1: Install from npm (Recommended)

```bash
# Pin the latest exact version to bypass pnpm's minimumReleaseAge window
dsh plugin --profile web add @zaofan/dsh-qqbot@2.1.12

# Or via npx if `dsh` is not in PATH
npx @deepseek-ai/dsh plugin --profile web add @zaofan/dsh-qqbot@2.1.12
```

Restart `dsh web` after installing. Open **Settings → QQ Bot (`im-qqbot`)** to configure your QQ AppID/AppSecret.

To attach **Feishu/Lark or Telegram** via the official DSH IM connector for the first time:
1. Open **Accounts & Presets (`账号与预设`) → `+` menu → Claim Official IM Bot (`认领官方 IM 机器人`)** and click **Install Official IM Bundle (`一键安装官方 IM 组件`)** (installs the exact `@deepseek-ai/dsh-im-bundle@<host-version>` matching your `dsh` host), then restart `dsh web` and ensure the plugin is enabled.
2. Click **Open Official IM Settings (`前往官方 IM 设置页`)** to create/enable your Feishu/Lark or Telegram bot.
3. Return to **Claim Official IM Bot (`认领官方 IM 机器人`)**, rescan, and click **Claim** to give it an isolated per-chat session workspace (restart `dsh web` to activate). Full step-by-step walkthrough: [Official IM Guide (ZH)](./README.md#official-im-install).

### Option 2: Build & Pack from Source

```bash
git clone https://github.com/zaofan-make/dsh-qqbot.git
cd dsh-qqbot
pnpm install
npm run prepublishOnly   # runs tsc build + single-package integrity check
pnpm pack --pack-destination /tmp
dsh plugin --profile web add /tmp/zaofan-dsh-qqbot-*.tgz
```

---

## Architecture Overview

```text
QQ Official Bot API / DSH Official IM Connector (Feishu, Telegram)
        │
        ▼
  Gateway / IM-Bridge (src/gateway/, src/im-bridge/)
  ├── Debounce, cooldown, value scoring & inbound extensions
  ├── Delivery journal & per-peer serialized dispatch
  └── Deterministic session routing (src/session/session-manager.ts)
        │
        ▼
  DeepSeek Harness Agent Loop (ctx.agents / Cordis services)
  ├── Channel tools & user extensions (src/channel-tools.ts, src/features/)
  └── Streaming outbound buffer, chunker & interactive cards (src/transport/)
        │
        ▼
  Web Control Panel & Host API (settings-host.js, client/qqbot-settings.js)
```

### Core Directories

```text
src/
├── index.ts                 # Cordis plugin entry
├── channel-tools.ts         # Built-in IM & group-management agent tools
├── gateway/                 # Official QQ Bot gateway, debounce, middleware setup
├── im-bridge/               # Official DSH IM connector bridge (Feishu/Lark, Telegram)
├── session/                 # SessionManager, delivery journal, idle eviction, fork/preset compat
├── transport/               # Inbound/outbound pipelines, Markdown chunker, media & cards
├── features/                # Extension SDK, history ledger, memory, stickers, schedules, scoring
├── commands/                # Built-in slash commands (/new, /preset, /model, /status, ...)
├── model/                   # Per-session model & preset preference stores
├── slim/                    # Toolset slimming contracts & prompt profiles
└── shared/                  # Shared utilities, mention sanitization, attribution, patch editor
settings-host.js             # Host-side authenticated HTTP API for the Web panel
client/qqbot-settings.js     # Web Settings UI & floating dock client bundle
```

---

## Local Development & Verification

```bash
# 1. Install dependencies
pnpm install

# 2. Syntax check host/client JS + TypeScript build + package integrity check
node --check settings-host.js
node --check client/qqbot-settings.js
npm run prepublishOnly

# 3. Run unit & integration tests (Vitest)
npm test
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for testing details and PR guidelines, and [SECURITY.md](./SECURITY.md) for our security model and vulnerability reporting policy.

---

## License

Since **v1.12.13**, this project is licensed under the **[Academic Free License 3.0](./LICENSE) (AFL-3.0)**.
- Extensions built against the public `.qqbot-extensions/` contract without modifying the core package are **not** derivative works and may use any license (including MIT, Apache-2.0, GPL/AGPL) — see [`LICENSE-ADDENDUM.md`](./LICENSE-ADDENDUM.md).
- Versions up to **v1.12.12** remain available under MIT. Third-party notices are listed in [`NOTICE`](./NOTICE).
