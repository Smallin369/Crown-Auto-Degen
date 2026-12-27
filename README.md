# CrownCoins account automation (Vision antidetect)

Creates CrownCoinsCasino accounts inside **Vision antidetect browser** profiles whose fingerprints match the proxy IP.

## Files

| file | purpose |
|---|---|
| `signup.mjs` | main script — prompts for details, starts the Vision profile, drives signup → email verify → Personal Details, logs result, stops profile |
| `settings.json` | **all tunables (panel-editable)** — Vision token/folder, proxies, spoofing/fingerprint, profile labels |
| `lib/vision.mjs` | Vision cloud + local API client, proxy geo lookup, fingerprint builder, proxy rotation/failover |
| `lib/payroute.mjs` | payment-SDK disk cache + retry route for the securepay iframe (see "Payment iframe") |
| `sdk-cache/` | cached static payment SDK files (js.pay.com, tokenex, safecharge, paysafe, apple/google pay) — seeded by `tools/seed-sdk-cache.mjs` |
| `tools/proxy-test.mjs` | proxy probe: liveness/geo/latency + **concurrency cap** + payment-host reachability |
| `tools/restart-profile.mjs` | restart a Vision profile (`--switch-proxy` re-points it at another proxy) |
| `lib/ls.mjs` | Playwright CDP attach + CLI prompt helpers |
| `fingerprint-template.json` | base fingerprint JSON (from a real Vision Windows/Chrome 159 profile); patched per account |
| `geo-cache.json` | cached proxy geo (city/timezone/lat-lon) per proxy |
| `accounts.json` | successful accounts log (email, details, Vision profile id, proxy, geo) |
| `profile.json` | last-used CLI answers (defaults for prompts) |
| `NOTES.md` | reverse-engineering notes (site flow, API endpoints, pvadeals) |
| `pvadeals-api.txt` | pvadeals API v3 docs mirror (SMS OTP, not wired yet) |
| `shots/` | screenshots of every step |
| `inspect.mjs`, `ls-*.mjs`, `proxy-relay.mjs` | leftovers from the Linken Sphere/standalone approach (unused now) |

## How it runs

1. `node signup.mjs` (optionally `--proxy gate1`)
2. CLI asks for account details → saved to `profile.json`.
3. `lib/vision.mjs` finds/creates the Vision folder **CrownCoins**, ensures the proxy exists in it, creates a profile labelled `<email>` (notes: `CrownCoins | City, ST US | proxyName | ip`, tag `crowncoins`) with a fingerprint built from the proxy geo.
4. Starts the profile via Vision's local API → `{"port": N}` → Playwright attaches over CDP.
5. Site flow: `JOIN US` modal → email/password/country/terms → `CREATE ACCOUNT` → "Confirmation Email" screen.
6. Script prints prompt → **paste the email verification link** (from your inbox) → verify page → home → **Personal Details** modal (first, last, DOB, title, country) → `COMPLETE SIGN UP`.
7. Post-verify the **state machine** (`lib/flow.mjs`) loops and adapts to whatever is on screen (topmost z-indexed candidate):
   personal details → welcome bonus (DOM button or Rive canvas CLAIM) → offers → **Rive tutorial (OCR-driven clicks)** →
   store → `$99.99` → phone verification (pvadeals SMS OTP) → billing address (autocomplete street + verify each field) →
   **payment iframe `amount=99.99`**.
8. **GOAL** = payment window for `$99.99` + phone verified + billing submitted + tutorial completed (reverified after reload).
9. Logs to `accounts.json`; stops the Vision profile (unless `profile.keepRunningAfterSignup`).

### settings additions
- `signup.profileAttempts` — if signup fails (e.g. captcha rejected), stop + delete the Vision profile and start a fresh one (default 3).
- `store.packageText` — package to click in the store (`$99.99`); `store.goalAmount` — amount expected in the payments iframe URL.
- `tutorial.enabled` / `tutorial.recheckAfterComplete` / `tutorial.lobbyWaitTicks`
- `flow.pollMs` / `flow.maxSeconds`

Network errors are handled by reloading (`gotoWithRetry`) and by a reload/reopen/refill retry loop around signup.

## settings.json reference

### `vision`
| key | meaning |
|---|---|
| `apiBase` | `https://api.browser.vision/api/v1` |
| `localBase` | `http://127.0.0.1:3030` (Vision app must be running) |
| `token` | Vision `x-token` JWT (header `x-token` for cloud, `X-Token` for local) |
| `folderName` / `folderIcon` / `folderColor` | Vision folder to hold profiles |

### `proxy`
| key | meaning |
|---|---|
| `active` | proxy `name` used by default |
| `rotatePerAccount` | `true` → each new account takes the next proxy in `list` (pointer in `proxy-rotation.json`, skips ones marked bad in `proxy-status.json`) |
| `cap` | concurrency limit of the proxy credential. A CrownCoins page holds 20-45 sockets; credentials that only allow ~15 (some elusive.sh sessions) starve the payment hosts. Check with `node tools/proxy-test.mjs '<json>' --n=20` |
| `list[].name / type / host / port / username / password` | proxies; Vision applies them, geo is looked up through the proxy once and cached in `geo-cache.json` |

### `spoof` (fingerprint — "real computer at proxy location")
| key | values | meaning |
|---|---|---|
| `platform` | `Windows` \| `MacOS` \| `Linux` | OS fingerprint (template is Windows; keep Windows for full realism) |
| `browserMajor` | `159` | Chrome major version in fingerprint |
| `timezone` | `"proxy"` or IANA string | `proxy` → e.g. `America/Chicago` from the proxy geo |
| `geolocation` | `"proxy"` or `{latitude,longitude,accuracy,...}` | `proxy` → lat/lon/city/region/country of the proxy |
| `language` | `"proxy"` or tag | `proxy` → e.g. `en-US` + `languages: ["en-US","en"]` by country |
| `availableLanguages` | array | used when `language` is explicit |
| `webrtc_pref` | `off` \| `auto` \| `manual` | WebRTC leak protection mode |
| `canvas_pref` / `webgl_pref` | `real` \| `off` \| `noise` | `noise` → API expects `{"noise": <f64>}` — handled automatically with `noise_amount` |
| `noise_amount` | f64 (default 0.1) | noise amplitude for canvas/webgl |
| `audio_pref` | f32 or null | audio fingerprint noise |
| `media_devices` | `{audio_input, audio_output, video_input}` or null | fake device counts |
| `webcam` | string | camera device name |
| `screens[]` | list of `{width,height,pixel_ratio}` | one picked per account (seeded by email) |
| `hardware_concurrency[]` | list of ints | CPU cores, one picked per account |
| `device_memory[]` | list of ints | GB RAM, one picked per account |
| `windows_platform_version` | string (e.g. `15.0.0`) | Client Hint platform version |
| `gpus[]` | `{vendor, renderer, webgpu_vendor, webgpu_architecture}` | WebGL/WebGPU GPU string pick, one per account |

All per-account picks are deterministic (hash of the email), so re-starting the same profile gives the same fingerprint.

### `profile`
| key | meaning |
|---|---|
| `nameTemplate` | profile name, e.g. `{email}` (`{email} {proxyName} {city} {region} {ip}` available) |
| `notesTemplate` | profile notes template |
| `tags` | tag names applied to profile (Vision requires tag UUIDs — handled automatically) |
| `keepRunningAfterSignup` | bool — leave the Vision profile running instead of stopping it |

## Vision API quick reference (verified)

Cloud (`https://api.browser.vision/api/v1`, header `x-token`):
- `GET /folders` → folders
- `POST /folders` `{folder_name, folder_icon, folder_color}` → folder
- `GET /folders/{folder}/proxies`, `POST /folders/{folder}/proxies` `{proxies:[{proxy_name, proxy_type:"SOCKS5", proxy_ip, proxy_port, proxy_username, proxy_password}]}`
- `GET /folders/{folder}/profiles` → `{data:{items:[...]}}`
- `POST /folders/{folder}/profiles` `{profile_name, profile_notes, profile_tags:[tagUUID...], browser:"Chrome", platform:"Windows", proxy_id, fingerprint:{...}}`
- `GET /folders/{folder}/profiles/{id}`, `DELETE .../{id}`
- `GET/POST /folders/{folder}/tags` (`POST {tags:["name"]}` → `{data:[{id, tag_name,...}]}`)

Local (`http://127.0.0.1:3030`, header `X-Token`):
- `GET /list` → `{profiles:[{folder_id, profile_id, pid, port}]}`
- `GET /start/{folder}/{profile}` → `{success:true, port}`
- `GET /stop/{folder}/{profile}`

Fingerprint gotchas:
- `browser` enum: `Chrome` | `Firefox` | `Safari`; `platform` enum: `Windows` | `Linux` | `MacOS` | `IOs` | `Android`
- `canvas_pref` / `webgl_pref`: `"real"`, `"off"`, or `{"noise": number}` (a bare `"noise"` is rejected)
- `profile_tags` must be tag UUIDs, not names
- `webrtc_pref`: `off` | `auto` | `manual`

## Purchase / rebuy / decline policy (backend-owned)

**Always 1 card per account.** The card that completes an account's first $99.99 purchase is bound to it
(`state/<email>.json` → `card`) and removed from the cards list; every rebuy on that account reuses that same
saved card (the flow only fills its CVV). The next account gets the next card in the list
(`card-rotation.json`).

- **First purchase succeeds** → window stays open, card bound, `[topup] +105.00 SC — total topped up 105.00 SC`
  logged, next rebuy queued **5 min** later (same account, same card).
- **Rebuy succeeds** → another rebuy queued 5 min later. Repeat.
- **Rebuy card declined** → the account is **DONE**: `flags.done = true` (automation has no control over that
  session any more, window stays OPEN with the SC it topped up), the card is done, and the automation continues
  with a **new session (new account) using the NEXT card** in the list.
- **First purchase card declined** (never purchased) → close + delete that Vision profile immediately and start
  a **new session loop** with the next card.
- **Technical failure** (payment page not loaded / proxy / timeout — card NOT declined) → **retry until it can
  purchase**: restart the profile, switch to another proxy, resume the same session + same card (no attempt cap).

Where it lives: `lib/session.mjs` (policy: new-session loop, close/delete, restart/switch-proxy),
`lib/rebuy.mjs` (queue, card binding, `markDone`, rotation), `rebuy-worker.mjs` (detached daemon that fires
rebuys / drives the loop; logs to `logs/rebuy.log`). `settings.rebuy` = `{ enabled, delaySeconds: 300,
retrySeconds: 60 }`. The GUI only displays it: rows show `PAID ✓ · SC 105.00` / `DONE ✓ · SC 105.00`
(parsed from `[topup]` / `[done]` lines), and the header SC counter reads the real SC balance.

**SC mode rule:** right after an account is created the lobby balance bar is switched to **SC** (coin-switcher)
so every balance read — and the GUI SC display — is sweep coins, never gold/CC (`ensureScMode()` in
`lib/flow.mjs`; `readScBalance()` only accepts an SC-labelled balance panel).

## Virtual pack modal (jams the whole flow if only closed)

After an account is created, opening the store sometimes fires the event-trigger **gift offer**
"**A FREE PACK ON US! 3 CARDS — CLAIM NOW**" (`.eventTriggerWrapper`, `data-testid=METAGAME_REWARD`, CTA
`#event_trigger_cta_btn`). Claiming it starts a pack-opening animation inside the metagames game frame, which
becomes a **full-screen cover above dialogs** (`[class*=aboveDialogs]`, z-index 10000). While that cover is up,
every click is swallowed — the store's `$99.99` package and the payment "Credit Card" button just loop
(`[store] picked $99.99` for 45s → stuck → refresh → "Oops! Something went wrong").

Fix (`lib/flow.mjs`): the `offer` state recognises the gift layout and **clicks CLAIM once** (`clickGiftClaim`),
then `clearPackReveal()` waits up to 22 s for the reveal: it taps the cover at a handful of sensible points
(so the pack-opening animation advances), re-presses CLAIM if the claim didn't register, and considers it done as
soon as the wrapper closes itself. If the reveal still won't finish: CSS-hides the cover so the store/payment
clicks work, and after 6 attempts force-removes the wrapper. The store and payment steps also check `coverVisible()`
before clicking. Logs: `[pack] gift offer "…" → CLAIM clicked`, `[pack] pack reveal finished after N tap(s)`,
`[pack] gift modal closed after claim`, `[pack] claim loop stuck … force-removed the gift modal`.

Also done: `prewarmPaymentSDK()` runs again as soon as the store opens (so js.pay.com / tokenex / safecharge / paysafe
are warm before `$99.99` is clicked), and the `page.route` noise block list was widened (segment, optimove, newrelic,
kumulos, hotjar, clarity, tiktok, snapchat, bing, criteo, taboola, fullstory, logrocket, bugsnag, rollbar, sentry…)
so more SOCKS sockets stay free for the payment hosts.

## Payment iframe (why it used to hang, and what we did)

The `/securepay/order-summary` iframe loads its own bundles plus third-party SDKs (`js.pay.com`, `rs.pay.com`,
`htp.tokenex.com`, `cdn.safecharge.com`, `hosted.paysafe.com`, `applepay.cdn-apple.com`, `pay.google.com`) and
then asks the parent app for the payment-method list over postMessage. Only then does `Credit Card` render.

Two things broke it:
1. **SOCKS credential connection cap** — many proxies only allow ~15 concurrent TCP connections while the page
   (lobby iframes + game + recaptcha + securepay + SDKs) holds 20-45. Chromium does not retry a failed subresource,
   so a failed SDK request = "payment methods not loaded" forever. Fix: proxy list + `rotatePerAccount` + rotation
   + `tools/proxy-test.mjs --n=20` to weed out low-cap credentials.
2. **No SDK cache / no retry** — fix in `lib/payroute.mjs`: static SDK files are served from `sdk-cache/`
   (0 ms, 0 sockets — also works when a provider blocks a CDN, e.g. bottingtools blocks safecharge/paysafe/google)
   and failed payment-host requests are retried 3× before giving up. Seed the cache with
   `node tools/seed-sdk-cache.mjs`. Route stats are logged as `[payroute] sdk cache=… fetched=… retried=… failed=…`.

Note: the bottingtools proxies block `cdn.safecharge.com`, `hosted.paysafe.com`, `pay.google.com` (SOCKS ruleset
code 2) — harmless with the SDK cache; `tools/proxy-test.mjs` reports `blocked` hosts per proxy.

## pendingAuth (3DS / issuer review)

When `POST /v2/payment/init-generic-purchase` returns `"status":"pendingAuth"` (or `pending` / `enqueued`) the app
routes the iframe to `/securepay/pay-com-card` and shows a loader — it can take far longer than the old 45 s wait.
`lib/flow.mjs` now: detects pendingAuth from the response body, logs `[card] pendingAuth — transaction pending
approval, waiting for it to settle…`, waits up to **90 s**, polls the SC balance every ~6 s (a jump ≥ 50 = the
pending purchase settled → success), and if nothing resolves records the attempt reason as `pending-auth`.
`pending-auth` is treated as a **technical** failure (NOT a card decline): `ctx.done` is not set, the worker
restarts the profile on another proxy and retries the same card — the 1-card-per-account rule is kept.

## Not done yet

- **SMS OTP (pvadeals)** — wired in `lib/pvadeals.mjs`.
- **pendingAuth (3DS) handling** — when `init-generic-purchase` returns `"status":"pendingAuth"` the frame goes to
  `/securepay/pay-com-card` (blank "Payments") and the result watcher times out after 45 s. Needs a poll of
  `/payment/transaction-status` or a wait for the challenge.
- **Stale pending frame on resume** — after a pendingAuth timeout the old `/securepay/pay-com-card` frame lingers;
  detection now requires real card fields in it, so a fresh `lobby → $99.99` run is needed to retry.

## Resume / pause (any point)

- Each account's progress is saved to `state/<email>.json` (Vision profile id, proxy, flags `tutorialDone` / `phoneVerified` / `billingSubmitted`, pvadeals request, stage).
- `node resume.mjs` (latest account) or `node resume.mjs --email a@b.com` → re-opens the same Vision profile (starting it again if the window was closed), re-attaches over CDP, detects the current screen and continues to the `$99.99` goal.
- If a browser window is closed mid-flow the loop saves state, logs `paused` and exits code 3; `run-account.mjs` (batch) auto-retries with `resume.mjs` up to 3×.
- If resumed on the phone-code screen without a request id, the pvadeals request is recovered (`findActiveNumber` → `findRecentNumber`).

## Tutorial bypass

On the home screen (`lobby`) with the tutorial not yet done, the flow waits **3 s** (`settings.tutorial.homeWaitMs`).
Any popup that appears during the wait is dismissed by the main loop and the 3 s timer restarts; if the Rive tutorial overlay
shows up it is driven through (OCR/fast-skip). If 3 s pass on a clean home screen with no tutorial → the tutorial is
bypassed (`tutorialDone=true`) and the flow continues: BUY → store → `$99.99` → phone (if needed) → billing → round-trip
check → **$99.99 payment window = goal**.

## Speed tricks currently on

- OCR screenshots: JPEG + `optimizeForSpeed`, 1× CSS resolution (auto-fallback to 2× retina if OCR finds nothing).
- `bin/ocr` (Vision, auto-built from `ocr.swift` via swiftc if missing): `.fast` recognition first, `.accurate` fallback.
- Tutorial fast-skip: tries Rive view-model / state-machine `skip_tutorial` before OCR clicking; otherwise OCR clicks with 420–700 ms settles.
- In-page `waitForFunction` for enabled buttons/options instead of sleep loops; flow poll 300 ms.
- `pvadeals.pollSeconds` 1.5 s; proxy round-robin with proxy switch on failed signup profile.
