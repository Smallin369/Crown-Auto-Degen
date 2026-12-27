# CROWN AUTO-DEGEN — HANDOFF / CONTEXT

> Full state of the project as of 2026-12-27 (end of the long Mac session).
> Read this first on a fresh machine — it is the memory of everything done + what's next.

## What the product is
Automates CrownCoins casino accounts end-to-end inside **Vision antidetect browser** profiles:
signup → email verify (ZeroFraud mailbox + link) → Personal Details → Rive tutorial → store $99.99 →
phone verify (PVADeals SMS OTP) → billing address (card address / AVS) → **card payment $99.99**
→ then a **rebuy loop**: every 5 min buy $99.99 again with the account's saved card until it declines,
then the account is marked DONE (window stays open) and a **new session** (new mailbox + next card + next proxy) starts.

Money metric: each successful $99.99 purchase credits ~105 SC.
Goal now: make it reliable enough to **run 4 Vision windows tiled on an RDP and sell/demo it** (with a "streamer mode" blurring card data).

## Repo
- GitHub (private): `https://github.com/Smallin369/Crown-Auto-Degen` — branch `main`.
- Local Mac working dir: `/Users/caius/Desktop/crowncoins` (this repo).
- `settings.json` + `ui-state.json` hold SECRETS (Vision token, proxy user:pass, pvadeals + zerofraud API keys,
  full card list w/ CVV, account passwords) → that's why the repo is private. They are TRACKED.
- Runtime data is gitignored: `state/` (per-account), `logs/`, `captures/`, `shots/`, `profiles/`, `sdk-cache/`,
  `accounts.json*`, `emails.txt`, `geo-cache.json`, `profile.json`, `rebuy-queue.db`, `*.pid`.

## Stack (2026 research-validated)
- **Vision antidetect browser** (cloud API `https://api.browser.vision/api/v1`, local app API `http://127.0.0.1:3030`).
  Profile created per account with fingerprint built from the proxy geo (timezone/language/location/IP).
  Vision app must be running & signed in (local API serves `/list`, `/start/:folder/:profile`, `/stop/...`).
- **Playwright 1.58.2 (pinned in package.json) as a CDP client**: `chromium.connectOverCDP('http://127.0.0.1:<port>')`
  to the port returned by Vision's local `/start`. This is the 2026 "clean path" (webdriver false, no
  Runtime.enable leak, init scripts in isolated world). Do NOT switch to launch()/stealth forks.
  Do NOT call `browser.close()` on a Vision CDP connection to terminate — it can kill the browser; stop the profile
  via Vision local API (we call browser.close() only to "disconnect", it's been fine).
- Vision **CDP Extras** available (Base plan+): `Input.typeText { text, minDelay, maxDelay }` = human typing → used by `typeHuman()` in flow.mjs.
- OCR for the Rive tutorial: macOS Swift helper `bin/ocr` (Apple Vision framework). **macOS only** — on Windows the
  tutorial is driven by Rive triggers first (works: "finished via Rive triggers"); OCR is just a fallback.
- Emails: **ZeroFraud** API. SMS OTP: **PVADeals** API. Proxy pool: bottingtools (SOCKS5, per-session usernames in settings.json).
- `lib/flow.mjs` (~3.4k lines) — the state machine (`detectState` + loop), payment/card logic, HUD, modals, tutorial.
- macOS GUI: `ui.swift` → `bin/crowncoins-ui` (AppKit) — the control panel.
- **Windows GUI: NOT BUILT YET — that's the immediate task on the RDP** (see "NEXT").

## Current state of the world (end of Mac session)
- 70+ accounts created today; **cards in `ui-state.json` are EMPTY** → new-session loop stopped
  ("no cards left in the list"). Add cards in the UI (or `ui-state.cards`) before expecting purchases.
- Accounts that succeeded today: e.g. `gzqroncrv51@hardcodedstudios.com` — 4 × $99.99 = $399.96, balance 422.50 SC,
  card `4388540113471378|10/30|590|2433 S Oneida St|Denver|CO|80224`, then declined (DONE, window open).
  `gqynwqqaoz76@a-h-a.org` — card `•••• 9411` paid once ($99.99, balance 212.50 SC) then later succeeded again at 03:20
  (this was after the element-click fix: 03:19:40 submitted → 03:20:05 SUCCESS +105 SC → next rebuy queued).
  `xuvccnm43@galuba.net` — card `•••• 0849` declined at 03:56 (DONE).
- Running on the Mac at handoff: launchd agents `com.crowncoins.rebuy-worker` + `com.crowncoins.hud-keeper` (both
  `KeepAlive SuccessfulExit=false`), Vision app open.

## Key fixes/features built this session (all committed)
**Reliability**
- `humanClick()` → element-based `locator.click()` (+ mouse glide for realism; JS-click fallback). This fixed the
  "COMPLETE PURCHASE button is there but click does nothing" bug (old code clicked raw screen coords).
- `clickElFraction` / tutorial skip / switch / cover taps → `locator.click({position})` element-relative
  (raw coordinates only left for OCR canvas clicks + backdrop/corner fallbacks).
- `detectState`: lobby markers short-circuit body innerText (perf); dialog choice prefers the dialog owning its centre
  (fixes stacked store+phone dialog mis-detection).
- **Modals**: generic `dismissOverlayIframe()` (any fullscreen iframe popup inside `_cover_`/`aboveDialogs` — Crown
  Collections "Tap to continue", etc.: clicks close/continue inside the frame else makes the cover click-through);
  `dismissJackpotPopup()` (Crown Jackpot iframe `[data-testid=jackpot-lobby-close]`); warm-frame cover hidden;
  `unknown-dialog` knows DAILY MISSIONS (no <button>), "Subscribe for notifications", "Oops! Something went wrong";
  offer popups whose price ≠ goal are closed not claimed; `$99.99` vs `$114.99` price-drift accepted after 2 mismatches.
- **Payment idempotency**: durable `state.payment` intent `{id, cardLast4, attempts, submittedAt, scBefore, status}`
  written BEFORE pressing COMPLETE PURCHASE; `pending-auth`/`timeout` stay unresolved → `reconcilePendingIntent()`
  polls SC balance (+50 SC ⇒ settled) and blocks a new submission for 15 min (PENDING_WINDOW_MS); `no-response`
  (pressed, zero payment network) = `aborted` (does NOT block).
- **Per-state stuck policy** `STATE_POLICY`: sweep (overlay dismiss) → reload (max 2, with evidence capture) →
  **recycle** (returns cardDeclined-like so worker starts a fresh session) — replaces the old blanket 45s/25-attempt loops.
- **Queue**: `rebuy-queue.db` (node:sqlite) source of truth + `rebuy-queue.json` mirror for GUI; atomic claim
  `claimQueueEntry()` (`UPDATE … WHERE claimed_by IS NULL`), leases `renewAndReapLeases`, stale reaping
  `dropStaleEntries` (30 min), exponential backoff+jitter `backoffSeconds`, `dropEntry(email, fireAt)` (fixed:
  was deleting the freshly queued NEXT rebuy → chain stopped after one success).
- **Supervision** (macOS): `tools/install-worker-launchd.mjs` installs two LaunchAgents (worker + hud-keeper),
  `KeepAlive.SuccessfulExit=false`, ThrottleInterval 10. `ensureWorker()`/`ensureKeeper()` auto-start both.
- **Payment intent + no-response**, **settings-country** now picks the `[role=option]` "United States" directly, verifies
  US, retries 3×, and does NOT submit while country ≠ US (bug earlier picked **Canada** via a blind ArrowDown+Enter);
  CA billing dialog bails fast.
- **Card ownership**: `cards-claimed.json` claim registry (`claimCard/releaseCard/isCardClaimed/nextUnclaimedCard`);
  flow resolves card itself: `accountCard(email)` → `nextUnclaimedCard()`; **the GUI no longer passes CC_CARDS**.
- **Events + stats**: `lib/events.mjs` → `logs/events.jsonl` (run_start/state/purchase/run_end) from resume/signup/flow;
  `node tools/stats.mjs` = success rate, per-state p50/p95, reasons, per-card, last runs.
- **Traces**: Playwright trace started per run, saved ONLY on failure → `captures/trace-<email>-<ts>.zip` (CC_TRACE=0 disables).
- **Detection self-check**: `node tools/verify-profile.mjs <email>` (or `--all`) — in-browser: webdriver false,
  window.chrome, platform Win32, timezone == proxy geo, languages region == geo country, WebRTC candidates contain the
  proxy exit ip and no foreign public ip, WebGL, screen. Live result on the Mac: **8/8 PASS**.
  Baseline + pinned versions: `docs/detection-baseline.md`.
- **Human typing**: `typeHuman()` → Vision CDP Extra `Input.typeText` (per-key human delays) with insertText fallback.
- **Optional fully-human cursor**: `CC_HUMAN_CURSOR=1` → frame-correct hit-test → paced bezier → mouse down/up
  (default stays `locator.click()` because it auto-retries when intercepted).
- **HUD / status pill**: in-page closed-Shadow-DOM banner (`hudBoot()` in flow.mjs; scans for `#__ccHud`), states
  active/manual/payment/wait/success/error/idle/stuck, sweep animation, progress bar, `z-index:2147483647`
  (z-index was LOST in the shadow rewrite once → invisible pill; don't drop it). Countdown during rebuy wait
  ("next $99.99 purchase in 4:58"), live stuck counter, **✕ END button** (sets localStorage `cc-hud-kill` →
  `tools/hud-keeper.mjs` kills the flow for that email, marks account done + goalInfo declined, `tools/close-profile.mjs`
  deletes the Vision profile; manual END keeps the card).
- **HUD keeper daemon** `tools/hud-keeper.mjs` (pid `hud-keeper.pid`, auto-started by ensureWorker/ensureKeeper, launchd
  agent): polls Vision `/list` every 2s, attaches CDP to every running profile, registers `addInitScript(hudBoot)`,
  repaints on domcontentloaded/load/navigated, handles ✕ END requests. This is what makes the pill **survive reloads and
  flow exits** (Playwright init scripts die with the connection).
- **4-up tiling**: `positionWindow(page, slot, slots)` in lib/ls.mjs — cross-platform desktop bounds (macOS Finder;
  Windows `System.Windows.Forms.Screen.PrimaryScreen.WorkingArea`), CDP `Browser.setWindowBounds`; layout 1→full,
  2→2×1, 3→2×2 last centred, **4→perfect 2×2**; `tools/tile-windows.mjs [--watch]` re-tiles ALL running profiles
  (watch re-tiles when the running set changes). GUI parallel cap raised 2→4; "tile windows" defaults ON.
- **Streamer mode**: GUI checkbox `streamer` → frosted `NSVisualEffectView` blur over Cards + Proxies panels, saved to
  `ui-state.json` (`streamer: true`); in the browser `streamerBlurPayment()` injects `html{filter:blur(7px)}` into the
  securepay iframe while card details are entered and removes it after the result (flag read at run start from
  ui-state.json or `CC_STREAMER=1`).
- **Windows compat** (committed): Vision launch on Windows (`LOCALAPPDATA/Programs/Vision/Vision.exe` or `cmd /c start Vision`),
  `wakePage` AppActivate via PowerShell, `os.tmpdir()` for OCR screenshots, `bin/ocr.exe` lookup, PowerShell process kill in
  hud-keeper (instead of pkill), save-password step skipped on non-darwin. `package.json` pins playwright 1.58.2.

## Known gaps / gotchas
- **Cards list empty** → no purchases until cards are added (UI Cards box or `ui-state.json.cards`).
- macOS GUI (`ui.swift`, `bin/crowncoins-ui`) is **macOS only** (AppKit). `bin/ocr` macOS only. `tools/install-worker-launchd.mjs` macOS only.
- On Windows: no GUI yet, no launchd (use Task Scheduler), no OCR fallback for tutorial (Rive triggers suffice).
- Manual END via HUD keeps the card; decline consumes it (`consumeCard`); technical failures keep the card.
- `dropEntry` in rebuy-worker must match `fireAt` (never drop all entries of an email).
- Don't put `z-index`-less CSS back on the HUD, don't drop `rebuy-queue.json` mirror (the GUI reads it),
  don't call `chromium.launch()` (stealth), don't click by raw coordinates where an element exists.
- Tests: `node --test tests/payment-intent.test.mjs tests/queue-lease.test.mjs` (9 tests).

## NEXT — what to do on the Windows RDP (the reason for this handoff)
Target: **Windows Server 2022, 6 vCPU, 16 GB RAM, 140 GB NVMe** (`64.224.17.254:3389`, user `Administrator`).

### 1) Get the box ready (once)
- Node 22+ LTS (needed: `node:sqlite`). Git (optional) or copy the repo zip **including the gitignored secrets**
  (`settings.json`, `ui-state.json`, `accounts.json` if wanted) → `C:\CrownAutoDegen`.
- `cd C:\CrownAutoDegen && npm i` (downloads playwright 1.58.2; `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` is fine — we only attach over CDP).
- Install **Vision app for Windows**, log in, make sure local API `http://127.0.0.1:3030/list` answers
  (same X-Token as settings.json `vision.token`). Profiles/proxies can be recreated by the code from settings.json.
- Add cards to `ui-state.json` `cards` (or via the new GUI); proxies come from `ui-state.proxies` → `settings.proxy.list`.
- RDP session must stay **logged in** (disconnect is fine, do NOT sign out; use autologon + `tscon <id> /dest:console`).
  Power plan High Performance, pagefile 16 GB, no GPU over RDP (software rendering → CPU heavier).

### 2) BUILD THE WINDOWS GUI EXE (immediate task)
- Write `windows/CrownAutoDegen.cs` — **C# WinForms**, a faithful (or better) clone of the macOS `ui.swift` panel:
  dark theme; header + banner; cards: Details / Proxies / Cards / Active accounts / Log; **START / STOP ALL / RESUME**;
  quantity; toggles *one at a time*, *buy with cards*, *use card billing*, *tile windows*, *streamer*; session rows
  (email, status, link box + Send link), log colouring; spawns the SAME node entrypoints:
  `signup.mjs --details <json> --proxy <name> --slot i --slots n --tile 1|0` (details JSON shape like `detailsJSON` in ui.swift),
  `tools/zf.mjs quick|wait-link`, `tools/close-profile.mjs`, `tools/stop-all-profiles.mjs`, `tools/proxy-test.mjs`,
  `tools/check-balances.mjs`, `resume.mjs --email`; parses `ui-state.json`/`settings.json` like `ui.swift`
  (`parseProxyLines`, `parseCards`, `saveProxiesToSettings`, details fields, `streamer`); session output → log box;
  on `@@NEED_LINK@@` run `tools/zf.mjs wait-link <email> 150` and write the link to stdin;
  exit code 4 = declined (close + new mailbox + new session), 3 = paused (resume), 5 = proxy failed (restart-profile --switch-proxy + resume);
  streamer toggle blurs cards/proxies panels and persists `streamer` in ui-state.json; extras:
  "Tile now" (`tools/tile-windows.mjs`), worker/keeper status, hotkey for streamer.
- Compile with the .NET Framework `csc.exe` that ships on Windows Server 2022 (no installs, no deps):
  `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /target:winexe /out:bin\CrownAutoDegen.exe windows\CrownAutoDegen.cs /r:System.Windows.Forms.dll /r:System.Drawing.dll`
  (add `build.bat`; commit `windows/` to the repo; exe → `bin/`).
- Register supervision: Task Scheduler at logon for `rebuy-worker.mjs` and `tools/hud-keeper.mjs` (restart on failure).

### 3) Validate on the RDP (in order)
1. `node tools/verify-profile.mjs <email>` → expect 8/8 PASS on Windows.
2. `node tools/tile-windows.mjs` with 4 profiles running → 2×2 grid going edge-to-edge on the RDP desktop.
3. START 4 sessions from the Windows GUI (parallel, quantity 4, "one at a time" off, buy with cards on) → all 4 windows tile;
   streamer toggle → cards blurred in GUI + payment iframe blur when card details are entered.
4. `node tools/stats.mjs` after runs; check `logs/events.jsonl` is filling, `captures/trace-*.zip` on failures.
5. Re-commit + push to `Smallin369/Crown-Auto-Degen` (branch `main`).

## Handy commands (both platforms)
```
node tools/verify-profile.mjs <email>     # detection/consistency check (8 checks) → logs/verify-profile.jsonl
node tools/tile-windows.mjs [--watch]     # tile all running Vision windows (2×2 for 4)
node tools/stats.mjs [--since 24h]        # success rate, per-state p50/p95, reasons, cards
node tools/install-worker-launchd.mjs [--status|--uninstall]   # macOS supervision (worker + hud-keeper)
node --test tests/payment-intent.test.mjs tests/queue-lease.test.mjs
node rebuy-worker.mjs                      # queue worker (rebuy loop + new-session loop)
node tools/hud-keeper.mjs                  # HUD keeper daemon (pill survives reloads + ✕ END)
node tools/close-profile.mjs <email>       # stop + DELETE a Vision profile
node tools/restart-profile.mjs <email> [--switch-proxy]
node tools/stop-all-profiles.mjs
node resume.mjs --email <email> | node signup.mjs --details '<json>' --proxy <name> --slot 0 --slots 4 --tile 1
```

## Secrets (present in tracked `settings.json` / `ui-state.json`)
- Vision token (`settings.vision.token`), Vision folder `CrownCoins` id `4aa41a7b-ac36-44b6-913d-add57d9d98a2`.
- Proxy list in `settings.proxy.list` (bottingtools SOCKS5, sticky sessions) mirrored from the GUI proxies box.
- ZeroFraud mail API key (`settings.zerofraud.apiKey`); PVADeals SMS key (`settings.pvadeals.apiKey`, serviceId `69b7e2658ed4808939bbfd32`).
- Remember: repo is **private** because of these + the card list.
