# Feed the Kraken — Companion PWA (`AGENTS.md`)

## Project Overview
Serverless, end-to-end encrypted **tabletop companion PWA** for **Feed the Kraken (Essential Edition, 5–11 players)** in Polish (`pl`) and English (`en`), deployed as a static site on GitHub Pages (`https://maciekurb.github.io/kraken/`).

- **Stack:** React 19, TypeScript (strict), Vite 6, `vite-plugin-pwa` (Workbox `prompt` with automatic version checks on open/resume), `nostr-tools`, `qrcode`, Vitest (unit), Playwright (E2E).
- **Networking Model (NOT P2P):** Uses **Serverless Multi-Relay Nostr Pub/Sub** over standard `wss://` port `443` (`kind: 29777` ephemeral events). WebRTC/PeerJS and MQTT were completely removed — players never connect directly peer-to-peer and never expose IP addresses to each other.
- **Rules Reference:** Official Polish rulebook (`ftk_essential-edition_rules_pl-v1.5-1.pdf`) and player aid (`Feed_the_Kraken_Karta_pomocy_PL.pdf`) live in the repo root as source of truth for Essential Edition rules.

## Architecture & File Map
- **Authoritative Game Engine (`src/engine/`):**
  - `types.ts`, `rules.ts`, `gameEngine.ts` (+ `gameEngine.test.ts`): 100% pure state machine with **zero imports from `src/net/` or React**.
  - Covers 5–11 player setups (including 5-player random Sailor/Pirate split and 11-player blind starting Cultist), Map Actions (Cabin Search, Flogging, Cut Off Tongue, Feed the Kraken), and Anti-Tell Cult Rituals (Conversion, Gun Stash, Enlightenment).
  - Host stores `HostGameState` and projects per-player filtered `PlayerView` objects — **never send unredacted faction data to other players**.
- **Multi-Relay Nostr Transport & Cryptography (`src/net/`):**
  - `nostrRelayPool.ts`: Maintains up to 5 active relays from an 8-relay candidate pool (`DEFAULT_NOSTR_RELAYS`), verifies BIP-340 Schnorr signatures (`verifyEvent`), deduplicates `event.id` (512-entry ring), coalesces/staggers outbound publishes (`OutboundQueue`, 40 ms stagger), and auto-rotates relays that reject our kind. Supports emergency URL override `?relays=wss://a,wss://b`.
  - `nostrTransport.ts`: Host-authoritative star topology over Nostr relays. Supports manual 4-char room code (TOFU) and QR/invite link with pinned Host pubkey (`#h=<hostPubkey>`). Syncs via monotonic `stateVersion`, `RESYNC_REQ`, `HOST_AWAKE`, and idle-only 45s `HEARTBEAT`.
  - `roomCrypto.ts`: Two-layer encryption — `PBKDF2-SHA256` (50k iters) for obfuscated `roomTag` + `r2:` room handshake, upgraded to pairwise `secp256k1` ECDH (`getConversationKey`) → `HKDF-SHA256` → `AES-256-GCM` (`e2:`) for all private host↔client payloads. **Never add a plaintext fallback** (app requires HTTPS / Secure Context).
  - `localTransport.ts`: `BroadcastChannel` transport enabled via `?transport=local` for fast multi-tab local dev and Playwright E2E tests.
  - `sessionStore.ts` + `gameSession.ts`: Persists sessions, host state, and stable per-room `playerId` + secp256k1 keypair (`getOrCreateRoomIdentity`) so retries/reloads never create ghost lobby players. Deduplicates client actions by `actionId`.
- **UI, Mobile PWA & Themes (`src/screens/`, `src/components/`, `src/styles/`, `src/hooks/`):**
  - Screens: `HomeScreen.tsx`, `LobbyScreen.tsx`, `GameScreen.tsx`; phase modals in `components/phases/`.
  - `OverlayPortal.tsx`: All modals, bottom sheets, and phase overlays **must** render via `OverlayPortal` (portaled to `document.body` with ref-counted body scroll lock and `Escape` handling).
  - CSS (`theme.css`, `global.css`): Parchment (`light`) and Candlelight (`dark`) themes (`data-theme` on `<html>`, initialized pre-render in `index.html`). All CSS animations must end at `transform: none` so `position: fixed`/`sticky` descendants are never trapped. Preserve `#ios-top-edge-plate` in `index.html` and matching `html` background / `theme-color` (`#1d120c` light, `#110a06` dark) to prevent iOS standalone status-bar blur seams.
  - `useWakeLock.ts`: Uses `desiredRef` + `requestIdRef` so browser auto-release on backgrounding does not flip the toggle OFF and `visibilitychange` cleanly re-acquires.
- **Internationalization (`src/i18n/`):**
  - `translations.ts`: Add every user-facing string to **both** `pl` and `en` maps (enforced by `TranslationKey`).
- **Diagnostics & Privacy (`src/debug/`):**
  - `logger.ts` + `DebugLogPanel.tsx`: Ring-buffered logs exposed on `window.__FTK_LOGS__`. **Never log unredacted secret roles, faction assignments, private keys, or IP addresses**; keep sensitive fields in `REDACTED_KEYS`.
- **Versioning (`vite.config.ts`, `src/version.ts`):**
  - Build-time `define` injects `__APP_VERSION__` (from `package.json`) and `__APP_COMMIT__` (`git rev-parse --short HEAD`, falling back to `GITHUB_SHA` or `'dev'`), displayed as `vX.Y.Z (<sha>)` on Home, Settings, and Diagnostic Logs.

## Project Rules & Guardrails

### Networking & iOS Safari Resilience
- **Bundle Discipline:** Always import lightweight subpaths (`nostr-tools/pure`, `nostr-tools/nip44`) — never import top-level `nostr-tools` or `SimplePool`.
- **iOS Wake-Up Race (`1006`):** Both Host and Client must route `visibilitychange` / `pageshow` / `online` through `onAppResume()` (`VERIFYING` state + `REQ(limit:0) → EOSE` probe + queued outbound writes) so messages are never dropped into half-open sockets.
- **Peer Removal Cleanup:** Removing a player must always send `KICKED`, clear both `playerId ↔ peerKey` maps, and call `forgetPeer()` to prevent `connectedPeers` leaks.

### Versioning
- Always bump the app version in `package.json` (and keep `package-lock.json` in sync via `npm version patch|minor|major --no-git-tag-version`) whenever adding user-facing changes, features, or fixes:
  - `patch` (`x.y.Z`): bug fixes, tweaks, and maintenance updates
  - `minor` (`x.Y.0`): new backwards-compatible features
  - `major` (`X.0.0`): breaking changes

### Verification Before Committing
- `npm run typecheck` (`tsc --noEmit`)
- `npm test` (`vitest run`)
- `npm run build` (`tsc -b && vite build`)
- `npm run test:e2e` (Playwright — enforces full 6-player voyage, Wake Lock, overlays, and zero horizontal overflow at `390x844`)

### Deployment
- Pushing to `master` (or `main`) runs tests, builds the PWA, and publishes `dist/` to GitHub Pages via `.github/workflows/deploy.yml`.
