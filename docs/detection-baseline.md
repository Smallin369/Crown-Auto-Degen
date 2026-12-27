# Detection baseline (pinned, must be re-measured on any stack change)

Detection results are **version-coupled** (Playwright init-script world, V8 inspector behaviour, Chrome flags).
Pin the versions below; after ANY change to Playwright / Vision / Chrome run `node tools/verify-profile.mjs <email>`
on a fresh profile and update the table.

| component | pinned version |
|---|---|
| playwright (npm, symlinked global → `node_modules/playwright`) | 1.58.2 |
| Vision app | 4.0.15 (local API `127.0.0.1:3030`) |
| Chrome in Vision profiles | `major: 159` (per Vision profile) |
| Node | 25.x |

Driving mode: **`chromium.connectOverCDP(http://127.0.0.1:<port>)`** to a profile started via Vision's local API
(real headed Chrome; Vision owns flags/fingerprint/proxy). This is the 2026 "clean path": navigator.webdriver false,
init scripts run in the isolated world (no Runtime.enable / mainWorldExecution leak).

Checks run by `tools/verify-profile.mjs` (per profile):
- navigator.webdriver === false
- window.chrome present, navigator.platform = Win32
- Intl timezone === proxy geo timezone (ip-api through the proxy)
- navigator.languages includes the proxy geo country (e.g. `en-US,en` for US)
- WebRTC ICE candidates contain the proxy exit ip and NO foreign public ip (no real-IP leak)
- WebGL renderer string present, screen >= 1024x600

Baseline record: `logs/verify-profile.jsonl` (gitignored; JSON per run with all values + verdict).

## Known stack facts (from 2026 research)
- connectOverCDP avoids the Runtime.enable leak in current builds; `chromium.launch()` can re-introduce it.
- Stealth forks (Patchright etc.) patch Playwright-launched contexts only; not used here.
- WebRTC can leak the real IP even with a proxy set → checked explicitly by verify-profile.
- Do NOT call `browser.close()` on a CDP connection to a Vision profile (it can terminate the browser) — stop the
  profile via the Vision local API (`/stop/:folder/:profile`).
