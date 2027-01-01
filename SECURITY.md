# Security Policy

## Supported Versions

Security fixes are maintained on the latest `2.1.x` release line:

| Version | Supported |
| --- | --- |
| `2.1.x` (latest) | ✅ Yes |
| `2.0.x` | ⚠️ Security backports on request for DSH 0.2/0.3 users |
| `< 2.0.0` | ❌ No |

## Reporting a Vulnerability

Please **do not** open a public GitHub Issue for security vulnerabilities, credential leaks, or privilege-escalation bugs.

Instead, report vulnerabilities privately via:
- **GitHub Private Vulnerability Reporting**: use the **Security → Advisories → Report a vulnerability** button on this repository (`zaofan-make/dsh-qqbot`).

Please include:
1. Affected version (`@zaofan/dsh-qqbot` and `dsh` host version) and platform (QQ / Feishu / Telegram).
2. Minimal reproduction steps or proof of concept.
3. Expected vs. actual security impact.

We aim to acknowledge reports within **72 hours** and coordinate a fix before public disclosure.

## Security & Compliance Design

`@zaofan/dsh-qqbot` is designed as a local-first, official-API IM gateway plugin:

- **Official Bot messaging channels**: All QQ, Feishu/Lark, and Telegram messaging integrations use official Bot credentials and documented platform APIs (no reverse-engineered personal-account messaging protocols or automated bulk spam features). The separate legacy `qq_group_admin` web helper is optional and only registered when `groupAdmin.enabled` is enabled with group tools visible; when invoked via `action=login`, it attempts headless login first (completing automatically if a valid local QQ desktop/profile login session is already present, or falling back to QR login) and stores its session cookie only in the local `{dataRoot}/qun-cookie.json`.
- **Credential isolation**: Bot secrets (`appSecret`, tokens) are stored locally in profile configuration files with restrictive permissions (`0o600` on POSIX) or loaded from environment variables, masked in standard settings-read API responses (only the one-time interactive QR onboarding `/bind/poll` completion returns the newly issued `appSecret` to the local browser session so the user can save the account), and never committed to source control or telemetry.
- **Path & media sanitization**: Outbound plain-text and Markdown channels strip/sanitize local `[MEDIA:...]` paths before sending to prevent host path disclosure; file uploads normalize basenames and reject path traversal; history/dock routes enforce root boundary checks.
- **Fail-closed authorization**: Privileged actions (group moderation, recall/mute, remote tool approval, owner commands, and `/im-send-file`) enforce strict sender/role checks and fail closed when role or local verification is unavailable.
- **Extension isolation**: Inbound/outbound extensions bind per-extension attribution (`selfName`, `store`, `kv`, `audit`) and gateway generation tokens to prevent cross-extension state leaks or stale event subscriptions after gateway reloads.
