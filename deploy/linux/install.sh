#!/bin/bash
# Falcon installer for Linux with systemd: Debian, Ubuntu, Raspberry Pi OS, Armbian, Fedora,
# Arch... on x64 or ARM64. Run it from the unpacked release folder - or from a clone of the
# repository (deploy/linux/install.sh): it then builds Falcon first (needs the .NET 10 SDK).
#
#   sudo bash install.sh                 asks a few questions (port, sections, admin, HTTPS, Tor)
#   sudo bash install.sh --yes           no questions: defaults (admin password generated and shown)
#   sudo bash install.sh --help          all options, e.g.
#   sudo bash install.sh --yes --port 8080 --modules chat,music,files --tor
#
# Run it again with a newer release to update: the database, files and settings are kept.
# Afterwards everything is done with the "falcon" command:
#
#   sudo falcon status | config | restart | logs | users | passwd NAME | useradd NAME | tor | backup
#
#   app      /opt/falcon                 (replaced on every update)
#   data     /var/lib/falcon             (database, keys, uploaded files - back this up)
#   settings /etc/falcon/falcon.conf     (Key = value; edit with: sudo falcon config)
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
app_dir=/opt/falcon
conf_dir=/etc/falcon
conf_file=$conf_dir/falcon.conf
env_file=$conf_dir/falcon.env          # secrets only (the first admin's password, until first start)
unit_file=/etc/systemd/system/falcon.service
helper=/usr/local/bin/falcon
data_dir=/var/lib/falcon
optional="chat music files wled air"   # sections that can be switched off (see appsettings.json)

port=; listen=; modules=; admin=; wled_host=; air_mac=; https=no; tor=ask; ask=auto; uninstall=no
uninstall_opts=()

usage() {
  cat <<'EOF'
Falcon installer.  sudo bash install.sh [options]

  --port N           HTTP port (default 5080)
  --listen ADDRESS   0.0.0.0 = open to the home network (default),
                     127.0.0.1 = this computer only (behind nginx / Caddy / a tunnel)
  --modules LIST     sections to switch on, comma separated (the rest go off):
                       chat   messages, rooms, voice messages, attachments
                       music  playlist of all music sent to the chat (needs chat)
                       files  personal and shared file folders
                       wled   WLED LED strip control (needs --wled-host)
                       air    Qingping air sensor over Bluetooth (needs --air-mac)
                     default for a new install: chat,music,files
  --wled-host IP     address of the WLED controller
  --air-mac MAC      Bluetooth address of the Qingping sensor (bluetoothctl devices)
  --admin NAME       name of the first administrator (new install only; default admin)
                     password: asked, or taken from FALCON_ADMIN_PASSWORD, or generated
  --https            also set up HTTPS for the home network (own certificate)
  --tor / --no-tor   also make Falcon reachable over Tor (an onion address), or don't ask
  --yes, -y          no questions: options and defaults only
  --uninstall        remove Falcon (same as: sudo falcon uninstall): asks whether to remove the
                     data, settings, HTTPS certificates, onion service and Tor too
    --purge          with --uninstall: remove all of that (one question to confirm)
    --backup[=DIR]   with --uninstall: archive the data first (default: your home folder)
                     with --yes: no questions (only the service, app and command; with --purge: all)
  --help, -h         this text

Later: sudo falcon help   (passwords, accounts, settings, logs, Tor, backups)
EOF
}

die() { echo "!! $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  arg=$1; val=
  case "$arg" in --*=*) val=${arg#*=}; arg=${arg%%=*};; esac
  case "$arg" in
    --port|--listen|--modules|--admin|--wled-host|--air-mac)
      if [ -z "$val" ]; then [ $# -ge 2 ] || die "$arg needs a value"; val=$2; shift; fi
      case "$arg" in
        --port) port=$val;; --listen) listen=$val;; --modules) modules=$val;;
        --admin) admin=$val;; --wled-host) wled_host=$val;; --air-mac) air_mac=$val;;
      esac;;
    --https) https=yes;;
    --tor) tor=yes;;
    --no-tor) tor=no;;
    -y|--yes) ask=no;;
    --uninstall) uninstall=yes;;
    --purge) uninstall_opts+=(--purge);;
    --backup) uninstall_opts+=("--backup${val:+=$val}");;
    -h|--help) usage; exit 0;;
    *) die "unknown option $arg (see --help)";;
  esac
  shift
done

[ "$(id -u)" = 0 ] || die "run as root:  sudo bash $0 $*"
command -v systemctl >/dev/null || die "systemd is needed (systemctl not found)"

# ---------- uninstall ----------
# The "falcon" command does it (one place for the rules): the installed one, else the copy here.
if [ $uninstall = yes ]; then
  [ $ask = no ] && uninstall_opts+=(--yes)
  for h in "$helper" "$here/falcon"; do
    [ -f "$h" ] && exec bash "$h" uninstall "${uninstall_opts[@]}"
  done
  die "the 'falcon' helper is missing - nothing to run the uninstall with"
fi

[ $ask = auto ] && { [ -t 0 ] && ask=yes || ask=no; }

# yes/no question; $2 = default (y or n)
confirm() {
  local answer hint=Y/n
  [ "$2" = n ] && hint=y/N
  read -rp "$1 [$hint]: " answer
  answer=${answer:-$2}
  [[ $answer =~ ^[YyДд] ]]
}
ask_value() { local answer; read -rp "$1 [$2]: " answer; echo "${answer:-$2}"; }

# ---------- the app: from the release package, or built from this repository ----------
app_src=$here/app
helper_src=$here/falcon
https_script=$here/setup-https.sh
build_tmp=
from_repo=          # set when built from a clone: "sudo falcon update" pulls and rebuilds it
cleanup() { [ -n "$build_tmp" ] && rm -rf "$build_tmp"; return 0; }
trap cleanup EXIT

if [ ! -f "$app_src/Falcon" ]; then   # -f: packages built on Windows keep no execute bit
  repo=$(cd "$here/../.." && pwd)
  [ -f "$repo/Falcon/Falcon.csproj" ] ||
    die "app/Falcon not found next to install.sh - run it from the unpacked release folder (or from a clone of the repository)"
  case "$(uname -m)" in
    x86_64|amd64) rid=linux-x64;;
    aarch64|arm64) rid=linux-arm64;;
    *) die "no build for $(uname -m) - Falcon runs on x64 and ARM64";;
  esac
  # Built as the owner of the clone, in their own login environment (-l: their HOME, so their
  # .NET SDK in ~/.dotnet, their NuGet cache) - never root-owned files in their folder.
  builder=$(stat -c %U "$repo")
  runuser -l "$builder" -c 'command -v dotnet >/dev/null' 2>/dev/null ||
    die "building from the repository needs the .NET 10 SDK for user '$builder' (https://dot.net) - or download a release package"
  build_tmp=$(mktemp -d)
  chown "$builder" "$build_tmp"
  echo "== Building Falcon ($rid) as $builder - the first build takes a few minutes"
  runuser -l "$builder" -c "cd '$repo' && dotnet publish Falcon/Falcon.csproj -c Release -r $rid --self-contained \
    -o '$build_tmp/app' -p:DebugType=none -nologo -v:q" || die "the build failed (see above)"
  from_repo=$repo
  app_src=$build_tmp/app
  helper_src=$repo/deploy/linux/falcon
  https_script=$repo/deploy/setup-https.sh
fi
[ -f "$helper_src" ] || die "the 'falcon' helper is missing next to install.sh"

# ---------- service user (owns the data; reads the settings) ----------
if ! id falcon >/dev/null 2>&1; then
  echo "== Creating system user 'falcon'"
  useradd --system --home-dir "$data_dir" --no-create-home --shell "$(command -v nologin || echo /bin/false)" falcon
fi

# ---------- settings file ----------
install -d -m 755 "$conf_dir"
new_conf=no
if [ ! -f "$conf_file" ]; then
  new_conf=yes
  install -m 640 -o root -g falcon /dev/null "$conf_file"
  cat > "$conf_file" <<'EOF'
# Falcon settings.  Edit:  sudo falcon config      (or edit this file, then: sudo falcon restart)
# One setting per line:  Key = value  - the keys of appsettings.json with ":" between levels.
# All settings: docs/en/configuration.md (Russian: docs/ru/configuration.md) in the repository.

# ---- Network ----
# Web page: 0.0.0.0 = the whole home network, 127.0.0.1 = this computer only (behind a proxy).
Kestrel:Endpoints:Http:Url = http://0.0.0.0:5080
# Tor delivers onion visitors here (this computer only; sudo falcon tor sets it up).
Kestrel:Endpoints:Tor:Url = http://127.0.0.1:5081

# ---- Sections: true = on, false = off (DASHBOARD and USERS are always on; MUSIC needs CHAT) ----
Falcon:Modules:Chat = true
Falcon:Modules:Music = true
Falcon:Modules:Files = true
Falcon:Modules:Wled = false
Falcon:Modules:Air = false

# ---- Devices (for LED_CONTROL and AIR_MONITOR) ----
# Wled:Host = 192.168.1.50
# Air:DeviceMac = CC:B5:D1:00:00:00

# ---- Files ----
# Files:StoragePath = /mnt/usb/falcon-files     (uploaded files on another disk; run install.sh again after)
# Files:MaxFileSizeMB = 4096
EOF
fi
chown root:falcon "$conf_file"; chmod 640 "$conf_file"
cp -p "$conf_file" "$conf_file.bak"   # put back if the new settings keep Falcon from starting

conf_get() { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$conf_file" | tail -1; }
conf_set() {   # replaces the line with that key, or adds it at the end
  local tmp; tmp=$(mktemp)
  if grep -q "^[[:space:]]*$1[[:space:]]*=" "$conf_file"; then
    awk -v k="$1" -v v="$2" '{ key = $0; sub(/[ \t]*=.*/, "", key); sub(/^[ \t]+/, "", key)
      if (key == k && $0 !~ /^[ \t]*#/) { if (!done) print k " = " v; done = 1 } else print }' "$conf_file" > "$tmp"
  else
    cat "$conf_file" > "$tmp"; printf '%s = %s\n' "$1" "$2" >> "$tmp"
  fi
  cat "$tmp" > "$conf_file"; rm -f "$tmp"   # keeps owner and rights
}

# Secrets file (root only, read by systemd). Older versions kept every setting here: those move
# to falcon.conf, so there is one place to look.
[ -f "$env_file" ] || install -m 600 /dev/null "$env_file"
env_get() { grep -m1 "^$1=" "$env_file" 2>/dev/null | cut -d= -f2- | sed 's/^"\(.*\)"$/\1/' || true; }
env_set() { local tmp; tmp=$(mktemp); grep -v "^$1=" "$env_file" > "$tmp" || true; printf '%s=%s\n' "$1" "$2" >> "$tmp"; cat "$tmp" > "$env_file"; rm -f "$tmp"; }
env_del() { local tmp; tmp=$(mktemp); grep -v "^$1=" "$env_file" > "$tmp" || true; cat "$tmp" > "$env_file"; rm -f "$tmp"; }
cp -p "$env_file" "$env_file.bak"
moved=0
while IFS= read -r line; do
  [[ $line =~ ^([A-Za-z0-9_]+)=(.*)$ ]] || continue
  key=${BASH_REMATCH[1]}; value=${BASH_REMATCH[2]}
  [[ $key == Falcon__InitialAdmin__Password ]] && continue
  value=${value#\"}; value=${value%\"}
  conf_set "${key//__/:}" "$value"
  env_del "$key"
  moved=$((moved + 1))
done < "$env_file.bak"
if [ $moved -gt 0 ]; then
  echo "== Moved $moved setting(s) from $env_file to $conf_file"
fi
sed -i '/^# Falcon settings: KEY=value/d; /^# "__" = a level/d' "$env_file"   # comments of older versions
if ! grep -q '^# Secrets' "$env_file"; then   # (sed '1i' does nothing on an empty file)
  tmp=$(mktemp); { echo '# Secrets for Falcon (root only): just the first admin password, until the first start. Settings: falcon.conf'; cat "$env_file"; } > "$tmp"
  cat "$tmp" > "$env_file"; rm -f "$tmp"
fi

# ---------- address and port ----------
# Port in use by something else than Falcon? (ss shows the owner as root)
port_taken() { ss -ltnpH "sport = :$1" 2>/dev/null | grep -v '"Falcon"' | grep -q .; }
port_problem() {
  [[ $1 =~ ^[0-9]+$ ]] && [ "$1" -ge 1 ] && [ "$1" -le 65535 ] || { echo "not a port number"; return; }
  [ "$1" = "$(conf_get 'Kestrel:Endpoints:Tor:Url' | grep -oE '[0-9]+$' || echo 5081)" ] && { echo "Falcon's own Tor port"; return; }
  case "$1" in 9050|9051|9150) echo "a Tor port (Tor uses it itself)"; return;; esac
  port_taken "$1" && { echo "already used by another program"; return; }
  true
}
current_url=$(conf_get 'Kestrel:Endpoints:Http:Url')
cur_port=5080; cur_listen=0.0.0.0
if [[ $current_url =~ ^http://([^:/]+):([0-9]+) ]]; then cur_listen=${BASH_REMATCH[1]}; cur_port=${BASH_REMATCH[2]}; fi
if [ $ask = yes ] && [ -z "$port" ]; then
  while :; do
    port=$(ask_value "Port for Falcon" "$cur_port")
    problem=$(port_problem "$port")
    [ -z "$problem" ] && break
    echo "   $port: $problem - pick another one"
  done
fi
port=${port:-$cur_port}
problem=$(port_problem "$port"); [ -z "$problem" ] || die "port $port: $problem (--port N)"
if [ $ask = yes ] && [ -z "$listen" ]; then
  if confirm "Open Falcon to other devices on the network? (no = this computer only, e.g. behind a proxy)" \
      "$([ "$cur_listen" = 127.0.0.1 ] && echo n || echo y)"; then listen=0.0.0.0; else listen=127.0.0.1; fi
fi
listen=${listen:-$cur_listen}
conf_set 'Kestrel:Endpoints:Http:Url' "http://$listen:$port"

# ---------- sections ----------
is_on() {  # current state of a section: from the settings file, else the default for new installs
  local v
  v=$(conf_get "Falcon:Modules:${1^}")
  if [ -n "$v" ]; then [ "$v" = true ]; else [[ " chat music files " == *" $1 "* ]]; fi
}
declare -A want
if [ -n "$modules" ]; then
  for m in $optional; do want[$m]=false; done
  for m in ${modules//,/ }; do
    [[ " $optional " == *" $m "* ]] || die "unknown section '$m' (one of: $optional)"
    want[$m]=true
  done
else
  for m in $optional; do is_on "$m" && want[$m]=true || want[$m]=false; done
  if [ $ask = yes ]; then
    echo "Sections (DASHBOARD and USERS are always on):"
    for m in $optional; do
      case $m in
        chat)  q="CHAT - messages, rooms, voice messages, attachments";;
        music) [ "${want[chat]}" = true ] || { want[music]=false; continue; }
               q="MUSIC - one playlist of all music sent to the chat";;
        files) q="FILES - personal and shared file folders";;
        wled)  q="LED_CONTROL - a WLED LED strip on your network";;
        air)   q="AIR_MONITOR - Qingping air sensor over Bluetooth";;
      esac
      if confirm "  $q?" "$([ "${want[$m]}" = true ] && echo y || echo n)"; then
        want[$m]=true
        # the device's address right away (empty = fill in later with: sudo falcon config)
        [ $m = wled ] && wled_host=$(ask_value "    WLED controller address (IP or name)" "${wled_host:-$(conf_get 'Wled:Host')}")
        [ $m = air ] && air_mac=$(ask_value "    sensor's Bluetooth address (bluetoothctl devices)" "${air_mac:-$(conf_get 'Air:DeviceMac')}")
      else
        want[$m]=false
      fi
    done
  fi
fi
[ "${want[chat]}" = true ] || want[music]=false
for m in $optional; do conf_set "Falcon:Modules:${m^}" "${want[$m]}"; done

if [ "${want[wled]}" = true ]; then
  [ -n "$wled_host" ] || wled_host=$(conf_get 'Wled:Host')
  if [ -n "$wled_host" ]; then conf_set 'Wled:Host' "$wled_host"
  else echo "   note: LED_CONTROL needs the controller's address: Wled:Host = ... (sudo falcon config)"; fi
fi
if [ "${want[air]}" = true ]; then
  [ -n "$air_mac" ] || air_mac=$(conf_get 'Air:DeviceMac')
  if [ -n "$air_mac" ]; then conf_set 'Air:DeviceMac' "$air_mac"
  else echo "   note: AIR_MONITOR needs the sensor's address: Air:DeviceMac = ... (sudo falcon config)"; fi
  conf_set 'Air:Mode' Ble
fi

# ---------- first administrator (no database yet = new install) ----------
first=no
[ -f "$data_dir/falcon.db" ] || first=yes
generated=
if [ $first = yes ]; then
  admin=${admin:-$(conf_get 'Falcon:InitialAdmin:UserName')}
  admin=${admin:-admin}
  password=${FALCON_ADMIN_PASSWORD:-$(env_get Falcon__InitialAdmin__Password)}
  if [ -z "$password" ] && [ $ask = yes ]; then
    admin=$(ask_value "Administrator name" "$admin")
    while :; do
      read -rsp "Administrator password (at least 12 characters, empty = generate one): " password; echo
      [ -z "$password" ] && break
      [ ${#password} -ge 12 ] || { echo "   too short"; continue; }
      read -rsp "Once more: " again; echo
      [ "$password" = "$again" ] && break
      echo "   the passwords differ"
    done
  fi
  if [ -z "$password" ]; then
    password=$(tr -dc 'A-HJ-NP-Za-km-z2-9' < /dev/urandom | head -c 20 || true)
    generated=$password
  fi
  [[ $admin =~ ^[A-Za-z0-9._@+-]+$ ]] || die "administrator name: only latin letters, digits and . _ @ + -"
  [ ${#password} -ge 12 ] || die "the administrator password must have at least 12 characters"
  conf_set 'Falcon:InitialAdmin:UserName' "$admin"
  # Quoted for systemd: a password may contain spaces, # or quotes. Removed after the first start.
  escaped=${password//\\/\\\\}; escaped=${escaped//\"/\\\"}
  env_set Falcon__InitialAdmin__Password "\"$escaped\""
fi

# ---------- optional: HTTPS and Tor (asked now, done after the start) ----------
if [ $https = no ] && [ $ask = yes ] && [ "$listen" != 127.0.0.1 ] && [ -z "$(conf_get 'Falcon:Https:Port')" ]; then
  confirm "Set up HTTPS for the home network (needed for voice messages and the app; own certificate, installed once on each device)?" n && https=yes
fi
if [ $tor = ask ]; then
  tor=no
  if [ $ask = yes ] && [ ! -d /var/lib/tor/falcon ]; then
    confirm "Make Falcon reachable over Tor too (an onion address; installs Tor if needed)?" n && tor=yes
  fi
fi

# The air sensor talks to BlueZ over D-Bus; the "bluetooth" group may use it.
groups=
if [ "${want[air]}" = true ] && getent group bluetooth >/dev/null; then groups=bluetooth; fi

# Uploaded files on another disk (Files:StoragePath) must be writable for the service too.
storage=$(conf_get 'Files:StoragePath')
rw_paths=$data_dir
if [ -n "$storage" ]; then
  install -d -m 700 -o falcon -g falcon "$storage"
  rw_paths="$rw_paths $storage"
fi

echo "== Installing service"
cat > "$unit_file" <<EOF
# Written by Falcon's install.sh - run it again instead of editing (changes would be lost).
# Settings: $conf_file (sudo falcon config)        Logs: sudo falcon logs
[Unit]
Description=Falcon home dashboard
After=network-online.target bluetooth.target
Wants=network-online.target

[Service]
Type=notify
User=falcon
Group=falcon
${groups:+SupplementaryGroups=$groups}
WorkingDirectory=$app_dir
ExecStart=$app_dir/Falcon
Restart=always
RestartSec=5
# The first start creates the database; slow SD cards need a while.
TimeoutStartSec=300
TimeoutStopSec=30
Environment=ASPNETCORE_ENVIRONMENT=Production
Environment=DOTNET_PRINT_TELEMETRY_MESSAGE=false
Environment=Falcon__DataDirectory=$data_dir
Environment=FALCON_CONFIG=$conf_file
EnvironmentFile=-$env_file

# Data (database with password hashes, keys, files) readable by the service only.
StateDirectory=falcon
StateDirectoryMode=0700
UMask=0077

# Hardening: read-only system, no access to /home, devices, kernel or other processes.
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$rw_paths
CapabilityBoundingSet=
AmbientCapabilities=
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
RestrictNamespaces=true
RestrictRealtime=true
RestrictSUIDSGID=true
LockPersonality=true
RemoveIPC=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable falcon >/dev/null 2>&1

install -m 755 "$helper_src" "$helper"

# ---------- the app: new version next to the old one, switch, roll back if it fails ----------
echo "== Installing the app into $app_dir"
rm -rf "$app_dir.new"
cp -a "$app_src" "$app_dir.new"
chown -R root:root "$app_dir.new"
chmod -R u=rwX,go=rX "$app_dir.new"
chmod 755 "$app_dir.new/Falcon"

systemctl stop falcon 2>/dev/null || true
rm -rf "$app_dir.old"
[ -d "$app_dir" ] && mv "$app_dir" "$app_dir.old"
mv "$app_dir.new" "$app_dir"
restarts() { systemctl show -p NRestarts --value falcon 2>/dev/null || echo 0; }
restarts_before=$(restarts)
systemctl start falcon || true

echo "== Waiting for Falcon to answer"
check() {
  if command -v curl >/dev/null; then curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/login.html" || true
  elif command -v wget >/dev/null; then wget -q -O /dev/null "http://127.0.0.1:$port/login.html" && echo 200 || true
  else systemctl is-active -q falcon && echo 200 || true
  fi
}
code=000
for _ in $(seq 1 120); do
  code=$(check)
  [ "$code" = 200 ] && break
  # Crashed twice already (systemd restarts it): no point in waiting the full two minutes.
  [ "$(restarts)" -ge $((restarts_before + 2)) ] && break
  sleep 1
done
if [ "$code" != 200 ]; then
  echo "!! Falcon did not start (HTTP $code). Last log lines:"
  journalctl -u falcon -n 30 --no-pager | grep -vi "EntityFrameworkCore.Migrations" || true
  echo "!! Going back to the previous version and settings"
  systemctl stop falcon || true
  if [ -d "$app_dir.old" ]; then rm -rf "$app_dir"; mv "$app_dir.old" "$app_dir"; fi
  cat "$conf_file.bak" > "$conf_file"; cat "$env_file.bak" > "$env_file"
  rm -f "$conf_file.bak" "$env_file.bak"
  if [ $new_conf = yes ] && [ ! -d "$app_dir" ]; then rm -f "$conf_file"; fi
  systemctl reset-failed falcon 2>/dev/null || true
  [ -d "$app_dir" ] && systemctl start falcon || true
  exit 1
fi
rm -rf "$app_dir.old" "$conf_file.bak" "$env_file.bak"

# Where "sudo falcon update" finds the clone (installed from a release package: no git updates).
if [ -n "$from_repo" ]; then echo "$from_repo" > "$conf_dir/source"; else rm -f "$conf_dir/source"; fi

# Falcon answers only after creating the administrator: the password is not needed in the
# settings any more (it is in the database, hashed). Change it with: sudo falcon passwd NAME
env_del Falcon__InitialAdmin__Password

if [ $https = yes ]; then
  command -v openssl >/dev/null || die "HTTPS needs openssl (apt install openssl)"
  bash "$https_script"
fi
tor_ok=yes
if [ $tor = yes ]; then "$helper" tor || tor_ok=no; fi

# ---------- done ----------
echo
echo "== Falcon is running"
"$helper" status | sed 1d
echo "   sections: $(for m in $optional; do [ "${want[$m]}" = true ] && printf '%s ' "$m"; done)"
if [ -n "$generated" ]; then
  echo "   administrator: $admin   password: $generated"
  echo "   (shown only now - write it down; change it with: sudo falcon passwd $admin)"
elif [ $first = yes ]; then
  echo "   administrator: $admin"
fi
[ $tor_ok = no ] && echo "   Tor: not ready yet - run 'sudo falcon tor' again in a minute"
echo
echo "   sudo falcon help         everything else: settings, passwords, accounts, logs, Tor, backups"
