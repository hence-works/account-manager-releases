# Install am-proxy on Windows, a proxy for Account Manager reachable through a Cloudflare quick tunnel, and start it.
#
#   irm https://raw.githubusercontent.com/hence-works/account-manager-releases/main/proxy/install.ps1 | iex
#
# Windows 10 or 11, as an ordinary user (no administrator). Everything goes into %LOCALAPPDATA%\am-proxy, which is
# added to your PATH for the am-proxy command, plus a scheduled task that starts it, without a window, when you sign
# in and again within five minutes if it ever stops. Running it again updates am-proxy and keeps its user and password.

& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $base = if ($env:AM_PROXY_BASE) { $env:AM_PROXY_BASE } else { 'https://raw.githubusercontent.com/hence-works/account-manager-releases/main/proxy' }
  $amHome = if ($env:AM_PROXY_HOME) { $env:AM_PROXY_HOME } else { Join-Path $env:LOCALAPPDATA 'am-proxy' }
  $taskName = if ($env:AM_PROXY_TASK) { $env:AM_PROXY_TASK } else { 'am-proxy' }
  $nodeMajor = 22
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }

  function Get-File([string]$url, [string]$file) {
    if ($url.StartsWith('file://')) { Copy-Item -LiteralPath ($url.Substring(7)) -Destination $file -Force }
    else { Invoke-WebRequest -Uri $url -OutFile $file -UseBasicParsing -Headers @{ 'User-Agent' = 'am-proxy-installer' } }
  }
  function Get-Sha256([string]$file) { (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() }
  function Expand-Zip([string]$zip, [string]$destination) {
    New-Item -ItemType Directory -Force -Path $destination | Out-Null
    # tar.exe (Windows 10 1803 and later) is far faster than Expand-Archive.
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (Test-Path $tar) { & $tar -xf $zip -C $destination; if ($LASTEXITCODE -ne 0) { throw "Could not unpack $zip" } }
    else { Expand-Archive -LiteralPath $zip -DestinationPath $destination -Force }
  }

  New-Item -ItemType Directory -Force -Path (Join-Path $amHome 'bin') | Out-Null
  $previousHome = $env:AM_PROXY_HOME
  $temp = Join-Path ([IO.Path]::GetTempPath()) ("am-proxy-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $temp | Out-Null
  try {
    # Node.js
    $node = $null
    foreach ($candidate in @((Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source), (Join-Path $amHome 'node\node.exe'))) {
      if (-not $candidate -or -not (Test-Path $candidate)) { continue }
      $major = 0
      try { $major = [int](& $candidate -p "process.versions.node.split('.')[0]") } catch {}
      if ($major -ge 18) { $node = $candidate; break }
    }
    if (-not $node) {
      Write-Host "Downloading Node.js $nodeMajor..."
      $dist = "https://nodejs.org/dist/latest-v$nodeMajor.x"
      Get-File "$dist/SHASUMS256.txt" (Join-Path $temp 'SHASUMS256.txt')
      $line = Get-Content (Join-Path $temp 'SHASUMS256.txt') | Where-Object { $_ -match "  (node-v[\d.]+-win-$arch\.zip)$" } | Select-Object -First 1
      if (-not $line) { throw "No Node.js $nodeMajor build for Windows $arch." }
      $expected, $name = $line -split '\s+'
      $zip = Join-Path $temp $name
      Get-File "$dist/$name" $zip
      if ((Get-Sha256 $zip) -ne $expected) { throw 'The Node.js download did not match its checksum.' }
      Expand-Zip $zip (Join-Path $temp 'node')
      $target = Join-Path $amHome 'node'
      if (Test-Path $target) { Remove-Item -Recurse -Force $target }
      Move-Item (Get-ChildItem (Join-Path $temp 'node') -Directory | Select-Object -First 1).FullName $target
      $node = Join-Path $target 'node.exe'
    }

    # cloudflared
    $cloudflared = Join-Path $amHome 'bin\cloudflared.exe'
    $installed = Get-Command cloudflared.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
    if ($installed -and -not (Test-Path $cloudflared)) {
      $cloudflared = $installed
      Write-Host "Using the installed cloudflared ($cloudflared)."
    } else {
      Write-Host 'Downloading cloudflared...'
      # Cloudflare publishes no Windows ARM build; the x64 one runs there through emulation.
      $asset = 'cloudflared-windows-amd64.exe'
      $release = Invoke-RestMethod -Uri 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest' -Headers @{ 'User-Agent' = 'am-proxy-installer' }
      $sum = ($release.body -split "`n" | Where-Object { $_.Trim().StartsWith("${asset}:") } | Select-Object -First 1)
      if (-not $sum) { throw "cloudflared's release does not list $asset." }
      $expected = $sum.Split(':')[1].Trim().ToLowerInvariant()
      $file = Join-Path $temp $asset
      Get-File "https://github.com/cloudflare/cloudflared/releases/latest/download/$asset" $file
      if ((Get-Sha256 $file) -ne $expected) { throw 'The cloudflared download did not match its checksum.' }
      # A running am-proxy holds the old copy open; stop it before replacing it.
      $script = Join-Path $amHome 'am-proxy.mjs'
      if ((Test-Path $script) -and (Test-Path $cloudflared)) { & $node $script stop | Out-Null }
      Move-Item -Force $file $cloudflared
    }

    # am-proxy
    Write-Host 'Downloading am-proxy...'
    $download = Join-Path $temp 'am-proxy.mjs'
    Get-File "$base/am-proxy.mjs" $download
    & $node --check $download 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'The am-proxy download is damaged.' }
    $script = Join-Path $amHome 'am-proxy.mjs'
    $env:AM_PROXY_HOME = $amHome
    $wasRunning = $false
    if (Test-Path $script) {
      & $node $script status *> $null
      $wasRunning = $LASTEXITCODE -eq 0
    }
    Move-Item -Force $download $script
    & $node $script _set cloudflared $cloudflared
    & $node $script _set autostartTask $taskName

    # The am-proxy command, and its folder on the PATH.
    $wrapper = Join-Path $amHome 'am-proxy.cmd'
    Set-Content -LiteralPath $wrapper -Encoding ASCII -Value "@echo off`r`nset `"AM_PROXY_HOME=$amHome`"`r`n`"$node`" `"$script`" %*"
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if (-not (($userPath -split ';') | Where-Object { $_.TrimEnd('\') -eq $amHome.TrimEnd('\') })) {
      [Environment]::SetEnvironmentVariable('Path', ((@($userPath -split ';') + $amHome) | Where-Object { $_ }) -join ';', 'User')
    }
    if (-not (($env:Path -split ';') | Where-Object { $_.TrimEnd('\') -eq $amHome.TrimEnd('\') })) { $env:Path = "$env:Path;$amHome" }

    # Autostart: at sign-in, and again within five minutes if it ever stops
    # conhost --headless runs it without a console window.
    $command = "--headless cmd.exe /d /c `"`"$wrapper`" start --quiet`""
    try {
      $action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\conhost.exe') -Argument $command
      $triggers = @(
        (New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"),
        (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5))
      )
      $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew
      Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Settings $settings -Description 'Starts am-proxy, the proxy for Account Manager.' -Force | Out-Null
    } catch {
      # Some computers let only administrators add sign-in tasks; the Run key starts it at sign-in instead.
      Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name $taskName -Value "`"$(Join-Path $env:SystemRoot 'System32\conhost.exe')`" $command"
      Write-Host 'am-proxy will start when you sign in (a scheduled task could not be added, so it is not restarted if it stops).'
    }

    if ($wasRunning) {
      Write-Host 'Restarting am-proxy with the new version (its link changes)...'
      & $node $script restart
    } else {
      & $node $script start
    }
    Write-Host ''
    Write-Host 'Open a new terminal to run am-proxy by name (for example: am-proxy status).'
  } finally {
    Remove-Item -Recurse -Force $temp -ErrorAction SilentlyContinue
    $env:AM_PROXY_HOME = $previousHome
  }
}
