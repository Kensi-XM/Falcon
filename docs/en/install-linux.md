**English** · [Русский](../ru/install-linux.md)

# Installing on Linux

For any Linux with systemd on a 64-bit x86 or ARM CPU: Debian, Ubuntu, Raspberry Pi OS
(64-bit), Armbian, Fedora, Arch and others. A Raspberry Pi 4 or a similar board with 1 GB of
memory is enough. .NET does not need to be installed: the package contains everything.

Prefer containers? See [docker.md](docker.md).

## 1. Download

From the [Releases](../../../../releases) page, take the package for your CPU:

| CPU | Package | Check with `uname -m` |
|---|---|---|
| Intel / AMD (PC, server, VM) | `falcon-<version>-linux-x64.tar.gz` | `x86_64` |
| ARM 64-bit (Raspberry Pi 3/4/5, Orange Pi, most boards) | `falcon-<version>-linux-arm64.tar.gz` | `aarch64` |

```bash
tar -xzf falcon-*-linux-*.tar.gz
cd falcon-*/
```

(Or build the package yourself: [development.md](development.md#packages).)

## 2. Install

```bash
sudo bash install.sh
```

It asks:

- the **port** (default 5080);
- whether other devices on the network may open Falcon (no = this computer only, e.g. when
  a reverse proxy runs in front of it);
- which **sections** to switch on (CHAT, MUSIC, FILES, LED_CONTROL, AIR_MONITOR) and, for
  the device sections, the device address;
- the first **administrator**: name and password (or it generates a password and shows it once);
- whether to set up **HTTPS** for the home network ([configuration.md](configuration.md#https-on-the-home-network)).

Then it installs Falcon as a service that starts with the computer, waits until Falcon
answers and prints the address. Open it in a browser and log in.

### Without questions

Every answer can be given as an option, e.g. for scripts or Ansible:

```bash
sudo FALCON_ADMIN_PASSWORD='a long passphrase' bash install.sh --yes \
    --port 8080 --modules chat,music,files --admin admin
```

`sudo bash install.sh --help` lists all options:

| Option | |
|---|---|
| `--port N` | HTTP port (default 5080) |
| `--listen 0.0.0.0` / `127.0.0.1` | open to the network / this computer only |
| `--modules chat,music,files,wled,air` | sections to switch on; the rest go off |
| `--wled-host IP`, `--air-mac MAC` | device addresses |
| `--admin NAME` | first administrator (password from `FALCON_ADMIN_PASSWORD`, else generated) |
| `--https` | also set up HTTPS with Falcon's own certificate |
| `--yes` | no questions |
| `--uninstall` | remove the service and the app, keep the data |

## Where things are

| | |
|---|---|
| `/opt/falcon` | the app (replaced on every update) |
| `/var/lib/falcon` | database, keys, uploaded files: **back this up** |
| `/etc/falcon/falcon.env` | settings, `KEY=value` (root only) |
| `falcon.service` | the systemd service, runs as the unprivileged user `falcon` with a read-only system around it |

## Everyday commands

```bash
systemctl status falcon             # running?
journalctl -u falcon -f             # live log (failed logins: journalctl -u falcon | grep "Failed login")
sudo systemctl restart falcon       # after changing /etc/falcon/falcon.env
```

## Changing settings

Either run the installer again with new answers or options (it keeps everything else):

```bash
sudo bash install.sh --modules chat,music,files,wled --wled-host 192.168.1.50
```

or edit `/etc/falcon/falcon.env` and restart. All settings: [configuration.md](configuration.md).

## Updating

Download the new release, unpack it, and run its `install.sh` the same way. The database is
migrated automatically on the first start. If the new version (or new settings, e.g. a port
that is taken) does not start, the installer puts the previous version and settings back.

## Backup

Stop Falcon for a consistent copy of the database, copy the data folder, start it again:

```bash
sudo systemctl stop falcon
sudo tar -czf falcon-backup-$(date +%F).tar.gz -C /var/lib falcon
sudo systemctl start falcon
```

The settings in `/etc/falcon` are worth keeping too. To restore, put the folder back
(owner `falcon`, mode 700) before starting Falcon.

## Removing

```bash
sudo bash install.sh --uninstall                       # service and app; data and settings stay
sudo rm -rf /var/lib/falcon /etc/falcon && sudo userdel falcon   # everything
```

## Air sensor (AIR_MONITOR)

Needs Bluetooth with BlueZ (`bluetoothctl` works). Find the sensor's address with
`bluetoothctl devices` (Qingping air monitors), then
`sudo bash install.sh --modules chat,music,files,air --air-mac CC:B5:D1:00:00:00`.
The service joins the `bluetooth` group to talk to BlueZ.

## Voice message compression (optional)

Voice messages from phone recorder apps (Tor Browser cannot record) are made small on the
server when ffmpeg is installed:

```bash
sudo apt install ffmpeg          # Fedora: sudo dnf install ffmpeg-free
sudo systemctl restart falcon
```

Details: [configuration.md](configuration.md#voice-message-compression-optional).
