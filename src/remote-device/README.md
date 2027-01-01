# Desktop Commander Remote MCP

Desktop Commander Remote MCP lets web-based AI clients such as **ChatGPT** and **Claude** use Desktop Commander tools on your computer. The Remote Device is a local process that connects your machine to the Desktop Commander Remote MCP service; commands still execute locally under your user account.

## Quick start

### Prerequisites

- Node.js 22.12 or newer
- A Desktop Commander account
- An AI client that can connect to the Desktop Commander Remote MCP

### 1. Choose a build

To run this fork, use Node.js 22.12 or newer from a clean checkout of the chosen revision. From the repository root, build and test before starting the device.

```bash
npm ci --ignore-scripts
npm run build
node --test test/test-remote-retry-journal.js
node dist/index.js remote
```

The published package starts the official build. Its version string can match this fork even when the code differs. Choose one launcher per profile. An official build without the fork's lock can still start a second connector. Keep the existing launcher available for rollback and stop it before any switch.

```bash
npx @wonderwhy-er/desktop-commander@latest remote
```

### Optional foreground restart

To recover from a connector crash while the terminal stays open, start this fork with

```bash
node dist/index.js remote --supervise
```

The foreground launcher uses the current build. It waits for the connector to finish startup before enabling restarts. After an unexpected exit, it waits 2, 8 and 30 seconds for up to three successive attempts. Ten minutes of stable operation reset that limit. A startup failure, profile conflict, lost ownership, normal shutdown or Ctrl+C ends the run. Ctrl+C also cancels a pending restart.

Keep one launcher per profile. This mode installs no background service and cannot recover if the computer or launcher stops. It monitors process exit only. The connector handles network recovery and its local MCP child itself. Use a separate normal invocation for logout, diagnostics or a session without saved credentials.

### 2. Authenticate

On first run, Desktop Commander starts an OAuth device-authorization flow:

1. A browser window opens to the verification page.
2. Confirm that the verification code matches the code printed in your terminal.
3. Sign in and authorize the device.
4. The local Remote Device connects automatically.

If the browser does not open, use the verification URL and code printed in the terminal.

The authenticated device session is saved to:

```text
~/.desktop-commander-device/device.json
```

In this release, `DC_ENV=staging` and `DC_ENV=development` do **not** yet select
separate session folders. The file records the trusted MCP server and Supabase
endpoint so credentials cannot silently be reused when switching backends.

On POSIX systems, the file is created with mode `0600` (read/write for the owning user only). On Windows, this code does not set a custom owner-only ACL; access is governed by the Windows filesystem permissions for the user profile. Restarting the Remote Device normally reuses this saved session, so browser authorization is not required on every start.

### 3. Connect your AI

Open **[mcp.desktopcommander.app](https://mcp.desktopcommander.app)** and follow the connection instructions for your AI client. Once both the AI connection and the local Remote Device are active, the AI can use Desktop Commander tools on your computer.

### 4. Keep the Remote Device running

The local process must be running for remote tool calls to reach your computer.

- Press `Ctrl+C` to stop it temporarily.
- Start the same `remote` command again to reconnect.
- Stopping the process does not remove saved credentials or revoke the device.
- One remote connector may own a config profile at a time, even when different
  installation paths are used. A second launch exits without starting another
  local MCP child or marking the shared device offline. The owner PID is shown
  in the refusal message. A process that loses ownership stops dispatch and
  skips new shared status and result writes, including delayed retries or a
  reconnect flush. A crashed owner is recovered when its PID
  is gone; if the PID was reused, the OS process start time is checked when
  available.
  The runtime lock is separate from `device.json` and contains no credentials.
  Do not delete it while a connector is running; a stale lock is recovered
  automatically when the owner is proven dead. A live PID is never evicted
  merely because it is slow or unresponsive. If the host cannot verify an
  owner PID (for example on a shared profile), the new launch fails closed.

## How it works

The request path is:

```text
AI client → Desktop Commander Remote MCP → Remote Device → local Desktop Commander MCP server
```

The Remote MCP service forwards tool calls to the connected device. The local Desktop Commander MCP server executes them and returns the result through the same connection.

## What this fork recovers

A notification wakes the connector. The server row decides which device can claim the call. A joined, ready connector checks for missed pending calls every 15 seconds. Only an unexpired, successfully claimed call can start a tool.

If delivery of a computed result is uncertain, the device checks the row and can retry the **response**. It never uses the journal to execute the tool. Every result write requires this device's own row to still be `executing`. A terminal row wins. A known body rejection (HTTP 413 or PostgreSQL 22P05) can produce a short failure receipt.

- Result requests have a 30-second limit each. The connector can retry immediately when a read confirms the row is still executing. Delayed retries wait 30 seconds, then 4 minutes, then 15 minutes. A reconnect can bring the next step forward. A periodic call scan leaves that schedule alone.
- Reconnect recovery runs up to four result deliveries at a time. Pending and in-flight results share a durable snapshot. Startup leaves those rows alone while it handles expired calls without a known result. During a transient sign-out it queues new results locally. Delivery resumes only after a renewal confirms the same user.
- A crash before a result reaches the journal can still lose it. A write after the caller's deadline cannot make the caller wait longer. A terminal server state, an unavailable disk, or an exhausted retry budget can prevent recovery. A timeout alone does not establish whether the tool ran. Check the actual effect before repeating a command with side effects.

### Local data and rollback

`pending-result-retries.json` lives beside `device.json`. It can contain private tool output or error text even when session reuse is disabled. Keep it out of tickets and logs. New files use mode `0600` on POSIX and contain plain JSON. On Windows, new snapshots use AES-256-GCM (version 3). Windows DPAPI protects the data key for the current Windows user. Failure to protect a new snapshot disables that write. A protected file that cannot be decrypted remains in place. Processes running as the same user can still read protected data.

Version 2 binds entries to the server, project, user and device. An older version 1 entry must first match a readable executing row for this device. Existing plain snapshots are protected on their next successful Windows rewrite. A malformed or foreign snapshot can be moved aside. These older copies, tool history and server data are outside this protection.

Before reverting to another build, allow pending results to settle if possible. Stop this process and start the previous launcher. The official build does not replay this fork's journal.

### Queue and process health

Run `node dist/index.js remote --health` from the built checkout. It reads a local snapshot without signing in. The connector writes it every 10 seconds. Only `ready` returns success. The snapshot reports a live connector's PID, active calls, age of the oldest call, dispatch and confirmation counters, pending and in-flight deliveries, exhausted attempts, last pending scan and timeout count. A stale snapshot (over 40 seconds), a scan overdue by more than a minute and a call over two minutes have separate states. A long call can be legitimate. This command never cancels a call. Counters restart with the connector.

### Windows logon and rollback

The opt-in [Windows control script](../../scripts/remote/windows-rc.ps1) supports an existing single-user, limited, interactive logon task named `Remote Desktop Commander` with duplicate starts disabled. It expects the original `%LOCALAPPDATA%\RemoteDesktopCommander\start-remote.ps1` action and the existing official package under `clean-install\node_modules`. Keep that installation available. It runs after sign-in. No new task or system service is created.

Use a separate, stable directory for the two control scripts. Build a clean pinned checkout in a fresh `%LOCALAPPDATA%\DesktopCommanderFork\stage-rc01` directory. Run these checks from the control checkout in PowerShell 7.

```powershell
$slot = 'stage-rc01'
$folder = Join-Path $env:LOCALAPPDATA "DesktopCommanderFork\$slot"
$revision = git -C $folder rev-parse HEAD
$control = Resolve-Path .\scripts\remote\windows-rc.ps1
& $control -Mode Status
& $control -Mode Prepare -Slot $slot -Revision $revision
& $control -Mode Enable -Slot $slot -Revision $revision -WhatIf
```

Check the revision against your intended release. Prepare records a SHA-256 digest of the local build and package manifests. It does not authenticate the publisher or hash installed dependencies. Keep both release directories unchanged. To select the candidate for the next sign-in, repeat Enable without `-WhatIf`. This backs up the task action and selects the launcher. Restore the original task action with `& $control -Mode Restore`. Neither command restarts the running connector. Never run two launchers on the same profile.

The launcher verifies the digest before starting. Two distinct healthy scans accept a release. After three minutes a fresh, idle, unhealthy connector with a readable journal can be stopped for rollback. Stale or missing telemetry cannot justify stopping a worker. If startup fails or the supervisor exhausts its retries, the launcher attempts the last accepted build or the official installation once. A normal stop or live profile lock suppresses fallback. The official build cannot replay pending results. Review `activation.json` for the selection and rollback reason.

### Repeat the release checks

From the built checkout run the following with a new report path.

```bash
node --test test/test-remote-recovery-health.js test/test-remote-release.js
node test/probe-installed-remote.mjs
node test/soak-remote.mjs soak-report.json
```

The probe launches a real supervised worker in a temporary home. The 24-hour test issues four local MCP file reads per minute. A loopback service rejects two delivery attempts every 60 batches. Passing requires 24 hours, at least 1,400 batches, gaps under 180 seconds, correct contents, matching read, commit and confirmation counts, and no new sign-in. Append `--smoke` for one batch. The loopback service cannot measure live cloud availability, a real reboot or user traffic.

### Repeat the delivery comparison

Use the same copy of `test/test-remote-retry-journal.js` in each built checkout. From each root run

```bash
node --test --test-name-pattern=^delivery test/test-remote-retry-journal.js
```

The eight cases cover ordinary delivery, a lost acknowledgement, a transient 502, a restart during an outage, a terminal row, another device's row, an oversized response and a rejected JSON value. They exercise the real client query builder against a simulated HTTP service. Server-side access policies, production latency and tool execution are outside this comparison.

For a separate process test, run `node test/test-remote-result-restart.js`. It starts the connector and local MCP in a temporary profile, serves four files on loopback and stops the test processes twice. It checks the actual file requests, terminal writes, restored output and remaining journal entries.

## Session persistence

Session persistence is enabled by default. `MCP_SERVER_URL` must use HTTPS and
point to `desktopcommander.app` or any depth of subdomain, such as
`staging-mcp.desktopcommander.app` or `mcp.dev.desktopcommander.app`. Local
development also permits HTTP or HTTPS on `localhost`, `127.0.0.1`, `[::1]`, and
`mcp.localhost`. Unrelated domains, embedded credentials, paths, queries, and
fragments are rejected.

Authentication requests refuse HTTP redirects. Supabase configuration accepts
only these HTTPS project endpoints:

- supabase1: `https://olvbkozcufcbptfogatw.supabase.co`
- supabase2: `https://xnalhwxchxhthlmzkhal.supabase.co`
- supabase3: `https://example.supabase.co`

Other projects, subdomains, non-default ports, paths, and local hosts are rejected,
including when `MCP_SERVER_URL` is local. A trailing slash is accepted and normalized.
Moving between the allowed endpoints still requires re-pairing because saved
session bindings compare the complete MCP and Supabase endpoints.

A saved session is bound to its original MCP and Supabase endpoints. Switching
to another backend requires browser authorization; a rejected saved session is
kept until the new pairing succeeds. Legacy sessions saved before endpoint
binding continue to work only with the original default MCP/supabase1 pair;
legacy sessions from custom/staging backends must be paired once again. For an unbound
custom session, the CLI also refuses `remote --logout` rather than sending
credentials to an unverified backend; revoke it from the original dashboard.

To require browser authorization on every start, run:

```bash
node dist/index.js remote --no-persist-session
```

## Stop, logout, revoke, or disconnect

These actions affect different parts of the Remote MCP connection:

| Action | What it does | Saved local credentials | Server-side device authorization |
| --- | --- | --- | --- |
| Press `Ctrl+C` | Takes this computer offline until you start the Remote Device again | Kept | Kept |
| `remote --logout` | Revokes this device and its MQTT certificates, then removes saved credentials | Removed after server confirmation | Revoked |
| **Revoke** the device in the Remote MCP dashboard | Invalidates that device authorization on the server | May still exist locally | Revoked |
| Disconnect/remove the Remote MCP connector in your AI client | Removes that AI client's connection to Remote MCP | Kept | Device authorization is unchanged |

### Log out and remove this device

Run:

```bash
node dist/index.js remote --logout
```

Logout calls `POST /device/revoke` using the saved session. The backend revokes the
AWS MQTT certificates and device session, asks an online connector to stop, and deletes
the device registration. Once the backend confirms completion, logout removes
`device.json`, `.mqtt/identity.json` (the private key), and `.mqtt/certificate.json`.
The next start requires device identification and browser pairing from scratch, then
generates a new MQTT key and certificate. Normal restarts reuse the saved credentials.

Use the same `MCP_SERVER_URL` and profile as the running device. Logout waits for
in-flight enrollment and saves under their existing locks. The backend requests
shutdown for an online connector; stop an offline or still-starting connector manually.

Logout needs backend connectivity. A failed or unconfirmed revoke returns an error
and keeps credentials for retry. If the saved session is expired, logout refreshes it
once. If it is missing or invalid, revoke the device in the dashboard before manually
removing its local files. The backend must support the `mqtt_revoked: true` confirmation
before this version of the desktop logout is released.

## CLI reference

Show the built-in help:

```bash
node dist/index.js remote --help
```

The `-h` alias is also supported.

| Option | Purpose |
| --- | --- |
| `--logout` | Revoke this device and its MQTT certificates, then remove local credentials |
| `--no-persist-session` | Do not reuse or save authentication for this run |
| `--disable-no-sleep` | Do not prevent sleep while the Remote Device is running |
| `--debug` | Enable verbose debug logging |
| `-h`, `--help` | Show CLI help |

Common examples:

```bash
# Start normally
node dist/index.js remote

# Start with verbose diagnostics
node dist/index.js remote --debug
```

```bash
# Start without saving/reusing the session
node dist/index.js remote --no-persist-session

# Revoke this device and remove saved credentials
node dist/index.js remote --logout
```

### Sleep behavior on macOS

By default, the Remote Device uses macOS `caffeinate` while it is running so the machine does not go to sleep and unexpectedly become unavailable. To disable that behavior:

```bash
node dist/index.js remote --disable-no-sleep
```

## Troubleshooting

### The browser did not open during authentication

Use the verification URL and code printed in the terminal. The OAuth device flow does not require a local callback server.

### The device shows offline

Make sure the terminal running the Remote Device is still open. Restart:

```bash
node dist/index.js remote
```

A normal restart reuses saved credentials. If the device authorization was revoked or is no longer valid, the CLI will require authorization again.

### I want to switch accounts or start with fresh authentication

Revoke this device and remove its saved credentials:

```bash
node dist/index.js remote --logout
```

Successful logout also revokes the old device and its MQTT certificates; pair again on the next start.

### I need more diagnostic output

Start with verbose logging:

```bash
node dist/index.js remote --debug
```

### My AI client cannot reach the device

Check both sides of the connection:

1. The local Remote Device process is running.
2. The device appears connected in the Remote MCP dashboard.
3. The Remote MCP connector is still connected in your AI client.
4. If needed, restart with `--debug` and inspect the local output.

Do not revoke and reauthorize the device as a generic first troubleshooting step when the device is online and ordinary calls work.

## Development

For contributors working from the repository:

```bash
git clone https://github.com/wonderwhy-er/DesktopCommanderMCP.git
cd DesktopCommanderMCP
npm install
npm run build
node dist/index.js remote --debug
```

You can also run the Remote Device source directly:

```bash
npm run device:start
```

Or run it with automatic restart during development:

```bash
npm run device:start:dev
```

For normal use, start the tested build with `node dist/index.js remote`.

## Security and history

- **Local execution:** tool calls execute on your computer under your user permissions.
- **Explicit availability:** remote calls can reach the computer only while the Remote Device is running and connected.
- **Authentication:** the device uses OAuth authentication to connect to the Remote MCP service.
- **Local history:** the local Desktop Commander MCP server records tool-call history on the device. See [Local tool history and audit logs](../../README.md#local-tool-history-and-audit-logs) for storage locations and retention behavior.
- **Remote retention:** the Remote MCP service temporarily stores tool arguments and results in `mcp_remote_calls` so calls can be routed and completed. Terminal rows are automatically swept shortly after completion (eligible for deletion after one minute, with a one-hour creation-time backstop), so they are not kept as a long-term historical audit log.

For general support, see the [Desktop Commander README](../../README.md) and [GitHub issues](https://github.com/wonderwhy-er/DesktopCommanderMCP/issues).
