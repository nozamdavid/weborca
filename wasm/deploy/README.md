# WebOrca staging container

Production builds default to `VITE_COEP=credentialless`. Supported Chromium browsers can then
load MakerWorld thumbnails directly from the CDN when the page is cross-origin isolated. Other
browsers and explicit `VITE_COEP=require-corp` builds use the same-origin thumbnail proxy.
The app must be built for the policy the server sends. `compose.staging.yaml` passes one `ORCA_COEP` value
(default `credentialless`) to both, so rebuild with `--build` after changing it. Without Compose, the image sends
the policy of its `VITE_COEP` build argument unless `ORCA_COEP` is set. `server.mjs` outside the image defaults to `require-corp`.
The build default is checked by `wasm/tests/node/coep-default.test.mjs`.

By default, one container serves the built web app on port **8080**, accepting `weborca.noz.am`.
There is no Caddy, TLS service or LAN printer gateway running in the container; hosted cloud
adapters require explicit opt-in as described below. Slicing runs in browser
WASM; autosave stores recovery 3MF files in the browser's IndexedDB. The HTTP server sends the
COOP/COEP headers needed for multithreaded slicing.

## Model thumbnail proxy

MakerWorld thumbnail requests use `/_model-thumbnail/v300?url=...`. MakerWorld's transformed URL returns a bounded WebP, and the server serves a WebP up to 300 px a side directly. PNG, JPEG, GIF and larger WebP images are fitted into 300x300 WebP with `/usr/bin/convert`, one at a time to limit memory. The image includes ImageMagick for this; a server started outside the image needs it installed, or those images return 502. A WebP over 16 megapixels is refused.

## Model catalog proxy

By default the server has no catalog route and the Models tab reads `https://models.noz.am` directly, so that service must allow your app's address (CORS). To send catalog requests through this server instead, set:

- `ORCA_MODEL_CATALOG_PROXY=1` serves the read-only `/catalog-api/*` routes and announces them to the app in `/app-config.json`. It requires `ORCA_PUBLIC_ORIGIN` and accepts requests from that origin only. `catalog-proxy.mjs` must sit next to `server.mjs`, as it does in the image; the server does not start when it is missing.
- `ORCA_MODEL_CATALOG_UPSTREAM` is the HTTPS address the proxy reads (default `https://models.noz.am`).
- `ORCA_MODEL_CATALOG_API_URL` announces another catalog address to the app: an HTTPS URL, or `/catalog-api`. The proxy sets it to `/catalog-api` when unset.

The app reads the announced address wherever it is served, `https://weborca.noz.am` and loopback addresses included. A build made with `--build-arg VITE_MODEL_CATALOG_API_URL=…` uses that address instead. `compose.staging.yaml` passes none of these settings; add them in an override file.

## Optional alpha access

On the authenticated admin page, **Open slicer** issues a separate app token/cookie without creating an invite. Its deadline is the authorizing admin session's original 8-hour expiry. Admin logout or a server restart (including password rotation) invalidates that access and closes owned connections; ordinary app logout leaves admin management signed in. Password changes require restart. Tester/app tokens cannot authorize admin launch or management.

Gating requires both build-time `VITE_ALPHA_GATE_ENABLED=1` and runtime `ORCA_ALPHA_GATE_ENABLED=1`. From the repository root, the build command is:

```sh
VITE_ALPHA_GATE_ENABLED=1 npm --prefix wasm/app run build
```

This produces `wasm/app/dist`, including the independent public bootstrap and packaged `alpha-access.mjs`. The compiled modules from [Build and run](#build-and-run) must exist. Docker supports `--build-arg VITE_ALPHA_GATE_ENABLED=1`; the base Compose file supplies neither this build arg nor alpha runtime configuration, env file or durable-state mount, so an operator override is required.

Set the following on the server process:

- `ORCA_ALPHA_GATE_ENABLED=1` enables runtime authorization.
- `ORCA_ALPHA_GUEST_SLICER_ENABLED=1` explicitly opens `/slicer` to public guests on a gated server (default closed). It opens Prepare, with tab navigation and reloads under `/slicer/models`, `/slicer/prepare`, `/slicer/preview` and `/slicer/device`. The compiled static app, engine, preview, profiles and supporting assets become public; ordinary app URLs still show the invitation screen. Guests receive no tester token/cookie and do not consume invites. Backend APIs, cloud credentials, admin operations and WebSockets still require existing authentication, so connected printer/cloud features need an authenticated entry. Ungated builds support `/slicer` directly without this setting. Guest access requires a packaged production build; Vite development source modules remain gated.
- `ORCA_ALPHA_ADMIN_PASSWORD` is required from the environment, with no default or code secret. Keep its value private and outside the repository and frontend build, for example in `~/.config/weborca/alpha.env` with mode 600.
- `ORCA_ALPHA_DATA_FILE` must be an absolute durable path outside the served root; for example `/srv/weborca/alpha/state.json`. Its parent must exist and be writable by the server user. Use one server process per state file on a local durable filesystem; container deployments need a writable durable mount. For Vite development, the file must also be outside the repository because dev asset mappings extend beyond the HTML root.
- `ORCA_PUBLIC_ORIGIN` is the canonical external origin, including a nonstandard port if used, without path/query/fragment or trailing slash. Use HTTPS except HTTP loopback development. Preserve the configured Host and Origin through ingress.
- `ORCA_TRUSTED_PROXY` is optional: a comma list of the IP addresses or CIDR ranges of your reverse proxies, as this server sees them. Sign-in allows ten attempts per client address every 15 minutes, and without this setting everyone behind a proxy counts as one client. With it, the client is the last `X-Forwarded-For` address that is not in the list. List only proxies that append to that header or replace it; the header is ignored from anyone else.

The server reads `process.env`; it does not automatically load `.env` or `alpha.env`. The following is an operator launch example from the repository root with Node 22 (replace the example origin and paths):

```sh
mkdir -p ~/.local/share/weborca/alpha
chmod 700 ~/.local/share/weborca/alpha
ORCA_ALPHA_GATE_ENABLED=1 \
ORCA_ALPHA_DATA_FILE="$HOME"/.local/share/weborca/alpha/state.json \
ORCA_PUBLIC_ORIGIN=https://your-weborca-host.example \
ORCA_ROOT=wasm/app/dist \
node --env-file="$HOME"/.config/weborca/alpha.env wasm/deploy/server.mjs
```

`--env-file` loads the private password into the process; an existing process environment takes precedence. A systemd service can load the same file with `EnvironmentFile=`. Rotate the password privately in that file, retain mode 600, and restart the consuming process after reloading its environment; existing admin sessions then fail. Missing/invalid settings or corrupt state stop startup; unavailable bootstrap returns 503 without exposing the app. Persisted state stores hashes rather than raw passwords/invite codes.

Use **Login as admin** on the login page (or `/_alpha/admin`), enter the configured password, add optional internal email/username/note labels, and choose **Create code**. Copy the once-visible code before dismissing it; it cannot be retrieved later. The admin list shows usage status, first/last use and count, label editing and Revoke/Restore. Revocation invalidates tester sessions and closes their owned streams/sockets; restoring an invite does not restore old sessions. Admin and tester authorization are separate. Tester localStorage credentials require backend validation; the companion cookie protects assets/workers. See [UI and durable recovery behavior](../app/DESIGN.md#optional-alpha-access--local-verification-2026-11-06), including Retry saving recovery before app disposal.

For static mode, build with `VITE_ALPHA_GATE_ENABLED=0` (default) and leave runtime `ORCA_ALPHA_GATE_ENABLED` unset or `0`. Static slicing needs no login or application backend; printer/cloud features still require their compatible backend. Retain COOP `same-origin` and COEP `require-corp` on a file-only host for multithreaded slicing. Local static acceptance confirms cross-origin isolation, slicing and Preview without alpha calls. Real OAuth/provider/printer lifecycle and hardware/browser acceptance remain unverified; local synthetic callback/socket checks do not establish real-provider acceptance.

## Build and run

The image packages compiled modules that are built outside Docker. Install Emscripten 6.0.11 once (the build
scripts refuse any other release), then build everything the app ships from the repository root:

```sh
git clone --branch 6.0.11 https://github.com/emscripten-core/emsdk ~/emsdk
~/emsdk/emsdk install 6.0.11
~/emsdk/emsdk activate 6.0.11
wasm/scripts/build_all.sh
```

The script also needs Node 22 or newer, CMake, Ninja, make, m4, curl, unzip, patch and flock. It downloads and builds
missing dependencies, then the 64-bit engine, its 8 GB variant, the 32-bit engine, both G-code previews and
the STEP module. It ends by writing the printer profiles and the settings layout. Parts that already match the
source are skipped, so run the same command again after any source change. `WASM_JOBS=3` limits the compile
jobs (default 10), and on Linux with systemd `MEMCAP=6G wasm/scripts/memcap.sh wasm/scripts/build_all.sh`
adds a memory limit.

Then build and start the container:

```sh
docker compose -f compose.staging.yaml up -d --build
```

Port 8080 is published on all interfaces. Route **https://weborca.noz.am** through your existing
HTTPS ingress/reverse proxy to the staging host's port 8080, preserving the Host header. Configure
DNS and TLS on that ingress. Public browser slicing needs HTTPS; localhost works over HTTP for
local checks.

To change the published port or bind only locally:

```sh
ORCA_PORT=8081 docker compose -f compose.staging.yaml up -d
ORCA_BIND_ADDRESS=127.0.0.1 docker compose -f compose.staging.yaml up -d
```

`ORCA_HOST` changes the accepted domain (default `weborca.noz.am`). Localhost and loopback addresses
are also accepted for health checks. Other Host headers return HTTP 421. App routes such as
`/calibration` use the SPA; missing WASM/profile files return 404 rather than HTML.

## What the image build checks

The Dockerfile builds the frontend from current source with `npm ci` and `npm run build`. It takes these folders
from `wasm/build`, as `build_all.sh` leaves them:

| Folder | Served as | Used for |
| --- | --- | --- |
| `orca-wasm64` | `/engine/` | slicing with up to 4 GB |
| `orca-wasm64-8gb` | `/engine/memory64/` | slicing with up to 8 GB |
| `orca-wasm32` | `/engine/wasm32/` | browsers without 64-bit WebAssembly memory |
| `orca-wasm64-preview` | `/preview/` | G-code preview |
| `orca-wasm32-preview` | `/preview/wasm32/` | G-code preview without 64-bit memory |
| `step-module` | `/engine/step/` | STEP import, with the OpenCASCADE license texts |

Each folder holds a `runtime-manifest.json` with the checksums of its files, the build settings and a fingerprint of
the C++ source, and `wasm/build/runtime-identities` holds the matching receipts. The frontend build compares all
of them with the checkout and stops with a list of the parts that are missing, older than the source or in the
wrong folder. The fix is always to run `wasm/scripts/build_all.sh` again. Profiles and the settings layout are
written from the checkout during the frontend build, so they cannot be old. The image build then checks that every
packaged file is there. The same rules apply to `npm --prefix wasm/app run build` outside Docker.

The STEP module needs OpenCASCADE with this repository's seam patch, which `build_all.sh` applies. To check the result:

```sh
node wasm/web/tools/pack_profiles.mjs . wasm/build/tests-node
node --test --test-name-pattern='tilted cone seam' wasm/tests/node/step-module.test.mjs
```

Both stages use one Node base image pinned by digest. To take Node and Debian updates, run
`docker buildx imagetools inspect node:22-bookworm-slim`, put the new digest in `NODE_IMAGE` at the top of the Dockerfile and rebuild.

## Deploy the images elsewhere

To transfer the current image without copying the WASM build trees:

```sh
docker image save weborca-staging-web:latest | gzip > weborca-staging-images.tar.gz
# Copy this archive and compose.staging.yaml to the staging host, then:
gunzip -c weborca-staging-images.tar.gz | docker image load
docker compose -f compose.staging.yaml up -d --no-build
```

You can also tag and push the image to your registry. Browser projects/settings survive container
restarts and updates as long as browser storage and the site origin remain the same. Recovery from
one address does not transfer to another; export/import a 3MF to move
a project between these origins.

## Run without a container

`npm --prefix wasm/app run build` writes `wasm/app/dist`, which the same server can serve directly:

```sh
npm ci --prefix wasm/app
VITE_COEP=credentialless npm --prefix wasm/app run build
ORCA_ROOT=wasm/app/dist ORCA_COEP=credentialless PORT=8080 node wasm/deploy/server.mjs
node wasm/deploy/smoke.mjs http://127.0.0.1:8080
```

## Server settings the browser sees

- `/app-config.json` returns `mobileSliceSteps` (the value of `MOBILE_SLICE_STEPS`, which the current app does not read) and, when a catalog address is set or the catalog proxy is on, `modelCatalogApiUrl`. No other setting is exposed.
- The page sends no referrer (`no-referrer`), because its address can carry a sign-in code. The printer gateway recognises the app by the header `X-Orca-Gateway: 1`.
- A G-code upload may take up to 30 minutes. Every other request body is cut off after five minutes.

## Hosted Orca Cloud preset login and sync

Orca Cloud is the first choice in Add printer and is available later in Preferences.
It synchronizes saved printer/filament/process profiles, without creating a physical
printer or applying received profiles to the current project. The recommended deployment
enables the bridge in [server.mjs](server.mjs) at the app's own `/_orca-cloud/*`
routes. The server talks directly to Orca Auth and the sync API; the browser uses
the current site automatically, with no address field or per-user gateway setup.
The [Orca Cloud research](../app/ORCA-CLOUD-RESEARCH.md) records the upstream CORS
restriction and callback evidence limits; its implementation comparison describes
the earlier gateway setup.

Cloud is disabled unless the operator enables it. From the repository root, use
this Compose override with the existing HTTPS ingress described above:

```sh
docker compose -f compose.staging.yaml -f - up -d --build <<'YAML'
services:
  web:
    environment:
      ORCA_CLOUD_ENABLED: "1"
      ORCA_PUBLIC_ORIGIN: https://weborca.noz.am
      ORCA_CLOUD_CALLBACK: http://localhost:41172/callback
      ORCA_CLOUD_PRESET_WRITES: "1"
YAML
```

Keep the override in an operator-managed Compose file for subsequent deployments
and pass it as the second `-f` argument. The base Compose file does not forward
these variables from the shell. `ORCA_CLOUD_ENABLED=1` requires a canonical
`ORCA_PUBLIC_ORIGIN`: the exact external HTTPS origin, including any port, without
a path, query or fragment (HTTP is allowed only for loopback development).
Set `ORCA_HOST` to its hostname when using another domain. Preserve the public
Host header, Origin and browser fetch metadata at the ingress; forwarded headers
do not override the configured origin.

The frontend build packages `dist/orca-cloud-bridge.mjs`, which the server imports
from `ORCA_ROOT` (default `/app/dist` in the container). Enabling cloud without that
bundle or a valid public origin fails startup. For an existing built checkout,
the equivalent server command from the repository root is:

```sh
ORCA_ROOT=wasm/app/dist \
ORCA_CLOUD_ENABLED=1 \
ORCA_PUBLIC_ORIGIN=https://weborca.noz.am \
ORCA_CLOUD_CALLBACK=http://localhost:41172/callback \
ORCA_CLOUD_PRESET_WRITES=1 \
node wasm/deploy/server.mjs
```

`ORCA_CLOUD_CALLBACK` defaults to `http://localhost:41172/callback`. Leave
`ORCA_CLOUD_CALLBACK_CONFIRMED` unset until there is evidence that upstream accepts
the exact callback and completes the flow. Setting it to `1` is only an operator
assertion; neither it nor `ORCA_CLOUD_ENABLED` registers a new callback with Orca.
`ORCA_CLOUD_PRESET_WRITES=1` permits the existing explicitly consented UI writes;
omit it for pull/import-only access. Secure browser storage, WebCrypto and Web
Locks are required. Static-only or cloud-disabled sites require operator enablement
of these same-origin routes before users can sign in.
The server remembers up to 10,000 browsers. Unfinished sign-ins make room after ten minutes. When all places are
taken, sessions unused for 30 days give way, and otherwise new sign-ins get 503.

### Sign in with manual return

1. Open Orca Cloud from Add printer or Preferences and choose Continue with Google,
   Apple or GitHub. Complete sign-in in the provider tab opened by WebOrca.
2. With the default callback, the browser may finish on a localhost page that fails
   to load. Copy the **COMPLETE URL from that tab's address bar**, starting with
   `http://localhost:41172/callback` and including everything after `?`.
3. Return to the original WebOrca tab, paste it into the callback URL field under
   “Finish sign-in with the callback URL”, and choose **Complete sign-in**.

No local listener is required for this manual return, including on mobile. Complete
the pending flow within five minutes in the same browser profile. A callback from
an independently started desktop login will not match WebOrca's PKCE/state. The
URL is private, used once, cleared from the input immediately and never displayed
in errors. The user reports successful live login through manual return and an
authenticated upstream pull (HTTP 200, six native printer profiles, cursor
`1790531056`). This establishes live login and authenticated upstream read for
that reported flow; it does not establish acceptance of the optional HTTPS callback.

Native `print_host` and `print_host_webui` address settings are kept in synced profiles. Passwords,
tokens, API keys and credentials inside URLs are rejected. Import into a real account's browser, live
refresh and upstream writes have not been confirmed yet.

### Optional approved HTTPS callback

For automatic return, set
`ORCA_CLOUD_CALLBACK=https://weborca.noz.am/orca-cloud/callback` only after Orca's
operators approve that exact URL, including the flow's `orca_state` parameter.
Use the callback on the same origin as WebOrca. A successful automatic return
completes sign-in without pasting a URL.

The exact `/orca-cloud/callback` response must carry `Referrer-Policy: no-referrer`
and `Cache-Control: no-store` before assets load. The included static server and
Vite dev/preview middleware set these headers, retaining COOP/COEP and host
restrictions. Reverse proxies must retain these headers, avoid callback query/body
logging, and serve only this app's own assets on the callback route. The first
inline script captures the URL in memory and removes query/hash before assets;
the callback completes before the WASM engine is imported or initialized.
For an operator-managed separate bridge behind the same origin, proxy only
`/_orca-cloud/*`, retain Origin,
`x-orca-cloud` and `x-orca-cloud-session`, and redact the session header and bodies
from logs. Never restore sessions by Origin alone.

Google/Apple/GitHub buttons navigate to the official PKCE authorize URL. Tokens
and verifiers remain in server memory; a server restart requires sign-in again.
Local browser presets remain.
Same-browser-profile tabs share a credential safely; different profiles isolate
accounts. Sign out before switching accounts. Local presets and account journals
remain after logout. Pulls update saved choices only. Backup and Push require
explicit consent. Automatic sync is opt-in, persisted per account/site origin, runs
every 60 seconds and on focus while visible, and stops on logout. Automatic uploads
also require server preset writes; unresolved conflicts are skipped and never
automatically forced. Live login and authenticated upstream read are supported by
the user's report above. Successful actual-browser import, refresh and writes,
and allowlisting of the optional HTTPS callback remain unverified; mocked tests
do not establish those facts.

## Optional hosted Prusa Connect, Creality Cloud and Bambu Cloud routing

The hosted server enables these restricted adapters only when explicitly configured with
`ORCA_PRINTER_CLOUD=prusa-connect,creality-cloud,bambu-cloud` (or a subset) and a canonical
`ORCA_PUBLIC_ORIGIN`, including the external port. This opt-in is independent of
`ORCA_CLOUD_ENABLED`; Orca Cloud preset login/sync requires its own opt-in above. With Compose,
put these settings in an operator-managed environment override, since the base file does not
forward them from the shell.

The frontend build packages `dist/printer-cloud-bridge.mjs`; the server loads it from
`ORCA_ROOT` and fails startup if an enabled adapter lacks the bundle or a valid origin.
Backend bridge modules and their compressed variants are hidden from HTTP access.
The adapter exposes only the supported Prusa/Creality/Bambu cloud routes and status, with canonical
Host/Origin checks. The generic LAN/discovery/HTTP/WebSocket gateway remains a separate process.

Prusa sign-in, callbacks and provider limits are described in [Printer connections](../app/PRINTERS.md#authentication--setup-flow).
Real account authorization, token exchange and cloud devices remain unverified for these three printer providers.

## Optional OctoEverywhere remote connection

The optional gateway is verified with synthetic fixtures only. Real account and printer acceptance is pending.

Runtime configuration, verified against `wasm/app/gateway/octoEverywhere.ts` and this directory's
`server.mjs` (set these on the server process; this is configuration guidance, not a deployment receipt):

```sh
ORCA_OCTOEVERYWHERE_ENABLED=1
ORCA_OCTOEVERYWHERE_APP_ID=weborca
ORCA_PUBLIC_ORIGIN=https://your-weborca-host.example
```

`ORCA_OCTOEVERYWHERE_APP_ID` defaults to the assigned production App ID `weborca` when omitted; set
`ORCA_OCTOEVERYWHERE_APP_ID=''` to disable portal creation while still allowing saved sessions, and
note that `devtest` is always rejected. Replace `ORCA_PUBLIC_ORIGIN` with the canonical browser
origin (including any nonstandard external port and no path, query, fragment or trailing slash).
HTTPS is required except for HTTP loopback development. Missing/invalid origin fails enabled startup.
Without the explicit `=1` opt-in, remote gateway operations remain disabled. This opt-in is
independent of `ORCA_CLOUD_ENABLED`, `ORCA_PRINTER_CLOUD` and LAN proxy settings. With Compose, pass
these variables through an operator-managed environment override; the base file does not forward them.

The enabled packaged server loads `octoeverywhere-bridge.mjs` from `ORCA_ROOT` and fails startup if
it cannot load it. It serves the same-origin `/_octoeverywhere` routes, validates canonical
Host/Origin and hides the bridge artifact and compressed variants from HTTP access. Vite dev/preview
use the same gateway and runtime environment. The LAN printer gateway serves only the app itself and scripts that send
`X-Orca-Gateway: 1`; no other website can use it. Preserve COOP `same-origin` and the COEP policy the app was built for;
use the app's same-origin gateway for authenticated images and sockets.

Saved-printer setup and capability-dependent features/limits are documented in
[Printer connections](../app/PRINTERS.md#octoeverywhere-optional-remote-connection).
App Connections require the printer owner's Supporter Perks. Credentials persist with the saved
printer in browser storage only; the `/_octoeverywhere` gateway is stateless and stores no tokens,
sessions, portal flows, or tickets in server RAM between requests (each browser request passes
per-request headers that are validated, forwarded, and discarded immediately). Portal callbacks land
on the frontend `/octoeverywhere/callback/<flowId>` route, which strips query parameters via
`history.replaceState` before React boots and serves `Referrer-Policy: no-referrer` and
`Cache-Control: no-store`; configure any deploying reverse proxy/access logging to exclude callback
query strings and request auth headers from logs and analytics.

Before production acceptance, obtain an assigned App ID and confirm provider callback registration
and preservation of custom returnUrl correlation parameters. Real Supporter/account/plugin/platform
compatibility, public TLS/DNS, camera playback/concurrency and the deployed isolation/proxy/browser
environment remain unverified. Webhook tools configure a user-provided public HTTPS receiver;
they do not create a receiver or verify provider delivery/signing/retry behavior. See the
[research](../../docs/octoeverywhere-integration-research.md) and
[implementation contract](../../docs/octoeverywhere-implementation-plan.md).

## Printer backend reachability

Printer connections use the deployment's same-origin backend. Enable only the required
`ORCA_PRINTER_CLOUD` providers or configure the app server gateway described in
[printer connection details](../app/PRINTERS.md). A remote deployment needs a network route
to LAN printers; a browser-local gateway is no longer supported. Missing backend capabilities
are reported in printer settings.

## Check and operate

```sh
docker compose -f compose.staging.yaml ps
docker compose -f compose.staging.yaml logs --tail=100
node wasm/deploy/smoke.mjs http://127.0.0.1:8080
docker compose -f compose.staging.yaml down
```

The smoke check verifies real WASM delivery, matching preview aliases, isolation headers, app routes, Host restrictions and
the absence of a generic app-server LAN/WebSocket gateway. The container runs as a non-root user, has a health
check and restarts automatically. Compose caps the static web container at 512 MiB with no extra
swap allowance; slicing memory is allocated in the browser. Unversioned assets use revalidation caching; hashed Vite assets
are immutable.
