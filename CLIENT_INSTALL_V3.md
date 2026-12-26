# OpenSTF v3 Install Guide (Linux)

v3 replaces STF and RethinkDB with the OpenSTF device gateway. The wall is
the only screen. Tap a phone to control it, with keyboard, paste and swipe
between phones. The stack is five containers: gateway, wall (nginx), healer,
monitor and device-info.

The wall is served over HTTPS by Tailscale Serve. Browsers only decode the
live video on HTTPS pages, and the tailnet decides who can open the wall.
Nothing is exposed on the LAN.

## Prerequisites

- Linux host (Ubuntu 22.04+ recommended), Docker Engine 20.10+ and Docker
  Compose v2.
- Android platform-tools on the host (`sudo apt install android-tools-adb`).
- Tailscale on the server and on every phone/computer that opens the wall,
  all on the same tailnet. MagicDNS and HTTPS certificates must be enabled
  in the tailnet's admin console (DNS page).
- The GHCR token and license from your vendor (steps 1 and 3 of
  [CLIENT_INSTALL.md](CLIENT_INSTALL.md), using `docker-compose.v3.yml` in
  place of `docker-compose.client.yml`).

## 1. Start ADB on the host

Same unit as in CLIENT_INSTALL.md step 4, but without `-a`. In v3 every
service runs on the host network, so ADB only needs to listen on localhost.
Replace `dj` with the user that owns `~/.android/adbkey`.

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

## 2. Bring up the stack

```bash
docker compose -f docker-compose.v3.yml --env-file .env pull
docker compose -f docker-compose.v3.yml --env-file .env up -d
docker compose -f docker-compose.v3.yml ps
curl -s http://127.0.0.1:9110/healthz      # gateway
curl -sI http://127.0.0.1:8088/wall/       # wall
```

## 3. Publish the wall over HTTPS

Once, as a user allowed to manage Tailscale (`sudo tailscale set --operator=$USER`):

```bash
tailscale serve --bg --https=443 http://127.0.0.1:8088
tailscale serve status
```

Open `https://<machine-name>.<tailnet>.ts.net/` from any device on the
tailnet. The setting survives reboots.

## Upgrading from v2 (STF)

Do this from the directory that holds your v2 `docker-compose.client.yml`, so
both files share the same compose project and license files.

```bash
# 1. Start v3. The old RethinkDB keeps running for now, so device-info
#    imports your labels, accounts and passwords on its first start.
docker compose -f docker-compose.v3.yml --env-file .env pull
docker compose -f docker-compose.v3.yml --env-file .env up -d
docker logs device-info        # "Imported N devices from RethinkDB ..."

# 2. Publish over HTTPS (step 3 above) and check the wall, labels included.

# 3. Remove STF and RethinkDB.
docker rm -f stf stf-rethinkdb
```

The RethinkDB volume stays on disk until you delete it, so going back is
`docker compose -f docker-compose.client.yml up -d`.

If ADB was started with `-a`, switch the unit to the v3 one (step 1).

## Updating

```bash
docker compose -f docker-compose.v3.yml pull
docker compose -f docker-compose.v3.yml up -d
```

If `STF_IMAGE_TAG` is pinned in `.env`, update it first.

## Troubleshooting

- **Wall shows "API error — check token"**: the page was opened over plain
  HTTP, so it fell back to STF. Use the `https://…ts.net` address.
- **No devices**: `adb devices -l` on the host. If it is empty or the command
  hangs, `sudo systemctl restart adb.service`.
- **A phone stays "connecting"**: `docker logs device-gateway`. If the phone
  logs `Device:` but never streams, its system service is stuck. Reboot it
  with `adb -s <serial> reboot`.
