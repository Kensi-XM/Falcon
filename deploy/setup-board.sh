#!/bin/bash
# First-time setup of Falcon on the board (Armbian/Debian). Run as root, interactively:
#   .\deploy\deploy.ps1 -Setup        (from Windows - uploads this script and runs it)
# Safe to run again: existing settings are kept.
set -euo pipefail

echo "== Falcon: first-time setup on $(hostname)"

# 1. Service user: no login shell, no home folder.
if ! id falcon &>/dev/null; then
  useradd --system --no-create-home --shell /usr/sbin/nologin falcon
  echo "  created user 'falcon'"
fi
# Access to Bluetooth (for the Qingping air sensor later).
if getent group bluetooth >/dev/null; then usermod -aG bluetooth falcon; fi

# 2. Folders. /var/lib/falcon (database, keys, files) is created by systemd (StateDirectory).
install -d -m 755 /opt/falcon
install -d -m 700 /etc/falcon

# 3. Secrets: first admin account. The password is typed here and only stored in a root-only file.
if [ ! -f /etc/falcon/falcon.env ]; then
  echo
  echo "First admin account (created on first start, while the database has no users)."
  read -rp "  admin login [admin]: " admin
  admin=${admin:-admin}
  while true; do
    read -rsp "  admin password (min 12 characters): " p1; echo
    read -rsp "  repeat password: " p2; echo
    if [ "$p1" != "$p2" ]; then echo "  passwords differ, try again"; continue; fi
    if [ ${#p1} -lt 12 ]; then echo "  shorter than 12 characters, try again"; continue; fi
    case "$p1" in *\"*|*\'*|*\\*|*\$*) echo "  please avoid the characters \" ' \\ \$ (systemd env file)"; continue;; esac
    break
  done
  umask 077
  cat > /etc/falcon/falcon.env <<EOF
# Falcon secrets and per-device settings (loaded by falcon.service). Root only.
Falcon__InitialAdmin__UserName=$admin
Falcon__InitialAdmin__Password=$p1
# Wled__Host=192.168.2.50
# Files__StoragePath=/mnt/usb/falcon-files
EOF
  unset p1 p2
  echo "  saved /etc/falcon/falcon.env"
else
  echo "  /etc/falcon/falcon.env exists - kept"
fi

# 4. Tor onion address for Falcon (separate from any existing hidden service).
if command -v tor >/dev/null && ! grep -q '^HiddenServiceDir /var/lib/tor/falcon/' /etc/tor/torrc; then
  echo
  read -rp "Make Falcon reachable via its own Tor .onion address? [y/N]: " yn
  if [[ "$yn" =~ ^[YyДд] ]]; then
    cat >> /etc/tor/torrc <<'EOF'

# Falcon home dashboard
HiddenServiceDir /var/lib/tor/falcon/
HiddenServicePort 80 127.0.0.1:5081
EOF
    systemctl reload tor || systemctl restart tor
    for _ in $(seq 1 30); do [ -f /var/lib/tor/falcon/hostname ] && break; sleep 1; done
    echo "  Tor address: http://$(cat /var/lib/tor/falcon/hostname 2>/dev/null || echo '(not ready yet - see /var/lib/tor/falcon/hostname)')"
  fi
fi

echo
echo "== Setup done. The app itself is installed by install-on-board.sh (next step of deploy.ps1)."
