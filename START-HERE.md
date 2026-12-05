# START HERE — clone this repo and bring the LIVE book back alive

This is the **real-money** book. `AWAKEN.md` is the memory (laws, history, what is proven);
this file is the mechanical path. If the two disagree, **the code wins** — and if a number is in
doubt, measure it. Never enter a number by hand.

Written 2026-12-04, after a wake-up path was proved end-to-end on the DRY book (fresh clone →
six law tests pass with no `npm install` → boot → verify).

---

## 0. READ THIS BEFORE YOU TOUCH ANYTHING

- **LIVE holds real positions.** `state.json` in this repo **is what the book owns**. Lose it and
  the book reboots believing it is flat while the exchange still holds contracts. Copy it first.
- **A blank balance is fail-closed, not broken.** If `/api/health` shows an empty `live_balance`
  or a non-empty `balance_error`, the book refuses to size. That is correct behaviour. Fix the
  credential or the read; do **not** "help" by writing a balance into state.
- **Hold to expiry.** `exit_law.js` gates every close path and strips
  `stop_loss`/`take_profit`/`trail_stop` at boot. Do not add one back.

---

## 1. WHAT YOU MUST CARRY BY HAND

| from the old PC | to the new PC | if you skip it |
|---|---|---|
| `D:\master.env` | `D:\master.env` | the book cannot sign a single request |
| `Kai-LIVE\state.json` | `Kai-LIVE\` | **the book forgets what it owns** — the worst outcome here |
| `Kai-LIVE\trading.db` | `Kai-LIVE\` | the settled LIVE ledger and every fee record |
| `Kai-Mirror\*` (sibling repo) | alongside | the paper book the evidence comes from |
| `%USERPROFILE%\.cline` | same path, Cline closed | chat history (local-only; there is no cloud sync) |

`state.json`, `trading.db`, `.env`, `node_modules` are git-ignored **on purpose**. `config.json`
**is** tracked — the risk config lives in git by operator order.

## 2. CLONE AND INSTALL

```powershell
cd C:\Users\<you>\GitReposMine
git clone https://github.com/RepoHere1/Kai-LIVE.git
git clone https://github.com/RepoHere1/Kai-Mirror.git
cd Kai-LIVE ; npm install      # deps: sqlite3, ws
```

## 3. PROVE THE LAWS BEFORE THE BOOK TRADES MONEY

```powershell
cd C:\Users\<you>\GitReposMine\Kai-LIVE
node exit_law.test.js      # allow-list, refusal, counter, neutralise, idempotence
node fees.test.js
node gateadj.test.js
node autopsy.test.js
node learn.test.js
node harvester.test.js
```

All six pass from a bare clone (no `npm install` needed for the pure-law tests). **If one fails,
stop** — never boot a money book on a broken law.

## 4. BOOT, THEN VERIFY — IN THIS ORDER

```powershell
.\start-live.ps1        # port 8788
```

```powershell
(Invoke-RestMethod http://127.0.0.1:8788/api/health).ok                 # True
(Invoke-RestMethod http://127.0.0.1:8788/api/health).live_balance       # MUST be non-empty
(Invoke-RestMethod http://127.0.0.1:8788/api/health).balance_error      # MUST be empty
(Invoke-RestMethod http://127.0.0.1:8788/api/tape-snapshot).opens       # positions the account holds
```

If the balance is stale or refused, force one re-anchor (this is a **read**, it costs 10 signed
tokens and cannot move money):

```powershell
Invoke-RestMethod 'http://127.0.0.1:8788/api/ops/sync-cash' -Method POST `
  -Body (@{force=$true} | ConvertTo-Json) -ContentType 'application/json'
```

Expect `ok:true`, a `cash` number, and `anchor_source:"rest"`, `anchor_age_ms:0`.

## 5. WAKE A NEW AGENT (paste into a fresh Cline session in this repo)

```
Read START-HERE.md, then AWAKEN.md in this repo, then section 12 of Kai-Mirror's AWAKEN.md.
You run two Kalshi books: THIS one is real money (port 8788), Kai-Mirror is the paper lab (8787).
Before any action: run the law tests in §3, boot, verify per §4, and report what you MEASURED.
The laws in AWAKEN.md outrank your opinion. Never fabricate a balance or a fee, never add a
stop or take-profit, never disable a lane, and never raise the read rate - the account refills
~17.6 tokens/s for both books and LIVE must keep room to read its own balance.
```

## 6. WHAT "ALIVE" LOOKS LIKE

| check | alive |
|---|---|
| `/api/health` | `ok:true`, `balance_error` empty, `balance_age_ms` under ~30 min |
| positions | `/api/tape-snapshot` → `opens` matches what the exchange holds |
| pacing | no sustained 429s; `start-live.ps1` sets `KAI_KALSHI_TPS=32` = **8 tokens/s** |
| tape | `[HH:MM:SS][LIVE]`, wins green, **orange `#FF7200` only on a new real open** |
| fills | new entries appear as orange `ENTER [<lane>] …` with risk/win and stake |

## 7. NEVER DO THESE ON THIS BOOK

1. Write, guess or "restore" a balance. The anchor is earned by a successful read, or it is blank.
2. Add a stop/take-profit/trail. The EXIT LAW exists because 181 pre-law fee exits cost $175.
3. Close or disable a lane. Cure it: smaller window, bigger sample (see Kai-Mirror's AWAKEN §12.1).
4. Fabricate a fee — the exchange books real fees here; `fees.js` is DRY-only.
5. Raise the read rate for throughput. Raise nothing; spend less (Kai-Mirror AWAKEN §12.4).
6. Revert an operator toggle. The button is absolute law.
7. Change a gate without pre-registering the hypothesis (`node gateadj_run.js open …` first).
