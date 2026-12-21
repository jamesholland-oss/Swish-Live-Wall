# Swish Control — Agent V2 pilot, checkpoint 2

Desktop source: `2.0.0-beta.39.dev.2`. Standalone agent: `1.0.0-dev.2`. Development branch: `agent-v2-dev`, based on Beta 38. **No production release or production service change.** The dev-only GitHub workflow builds a lightweight Apple Silicon agent PKG, not a full Electron application or release.

## What is implemented

- Headless Node agent with bundled runtime, macOS user-session LaunchAgent, optional event-driven Vision OCR (off by default), dedicated configuration and process lock. No Homebrew/npm installation per studio Mac.
- CPU, memory pressure, swap, uptime, disk, thermal state where available, agent RSS/CPU, network interface totals and Mbps, OBS state/stats, replay-buffer and virtual-camera status where available. OBS lag warnings use interval measurements rather than lifetime totals. Current IP/MAC and stable enrollment identity, bounded IP change history. Per-agent 5-minute historical samples, retained 30 days as data accumulates.
- Global **and** per-room routing switches default off; a short server lease is required. Only finalized OBS recording/replay output events. Native macOS exclusive same-volume rename, no overwrite, no copying fallback. Block collisions, changed files, symlinks, unsupported mount or cross-device move. Shade cloud-sync behavior must be verified separately.
- Admin 24-hour or 7-day archive retrieval; queue offline up to 24 hours; 20-minute post-dispatch job expiry. Complete **available and readable** logs, bounded to 112 MiB source material, 64 MiB unified-log output, 120 seconds unified-log collection, 128 MiB ZIP, 2 GiB aggregate server archives, 7-day server archive retention. A manifest describes omissions. No raw log guarantee for unavailable, deleted, or privileged logs. Archive upload is streamed, and collection/upload run separately from heartbeat. Admin-only archive access and cancellation before execution.
- Responsive authenticated monitoring at `/monitor`: current rooms, metrics, paths, recording events, IP history, inventory, diagnostic status/download, global/room controls. Existing permission boundaries apply. Admin fleet report (24h/7d, per-room peaks, incidents, sample coverage) and CSV download are deterministic and require no AI API.
- Read-only Meraki connector: match agent interface MAC, not changing IP alone. Fixed GET calls for network clients, policy and traffic history. Cache + rate limits; no configuration changes. Meraki responses can be incomplete or unavailable and are not real-time per-process bandwidth.
- Per-room **Swish AI**: preview exact scoped question, sampled telemetry, optional log-event evidence, and relevant approved knowledge. Full original archives remain private. Server parses recognized ZIP log members without extracting paths; only fixed event categories, timestamps and counts are eligible for export, never arbitrary raw log lines. Limits: 100 files, 16 MiB per file, 32 MiB decoded total, 250,000 lines; malformed/oversized files omitted. This is heuristic log analysis, not exhaustive reading or confirmed root cause. Download the archive for deeper forensic inspection.
- Admin fleet AI uses local alias mapping; room names/IDs are excluded from automatic provider data. No cross-room archive access. Knowledge database supports approved/editable SOP, incident, policy and configuration notes scoped globally or to a room. Keyword retrieval only (no expensive vector service); exact preview makes selected references reviewable. Notes must not contain secrets. The question and manually entered notes can contain sensitive data if users type it; review before approving. No custom model training.
- Server OpenAI Responses API, no calls without explicit approval, single-use previews bound to user and scope (five minutes), no tools, `store:false`, no raw archives. One query per user per 30 seconds, max two concurrent, max 1,000 requests/month, 1,500 output tokens and 90 KB request payload cap. Persistent estimated cost ledger reserves conservative cost before calling; reconciles provider-reported tokens where available, conservatively retains reservation on errors or timeouts. Dashboard can lower the monthly cap from the server ceiling. Estimated cap is **not** a provider billing guarantee. No automatic AI calls.
- Approved software version database and installed inventory. Signed Slack slash command `/swish-version OBS 32.0.1 | rollout note` with workspace/user allowlist, records approvals only; never updates software. Existing Slack health alerts are critical-only by default; optional warnings with `SWISH_ALERT_WARNINGS=1`; no change to existing planned maintenance policy.
- Assisted OBS launch when confirmed stopped. Separately enabled **maintenance-only** idle OBS restart: server requires current authenticated status with all outputs explicitly inactive, recent online heartbeat, room recovery switch, separate restart master and explicit maintenance approval; agent rechecks state and permission, requests normal quit (not SIGKILL), then relaunches only if process exited and lease remains valid. Refuses on running/unknown stream, reconnect, record, replay or virtual camera. Ten-minute recovery cooldown; no automated retries. macOS might prompt for automation permission or OBS might refuse to quit. Only test with local operator in a planned window. No automatic public stream start, profile edits, safe-mode bypass or Fanatics resync. Do not enable on live rooms.

## API and staging setup — before using real data

Create a **separate** Railway service/environment connected to `agent-v2-dev`. Set root directory to `control-server`, use its staging Dockerfile or `npm ci` and `npm start` with Node 22+, attach a dedicated persistent writable volume at `/data`, set `DATA_DIR=/data`, and enable HTTPS. Docker image is provided but not built/tested in this Linux workspace. Do not mount production state or clone production secrets. Single server only; JSON/archives on disk, not shared across replicas. Back up the volume and verify retention before any real-room rollout.

### Required staging server settings (secrets go into Railway variables, never Git/chat)
- `DATA_DIR=/data` (separate staging volume).
- `AGENT_ENROLLMENT_KEY`: generate fresh random secret; e.g. run `openssl rand -hex 32` on your own Mac. Store securely.
- `CONTROL_USERS_JSON`: create separate staging admin login, e.g. `[{"email":"your-test-email","password":"your-new-unique-test-password","role":"admin"}]` (replace placeholders directly in secret settings). Do not reuse production password. Existing Google Workspace auth can be configured later with staging callback/allowed domains; not needed for pilot.
- `SWISH_OPS_RECOVERY_ENABLED=0`, `SWISH_OPS_RESTART_ENABLED=0` initially.
- Routing switches default off in a fresh staging state.

### OpenAI — personal account for testing
1. Sign in at https://platform.openai.com/ and create a fresh project named **Swish Control Dev**. Billing is separate from ChatGPT; enable API billing/initial credits (suggest $20) if needed, and keep automatic recharge off for the initial pilot.
2. Create a project API key with permission to make Responses API requests. Store it directly as the staging Railway secret `SWISH_AI_API_KEY`. Never put the key on a Mac agent, in source control, web browser code, or chat.
3. Set `SWISH_AI_MODEL=gpt-6.1-terra` (or supported `gpt-6-luna` / `gpt-6.2-sol` if available in your project). Set `SWISH_AI_MAX_MONTHLY_USD=20` (server estimated ceiling; lower via dashboard if desired). Provider model pricing/access may change; verify in project. The app refuses unsupported model names until rates are configured.
4. Restart staging service; check Administration → AI usage shows configured. Prepare a preview using synthetic metrics, review it and explicitly approve one request. Check actual project usage in the OpenAI platform.
5. For company migration, create a Swish-owned project/key, replace the server secret, restart; revoke the personal project key. Review cost ledger reset/accounting before changing model/provider. Knowledge and agents remain on Swish server. OpenAI is the only implemented provider; no model training.

### Meraki — existing API access
- Ask IT to provide an API key for a **read-only** Dashboard administrator restricted to the studio network, and the Meraki network ID. Dashboard API keys inherit the administrator's permissions. If an existing key has write permissions, use a different read-only account instead.
- Key in `MERAKI_API_KEY`, network ID in `MERAKI_NETWORK_ID`. Store them directly on staging; restart. Verify a sandbox device's MAC is matched and that policy/traffic values match the Dashboard. No network changes.

### Slack — optional (phone alerts and version bot)
- Dedicated staging Slack incoming webhook/channel: `SLACK_WEBHOOK_URL` (critical events by default; optional `SWISH_ALERT_WARNINGS=1`).
- For version slash command: choose/create a Slack app, configure `/swish-version` request URL `https://<staging-host>/slack/version`. Store signing secret in `SLACK_SIGNING_SECRET`, allowed workspace ID in `SWISH_VERSION_SLACK_TEAM_ID`, authorized administrator user IDs comma-separated in `SWISH_VERSION_SLACK_ADMIN_IDS`. Install with workspace admin approval. Use a staging channel; do not rotate production secrets without coordination.
- This doesn't require a paid AI subscription or AI calls for alerts/version entry. Existing Slack notifications remain subject to legacy alert policy; mobile browser dashboard itself has no background web-push notification service.

## Build and test

The workflow **Build standalone agent pilot** triggers only for relevant changes on `agent-v2-dev` or a manual dispatch. Linux server tests and Apple Silicon Mac packaging run in parallel. No Electron build, no production release/tag, no auto-update. Direct local Mac build alternative:

```sh
git switch agent-v2-dev
git pull --ff-only
npm run check
npm run dist:agent:mac
```

The artifact is `dist/Swish-Agent-arm64-dev2.pkg`. Signing/notarization must be configured/verified before mass deployment; the staging package is unsigned unless a configured signing identity is supplied. Do not bypass organization device security policies.

Isolated tests (Linux workspace):
```sh
npm ci --prefix control-server --no-audit --no-fund --ignore-scripts
npm run check
npm run test:ops
SWISH_TEST_CHROMIUM=/path/to/chromium python tests/portal-preview.py
```
Browser test uses a fake provider key for **preview only**, no API calls. AI usage calls are unit tested with a mocked provider. Linux tests simulate native macOS rename and recovery. No live API, Slack callback, real Mac packaging/runtime or Shade mount was tested locally.

## One Sandbox Mac rollout only

1. Set up staging service with unique secrets and HTTPS; confirm dashboard login.
2. Choose non-live Sandbox Mac. Quit old Swish Control/Live Wall agent and disable its login item; do not run two agents. Install pilot PKG. Double-click `/Applications/Swish Agent Setup.command` or in Terminal (signed-in studio user, not sudo):
   ```sh
   AGENT="/Library/Application Support/Swish Agent"
   "$AGENT/node" "$AGENT/setup-agent.js"
   ```
   Enter staging HTTPS origin, room name, staging enrollment key, local OBS WebSocket password. Do not pass `--migrate` for staging; it explicitly imports old enrollment only for an approved production cutover. Do not install in a studio account that already has a production standalone configuration. Existing settings preserved.
3. Open staging `/monitor` on your computer/phone. Confirm agent version 1.0.0-dev.2, room identity, rates, uptime, IP, OBS and logs. Compare CPU/RSS, OBS dropped frames, replay save and recording with the agent off/on for a full production-length test.
4. Test in a non-production Shade CONTENT folder. Turn on global and that one room's routing; verify source removed only after successful exclusive rename, destination size identical, no new cloud duplicates or transfer spikes, and no unfinished recording moved. Disable both if issues. Native rename may be unsupported on the virtual mount, in which case original is preserved.
5. Collect a 24h and 7d archive; inspect manifest, test log-derived evidence, and verify archive/AI scope.
6. Test Meraki and Slack on staging. Configure personal API key; start with synthetic/non-sensitive telemetry and one explicitly approved AI request. Test budget.
7. Only during deliberate non-live maintenance: optionally set `SWISH_OPS_RECOVERY_ENABLED=1` and for controlled idle restart `SWISH_OPS_RESTART_ENABLED=1`; enable just the test room. Confirm stopped launch and idle restart; test rejected active/unknown output, approval expiry, cooldown and rollback. **Do not start a real broadcast remotely**. Fanatics reconnect is not implemented.
8. Stop pilot: `"$AGENT/node" "$AGENT/setup-agent.js" --uninstall`. Original settings retained; confirm agent stopped before re-enabling previous login item. Existing Beta 38 agent still has copy paths and cannot honor the new policy.

## Remaining before office-wide production

Actual Apple Silicon PKG build and signing/notarization, launchd and macOS log privileges, real Shade mount rename/sync, full-session performance, live API permissions/responses/cost, staging persistent volume & backups, retention review, tested per-room membership/permissions, production database/object-storage migration if scaling beyond this single-server pilot, true process-level network attribution, background web push, human-reviewed richer log excerpts, multi-turn persistent AI chat, alternative provider adapter, verified platform-specific reconnect, and policy-approved autonomous self-healing. AI returns advice only; approved recovery uses a fixed allowlist. Existing Live Wall orientation, roles, UI, provider cropping and release remain separate; no production change.
