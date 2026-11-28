#!/bin/bash
# HTTPS for Falcon on the home network. Run as root on the board (deploy.ps1 -Https does it).
#
# Creates Falcon's own small certificate authority (CA) once, and a server certificate for the
# board's LAN addresses signed by it. Install the CA certificate on each device ONCE (it is
# served at http://<board>:5080/falcon-ca.crt); after that the browser trusts
# https://<board>:5443 with no warnings.
#
# The CA is name-constrained to private addresses and .local names: even if its key leaked,
# it could not be used to fake any real website.
#
# Run again any time: the CA is kept, the server certificate is reissued when it expires
# within 60 days or when the board's addresses changed (--renew forces it).
set -euo pipefail

dir=/etc/falcon-tls   # not under /etc/falcon: that folder is closed to the service user
env=/etc/falcon/falcon.env
port=5443
days=825            # Apple devices reject server certificates valid for longer

install -d -m 750 -o root -g falcon "$dir"
cd "$dir"

# ---- CA (10 years) ----
if [ ! -f falcon-ca.key ]; then
  echo "== Creating Falcon CA"
  umask 077
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out falcon-ca.key
  openssl req -x509 -new -key falcon-ca.key -sha256 -days 3650 \
    -subj "/CN=Falcon home CA ($(hostname))" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "nameConstraints=critical,permitted;IP:192.168.0.0/255.255.0.0,permitted;IP:10.0.0.0/255.0.0.0,permitted;IP:172.16.0.0/255.240.0.0,permitted;DNS:local,permitted;DNS:$(hostname)" \
    -out falcon-ca.crt
  umask 022
  chmod 600 falcon-ca.key
  chmod 644 falcon-ca.crt
fi

# ---- Server certificate ----
ips=$(hostname -I)
san="DNS:$(hostname),DNS:$(hostname).local"
for ip in $ips; do
  case "$ip" in *:*) ;; *) san="$san,IP:$ip";; esac   # IPv4 only (the CA allows private IPv4)
done

reissue=no
[ "${1:-}" = "--renew" ] && reissue=yes
[ -f falcon.crt ] || reissue=yes
if [ $reissue = no ] && ! openssl x509 -in falcon.crt -noout -checkend $((60*86400)) >/dev/null; then reissue=yes; fi
if [ $reissue = no ] && [ "$(cat falcon.san 2>/dev/null)" != "$san" ]; then reissue=yes; fi

if [ $reissue = yes ]; then
  echo "== Issuing server certificate for: $san"
  umask 077
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out falcon.key.new
  openssl req -new -key falcon.key.new -subj "/CN=$(hostname)" -out falcon.csr
  cat > falcon.ext <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=$san
EOF
  openssl x509 -req -in falcon.csr -CA falcon-ca.crt -CAkey falcon-ca.key -CAcreateserial \
    -sha256 -days $days -extfile falcon.ext -out falcon.crt.new
  rm -f falcon.csr falcon.ext
  umask 022
  mv falcon.key.new falcon.key
  mv falcon.crt.new falcon.crt
  echo "$san" > falcon.san
  # The service reads the key; nobody else may.
  chown root:falcon falcon.key falcon.crt
  chmod 640 falcon.key
  chmod 644 falcon.crt
  changed=yes
else
  echo "== Server certificate is fine (valid until $(openssl x509 -in falcon.crt -noout -enddate | cut -d= -f2))"
  changed=no
fi

# ---- Falcon settings ----
# Installed with install.sh: falcon.conf ("Key = value"); the author's board: falcon.env.
conf=/etc/falcon/falcon.conf
if [ -f "$conf" ]; then
  add_env() { local key=${1//__/:}; grep -q "^[[:space:]]*$key[[:space:]]*=" "$conf" || { echo "$key = $2" >> "$conf"; changed=yes; }; }
  http_url=$(sed -n 's/^[[:space:]]*Kestrel:Endpoints:Http:Url[[:space:]]*=[[:space:]]*//p' "$conf" | tail -1)
else
  add_env() { grep -q "^$1=" "$env" || { echo "$1=$2" >> "$env"; changed=yes; }; }
  http_url=$(grep -m1 '^Kestrel__Endpoints__Http__Url=' "$env" | cut -d= -f2- || true)
fi
add_env Kestrel__Endpoints__Https__Url "https://0.0.0.0:$port"
add_env Kestrel__Endpoints__Https__Certificate__Path "$dir/falcon.crt"
add_env Kestrel__Endpoints__Https__Certificate__KeyPath "$dir/falcon.key"
add_env Falcon__Https__Port "$port"
add_env Falcon__Https__CaCertPath "$dir/falcon-ca.crt"

if [ $changed = yes ] && systemctl is-active -q falcon; then
  echo "== Restarting Falcon"
  systemctl restart falcon
fi

ip=$(echo $ips | awk '{print $1}')
echo
echo "== HTTPS: https://$ip:$port"
http_port=$(echo "$http_url" | grep -oE '[0-9]+$' || echo 5080)
echo "   CA certificate to install on each device: http://$ip:${http_port:-5080}/falcon-ca.crt"
echo "   Check that the downloaded file has this SHA-256 fingerprint:"
openssl x509 -in falcon-ca.crt -noout -fingerprint -sha256 | cut -d= -f2
