# KAI TAPE (LIVE book) - event-driven terminal feed. The live screen is
# chronological TRADES of every kind - book ENTER/CLOSE, LANE CLOSE, BAL,
# SHADOW opens/settles - plus operational truth (SERVER DOWN/SLOW/RESTARTED).
# The periodic status lines (VACCINE/DETECTIVE/BACKTEST/PULSE) bunch into
# ONE HOURLY REPORT block at the local top-of-the-hour (first at startup).
# Run:  .\tape.ps1
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'   # kills the blue "Reading web response" popup
$Cfg = @{ Tag = 'LIVE'; Port = 8788 }

# BOOTING vs DOWN (2026-12-06). "SERVER DOWN (port refused)" fired four times during a deploy window
# while the book was actually restarting - SHADOW OPEN lines resumed seconds later, which is only
# possible from a live server. A refused port means DOWN only if NOTHING is booting. Two independent
# signals (a node process for THIS repo, or a server log written in the last two minutes) turn it
# into "STARTING", so the tape stops crying wolf at every deploy.
function Test-Booting {
  try {
    $me = (Get-Item $PSScriptRoot).FullName
    $p = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
         Where-Object { $_.CommandLine -and $_.CommandLine -like "*$me*server.js*" }
    if ($p) { return $true }
  } catch { }
  try {
    foreach ($n in @('server.log', 'server-out.log')) {
      $lp = Join-Path $PSScriptRoot $n
      if (Test-Path $lp) {
        $age = ((Get-Date) - (Get-Item $lp).LastWriteTime).TotalSeconds
        if ($age -lt 120) { return $true }
      }
    }
  } catch { }
  return $false
}

# WIN COLOR LAW (operator order 2026-12-07, tightened 2026-12-11, amended 2026-12-12): GREEN/RED
# belong to LIVE CASH TRADES won/lost ONLY - book CLOSE and LANE CLOSE. NOTHING ELSE may print in
# the trade Green/Red. THE ONE EXCEPTION (operator order 2026-12-12): the hourly BALANCE delta
# line is sign-coded in the RESERVED shades BalGreen/BalRed (#006400 / #8B0000) - super dark
# green when the hour gained, super dark red when it lost, DISTINCTLY darker than the
# trade-result Green/Red so an hourly status line can never read like a settlement; flat or
# first reading stays DarkCyan. Diagnostics (VACCINE, BACKTEST, DETECTIVE, hourly status) use
# Cyan / DarkCyan / Magenta, warnings use Magenta (2026-12-10: yellow annoys the operator). A
# settled SHADOW never prints green (it is paper): shadow WIN = DarkGray,
# shadow LOSS = Gray (2026-12-07: "shadow loss needs a color not red" - RED is reserved for money
# actually lost), always with the word SHADOW in the text. Supersedes the 2026-11-11 rule that
# painted every win green and made paper indistinguishable from a real fill.

Write-Host "==== KAI TAPE - LIVE book (trades & shadows live + hourly status, Ctrl+C to stop) ====" -ForegroundColor White

$knownClosed = @{}   # trade id -> $true
$knownOpen = @{}     # position id -> $true
# ORANGE BOOKKEEPING (2026-12-04). A SEPARATE map from $knownOpen on purpose: $knownOpen is
# book-scoped (the ALL NO block, used by CLOSE to retire its own opens), while this one is
# account-scoped and remembers every real open already announced. Keeping them apart means a
# lane open and a book open can never shadow each other's ENTER line.
$knownOpenPos = @{}  # real open position id -> $true (every strategy)
$knownRT = @{}       # lane trade composite key -> $true (recent-trades feed)
$lastAcct = $null    # real Kalshi account cash (catches DIRECT trades/deposits)
$lastLanePnl = $null # lane book aggregate pnl (from /api/recent-trades total_pnl)
# THE UNION (2026-12-01, ported from the DRY book): the ledger the LIVE dashboard
# headlines. The tape used to hand-sum the ALL NO paper block and the lane block into
# a "TOTAL" the page never printed.
$lastUnion = $null
$lastLaneCount = 0   # lane book total closed trades
$lastBal = $null; $lastPnl = $null; $lastUptime = $null
$balKnown = $false   # true only when the server reported a REAL balance
# BALANCE AT THE LAST HOURLY REPORT (mirrored from the Mirror, 2026-11-30): the change in book balance
# is reported once an hour now, instead of on every five-cent move. $null = no hourly reading yet.
$lastHourBal = $null

$knownShadow = @{}   # shadow event key -> seen
$shadowSeeded = $false
$lastShadowPoll = 0

# HOURLY STATUS REPORT (operator order 2026-11-08, refined): shadow trades are
# TRADES - they print live. Only the periodic status lines (VACCINE/DETECTIVE/
# BACKTEST/PULSE) buffer here and print ONCE, together, at the local
# top-of-the-hour (first block at startup).
$hourlyBuffer = [System.Collections.Generic.List[object]]::new()
$lastHourReported = -1
function HourLine([string]$color, [string]$text) {
  $script:hourlyBuffer.Add([pscustomobject]@{ color = $color; text = $text })
}

$script:lastHttpErr = ''
$script:snapFail = 0
function J([string]$u) {
  # NO KEEP-ALIVE (2026-12-01). This is the whole false-alarm bug: PowerShell caches
  # sockets for the life of the process and never recovers once it reuses one that
  # Node has already closed (Node's default idle close is 5s). A tape left running
  # for hours poisons its pool and then fails EVERY poll instantly, which printed
  # "SERVER SLOW (no health answer)" for twelve minutes while the server was
  # answering /api/tape-snapshot in 114-193ms. -DisableKeepAlive opens a fresh
  # connection per poll, so that state cannot exist. The reason is captured so the
  # tape can say WHAT failed instead of guessing.
  try {
    $r = Invoke-WebRequest -Uri $u -TimeoutSec 15 -UseBasicParsing -DisableKeepAlive
    return ($r.Content | ConvertFrom-Json)
  } catch {
    $m = [string]$_.Exception.Message
    if ($m -match '429') { $script:lastHttpErr = 'HTTP 429 rate-limited' }
    elseif ($m -match 'refused') { $script:lastHttpErr = 'port refused' }
    elseif ($m -match 'timed out|timeout') { $script:lastHttpErr = 'timeout' }
    elseif ($m -match 'closed|reset|aborted') { $script:lastHttpErr = 'socket closed by peer' }
    else { $script:lastHttpErr = $m.Substring(0, [Math]::Min(90, $m.Length)) }
    return $null
  }
}

# TRUE liveness: a refused TCP connect is the ONLY proof a server is DOWN.
# A slow answer (busy event loop, big snapshot) means the server is ALIVE.
# The old tape called every timeout "SERVER DOWN" - a lie that fired while the
# server was running fine.
function Test-PortRefused([int]$Port) {
  # SYNCHRONOUS connect on loopback: it returns at once with success or with
  # ConnectionRefused. (An async WaitOne never signals on a refused connect,
  # so it would report a dead server as merely slow.)
  $c = New-Object System.Net.Sockets.TcpClient
  try {
    $c.Connect('127.0.0.1', $Port)
    return $false
  } catch {
    $ex = $_.Exception
    if ($ex.InnerException) { $ex = $ex.InnerException }
    if ($ex -is [System.Net.Sockets.SocketException]) { return ($ex.SocketErrorCode -eq 'ConnectionRefused') }
    return $false
  } finally { try { $c.Close() } catch { } }
}

# ONE SNAPSHOT PER PASS. The tape used to poll /api/no-lanes/book,
# /api/recent-trades and /api/health as three separate requests, so a trade
# that closed between two of them could show up in one view and not the other:
# the tape printed a CLOSE with a balance that had already moved on. One
# atomic snapshot makes the feed self-consistent.
function Snap {
  $s = J "http://127.0.0.1:$($Cfg.Port)/api/tape-snapshot"
  if ($s -and $s.book -and $s.book.book) { return $s }
  # Older server without the snapshot endpoint: fall back to the three calls,
  # normalized to the SAME shape so the rest of the tape is identical.
  $nb = J "http://127.0.0.1:$($Cfg.Port)/api/no-lanes/book"
  if (-not $nb) { return $null }
  $rt = J "http://127.0.0.1:$($Cfg.Port)/api/recent-trades?per_page=200"
  $h  = J "http://127.0.0.1:$($Cfg.Port)/api/health"
  return [pscustomobject]@{
    generated_at = $nb.generated_at
    book         = $nb
    acct         = $nb.acct
    lanes        = $rt
    health       = $h
  }
}

# A balance of $0.00 and an UNKNOWN balance are different facts. Print '?'
# for unknown rather than a fake zero.
function BalTxt($v) {
  if ($null -eq $v) { return '?' }
  return ([Math]::Round([double]$v, 2)).ToString()
}
# MONEY ON EVERY TRADE LINE (ported from the Mirror, 2026-11-30). Operator: "in this kind of tape line
# put the $ amount loss win in it so its easy to see". A CLOSE line reports money that has already
# moved; an ENTER or SHADOW OPEN line is a trade whose two outcomes are fixed the moment it opens, and
# neither used to be on the tape - the quantity had to be multiplied by the price in your head to see
# what was at stake. Every one of these helpers prints '?' or 'n/a' rather than a guessed number, which
# is the rule this tape has been cleaned by: a made-up figure is worse than a stated absence.
#
#     WON +$3.34 /ct      LOST -$4.63      FLAT $0.00  stake $7.60
#     risk -$7.40 / win +$2.60
#
# A shadow is a one-contract observation, so its money is per contract and says so (/ct).
function MoneyTxt($pnl, $perContract) {
  $suffix = if ($perContract) { '/ct' } else { '' }
  if ($null -eq $pnl) { return ("n/a{0}" -f $suffix) }   # no result recorded is not $0.00
  $v = 0.0
  try { $v = [double]$pnl } catch { return ("n/a{0}" -f $suffix) }
  $amt = '{0:0.00}' -f [Math]::Round([Math]::Abs($v), 2)
  if ($v -gt 0) { return ("WON +`${0}{1}" -f $amt, $suffix) }
  if ($v -lt 0) { return ("LOST -`${0}{1}" -f $amt, $suffix) }
  return ("FLAT `${0}{1}" -f $amt, $suffix)
}
# The stake is the dollars actually committed. The row's own `cost` is authoritative; the fallback
# (qty x entry) is only for a row that lacks it, and '?' is printed rather than a number when neither
# exists - a guessed stake would be exactly the kind of quiet lie this tape has been cleaned of.
function StakeTxt($row) {
  # NO LONGER PRINTED (operator order 2026-12-07: "just get rid of the text on the tape stake at the
  # end thing"). ENTER and CLOSE lost their trailing "stake $x" field - the stake is already readable
  # from the line (qty x in=), so the field was noise. Kept here in case another line wants it.
  $c = $null
  if ($null -ne $row.cost) { try { $c = [double]$row.cost } catch { $c = $null } }
  if ($null -eq $c -or $c -le 0) {
    try { $c = [double]$row.quantity * [double]$row.entry_price } catch { $c = $null }
  }
  if ($null -eq $c -or $c -le 0) { return 'stake ?' }
  return ("stake `${0}" -f ('{0:0.00}' -f [Math]::Round($c, 2)))
}
# THE MONEY ON AN ENTRY: for a contract bought at price p, quantity q, it returns q*(1-p) if it
# settles for the side and costs q*p if it does not. Both are printed, so a line reads
#     risk -$7.40 / win +$2.60
# and there is nothing left to work out. Gross, before fees, because fees are not known per-row at
# entry time and a made-up number would be worse than a stated one.
function OutcomeTxt($row) {
  $q = 0.0; $p = 0.0
  try { $q = [double]$row.quantity; $p = [double]$row.entry_price } catch { }
  if ($q -le 0 -or $p -le 0) { return 'risk ? / win ?' }
  $risk = $null
  if ($null -ne $row.cost) { try { $risk = [double]$row.cost } catch { $risk = $null } }
  if ($null -eq $risk -or $risk -le 0) { $risk = $q * $p }
  $win = $q - $risk            # qty*(1-price) exactly when cost == qty*price
  return ("risk -`${0} / win +`${1}" -f ('{0:0.00}' -f $risk), ('{0:0.00}' -f $win))
}

# PnL RENDER (operator order 2026-12-04): every per-line result carries the DOLLAR SIGN and a
# space after the equals, with the sign kept inside the number: PnL= $26.13 / PnL= -$26.13.
# BalTxt stays the bare-number helper for column math; this is the display form for money.
function PnlTxt($v) {
  if ($null -eq $v) { return '?' }
  try { $x = [double]$v } catch { return '?' }
  $a = [Math]::Abs([Math]::Round($x, 2)).ToString('0.00')
  if ($x -lt 0) { return ('-$' + $a) }
  return ('$' + $a)
}function Line([string]$color, [string]$text) {
  $stamp = "[{0}][{1}] " -f (Get-Date -Format 'HH:mm:ss'), $Cfg.Tag
  # RED MUST LOOK RED (operator order 2026-12-08: "whatever you are calling red needs to be RED,
  # my trashy monitor thinks its brownie-ish"). Same defect the orange work documents: -ForegroundColor
  # Red resolves through the TERMINAL PALETTE, whose default is a dark desaturated red (#C50F1F in
  # Windows Terminal) - on a warm panel that reads brown. 'Red' therefore bypasses the palette: true
  # 24-bit #FF0000 when VT is available, otherwise DarkRed whose palette slot this file redefines to
  # #FF0000 (index 4, the one slot no other line on this tape uses).
  if ($color -eq 'Red') {
    Write-Host $stamp -NoNewline -ForegroundColor DarkGray
    if ($script:VT_ON) { Write-Host ($script:RED + $text + $script:COLOR_RESET) }
    else { Write-Host $text -ForegroundColor DarkRed }
    return
  }
  # BALANCE-DELTA SHADES (operator order 2026-12-12: "super dark green / super dark red,
  # distinctly darker than my red green for trade results"). Reserved names BalGreen/BalRed:
  # 24-bit #006400 / #8B0000 when VT is on; when it is not, the palette slots DarkGreen (2)
  # and Blue (9) - which no other line on this tape uses - were redefined to exactly those
  # shades below. DarkRed (slot 4) cannot serve here: it is already #FF0000 for trade losses.
  if ($color -eq 'BalGreen' -or $color -eq 'BalRed') {
    Write-Host $stamp -NoNewline -ForegroundColor DarkGray
    if ($script:VT_ON) {
      $seq = if ($color -eq 'BalGreen') { $script:DARKGREEN } else { $script:DARKRED }
      Write-Host ($seq + $text + $script:COLOR_RESET)
    } else {
      $fg = if ($color -eq 'BalGreen') { 'DarkGreen' } else { 'Blue' }
      Write-Host $text -ForegroundColor $fg
    }
    return
  }
  Write-Host $stamp -NoNewline -ForegroundColor DarkGray
  Write-Host $text -ForegroundColor $color
}

# ---------------------------------------------------------------------------
# TRUE COLOUR FOR NEW OPENS (2026-12-01, operator: "make whatever colour this is on
# ENTER bright orange for all new open trades ... not brown").
#
# THE DEFECT. This tape could only use the 16-colour console palette, and that palette
# HAS NO ORANGE: "DarkYellow" is (128,128,0) - OLIVE, which a warm TN panel (the
# operator's Samsung SA300) renders as BROWN - and "Yellow" is (255,255,0), pure
# yellow. So ENTER was painted with a colour that was never orange to begin with, and
# the panel turned it brown. No amount of picking a different palette entry fixes
# this; the palette is the defect.
#
# The Windows console CAN do 24-bit colour once virtual-terminal processing is on, so
# this enables VT and emits the OPERATOR PICK: #FF7200 = (255,114,0), "bright orange, not
# brown". A darker orange (#FF6600 = 255,102,0) picks up green leakage on this warm panel
# and slides to brown, which is the same finding recorded in the LIVE dashboard colour
# notes. Falls back to a REMAPPED PALETTE ENTRY if the console refuses VT (see below).
#
# EXCLUSIVITY (2026-12-04, operator): "that colour of line in live will be exclusive to
# when live kalshi account has a new opening". Orange means ONE thing on this tape - a new
# REAL-MONEY open - so the colour must not leak into any other line. That is why the
# palette slot this file remaps is DarkBlue (index 1), which NO other line on the tape
# uses; the previous version remapped Yellow (index 14), and the DETECTIVE hourly line
# prints in 'Yellow', so that line was quietly rendering orange too. Orange is now a
# reserved colour, not a reused one.
$script:VT_ON = $false
try {
  if (-not ('KaiVT.Native' -as [type])) {
    Add-Type -Namespace KaiVT -Name Native -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
public static extern System.IntPtr GetStdHandle(int nStdHandle);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
public static extern bool GetConsoleMode(System.IntPtr hConsoleHandle, out uint lpMode);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
public static extern bool SetConsoleMode(System.IntPtr hConsoleHandle, uint dwMode);
'@
  }
  $hStdOut = [KaiVT.Native]::GetStdHandle(-11)
  $vtMode = [uint32]0
  if ([KaiVT.Native]::GetConsoleMode($hStdOut, [ref]$vtMode)) {
    [void][KaiVT.Native]::SetConsoleMode($hStdOut, ($vtMode -bor 0x0004))   # ENABLE_VIRTUAL_TERMINAL_PROCESSING
    $script:VT_ON = $true
  }
} catch { $script:VT_ON = $false }

# PALETTE FALLBACK - VT-INDEPENDENT, AND THIS IS THE PART THAT MAKES IT CERTAIN.
# If VT is refused (an old conhost, a redirected handle, ISE, some terminal hosts) the
# only colour mechanism left is the 16-entry console palette - so we REDEFINE a slot to
# #FF7200. The slot is DarkBlue (index 1) and NOT Yellow (index 14): Yellow is a colour
# the rest of the tape actually uses (the DETECTIVE hourly line), and remapping it made
# that line orange as well, which broke the operator's exclusivity law. No line on this
# tape prints in DarkBlue, so remapping it costs nothing and orange stays unique.
$script:PALETTE_ORANGE = $false
try {
  if (-not ('KaiVT.Pal' -as [type])) {
    Add-Type -Namespace KaiVT -Name Pal -MemberDefinition @'
[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
public struct COORD { public short X; public short Y; }
[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
public struct SMALL_RECT { public short Left; public short Top; public short Right; public short Bottom; }
[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
public struct INFOEX {
  public uint cbSize; public COORD dwSize; public COORD dwCursorPosition; public ushort wAttributes;
  public SMALL_RECT srWindow; public COORD dwMaximumWindowSize; public ushort wPopupAttributes;
  public int bFullscreenSupported;
  [System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.ByValArray, SizeConst=16)] public uint[] ColorTable;
}
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)] public static extern System.IntPtr GetStdHandle(int n);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetConsoleScreenBufferInfoEx(System.IntPtr h, ref INFOEX i);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetConsoleScreenBufferInfoEx(System.IntPtr h, ref INFOEX i);
'@
  }
  $hPal = [KaiVT.Pal]::GetStdHandle(-11)
  $bi = New-Object KaiVT.Pal+INFOEX
  $bi.ColorTable = New-Object 'uint32[]' 16
  $bi.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($bi)
  if ([KaiVT.Pal]::GetConsoleScreenBufferInfoEx($hPal, [ref]$bi)) {
    $bi.ColorTable[1] = 0x0072FF            # #FF7200 as 0x00BBGGRR - remaps the DarkBlue
                                            # slot (index 1), which no line on this tape uses,
                                            # so the orange stays exclusive to new live opens
    $bi.ColorTable[4] = 0x0000FF            # #FF0000 - remaps the DarkRed slot (index 4), which
                                            # no other line uses, so the no-VT fallback for real
                                            # money lost is TRUE red, not the brown-ish default.
    # BALANCE-DELTA SHADES (operator order 2026-12-12): the hourly BALANCE line is sign-coded
    # dark green / dark red, DISTINCTLY darker than the trade-result Green/Red. 0x00BBGGRR.
    $bi.ColorTable[2] = 0x00640000          # #006400 - DarkGreen slot (2), unused by any line
    $bi.ColorTable[9] = 0x0000008B          # #8B0000 - Blue slot (9), unused by any line (DarkRed
                                            # slot 4 is already #FF0000 for trade losses, so dark
                                            # red needed its own untouched slot)
    if ([KaiVT.Pal]::SetConsoleScreenBufferInfoEx($hPal, [ref]$bi)) { $script:PALETTE_ORANGE = $true }
  }
} catch { $script:PALETTE_ORANGE = $false }
$script:ORANGE = ([char]27) + '[38;2;255;114;0m'      # #FF7200 - OPERATOR PICK (255,114,0)
# TRUE RED (operator order 2026-12-08). Single place to change the shade. 24-bit SGR bypasses the
# terminal palette, which is what turned "Red" brown on this panel in the first place.
$script:RED = ([char]27) + '[38;2;255;0;0m'           # #FF0000 - pure red for real money lost
# BALANCE-DELTA SHADES (operator order 2026-12-12): "super dark" versions of the win/loss pair,
# for the hourly BALANCE line ONLY. Single place to change the shade. Distinctly darker than
# trade Red #FF0000 / trade Green so the hourly status can never read like a settlement.
$script:DARKGREEN = ([char]27) + '[38;2;0;100;0m'     # #006400 - the hour GAINED
$script:DARKRED = ([char]27) + '[38;2;139;0;0m'       # #8B0000 - the hour LOST
$script:COLOR_RESET = ([char]27) + '[0m'
function LineOrange([string]$text) {
  $stamp = "[{0}][{1}] " -f (Get-Date -Format 'HH:mm:ss'), $Cfg.Tag
  # Path 1: true 24-bit colour (VT on) - exact #FF7200 on any modern terminal.
  # Path 2: no VT, so the palette slot DarkBlue (index 1) was redefined to #FF7200 above
  #         and printing "DarkBlue" IS orange. Deliberately NOT Yellow: Yellow belongs to
  #         other lines (DETECTIVE), and borrowing it broke orange's exclusivity.
  # Path 3: the palette call itself failed - still print the line rather than lose a real
  #         live open from the tape; a mis-coloured open is better than a missing one.
  if ($script:VT_ON) { Write-Host ($stamp + $script:ORANGE + $text + $script:COLOR_RESET) }
  else { Write-Host ($stamp + $text) -ForegroundColor DarkBlue }
}

# Seed known state so the tape doesn't replay history on startup.
$seed = Snap
if ($seed) {
  foreach ($t in @($seed.book.closed_rows)) { $knownClosed[$t.id] = $true }
  foreach ($p in @($seed.book.open_rows)) { $knownOpen[$p.id] = $true }
  # ALREADY-OPEN POSITIONS ARE NOT NEWS. Seed the orange map from whatever the account is
  # holding at tape start, so the tape prints only opens that happen WHILE IT IS WATCHING -
  # otherwise every restart would re-announce the whole book in orange and the colour would
  # stop meaning "new live opening".
  $seedOpens = @()
  if ($seed.opens) { $seedOpens = @($seed.opens) } elseif ($seed.book.open_rows) { $seedOpens = @($seed.book.open_rows) }
  foreach ($p in $seedOpens) {
    $okey = if ($p.id) { [string]$p.id } else { "$($p.market_id)|$($p.side)|$($p.entry_price)" }
    $knownOpenPos[$okey] = $true
  }
  if ($seed.book.book -and $null -ne $seed.book.book.balance) {
    $lastBal = [double]$seed.book.book.balance
    $balKnown = $true
  }
  if ($seed.book.book -and $null -ne $seed.book.book.pnl) { $lastPnl = [double]$seed.book.book.pnl }
  if ($seed.acct -and $null -ne $seed.acct.cash) { $lastAcct = [double]$seed.acct.cash }
}
if ($seed -and $seed.lanes -and $seed.lanes.trades) {
  foreach ($t in @($seed.lanes.trades)) { $knownRT["$($t.market_id)|$($t.exit_timestamp)|$($t.entry_price)|$($t.pnl)"] = $true }
  if ($null -ne $seed.lanes.total_pnl) { $lastLanePnl = [double]$seed.lanes.total_pnl }
  $lastLaneCount = [int]$seed.lanes.total
}

while ($true) {
  $snap = Snap
  $nb = $null
  if ($snap) {
    $nb = $snap.book
    # THE UNION, EVERY PASS (2026-12-01, ported from the DRY book): one ledger,
    # published by the server, read by the tape and the page alike.
    if ($snap.union) { $lastUnion = $snap.union }
    # ORANGE MEANS ONE THING: A NEW REAL-MONEY OPEN (operator, 2026-12-04). The feed is
    # `snap.opens` - every open position the LIVE account actually holds, all strategies -
    # with a fallback to the old `book.open_rows` (ALL NO only) for an older server. The
    # key is the position id, so a position prints exactly once, whether it was opened by a
    # lane, by the ALL NO book, or by the certainty scanner.
    $openFeed = @()
    if ($snap.opens) { $openFeed = @($snap.opens) }
    elseif ($nb -and $nb.open_rows) { $openFeed = @($nb.open_rows) }
    foreach ($p in $openFeed) {
      $okey = if ($p.id) { [string]$p.id } else { "$($p.market_id)|$($p.side)|$($p.entry_price)" }
      if (-not $knownOpenPos.ContainsKey($okey)) {
        $knownOpenPos[$okey] = $true
        $st = if ($p.strategy) { ('[{0}] ' -f $p.strategy) } else { '' }
        LineOrange (("ENTER {0}{1} {2} in={3} qty={4} fair={5} edge={6}  {7}" -f $st, $p.market_id, $p.side, $p.entry_price, $p.quantity, $p.entry_fair, [Math]::Round([double]$(if ($null -ne $p.edge) { $p.edge } else { 0 }), 4), (OutcomeTxt $p)))
      }
    }
    # The ALL NO book's own open list still drives CLOSE bookkeeping below; keep it seeded
    # so a close can retire the matching open without re-printing an ENTER in another colour.
    foreach ($p in @($nb.open_rows)) {
      if ($p.id) { $knownOpen[$p.id] = $true }
    }
    foreach ($t in @($nb.closed_rows)) {
      if (-not $knownClosed[$t.id]) {
        $knownClosed[$t.id] = $true
        $knownOpen.Remove($t.id) | Out-Null
        $col = if ([double]$t.pnl -gt 0) { 'Green' } else { 'Red' }
        Line $col ("CLOSE {0} in={1} out={2} qty={3}  {4} [{5}]  live book cash `${6}" -f $t.market_id, $t.entry_price, $t.exit_price, $t.quantity, (MoneyTxt $t.pnl $false), $t.exit_reason, (BalTxt $nb.book.balance))
      }
    }

    # BALANCE TRUTH: a null balance is UNKNOWN (the Kalshi balance read
    # failed), not $0.00. Never print a fake zero and never treat it as a
    # balance move - a false $0.00 is how a dead account looks like a
    # bankrupt one.
    # CHATTER REMOVED (mirrored from the Mirror, 2026-11-30): this block used to print a "BALANCE now
    # known" notice on first sight and a "BAL $X -> $Y (pnl $Z)" line on every move of five cents or
    # more. Both are gone - the balance level is already on every CLOSE line and on the hourly PULSE
    # line, so the chatter added nothing between the trades. The change since the last report is now
    # printed once an hour, in the hourly block. The bookkeeping below is unchanged.
    $balRaw = $nb.book.balance
    if ($null -ne $balRaw) {
      $bal = [double]$balRaw
      $lastBal = $bal
      $balKnown = $true
    } elseif ($balKnown) {
      Line 'Magenta' 'BALANCE UNAVAILABLE (balance read failed - showing "?", NOT $0.00)'
      $balKnown = $false
    }
    if ($null -ne $nb.book.pnl) { $lastPnl = [double]$nb.book.pnl }

    # Real Kalshi account cash: moves here mean something happened OUTSIDE the bot
    # (direct trade on kalshi.com, deposit, withdrawal, manual settlement).
    if ($snap.acct -and $null -ne $snap.acct.cash) {
      $acct = [double]$snap.acct.cash
      if ($lastAcct -ne $null -and [Math]::Abs($acct - $lastAcct) -ge 0.01) {
        $d = $acct - $lastAcct
        $sign = if ($d -ge 0) { '+' } else { '' }
        Line 'Magenta' ("ACCT `${0} (${1}`${2}) EXTERNAL move - direct trade/deposit/settle detected" -f [Math]::Round($acct,2), $sign, [Math]::Round($d,2))
      }
      $lastAcct = $acct
    } elseif ($lastAcct -ne $null) {
      Line 'Magenta' 'ACCOUNT UNAVAILABLE (balance read failed - acct "?")'
      $lastAcct = $null
    }

    # GUARD + ORDER EVENTS (2026-12-10): the sour-order guard kills resting orders whose
    # fair value dropped below the price. The operator must SEE it working, beside the
    # fills it protects. Also surfaces exchange rejections (lost fills) and maker crosses.
    foreach ($ev in @($snap.events)) {
      $ekey = "$($ev.kind)|$($ev.at)|$($ev.ticker)|$($ev.order_id)"
      if (-not $knownRT[$ekey]) {
        $knownRT[$ekey] = $true
        $est = if ($ev.lane) { ('[{0}] ' -f $ev.lane) } else { '' }
        if ($ev.kind -eq 'sour_order_cancelled') {
          Line 'Magenta' (("SOUR KILL {0}{1} {2} @`${3} fair={4} edge={5} - resting order no longer +EV" -f $est, $ev.ticker, $ev.side, $ev.order_price, $ev.fair_now, $ev.edge))
        } elseif ($ev.kind -eq 'live_order_rejected') {
          Line 'Magenta' (("ORDER REJECTED {0}{1} {2} @`${3} {4}" -f $est, $ev.ticker, $ev.side, $ev.price, $ev.error))
        } elseif ($ev.kind -eq 'live_maker_would_cross') {
          Line 'Magenta' (("MAKER CROSS {0}{1} {2} @`${3} ask=`${4}" -f $est, $ev.ticker, $ev.side, $ev.price_px, $ev.ask))
        } elseif ($ev.kind -eq 'live_fill') {
          Line 'Cyan' (("FILL {0}{1} {2} {3}@{4} qty={5}" -f $est, $ev.ticker, $ev.side, $ev.entry, $ev.qty))
        } elseif ($ev.kind -eq 'live_order_placed') {
          Line 'DarkCyan' (("ORDER {0}{1} {2} {3}@{4} qty={5} resting" -f $est, $ev.ticker, $ev.side, $ev.qty, $ev.price))
        }
      }
    }

  }

  $rt = if ($snap) { $snap.lanes } else { $null }
  if ($rt -and $rt.trades) {
    foreach ($t in @($rt.trades)) {
      $key = "$($t.market_id)|$($t.exit_timestamp)|$($t.entry_price)|$($t.pnl)"
      if (-not $knownRT[$key]) {
        $knownRT[$key] = $true
        if ($t.strategy -ne 'all_no_markets') {
          $col = if ([double]$t.pnl -gt 0) { 'Green' } else { 'Red' }
          Line $col ("LANE CLOSE [{0}] {1} {2} in={3} out={4} PnL= {5} [{6}]" -f $t.strategy, $t.market_id, $t.side, $t.entry_price, $t.exit_price, (PnlTxt $t.pnl), $t.exit_reason)
        }
      }
    }
    if ($rt.total_pnl -ne $null) { $lastLanePnl = [double]$rt.total_pnl }
    $lastLaneCount = [int]$rt.total
    if ($knownRT.Count -gt 400) { $knownRT.Clear(); foreach ($t in @($rt.trades)) { $knownRT["$($t.market_id)|$($t.exit_timestamp)|$($t.entry_price)|$($t.pnl)"] = $true } }
  }

  # SHADOW TRADES ON THE TAPE: every blocked or cold candidate the vaccine
  # paper-trades is printed when it opens and when it settles. Polled every 15s.
  $nowShadow = [int][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  if (($nowShadow - $lastShadowPoll) -ge 15) {
    $lastShadowPoll = $nowShadow
    $sc = J "http://127.0.0.1:$($Cfg.Port)/api/calibration"
    if ($sc -and $sc.shadow_events) {
      foreach ($e in @($sc.shadow_events)) {
        $sk = "$($e.at)|$($e.kind)|$($e.market_id)|$($e.side)"
        if ($knownShadow[$sk]) { continue }
        $knownShadow[$sk] = $true
        if (-not $shadowSeeded) { continue }
        if ($e.kind -eq 'SHADOW_OPEN') {
          Line 'DarkMagenta' ("SHADOW OPEN {0} {1} @{2} claimed={3} adj={4} [{5}]  {6}" -f $e.market_id, $e.side, $e.price, $e.claimed, $e.adjusted, $e.strategy, (OutcomeTxt ([pscustomobject]@{ quantity = 1; entry_price = $e.price; cost = $e.price })))
        } else {
          # COLOUR LAW CHANGED (operator order 2026-12-07: "live money win is green - get rid of
          # shadow win is green"). GREEN now means ONE thing on this tape: money that actually moved
          # (book CLOSE, LANE CLOSE). A shadow settles for nothing, so its verdict never borrows the
          # live colour: a shadow WIN prints DARK GRAY, a shadow LOSS prints GRAY (2026-12-07, second
          # operator order: "shadow loss needs a color not red" - red is reserved for real money lost),
          # and the word SHADOW stays in the text so it can never be mistaken for a fill.
          $outTxt = if ($e.outcome) { $e.outcome } else { 'SWEPT' }
          $pnlTxt = if ($null -ne $e.pnl) { $e.pnl } else { 'n/a' }
          $shadowTxt = "SHADOW {0} {1} {2} @{3} PnL= {4} [{5}]" -f $outTxt, $e.market_id, $e.side, $e.price, (PnlTxt $pnlTxt), $e.strategy
          $scol = if ($e.outcome -eq 'WIN') { 'DarkGray' } elseif ($e.outcome -eq 'LOSS') { 'Gray' } else { 'DarkGray' }
          Line $scol $shadowTxt
        }
      }
    }
    if ($sc) { $shadowSeeded = $true }
  }

  $h = if ($snap) { $snap.health } else { $null }
  if ($h -and $null -ne $h.uptime_sec) {
    $up = [int]$h.uptime_sec
    if ($lastUptime -ne $null -and $up -lt $lastUptime) { Line 'Magenta' 'SERVER RESTARTED (watchdog or deploy)' }
    $lastUptime = $up
    $script:snapFail = 0
  } else {
    # ONE failed poll is not a sick server - a 5s boot window produces one, and so
    # does a single 429. Require two consecutive failures, and always print the
    # REASON, so this line can never again say "no health answer" about a server
    # that was answering.
    $script:snapFail = [int]$script:snapFail + 1
    if ($script:snapFail -ge 2) {
      if (Test-PortRefused $Cfg.Port) {
        # PARKED vs DOWN (2026-12-04). This line used to promise a watchdog restore even when the
        # book had been deliberately parked and the supervisor disabled, so the operator watched a
        # promise that was never going to be kept. The nap marker is written by C:\kai-rename\park.ps1.
        if (Test-Path (Join-Path $PSScriptRoot 'ops\WATCHDOG_NAP')) {
          Line 'DarkGray' 'SERVER PARKED (port refused, on purpose) - watchdog is asleep; C:\kai-rename\unpark.ps1 to wake it'
        } else {
          if (Test-Booting) {
            Line 'Magenta' 'SERVER STARTING (port not bound yet, process alive) - booting, NOT down'
          } else {
            Line 'Magenta' 'SERVER DOWN (port refused) - watchdog should restore within 60s'
          }
        }
      } elseif ($script:lastHttpErr -match '429') {
        Line 'Magenta' 'CLIENT THROTTLED (HTTP 429) - the SERVER is up; this poll was rate-limited'
      } else {
        Line 'Magenta' ('SERVER SLOW (' + $script:lastHttpErr + ') - port listening, retrying next pass')
      }
      $script:snapFail = 0
      $lastUptime = -1
    }
  }

  $nowSec = [int][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $boots = if ($h -and $null -ne $h.boots) { $h.boots } elseif ($nb) { $nb.boots } else { '?' }
  # HOURLY REPORT TRIGGER: fires once at startup, then exactly once per hour,
  # on the LOCAL top-of-the-hour (matches the timestamps on screen).
  $curHour = [int](Get-Date -Format 'yyyyMMddHH')
  if ($curHour -ne $lastHourReported) {
    $lastHourReported = $curHour
    $st = J "http://127.0.0.1:$($Cfg.Port)/api/strategies"
    $lanesOn = 0
    if ($st) { foreach ($p in $st.PSObject.Properties) { if ($p.Value.running) { $lanesOn++ } } }
    $totPnl = if ($lastUnion -and $null -ne $lastUnion.pnl) { [double]$lastUnion.pnl }
              elseif ($null -ne $lastPnl -and $null -ne $lastLanePnl) { [Math]::Round($lastPnl + $lastLanePnl, 2) }
              else { '?' }
    # THE VACCINE, on the tape: empirical calibration verdict. This is a DIAGNOSTIC, so it may not
    # borrow the money colours (operator order 2026-12-07: "i only see green on tape thats a legit
    # win"; tightened 2026-12-11: Green/Red belong to CLOSE lines ONLY - not the balance delta).
    #   DarkCyan   = calibrated / understating (healthy)
    #   Yellow     = the death zone: it overstates favourites (a warning, not a loss)
    #   DarkYellow = not enough settled evidence yet (n < 20 per bucket)
    $cal = J "http://127.0.0.1:$($Cfg.Port)/api/calibration"
    if ($cal -and $cal.buckets) {
      $warm = @($cal.buckets | Where-Object { [int]$_.n -ge 20 })
      $over = @($warm | Where-Object { $_.status -eq 'overstated' })
      $okBk = @($warm | Where-Object { $_.status -ne 'overstated' })
      $worst = $null
      foreach ($bkt in $warm) { if ($null -eq $worst -or [double]$bkt.bias -gt [double]$worst.bias) { $worst = $bkt } }
      $vcol = if ($warm.Count -eq 0) { 'Magenta' } elseif ($over.Count -gt $okBk.Count) { 'Magenta' } else { 'DarkCyan' }
      $wtxt = 'no warm buckets (n>=20) yet'
      if ($worst) { $wtxt = ("worst {0}: model {1} real {2} (n={3})" -f $worst.bucket, [Math]::Round([double]$worst.center,2), [Math]::Round([double]$worst.realized,2), $worst.n) }
      HourLine $vcol ("VACCINE {0} warm buckets | {1} overstated / {2} ok | {3} | shadows {4} pending" -f $warm.Count, $over.Count, $okBk.Count, $wtxt, $(if ($null -ne $cal.pending_shadows_n) { $cal.pending_shadows_n } elseif ($null -ne $cal.pending_shadows -and $cal.pending_shadows -isnot [array]) { $cal.pending_shadows } else { 0 }))
    }
    # SHARDS: per-shard cash. Entries die with "shard funding" skips when the
    # target shard (2 = crypto/commodities) runs dry - this makes it visible.
    $sh = J "http://127.0.0.1:$($Cfg.Port)/api/shards"
    if ($sh -and $sh.shards) {
      $stxt = ($sh.shards | ForEach-Object { "s{0}:`${1}" -f $_.exchange_index, [Math]::Round([double]$_.balance,2) }) -join ' '
      Line 'DarkCyan' ("SHARDS {0}" -f $stxt)
    }
    # SUPER-DETECTIVE (operator commission 2026-11-07): factual-edge mining
    # across Kalshi/Polymarket/Manifold + our own settled trades. Yellow = a
    # walk-forward-confirmed edge is on the table right now.
    $dtv = J "http://127.0.0.1:$($Cfg.Port)/api/detective"
    if ($dtv -and $dtv.discovered) {
      $dtop = @($dtv.discovered)[0]
      $srcOk = 0
      if ($dtv.sources) { foreach ($sp in $dtv.sources.PSObject.Properties) { if ($sp.Value.ok) { $srcOk++ } } }
      $dcol = if ($dtop -and [double]$dtop.edge_per_contract -gt 0) { 'Magenta' } else { 'DarkCyan' }
      HourLine $dcol ("DETECTIVE {0} edges | {1} | sources ok {2}/4" -f @($dtv.discovered).Count, $(if ($dtop) { "{0} {1} edge={2}/ct n={3}" -f $dtop.source, $dtop.rule, $dtop.edge_per_contract, $dtop.n_test } else { 'no confirmed edge yet (mining)' }), $srcOk)
    }

    # BACKTESTER ON THE TAPE: latest settled-market verdict per strategy, plus live
    # progress while a run is writing its log (backtest.js lives in Kai-Mirror).
    # Portable sibling-repo path (was hardcoded C:\Users\darri\... from the old box).
    $btPath = Join-Path (Join-Path (Split-Path $PSScriptRoot -Parent) 'Kai-Mirror') 'backtest_results.json'
    $bt = $null
    try { $bt = Get-Content -LiteralPath $btPath -Raw | ConvertFrom-Json } catch { }
    if ($bt -and $bt.strategies) {
      $vcount = @($bt.strategies | Group-Object verdict | ForEach-Object { "$($_.Name) $($_.Count)" }) -join ' | '
      $provenN = @($bt.strategies | Where-Object { $_.verdict -eq 'PROVEN' }).Count
      # DIAGNOSTIC, not money: DarkCyan, never Green (see the WIN COLOR LAW at the top).
      $bcol = if ($provenN -gt 0) { 'Cyan' } else { 'Magenta' }
      HourLine $bcol ("BACKTEST {0} ({1}d, {2} strategies) | {3}" -f $bt.generated_at, $bt.window.days, @($bt.strategies).Count, $vcount)
    }
    $btLog = Join-Path (Join-Path (Split-Path $PSScriptRoot -Parent) 'Kai-Mirror') 'backtest_progress.log'
    if (Test-Path -LiteralPath $btLog) {
      $btAge = ((Get-Date) - (Get-Item -LiteralPath $btLog).LastWriteTime).TotalMinutes
      if ($btAge -lt 10) { HourLine 'DarkCyan' ("BACKTEST RUNNING: {0}" -f (Get-Content -LiteralPath $btLog -Tail 1)) }
    }
    # BALANCE CHANGE SINCE THE LAST HOURLY (mirrored from the Mirror, 2026-11-30): this replaced the
    # live BAL chatter below. Same information, once an hour instead of on every five-cent move.
    # COLOR LAW (operator order 2026-12-11, AMENDED 2026-12-12): GREEN/RED belong to LIVE CASH TRADES
    # won/lost ONLY - and the hourly BALANCE delta now prints in the RESERVED super-dark shades
    # BalGreen/BalRed (#006400 / #8B0000), distinctly darker than the trade-result Green/Red so the
    # two can never read alike at a glance. Flat or first reading stays DarkCyan (status, no
    # direction). The +/- sign in the text carries the direction too.
    if ($balKnown -and $null -ne $bal) {
      $balNow = [double]$bal
      if ($null -eq $lastHourBal) {
        HourLine 'DarkCyan' ("BALANCE `${0} (first hourly reading - no change to report yet)" -f (BalTxt $balNow))
      } else {
        $balDelta = [Math]::Round($balNow - $lastHourBal, 2)
        $balCol = if ($balDelta -gt 0) { 'BalGreen' } elseif ($balDelta -lt 0) { 'BalRed' } else { 'DarkCyan' }
        HourLine $balCol ("BALANCE `${0} -> `${1}  ({2}{3})" -f (BalTxt $lastHourBal), (BalTxt $balNow), $(if ($balDelta -ge 0) { '+' } else { '' }), $balDelta)
      }
      $lastHourBal = $balNow
    $uTxt = if ($lastUnion) { " | UNION $($lastUnion.trades) settled $($lastUnion.win_rate)% WR" } else { '' }
    # SCOPED UNION (2026-12-09): the all-time TOTAL carries 186 rows from 2026-10-31..11-03 written by
    # the deleted stop_loss code (-$35.92), which made a book that is +$18.09 since 2026-12-01 read as a
    # loser on this one line. The scoped figure answers "am I winning NOW"; the all-time stays on the
    # line beside it and nothing is deleted. Cyan because it is a shadow/derived number, not cash
    # (CashColor law: green/red belong to real cash only).
    $scopeTxt = if ($lastUnion -and $lastUnion.since -and $null -ne $lastUnion.since.pnl) {
      $sp = [double]$lastUnion.since.pnl
      $spTxt = if ($sp -ge 0) { '+$' + $sp.ToString('0.00') } else { '-$' + ([Math]::Abs($sp)).ToString('0.00') }
      " | SINCE $($lastUnion.since.from.Substring(5)) $spTxt(n=$($lastUnion.since.trades) $($lastUnion.since.win_rate)%WR)"
    } else { '' }

    }
    HourLine 'DarkCyan' ("PULSE alive | bal `${0} | all_no `${1} (n={2}) | lanes `${3} (n={4}) | TOTAL `${5}{10}{11} | acct `${6} | lanes {7} on | uptime {8}m | boots {9}" -f (BalTxt $lastBal), (BalTxt $lastPnl), ($(if ($nb) { $nb.book.entries } else { '?' })), (BalTxt $lastLanePnl), $lastLaneCount, $totPnl, ($(if ($lastAcct -ne $null) { [Math]::Round($lastAcct,2) } else { '?' })), $lanesOn, [int]($lastUptime/60), $boots, $uTxt, $scopeTxt)

    # ---- FLUSH: one status block, once per hour - trades and shadow trades
    # printed above are live, chronological; only these status lines bunch. ----
    Line 'White' ("================ HOURLY REPORT {0}:00 ================" -f (Get-Date -Format 'HH'))
    foreach ($bl in $script:hourlyBuffer) { Line $bl.color $bl.text }
    Line 'White' ("================ end hourly report ================")
    $script:hourlyBuffer.Clear()
  }

  Start-Sleep -Seconds 5
}

