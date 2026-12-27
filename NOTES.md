# CrownCoins automation notes

## Flow (verified live)
1. `https://crowncoinscasino.com/` -> `[data-testid=lander-signup-btn]` opens "Create Account" modal.
2. Signup modal fields: `[data-testid=signup-enter-email-field]`, `[data-testid=signup-enter-password-field]`,
   react-select country (hidden `input[name=country]`, default US), `#terms-confirmation` checkbox,
   button "CREATE ACCOUNT". -> POST /v1/user/signup-gate, /v2/user/send-verify-mail
3. Captcha: Cloudflare Turnstile (`POST /v2/bot-check/turnstile`). Failure toast text: `auth/captcha-check-failed` -> retry.
4. Emails come from CrownCoins with link: `https://crowncoinscasino.com/auth/action?mode=verifyEmail&oobCode=...`
   -> page shows "Email Verification / Success! Your email was verified successfully"
5. Back on home page logged-in: "Personal Details" modal:
   - `[data-testid=personal-details-first-name-input]`
   - `[data-testid=personal-details-last-name-input]`
   - `[data-testid=personal-details-date-of-birth-input]` (masked, type DIGITS only MMDDYYYY)
   - `[data-testid=personal-details-title-select]` (Ms./Mr./Ms./Mrs./Other)
   - react-select country (default US) + hidden input[name=country]
   - button "COMPLETE SIGN UP" -> POST /v1/user/profile
6. After that: annoying tutorial / promo popups (can't always be skipped; tip: quickly press BUY COINS to glitch past it).

## SMS OTP provider
- API: https://app.pvadeals.com/developers
- API key: API-NwO49H8iyo0wNr7WJLgIPYZVxqNce2fw9akWG1ODGO3l6QNVfa

## Automation browser
- Spawned from LS2 helper Chromium binary with fresh profile `~/crowncoins/profiles/auto-1`
- Debug/CDP port: 9223 (user's own LS session was relaunched with 9222 and left alone afterwards)
- Proxy: local SOCKS relay `127.0.0.1:1081` -> gate1.elusive.sh:1080 (ujwp3dhv/arzfb58t)  [gate5: qe8p1b1z/nv31d004]

## PVADeals API v3 (verified with key, balance $3.85)
- Base: https://prod-v3.pvadeals.com  |  Header: `Authorization: Bearer API-NwO49H8iyo0wNr7WJLgIPYZVxqNce2fw9akWG1OGDO3l6QNVfa`
- Docs mirror: ~/crowncoins/pvadeals-api.txt
- CrownCoins Casino serviceId (USA): `69b7e2658ed4808939bbfd32`  (STR $0.45, LTR3 $1.45, stock STR 2565 / LTR 380)
- Key endpoints: GET /v3/api/balance, GET /v3/api/services/all?country=US (2 calls / 5 min),
  POST /v3/api/purchase {"services":[{"serviceId":"69b7e2658ed4808939bbfd32"}]},
  GET /v3/api/requests, GET /v3/api/request/:id, POST /v3/api/flag/:id

## Moved to Vision antidetect (2026-12-24)
- Vision 4.0.15 app must be running (local API 127.0.0.1:3030, cloud api.browser.vision with x-token JWT).
- Folder `CrownCoins` (4aa41a7b-ac36-44b6-913d-add57d9d98a2), proxies gate5 + gate1 created in it.
- Each account gets its own Vision profile named after the email, tagged `crowncoins`, notes with geo/proxy/ip,
  fingerprint auto-built from proxy geo (America/Chicago, Houston TX for gate5; College Station TX for gate1).
- Verified full E2E: Vision profile -> signup -> verify link -> Personal Details -> logged in -> profile stopped.
- Standalone LS clone (port 9223) and SOCKS relay (1081) no longer needed. LS session on 9222 still has debug port.
- See README.md for the full settings reference and API notes.

## Fixes (2026-12-26)
- **"no button" on saved-card rebuys** (`lib/flow.mjs`): the capture showed the payments iframe had been *removed
  from the lobby page* (modal closed itself) — not just a disabled button. Now: `paymentsModalState()` detects a gone
  modal, `reopenPaymentModal()` reopens it (BUY → package → wait for securepay iframe) and the SAME card is retried
  once (`CARDS:`/`cardTry`), reason `modal-closed` (technical, `lib/session.mjs` `isCardDeclined` knows it).
  Also `formReady` now accepts a prefilled readOnly `#cardNumber` (saved-card form) and logs which fields are missing,
  and the button wait is 12s with `absent|hidden|disabled|detached|ready` state logging.
- **proxy switch "could not create cloud proxy"** (`tools/restart-profile.mjs`): the POST body was a bare array; the
  Vision cloud API needs `{ proxies: [...] }` (like `lib/vision.mjs#createProxies`). Now: wrapped body + response logged,
  a match by `proxy_name` is reused, folder proxies are re-fetched once before creating, candidates are tried in order
  (one bad proxy no longer blocks the switch), and on success the new proxy is written to `state/<email>.json`
  (`proxy/ip/city/region/timezone`) + notes + fingerprint rebuilt from the new proxy geo.

## Idempotent payments + supervised worker (2026-12-26)
- **Payment intent** (`lib/flow.mjs`, persisted via `lib/runstate.mjs` → `state.payment`): one `$99.99` submission = one
  identity `{id, cardLast4, attempts, submittedAt, scBefore, status}` written BEFORE pressing COMPLETE PURCHASE.
  `status: submitting|pending|unknown|succeeded|declined|aborted`. `pending-auth` / `timeout` stay UNRESOLVED.
  A second submission is blocked while `unresolvedIntent(ctx)` is true (15 min settle window); the flow first
  reconciles against the wallet (`reconcilePendingIntent`: +50 SC ⇒ settled) — no more blind resubmits of the same card.
  Still-unresolved ⇒ no press, re-check queued in `rebuy.retrySeconds`.
  Tests: `tests/payment-intent.test.mjs` (node --test).
- **Worker supervision**: launchd LaunchAgent `com.crowncoins.rebuy-worker`
  (`node tools/install-worker-launchd.mjs [--status|--uninstall]`) — RunAtLoad, KeepAlive.SuccessfulExit=false,
  ThrottleInterval 10. Plus `ensureWorker()` in `resume.mjs`/`signup.mjs` as a belt-and-braces revive.
- **Queue leases + backoff** (`lib/rebuy.mjs` `renewAndReapLeases` / `backoffSeconds`, used by `rebuy-worker.mjs`):
  an entry is CLAIMED (`claimedBy` + `leaseUntil`, 720s) before the run, renewed while alive, requeued when the
  lease expires (worker crashed mid-run), and retried with exponential backoff + jitter (60s → 2× → cap 10 min).
  Tests: `tests/queue-lease.test.mjs`.

## Performance audit (2026-12-26, from flow*.log)
Measured from 3 644 intra-run log gaps (129.8 min total) + 32 resume runs (57.8 min):
- `[card]` = 52% of run time (1803s/3465s). Top sinks (line → wait until next log line):
  `[store] picked $99.99` 667s (255×, avg 2.6s) · `[card] waiting for payment options to load…` 642s (121×, avg 5.3s) ·
  `[card] submitted — waiting for the payment to resolve` 363s (21×, avg 17.3s) · `[card] nav: waiting for payment frame…`
  412s (9×+8×, avg 17-30s) · `[flow] lobby` 197s · `[bonus] canvas claim` 195s · `[flow] unknown` ~430s ·
  `[card] nav: clicked Credit Card` 166s (54×, avg 3.1s = waiting for the card form to load) ·
  `[flow] Ns clean home … reloading homepage` 155s (10×, avg 15.5s) · `[offer] close … no close el` 149s (310×) ·
  `[tutorial] no known step found, clicking centre` 126s (70×) · `[tutorial] rechecking completion after reload` 97s (10×) ·
  `[login] filling credentials` 108s (17×) · `[phone] SEND A CODE still disabled` 47s.
- Happy path (goal already reached, saved card): **44 s** — 17:51:42→17:52:26.
- Worst repeat offender: the **DAILY MISSIONS dialog has no <button>** → `unknown-dialog` corner-clicked 4 points in a ~53s loop
  then needed a page refresh (~20s more) → ~50-70 s per session.
- Second: the `$99.99` vs `$114.99` loop on accounts whose store no longer offers 99.99
  (`payment 114.99` → `amount 114.99 != 99.99` → offer `FOR $114.99` → CLAIM → … 29×) — still to fix.

Fixes applied now (lib/flow.mjs):
1. `unknown-dialog`: also finds close-ish elements (`[data-testid*=close]`, `[aria-label*=close]`, `[class*=close]`, `×` glyph) —
   DAILY MISSIONS is dismissed instead of corner-clicked; then Escape + backdrop click, and force-hide the dialog after 4 misses
   (was: infinite corner-click loop). Corner/outcome sleeps 700→350ms.
2. Payment nav loop: one `evaluate` per frame instead of 3-4, warm/game/recaptcha frames skipped, loop sleep 400→200ms,
   step cap 220→480 (keeps ~2 min wall time), payment-options poll sleep 600→250ms.
3. Result wait loop: 500→200ms poll (same 90s wall time: 180→450 ticks, retimed pendingAuth/balance checks) — ~1-2s faster per purchase.

## Performance batch 2 (2026-12-26)
- **$99.99 ↔ $114.99 loop fixed**: `giftOfferInfo()` now reports the offer's advertised `price`; in the `offer` state an offer whose
  price ≠ `store.goalAmount` is CLOSED instead of claimed (`[pack] offer is $114.99 (goal $99.99) → closing it instead of claiming`).
  As a safety net the `payment` state accepts a differing amount after 2 mismatches (`accepting $X as the goal`) so the flow can
  never ping-pong for a whole session again.
- **Tutorial double-check**: `settings.tutorial.recheckAfterComplete` → **false** (skips the ~10 s reload re-check; the tutorial
  state is re-detected on the next visit) and `homeWaitMs` 3000 → **1500**; post-goto wait 8 s → 5 s, settle 400 → 250 ms. (~15 s/session)
- **Proxy probe before profile start**: `startProfileWithFailover` now probes latency **in parallel** (8 at a time, 4 s cap,
  cached 6 h) instead of serially with curl -m 10 (~35 s → ~5-8 s when profiles need starting).

## Performance batch 3 (2026-12-26)
- **detectState was reading `document.body.innerText` on every tick** (~150-300 ms per call on the lobby, and it runs every
  pollMs+ work). Now: cheap lobby markers (`lobby-balance-bar` / `lobby-open-store-btn`) short-circuit → body text is only
  read when the markers are absent. (Every state poll got cheaper: lobby / unknown / store waits.)
- **stuck watchdog threshold**: `unknown` / `unknown-dialog` / `unknown-overlay` reload after **12s** instead of 45s
  (page that never settles is refreshed much sooner); other states keep 45s.
- **payment SDK pre-warm** now also fires once when the lobby is first reached (was only on the store dialog) → js.pay.com /
  tokenex / paysafe / paysafe preconnect warm before $99.99 is clicked.
- **card form**: field settles 260/240/280/340 → 180/160/200/220 ms and the pre-press settle 1000+300 → 350+200 ms —
  the button-ready poll (`payBtnState` up to 12s) already waits for validation, so the fixed 1.3s sleep was pure waste.
- **phone**: `SEND A CODE` enable timeouts 4000+5000 → 2500+3000 ms.

## Modal/popup audit + batch 5 (2026-12-27)
Handled states vs seen states: every `[flow] X` in the logs has a `case` — nothing falls to `default`.
The pop-ups that DID block us with no real handler:
- **DAILY MISSIONS** (`unknown-dialog`, [role=dialog], NO <button> at all) → now dismissed via close-ish element / × glyph,
  then Escape + backdrop click, then force-hide after 4 misses (was a 53 s corner-click loop + refresh).
- **Subscribe for notifications / "Be the first to know!"** (`unknown-dialog`, controls are div/span not button) → new
  text-matched branch in `unknown-dialog` clicks Not now/no thanks/later/×.
- **"Oops! Something went wrong…"** (`unknown-dialog`) → new text-matched branch clicks Try again/retry/ok/close.
- **welcome-bonus Rive canvas** (no DOM button) → canvas clicks with 1.5-1.9 s spacing (was 0.9 s → clicked 3× in 3 s);
  DOM variant now waits for the button/dialog to disappear instead of clicking again 3 s later.
- `MAYBE LATER` dialogs already matched the dismiss regex.
- captureCardEvent now also writes `dialog.html` (top dialog outerHTML ≤60 KB) — the 250 KB frame dump was truncating the
  modal markup, so stuck-dialog captures often had no dialog HTML. Next stuck capture will give us exact selectors.

Batch 5 (other proposals):
- `runToGoal` marks `ctx.__lastFullLoadAt = Date.now()`; every reload/goto updates it (7 sites). The lobby
  "clean home → reloading homepage to verify tutorial" reload is SKIPPED when the page was loaded < 30 s ago
  (`tutorial verify: skipped the homepage reload (page loaded < 30s ago)`).
- personal-details: `waitForFunction` for the first-name input before typing (4 s) — fixes `first: had "null"` + 17×
  `next/submit -> true` (68 s) + reload.
- settings-country: hides the dialog instead of a 27 s reload; react-select fallback ArrowDown+Enter when the option
  click fails (`picked {"ok":false}`).
- store: before phone verification, the `$99.99` pick is only clicked once per 8 s (`__prePhonePickAt`) — it only exists to
  trigger the phone dialog.
- billing: failed submit is retried immediately once.
- phone OTP: after VERIFY, waitForFunction for the "You're Verified" screen (cheap textContent, 4 s) instead of sleeping 900 ms.

## HUD banner v2 (2026-12-27, lib/flow.mjs)
`hudBoot()` (page addInitScript + page.evaluate) + `setHud(page, state, detail, opts)`:
- Rendered in a CLOSED Shadow DOM (`#__ccHud`, host div in documentElement) — page CSS can't touch it, `querySelectorAll` on the
  page doesn't see the HUD text. Styles are all inside the shadow root (`--c` colour var per state).
- Repaints from `localStorage['cc-hud-v2']` on EVERY document load (`page.addInitScript(hudBoot)` in runToGoal) → survives
  page reloads (the old #cc-hud vanished after reload until the next state change).
- States: active ● green (sweep + pulsing icon), manual ◆ amber (static), payment ▸ violet, wait ⏳ sky (countdown),
  stuck ⏳ amber (elapsed), success ✓, error ⚠, idle ●.
- Animations: top-edge sweep bar (transform, 1.9s) on working states; icon pulse (active/payment/stuck); flash on state change;
  bottom progress bar (2px) driven by countdown/stuck progress; `prefers-reduced-motion` disables them; no backdrop-filter.
- `detail === null/undefined` now CLEARS the sub-line (old bug: manual-hold left the previous card text). Detail wraps up to
  ~3 lines (was clipped at 110 chars).
- `{amt}` placeholder in HUD_ACTION uses `settings.store.goalAmount` (was hardcoded $99.99).
- **Rebuy countdown**: `scheduleNextRebuy(ctx, card, log, page)` now passes `{ until: fireAt*1000, total: delaySeconds*1000 }`
  → the page ticks `next $99.99 purchase in 4:58` + progress bar itself (1s in-page interval, no CDP traffic); at 0 it shows
  "due now, waiting for the worker…". Stuck state ticks elapsed seconds the same way (`{ since: stateSince }`).
- Manual hold: HUD `manual` + "automation paused — release to resume"; manual release restores the current state's action text.

## 2026-12-27 first successful validation run (09:11:13 START → 09:18:07 SUCCESS, card 1378, 105 SC)
Log scan findings & fixes:
- **Crown Jackpot popup iframe** (`game.crowncoinscasino.com/jackpot?dataTestId=jackpot-dialog-iframe`) renders fullscreen in a
  transparent cover (z 9999) and SWALLOWED clicks on Personal Details COMPLETE SIGN UP (69 s stuck, hit-test = IFRAME).
  `dismissJackpotPopup()` closes it via `[data-testid=jackpot-lobby-close]` inside the frame (fallback: pointer-events none on
  the cover), called before detectState (throttled 4 s) + at each card purchase. Detection: any frame url matching /jackpot.
- **Stacked dialogs**: detectState picked `store` while the small phone dialog sat on top (store hit-visible at its edges) →
  `[store] picked $99.99` ×4 (~11 s). Fixed: prefer the candidate that owns its CENTRE point.
- **76 s phone stall** (`[phone] SEND A CODE still disabled (tel="" checkbox=undefined)` 09:15:46→09:17:02): the Verification
  dialog was up before its `input[type=tel][name=phone]` existed; humanPaste's loc.focus/press/fill waited Playwright's default
  30 s each. Fixed: waitForFunction for the tel input (8 s) + explicit 2.5 s timeouts in humanPaste.
- **35 s signup stall** between "Filled email" (09:11:48) and "CREATE ACCOUNT: clicked" (09:12:23): the reCAPTCHA token wait
  loop ran 20 iterations but each page.evaluate on the busy page took >1 s → 35 s without the token ever appearing.
  Fixed: wall-clock bounded (4 s cap).
- **personal-details wait** after a reload: `first: had "null"` (dialog detected before inputs mounted) → waitForFunction
  4 s → 10 s.
- **billing** `submit -> true` then `submit -> false` on the next tick (dialog already closed) → counts as submitted now.
- Confirmed live: HUD countdown works (`WAITING FOR NEXT BUY · next $99.99 purchase in 2:09`, progress bar 57%),
  zerofraud link delivered in 3 s, payment intent/settle path intact.
