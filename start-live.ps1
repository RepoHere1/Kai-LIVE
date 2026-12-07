# Kai-LIVE Server - Persistent Background Launcher (portable: repo = script dir)
$repo = $PSScriptRoot
$serverPath = Join-Path $repo 'server.js'
$outLog = Join-Path $repo 'server-out.log'
$errLog = Join-Path $repo 'server-err.log'
$port = 8788

# SIGNED-READ PACING (2026-12-03, operator: "quiet the live key").
# The pacer defaulted to 200 tps x 0.25 safety = 50 req/s against a key whose AUTHENTICATED
# limit is far lower, and the result was measurable: ~5 failed /portfolio/balance reads every
# 10 minutes, each one a real order that could not be sized (the book is fail-closed on cash -
# an unanchored ledger places nothing). The market cache already serves one entry per series,
# so 40 tps x 0.25 = 10 req/s is still more than the engine consumes. This is about keeping
# the SIGNED endpoints reachable, not about slowing trading down.
# FAIR SHARE OF A MEASURED BUDGET (2026-12-04). The account refills ~17.6 read tokens/s
# (proved by this key's own 429 headers: x-ratelimit-cost=50, x-ratelimit-reset=2.84), and
# BOTH books draw on it. DRY was pacing at 15 t/s and LIVE's /portfolio/balance read came
# back HTTP 429 with the cash twelve minutes stale - the paper book was starving the book
# that spends real money. 32 x 0.25 = 8 t/s here and 8 t/s for DRY = 16 of ~17.6, so LIVE
# always has room to read its own balance. BUCKET 240 keeps the cap at 60 tokens, which is
# one whole 50-token ladder read - a smaller bucket can never issue one at all.
# FAIR SHARE OF A MEASURED BUDGET (2026-12-04). The account refills ~17.6 read tokens/s
# (proved by this key's own 429 headers: x-ratelimit-cost=50, x-ratelimit-reset=2.84), and
# BOTH books draw on it. DRY was pacing at 15 t/s and LIVE's /portfolio/balance read came
# back HTTP 429 with the cash twelve minutes stale - the paper book was starving the book
# that spends real money.
# LIVE-FIRST SPLIT (2026-12-05, operator: "a serious favouritism given to LIVE so tokens spend
# better there"). The real-money book now takes 48 x 0.25 = 12 t/s and the PAPER book is throttled
# to 12 x 0.25 = 3 t/s. LIVE outranks DRY 4:1; DRY still scans (a 50-token ladder read every ~17s
# is plenty for a 15-minute market), but it can no longer queue ahead of money. If a third client
# (another machine) is on the account, LIVE's share is what protects its balance reads.
# REVERTED 2026-12-06: 64 was measured and REJECTED. It produced zero extra lane entries (entries
# stayed at 64) and re-broke LIVE's /portfolio/balance read with persistent 429s, which fail-closes
# the book. Our pacer rate does NOT set the ceiling here - Kalshi's signed bucket (10 tokens, 1s
# reset) does, and emitting faster only collides with it. Speed now comes from the 120s market-list
# TTL and the 0.15-0.80 price band, both of which raise entries per token spent instead of tokens.
# FULL API BUDGET (2026-12-07, operator: "the LIVE server can have uninhibited use of the APIs").
# DRY is parked, so LIVE no longer shares the account with the paper book. Two changes, both capacity
# not strategy:
#   TPS 48 -> 60 : refill 12 t/s -> 15 t/s (safety 0.25). DRY's 12 t/s share is gone, so this keeps
#                  the account aggregate where it was while giving all of it to the book that trades.
#   BUCKET 240 -> 480 : cap 60 -> 120 tokens. THE REAL CONSTRAINT: a filtered /markets read costs 50
#                  tokens, so a 60-token cap held exactly ONE ladder read at a time - every second
#                  read waited for a refill. 120 lets two deep reads be in flight and stops the
#                  ladder lanes from serialising behind each other.
$env:KAI_KALSHI_TPS = '60'
$env:KAI_KALSHI_BUCKET = '480'

# Kill any existing node on this port
# ONLY THE LISTENER (2026-11-30). The filter used to be `Select-String ":$port "`, which matches EVERY
# line containing that port - including ESTABLISHED connections owned by OTHER processes - so a restart
# killed whatever merely held a socket open to the dashboard (one DRY restart took five PIDs: the
# server plus browser tabs and any tape/client connected to it). Proven on the Mirror: after this
# change a restart kills exactly one PID. Matching LISTENING keeps the owner of the port and nothing else.
$existing = netstat -ano | Select-String ":$port " | Select-String 'LISTENING'
if ($existing) {
    $foundPids = $existing | ForEach-Object { ($_ -split '\s+')[-1] } | Sort-Object -Unique
    foreach ($foundPid in $foundPids) {
        if ($foundPid -ne '0') { taskkill /F /PID $foundPid 2>$null }
    }
    Start-Sleep 1
}
# PORT-FREE GUARD (2026-12-06). This launch "succeeded" repeatedly today while the old process kept
# serving, because the parent command was killed before kill+start finished: a 6-hour-stale build
# answered on 8788 and every fix looked inert. Never start a doomed instance.
$stillListening = netstat -ano | Select-String ":$port " | Select-String 'LISTENING'
if ($stillListening) {
    Write-Host "REFUSING TO START: port $port is still LISTENING after the kill attempt:"
    $stillListening | ForEach-Object { Write-Host ("  " + $_.Line.Trim()) }
    Write-Host "Kill the owner explicitly (taskkill /F /PID <pid>) and re-run - a second server dies with EADDRINUSE."
    exit 1
}

# Start server with redirected I/O (use separate files for stdout/stderr)
# 2026-11-07: --max-old-space-size=4096 after LIVE OOMed at the 2GB default cap
# 2026-11-10: 4096 -> 1024 (LIVE). The 7.9GB box hit commit famine at 14:36
# (explorer.exe 4.2GB + chrome 2.5GB + cline 2.3GB) and BOTH books stalled
# (mirror loop_lag 74.7s, LIVE 6.9s). A 4096 ceiling per server is an 8GB
# promise on an 8GB box; LIVE peaks on record: 36MB now, 370MB spike 11-04.
# 1024 = 2.7x headroom over the worst spike, bounded promise. Mirror: 1536.
# (heap-out-of-memory native crash ~51min after boot during the Kalshi REST outage).
$process = Start-Process node -ArgumentList '--max-old-space-size=1024',"`"$serverPath`"" -WorkingDirectory $repo -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru -WindowStyle Hidden

Write-Host "Kai-LIVE started (PID: $($process.Id)) on port $port"
Write-Host "Stdout: $outLog"
Write-Host "Stderr: $errLog"
$process.Id | Out-File (Join-Path $repo 'server.pid') -Encoding ascii

# SHADOW SWEEP (2026-12-05): same guard as the mirror. The killer lives in the sibling repo's ops.
# A duplicate LIVE book is the worst case in the system - it would place real orders against a state
# file another process is also writing - so every LIVE boot sweeps and records the census.
$pk = Join-Path (Join-Path (Split-Path $repo -Parent) 'Kai-Mirror\ops') 'ps-killer.ps1'
if (Test-Path $pk) { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $pk *> $null }

# Verify it's up
Start-Sleep 3
for ($i=0; $i -lt 10; $i++) {
    try {
        $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 2 -UseBasicParsing
        if ($resp.StatusCode -eq 200) {
            Write-Host "[OK] Server healthy on port $port"
            exit 0
        }
    } catch { }
    Start-Sleep 1
}
Write-Warning "Server may not be fully ready yet"