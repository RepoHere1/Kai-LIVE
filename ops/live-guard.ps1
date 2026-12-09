# LIVE GUARD (2026-12-07) - self-contained supervisor for the REAL-MONEY book.
# Why this exists: the old fleet watchdog lived in Kai-Mirror\ops, and that folder is being recycled.
# LIVE must not be left unsupervised, so this script depends on NOTHING outside Kai-LIVE.
# Behaviour, deliberately conservative for real money:
#   * port 8788 refused AND nothing booting  -> start LIVE (boot-live.ps1), 5 minute cooldown
#   * a node with the LIVE heap cap exists but the port is not bound -> BOOTING, do nothing
#   * never kills anything, never touches state, never places orders
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File live-guard.ps1
$ErrorActionPreference = 'SilentlyContinue'
$Log = Join-Path $PSScriptRoot 'live-guard.log'
# BOOT TARGET (fixed 2026-12-09). This was hardcoded to 'C:\Users\darri\kai-setup\boot-live.ps1' -
# a path from a DIFFERENT machine (user `darri`, not `Device`). It does not exist on this box, so the
# guard's Start-Process always failed silently and the guard could never restart the book: after a
# reboot the server stayed down and nothing brought it back. Now it boots the launcher that lives in
# THIS repo, so the guard is portable and a reboot is survivable.
$Boot = Join-Path (Split-Path $PSScriptRoot -Parent) 'start-live.ps1'
$lastStart = [datetime]::MinValue

# SINGLE INSTANCE (2026-12-07). Two guards (the manual one and the scheduled-task copy) each hold
# their own cooldown state, so both could fire a boot and produce two live engines on one account.
# This exclusive handle is held for the life of the process; a second instance fails to open it and
# exits. It also means the scheduled task is harmless while a guard is already running.
try {
  $script:Lock = [IO.File]::Open((Join-Path $PSScriptRoot 'live-guard.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
} catch {
  exit 0
}

function Say($m) {
  $line = ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + ' ' + $m)
  Add-Content -Path $Log -Value $line
}

Say 'live-guard started (Kai-LIVE only; independent of Kai-Mirror)'
while ($true) {
  try {
    $listening = $false
    try {
      $c = New-Object System.Net.Sockets.TcpClient
      $iar = $c.BeginConnect('127.0.0.1', 8788, $null, $null)
      $listening = $iar.AsyncWaitHandle.WaitOne(1500) -and $c.Connected
      $c.Close()
    } catch { $listening = $false }

    if ($listening) { $lastStart = [datetime]::MinValue }
    else {
      # BOOTING check: a LIVE node (heap cap 1024) that has not bound the port yet is starting up.
      # 2026-12-07 DOUBLE-BOOT FIX: the node process only appears SECONDS after the launcher is
      # started, so this guard and a manual boot raced and produced TWO live engines on one account
      # (two DB writers, two order placers, SQLITE_BUSY). A running launcher now counts as booting,
      # and a launch lock keeps the guard from firing while a boot is still in progress.
      $bootPs = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
        Where-Object { $_.CommandLine -match 'boot-live\.ps1|start-live\.ps1' }).Count -gt 0
      $booting = $bootPs -or (@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.CommandLine -match 'max-old-space-size=1024' -and $_.CommandLine -match 'server\.js' }).Count -gt 0)
      if ($booting) {
        Say 'port 8788 not bound but a LIVE boot is in progress - waiting'
      } else {
        $mins = ((Get-Date) - $lastStart).TotalMinutes
        if ($mins -lt 5) { Say ('port 8788 DOWN - cooldown ' + [int]$mins + 'm, not restarting yet') }
        else {
          Say 'port 8788 DOWN and nothing booting - starting LIVE'
          try { Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $Boot -WindowStyle Hidden }
          catch { Say ('start failed: ' + $_.Exception.Message) }
          $lastStart = Get-Date
        }
      }
    }
  } catch { Say ('guard loop error: ' + $_.Exception.Message) }
  Start-Sleep -Seconds 20
}
