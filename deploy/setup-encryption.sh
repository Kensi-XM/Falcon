#!/bin/bash
# Moves Falcon's data (database, chat, files, keys) into an encrypted container. Run as root,
# interactively (it asks for the disk password):   .\deploy\deploy.ps1 -Encrypt
#
# The container is a LUKS2 file, /var/lib/falcon.luks, mounted at /var/lib/falcon. Its password
# is NOT stored anywhere on the board: after every reboot Falcon stays off until you run
#   falcon-unlock        (on the board, or .\deploy\unlock.ps1 from Windows)
# A stolen board or eMMC therefore gives nothing away.
#
# Usage: setup-encryption.sh [size]     size of the container, default 6G (can be grown later)
set -euo pipefail

data=/var/lib/falcon
box=/var/lib/falcon.luks
name=falcon-data
size=${1:-6G}
dropin=/etc/systemd/system/falcon.service.d/encrypted.conf

if [ -f "$dropin" ]; then
  echo "Already encrypted ($box). To open it after a reboot: falcon-unlock"
  exit 0
fi
# Left over from an attempt that was interrupted before the data was moved: start over.
[ -e "/dev/mapper/$name" ] && { umount "/dev/mapper/$name" 2>/dev/null || true; cryptsetup close "$name"; }
rm -f "$box"

echo "== Installing cryptsetup"
command -v cryptsetup >/dev/null || { apt-get update -qq && apt-get install -y -qq cryptsetup-bin; }

used=$(du -sb "$data" | cut -f1)
want=$(numfmt --from=iec "$size")
free=$(df --output=avail -B1 /var/lib | tail -1)
if [ "$want" -le $((used + 256*1024*1024)) ]; then echo "!! $size is too small for $(numfmt --to=iec $used) of data"; exit 1; fi
if [ "$want" -ge $((free - 1024*1024*1024)) ]; then echo "!! Not enough free space for $size (free: $(numfmt --to=iec $free))"; exit 1; fi

echo
echo "Choose the DISK password. It is asked after every reboot of the board."
echo "Use a long phrase and keep it in your password manager: if it is lost, ALL Falcon data is lost."
echo

# Key derivation (argon2id) uses one core and 128 MB for ~3 s: all four cores with 512 MB
# made the board reboot (power dip under full load).
echo "== Creating $box ($size)"
fallocate -l "$size" "$box"
chmod 600 "$box"
if ! cryptsetup luksFormat -q --type luks2 --pbkdf argon2id --pbkdf-memory 131072 --pbkdf-parallel 1 --iter-time 3000 --verify-passphrase "$box"; then
  rm -f "$box"; exit 1
fi
echo "Open it with the same password:"
until cryptsetup open "$box" "$name"; do echo "Wrong password, again:"; done
mkfs.ext4 -q -L falcon-data -m 0 "/dev/mapper/$name"

echo "== Copying data (Falcon is stopped meanwhile)"
systemctl stop falcon
tmp=$(mktemp -d)
mount "/dev/mapper/$name" "$tmp"
cp -a "$data/." "$tmp/"
sync
if ! diff -rq "$data" "$tmp" --exclude=lost+found; then
  echo "!! Copy differs - nothing changed, starting Falcon on the old data"
  umount "$tmp"; cryptsetup close "$name"; rm -f "$box"; systemctl start falcon; exit 1
fi
umount "$tmp"; rmdir "$tmp"

mv "$data" "$data.plain"
install -d -m 700 -o falcon -g falcon "$data"
mount -o noatime,nodev,nosuid,noexec "/dev/mapper/$name" "$data"
chown falcon:falcon "$data"
chmod 700 "$data"

echo "== Installing falcon-unlock / falcon-lock"
cat > /usr/local/sbin/falcon-unlock <<EOF
#!/bin/bash
# Opens Falcon's encrypted data and starts Falcon (asks for the disk password).
set -euo pipefail
if ! mountpoint -q $data; then
  [ -e /dev/mapper/$name ] || until cryptsetup open $box $name; do echo "Wrong password, again:"; done
  mount -o noatime,nodev,nosuid,noexec /dev/mapper/$name $data
fi
systemctl start falcon
echo "Falcon is starting (about 10 s)."
EOF
cat > /usr/local/sbin/falcon-lock <<EOF
#!/bin/bash
# Stops Falcon and closes its encrypted data (the password is needed again to open it).
set -euo pipefail
systemctl stop falcon
mountpoint -q $data && umount $data
[ -e /dev/mapper/$name ] && cryptsetup close $name
echo "Falcon is stopped and its data is locked."
EOF
chmod 700 /usr/local/sbin/falcon-unlock /usr/local/sbin/falcon-lock

# Never start on the empty folder underneath (that would create a new, unencrypted database).
mkdir -p "$(dirname "$dropin")"
cat > "$dropin" <<EOF
# Falcon's data is encrypted (setup-encryption.sh): start only after falcon-unlock opened it.
[Unit]
ConditionPathIsMountPoint=$data
EOF
systemctl daemon-reload

echo "== Starting Falcon on the encrypted data"
systemctl start falcon
code=000
for _ in $(seq 1 120); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:5080/login.html || true)
  [ "$code" = 200 ] && break
  sleep 1
done
if [ "$code" != 200 ]; then
  echo "!! Falcon did not start (HTTP $code). The unencrypted copy is kept in $data.plain."
  journalctl -u falcon -n 30 --no-pager || true
  exit 1
fi
echo "   Falcon is running."

echo
echo "The old UNENCRYPTED copy is still in $data.plain."
read -rp "Check the site, then type YES to delete it: " ok
ok=$(echo "$ok" | tr -d '[:space:]' | tr '[:lower:]' '[:upper:]')   # tolerate stray spaces / \r
if [ "$ok" = "YES" ]; then
  rm -rf "$data.plain"
  # Deleted blocks on eMMC are only really erased after TRIM.
  fstrim -v / || true
  echo "   Deleted."
else
  echo "   Kept. Delete it later with:  rm -rf $data.plain && fstrim -v /"
fi

echo
echo "== Done. After every reboot run:  falcon-unlock"
