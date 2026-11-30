#!/bin/sh
# Usage.day: connect this computer to your account. This is everything it does:
#
#   1. Downloads one file, the CLI: ~/.ai-usage-widget/bin/ai-usage.mjs (mode 0600)
#      Source: https://github.com/hismethod/usage-day-cli/tree/main/packages/cli
#   2. Trades the one-time code XXXX-XXXX (10 minutes, single use) for this computer's own
#      write-only token, kept in ~/.ai-usage-widget/cli-config.json (mode 0600).
#   3. Auto-detects the AI tools installed here (Claude Code, Codex, Gemini, Antigravity, OpenCode,
#      Cline; Orca too, optional, for its other signed-in accounts) and adds one background job
#      that sends their remaining limits and token counts, numbers only, as the tools write their logs.
#      It also sends this computer's name, so you can tell your computers apart; only you see it.
#      Limits are read with each CLI's own login; the login never leaves this computer.
#      macOS: ~/Library/LaunchAgents/com.ai-usage-widget.sync.plist
#      Linux/WSL: ~/.config/systemd/user/ai-usage-sync.service, or one crontab line tagged
#      "# ai-usage-widget-sync" where systemd --user is unavailable.
#      Windows (Git Bash): a Task Scheduler task of your own, "ai-usage-widget-sync-<user name>".
#   4. Sends once right away (at most 20 seconds; longer, the background job finishes it), prints
#      what it found and sent, and returns to the prompt. The terminal can be closed after that:
#      nothing keeps running in it.
#   If it has to stop first (no Node.js 22 or newer, or the download fails), it tells the site
#   which, in one word, so the connect screen can say what to do next.
#
# Never sent: email, prompts, code, file contents, sign-in details.
# See what would be sent, without connecting:
#   curl -fsSL https://usage.day/c/XXXX-XXXX | sh -s -- --dry-run
# Remove: press Remove on the dashboard (this computer cleans itself up on its next sync), or
#   node ~/.ai-usage-widget/bin/ai-usage.mjs disconnect
set -eu
SITE='https://usage.day'
CODE='XXXX-XXXX'
DIR="$HOME/.ai-usage-widget"

# The lines below speak the terminal's language: Korean when its locale is, English otherwise.
case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in ko*) KO=1 ;; *) KO=0 ;; esac

# Stops with a reason: the one word to the site, the advice here.
stop() {
  curl -fsS -m 5 -X POST "$SITE/v1/connect/stopped?code=$CODE&reason=$1" >/dev/null 2>&1 || true
  shift
  printf '%s\n' "$@" >&2
  exit 1
}

if ! command -v node >/dev/null 2>&1; then
  if [ "$KO" = 1 ]; then stop node 'Usage.day를 연결하려면 Node.js 22 이상이 필요해요.' '설치: https://nodejs.org' '설치한 뒤 usage.day 화면의 명령을 다시 붙여 넣어 주세요.'; else stop node "Usage.day needs Node.js 22 or newer to connect." "Install it: https://nodejs.org" "Then paste the command from usage.day again."; fi
fi
if [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  if [ "$KO" = 1 ]; then stop node-old 'Usage.day를 연결하려면 Node.js 22 이상이 필요해요. 이 PC의 Node.js는 더 낮은 버전이에요.' '설치: https://nodejs.org' '설치한 뒤 usage.day 화면의 명령을 다시 붙여 넣어 주세요.'; else stop node-old "Usage.day needs Node.js 22 or newer to connect. This computer has $(node -v)." "Install it: https://nodejs.org" "Then paste the command from usage.day again."; fi
fi

if [ "${1:-}" = "--dry-run" ]; then
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  curl -fsSL "$SITE/connect/ai-usage.mjs" -o "$TMP/ai-usage.mjs"
  node "$TMP/ai-usage.mjs" collect --dry-run --json
  exit 0
fi

mkdir -p "$DIR/bin"
chmod 700 "$DIR"
curl -fsSL "$SITE/connect/ai-usage.mjs" -o "$DIR/bin/ai-usage.mjs.download" || {
  if [ "$KO" = 1 ]; then stop download '파일을 내려받지 못했어요. 인터넷 연결을 확인하고 usage.day 화면의 명령을 다시 붙여 넣어 주세요.'; else stop download "Couldn't download the CLI. Check your connection, then paste the command from usage.day again."; fi
}
chmod 600 "$DIR/bin/ai-usage.mjs.download"
mv "$DIR/bin/ai-usage.mjs.download" "$DIR/bin/ai-usage.mjs"
# Not exec: the shell itself ends with exit 0 once the CLI is done. stdin is not the curl pipe.
node "$DIR/bin/ai-usage.mjs" connect --server "$SITE" --code "$CODE" "$@" </dev/null
exit 0
