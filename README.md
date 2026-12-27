# OpenSTF Device Farm

A device wall for a farm of Android phones on USB hubs: live screens of every
phone, tap one to control it (touch, keyboard, paste, swipe between phones),
APK install on one phone or all of them, plus Spotify self-healing, device monitoring and per-device info (labels,
accounts). Runs in Docker; the wall is served over HTTPS by Tailscale Serve.

v3 replaced STF and RethinkDB with our own device gateway (scrcpy-based).

## Architecture

```
┌──────────────────────────── Farm computer ─────────────────────────────┐
│  ADB server (host, 127.0.0.1:5037) ◄── USB hubs + Android phones       │
│        ▲                                                                │
│  ┌─────┴───────────────────────── Docker ────────────────────────────┐  │
│  │ gateway :9110      scrcpy server per phone → H.264 + control (WS) │  │
│  │ spotify-healer :9106   device-monitor :9107   device-info :9109   │  │
│  │ nginx (wall) 127.0.0.1:8088 → /wall /gateway/ /healer/ ...        │  │
│  └───────────────────────────────────▲───────────────────────────────┘  │
│                Tailscale Serve  https://<machine>.<tailnet>.ts.net      │
└──────────────────────────────────────┴─────────────────────────────────┘
          phones / computers on the tailnet open the wall over HTTPS
```

The browser decodes the video with WebCodecs, which only runs on HTTPS pages
(or `localhost`), so the wall is never served over plain HTTP on the LAN.
The tailnet is the access control.

## Ways to run it

| Setup | Compose file | Who |
|-------|--------------|-----|
| Windows installer (Docker Desktop) | `docker-compose.v3.windows.yml` | Customers — see [CLIENT_INSTALL.md](CLIENT_INSTALL.md) |
| Linux, licensed images | `docker-compose.v3.yml` | Customers — see [CLIENT_INSTALL.md](CLIENT_INSTALL.md) |
| Linux, from source | `docker-compose.yml` | Our own servers |

### From source (Linux)

```bash
sudo bash setup.sh
```

Installs Docker, adb and Tailscale, runs ADB as `adb.service` (localhost
only), builds and starts `docker-compose.yml` as `openstf.service`, and
publishes the wall with `tailscale serve --https=443`. Re-run it to update.

By hand:

```bash
docker compose up -d --build
tailscale serve --bg --https=443 http://127.0.0.1:8088
```

### Releases

`publish-images.yml` builds the licensed images (`openstf-gateway`, `-wall`,
`-wall-bridge`, `-healer`, `-monitor`, `-device-info`) on `v*` tags; tags with
a `-` (e.g. `v1.2.0-rc1`) never move `:latest`. `build-windows-installer.yml`
builds `OpenSTF-Setup-<tag>.exe`. Licensing: [licensing/README.md](licensing/README.md).

## Services

| Service | Purpose | Port |
|---------|---------|------|
| **gateway** | Screen streams (H.264 over WebSocket) and phone control, via scrcpy-server v5.2 | 9110 (localhost/docker only) |
| **nginx** | Serves the wall, proxies `/gateway/`, `/healer/`, `/device-info/`, `/monitor/` | 127.0.0.1:8088 |
| **spotify-healer** | Spotify self-healing watcher, Find device, App View app launching | 9106 |
| **device-monitor** | ADB polling: battery, connectivity, auto-reconnect | 9107 |
| **device-info** | Labels, accounts, passwords, activation dates (JSON file in a volume) | 9109 |

## Device wall

- Live thumbnail of every phone; tap a screen to open full control.
- Control view: swipe in the side gutters (or ‹ ›, Alt+←/→) to move between
  phones; the phone and its neighbours stay live so switching is instant.
  Phone keyboard, paste, Back/Home/Recents, notifications, rotate, volume, power.
- APK button (or drop an .apk on the control view): install on this phone or
  on every phone, with a result per phone. Up to 1 GB; split APKs (.apks,
  .xapk) aren't supported.
- Per tile: info panel (label, account, password, activation date), Find
  (flashes the screen), App View, Resume (Spotify healer with duration).
- Search, group by model. On phones the tile buttons collapse to icons.

## Gateway notes

- One scrcpy session per phone; thumbnails and full control share it (a full
  viewer upgrades the session). Cheap encoders only allow one instance.
- Some phones crash on long `app_process` command lines (SM-S260DL), so only
  non-default scrcpy options are passed.
- A phone that logs `Device:` but never opens its socket has a stuck system
  service: reboot it (`adb -s <serial> reboot`).

## Spotify Self-Healing Watcher

Devices in the farm play Spotify music continuously. The healer service automatically detects when Spotify stops playing and restarts playback via ADB.

### How It Works

Every 4-6 minutes (randomized) per watched device, the healer runs:

1. **`adb shell pidof com.spotify.music`** — checks if Spotify is running
2. If not running: launches Spotify with a random playlist, waits 3s, sends play command
3. If running: checks `dumpsys media_session` for `state=3` (playing)
4. If paused: sends `input keyevent 126` (play)

### Hardening Features

- **Playlist rotation** — cycles through a pool of playlists to avoid pattern detection
- **Human-like pauses** — 7% chance per cycle to pause 30-120s then resume
- **Volume variation** — random volume (8-15) per device, 20% chance to vary each cycle
- **Staggered starts** — random initial delay so devices don't all heal simultaneously
- **API key auth** — optional `HEALER_API_KEY` env var to secure endpoints

### API

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/healer/api/status` | All watcher states |
| `POST` | `/healer/api/watch/:serial` | Start watching (body: `{duration}`) |
| `DELETE` | `/healer/api/watch/:serial` | Stop watching |
| `GET` | `/healer/api/watch/:serial` | Single device state |
| `POST` | `/healer/api/find/:serial` | Flash device screen to locate it |
| `GET` | `/healer/api/playlists` | View playlist pool |
| `PUT` | `/healer/api/playlists` | Update playlist pool |
| `GET` | `/healer/metrics` | Metrics (Prometheus text format) |

## Metrics

The healer (`:9106`) and device monitor (`:9107`) expose `/metrics` in
Prometheus text format with per-device `{serial, model}` labels, for ad-hoc
checks.

## Key Files

| File | Purpose |
|------|---------|
| `gateway/gateway.js` | Device gateway (scrcpy sessions, WebSocket streams, input) |
| `gateway/public/index.html`, `stream.js` | Control viewer and the shared H.264 player |
| `wall/grid.html` | Device wall |
| `wall/nginx.conf`, `wall/nginx-bridge.conf` | Wall nginx for Linux (host network) and Windows (bridge) |
| `healer/spotify-healer.js` | Spotify self-healing watcher |
| `monitor/device-monitor.js` | Device polling and auto-reconnect |
| `device-info/device-info.js` | Device info API (JSON store; one-time import from a v2 RethinkDB) |
| `docker-compose.yml` | From-source stack |
| `docker-compose.v3.yml`, `docker-compose.v3.windows.yml` | Licensed stacks (Linux, Windows) |
| `setup.sh` | Linux from-source server setup |
| `installer/windows/` | Windows installer (Inno Setup + PowerShell) |
| `scripts/provision-device.sh` | Android device provisioning |
| `common/protect/`, `licensing/` | Image protection and offline licensing |

## Device Setup

Each Android device requires:

1. **Developer Options** — Settings > About > Tap "Build Number" 7 times
2. **USB Debugging** — Developer Options > Enable USB Debugging
3. **Stay Awake** — Developer Options > Enable Stay Awake (recommended)
4. **File Transfer Mode** — Set USB mode to MTP/File Transfer
5. **Authorize Connection** — Accept the RSA key prompt on the device

Or provision automatically:

```bash
./scripts/provision-device.sh <serial>   # single device
./scripts/provision-device.sh --all      # all connected devices
```

Samsung: also enable Developer Options > USB debugging (Security settings).

## Troubleshooting

- **Wall says "open the wall over HTTPS"**: use `https://<machine>.<tailnet>.ts.net/`
  (or `http://localhost:8088/` on the farm computer).
- **No devices**: `adb devices -l` on the host; `sudo systemctl restart adb`.
  Never let a container start its own adb server (services always pass
  `-H 127.0.0.1`): a USB-less server on :5037 hides every phone.
- **Phone stays "connecting"**: `docker logs device-gateway`; reboot the phone
  if it never opens its socket.
- **Phone unauthorized**: accept the RSA prompt on the phone.
