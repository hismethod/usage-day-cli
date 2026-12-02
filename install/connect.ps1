# Usage.day: connect this Windows computer to your account. This is everything it does:
#
#   1. Downloads one file, the CLI: %USERPROFILE%\.ai-usage-widget\bin\ai-usage.mjs
#      Source: https://github.com/hismethod/usage-day-cli/tree/main/packages/cli
#   2. Trades the one-time code XXXX-XXXX (10 minutes, single use) for this computer's own
#      write-only token, kept in %USERPROFILE%\.ai-usage-widget\cli-config.json.
#   3. Auto-detects the AI tools installed here (Claude Code, Codex, Gemini, Antigravity, OpenCode,
#      Cline; Orca too, optional, for its other signed-in accounts) and adds one background job
#      that sends their remaining limits and token counts, numbers only, as the tools write their logs:
#      a Task Scheduler task of your own, "ai-usage-widget-sync-<your user name>" (no administrator,
#      no window). It also sends this computer's name, so you can tell your computers apart; only
#      you see it.
#      Limits are read with each CLI's own login; the login never leaves this computer.
#   4. Sends once right away (at most 20 seconds; longer, the background job finishes it), prints
#      what it found and sent, and returns to the prompt. The window can be closed after that:
#      nothing keeps running in it.
#   If it has to stop first (no Node.js 22 or newer, or the download fails), it tells the site
#   which, in one word, so the connect screen can say what to do next.
#
# Never sent: email, prompts, code, file contents, sign-in details.
# See what would be sent, without connecting:
#   irm https://usage.day/c/XXXX-XXXX.ps1?dry-run | iex
# Remove: press Remove on the dashboard (this computer cleans itself up on its next sync), or
#   node "$HOME\.ai-usage-widget\bin\ai-usage.mjs" disconnect
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $Site = 'https://usage.day'
  $Code = 'XXXX-XXXX'
  $DryRun = $false
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  # The lines below speak Windows' language: Korean when it is, English otherwise.
  $Ko = (((Get-UICulture).Name -like 'ko*') -or ((Get-Culture).Name -like 'ko*'))
  # Stops with a reason: the one word to the site, the advice here (Korean is kept as UTF-8 base64).
  $Stop = {
    param($Reason)
    try { Invoke-RestMethod -Method Post -Uri "$Site/v1/connect/stopped?code=$Code&reason=$Reason" -TimeoutSec 5 | Out-Null } catch {}
    foreach ($Line in $args) { Write-Host $Line -ForegroundColor Red }
  }

  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    if ($Ko) { & $Stop 'node' ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('VXNhZ2UuZGF566W8IOyXsOqysO2VmOugpOuptCBOb2RlLmpzIDIyIOydtOyDgeydtCDtlYTsmpTtlbTsmpQuCuyEpOy5mDogaHR0cHM6Ly9ub2RlanMub3JnCuyEpOy5mO2VnCDrkqQgdXNhZ2UuZGF5IO2ZlOuptOydmCDrqoXroLnsnYQg64uk7IucIOu2meyXrCDrhKPslrQg7KO87IS47JqULg=='))) } else { & $Stop 'node' "Usage.day needs Node.js 22 or newer to connect." "Install it: https://nodejs.org (or: winget install OpenJS.NodeJS.LTS)" "Then paste the command from usage.day again." }
    return
  }
  $Major = [int](node -p "process.versions.node.split('.')[0]")
  if ($Major -lt 22) {
    if ($Ko) { & $Stop 'node-old' ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('VXNhZ2UuZGF566W8IOyXsOqysO2VmOugpOuptCBOb2RlLmpzIDIyIOydtOyDgeydtCDtlYTsmpTtlbTsmpQuIOydtCBQQ+ydmCBOb2RlLmpz64qUIOuNlCDrgq7snYAg67KE7KCE7J207JeQ7JqULgrshKTsuZg6IGh0dHBzOi8vbm9kZWpzLm9yZwrshKTsuZjtlZwg65KkIHVzYWdlLmRheSDtmZTrqbTsnZgg66qF66C57J2EIOuLpOyLnCDrtpnsl6wg64Sj7Ja0IOyjvOyEuOyalC4='))) } else { & $Stop 'node-old' "Usage.day needs Node.js 22 or newer to connect. This computer has $(node -v)." "Install it: https://nodejs.org (or: winget install OpenJS.NodeJS.LTS)" "Then paste the command from usage.day again." }
    return
  }

  if ($DryRun) {
    $Tmp = Join-Path ([IO.Path]::GetTempPath()) "ai-usage-$PID.mjs"
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$Site/connect/ai-usage.mjs" -OutFile $Tmp
      node $Tmp collect --dry-run --json
    } finally {
      Remove-Item -Force -ErrorAction SilentlyContinue $Tmp
    }
    return
  }

  $Bin = Join-Path $HOME '.ai-usage-widget\bin'
  New-Item -ItemType Directory -Force -Path $Bin | Out-Null
  $Cli = Join-Path $Bin 'ai-usage.mjs'
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$Site/connect/ai-usage.mjs" -OutFile "$Cli.download"
  } catch {
    if ($Ko) { & $Stop 'download' ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('7YyM7J287J2EIOuCtOugpOuwm+yngCDrqrvtlojslrTsmpQuIOyduO2EsOuEtyDsl7DqsrDsnYQg7ZmV7J247ZWY6rOgIHVzYWdlLmRheSDtmZTrqbTsnZgg66qF66C57J2EIOuLpOyLnCDrtpnsl6wg64Sj7Ja0IOyjvOyEuOyalC4='))) } else { & $Stop 'download' "Couldn't download what it needs. Check your connection, then paste the command from usage.day again." }
    return
  }
  Move-Item -Force "$Cli.download" $Cli
  node $Cli connect --server $Site --code $Code
}
