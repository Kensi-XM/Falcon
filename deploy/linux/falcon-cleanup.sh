#!/bin/bash
# Removes EVERYTHING Falcon left on a Linux machine - from any version and any way it was
# installed (install.sh old or new, the author's board scripts, a half-finished install, Docker).
# Works on its own: it does not need the "falcon" command or the release package.
#
#   sudo bash falcon-cleanup.sh               shows what it found, offers a backup, asks once
#   sudo bash falcon-cleanup.sh --dry-run     only shows what it found
#   sudo bash falcon-cleanup.sh --keep-data   everything except the database and files
#   sudo bash falcon-cleanup.sh --backup      an archive of the data first (--backup=FOLDER)
#   sudo bash falcon-cleanup.sh --yes         no questions (scripts)
#
# Found and removed: the falcon service (and its drop-ins), /opt/falcon*, /etc/falcon,
# /etc/falcon-tls, /var/lib/falcon (also an encrypted container /var/lib/falcon.luks: unmounted
# and closed first), the falcon / falcon-lock / falcon-unlock commands, the "falcon" user,
# Falcon's lines in /etc/tor/torrc and its onion key, Tor itself when Falcon installed it and
# nothing else uses it, Falcon's Docker containers and their data volume.
# Never touched: other onion services and Tor settings, other Docker containers, the clone of
# the repository, the .NET SDK, ffmpeg, cloudflared.
set -uo pipefail

dry=no; yes=no; keep_data=no; do_backup=no; backup_dir=
for a in "$@"; do
  case "$a" in
    --dry-run|-n) dry=yes;;
    --yes|-y) yes=yes;;
    --keep-data) keep_data=yes;;
    --backup) do_backup=yes;;
    --backup=*) do_backup=yes; backup_dir=${a#--backup=};;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0;;
    *) echo "!! unknown option $a (see --help)" >&2; exit 1;;
  esac
done
[ "$(id -u)" = 0 ] || { echo "!! run as root:  sudo bash $0 $*" >&2; exit 1; }
home=$(getent passwd "${SUDO_USER:-root}" | cut -d: -f6)
backup_dir=${backup_dir:-${home:-/root}}

torrc=/etc/tor/torrc
tor_dir=/var/lib/tor/falcon
data=/var/lib/falcon
luks=/var/lib/falcon.luks
mapper=falcon-data

# ---------- look around ----------
found=()      # human-readable list
note() { found+=("$1"); }
size() { du -sh "$1" 2>/dev/null | cut -f1; }

units=()
for u in /etc/systemd/system/falcon.service /lib/systemd/system/falcon.service /usr/lib/systemd/system/falcon.service; do
  [ -f "$u" ] && units+=("$u")
done
[ -d /etc/systemd/system/falcon.service.d ] && units+=(/etc/systemd/system/falcon.service.d)
[ ${#units[@]} -gt 0 ] && note "service:      ${units[*]}  ($(systemctl is-active falcon 2>/dev/null || echo stopped))"

apps=()
for d in /opt/falcon /opt/falcon.old /opt/falcon.new /opt/falcon.failed; do [ -e "$d" ] && apps+=("$d"); done
[ ${#apps[@]} -gt 0 ] && note "app:          ${apps[*]}"

[ -d /etc/falcon ] && note "settings:     /etc/falcon ($(ls /etc/falcon 2>/dev/null | tr '\n' ' '))"
[ -d /etc/falcon-tls ] && note "HTTPS certs:  /etc/falcon-tls"

encrypted=no
{ [ -f "$luks" ] || [ -e "/dev/mapper/$mapper" ]; } && encrypted=yes
if [ -d "$data" ] || [ $encrypted = yes ]; then
  if [ $keep_data = yes ]; then note "data:         KEPT ($data$([ $encrypted = yes ] && echo ", $luks"))"
  else note "DATA:         $data ($(size "$data"): accounts, messages, files)$([ $encrypted = yes ] && echo " + encrypted container $luks ($(size "$luks"))")"; fi
fi

cmds=()
for c in /usr/local/bin/falcon /usr/local/sbin/falcon-lock /usr/local/sbin/falcon-unlock; do [ -f "$c" ] && cmds+=("$c"); done
[ ${#cmds[@]} -gt 0 ] && note "commands:     ${cmds[*]}"

user=no
if id falcon >/dev/null 2>&1; then
  if [ $keep_data = yes ]; then note "user:         falcon KEPT (owns the kept data)"; else user=yes; note "user:         falcon (system user)"; fi
fi

tor_lines=no; tor_pkg=no
if [ -f "$torrc" ] && grep -qE "^HiddenServiceDir[[:space:]]+$tor_dir/?[[:space:]]*$" "$torrc"; then tor_lines=yes; fi
[ $tor_lines = yes ] || [ -d "$tor_dir" ] && note "Tor:          Falcon's onion service (lines in $torrc, key $tor_dir - the .onion address is lost)"
torrc_without_falcon() {   # the same rule as "falcon uninstall": only Falcon's block goes
  awk -v dir="$tor_dir" '
    { line[NR] = $0 }
    END {
      for (i = 1; i <= NR; i++) if (line[i] ~ "^HiddenServiceDir[ \t]+" dir "/?[ \t]*$") {
        drop[i] = 1
        for (j = i + 1; j <= NR && line[j] ~ /^HiddenServicePort[ \t]/; j++) drop[j] = 1
        if (i > 1 && line[i - 1] ~ /^# *Falcon/) { drop[i - 1] = 1; if (i > 2 && line[i - 2] ~ /^[ \t]*$/) drop[i - 2] = 1 }
      }
      for (i = 1; i <= NR; i++) if (!drop[i]) print line[i]
    }' "$torrc"
}
if grep -qx tor /etc/falcon/installed-packages 2>/dev/null && command -v tor >/dev/null; then
  others=$(torrc_without_falcon 2>/dev/null | grep -c '^HiddenServiceDir'); others=${others:-0}
  if [ "${others:-0}" = 0 ]; then tor_pkg=yes; note "Tor package:  tor (Falcon installed it; nothing else uses it)"
  else note "Tor package:  KEPT ($others other onion service(s) use it)"; fi
fi

containers=(); volumes=()
if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
  while read -r id name image; do
    [ -z "$id" ] && continue
    case "$image" in *kensi-xm/falcon*|falcon|falcon:*) containers+=("$id"); note "Docker:       container $name ($image)";; esac
  done < <(docker ps -a --format '{{.ID}} {{.Names}} {{.Image}}')
  if [ $keep_data = no ]; then
    while read -r v; do [ -n "$v" ] && volumes+=("$v") && note "Docker:       volume $v (Falcon's data)"; done \
      < <(docker volume ls -q | grep -E '(^|_)falcon-data$' || true)
  fi
fi

src=$(cat /etc/falcon/source 2>/dev/null || true)

if [ ${#found[@]} -eq 0 ]; then echo "Nothing of Falcon found on this machine."; exit 0; fi
echo "== Falcon on this machine:"
printf '   %s\n' "${found[@]}"
echo "   not touched: ${src:+the clone $src, }the .NET SDK, ffmpeg, cloudflared, other Tor / Docker services"
[ $dry = yes ] && { echo "(dry run: nothing removed)"; exit 0; }

has_data=no
[ $keep_data = no ] && { [ -d "$data" ] || [ $encrypted = yes ] || [ ${#volumes[@]} -gt 0 ]; } && has_data=yes
if [ $yes = no ]; then
  echo
  if [ $has_data = yes ] && [ $do_backup = no ] && [ -d "$data" ]; then
    read -rp "Make a backup of the data first (into $backup_dir)? [Y/n]: " a
    [[ ${a:-y} =~ ^[YyДд] ]] && do_backup=yes
  fi
  read -rp "Remove all of the above$([ $has_data = yes ] && echo ", INCLUDING THE DATA")? Type 'yes': " a
  [ "$a" = yes ] || { echo "nothing removed"; exit 0; }
fi

# ---------- remove ----------
if [ $do_backup = yes ] && [ -d "$data" ] && [ "$(ls -A "$data" 2>/dev/null)" ]; then
  file="$backup_dir/falcon-backup-$(date +%F-%H%M).tar.gz"
  echo "== Backup: $file"
  systemctl stop falcon 2>/dev/null
  tar -czf "$file" --ignore-failed-read -C / "${data#/}" $( [ -d /etc/falcon ] && echo etc/falcon ) $( [ -d "$tor_dir" ] && echo "${tor_dir#/}" ) 2>/dev/null
  chmod 600 "$file"
  [ -s "$file" ] || { echo "!! the backup failed - nothing removed"; exit 1; }
fi

echo "== Stopping and removing the service"
systemctl disable --now falcon 2>/dev/null
for u in "${units[@]}"; do rm -rf "$u"; done
systemctl daemon-reload
systemctl reset-failed falcon 2>/dev/null

for d in "${apps[@]}"; do rm -rf "$d"; done
for c in "${cmds[@]}"; do rm -f "$c"; done

if [ $tor_lines = yes ] || [ -d "$tor_dir" ]; then
  echo "== Removing Falcon's onion service"
  if [ -f "$torrc" ]; then tmp=$(mktemp); torrc_without_falcon > "$tmp"; cat "$tmp" > "$torrc"; rm -f "$tmp"; fi
  rm -rf "$tor_dir"
  if [ $tor_pkg = yes ]; then
    echo "== Removing Tor (Falcon installed it)"
    systemctl disable --now tor 2>/dev/null
    apt-get purge -y -q tor tor-geoipdb >/dev/null 2>&1; apt-get autoremove -y -q >/dev/null 2>&1
  elif systemctl is-active -q tor 2>/dev/null; then
    systemctl restart tor
  fi
fi

for c in "${containers[@]}"; do echo "== Removing Docker container $c"; docker rm -f "$c" >/dev/null; done
for v in "${volumes[@]}"; do echo "== Removing Docker volume $v"; docker volume rm "$v" >/dev/null; done

if [ $keep_data = no ]; then
  if [ $encrypted = yes ]; then
    echo "== Closing the encrypted data container"
    mountpoint -q "$data" && umount "$data"
    [ -e "/dev/mapper/$mapper" ] && cryptsetup close "$mapper"
    rm -f "$luks"
  fi
  [ -d "$data" ] && { echo "== Removing the data"; rm -rf "$data"; }
fi
rm -rf /etc/falcon /etc/falcon-tls
[ $user = yes ] && userdel falcon 2>/dev/null

echo
echo "== Done: Falcon removed$([ $keep_data = yes ] && echo " (data kept in $data)")."
[ -n "${file:-}" ] && echo "   backup: $file"
echo "   left alone: ${src:+the clone $src, }the .NET SDK, ffmpeg - remove them yourself if not needed"
