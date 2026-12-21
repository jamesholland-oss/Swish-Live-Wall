# Swish Control — Agent V2 development pilot

**Status:** Local development checkpoint based on GitHub `v2-control-plane` commit `69ee1cfd71b5840c145700767c9504bfd9ee1ed8` (Beta 38). No production server, Mac, or release has been modified. Desktop dev version `2.0.0-beta.39.dev.1`, standalone agent `1.0.0-dev.1`.

## Implemented in this checkpoint

- Headless Node agent, Mac package build source (bundled Node runtime, optional event-driven native Vision OCR), user-session LaunchAgent with restart throttling and private local configuration. No Homebrew/npm installation on studio devices. Explicit `--migrate` enrollment migration reads the existing Swish Control or Swish Live Wall app configuration and copies only its credential JSON. Do not run two agents.
- Live CPU, memory, uptime, disk, thermal/power status where available, swap, agent RSS/CPU/event-loop utilization, primary network interface counters and observed Mbps, OBS WebSocket stats and recording directory. Two interval measurements at or above the pilot 2% rendering/encoding lag threshold raise a warning during active OBS output. Counters reset safely. No active speed tests or packet capture.
- Stable device identity, current IP/interface MAC and bounded IP-change history; server samples every 5 minutes as separate per-agent daily history files, retained 30 days as data accumulates.
- Per-room AND global routing controls (both default off). Server grants a short policy lease on heartbeat; no valid lease means no routing. Only finalized OBS replay/recording events; no directory backfill. Source must be directly in ROOM/CONTENT, ROOM/CONTENT/VODS or ROOM/CONTENT/CLIPS. Creates the appropriate sibling folder only when enabled. Native macOS `renamex_np(RENAME_EXCL)` is atomic/no-overwrite and cannot copy across volumes. Unsupported mount, destination collision, changed file, symlink, or cross-device operation is blocked. No video reads or copies for routing. Existing clip OCR is optional, event-driven, and off by default in the standalone service. On a virtual Shade mount, a successful rename is **not** proof of a completed cloud upload.
- New admin-authorized diagnostics jobs: last 24 hours or 7 days, selected category, full accessible log set with ZIP/manifest, collection and upload separate from the heartbeat, streaming archive transfer. Pilot limits: 112 MiB collected source content, up to 64 MiB unified-log output, 120 seconds unified-log collection, 128 MiB archive, 2 GiB aggregate server archive quota, 7 days stored archives, 24 hours queued while offline, 20 minutes after dispatch. Unavailable/oversized logs and permission/time/size limitations are declared in the manifest. No configs, private documents, recordings, credential files or blanket system scan.
- Browser monitoring portal at `/monitor`, access from desktop's room panel or phone browser. Existing control account/Google Workspace auth applies; local authenticated APIs enforce role permissions. No persistent browser bearer token; sign in again after reload. Mobile overview, room metrics, IP/history, recent recording routes/incidents, approved versions, routing switches and job status/downloads. No public live feed embedded. Add to home screen where browser supports it.
- Read-only Meraki connector uses fixed GET requests for configured network, matches agent interface MAC (not IP alone), reads policy/traffic history only for matched studio client. 2-minute cache, limited concurrent requests, 429 backoff; may return partial or unavailable data. No policy changes. Verify IT-provided network limits independently.
- Optional central AI using OpenAI Responses API; server explicitly configured with key/model, per-query approval before sending bounded selected-room numbers and question. No hostnames/IPs/MACs, paths, raw logs, other room data, or executable commands in the context. It is an advisory telemetry diagnostic pilot, **not yet raw-log analysis**. API provider usage requires a configured account/key; `store:false` is not a guarantee of zero retention.
- Software inventory from installed versions plus approved version database, accessible in admin portal. Optional signed Slack slash command `/swish-version OBS 32.0.1 | rollout note` accepts explicitly allowed workspace/user IDs and writes approved version only. No software installation or automatic OS updates.
- One low-risk recovery action, only when server master AND room recovery switches enabled, recent stopped-OBS state, explicit admin approval, 90-second expiry, 10-minute cooldown, agent-side process and policy recheck. Launches installed OBS and checks authenticated WebSocket; never kills a process, dismisses a crash/safe-mode dialog, starts a public stream, changes OBS config, credentials, or profiles. Job state and audit trail persisted. No self-healing autonomy.

## Test locally (isolated only)

```sh
npm run check
npm install --prefix control-server --ignore-scripts --no-audit --no-fund
npm run test:ops
# Optional real mobile browser smoke test, Python Playwright and Chromium:
SWISH_TEST_CHROMIUM=/path/to/chromium python tests/portal-preview.py
```

The integration and browser tests start temporary localhost servers with synthetic rooms and test-only users; never direct these at production. Linux tests mock the macOS exclusive-rename/launch calls; the native C helper, launchd, PKG and real Shade mount need testing on an Apple Silicon Mac. No live Meraki, AI, Slack slash-command, or Google Workspace callbacks were exercised against organization accounts.

## Staging and Mac installation **after approval**

1. Keep Beta 38 release and the Railway production service unchanged. Review the diff on a separate branch. Create a staging Railway service (or isolated local server behind HTTPS) with a dedicated persistent `DATA_DIR`, staging users, and fresh staging enrollment key. Do not copy production authentication credentials or tokens into staging. Use the existing server start command.
2. Run manual agent pilot build on macOS with Node 22+:

   ```sh
   npm run dist:agent:mac
   ```

   This creates a **development** PKG in `dist/`. No production installer has been built here. Signing/notarization is not configured by default; use company-approved signed distribution before mass deployment. Manual GitHub Actions workflow included; not a production release.
3. Choose a non-live sandbox Mac or scheduled maintenance window; quit old Swish Control/Swish Live Wall and remove its Login Item in System Settings first. Install the pilot package, then as the **signed-in studio user**, not sudo:

   ```sh
   AGENT="/Library/Application Support/Swish Agent"
   "$AGENT/node" "$AGENT/setup-agent.js"
   ```

   For a fresh staging enrollment, do not import an old production configuration. Use a fresh test account/device and omit `--migrate`; setup prompts for staging HTTPS origin, room name, enrollment key and OBS WebSocket password. Existing production enrollment migration via `--migrate` is only appropriate after a staged cutover is explicitly approved. The original app settings are preserved. Enable OCR only after benchmarking (rerun setup with `--enable-ocr`).
4. Open staging server `/monitor`. Validate agent identity, version, heartbeat, uptime, IP, transfer measurements and OBS stats. Leave routing and recovery disabled. Compare CPU/RSS/OBS drop counters with baseline for at least one production-length test session.
5. In a **test CONTENT folder** on the actual Shade mount (no production paths), test finalized replays and VODs, collision, unsupported rename, disconnected server, and existing Shade sync behavior. Check that source disappears only on successful exclusive rename, destination has original size, cloud duplicates are not generated, and no file is moved while recording. Enable global and room routing only for the specific test room; disable both if problems arise.
6. Test 24-hour and 7-day archive, system-log privilege limitations, browser download and resource impact. Confirm the service heartbeats during compression/upload.
7. For stopped-OBS launch test, set `SWISH_OPS_RECOVERY_ENABLED=1` on staging, enable just test room and approve launch with OBS intentionally stopped. Confirm cooldown, expiry, audit and no public stream is started. Keep this disabled in production until review.
8. Rollback:

   ```sh
   AGENT="/Library/Application Support/Swish Agent"
   "$AGENT/node" "$AGENT/setup-agent.js" --uninstall
   ```

   Original app data remains; re-enable the old login item only after standalone service stops. **Beta 38 agent has video-copy logic**; do not turn it back on for file routing without specific review. Do not delete user footage or app settings during rollback.

## Server configuration (staging only)

Use server-side environment variables; do not put secrets in Git, a plist, or a browser.

- Existing: `DATA_DIR` on persistent volume, `AGENT_ENROLLMENT_KEY`, `CONTROL_USERS_JSON` and optional existing Google auth variables.
- `MERAKI_API_KEY` (read-only permission scope) + `MERAKI_NETWORK_ID`. If not supplied, portal says not configured.
- `SWISH_AI_API_KEY` + `SWISH_AI_MODEL`. If not supplied, AI feature says not configured.
- `SLACK_SIGNING_SECRET`, `SWISH_VERSION_SLACK_TEAM_ID`, `SWISH_VERSION_SLACK_ADMIN_IDS` (comma-separated Slack user IDs). Configure the slash command at `/slack/version` with workspace admin. If not configured it returns unavailable.
- `SWISH_OPS_RECOVERY_ENABLED=1` allows per-room assisted launch; otherwise disabled. Room setting and explicit approval are still required.
- Existing legacy Slack diagnostics and existing Live Wall are not replaced. Beta 38 agents cannot honor V2 routing controls; update/migrate before trusting switches.

## Remaining before production

- Verify native helper compilation and code signing/notarization; launchd setup, actual Mac permissions, app shutdown interactions, and performance during actual broadcast. Test macOS logs including the installed Shade version and its real log locations.
- Confirm existing backend persistent volume, backups, staging URL and authentication. Current pilot uses bounded files/JSON, **not** PostgreSQL/object storage. Migrate to production durable database/object storage before full-office rollout; establish company-approved retention and archive access policies.
- Meraki account/network mapping and real API response/unit validation; verify traffic/policy availability and latency/jitter/uplink metrics with IT. Do not change IT policy.
- Raw log redaction/review and AI-based analysis of diagnostics, mobile background notification delivery, custom time-range jobs, deeper process-level bandwidth attribution, safe controlled OBS restart, verified Fanatics reconnect, automatic self-healing, installer GUI and approval workflow. These are not represented as finished.
- Keep Fanatics viewer crop repair separately staged from agent/server changes. No new Live Wall provider behavior is included here.
