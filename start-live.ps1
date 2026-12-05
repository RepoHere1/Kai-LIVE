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
# FAIR SHARE (2026-12-04 22:2x) - and the bucket that actually limits this book.
#
# TWO BUCKETS, NOT ONE:
#   (a) PORTFOLIO bucket: limit 10, cost 10 per signed /portfolio/* read, reset ~0.5s,
#       PER ACCOUNT. This is what makes /portfolio/balance 429 here. It is the scarce one,
#       and the fix is 2.6s spacing plus backoff - NOT a bigger read rate, and NOT starving
#       DRY (the paper book is quarantined from /portfolio and never touches this bucket).
#   (b) MARKET/READ bucket: limit 600, cost 50 per filtered /markets ladder, ~17.6 t/s,
#       shared with DRY.
# So: 8 t/s here (32 x 0.25) and 8 for DRY = 16 of ~17.6 read tokens/s. BUCKET 240 keeps
# the cap at 60 tokens, one whole 50-token ladder read.
$env:KAI_KALSHI_TPS = '32'
$env:KAI_KALSHI_BUCKET = '240'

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