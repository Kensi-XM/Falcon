#!/bin/bash
# Prepares the board for Cloudflare Tunnel. Run as root:  .\deploy\deploy.ps1 -Tunnel
# (after the new version is installed - it must already listen on 127.0.0.1:5081).
#
#   1. Tor gets a port of its own: HiddenServicePort 80 127.0.0.1:5081 (was 5080).
#   2. Falcon__Forwarded__Port=5080: requests on 5080 (cloudflared) may tell the visitor's real
#      IP and "https". Only safe after step 1 - Tor passes on whatever the visitor sends.
#   3. Restart and check that plain HTTP is on 127.0.0.1 only.
#
# cloudflared itself is installed by you: "cloudflared service install <token>" (token from the
# Cloudflare dashboard). The tunnel's public hostname must point to  http://127.0.0.1:5080
# Safe to run again.
set -euo pipefail

env=/etc/falcon/falcon.env
torrc=/etc/tor/torrc
url=http://127.0.0.1:5080/login.html

# ---- 1. Tor -> 5081 (only the HiddenServicePort right after Falcon's HiddenServiceDir) ----
if grep -q '^HiddenServiceDir /var/lib/tor/falcon/' "$torrc"; then
  if sed -n '/^HiddenServiceDir \/var\/lib\/tor\/falcon\//,/^HiddenServicePort/p' "$torrc" | grep -q '127.0.0.1:5080'; then
    cp "$torrc" "$torrc.bak-tunnel"
    sed -i '/^HiddenServiceDir \/var\/lib\/tor\/falcon\//,/^HiddenServicePort/ s/127\.0\.0\.1:5080/127.0.0.1:5081/' "$torrc"
    systemctl reload tor || systemctl restart tor
    echo "== Tor: Falcon's onion now goes to 127.0.0.1:5081 (backup: $torrc.bak-tunnel)"
  else
    echo "== Tor: already on its own port"
  fi
else
  echo "== Tor: no Falcon onion configured - skipped"
fi

# ---- 2. Trust X-Forwarded-* on the tunnel port ----
if ! grep -q '^Falcon__Forwarded__Port=' "$env"; then
  echo 'Falcon__Forwarded__Port=5080' >> "$env"
  echo "== Falcon: trusts X-Forwarded-For/-Proto on 127.0.0.1:5080 (cloudflared)"
fi

# ---- 3. Restart and check ----
if [ -f /etc/systemd/system/falcon.service.d/encrypted.conf ] && ! mountpoint -q /var/lib/falcon; then
  echo "== Data is locked: run falcon-unlock, the new settings apply when Falcon starts"
  exit 0
fi
systemctl restart falcon
code=000
for _ in $(seq 1 120); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$url" || true)
  [ "$code" = 200 ] && break
  sleep 1
done
tor_code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:5081/login.html || true)
echo "== Falcon: tunnel port 5080 -> HTTP $code, Tor port 5081 -> HTTP $tor_code"
echo "== Listening:"
ss -tln | awk 'NR == 1 || /:50(80|81) |:5443 /'
if ss -tln | grep -qE '(0\.0\.0\.0|\*|\[::\]):50(80|81) '; then
  echo "!! Plain HTTP is reachable from the network - check Kestrel settings in $env"
  exit 1
fi
