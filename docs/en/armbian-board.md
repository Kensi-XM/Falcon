**English** · [Русский](../ru/armbian-board.md)

# The author's setup: an Armbian board

How Falcon runs at the author's home: an ARM64 board with Armbian, updated from a Windows PC
over SSH, reachable at home over HTTPS, from outside through Tor and Cloudflare Tunnel, with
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

## Files on an external disk

Set `Files__StoragePath=/mnt/usb/falcon-files` in `/etc/falcon/falcon.env` and add that
folder to `ReadWritePaths` in `deploy/falcon.service`, then deploy again.
