#!/bin/bash
# Installs a Falcon build uploaded by deploy.ps1 into /opt/falcon and restarts the service.
# Run as root. If the new version doesn't start, the previous one is restored.
set -euo pipefail

src=/tmp/falcon-deploy
url=http://127.0.0.1:5080/login.html

if [ ! -f /etc/falcon/falcon.env ]; then
  echo "First-time setup is missing. Run:  .\\deploy\\deploy.ps1 -Setup"
  exit 2
fi

# Encrypted data (setup-encryption.sh) that is not opened yet: install, but nothing can start.
locked=no
if [ -f /etc/systemd/system/falcon.service.d/encrypted.conf ] && ! mountpoint -q /var/lib/falcon; then
  locked=yes
fi

echo "== Installing service unit"
install -m 644 "$src/falcon.service" /etc/systemd/system/falcon.service
# Data is private to the service (new files get 600 via UMask; fix older ones too).
if [ -d /var/lib/falcon ] && [ $locked = no ]; then
  chown -R falcon:falcon /var/lib/falcon
  chmod -R go-rwx /var/lib/falcon
fi
systemctl daemon-reload
systemctl enable falcon >/dev/null 2>&1

echo "== Unpacking new version"
rm -rf /opt/falcon.new
mkdir /opt/falcon.new
tar -xzf "$src/falcon.tar.gz" -C /opt/falcon.new --no-same-owner
# Archives made on Windows mark every file writable for everyone - reset to sane rights:
# owned by root, read-only for the service.
chown -R root:root /opt/falcon.new
chmod -R u=rwX,go=rX /opt/falcon.new
chmod 755 /opt/falcon.new/Falcon

echo "== Switching versions"
systemctl stop falcon 2>/dev/null || true
rm -rf /opt/falcon.old
if [ -d /opt/falcon ] && [ -n "$(ls -A /opt/falcon)" ]; then mv /opt/falcon /opt/falcon.old; else rm -rf /opt/falcon; fi
mv /opt/falcon.new /opt/falcon
systemctl start falcon || true

if [ $locked = yes ]; then
  rm -rf /opt/falcon.old "$src"
  echo "== Installed, but the data is LOCKED: run falcon-unlock (or .\\deploy\\unlock.ps1) to start Falcon"
  exit 0
fi

echo "== Waiting for the app to answer"
code=000
for _ in $(seq 1 180); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$url" || true)
  [ "$code" = 200 ] && break
  sleep 1
done

if [ "$code" != 200 ]; then
  echo "!! New version did not start (HTTP $code). Last log lines:"
  journalctl -u falcon -n 40 --no-pager || true
  if [ -d /opt/falcon.old ]; then
    echo "!! Restoring the previous version"
    systemctl stop falcon || true
    rm -rf /opt/falcon.failed
    mv /opt/falcon /opt/falcon.failed
    mv /opt/falcon.old /opt/falcon
    systemctl start falcon || true
  fi
  exit 1
fi

rm -rf /opt/falcon.old "$src"
echo "== OK: Falcon is running ($(systemctl is-active falcon))"
ip=$(hostname -I | awk '{print $1}')
if grep -q '^Falcon__Https__Port=' /etc/falcon/falcon.env; then
  echo "   LAN: https://$ip:$(grep '^Falcon__Https__Port=' /etc/falcon/falcon.env | cut -d= -f2)"
else
  echo "   LAN: http://$ip:5080"
fi
if [ -f /var/lib/tor/falcon/hostname ]; then echo "   Tor: http://$(cat /var/lib/tor/falcon/hostname)"; fi
