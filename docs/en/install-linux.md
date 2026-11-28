**English** · [Русский](../ru/install-linux.md)

# Installing on Linux

For any Linux with systemd on a 64-bit x86 or ARM CPU: Debian, Ubuntu, Raspberry Pi OS
(64-bit), Armbian, Fedora, Arch and others. A Raspberry Pi 4 or a similar board with 1 GB of
memory is enough. .NET does not need to be installed: the package contains everything.

Prefer containers? See [docker.md](docker.md).

## 1. Get Falcon

**A release package** - from the [Releases](../../../../releases) page, for your CPU:

| CPU | Package | Check with `uname -m` |
|---|---|---|
| Intel / AMD (PC, server, VM) | `falcon-<version>-linux-x64.tar.gz` | `x86_64` |
| ARM 64-bit (Raspberry Pi 3/4/5, Orange Pi, most boards) | `falcon-<version>-linux-arm64.tar.gz` | `aarch64` |

```bash
tar -xzf falcon-*-linux-*.tar.gz && cd falcon-*/
```

**Or the repository** - with the [.NET 10 SDK](https://dot.net) installed, the installer builds
Falcon itself (a few minutes the first time):

```bash
git clone <repository> Falcon && cd Falcon/deploy/linux
```

## 2. Install

```bash
sudo bash install.sh
```

It asks:

- the **port** (default 5080; a port that is taken - or one Tor uses, like 9050 - is refused);
- whether other devices on the network may open Falcon (no = this computer only, e.g. when
  a reverse proxy runs in front of it);
- which **sections** to switch on (CHAT, MUSIC, FILES, LED_CONTROL, AIR_MONITOR) and, for
  the device sections, the device address;
- on a new install (no database yet): the first **administrator** - name and password; an
  empty password makes the installer generate one and show it once;
- whether to set up **HTTPS** for the home network (needed for voice messages and installing
  the app; [configuration.md](configuration.md#https-on-the-home-network));
- whether to make Falcon reachable **over Tor** too (it installs Tor if needed and prints the
  `.onion` address).

Then it installs Falcon as a service that starts with the computer, waits until Falcon
answers and prints the addresses. Open one in a browser and log in.

### Without questions

```bash
sudo bash install.sh --yes                     # all defaults; the admin password is generated and shown
sudo FALCON_ADMIN_PASSWORD='a long passphrase' bash install.sh --yes \
    --port 8080 --modules chat,music,files --admin admin --tor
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
| `--tor` / `--no-tor` | also set up a Tor onion service / don't ask |
| `--yes` | no questions |
| `--uninstall` | remove Falcon: asks about data, settings, Tor (`--purge` = all of it, `--backup` first); see [Removing](#removing) |

## The `falcon` command

Everything after the installation is done with one command (as root):

```bash
sudo falcon status            # running? addresses (network, HTTPS, Tor)
sudo falcon config            # edit the settings file, then restart
sudo falcon restart           # also: start, stop
sudo falcon logs              # live log (Ctrl+C to leave)
sudo falcon users             # accounts: role, sections
sudo falcon passwd NAME       # new password (asked twice; --random generates one); logs it out everywhere
sudo falcon useradd NAME      # new account: --admin, --modules chat,files, --random
sudo falcon tor               # reach Falcon over Tor: sets up the onion service, shows the address
sudo falcon backup [FOLDER]   # archive of the data, settings and onion key
sudo falcon update            # installed from a git clone: git pull, rebuild, install, restart (-f: rebuild anyway)
sudo falcon uninstall         # remove Falcon: asks about data, settings, Tor (--purge, --yes, --backup)
```

A forgotten administrator password is no problem: `sudo falcon passwd admin`.

## Where things are

| | |
|---|---|
| `/opt/falcon` | the app (replaced on every update) |
| `/var/lib/falcon` | database, keys, uploaded files: **back this up** |
| `/etc/falcon/falcon.conf` | settings, `Key = value` (`sudo falcon config`) |
| `/etc/falcon/falcon.env` | secrets only (root): the first admin password, until Falcon has started once |
| `/usr/local/bin/falcon` | the `falcon` command |
| `/var/lib/tor/falcon` | the onion address key (after `falcon tor`) |
| `falcon.service` | the systemd service, runs as the unprivileged user `falcon` with a read-only system around it |

## Settings

`/etc/falcon/falcon.conf` is a plain text file with comments; the installer writes the usual
settings into it:

```ini
# Web page: 0.0.0.0 = the whole home network, 127.0.0.1 = this computer only
Kestrel:Endpoints:Http:Url = http://0.0.0.0:5080
Falcon:Modules:Chat = true
Falcon:Modules:Wled = false
# Wled:Host = 192.168.1.50
```

Keys are the ones of `appsettings.json` with `:` between levels; every setting is in
[configuration.md](configuration.md). Edit with `sudo falcon config` (it offers to restart),
or run the installer again with options - it keeps everything else:

```bash
sudo bash install.sh --modules chat,music,files,wled --wled-host 192.168.1.50
```

Older versions kept the settings in `falcon.env` as `KEY=value`; the installer moves them to
`falcon.conf` on the next run.

## Updating

**Installed from a git clone:** `sudo falcon update` - it pulls the clone as its owner, shows
the new commits, rebuilds Falcon and installs it (nothing to do = "up to date"). The clone is
remembered in `/etc/falcon/source`.

**Installed from a release package:** get the new release and run its `install.sh` the same way. The
database is migrated automatically on the first start. If the new version (or new settings,
e.g. a port that is taken) does not start, the installer puts the previous version and
settings back.

## Backup

```bash
sudo falcon backup ~/
```

It stops Falcon for a moment (a consistent copy of the database) and archives `/var/lib/falcon`,
`/etc/falcon` and the onion key. To restore, put the folders back (data: owner `falcon`, mode
700) before starting Falcon.

## Removing

```bash
sudo falcon uninstall                   # asks what to remove besides the service and the app
sudo falcon uninstall --purge           # everything Falcon brought (one question to confirm)
sudo falcon uninstall --yes             # no questions: the service, the app and the command; data stays
sudo falcon uninstall --purge --yes     # everything, no questions (scripts)
sudo falcon uninstall --backup          # with any of these: an archive of the data first (--backup=FOLDER)
```

`sudo bash install.sh --uninstall` does the same (also with `--purge`, `--backup`, `--yes`).

Always removed: the service, the app (`/opt/falcon`), the `falcon` command. Asked one by one
(all of them with `--purge`):

- the **data** (accounts, messages, files in `/var/lib/falcon`) - and whether to make a backup
  first; with the data the `falcon` system user goes too;
- the **settings** (`/etc/falcon`);
- the **HTTPS certificates** (`/etc/falcon-tls`);
- Falcon's **onion service**: only its own lines in `/etc/tor/torrc` and its key (the `.onion`
  address is lost); other onion services, bridges and settings stay;
- **Tor itself** - only if Falcon installed it (`sudo falcon tor`) and no other onion service
  uses it.

Never touched: the clone Falcon was built from, the .NET SDK, ffmpeg - they are yours.

### Removing every trace

`falcon-cleanup.sh` (next to `install.sh`, in the package and in `deploy/linux/`) works on its
own - also when the `falcon` command is gone, after an old version, a half-finished install, the
author's board scripts or Docker. It lists what it finds, offers a backup and asks once:

```bash
sudo bash falcon-cleanup.sh --dry-run      # only show what is there
sudo bash falcon-cleanup.sh                # backup? then type "yes"
sudo bash falcon-cleanup.sh --keep-data    # everything except the database and files
sudo bash falcon-cleanup.sh --yes --backup # no questions, archive first (--backup=FOLDER)
```

It finds the service and its drop-ins, `/opt/falcon*`, `/etc/falcon`, `/etc/falcon-tls`,
`/var/lib/falcon` (an encrypted container `/var/lib/falcon.luks` is unmounted and closed
first), the `falcon` / `falcon-lock` / `falcon-unlock` commands, the `falcon` user, Falcon's
lines in `/etc/tor/torrc` and its onion key, Tor itself when Falcon installed it and nothing
else uses it, and Falcon's Docker containers and data volume. Other onion services, other
Docker containers, the clone, the .NET SDK, ffmpeg and cloudflared stay.

## Tor

`sudo falcon tor` (or the installer's question) installs Tor when it is missing, adds Falcon's
onion service to `/etc/tor/torrc` - only its own three lines, other onion services and bridges
stay - and prints the `.onion` address. A new address needs 1-3 minutes before Tor Browser
finds it. Falcon gets onion visitors on its own port 5081 (this computer only) and never trusts
headers coming from there. Tor's own port 9050 is not involved.

## Air sensor (AIR_MONITOR)

Needs Bluetooth with BlueZ (`bluetoothctl` works). Find the sensor's address with
`bluetoothctl devices` (Qingping air monitors), then
`sudo bash install.sh --modules chat,music,files,air --air-mac CC:B5:D1:00:00:00`.
The service joins the `bluetooth` group to talk to BlueZ.

## Voice message compression (optional)

Voice messages from phone recorder apps (Tor Browser cannot record) are made small on the
server when ffmpeg is installed:

```bash
sudo apt install ffmpeg          # Fedora: sudo dnf install ffmpeg-free; no restart needed
```

Details: [configuration.md](configuration.md#voice-message-compression-optional).
