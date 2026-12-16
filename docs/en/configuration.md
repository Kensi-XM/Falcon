**English** · [Русский](../ru/configuration.md)

# Configuration

All settings with their defaults and comments are in
[`Falcon/appsettings.json`](../../Falcon/appsettings.json). Do not edit that file on a server:
an update replaces it. Set only what you change, in the place your install type uses:

| Install | Where | After a change |
|---|---|---|
| Linux (`install.sh`) | `/etc/falcon/falcon.conf`, one `Key = value` per line (`sudo falcon config`) | `sudo falcon restart` |
| Windows (`install.ps1`) | `C:\Program Files\Falcon\appsettings.Production.json` (JSON) | `Restart-Service Falcon` |
| Docker | `environment:` in `docker-compose.yml` | `docker compose up -d` |
| Development | `Falcon/appsettings.Development.json` or command line | restart `dotnet run` |

The same setting can be written three ways; levels are separated by `:` in JSON paths and on
the command line, and by `__` (two underscores) in environment variables:

```
appsettings JSON      { "Falcon": { "Modules": { "Wled": false } } }
falcon.conf (Linux)   Falcon:Modules:Wled = false
environment variable  Falcon__Modules__Wled=false
command line          ./Falcon --Falcon:Modules:Wled=false
```

Names are not case-sensitive. When the same setting is given in several places, the command
line wins over environment variables, which win over `appsettings.Production.json`, which wins
over `appsettings.json`.

## Sections

| Setting | Default | |
|---|---|---|
| `Falcon:Modules:Chat` | `true` | CHAT |
| `Falcon:Modules:Music` | `true` | MUSIC (also off when CHAT is off) |
| `Falcon:Modules:Files` | `true` | FILES |
| `Falcon:Modules:Wled` | `true` | LED_CONTROL (needs `Wled:Host`) |
| `Falcon:Modules:Air` | `true` | AIR_MONITOR (Linux with Bluetooth, needs `Air:DeviceMac`) |
| `Falcon:Modules:Charger` | `false` | CHARGER: Anker Prime Charger 250W over Bluetooth (Linux) |

The installers and `docker-compose.yml` start with CHAT, MUSIC and FILES on and the two
device sections off. DASHBOARD and USERS cannot be switched off.

A section that is off disappears completely: no menu item, no API, no background work, no
checkbox in USERS. Users keep their access to it, so switching it back on later restores
everything. The log shows what is on at every start:

```
Modules on: dashboard, chat, music, files, admin; off: wled, air
```

## Network

| Setting | Default | |
|---|---|---|
| `Kestrel:Endpoints:Http:Url` | `http://127.0.0.1:5080` | where Falcon listens. `0.0.0.0` = every network card, `127.0.0.1` = this computer only. The installers set it (Linux, Windows `http://0.0.0.0:5080`, Docker `http://0.0.0.0:8080`) |
| `Kestrel:Endpoints:Tor:Url` | `http://127.0.0.1:5081` | a separate local port for a Tor onion service (see [Tor](#tor)); harmless if unused |

More endpoints can be added the same way, e.g. HTTPS with your own certificate:

```
Kestrel__Endpoints__Https__Url=https://0.0.0.0:5443
Kestrel__Endpoints__Https__Certificate__Path=/etc/falcon-tls/falcon.crt
Kestrel__Endpoints__Https__Certificate__KeyPath=/etc/falcon-tls/falcon.key
```

### HTTPS on the home network

Passwords should not travel over plain HTTP, and browsers allow voice messages (microphone)
and the installable app only on HTTPS pages. Options:

1. **Falcon's own certificate** (Linux): `sudo bash install.sh --https`, or later
   `sudo bash setup-https.sh` from the release folder. It creates a small private
   certificate authority (limited to private addresses), a certificate for this machine and
   an HTTPS endpoint on port 5443; plain HTTP from other devices is then redirected to HTTPS.
   Install the CA certificate once on each device: it is served at `/falcon-ca.crt`.
   Settings it adds: `Falcon:Https:Port`, `Falcon:Https:CaCertPath`.
2. **A reverse proxy** with a real certificate (Caddy, nginx, Traefik), see below.
3. **A tunnel** (Cloudflare Tunnel, Tailscale), see below.

### Behind a reverse proxy

Let Falcon listen on `127.0.0.1` only (`install.sh --listen 127.0.0.1`), and the proxy
forward to it. The proxy must pass WebSockets (chat, live sensor data) and allow request
bodies of at least the upload chunk size (`Files:ChunkSizeMB`, 8 MB).

Caddy (gets a certificate by itself):

```
falcon.example.com {
    reverse_proxy 127.0.0.1:5080
}
```

nginx:

```nginx
server {
    server_name falcon.example.com;
    # listen 443 ssl; ssl_certificate ...;

    client_max_body_size 16m;

    location / {
        proxy_pass http://127.0.0.1:5080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;  # map $http_upgrade $connection_upgrade { default upgrade; '' close; }
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 1h;   # chat connections stay open
    }
}
```

So that Falcon sees the visitors' real addresses (logs, login limits) and knows the page
is HTTPS, tell it to trust the proxy:

| Setting | Default | |
|---|---|---|
| `Falcon:Forwarded:Port` | `0` (off) | the local port the proxy connects to; only requests on that port may set `X-Forwarded-For` / `X-Forwarded-Proto` |
| `Falcon:Forwarded:Networks` | empty | proxies that are not on this machine, e.g. another Docker container: `Falcon__Forwarded__Networks__0=172.16.0.0/12` |

Never trust a port that anyone else can reach directly: they could fake their address and
get around the login limits.

### Tor

Falcon works as a Tor onion service. On Linux `sudo falcon tor` sets it up (installs Tor if
needed, adds the lines below, prints the address). By hand: point the onion service at the
separate Tor port, whose
forwarded headers are never trusted:

```
# /etc/tor/torrc
HiddenServiceDir /var/lib/tor/falcon/
HiddenServicePort 80 127.0.0.1:5081
```

## Users and login

| Setting | Default | |
|---|---|---|
| `Falcon:InitialAdmin:UserName` | `admin` | the first administrator, created only when the database has no users |
| `Falcon:InitialAdmin:Password` | empty | at least 12 characters. Needed only for the first start; the installers remove it afterwards |

Everything else about users is done in the USERS section: new accounts (there is no public
sign-up), passwords, which sections each user may open, the chat moderator right.

Failed logins are limited per device: 5 wrong passwords lock that device out for 15 minutes,
without locking the real owner out from a browser that logged in before.

## Chat notifications (Web Push)

A device that switches system notifications on (chat settings, NOTIFICATIONS) subscribes at
its browser maker's push service; Falcon then sends it new messages also when Falcon is closed
there - the only way that works on phones, which freeze pages and installed apps in the
background. The content is encrypted for the device (RFC 8291); the push service only passes
it on. Tor Browser has no push: there only the open page notifies.

| Setting | Default | |
|---|---|---|
| `Falcon:Push:Enabled` | `true` | the default only: admins switch push on / off in USERS → SERVER, and that choice wins (`server-settings.json` in the data folder) |
| `Falcon:Push:Subject` | `mailto:falcon@localhost` | a contact the push services may use (`mailto:` or `https:`) |

Falcon's own push key is created on the first start as `webpush-vapid.pem` in the data
folder (keep it with the backup: a new key makes every device subscribe again, which happens by
itself on its next visit). Falcon contacts only the known push services (Google, Microsoft,
Mozilla, Apple), so the server needs outgoing HTTPS to them.

## Voice message compression (optional)

Where the browser cannot record (Tor Browser switches the microphone off), voice messages come
from the phone's recorder app, usually ~128 kbit/s M4A: 4-8 times bigger than a recording made
in the browser. With [ffmpeg](https://ffmpeg.org/) on the server, Falcon re-encodes such files
to small Opus (16-48 kbit/s, chosen per device in chat settings → VOICE). Without ffmpeg
everything works, the files just stay as they are.

| Setting | Default | |
|---|---|---|
| `Falcon:Voice:Ffmpeg` | `ffmpeg` (from `PATH`) | full path to ffmpeg, if it is somewhere else |

Install it; no restart needed: Falcon looks for ffmpeg at the first voice message (or when
chat settings → VOICE is opened) and, while it is missing, again a minute later. The log says when it is found.

- Debian / Ubuntu / Raspberry Pi OS / Armbian: `sudo apt install ffmpeg`; Fedora: `sudo dnf
  install ffmpeg-free`.
- Windows: `winget install Gyan.FFmpeg`. winget puts it on *your* `PATH`, not the service's,
  so set `Falcon:Voice:Ffmpeg` to the full path of `ffmpeg.exe` ([install-windows.md](install-windows.md#voice-message-compression)).
- Docker: see [docker.md](docker.md#voice-message-compression).

Limits: ffmpeg reads only the uploaded file (no network, audio containers only - no
playlists); one file at a time; files over 40 MB (about 40 minutes at 128 kbit/s) and files that
would take longer than 75 s (about 20 minutes of speech on a small ARM board) stay as they are.
The upload waits for the result, which keeps it under Cloudflare's 100 s request limit.

## Data and files

| Setting | Default | |
|---|---|---|
| `Falcon:DataDirectory` | `App_Data` next to the app; installers: `/var/lib/falcon`, `C:\ProgramData\Falcon`, Docker `/data` | database `falcon.db`, measurements `history.db` (CHARGER, AIR_MONITOR; delete it with Falcon stopped to forget them), encryption keys, uploaded files. Back this folder up |
| `Files:StoragePath` | `<DataDirectory>/files` | uploaded files elsewhere, e.g. an external disk `/mnt/usb/falcon-files` (Linux installer: run `install.sh` again after setting it, so the service may write there) |
| `Files:MaxFileSizeMB` | `4096` | largest file |
| `Files:ChunkSizeMB` | `8` | upload piece size; keep below 100 behind Cloudflare |
| `Files:ReserveFreeSpaceMB` | `200` | uploads are refused when less space would remain |
| `Files:UserQuotaMB` | `0` (no limit) | space per user (admins are not limited) |

## Matrix

The MATRIX section (off by default) is a Matrix client in the browser. The browser never talks
to the homeserver directly: Falcon passes `/api/matrix/hs/_matrix/client/...` and
`.../_matrix/media/...` on to it, only for logged-in users with MATRIX, without Falcon's cookie,
and nothing else (no federation or admin paths). Media is served sandboxed.

| Setting | Default | |
|---|---|---|
| `Falcon:Modules:Matrix` | `false` | switches the section on |
| `Matrix:Homeserver` | `http://127.0.0.1:8008` | the homeserver's client API as Falcon reaches it (usually the same machine) |
| `Matrix:ServerName` | empty | the part after `:` in user IDs, shown at sign-in (`example.org`) |
| `Matrix:MaxUploadMB` | `100` | largest upload passed on |
| `Matrix:AllowOtherServers` | `true` | sign-in may name another homeserver (matrix.org...); Falcon finds it via `.well-known` and passes requests on to `/api/matrix/ext/<server>/...` - https only, never to loopback / LAN / private addresses (checked at every connection) |
| `Matrix:Proxy` | empty | Matrix requests through this proxy, e.g. Tor `socks5://127.0.0.1:9050`: other servers (matrix.org...) always, this Falcon's own homeserver unless it is on this machine or in the home network (`127.0.0.1:8008` stays direct - it never leaves the house) (server names are resolved by the proxy, so no DNS lookup leaves directly either). Empty and `Matrix:Homeserver` is a `.onion` address: Tor at `127.0.0.1:9050` is used by itself. Through Tor, `.onion` servers can also be named at sign-in |

The page needs WebAssembly (`'wasm-unsafe-eval'` in Falcon's CSP: only Falcon's own files). The
library is in `Falcon/wwwroot/js/vendor/matrix`, built from `tools/matrix-bundle` (Node.js is
needed only to update it: `bash tools/matrix-bundle/build.sh --update`).

An admin can change `Homeserver`, `ServerName`, `AllowOtherServers` and `Proxy` in Falcon itself
(USERS → MATRIX), without a restart; those values are kept in `matrix-settings.json` in the data
folder and win over this file (an empty field there means "this file's value").

**Matrix only over Tor** (a Falcon whose Matrix server is someone else's, where Cloudflare is
blocked, or simply so that no Matrix traffic leaves outside Tor): give the homeserver's onion
address. Falcon then talks to it only through the local Tor (`sudo falcon tor` installs it):

```ini
Falcon:Modules:Matrix = true
Matrix:Homeserver = http://<the homeserver's onion>.onion
Matrix:ServerName = example.org
# Matrix:Proxy = socks5://127.0.0.1:9050   (implied by the .onion address)
```

Pictures and sound decrypted in the page are shown from `blob:` addresses (`img-src` /
`media-src blob:` in the CSP; only the page itself can make them). `POST /api/matrix/voice`
converts a recorded voice message to Ogg/Opus with ffmpeg (`Falcon:Voice:Ffmpeg`) and keeps nothing.

## Devices

| Setting | Default | |
|---|---|---|
| `Wled:Host` | empty | IP or name of the WLED controller |
| `Wled:TimeoutSeconds` | `3` | |
| `Air:Mode` | `Ble` | `Ble` = real sensor over Bluetooth (Linux, BlueZ); `Demo` = random values for trying it out |
| `Air:DeviceMac` | empty | the sensor's Bluetooth address (`bluetoothctl devices`) |
| `Air:Adapter` | `hci0` | Bluetooth adapter |
| `Air:StaleAfterSeconds` | `120` | shown as offline after this long without data |
| `Charger:Mode` | `Ble` | `Ble` = the real charger over Bluetooth (Linux, BlueZ); `Demo` = made-up readings for trying the page out |
| `Charger:DeviceMac` | empty | the charger's Bluetooth address; empty = the first `A2345_xxxx` found |
| `Charger:Adapter` | `hci0` | Bluetooth adapter |
| `Charger:Region` | `GB` | two-letter region told to the charger after connecting (as the Anker app does) |

The charger asks for a press on its knob the first time Falcon connects; Falcon then keeps
its client token in `charger-client-token` in the data folder, and the charger recognises it
from then on. What to do when a port's device is charged is kept in `charger-settings.json`
there. The protocol is ported from [SolixBLE](https://github.com/flip-dots/SolixBLE) (MIT).

## Logging

`Logging:LogLevel:Default` (`Information`). Where the log goes: Linux `sudo falcon logs`,
Windows Event Viewer (warnings and errors), Docker `docker compose logs -f`.

## Settings in the app, not here

Some settings belong to a person or a device and are set in Falcon itself, not in the server
settings ([features.md](features.md)):

- per user, on the server: theme, language, time zone, name colour, chat status, chat rooms and their
  auto-delete rules, users and their rights (USERS);
- per device (in that browser): notifications and sounds, photo / video autoload, message
  width, time format, day lines, highlight under the mouse, voice settings, the hidden menu.
