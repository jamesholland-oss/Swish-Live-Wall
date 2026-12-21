# Swish Live Wall v1.3

A 10-up Electron multiview for monitoring the actual public Fanatics Live, Whatnot and TikTok viewer pages in a phone-oriented layout.

## What changed in v1.3

- Keeps all 10 public pages visible in the normal wall view.
- Keeps Fanatics/TikTok mobile user agents and Whatnot desktop Chrome behavior.
- All feeds start muted.
- Blank slots create no webview at all.
- Embedded pages cannot open extra popup windows.
- Camera, microphone, location, notification and other permissions are denied to embedded pages.
- Chromium disk/media caches are bounded.
- Spellcheck, translation/media-router/component-update overhead is disabled where safe.
- When you enlarge one stream, the other streams' HTML5 media elements are paused until you return to the wall.
- When the whole app is hidden/minimized, media is paused and resumes when visible again.
- macOS and Windows packaging scripts are included.
- Full source code stays editable.

## Important performance reality

The normal 10-up wall still loads up to ten real livestream webpages at the same time because the purpose of this app is to show what viewers actually see, including chat and platform UI. That has a real memory/CPU cost and cannot be made as light as ten raw video players without losing that viewer experience. v1.3 removes avoidable work without intentionally degrading the visible wall.

## Run from source

Install Node.js first, then from this folder:

```bash
npm install
npm start
```

## Build a real macOS app

On a Mac:

```bash
npm install
npm run dist:mac
```

Build output goes into `dist/`. It creates a DMG plus ZIP build.

Unsigned macOS apps may trigger Gatekeeper warnings on other Macs. For broad/internal distribution without warnings, add Apple Developer code signing/notarization later.

## Build a real Windows app

On Windows:

```powershell
npm install
npm run dist:win
```

Build output goes into `dist/`. It creates both an installer and a portable executable.

## Automatic Mac + Windows builds with GitHub

The repository includes `.github/workflows/build.yml`. Push this source to GitHub and either:

1. Run **Build Swish Live Wall** manually from the Actions tab, or
2. Create/push a tag such as `v1.3.0`.

GitHub Actions will build macOS and Windows artifacts separately. This avoids needing a Windows machine just to produce the Windows build.

## Edit stream URLs

Use **Edit Streams** inside the app. Stream configuration is stored in Electron's per-user app-data directory, not in the source folder, so app updates do not need to overwrite your saved URLs.

## Source layout

- `main.js` — Electron app/window/security/session setup
- `renderer.js` — stream grid, webviews, mobile/desktop UA handling, controls and performance behavior
- `preload.js` — safe IPC bridge
- `index.html` — app shell
- `styles.css` — layout and styling
- `package.json` — dependencies + Mac/Windows packaging
- `.github/workflows/build.yml` — automatic cross-platform builds

## v1.3 scope

This remains intentionally local. There is no database or central server yet. That makes it easier to test and integrate with other production software later without prematurely locking in an architecture.



## Office portrait display (beta.36)

1. On the Mac connected to the portrait-mounted TV, set the external display to the correct 90° or 270° orientation in macOS Displays settings and maximize/full-screen Swish Control on that display.
2. Select the **Live Wall / Display Only** role.
3. Open the gear icon and select **Portrait 3×3 — Office Daytime (9:16)**, then apply. The profile uses the first nine configured streams excluding streams named Smash. The saved list is unchanged; Auto or Landscape restores the normal selection.
4. Press **Refresh Streams** to reconnect the displayed streams in a staggered sequence.

Display Only keeps the computer display awake and avoids deliberately pausing streams when the app loses visibility. Fanatics viewer URLs retain `bypassstillwatching=true`; a low-frequency playback watchdog acknowledges recognizable continuation prompts and attempts recovery from detectable player stalls. Provider outages, ended shows, authentication and changes to provider player behavior can still interrupt playback. Leave TV-specific eco timers and auto-off disabled for continuous office viewing.


## Office slate and channel swap (beta.37)

- In the Portrait 3×3 profile, click **Show Smash** or **Show Poke WN** in the top toolbar. They occupy the same ninth tile; the other eight webviews are retained. The choice is saved for this device.
- Display Only monitors the public viewer pages independently of the room agents. Two consecutive recognizable end-of-stream messages turn a tile into the Swish slate. Buffering and load failures are not treated as offline. A full-wall slate appears only when every displayed stream is confirmed off air.
- The wall periodically rechecks the configured public URLs and removes the slate after playback resumes. Different provider show URLs may need to be updated in the stream settings; the app cannot verify an ended show if the provider does not expose a recognizable status message.
- To use official artwork, open Settings, choose a PNG/JPG/WebP under 2 MB under **Off-air logo**, then apply display settings. The default is a local SWISH text wordmark. The logo is saved on the display computer, not sent to any server.
- Disable **Show Swish slate when streams end** in Settings to show the underlying provider pages at all times.


## Studio reference layout (beta.38)

Portrait 3×3 (row-major):

| Left | Center | Right |
| --- | --- | --- |
| Whatnot Breaks | Fanatics Breaks | TikTok Breaks |
| Whatnot Hits | Fanatics Bats | TikTok Grails |
| Whatnot Poke / Smash | TikTok Rips | TikTok Poke |

The manual switch stays in the bottom-left tile. Landscape, Auto and Portrait 3×4 retain their original configured stream order. Every Live Wall tile has a locally bundled platform mark; the stream itself is not modified.

The beta.38 workflow publishes the arm64 Mac DMG as soon as its Mac job finishes, without waiting for Windows. Windows installer and portable assets attach to that release afterwards.

Platform artwork sources: [Whatnot](https://github.com/homarr-labs/dashboard-icons/blob/main/svg/whatnot.svg), [TikTok](https://github.com/homarr-labs/dashboard-icons/blob/main/svg/tiktok.svg), [Fanatics](https://commons.wikimedia.org/wiki/File:Fanatics_company_logo.svg) (red flag mark from the published company logo). Marks identify the platforms displaying public streams; they do not imply endorsement.

## Agent V2 development pilot

See [AGENT_V2_PILOT.md](AGENT_V2_PILOT.md) for implementation scope, test commands, staging-only Mac packaging, safe migration/rollback and required production validation. The mobile monitoring portal is served by the separate server at `/monitor`. Version `2.0.0-beta.39.dev.1` is a development checkpoint, not a production release.
