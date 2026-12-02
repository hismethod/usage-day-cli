# Usage.day: connect this Windows computer to your account. This is everything it does:
#
#   1. Downloads one file, the CLI: %USERPROFILE%\.ai-usage-widget\bin\ai-usage.mjs
#      Source: https://github.com/hismethod/usage-day-cli/tree/main/packages/cli
#      Where there is no Node.js 24.14 or newer, it first gets the official Node.js 24.16.0
#      from nodejs.org (node.exe only, checked against nodejs.org's SHA-256) into
#      %USERPROFILE%\.ai-usage-widget\node. Nothing is installed elsewhere and no administrator is needed.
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
#   If it has to stop first (Node.js does not run here, a download fails, or Node cannot reach
#   the site), it tells the site which, in one word, so the connect screen can say what to do next.
#
# Never sent: email, prompts, code, file contents, sign-in details.
# See what would be sent, without connecting:
#   irm https://usage.day/c/XXXX-XXXX.ps1?dry-run | iex
# Remove: press Remove on the dashboard (this computer cleans itself up on its next sync), or
#   & "$HOME\.ai-usage-widget\node\node.exe" "$HOME\.ai-usage-widget\bin\ai-usage.mjs" disconnect
#   (or node "$HOME\.ai-usage-widget\bin\ai-usage.mjs" disconnect, where it used this computer's Node.js)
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

  # Node.js: this computer's own when it follows the system's certificates and proxy, else the official one.
  $Node = 'node'
  $Usable = $false
  if (Get-Command node -ErrorAction SilentlyContinue) {
    try { $Usable = (& node -p "typeof require('http').setGlobalProxyFromEnv") -eq 'function' } catch {}
  }
  if (-not $Usable) {
    $Arch = "$env:PROCESSOR_ARCHITECTURE"
    try { $Arch = "$([Runtime.InteropServices.RuntimeInformation]::OSArchitecture)" } catch {}
    $Kind = if ($Arch -match 'arm') { 'win-arm64' } else { 'win-x64' }
    $Sum = @{ 'win-x64' = 'edaca9bd58ec8e92037dac4e877d52f6b8f430b81c18b57e264b4e2fb111cd56'; 'win-arm64' = '14834611d4c6b3c06054e7007732b90474c16e0b32f395e05b55a571ef71c6d2' }[$Kind]
    $NodeDir = Join-Path $HOME '.ai-usage-widget\node'
    $Node = Join-Path $NodeDir 'node.exe'
    $Have = $false
    try { $Have = (Test-Path $Node) -and ((& $Node -v) -eq 'v24.16.0') } catch {}
    if (-not $Have) {
      if ($Ko) { Write-Host ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('7Jew6rKw7JeQIO2VhOyalO2VnCBOb2RlLmpz66W8IG5vZGVqcy5vcmfsl5DshJwg67Cb6rOgIOyeiOyWtOyalC4g7LKY7J2MIO2VnCDrsojrp4wg67Cb7JWE7JqULg=='))) } else { Write-Host 'Getting Node.js from nodejs.org (first time only)...' }
      $Zip = Join-Path ([IO.Path]::GetTempPath()) "ai-usage-node-$PID.zip"
      try {
        Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v24.16.0/node-v24.16.0-$Kind.zip" -OutFile $Zip
        if ((Get-FileHash -Algorithm SHA256 $Zip).Hash -ne $Sum) { throw 'checksum' }
        New-Item -ItemType Directory -Force -Path $NodeDir | Out-Null
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $Archive = [IO.Compression.ZipFile]::OpenRead($Zip)
        try {
          [IO.Compression.ZipFileExtensions]::ExtractToFile($Archive.GetEntry("node-v24.16.0-$Kind/node.exe"), $Node, $true)
        } finally {
          $Archive.Dispose()
        }
      } catch {
        if ($Ko) { & $Stop 'download' ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('7YyM7J287J2EIOuCtOugpOuwm+yngCDrqrvtlojslrTsmpQuIOyduO2EsOuEtyDsl7DqsrDsnYQg7ZmV7J247ZWY6rOgIHVzYWdlLmRheSDtmZTrqbTsnZgg66qF66C57J2EIOuLpOyLnCDrtpnsl6wg64Sj7Ja0IOyjvOyEuOyalC4='))) } else { & $Stop 'download' "Couldn't download what it needs. Check your connection, then paste the command from usage.day again." }
        return
      } finally {
        Remove-Item -Force -ErrorAction SilentlyContinue $Zip
      }
    }
    $Runs = $false
    try { $Runs = (& $Node -v) -eq 'v24.16.0' } catch {}
    if (-not $Runs) {
      if ($Ko) { & $Stop 'node' ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('VXNhZ2UuZGF566W8IOyXsOqysO2VmOugpOuptCBOb2RlLmpzIDIyIOydtOyDgeydtCDtlYTsmpTtlbTsmpQuCuyEpOy5mDogaHR0cHM6Ly9ub2RlanMub3JnCuyEpOy5mO2VnCDrkqQgdXNhZ2UuZGF5IO2ZlOuptOydmCDrqoXroLnsnYQg64uk7IucIOu2meyXrCDrhKPslrQg7KO87IS47JqULg=='))) } else { & $Stop 'node' "Usage.day needs Node.js 22 or newer to connect." "Install it: https://nodejs.org (or: winget install OpenJS.NodeJS.LTS)" "Then paste the command from usage.day again." }
      return
    }
  }

  if ($DryRun) {
    $Tmp = Join-Path ([IO.Path]::GetTempPath()) "ai-usage-$PID.mjs"
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$Site/connect/ai-usage.mjs" -OutFile $Tmp
      & $Node $Tmp collect --dry-run --json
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
  & $Node $Cli connect --server $Site --code $Code
  # 3: Node could not reach the site though PowerShell did (a company network); the CLI said why.
  if ($LASTEXITCODE -eq 3) { & $Stop 'network' }
}
