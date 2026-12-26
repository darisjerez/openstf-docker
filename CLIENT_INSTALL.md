# OpenSTF Client Install Guide

OpenSTF is the device wall: live screens of every phone, tap one to control
it (keyboard, paste, swipe between phones), plus the healer, monitor and
device info services. The services are private Docker images pulled from
GitHub Container Registry (GHCR) and licensed per machine.

The wall is served over HTTPS by **Tailscale Serve**: browsers only decode
the live video on HTTPS pages, and your tailnet decides who can open it.
Nothing is exposed on the LAN.

- **Windows**: run the installer (below). It does everything.
- **Linux**: follow the manual steps further down.

## Before you start (both platforms)

- Tailscale installed and logged in, on the farm computer **and** on every
  phone/computer that will open the wall, all on the same tailnet.
- In the Tailscale admin console, **DNS** page
  (https://login.tailscale.com/admin/dns): turn on **MagicDNS** and
  **HTTPS Certificates**.
- The access token (and, once issued, the license file) from your vendor.

The farm phones on the USB hubs do not need Tailscale.

## Windows

Requires Docker Desktop (Linux containers). Run `OpenSTF-Setup-<version>.exe`
from your vendor. It:

1. checks Docker Desktop and downloads adb,
2. asks for your access token and license file,
3. pulls the images and starts the stack,
4. publishes the wall with Tailscale Serve and points the OpenSTF shortcut at
   `https://<this-pc>.<tailnet>.ts.net/`,
5. sets everything to start at logon.

The last page shows the wall's address, or what is missing for HTTPS
(Tailscale not installed, logged out, HTTPS certificates off). Fix it, then
run **Start Menu > OpenSTF > Enable HTTPS (Tailscale)**. Until then the wall
works on the farm PC itself at `http://localhost:8088/`.

If you don't have a license yet, setup shows this computer's machine code
(copied to the clipboard) to send your vendor. Add the license later from
**Start Menu > OpenSTF > Install license file**. **Start Menu > OpenSTF >
Diagnostics** checks Docker, adb, ports, Tailscale and the license.

Running a new installer over an older (STF) installation upgrades it: device
labels and accounts are copied over and the STF containers removed.

## Linux

Ubuntu 22.04+ recommended, with Docker Engine 20.10+, Docker Compose v2 and
platform-tools (`sudo apt install android-tools-adb`). Work from a directory
holding `docker-compose.v3.yml` from your vendor.

### 1. Authenticate to GHCR

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u "$GHCR_USERNAME" --password-stdin
```

Optional: pin a version (defaults to `latest`):

```bash
echo "STF_IMAGE_TAG=v1.0.0" >> .env
```

### 2. Install your license

The license only works on the machine it was issued for, until its expiry
date, and is checked locally (no internet needed). Get this machine's code:

```bash
docker compose -f docker-compose.v3.yml pull
docker compose -f docker-compose.v3.yml run --rm --no-deps spotify-healer node loader.js --machine-code
```

Send the printed code (e.g. `11FC-AC90-E75A-D452-65F9-2044-BC8C-30C6`) to
your vendor and save the file they send back:

```bash
mkdir -p license && cp /path/to/received-license.json license/license.json
```

Without a valid license the services refuse to start and log the machine
code. Renewals arrive as a new license file: replace `license/license.json`
and restart. Reinstalling the OS or replacing the motherboard changes the
machine code and needs a new license.

### 3. Start ADB on the host

Run ADB as a systemd service so it survives crashes and reboots. Replace `dj`
with the user that owns `~/.android/adbkey` (the key your phones authorized).

```bash
sudo tee /etc/systemd/system/adb.service >/dev/null <<'EOF'
[Unit]
Description=Android Debug Bridge
After=network.target
Before=docker.service

[Service]
User=dj
Environment=HOME=/home/dj
ExecStartPre=-/usr/bin/adb kill-server
ExecStart=/usr/bin/adb nodaemon server start
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now adb.service
adb devices -l
```

The containers only connect to this server, never start their own.

### 4. Start the stack

```bash
docker compose -f docker-compose.v3.yml --env-file .env up -d
docker compose -f docker-compose.v3.yml ps
curl -s http://127.0.0.1:9110/healthz      # gateway
curl -sI http://127.0.0.1:8088/wall/       # wall
```

### 5. Publish the wall over HTTPS

Once, as a user allowed to manage Tailscale (`sudo tailscale set --operator=$USER`):

```bash
tailscale serve --bg --https=443 http://127.0.0.1:8088
tailscale serve status
```

Open `https://<machine-name>.<tailnet>.ts.net/` from any device on the
tailnet. The setting survives reboots.

### Updating

```bash
docker compose -f docker-compose.v3.yml pull
docker compose -f docker-compose.v3.yml up -d
```

If `STF_IMAGE_TAG` is pinned in `.env`, update it first.

## Troubleshooting

- **Wall says "open the wall over HTTPS"**: use the `https://…ts.net`
  address (or `http://localhost:8088/` on the farm PC itself).
- **No devices**: `adb devices -l` on the farm computer. Linux:
  `sudo systemctl restart adb.service`. Windows: run Diagnostics.
- **A phone stays "connecting"**: `docker logs device-gateway`. If the phone
  logs `Device:` but never streams, its system service is stuck. Reboot it
  with `adb -s <serial> reboot`.
- **`docker pull` returns 401**: your access token was rotated. Get a new one
  from your vendor and repeat Linux step 1 (Windows: run the installer again).

## What you do NOT have

- Source code for the services. They are distributed as compiled images only.
- Permission to redistribute the images or share your access token.

If you need a feature or have a bug to report, contact your vendor.
