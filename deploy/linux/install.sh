#!/bin/bash
# Falcon installer for Linux with systemd: Debian, Ubuntu, Raspberry Pi OS, Armbian, Fedora,
# Arch... on x64 or ARM64. Run it from the unpacked release folder:
#
#   sudo bash install.sh                 asks a few questions (port, sections, admin password)
#   sudo bash install.sh --help          all options, e.g. for scripts:
#   sudo bash install.sh --yes --port 8080 --modules chat,music,files
#
# Run it again with a newer release to update: the database, files and settings are kept.
# Run it again with options to change settings, or edit /etc/falcon/falcon.env and restart.
#
#   app      /opt/falcon                 (replaced on every update)
#   data     /var/lib/falcon             (database, keys, uploaded files - back this up)
#   settings /etc/falcon/falcon.env      (KEY=value, readable by root only)
#   logs     journalctl -u falcon -f
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
app_dir=/opt/falcon
conf_dir=/etc/falcon
env_file=$conf_dir/falcon.env
unit_file=/etc/systemd/system/falcon.service
data_dir=/var/lib/falcon
optional="chat music files wled air"   # sections that can be switched off (see appsettings.json)

port=; listen=; modules=; admin=; wled_host=; air_mac=; https=no; ask=auto; uninstall=no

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
  --https            also set up HTTPS for the home network (own certificate, setup-https.sh)
  --yes, -y          no questions: options and defaults only
  --uninstall        remove the service and the app (data and settings stay)
  --help, -h         this text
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
    -y|--yes) ask=no;;
    --uninstall) uninstall=yes;;
    -h|--help) usage; exit 0;;
    *) die "unknown option $arg (see --help)";;
  esac
  shift
done

[ "$(id -u)" = 0 ] || die "run as root:  sudo bash $0 $*"
command -v systemctl >/dev/null || die "systemd is needed (systemctl not found)"

# ---------- uninstall ----------
if [ $uninstall = yes ]; then
  systemctl disable --now falcon 2>/dev/null || true
  rm -f "$unit_file"
  systemctl daemon-reload
  rm -rf "$app_dir" "$app_dir.old" "$app_dir.new"
  echo "== Falcon removed. Kept: data in $data_dir, settings in $conf_dir, user 'falcon'."
  echo "   To remove everything:  sudo rm -rf $data_dir $conf_dir && sudo userdel falcon"
  exit 0
fi

[ -f "$here/app/Falcon" ] || die "app/Falcon not found next to install.sh - run it from the unpacked release folder"
[ $ask = auto ] && { [ -t 0 ] && ask=yes || ask=no; }

# ---------- settings file ----------
install -d -m 755 "$conf_dir"
first=no
if [ ! -f "$env_file" ]; then
  first=yes
  install -m 600 /dev/null "$env_file"
  echo "# Falcon settings: KEY=value, one per line. After a change:  sudo systemctl restart falcon" >> "$env_file"
  echo "# \"__\" = a level in appsettings.json (Falcon__Modules__Chat = Falcon:Modules:Chat). See docs/en/configuration.md (Russian: docs/ru)" >> "$env_file"
else
  # Put back if the new settings keep Falcon from starting (e.g. a port that is taken).
  cp -p "$env_file" "$env_file.bak"
fi

get_env() { grep -m1 "^$1=" "$env_file" 2>/dev/null | cut -d= -f2- | sed 's/^"\(.*\)"$/\1/' || true; }
set_env() {
  local tmp
  tmp=$(mktemp)
  grep -v "^$1=" "$env_file" > "$tmp" || true
  printf '%s=%s\n' "$1" "$2" >> "$tmp"
  cat "$tmp" > "$env_file"   # keeps owner and rights of the file
  rm -f "$tmp"
}
del_env() { local tmp; tmp=$(mktemp); grep -v "^$1=" "$env_file" > "$tmp" || true; cat "$tmp" > "$env_file"; rm -f "$tmp"; }

# yes/no question; $2 = default (y or n)
confirm() {
  local answer hint=Y/n
  [ "$2" = n ] && hint=y/N
  read -rp "$1 [$hint]: " answer
  answer=${answer:-$2}
  [[ $answer =~ ^[YyДд] ]]
}
ask_value() { local answer; read -rp "$1 [$2]: " answer; echo "${answer:-$2}"; }

# ---------- address and port ----------
current_url=$(get_env Kestrel__Endpoints__Http__Url)
cur_port=5080; cur_listen=0.0.0.0
if [[ $current_url =~ ^http://([^:/]+):([0-9]+) ]]; then cur_listen=${BASH_REMATCH[1]}; cur_port=${BASH_REMATCH[2]}; fi
if [ $ask = yes ] && [ -z "$port" ]; then port=$(ask_value "Port for Falcon" "$cur_port"); fi
if [ $ask = yes ] && [ -z "$listen" ]; then
  if confirm "Open Falcon to other devices on the network? (no = this computer only, e.g. behind a proxy)" \
      "$([ "$cur_listen" = 127.0.0.1 ] && echo n || echo y)"; then listen=0.0.0.0; else listen=127.0.0.1; fi
fi
port=${port:-$cur_port}; listen=${listen:-$cur_listen}
[[ $port =~ ^[0-9]+$ ]] && [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || die "bad port: $port"
set_env Kestrel__Endpoints__Http__Url "http://$listen:$port"

# ---------- sections ----------
is_on() {  # current state of a section: from the settings file, else the default for new installs
  local v
  v=$(get_env "Falcon__Modules__${1^}")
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
        # the device's address right away (empty = fill in later)
        [ $m = wled ] && wled_host=$(ask_value "    WLED controller address (IP or name)" "${wled_host:-$(get_env Wled__Host)}")
        [ $m = air ] && air_mac=$(ask_value "    sensor's Bluetooth address (bluetoothctl devices)" "${air_mac:-$(get_env Air__DeviceMac)}")
      else
        want[$m]=false
      fi
    done
  fi
fi
[ "${want[chat]}" = true ] || want[music]=false
for m in $optional; do set_env "Falcon__Modules__${m^}" "${want[$m]}"; done

if [ "${want[wled]}" = true ]; then
  [ -n "$wled_host" ] || wled_host=$(get_env Wled__Host)
  if [ -n "$wled_host" ]; then set_env Wled__Host "$wled_host"
  else echo "   note: LED_CONTROL needs the controller's address: Wled__Host=... in $env_file"; fi
fi
if [ "${want[air]}" = true ]; then
  [ -n "$air_mac" ] || air_mac=$(get_env Air__DeviceMac)
  if [ -n "$air_mac" ]; then set_env Air__DeviceMac "$air_mac"
  else echo "   note: AIR_MONITOR needs the sensor's address: Air__DeviceMac=... in $env_file"; fi
  set_env Air__Mode Ble
fi

# ---------- first administrator (new install only) ----------
generated=
if [ $first = yes ] || [ -n "$(get_env Falcon__InitialAdmin__Password)" ]; then
  admin=${admin:-$(get_env Falcon__InitialAdmin__UserName)}
  admin=${admin:-admin}
  password=${FALCON_ADMIN_PASSWORD:-$(get_env Falcon__InitialAdmin__Password)}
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
    password=$(tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 20 || true)
    generated=$password
  fi
  [[ $admin =~ ^[A-Za-z0-9._@+-]+$ ]] || die "administrator name: only latin letters, digits and . _ @ + -"
  [ ${#password} -ge 12 ] || die "the administrator password must have at least 12 characters"
  set_env Falcon__InitialAdmin__UserName "$admin"
  # Quoted for systemd: a password may contain spaces, # or quotes.
  escaped=${password//\\/\\\\}; escaped=${escaped//\"/\\\"}
  set_env Falcon__InitialAdmin__Password "\"$escaped\""
fi

# ---------- service user and folders ----------
if ! id falcon >/dev/null 2>&1; then
  echo "== Creating system user 'falcon'"
  useradd --system --home-dir "$data_dir" --no-create-home --shell "$(command -v nologin || echo /bin/false)" falcon
fi
# The air sensor talks to BlueZ over D-Bus; the "bluetooth" group may use it.
groups=
if [ "${want[air]}" = true ] && getent group bluetooth >/dev/null; then groups=bluetooth; fi

# Uploaded files on another disk (Files__StoragePath) must be writable for the service too.
storage=$(get_env Files__StoragePath)
rw_paths=$data_dir
if [ -n "$storage" ]; then
  install -d -m 700 -o falcon -g falcon "$storage"
  rw_paths="$rw_paths $storage"
fi

echo "== Installing service"
cat > "$unit_file" <<EOF
# Written by Falcon's install.sh - run it again instead of editing (changes would be lost).
# Settings: $env_file        Logs: journalctl -u falcon -f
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
EnvironmentFile=$env_file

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

# ---------- the app: new version next to the old one, switch, roll back if it fails ----------
echo "== Installing the app into $app_dir"
rm -rf "$app_dir.new"
cp -a "$here/app" "$app_dir.new"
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
  if [ -d "$app_dir.old" ] || [ -f "$env_file.bak" ]; then
    echo "!! Going back to the previous version and settings"
    systemctl stop falcon || true
    if [ -d "$app_dir.old" ]; then rm -rf "$app_dir"; mv "$app_dir.old" "$app_dir"; fi
    if [ -f "$env_file.bak" ]; then cat "$env_file.bak" > "$env_file"; rm -f "$env_file.bak"; fi
    systemctl reset-failed falcon 2>/dev/null || true
    systemctl start falcon || true
  fi
  exit 1
fi
rm -rf "$app_dir.old" "$env_file.bak"

# Falcon answers only after creating the administrator: the password is not needed in the
# settings file any more (it is in the database, hashed). Change it later in USERS.
del_env Falcon__InitialAdmin__Password

if [ $https = no ] && [ $ask = yes ] && [ "$listen" != 127.0.0.1 ] && [ -z "$(get_env Falcon__Https__Port)" ]; then
  confirm "Set up HTTPS for the home network (own certificate, installed once on each device)?" n && https=yes
fi
if [ $https = yes ]; then
  command -v openssl >/dev/null || die "HTTPS needs openssl (apt install openssl)"
  bash "$here/setup-https.sh"
fi

# ---------- done ----------
ip=$(hostname -I 2>/dev/null | awk '{print $1}')
echo
echo "== Falcon is running"
https_port=$(get_env Falcon__Https__Port)
if [ "$listen" = 127.0.0.1 ]; then echo "   http://127.0.0.1:$port   (this computer only)"
elif [ -n "$https_port" ]; then echo "   https://${ip:-<this computer>}:$https_port   (http://...:$port redirects there)"
else echo "   http://${ip:-<this computer>}:$port"; fi
echo "   sections: $(for m in $optional; do [ "${want[$m]}" = true ] && printf '%s ' "$m"; done)"
if [ -n "$generated" ]; then
  echo "   administrator: $admin   password: $generated"
  echo "   (shown only now - write it down; change it in USERS -> password)"
elif [ $first = yes ]; then
  echo "   administrator: $admin"
fi
echo "   settings: sudo nano $env_file  then  sudo systemctl restart falcon"
echo "   logs:     journalctl -u falcon -f"
