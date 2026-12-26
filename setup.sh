#!/bin/bash
set -e

# OpenSTF Device Farm (v3, from source) — full Linux server setup.
# Run with sudo on Ubuntu 22.04+. Safe to re-run (updates and repairs).
# Usage: sudo bash setup.sh
#
# Installs Docker, adb and Tailscale, runs ADB as adb.service, builds and
# starts docker-compose.yml from this repo, and publishes the wall over HTTPS
# with Tailscale Serve. Licensed customers use the images instead
# (CLIENT_INSTALL.md).

REPO_URL="https://github.com/darisjerez/openstf-docker.git"
INSTALL_DIR="${INSTALL_DIR:-/opt/openstf}"
SERVICE_USER="${SUDO_USER:-$(whoami)}"
SERVICE_HOME=$(getent passwd "$SERVICE_USER" | cut -d: -f6)

echo "============================================"
echo "  OpenSTF Device Farm — Server Setup (v3)"
echo "============================================"
echo "  Install dir:   $INSTALL_DIR"
echo "  Service user:  $SERVICE_USER"
echo ""

if [ "$EUID" -ne 0 ]; then
  echo "ERROR: Please run with sudo"
  exit 1
fi

# ── 1. System packages ──────────────────────────────────────────────

echo "[1/6] Installing system dependencies..."
apt-get update -qq
apt-get install -y -qq git curl android-tools-adb > /dev/null

if ! command -v docker &> /dev/null; then
  echo "  Installing Docker..."
  curl -fsSL https://get.docker.com | sh
  usermod -aG docker "$SERVICE_USER"
fi
systemctl enable --now docker

if ! command -v tailscale &> /dev/null; then
  echo "  Installing Tailscale..."
  curl -fsSL https://tailscale.com/install.sh | sh
fi

# ── 2. Clone / update repo ──────────────────────────────────────────

if [ -d "$INSTALL_DIR/.git" ]; then
  echo "[2/6] Updating repo..."
  sudo -u "$SERVICE_USER" git -C "$INSTALL_DIR" pull --ff-only
else
  echo "[2/6] Cloning repo..."
  git clone "$REPO_URL" "$INSTALL_DIR"
  chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"
fi

# ── 3. ADB systemd service ──────────────────────────────────────────
# Localhost only: every container runs on the host network. Runs as the
# service user so it uses the adbkey the phones already authorized.

echo "[3/6] Creating ADB service..."
if systemctl list-unit-files adb-server.service &> /dev/null; then
  systemctl disable --now adb-server.service 2> /dev/null || true   # pre-v3 unit (adb -a)
  rm -f /etc/systemd/system/adb-server.service
fi
cat > /etc/systemd/system/adb.service << EOF
[Unit]
Description=Android Debug Bridge
After=network.target
Before=docker.service

[Service]
User=$SERVICE_USER
Environment=HOME=$SERVICE_HOME
ExecStartPre=-/usr/bin/adb kill-server
ExecStart=/usr/bin/adb nodaemon server start
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable adb.service
systemctl restart adb.service

# ── 4. Farm service (docker compose) ─────────────────────────────────

echo "[4/6] Creating farm service..."
systemctl disable stf-farm.service 2> /dev/null || true   # pre-v3 name
rm -f /etc/systemd/system/stf-farm.service
cat > /etc/systemd/system/openstf.service << EOF
[Unit]
Description=OpenSTF Device Farm
Requires=docker.service adb.service
After=docker.service adb.service

[Service]
Type=oneshot
RemainAfterExit=yes
User=$SERVICE_USER
WorkingDirectory=$INSTALL_DIR
ExecStart=/usr/bin/docker compose up -d --build
ExecStop=/usr/bin/docker compose down
TimeoutStartSec=600

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable openstf.service
systemctl restart openstf.service

# ── 5. Tailscale HTTPS ───────────────────────────────────────────────
# The wall's video player only works on HTTPS pages.

echo "[5/6] Publishing the wall over HTTPS (Tailscale)..."
if ! tailscale status &> /dev/null; then
  echo "  Log this server in to your tailnet:"
  tailscale up
fi
tailscale set --operator="$SERVICE_USER"
WALL_URL="http://localhost:8088/"
DOMAIN=$(tailscale status --json | python3 -c 'import json, sys; print((json.load(sys.stdin).get("CertDomains") or [""])[0])')
if [ -n "$DOMAIN" ]; then
  timeout 60 tailscale serve --bg --https=443 http://127.0.0.1:8088 > /dev/null
  WALL_URL="https://$DOMAIN/"
else
  echo "  HTTPS certificates are off in this tailnet: enable MagicDNS and HTTPS"
  echo "  Certificates at https://login.tailscale.com/admin/dns, then run:"
  echo "    tailscale serve --bg --https=443 http://127.0.0.1:8088"
fi

# ── 6. Auto-login (no password on boot) ─────────────────────────────

echo "[6/6] Configuring auto-login on tty1..."
mkdir -p /etc/systemd/system/getty@tty1.service.d
cat > /etc/systemd/system/getty@tty1.service.d/override.conf << EOF
[Service]
ExecStart=
ExecStart=-/sbin/agetty --autologin $SERVICE_USER --noclear %I \$TERM
EOF
systemctl daemon-reload

echo ""
echo "============================================"
echo "  Setup complete!"
echo "============================================"
echo ""
echo "  Wall:     $WALL_URL"
echo "            (any phone/computer on the tailnet)"
echo ""
echo "  Services: systemctl status adb openstf"
echo "  Phones:   adb devices -l"
echo "  Boot:     adb → docker → openstf (automatic)"
echo ""
