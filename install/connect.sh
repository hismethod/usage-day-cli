#!/bin/sh
# Usage.day: connect this computer to your account. This is everything it does:
#
#   1. Downloads one file, the CLI: ~/.ai-usage-widget/bin/ai-usage.mjs (mode 0600)
#      Source: https://github.com/hismethod/usage-day-cli/tree/main/packages/cli
#      Where there is no Node.js 24.14 or newer, it first gets the official Node.js 24.16.0
#      from nodejs.org (the node program only, checked against nodejs.org's SHA-256) into
#      ~/.ai-usage-widget/node. Nothing is installed elsewhere and no administrator is needed.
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
#   If it has to stop first (Node.js does not run here, a download fails, or Node cannot reach
#   the site), it tells the site which, in one word, so the connect screen can say what to do next.
#
# Never sent: email, prompts, code, file contents, sign-in details.
# See what would be sent, without connecting:
#   curl -fsSL https://usage.day/c/XXXX-XXXX | sh -s -- --dry-run
# Remove: press Remove on the dashboard (this computer cleans itself up on its next sync), or
#   ~/.ai-usage-widget/node/node ~/.ai-usage-widget/bin/ai-usage.mjs disconnect
#   (or node ~/.ai-usage-widget/bin/ai-usage.mjs disconnect, where it used this computer's Node.js)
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

# Node.js: this computer's own when it follows the system's certificates and proxy, else the official one.
NODE=node
if ! command -v node >/dev/null 2>&1 || [ "$(node -p "typeof require('http').setGlobalProxyFromEnv" 2>/dev/null)" != function ]; then
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) KIND=darwin-arm64 SUM=39189dab4eeb15706c424af0ac08a3044c9e48f7db12a7d77f6b7aafc7dd5df6 ;;
    Darwin-x86_64) KIND=darwin-x64 SUM=298b4c7b3cb80765c8703e42b90324a4ece3b6634947b89e769c3c980ab55185 ;;
    Linux-x86_64) KIND=linux-x64 SUM=2faf6a387e9b62b888e21c54f01249fb27537ffecf1842f29f4c919d0a59a0ff ;;
    Linux-aarch64 | Linux-arm64) KIND=linux-arm64 SUM=589f5b6dd4fcfee4dfda73013903c966abaa8abd93dbc9d436544e472b4f0e74 ;;
    *) KIND='' SUM='' ;;
  esac
  NODE="$DIR/node/node"
  if [ -n "$KIND" ] && [ "$("$NODE" -v 2>/dev/null || true)" != v24.16.0 ]; then
    if [ "$KO" = 1 ]; then printf '%s\n' '연결에 필요한 Node.js를 nodejs.org에서 받고 있어요. 처음 한 번만 받아요.' >&2; else printf '%s\n' 'Getting Node.js from nodejs.org (first time only)...' >&2; fi
    mkdir -p "$DIR/node"
    chmod 700 "$DIR"
    TGZ="$DIR/node/node.tar.gz.download"
    if ! curl -fsSL "https://nodejs.org/dist/v24.16.0/node-v24.16.0-$KIND.tar.gz" -o "$TGZ" ||
      [ "$( (sha256sum "$TGZ" 2>/dev/null || shasum -a 256 "$TGZ") | cut -d ' ' -f 1)" != "$SUM" ] ||
      ! tar -xzf "$TGZ" -C "$DIR/node" --strip-components=2 "node-v24.16.0-$KIND/bin/node"; then
      rm -f "$TGZ"
      if [ "$KO" = 1 ]; then stop download '파일을 내려받지 못했어요. 인터넷 연결을 확인하고 usage.day 화면의 명령을 다시 붙여 넣어 주세요.'; else stop download "Couldn't download what it needs. Check your connection, then paste the command from usage.day again."; fi
    fi
    rm -f "$TGZ"
  fi
  if ! "$NODE" -v >/dev/null 2>&1; then
    if [ "$KO" = 1 ]; then stop node 'Usage.day를 연결하려면 Node.js 22 이상이 필요해요.' '설치: https://nodejs.org' '설치한 뒤 usage.day 화면의 명령을 다시 붙여 넣어 주세요.'; else stop node "Usage.day needs Node.js 22 or newer to connect." "Install it: https://nodejs.org" "Then paste the command from usage.day again."; fi
  fi
fi

if [ "${1:-}" = "--dry-run" ]; then
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  curl -fsSL "$SITE/connect/ai-usage.mjs" -o "$TMP/ai-usage.mjs"
  "$NODE" "$TMP/ai-usage.mjs" collect --dry-run --json
  exit 0
fi

mkdir -p "$DIR/bin"
chmod 700 "$DIR"
curl -fsSL "$SITE/connect/ai-usage.mjs" -o "$DIR/bin/ai-usage.mjs.download" || {
  if [ "$KO" = 1 ]; then stop download '파일을 내려받지 못했어요. 인터넷 연결을 확인하고 usage.day 화면의 명령을 다시 붙여 넣어 주세요.'; else stop download "Couldn't download what it needs. Check your connection, then paste the command from usage.day again."; fi
}
chmod 600 "$DIR/bin/ai-usage.mjs.download"
mv "$DIR/bin/ai-usage.mjs.download" "$DIR/bin/ai-usage.mjs"
# Not exec: the shell itself ends with exit 0 once the CLI is done. stdin is not the curl pipe.
STATUS=0
"$NODE" "$DIR/bin/ai-usage.mjs" connect --server "$SITE" --code "$CODE" "$@" </dev/null || STATUS=$?
# 3: Node could not reach the site though curl did (a company network); the CLI said why.
if [ "$STATUS" = 3 ]; then curl -fsS -m 5 -X POST "$SITE/v1/connect/stopped?code=$CODE&reason=network" >/dev/null 2>&1 || true; fi
exit 0
