# Astro Starter Kit: Basics

```sh
npm create astro@latest -- --template basics
```

> 🧑‍🚀 **Seasoned astronaut?** Delete this file. Have fun!

## 🚀 Project Structure

Inside of your Astro project, you'll see the following folders and files:

```text
/
├── public/
│   └── favicon.svg
├── src
│   ├── assets
│   │   └── astro.svg
│   ├── components
│   │   └── Welcome.astro
│   ├── layouts
│   │   └── Layout.astro
│   └── pages
│       └── index.astro
└── package.json
```

To learn more about the folder structure of an Astro project, refer to [our guide on project structure](https://docs.astro.build/en/basics/project-structure/).

## 🧞 Commands

All commands are run from the root of the project, from a terminal:

| Command                   | Action                                           |
| :------------------------ | :----------------------------------------------- |
| `npm install`             | Installs dependencies                            |
| `npm run dev`             | Starts local dev server at `localhost:4321`      |
| `npm run build`           | Build your production site to `./dist/`          |
| `npm run preview`         | Preview your build locally, before deploying     |
| `npm run astro ...`       | Run CLI commands like `astro add`, `astro check` |
| `npm run astro -- --help` | Get help using the Astro CLI                     |

## 👀 Want to learn more?

Feel free to check [our documentation](https://docs.astro.build) or jump into our [Discord server](https://astro.build/chat).

## Local mock translation demo

The default static build omits the demo action. Build the demo-enabled output into a separate folder so `dist/` and the plain Astro preview remain unchanged.

PowerShell commands:

```powershell
npm run build:mock
npm run preview:mock
```

`npm run build:mock` sets `PUBLIC_ENABLE_MOCK_API=true` for the build and writes `dist-mock/`. `npm run preview:mock` serves that built directory with the local Cloudflare Pages Function in `functions/api/translate.ts` using project-local Wrangler at `http://127.0.0.1:8788/`.

The equivalent explicit PowerShell build and run commands are:

```powershell
$env:PUBLIC_ENABLE_MOCK_API = 'true'
npx astro build --outDir dist-mock
Remove-Item Env:PUBLIC_ENABLE_MOCK_API
npx wrangler pages dev dist-mock --ip 127.0.0.1 --port 8788
```

The UI enables the demo action only on a loopback hostname. Activation sends only the fixed JSON body `{"mode":"mock"}` to the same-origin endpoint `/api/translate`; audio, file details, and user text are never sent. The endpoint returns a fixed English sample and is not a real translation service. `PUBLIC_ENABLE_MOCK_API` is a public build flag, not a secret.

## Local tracked demo counter (Phase 3C.1)

This is an optional, local-only test counter backed by a SQLite Durable Object in a separate Worker (`workers/usage/`). It counts validated demo admissions. It is not provider usage, audio duration, unique visitors, billing, quotas, or rate enforcement.

Build the demo-enabled static output:

```powershell
npm run build:mock
```

Start the two sessions in separate PowerShell terminals. Start the Worker first, wait until it is ready, and then start the tracked Pages preview:

```powershell
# Terminal 1: Worker on 127.0.0.1:8790
npm run preview:usage:worker

# Terminal 2: tracked Pages preview on 127.0.0.1:8789
npm run preview:usage:pages
```

The tracked demo is at `http://127.0.0.1:8789/`. The Worker is closed to direct HTTP calls (it returns 404). The Pages Function reaches it only through the internal durable object binding `USAGE=UsageCounter@spanish-audio-usage-local`. `TRACK_MOCK_USAGE=1` is set only on the tracked Pages session; `npm run preview:mock` and the default build continue to work independently without the Worker.

Counter persistence lives under `.wrangler-usage-state/worker/v3/do/spanish-audio-usage-local-UsageCounter/` for the Worker and `.wrangler-usage-state/pages/` for the Pages session. Both directories are git-ignored and outside public assets. Keeping the same paths across restarts preserves the stored UTC day and accepted count.

Read the aggregate counter privately with a read-only local SQLite check; there is no HTTP admin, read, reset, increment, or debug route:

```powershell
node scripts/read-usage.mjs
```

The script prints the single row with `utcDay` and `acceptedCount`. The object creates one fixed row (`id = 1`) and uses the server clock inside the Durable Object to compute the UTC day. On the first accepted request of a new UTC day it replaces the previous day and starts at `1`. It stores no visitor history and receives no audio, filename, size, duration, transcript, IP address, request headers, credentials, or browser identifiers.

To restart with the same persistence path:

1. Stop the tracked Pages session, then the Worker (use Ctrl+C in each terminal).
2. Start `npm run preview:usage:worker`, wait for readiness, then start `npm run preview:usage:pages`.
3. Run `node scripts/read-usage.mjs` to confirm the count survived; the next valid demo request adds one.

To stop only the two new sessions safely from another PowerShell window without touching the Astro preview on 4323 or the ordinary mock preview on 8788:

```powershell
$targets = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
  $_.CommandLine -match 'wrangler\\bin\\wrangler\.js' -and (
    $_.CommandLine -match 'pages dev dist-mock.*--port 8789' -or
    $_.CommandLine -match 'workers/usage/wrangler\.jsonc.*--port 8790'
  )
}
foreach ($p in $targets) { taskkill /PID $p.ProcessId /T /F }
```

Prefer Ctrl+C for normal restarts so Wrangler unregisters the local Worker name cleanly. If a background session is force-stopped with `taskkill`, this installed Wrangler version can leave the local dev-registry entry stale for up to about 90 seconds before a new Worker with the same name registers; wait for that expiry before restarting the Worker, or restart both sessions after the entry clears.

Counting semantics:

- One admission is counted only after method, host, origin, content-type, body-size, and exact `{"mode":"mock"}` payload validation succeeds, immediately before returning the unchanged fixture.
- With tracking enabled, a missing `USAGE` binding or Worker failure returns HTTP `503` with no-store JSON `{"error":"usage_unavailable"}`; there is no silent success or in-memory fallback.
- A valid request already counted may stay counted if the browser cancels or loses the response. A manual retry is another request. There is no automatic retry or exactly-once billing guarantee.

Reusable tests:

```powershell
npm run test:usage
npm run test:usage:browser
```

## Local limited demo mode (Phase 3C.2)

This is an isolated local test mode with explicit admission limits. It is not production quota enforcement, billing, unique-person identification, upload, or live translation. Limits are kept in server-side policy (`workers/limited/src/policy.ts`):

- `2` accepted requests per synthetic client in any rolling 60 seconds.
- `5` accepted requests per synthetic client per UTC day.
- `90` accepted requests site-wide per UTC day across all clients.
- Daily counters reset at 00:00 UTC; the rolling minute window crosses midnight; an admission exactly 60 seconds old is expired.
- When multiple rules block a request, the longest applicable wait and a matching reason are returned.

For this loopback phase the client resolver returns one fixed synthetic key, `local-demo`, shared across tabs and browsers. Client-supplied IDs, forwarding headers, cookies, query parameters, or body fields are never used. This proves enforcement for a supplied client key, not identification of unique people. A future production resolver would need a trusted edge identity source and privacy review, and an IP-based rule can group unrelated visitors behind shared Wi-Fi or change a visitor's allowance when networks change.

Build the limited static output into its own folder, separate from the ordinary and tracked outputs:

```powershell
npm run build:limited
```

Start the two isolated sessions in separate PowerShell terminals, Worker first:

```powershell
# Terminal 1: limited Worker on 127.0.0.1:8792
npm run preview:limited:worker

# Terminal 2: limited Pages preview on 127.0.0.1:8791
npm run preview:limited:pages
```

Open `http://127.0.0.1:8791/`. The limited Worker is closed to direct HTTP (`404`). The Pages Function uses the internal binding `USAGE=LimitedUsageCounter@spanish-audio-usage-limited-local`, with server-only flag `LIMIT_MOCK_ADMISSIONS=1`; the server constant `local-demo` is the only client key passed to the limited Durable Object. The object name is `limited-demo-admissions:local:v1`, separate from the Phase 3C.1 count-only object. A limited admission never also increments the Phase 3C.1 counter.

Persistence lives under `.wrangler-limited-state/worker` and `.wrangler-limited-state/pages` (git-ignored, outside public assets). The bounded `demo_admissions` table stores only synthetic client labels and accepted timestamps for the rolling window/current UTC day; expired rows are pruned on a later admission attempt. No audio, file details, sample text, request headers, cookies, raw IPs, or real visitor identifiers are stored.

Read the limiter privately with a read-only local SQLite check; there is no HTTP admin, read, reset, admission, or debug endpoint:

```powershell
node scripts/read-limited-usage.mjs
```

To reproduce a 429 without touching the earlier 4323, 8788, 8789, or 8790 previews:

1. Open the limited preview at `http://127.0.0.1:8791/`, choose a local clip, and press **Run translation demo** twice quickly; both should return the fixed sample (`200`).
2. Press it a third time within the rolling minute; the response is `429` with `{"error":"client_minute"}` and a positive integer `Retry-After`. The UI shows the short-wait message and earliest retry time while preserving the clip and playback.
3. Reload the page, choose a clip again, and press the button; the server still returns `429` because the limiter state is server-side, not browser storage.
4. To reset the limited preview's own state later, stop only the 8791/8792 sessions and remove only `.wrangler-limited-state/` before restarting. Never remove `.wrangler-usage-state/` or touch the earlier preview processes from that directory.

Restart with the same limited persistence path by stopping the limited Pages session then the limited Worker (Ctrl+C), then starting `npm run preview:limited:worker` followed by `npm run preview:limited:pages`.

To stop only the two limited sessions safely from another PowerShell window without touching the earlier previews:

```powershell
$targets = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
  $_.CommandLine -match 'wrangler\\bin\\wrangler\.js' -and (
    $_.CommandLine -match 'pages dev dist-limited.*--port 8791' -or
    $_.CommandLine -match 'workers/limited/wrangler\.jsonc.*--port 8792'
  )
}
foreach ($p in $targets) { taskkill /PID $p.ProcessId /T /F }
```

Admission behavior:

- All Phase 3B request checks and the exact `{"mode":"mock"}` body remain required. Malformed or rejected requests consume zero slots and insert no limiter row.
- Successful responses keep the unchanged mock fixture and `Cache-Control: no-store` headers.
- Limited `429` JSON is `{"error":"client_minute" | "client_day" | "site_day"}` with a positive integer `Retry-After` in seconds rounded up, `Cache-Control: no-store`, and no permissive CORS headers. No internal errors, client keys, or site-wide counts are exposed.
- Missing or invalid tracking configuration, a missing `USAGE` binding, malformed/missing decisions, or storage/Worker failure returns safe no-store JSON `503` with `{"error":"usage_unavailable"}`; limited mode never falls back to an unrestricted response.
- A valid admission costs one slot even if the browser later cancels or loses the response. A manual retry is a new attempt; there is no automatic retry or exactly-once billing guarantee.

Reusable limited-mode tests:

```powershell
npm run test:limited
npm run test:limited:browser
```

## Audio validation rules (Phase 3C.3)

All clip inputs use one shared policy in `src/shared/audioPolicy.ts`, imported by the browser UI and available to Workers with no DOM, Node, or provider dependencies:

- Maximum size: **10,485,760 bytes (10 MiB)**, inclusive.
- Maximum duration: **60 seconds**, inclusive and unrounded. Exactly `60.000` is valid; `60.001` is over.
- File chooser, drag-and-drop, and finalized recordings use the same limits.
- UI labels (`10 MiB`, `60 seconds`, `1:00 max`) are derived from the same constants.
- Stable validation codes distinguish empty, oversized, too long, unconfirmed/unknown length, folder/multiple selection, obvious text/markup, image, positive video, unsupported/corrupt input, and browser-unplayable input.
- A valid existing clip and its playback/object URL are preserved when a replacement is rejected. A recording that exceeds a limit can remain available for local replay, but the demo action is blocked with a shorter-clip message.

Browser checks use a bounded 4 KiB header probe (`src/shared/audioHeader.ts`) before the existing media-element probe. The header probe rejects obvious text/HTML/SVG, image signatures (PNG/JPEG/GIF/WebP/TIFF/BMP/ICO), positively identified video containers/tracks (AVI/Theora/WebM video codec IDs/MP4 video sample entries/FLV) and basic RIFF/WAVE structural inconsistencies. File extensions and browser MIME labels are hints, not proof. The media probe observes `loadedmetadata`, `durationchange`, `loadeddata`/`canplay`, and `error` with a finite timeout and a duration-settle delay; `NaN`/`Infinity` are not treated as over-limit. Standalone imports with unresolved duration use one bounded seek fallback and are rejected as unconfirmed if it fails. Detection limits remain: container signatures do not prove a valid audio track; video tracks or codecs outside the bounded header window are not positively identified; browser codec support determines playability; encrypted/unknown compressed formats and malformed payloads beyond the header require the media element and can still fail at playback.

Recording duration uses actual final Blob bytes (including the last chunk) and, for recordings made by this session, a monotonic elapsed-capture fallback measured from recorder start to stop request. Finalization/stop latency is excluded; duration is never inferred from chunk count × timeslice. A known finite metadata duration over the limit is never overridden by the elapsed fallback. Over-limit recordings stay locally replayable where possible while the demo is blocked.

`/api/translate` remains mock-only: the same 1 KiB JSON-only, method/origin-checked endpoint accepting exactly `{"mode":"mock"}`. It receives no name, type, size, duration, audio, credentials, or validity flag and does not independently verify a local clip.

A separately tested server-side primitive (`src/shared/serverAudioValidation.ts`) is available for future real requests and is intentionally disconnected from `/api/translate`:

- `readBoundedAudioStream()` counts actual bytes while reading a stream even without `Content-Length`, rejects the over-limit chunk before retaining it, cancels the reader, and returns `too_large` or `stream_error`.
- `validatePcmWav()` / `validatePcmWavStream()` independently validate uncompressed PCM WAV in the well-defined subset: RIFF/WAVE, declared RIFF size, padded chunk offsets, one `fmt ` before one `data`, PCM format tag `1`, 16/18-byte fmt with zero cbSize when present, 1–8 channels, sample rate 1–384000, 8/16/24/32-bit widths, matching block alignment and byte rate, whole sample frames, positive finite duration, and the shared 10 MiB/60-second bounds. Duration is derived only from frames ÷ sample rate. It rejects inconsistent, truncated, ambiguous, unsupported-codec, and unaligned inputs.
- MP3, M4A, Ogg, WebM, FLAC, AAC, and compressed/float/multichannel-extensible WAV are not parsed by this server primitive yet and remain browser-playable where supported. Before any live audio upload, every accepted format needs independent server validation or a tested conversion to a supported format, plus multipart/header/time/size limits and production upload security review. No upload endpoint is enabled in this phase.

Reusable audio validation tests:

```powershell
npm run test:audio
npm run test:audio:browser
```

## Opt-in Cloudflare Turnstile test preview (Phase 3C.4)

This is an isolated, loopback-only Turnstile test profile layered before the existing limited-mode quota admission. It uses Cloudflare’s public dummy test sitekey/secrets and does not provide live bot protection. No production credentials are used or accepted in test mode, and live Turnstile mode is intentionally not enabled.

Create the ignored server-only local config file `.turnstile.local.env` (never commit it; never place the secret in browser code, URLs, or logs). Enter the official Always Pass dummy secret from the Cloudflare Turnstile testing reference when prompted:

```powershell
$secret = Read-Host "Official Always Pass Turnstile dummy test secret"
@(
  'TURNSTILE_PROTECTED=1'
  'TURNSTILE_TEST_MODE=1'
  'LIMIT_MOCK_ADMISSIONS=1'
  'TURNSTILE_EXPECTED_ACTION=translation_demo'
  'TURNSTILE_EXPECTED_HOSTNAME=127.0.0.1'
  "TURNSTILE_SECRET=$secret"
) | Set-Content -LiteralPath .turnstile.local.env -Encoding ASCII
Remove-Variable secret
```

Build and start the isolated Turnstile test preview in PowerShell:

```powershell
npm run build:turnstile

# Terminal 1: limited Worker on 127.0.0.1:8794, isolated registration/state
npm run preview:turnstile:worker

# Terminal 2: Turnstile Pages preview on 127.0.0.1:8793
npm run preview:turnstile:pages
```

Open `http://127.0.0.1:8793/`. The Pages launcher performs startup assertions before starting Wrangler: it validates the ignored server config, requires explicit protected/test-mode/limiter flags, a dummy test secret, action `translation_demo` and a loopback hostname, verifies `dist-turnstile` contains the matching public test sitekey/action/widget/notice and all eight route outputs, rejects static early Turnstile script tags, and scans the build output to ensure the configured secret is not present. The public test sitekey is `1x00000000000000000000AA` (visible Always Pass); the matching dummy secret stays only in the ignored local file and server environment. A future live configuration must use real credentials, reject dummy keys, verify the exact approved hostname and action, and enforce server verification on every translation route; none of that is enabled here.

Modeled Turnstile behavior:

- The 10 MiB/60-second audio policy, local playback/recording, replacement, example and quota behavior are unchanged.
- No Turnstile script or external request occurs on page load, file selection, playback, recording, static pages or normal preview modes. Only a deliberate **Run translation demo** click on a valid clip starts verification.
- The demo block tells the visitor beforehand that Cloudflare Turnstile will receive a verification request and that audio stays on the device. The script is loaded dynamically once per document with explicit rendering from `https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit`, action `translation_demo`, inline layout and compact widget sizing at small widths.
- Successful verification sends exactly one same-origin `POST /api/translate` with the unchanged `{"mode":"mock"}` body, credentials omitted, no referrer, no-store and the temporary token only in the dedicated `X-Turnstile-Token` request header. No token is placed in URLs, analytics, storage or logs. After every attempt (including 429/errors) the widget is removed/reset and the token discarded; manual retries require fresh verification. Repeated clicks, stale callbacks, cancellation, removal, replacement, recording start, mode change and page exit invalidate pending work without losing a valid clip.
- `/api/translate` first runs all existing method/host/origin/content-type/strict-payload checks. In protected mode it validates one single nonempty token header of at most 2048 characters (rejecting combined/duplicate/whitespace/overlong values), then calls fixed server-side `https://challenges.cloudflare.com/turnstile/v0/siteverify` with only `secret` and `response`, a finite timeout and redirects rejected. No audio, client headers/remote IP or optional fields are sent. Missing/malformed token → `400 {"error":"verification_token_invalid"}`; invalid/expired/duplicate challenge → `403 {"error":"verification_failed"}`; configuration/outage/timeout/invalid upstream → no-store `503 {"error":"verification_unavailable"}`. Missing token never falls through to an unprotected mode; failed verification does not consume a quota slot.
- Only after successful verification does the existing limited Durable Object admit once, preserving successful fixture headers and 429 reason/`Retry-After`. The Worker entrypoint remains closed to direct HTTP.
- In this dummy-key test mode, the Siteverify response is accepted on strict `success === true` without assuming dummy responses echo loopback hostname or action. Production-shaped hostname/action mismatch validation is implemented in the same verification primitive and covered with synthetic responses, but live mode is not enabled.

Tests:

```powershell
npm run test:turnstile
npm run test:turnstile:browser
npm run test:turnstile:external
```

`test:turnstile` runs deterministic offline configuration, token, Siteverify dependency-injection, Pages admission/zero-slot, production-shaped host/action mismatch and startup-guard tests. `test:turnstile:browser` runs offline deterministic browser/widget lifecycle tests with intercepted script and API responses (no external traffic). `test:turnstile:external` requires `.turnstile.local.env` and built `dist-turnstile`; it exercises the official widget and real Cloudflare Siteverify with public dummy keys on loopback using synthetic WAV audio, and reports redacted token evidence. External Cloudflare requests are the only new integration traffic; if network access blocks them, offline tests remain the deterministic baseline.

State lives under git-ignored `.wrangler-turnstile-state/` (separate Worker and Pages dirs). The test profile is isolated from prior previews on 4323 and 8788–8792 and their databases. To stop only the new 8793/8794 sessions from another PowerShell window:

```powershell
$targets = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
  $_.CommandLine -match 'wrangler\\bin\\wrangler\.js' -and (
    $_.CommandLine -match 'pages dev dist-turnstile.*--port 8793' -or
    $_.CommandLine -match 'workers/limited/wrangler\.jsonc.*--port 8794'
  )
}
foreach ($p in $targets) { taskkill /PID $p.ProcessId /T /F }
```

Prefer Ctrl+C for restarts. Force-stopping Wrangler can leave its local dev-registry entry stale for a short expiry period. To reset only this test preview’s limiter state, stop the 8793/8794 sessions and remove only `.wrangler-turnstile-state/` before restarting; never touch earlier state directories.

## Simulated provider circuit breaker test preview (Phase 3C.5)

This is an isolated, loopback-only, simulated provider-resilience profile layered after Turnstile verification and the existing limited admission policy. It does not enable a real translation provider, live credentials, audio upload, or production circuit breaking. The internal mock adapter returns the same fixed English sample and makes no external provider request or artificial delay on its default path.

Build and start the isolated Phase 3C.5 preview in PowerShell:

```powershell
npm run build:provider-circuit

# Terminal 1: limited Worker on 127.0.0.1:8796, isolated registration/state
npm run preview:provider-circuit:worker

# Terminal 2: provider-circuit Pages preview on 127.0.0.1:8795
npm run preview:provider-circuit:pages
```

`npm run preview:provider-circuit:pages` reuses the ignored `.turnstile.local.env` server-only test configuration and starts Wrangler with the extra server-only flag `PROVIDER_CIRCUIT_TEST=1`. The launcher performs the same Turnstile startup assertions before starting Wrangler: required protected/test-mode/limiter/dummy-secret/action/loopback values, matching public test sitekey/action/widget/notice in `dist-provider-circuit`, all eight route outputs, no static early Turnstile script tag, and no configured secret in the build output. `PROVIDER_CIRCUIT_TEST` is not a public build flag and is not accepted from requests. Without the flag, the existing Turnstile preview on 8793/8794 and its limited-only admission flow remain unchanged.

Modeled provider behavior:

- Provider state is separate from `demo_admissions`. The Durable Object adds a single bounded `provider_circuit_state` row and a bounded `provider_attempts` table (at most 512 rows; old finished rows are pruned first). Attempt rows contain only internal attempt id, synthetic client key, timestamps, kind (`normal`/`probe`), generation, outcome and report time—no audio, text, headers, cookies, raw IPs or real visitor IDs.
- The limited reservation and provider state update run in one synchronous SQLite transaction. After successful Turnstile verification, the Durable Object checks provider availability, then the existing client/site limits, and only then inserts one admission row plus one provider attempt row. Open/configuration/active-probe rejections and local limit denials insert zero rows; a locally limited client never occupies a half-open probe.
- The internal mock adapter is invoked once, outside the transaction, with an internal attempt id and generation. Its result is reported in a separate transaction; the admission is not counted a second time and is retained after timeout, cancellation or response failure. No automatic retry is performed.
- Defaults are in `workers/limited/src/providerPolicy.ts`: three consecutive transient failures open the circuit for 30 seconds; failed recovery probes double the cooldown up to five minutes; the provider deadline is 8 seconds and the probe lease is 15 seconds. A valid success resets consecutive failures; transient classifications are timeout, network, invalid upstream success and upstream 5xx.
- After cooldown, at most one eligible recovery probe is admitted globally. Contenders receive `503 {"error":"provider_unavailable"}` with a positive integer `Retry-After`; open rejections never extend the cooldown. Probe success closes and resets the circuit. Probe failure reopens with the next cooldown. Late, duplicate, unknown and expired-lease outcomes are ignored; an old-generation success can never close a newer open circuit.
- Simulated upstream throttling (`429`) returns the distinct `429 {"error":"provider_throttled"}` code with the provider's `Retry-After` (seconds or HTTP-date) without shortening it, falling back to 30 seconds only when the header is missing or invalid. Existing local limiter `429` reasons and retry values remain unchanged. Throttling and cancellation are neutral outcomes; a throttled or canceled probe releases its lease.
- Simulated provider credential failure (upstream `401`/`403`) returns generic `503 {"error":"provider_configuration_error"}` and locks provider calls in a persisted `configuration_error` state. Repeated requests stop before the adapter. Recovery is available only through the internal Durable Object operator method `recoverProviderConfiguration()`, not a public HTTP route, and persists across restarts. No credential cycling is implemented.
- Provider transient failures below or at the threshold return no-store `503 {"error":"provider_unavailable"}`; when the circuit is open the response includes the positive integer `Retry-After`. Failed configuration/storage/state validation fails closed with safe no-store JSON.
- The browser demo request timeout is 25 seconds, longer than the combined Turnstile verification and provider deadlines. Browser messages distinguish simulated provider outage, throttling, configuration error/generic outage, and timeout; known retry times are shown once without a ticking countdown. The clip and playback stay intact, old sample text is cleared, cancellation/stale responses are ignored, and retries always require a fresh Turnstile verification and manual click.

Tests and evidence:

```powershell
npm run test:provider-circuit
npm run test:provider-circuit:harness
npm run test:provider-circuit:browser
```

`test:provider-circuit` runs deterministic controlled-clock offline tests using Node SQLite for policy, circuit transitions, half-open races, stale/duplicate/expired outcomes, throttling, cancellation, configuration lockout/recovery, atomic limiter ordering, bounded attempts, adapter classification and Pages/Turnstile/provider integration. `test:provider-circuit:harness` runs an isolated Wrangler Durable Object harness against real SQLite to verify persistence across restarts, a 12-request concurrent probe race, stale generations, expired leases, exponential cooldown persistence and operator recovery. `test:provider-circuit:browser` builds a temporary isolated Turnstile UI, starts a local Pages preview, and deterministically intercepts script/API traffic for provider failures, throttling, timeout, cancellation, fresh verification, keyboard focus, responsive overflow and no-JS preservation. Fault outcomes are injected only through internal test dependencies/harness code—there are no public fault switches, diagnostic routes or request-driven mock behaviors. Results are written to the system temp directory as `phase3c5-provider-circuit-results.json`, `phase3c5-provider-circuit-harness-results.json` and `phase3c5-provider-circuit-browser-results.json`.

State lives under git-ignored `.wrangler-provider-circuit-state/` (separate Worker and Pages dirs) and is isolated from previews on 4323 and 8788–8794. To stop only the Phase 3C.5 sessions from another PowerShell window:

```powershell
$targets = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
  $_.CommandLine -match 'wrangler\\bin\\wrangler\.js' -and (
    $_.CommandLine -match 'pages dev dist-provider-circuit.*--port 8795' -or
    $_.CommandLine -match 'workers/limited/wrangler\.jsonc.*--port 8796'
  )
}
foreach ($p in $targets) { taskkill /PID $p.ProcessId /T /F }
```

Prefer Ctrl+C for restarts. To reset only this test profile's state, stop only the 8795/8796 sessions and remove only `.wrangler-provider-circuit-state/`; never remove earlier state directories or modify the earlier preview processes. This remains a simulated test profile: no real translation provider, provider credential validation, live circuit rollout, production Turnstile enforcement, billing, or real audio upload is enabled.

Production work intentionally not implemented here: real Turnstile credentials/sitekey, exact hostname/action checks against live Siteverify responses, trusted client identification instead of the fixed synthetic client, production rate/abuse controls, independent server validation for every uploaded format and multipart limits, privacy review, and live provider/translation integration.

## Local budget guard and usage monitoring preview (Phase 3C.6)

This is an isolated loopback-only test profile layered after Turnstile verification and the simulated provider circuit. It adds extended simulated admission caps, atomic admission guard state, an operator emergency stop, and a private read-only usage report. It is not production billing, real provider spend control, or live translation; every provider call remains the internal mock and all reservations are simulated.

Build and start the isolated preview in PowerShell (reuse the ignored `.turnstile.local.env` created for Phase 3C.4):

```powershell
npm run build:budget-guard

# Terminal 1: limited Worker on 127.0.0.1:8798, isolated registration/state
npm run preview:budget-guard:worker

# Terminal 2: budget-guard Pages preview on 127.0.0.1:8797
npm run preview:budget-guard:pages
```

Open `http://127.0.0.1:8797/`. `npm run preview:budget-guard:pages` validates the ignored server config and `dist-budget-guard` (including all eight route outputs, matching public test sitekey/action/widget/notice, no early Turnstile script, and no secret in the build), then starts Wrangler with server-only `PROVIDER_CIRCUIT_TEST=1` and `BUDGET_GUARD_TEST=1`. `preview:budget-guard:worker` serves only the Durable Object and returns `404` to direct HTTP. The Pages Function uses the binding `USAGE=LimitedUsageCounter@spanish-audio-usage-limited-budget-guard-local`; state lives under git-ignored `.wrangler-budget-guard-state/worker` and `.wrangler-budget-guard-state/pages`. Inspector ports are `9239` (Worker) and `9240` (Pages). Earlier previews on `4323` and `8788`?`8796`, their state, and their databases are untouched.

Fail-closed configuration and policy (`workers/limited/src/budgetPolicy.ts`):

- The budget profile is active only when `BUDGET_GUARD_TEST=1` and all existing Turnstile/limiter/provider-circuit test requirements hold: protected mode, Turnstile test mode, fixed mock admissions limiter, provider circuit test flag, official dummy secret, expected action `translation_demo`, and loopback hostname. Optional `BUDGET_EMERGENCY_STOP` accepts only `0` or `1`; any other value is invalid.
- Invalid or incomplete configuration, suspicious paid/provider credentials or endpoint keys, non-mock provider mode, enabled paid execution, or nonzero paid budgets fail closed with no-store `503 {"error":"budget_guard_unavailable"}` before any reservation. `BUDGET_EMERGENCY_STOP=1` is an operator-controlled server flag, not a public request field.
- Fixed policy values: profile `budget-guard-test`, provider mode `mock`, paid execution disabled, daily and monthly paid budgets `0` micro-USD, two requests per rolling client minute, five per UTC client day, 90 per UTC site day, eight site-wide starts per rolling minute, 1,620 simulated audio seconds per rolling hour, 5,400 simulated audio seconds per UTC day, 90 starts per rolling 24 hours, 5,400 simulated audio seconds per rolling 24 hours, and 60 reserved simulated seconds per accepted attempt. Future-duration estimates use a 10-second minimum rounded up to whole seconds. The illustrative reference rate is `$0.111` per audio hour (`111_000` micro-USD per audio hour): 60 seconds is hypothetically `$0.00185`, 5,400 seconds is `$0.1665`, while actual mock spend is always `$0.00`.

Modeled behavior:

- The Durable Object lazily adds `reserved_seconds` to legacy admission rows with a zero default only for the extended profile, retains 24-hour rows for the extended windows while legacy profiles keep their pruning, and records one admission row plus one attempt row atomically after the guarded checks. Denied requests add zero admission/attempt rows; a locally limited client cannot occupy a half-open recovery probe.
- Extended `429` JSON reasons are `site_minute`, `starts_24h`, `audio_day`, `audio_hour`, and `audio_24h`; each carries a positive integer `Retry-After` chosen from the longest applicable deadline and tie priority `site_day`, `client_day`, `site_minute`, `client_minute`, `starts_24h`, `audio_day`, `audio_hour`, `audio_24h`. Legacy reasons and messages remain unchanged.
- After successful Turnstile verification, `reserveBudgetAttempt` runs a single guarded transaction: emergency-stop check and state persistence, provider circuit availability/configuration, limiter evaluation, one atomic admission/attempt reservation, and pruning. Quota denial, open-circuit rejection, emergency stop, and configuration lock insert no rows. A reservation remains consumed after browser timeout, cancellation, or an ambiguous dispatch; there is no automatic retry. Requests that fail verification record only best-effort denial telemetry and make no reservation.
- The mock adapter is identified by an internal brand so Pages rejects injected/unbranded adapters before verification or dispatch, and requires the internal reservation/report/denial methods. Budget guard denial counters use allowlisted reasons in `budget_denial_counters` with UTC-day rollover and a cap of 1,000,000 per reason. Emergency state lives in the bounded `budget_guard_state` row.
- Budget guard `503` codes are `emergency_stop` (after fresh verification, no reservation made) and `budget_guard_unavailable` (configuration/runtime failure, no reservation made). The browser shows distinct messages for the five extended `429` reasons and both `503` codes, states that no paid provider is called and playback is unaffected, clears the prior sample, keeps the clip locally replayable, and requires a manual click with fresh Turnstile verification for each retry.

Private usage report (read-only local SQLite; there is no HTTP report/admin/debug route):

```powershell
npm run usage:report
node scripts/read-budget-guard-usage.mjs --json
node scripts/read-budget-guard-usage.mjs --state-root .wrangler-budget-guard-state/worker --worker-name spanish-audio-usage-limited-budget-guard-local
```

The report reads the default state path `.wrangler-budget-guard-state/worker` and default Worker name; it does not write state or call the network. It reports profile, UTC timestamp, current UTC day/month, next day/month rollover keys, database availability, emergency stop, configured mock mode and ceilings, circuit state, admissions and remaining allowances, rolling minute/24-hour usage, simulated audio seconds, hypothetical paid equivalent, actual `$0.00` mock spend, attempt summaries and mean completed latency, denial totals by reason/category, all configured limits, and capacity warnings at 50/75/90/100% (`capacity_reached` at 100%) per positive limit. Missing state or absent tables/observations are reported as `unavailable`/`null`, not `false` or zero usage. It prints no secrets, local paths, tokens, client IPs, audio, or raw request data. Example redacted report from a synthetic eight-client concurrent quota-race scenario:

```text
Budget guard usage report (budget-guard-test)
Generated: 2026-12-27T12:00:00.000Z
UTC day: 2026-12-27; UTC month: 2026-12
Rollover: next UTC day 2026-12-28T00:00:00.000Z; next UTC month 2027-01-01T00:00:00.000Z
Source: read-only state found (worker sample-budget-worker)

Budget status
  Emergency stop: inactive (updated 2026-12-27T12:00:00.000Z)
  Configured provider mode: mock; paid execution: disabled
  Paid ceilings: daily $0.00, monthly $0.00
  Actual mock provider spend: $0.00
  Hypothetical paid equivalent (reference only): $0.0148 today; $0.0148 in the last 24 hours
  Circuit: closed (generation 1, failures 0, probe inactive)

Admissions (UTC day 2026-12-27)
  Client local-demo daily: 1 used / 5 limit / 4 remaining
  Site-wide daily: 8 used / 90 limit / 82 remaining
Rolling windows
  Client rolling minute: 1 / 2
  Site-wide rolling minute: 8 / 8
  Site-wide rolling 24-hour starts: 8 / 90
  Reserved audio seconds: today 480 / 5400; rolling hour 480 / 1620; rolling 24 hours 480 / 5400

Provider attempts (UTC day 2026-12-27)
  Total: 8; successes 0; failures 0; throttled 0; canceled 0; unresolved 8
  Mean completed provider latency: unavailable

Denial counters (UTC day 2026-12-27)
  Total: 4; quota 4; emergency stop 0; verification 0; provider 0; other 0
  site_minute: 4

Configured limits and capacity warnings
  client_minute: 1 / 2 requests (1 remaining)
  site_minute: 8 / 8 requests (0 remaining)
  client_day: 1 / 5 requests (4 remaining)
  site_day: 8 / 90 requests (82 remaining)
  starts_24h: 8 / 90 requests (82 remaining)
  audio_hour: 480 / 1620 seconds (1140 remaining)
  audio_day: 480 / 5400 seconds (4920 remaining)
  audio_24h: 480 / 5400 seconds (4920 remaining)
  Warning capacity_50: client_minute at 50% (1/2 requests)
  Warning capacity_50: site_minute at 100% (8/8 requests)
  Warning capacity_75: site_minute at 100% (8/8 requests)
  Warning capacity_90: site_minute at 100% (8/8 requests)
  Warning capacity_reached: site_minute at 100% (8/8 requests)
```

Emergency stop and recovery:

1. While the budget-guard preview is stopped, add `BUDGET_EMERGENCY_STOP=1` to the ignored `.turnstile.local.env` file (ASCII line, no quotes required). Restart the preview with `Ctrl+C` in the Pages terminal (then the Worker terminal if you are restarting both), and start `npm run preview:budget-guard:worker` followed by `npm run preview:budget-guard:pages` so the Pages process reads the new server-only value. Do not commit `.turnstile.local.env`.
2. The next verified budget-guard request persists `emergency_stop=1` in the Durable Object transaction and returns no-store `503 {"error":"emergency_stop"}` with no simulated reservation or provider call; the clip and local playback remain intact. The persisted active stop survives Worker and Pages restarts. The report shows `Emergency stop: active`, and `emergency_stop` denial counts increase.
3. To recover, remove the `BUDGET_EMERGENCY_STOP` line (or set it to `0`) and stop/restart the Pages preview. Merely restarting does not clear the persisted row by itself: the next eligible request must pass fresh Turnstile verification, then `reserveBudgetAttempt(..., { emergencyStop: false })` updates the row to inactive before circuit/limiter evaluation proceeds. If the separate provider circuit is open or locked, its normal cooldown/configuration behavior still applies. To reset only this preview's state, stop only the `8797`/`8798` sessions and delete only `.wrangler-budget-guard-state/` before restarting.

To stop only the Phase 3C.6 preview sessions from another PowerShell window without touching earlier previews:

```powershell
$targets = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
  $_.CommandLine -match 'wrangler\\bin\\wrangler\.js' -and (
    $_.CommandLine -match 'pages dev dist-budget-guard.*--port 8797' -or
    $_.CommandLine -match 'workers/limited/wrangler\.jsonc.*--port 8798' -or
    $_.CommandLine -match 'pages dev dist-budget-guard.*--do USAGE=LimitedUsageCounter@spanish-audio-usage-limited-budget-guard-local'
  )
}
foreach ($p in $targets) { taskkill /PID $p.ProcessId /T /F }
```

Prefer `Ctrl+C` for normal restarts so Wrangler unregisters the local Worker name cleanly. Force-stopping can leave a stale dev-registry entry until Wrangler's short expiry; wait or use a fresh preview run.

Tests and evidence:

```powershell
npm run test:budget-guard
npm run test:budget-guard:harness
npm run test:budget-guard:browser
npm run test:provider-circuit
npm run test:turnstile
```

- `test:budget-guard` ran 93 deterministic offline checks covering policy/env/preview fail-closed rules, extension math, extended limiter windows and 24-hour retention/rollover, circuit admission ordering and emergency stop, branded adapter/stub rejection, Turnstile failure telemetry with zero reservation, actual `onRequest` budget flow with timeout/cancel ambiguity and no automatic retry, report absence/limits/warnings/redaction, 90 simulated one-minute admissions (5,400 reserved seconds, `$0.1665` hypothetical, `$0.00` actual mock spend), 91st-request denial, and persisted state.
- `test:budget-guard:harness` ran 13 checks against real Wrangler Durable Object SQLite in isolated temp state: failed/missing verification inserted zero admission/attempt rows; real Pages budget flow success; circuit opening, emergency stop persistence, restart persistence, and report state; a 12-way half-open probe race admitted exactly one probe; a 12-way quota race admitted exactly eight and denied four with zero denied rows; and quota/denial persistence across restart. The harness proves the real storage/transaction boundary with the deterministic mock provider and mocked Siteverify fetch only inside the isolated harness Worker.
- `test:budget-guard:browser` ran 44 checks in headless Chrome against a temporary isolated `dist` build with deterministic Turnstile/API interception: all five extended `429` messages and both `503` messages, preserved clip/playback and cleared old sample, fresh verification per manual retry, no auto-retry, no cookies/referrers/tokens in URL/storage, keyboard focus and Enter recovery, 360/768/1440 layouts with no horizontal overflow, compact widget, no-JS static preservation, no third-party translation requests, and all eight `noindex` routes returning `200`.
- Regression runs passed: `node tests/provider-circuit.test.mjs` (170/170), `node tests/turnstile-server.test.mjs` (14/14), `node --test workers/limited/src/limiter.test.mjs` (12/12). `npm run build:budget-guard` built `dist-budget-guard/` with the eight routes. The offline suite prints its checks to stdout; the real harness and browser suites write results JSON files to the system temp directory as `phase3c6-budget-guard-harness-results.json` and `phase3c6-budget-guard-browser-results.json`.

Files changed in this phase: `workers/limited/src/budgetPolicy.ts`, `workers/limited/src/limiter.ts`, `workers/limited/src/providerCircuit.ts`, `workers/limited/src/budgetGuard.ts`, `workers/limited/src/mockProviderAdapter.ts`, `workers/limited/src/index.ts`, `functions/api/translate.ts`, `src/scripts/mockTranslation.ts`, `src/scripts/localAudio.ts`, `scripts/read-budget-guard-usage.mjs`, `scripts/build-budget-guard.mjs`, `scripts/run-budget-guard-pages.mjs`, `scripts/turnstile-preview-config.mjs`, `tests/budget-guard.test.mjs`, `tests/budget-guard-harness.test.mjs`, `tests/budget-guard-browser.test.mjs`, `package.json`, `.gitignore`, and this `README.md`.

Limitations and production prerequisites (not implemented here): this is a single fixed synthetic client and simulated 60-second reservations, not metered audio/provider spend or billing; the mock provider never calls an external translation API; Turnstile uses public dummy keys and test mode; there is no dashboard, alert delivery, public stop/report route, authentication, or production deployment. Production would need real Turnstile credentials with live hostname/action validation, trusted abuse controls and identity/privacy review, a real metered provider with hard budget enforcement and provider-side caps, reconciled usage/ledger semantics, managed durable storage/backups, authenticated operator controls and alerting, and review of any legal/privacy obligations. No commits were made.

## Phase 3D: opt-in Spanish audio to English text (synthetic test profile and manual live profile)

This phase adds a separate `POST /api/translate-audio` endpoint and opt-in browser section. The default build still hides the section, keeps the existing mock `POST /api/translate` contract, and returns `404` from `/api/translate-audio`. No real Groq request was made, no real microphone was accessed, and the live profile was not started during automated verification.

### Profiles and isolated resources

- Offline synthetic test build: `PUBLIC_ENABLE_LIVE_AUDIO_TEST=true`, output `dist-live-audio-test/`, Pages `127.0.0.1:8799`, Worker `127.0.0.1:8800`, state `.wrangler-live-audio-test-state/`. The provider adapter returns the fixed text `See you tomorrow at three.` and never calls Groq. The UI says the result is synthetic, not a translation of the audio, and that no Groq request was made.
- Manual live build: `PUBLIC_ENABLE_LIVE_AUDIO=true`, output `dist-live-audio/`, Pages `127.0.0.1:8801`, Worker `127.0.0.1:8802`, state `.wrangler-live-audio-state/`. The UI states that the converted recording leaves the device and is sent to Groq after the explicit action, and that canceling after dispatch cannot recall the recording.
- Both public flags (or neither) disable the section. Both profiles also require `PUBLIC_ENABLE_TURNSTILE_TEST=true` with the official public test sitekey. Setups and state are isolated from earlier profiles; build/state folders and `.live-audio.local.env` are gitignored.
- The live profile fails closed unless all gates are present: `LIVE_AUDIO_ENABLED=1`, `TURNSTILE_PROTECTED=1`, `TURNSTILE_TEST_MODE=1`, official dummy Turnstile test secret, `TURNSTILE_EXPECTED_ACTION=translation_audio`, loopback `TURNSTILE_EXPECTED_HOSTNAME=127.0.0.1`, `LIVE_AUDIO_EXPECTED_HOST=127.0.0.1:8801`, explicit `LIVE_AUDIO_EMERGENCY_STOP=0`, a valid `LIVE_AUDIO_DISPATCH_CAP` (default `1`, max `1000`), owner acknowledgement `LIVE_AUDIO_FREE_PLAN_CONFIRMED=1`, and a server-only `GROQ_API_KEY`. The key must never use a `PUBLIC_` name, never be pasted into command history, and never be committed.
- The browser converts a valid final clip locally to canonical WAV (PCM format 1, 16 kHz mono signed 16-bit little-endian, single 44-byte header/chunk layout, no metadata). Before conversion it validates decoded duration; after resampling it verifies the rendered frame count and never truncates, pads, or overrides an over-limit result. Original bytes remain for local playback. Up to 60 seconds and 10 MiB are accepted; clips beyond the local limit remain available for playback where possible but cannot be submitted.
- A translated action requests fresh Turnstile verification with action `translation_audio`, then sends one same-origin `POST /api/translate-audio` with raw `audio/wav`, a temporary `X-Turnstile-Token`, credentials omitted, and no filename, duration, source, cookies, or multipart fields. The server enforces method/host/origin/media type/content length, reads the streamed body up to `1,920,044` bytes, rejects malformed, truncated, padded, trailing, compressed, or extra-chunk audio, verifies Turnstile before admission, and derives reserved audio seconds only from validated frames. Invalid requests reach neither the provider nor admission.
- The live adapter sends exactly one server-side `POST` to `https://api.groq.com/openai/v1/audio/translations` with Bearer auth and `FormData` fields: file `clip.wav`, model `whisper-large-v3`, response format `json`. It sends no language, prompt, redirects, fallback, automatic retries, or alternate accounts. Only `{ "mode": "live" | "test", "text": "..." }` is returned with `no-store` and `nosniff`; raw upstream errors are never echoed.
- Local quotas are enforced atomically per client and site: 2/client rolling minute, 5/client UTC day, 8/site rolling minute, 90/site UTC day, 90 starts/rolling 24 hours, 1,620 reserved audio seconds/rolling hour, and 5,400/UTC day and rolling 24 hours. New audio reserves `max(10, ceil(frames / 16000))` seconds; existing simulated rows are unchanged. Dispatched attempts stay reserved and are never auto-refunded.
- The live dispatch safety cap defaults to one provider dispatch and the count persists in the isolated Durable Object SQLite state across restarts. To deliberately raise it, stop the profile, update `LIVE_AUDIO_DISPATCH_CAP` in `.live-audio.local.env`, and restart; the raised cap is still checked against the persisted count. No public reset endpoint exists. A provider circuit (3 failures, 30–300 second cooldown, 30 second provider timeout, 45 second probe lease) limits repeated failures.
- No audio, transcript text, original filename, Turnstile token, or API key is logged by this implementation or included in the private report.

### Offline synthetic test preview (no Groq key required)

Use a separate terminal per process. The existing ignored `.turnstile.local.env` is reused for the test profile; it is validated and any `GROQ_API_KEY` or live-only flag is stripped from the synthetic test server environment.

```powershell
npm run build:live-audio-test
npm run preview:live-audio-test:worker
# In a second terminal:
npm run preview:live-audio-test:pages
```

Open `http://127.0.0.1:8799/`, choose a short Spanish audio file (or record locally), then press **Run synthetic audio test**. Expect the fixed text `See you tomorrow at three.` marked as a synthetic test result, not a Groq translation. Stop both processes with `Ctrl+C` in their terminals. The underlying launcher is `node scripts/run-live-audio-pages.mjs test` (and `node scripts/run-live-audio-pages.mjs live` for the live profile); both validate the local env file and built profile assertions before starting.

### Manual live profile (only after owner readiness)

Do not run automated tests against this profile and do not click Translate until you intend to send the converted clip to Groq. Confirm your own Groq account is on the Free plan and review Groq's current data/rate-limit documentation. This local implementation does not verify plan status or promise Groq retention behavior.

Create the ignored private server env file with blank key placeholder first (this command contains no secret):

```powershell
@'
# Local server-only settings for the manual live audio profile. Never commit this file.
LIVE_AUDIO_ENABLED=1
TURNSTILE_PROTECTED=1
TURNSTILE_TEST_MODE=1
TURNSTILE_SECRET=1x0000000000000000000000000000000AA
TURNSTILE_EXPECTED_ACTION=translation_audio
TURNSTILE_EXPECTED_HOSTNAME=127.0.0.1
LIVE_AUDIO_EXPECTED_HOST=127.0.0.1:8801
LIVE_AUDIO_EMERGENCY_STOP=0
LIVE_AUDIO_DISPATCH_CAP=1
LIVE_AUDIO_FREE_PLAN_CONFIRMED=1
'@ | Set-Content -LiteralPath .live-audio.local.env -Encoding ascii
```

Enter the key without putting it in shell history or echoing it. Paste at the hidden prompt; the value is appended to the ignored file as `GROQ_API_KEY=`:

```powershell
$secure = Read-Host 'Paste Groq API key (input hidden)' -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  Add-Content -LiteralPath .live-audio.local.env -Value ("GROQ_API_KEY=" + $key) -Encoding ascii
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
  Remove-Variable secure, ptr, key -ErrorAction SilentlyContinue
}
```

Check that the file is ignored (`git check-ignore .live-audio.local.env` should print the path) and never display its contents in logs or screenshots. Keep `LIVE_AUDIO_DISPATCH_CAP=1` until you deliberately decide to allow more dispatches.

Build and start only when ready (each command in its own terminal):

```powershell
npm run build:live-audio
npm run preview:live-audio:worker
# In a second terminal:
npm run preview:live-audio:pages
```

Open `http://127.0.0.1:8801/`, choose or record a short clip of 60 seconds or less, read the on-page disclosure, then press **Translate to English**. Complete the Turnstile step; one request is made for that action. A standard check phrase is `Nos vemos mañana a las tres`, whose expected meaning is `See you tomorrow at three.` Review any live text for names, numbers, dates, and negation before relying on it. The default cap allows one live provider dispatch; the next attempt is blocked until you deliberately stop, raise the cap, and restart. The live provider or circuit failures are shown as errors and are never replaced with authored example text.

Stop the live profile with `Ctrl+C` in the Pages terminal and then the Worker terminal. For a fail-closed emergency stop, stop the processes first, set `LIVE_AUDIO_EMERGENCY_STOP=1` in `.live-audio.local.env`, and keep the profile stopped; the live preview validator refuses to start with an active stop flag. To disable the live profile fully, stop the processes and remove `.live-audio.local.env` (and the isolated live state folder only if you intentionally want to discard its counters). Restarting without that file fails closed. Merely restarting the default build never enables the live endpoint.

To force-stop only the isolated live-audio processes from another PowerShell window without touching earlier previews:

```powershell
$targets = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
  $_.CommandLine -match 'wrangler\\bin\\wrangler\.js' -and (
    $_.CommandLine -match 'run-live-audio-pages\.mjs (test|live)' -or
    $_.CommandLine -match 'pages dev dist-live-audio(-test)?.*--port 880[01]' -or
    $_.CommandLine -match 'workers/limited/wrangler\.jsonc.*--port 880[02]'
  )
}
foreach ($p in $targets) { taskkill /PID $p.ProcessId /T /F }
```

Prefer `Ctrl+C` first. The synthetic profile uses ports `8799`/`8800`; the live profile uses `8801`/`8802`.

### Private aggregate usage report

The report reads the isolated SQLite state read-only and emits aggregate counters only; it does not include client identifiers, audio, filenames, tokens, keys, or transcript text.

```powershell
node scripts/read-live-audio-usage.mjs --profile test
node scripts/read-live-audio-usage.mjs --profile live
node scripts/read-live-audio-usage.mjs --profile test --json
npm run usage:report:live-audio -- --profile live
```

Use `--state-root <dir> --worker-name <name> --dispatch-cap <n>` for an explicitly isolated harness state. The report shows guard dispatch count and configured cap, rolling-24-hour admission rows and reserved seconds, per-window limit usage, attempt outcome summary/mean completed latency, circuit state, and UTC-day denial totals by reason. Stop the preview first if you want a stable snapshot.

### Tests, evidence, and limitations

```powershell
npm run test:live-audio
npm run test:live-audio:harness
npm run test:live-audio:browser
npm run test:live-audio:config
npm run build
```

- `test:live-audio` (offline deterministic suite): `274/274` checks pass, covering canonical WAV, policy/env fail-closed gates, adapter request shape and response limits, quota extensions and UTC/rolling windows, pending alternate-prune behavior, dispatch cap, circuit/emergency stop, stale/cancel outcomes, report redaction, and earlier-profile isolation.
- `test:live-audio:harness` runs `23/23` checks against real Wrangler Durable Object SQLite in isolated temporary state: synthetic profile success, verification-before-admission, canonical request validation, no admissions/attempts for rejected requests, default dispatch cap and persisted cap count/restart behavior with a deliberately raised cap, a 12-way concurrent quota race admitting exactly two and denying ten, admission retention pruning, and read-only report values/redaction. It mocks only Siteverify inside the isolated harness Worker and never calls Groq.
- `test:live-audio:browser` runs `116/116` checks in headless Chrome against isolated test- and live-style builds with deterministic Turnstile/API interception: canonical WAV body and exact same-origin headers, no filename/cookies/storage, synthetic and live-style result labeling, copy/clear with confirmation, denied verification, hold/cancel/stale suppression, over-limit and malformed rejection, 429 manual-retry guidance, WAV/MP3/M4A/Ogg/WebM fixtures where supported by Chrome/ffmpeg, 200% zoom-equivalent layout, deep links, no-JS sample, and 360/768/1440 layouts across all eight `noindex` routes.
- `test:live-audio:config` runs `16/16` checks for isolated paths/ports, fail-closed test/live env policy, default/conflicting-flag builds, live build copy/no-secret assertions, route validation, and ignored paths. `npm run build` confirms the default eight-page build still succeeds without the opt-in UI.
- Results JSON files are written to the system temp directory as `phase3d-browser-results.json` for the browser run. No test opened the live profile or contacted Groq.
- Not executed here: the manual live profile with a real `GROQ_API_KEY`, any real Groq transcription, real microphone capture, or a production deployment. The provider adapter's live path is exercised with deterministic mocked transport/policy tests; actual Groq response quality, account plan eligibility, retention, availability, and rate limits require owner verification. Production would still need real Turnstile credentials and hostname/action enforcement, authenticated operator controls and alerting, hardened abuse/identity/privacy review, managed durable storage/backups, provider-side spend caps and metering semantics, and legal/privacy review. The official references are `https://console.groq.com/docs/speech-to-text`, `https://console.groq.com/docs/rate-limits`, `https://console.groq.com/docs/your-data`, and `https://developers.cloudflare.com/turnstile/get-started/server-side-validation/`.

Files added or changed in this phase: `src/shared/canonicalWav.ts`, `src/shared/serverAudioValidation.ts`, `src/shared/turnstileConstants.ts`, `src/shared/turnstileServer.ts`, `src/scripts/audioConversion.ts`, `src/scripts/liveAudioTranslation.ts`, `src/scripts/liveAudioTranslationController.ts`, `src/scripts/localAudio.ts`, `src/scripts/turnstileClient.ts`, `src/components/TranslatorTool.astro`, `src/components/SiteFooter.astro`, `src/pages/index.astro`, `src/pages/contact/index.astro`, `src/pages/about/index.astro`, `src/pages/methodology/index.astro`, `src/pages/privacy/index.astro`, `src/pages/terms/index.astro`, `src/pages/guides/translate-spanish-voicemail/index.astro`, `src/pages/guides/translate-spanish-voice-messages/index.astro`, `workers/limited/src/liveAudioPolicy.ts`, `workers/limited/src/liveAudioGuard.ts`, `workers/limited/src/liveAudioAdapter.ts`, `workers/limited/src/providerCircuit.ts`, `workers/limited/src/index.ts`, `functions/api/translate-audio.ts`, `scripts/build-live-audio.mjs`, `scripts/run-live-audio-pages.mjs`, `scripts/live-audio-preview-config.mjs`, `scripts/read-live-audio-usage.mjs`, `tests/live-audio.test.mjs`, `tests/live-audio-harness.test.mjs`, `tests/live-audio-browser.test.mjs`, `tests/live-audio-config.test.mjs`, `package.json`, `.gitignore`, and this `README.md`.

## Phase 3D.2: simplified translator states

The translator card now renders one state at a time instead of stacking empty upload panels, sample prompts and result notices:

- **Empty:** one Spanish → English label, Upload audio / Record voice switch, one drop area with `Drop an audio file here`, `Choose audio file` and `Up to 60 seconds · 10 MiB max`, and a quiet `Try an example` link inside the tool. On phones, the choose action is ordered ahead of supporting copy. Record voice keeps the concise hint, timer, Start recording, Stop and Cancel with the existing microphone help.
- **Clip ready:** the drop zone and instruction paragraphs are replaced by a compact native audio player, shortened visual filename preserving the extension and full accessible name/title, duration and format, plus Replace and Remove. Replace reopens both input modes while keeping the previous clip; failed replacement or recording validation preserves the previous clip and keeps errors visible. Technical byte counts were removed from the UI.
- **Live action:** the live profile uses one primary `Translate to English` button with the exact disclosure `Cloudflare verifies your request. Your audio is sent to Groq for translation.` directly above it, plus one-request/no-retry and cancel-cannot-recall copy and a privacy link. The synthetic test profile remains clearly labelled and explains that no Groq request is made.
- **Pending and errors:** status regions show only concise relevant text (`Preparing audio…`, `Verifying…`, `Translating…` or `Uploading test audio…`) with Cancel, disable duplicate submission, and never show fake percentages. Hard-cap and provider errors keep the original clip and offer specific no-auto-retry guidance only when retry is meaningful.
- **Success:** language direction and compact test indicator stay outside the reading area; a small secondary New translation button sits in the top row; compact original playback stays above a hairline divider; then the English heading and prominent Copy text button, the complete pre-wrapped result text, a native Translation details disclosure (context, accuracy guidance, privacy link) and a separate secondary Clear text control. The empty uploader, tabs, sample controls, old Translate button and duplicate notices are hidden through state rendering, not contradictory copy.
- **Confirmations and focus:** Clear text and New translation confirm before discarding a result that may be unrecoverable under the one-request cap, never reset quotas or trigger a request, and Keep result leaves it intact. New translation releases the clip and result, restores Upload audio and focuses Choose audio file. Success announces briefly and moves the result heading into view only when needed, respecting reduced motion. Copy selects the exact text as a fallback when clipboard access is blocked.

Verification was limited to isolated temporary builds and mocked verification/provider transport; the running live preview, its state, real Groq calls and existing output directories were not used or changed. `test:live-audio:browser` now runs `116/116` checks, including empty/ready/recording/pending/error/long-result screenshots at 360/768/1440 px, 200% zoom-equivalent layout, long filenames, Replace, copy/fallback, confirmations, deep links, no-JS static sample, a separate live-style fixture with zero real provider dispatches, and all eight `noindex` routes. Existing offline/browser safety suites were rerun in isolated temp builds: audio validation `103/103`, Turnstile `76/76`, usage `50/50`, limited `63/63`, budget guard `44/44`, and provider circuit `26/26` after updating Tab-order assertions for the new Replace/native-player structure. Screenshots are in `screenshots/phase3d2/` (`01-empty`, `02-ready`, `03-recording`, `04-pending`, `05-error`, `06-result`, `06-result-zoom200`, `07-restored-empty`, and `08-live-style-result` at the applicable widths). No backend contract, limits, safety controls, secrets, live state, commit or deployment were changed.

