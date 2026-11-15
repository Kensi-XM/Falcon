#!/bin/bash
# One-time hardening of the board (run as root). Safe to run again.
#   scp deploy/harden-board.sh root@BOARD:/tmp/ && ssh root@BOARD bash /tmp/harden-board.sh
set -euo pipefail

echo "== rpcbind (port 111, only needed for NFS network shares)"
# findmnt exits 0 even when nothing matches - check its output instead.
if [ -n "$(findmnt -n -t nfs,nfs4 2>/dev/null)" ] || [ -n "$(grep -E '\snfs4?\s' /etc/fstab 2>/dev/null)" ]; then
  echo "  NFS mounts found - rpcbind kept"
else
  systemctl disable --now rpcbind.service rpcbind.socket 2>/dev/null || true
  echo "  disabled: $(systemctl is-active rpcbind.socket 2>/dev/null || true)"
fi

echo "== LLMNR (port 5355, Windows-style name lookup on the LAN)"
mkdir -p /etc/systemd/resolved.conf.d
printf '[Resolve]\nLLMNR=no\n' > /etc/systemd/resolved.conf.d/90-no-llmnr.conf
systemctl restart systemd-resolved 2>/dev/null || true

echo "== First admin password in /etc/falcon/falcon.env"
if grep -q '^Falcon__InitialAdmin__Password=' /etc/falcon/falcon.env 2>/dev/null; then
  # The admin exists already; the password is only used when the database is empty.
  sed -i '/^Falcon__InitialAdmin__Password=/d' /etc/falcon/falcon.env
  echo "  removed (to recreate the admin on an empty database: add the line again)"
else
  echo "  not present"
fi

echo "== Old Apache site leftovers"
if [ -d /var/www/html ]; then
  chown -R root:www-data /var/www/html
  chmod -R u=rwX,g=rX,o= /var/www/html
  echo "  /var/www/html no longer world-writable"
fi
if grep -q '^HiddenServiceDir /var/lib/tor/hidden_service/' /etc/tor/torrc; then
  # Points to port 80 where nothing runs any more. Keys stay on disk; uncomment to restore.
  sed -i -e 's|^HiddenServiceDir /var/lib/tor/hidden_service/|#&|' -e 's|^HiddenServicePort 80 127.0.0.1:80$|#&|' /etc/tor/torrc
  systemctl reload tor || systemctl restart tor
  echo "  old Apache onion service disabled in /etc/tor/torrc"
fi

echo "== Done"
