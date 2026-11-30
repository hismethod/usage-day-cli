# Usage.day CLI

This is the code that runs on your computer when you connect it to [Usage.day](https://usage.day) with
`curl -fsSL https://usage.day/c/<code> | sh` (or `irm https://usage.day/c/<code>.ps1 | iex` on Windows).
It reads your AI tools' usage locally and sends numbers only.

**Source available, not open source.** It is published so you can read and audit what runs on your
computer; it is not licensed for reuse (see [License](#license)).

It is copied from Usage.day's private repository at each deploy. Each commit here is one deploy,
and its message names the CLI version. The server, web, app and admin code are not here.

| Folder | What it is |
|---|---|
| [`install/`](install) | The install scripts, exactly as the site serves them, with `XXXX-XXXX` in place of your one-time code |
| [`packages/cli`](packages/cli) | The CLI: connect, collect, background sync, self-update, disconnect |
| [`packages/collectors-local`](packages/collectors-local) | What reads each tool's logs and limits |
| [`packages/core`](packages/core) | Shared types, validation and the check that refuses anything secret-shaped |

## What it reads

All on your computer:

- **Token counts** from the logs your tools already write: Claude Code (`~/.claude/projects`),
  Codex (`~/.codex/sessions`), Gemini CLI and Antigravity (`~/.gemini`), OpenCode
  (`~/.local/share/opencode/storage`) and Cline or Roo Code (your editor's `globalStorage`).
  Only the lines that carry token counts are used; prompts and tool output are skipped.
- **Limits** with the login each tool already has on this computer: Claude Code's token goes only to
  `api.anthropic.com/api/oauth/usage`, Codex's only to `chatgpt.com/backend-api/wham/usage`
  ([`native-limits.ts`](packages/collectors-local/src/native-limits.ts)). The token is never written,
  printed or sent to Usage.day. If Orca is installed, its other signed-in accounts through `orca account list --json`.

## What it sends

Numbers only, to `https://usage.day/v1/ingest` with this computer's own write-only token:
hourly token totals per tool and model (with an API-price estimate), limit percentages and reset times,
plan name, a short hash for each account (so one account read on two computers lands on one card), a device
id hashed from the host name, and this computer's name (only you see it).

Never: prompts, code, file contents, email addresses, account ids or sign-in tokens.
Every payload is checked against [`IngestPayloadSchema`](packages/core/src/schemas.ts) and
[`privacy.ts`](packages/core/src/privacy.ts) before it leaves, and the server checks it again.

See exactly what would be sent, without connecting or installing anything:

```sh
curl -fsSL https://usage.day/c/<code> | sh -s -- --dry-run
```

## What the install script does

[`install/connect.sh`](install/connect.sh) (macOS, Linux, WSL, Git Bash) and
[`install/connect.ps1`](install/connect.ps1) (Windows PowerShell). No sudo or administrator.

1. Downloads one file, the CLI, to `~/.ai-usage-widget/bin/ai-usage.mjs`.
2. Trades the one-time code (10 minutes, single use) for this computer's write-only token, kept in
   `~/.ai-usage-widget/cli-config.json` (mode 0600).
3. Adds one background job: a LaunchAgent on macOS, a systemd user service (or one tagged crontab line) on
   Linux and WSL, a Task Scheduler task of your own on Windows.
4. Sends once, prints what it found, and returns to the prompt.

## Remove

Press Remove on the dashboard (the computer cleans itself up on its next sync), or run:

```sh
node ~/.ai-usage-widget/bin/ai-usage.mjs disconnect
```

This revokes the token, removes the background job and deletes the CLI and its settings.

## Check it yourself

**Read the file you run.** `https://usage.day/connect/ai-usage.mjs` is this code bundled with esbuild,
not minified.

**Build it and compare.** Needs Node.js 22 and pnpm 9.

```sh
git clone https://github.com/hismethod/usage-day-cli && cd usage-day-cli
curl -fsSO https://usage.day/connect/manifest.json
pnpm install --frozen-lockfile
AI_USAGE_CLI_VERSION=$(node -p "require('./manifest.json').version") pnpm build
shasum -a 256 packages/web/public/connect/ai-usage.mjs   # equals "sha256" in manifest.json
```

**Check the update signature.** A connected computer updates its CLI only when `manifest.json` is signed
by the release key (Ed25519, kept offline) and the new file matches its size and sha256. The public key is
`UPDATE_PUBLIC_KEY` in [`update.ts`](packages/cli/src/update.ts). To check the live manifest:

```sh
curl -fsSO https://usage.day/connect/manifest.json -O https://usage.day/connect/manifest.sig
node -e '
const fs = require("fs"), crypto = require("crypto");
const key = fs.readFileSync("packages/cli/src/update.ts", "utf8").match(/-----BEGIN PUBLIC KEY-----[^`]+?-----END PUBLIC KEY-----/)[0];
console.log(crypto.verify(null, fs.readFileSync("manifest.json"), key, Buffer.from(fs.readFileSync("manifest.sig", "utf8"), "base64")));'
```

It prints `true`.

## License

All rights reserved. You may read and audit this code, and run the official installer from
https://usage.day. No license is granted to use, copy, modify or distribute it. See [LICENSE](LICENSE).

Pull requests are not accepted. Issues are welcome: questions about what it reads or sends, or a bug you found.
