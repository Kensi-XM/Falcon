**English** · [Русский](../ru/armbian-board.md)

# The author's setup: an Armbian board

How Falcon runs at the author's home: an ARM64 board with Armbian, updated from a Windows PC
over SSH, reachable at home over HTTPS, from outside through Tor and (optionally) Cloudflare Tunnel, with
the data on an encrypted volume. The scripts are in `deploy/` and are specific to this
setup; for a normal installation use [install-linux.md](install-linux.md).

## Deploying from Windows

One-time: let this computer log in with an SSH key (you type the board password once):

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\setup-ssh-key.ps1 root@<board>
```

First install (creates the `falcon` service user, folders, asks for the admin password and
an optional Tor address):

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\deploy.ps1 -Setup
```

Every update afterwards (build for `linux-arm64`, upload, restart, health check, automatic
rollback if the new version does not start):

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\deploy.ps1
```

Other switches of `deploy.ps1`:

| Switch | Runs on the board |
|---|---|
| `-Https` | `setup-https.sh`: own CA + HTTPS on 5443 for the home network |
| `-Encrypt` | `setup-encryption.sh`: moves the data into a LUKS volume (unlocked by hand after a reboot: `deploy\unlock.ps1`) |
| `-Tunnel` | `setup-tunnel.sh`: Cloudflare Tunnel on 5080, Tor on its own port 5081 |

## On the board

| | |
|---|---|
| `/opt/falcon` | the app |
| `/var/lib/falcon` | data (on the encrypted volume after `-Encrypt`) |
| `/etc/falcon/falcon.env` | settings and secrets |
| `journalctl -u falcon -f` | log |
| `ffmpeg` (`apt install ffmpeg`) | compresses voice messages from phone recorder apps ([configuration.md](configuration.md#voice-message-compression-optional)) |
| `deploy/health-report.sh`, `deploy/chat-report.py` | quick checks of the board and the chat data |

The service unit is `deploy/falcon.service` (installed by `install-on-board.sh`); it is
tuned for a 2 GB board (heap limit, Bluetooth group for the air sensor).

## Turning Cloudflare Tunnel off

The tunnel is optional: the home network (HTTPS on 5443) and Tor (port 5081) work without it.
To switch it off completely (as root on the board):

```bash
B=/root/cloudflared-backup; install -d -m 700 $B
cp -a /etc/cloudflared/token /etc/systemd/system/cloudflared.service \
      /etc/apt/sources.list.d/cloudflared.list /usr/share/keyrings/cloudflare-main.gpg $B/
systemctl disable --now cloudflared cloudflared-update.timer
apt purge -y cloudflared
rm -f /etc/apt/sources.list.d/cloudflared.list /usr/share/keyrings/cloudflare-main.gpg
rm -rf /etc/cloudflared /etc/systemd/system/cloudflared*.service /etc/systemd/system/cloudflared-update.timer
sed -i 's/^Falcon__Forwarded__Port=5080$/# &/' /etc/falcon/falcon.env   # stop trusting X-Forwarded-*
systemctl daemon-reload && systemctl restart falcon
```

Falcon still listens on 127.0.0.1:5080 (local only, used by the deploy checks). The tunnel and
its public hostname stay in the Cloudflare dashboard (shown as down): delete them there, or
bring the tunnel back by installing cloudflared again (`cloudflared service install <token>`,
the token is in the backup) and uncommenting `Falcon__Forwarded__Port=5080`.

## Files on an external disk

Set `Files__StoragePath=/mnt/usb/falcon-files` in `/etc/falcon/falcon.env` and add that
folder to `ReadWritePaths` in `deploy/falcon.service`, then deploy again.
