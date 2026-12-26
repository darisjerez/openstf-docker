# OpenSTF Client Install Guide

This is the install guide for licensed deployments. The custom services
(wall, healer, monitor, device-info) are distributed as private
Docker images pulled from GitHub Container Registry (GHCR).

## Prerequisites

- Linux host (Ubuntu 22.04+ recommended) — `network_mode: host` does not
  work reliably on Docker Desktop for Mac/Windows.
- Docker Engine 20.10+ and Docker Compose v2.
- Android platform-tools on the host (`sudo apt install android-tools-adb`).
- A GHCR Personal Access Token provided by your vendor (read-only, scoped to
  `read:packages`). Treat this like a password.

## 1. Authenticate to GHCR

Your vendor will give you:

- `GHCR_USERNAME` — typically the vendor's GitHub username.
- `GHCR_TOKEN` — a per-client PAT with `read:packages` scope only.

Log in once on the host:

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u "$GHCR_USERNAME" --password-stdin
```

The credential is persisted in `~/.docker/config.json`. If your vendor
rotates your token, run the same command again with the new value.

## 2. Configure environment

Copy the example env file and fill in your server's public IP:

```bash
cp .env.example .env
sed -i "s/PUBLIC_IP=.*/PUBLIC_IP=$(hostname -I | awk '{print $1}')/" .env
```

Optional: pin a specific image version (defaults to `latest`):

```bash
echo "STF_IMAGE_TAG=v1.0.0" >> .env
```

## 3. Install your license

OpenSTF is licensed per machine. The license file only works on the machine
it was issued for and stops working on its expiry date.

Get this machine's code (the images must already be pulled):

```bash
docker compose -f docker-compose.client.yml pull
docker compose -f docker-compose.client.yml run --rm --no-deps spotify-healer node loader.js --machine-code
```

Send the printed code (e.g. `11FC-AC90-E75A-D452-65F9-2044-BC8C-30C6`) to
your vendor. Save the license file they send back as `license/license.json`
next to your compose file:

```bash
mkdir -p license && cp /path/to/received-license.json license/license.json
```

Without a valid license, the OpenSTF services (healer, monitor,
device-info) refuse to start and log this machine's code. The license is
checked locally — no internet connection is needed. Renewals arrive as a new
license file; replace `license/license.json` and run `docker compose ... restart`.

The machine code comes from this host's hardware ID and `/etc/machine-id`.
Reinstalling the OS or replacing the motherboard changes it and requires a
new license from your vendor.

## 4. Start ADB on the host

Run ADB as a systemd service so it comes back after crashes and reboots, and
starts before Docker. Replace `dj` with the user that owns `~/.android/adbkey`
(the key your phones authorized).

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
ExecStart=/usr/bin/adb -a nodaemon server start
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now adb.service
adb devices -l
```

The healer and monitor containers only connect to this server — they never
start their own. If it is down, the monitor logs
`host ADB server is not running` and the wall shows no devices.

## 5. Bring up the stack

```bash
docker compose -f docker-compose.client.yml --env-file .env up -d
```

Verify:

```bash
docker compose -f docker-compose.client.yml ps
curl http://localhost/healthz   # nginx
curl http://localhost:7100      # STF
```

## 6. Access the UI

- Portal: `http://<server-ip>/`
- Device wall: `http://<server-ip>/wall`
- STF: `http://<server-ip>:7100`

## Updating

When your vendor releases a new version:

```bash
docker compose -f docker-compose.client.yml pull
docker compose -f docker-compose.client.yml up -d
```

If `STF_IMAGE_TAG` is pinned in `.env`, update it first.

## Token rotation

If you lose access (`docker pull` returns 401), your token may have been
rotated. Get a new one from your vendor and re-run step 1. The new token
takes effect on the next `docker pull` — running containers keep running.

## What you do NOT have

- Source code for the wall, healer, monitor, or device-info
  services. These are distributed as compiled images only.
- Permission to redistribute the images or share your GHCR token.

If you need a feature or have a bug to report, contact your vendor.
