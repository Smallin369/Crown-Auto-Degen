# AGENTS.md — start here

This repo is **Crown Auto-Degen**: Vision antidetect browser + Playwright automation for CrownCoins accounts
(signup → verify → details → tutorial → $99.99 → phone OTP → billing → card payment → 5-min rebuy loop).

**READ `docs/HANDOFF.md` FIRST** — it is the complete memory of the project: architecture, every fix, the current state,
gotchas, and the Windows/RDP task list (build `windows/CrownAutoDegen.cs` → `bin\CrownAutoDegen.exe` with csc.exe).

Quick facts:
- Node 22+ · `playwright` pinned 1.58.2 (CDP client only: `chromium.connectOverCDP` to Vision's port) · Vision desktop app must be running (local API 127.0.0.1:3030).
- Secrets (Vision token, proxy creds, zerofraud/pvadeals keys, cards) live in tracked `settings.json` + `ui-state.json` → repo stays private.
- macOS GUI: `ui.swift` → `bin/crowncoins-ui`. Windows GUI: to be built (see HANDOFF).
- Tests: `node --test tests/payment-intent.test.mjs tests/queue-lease.test.mjs`.
