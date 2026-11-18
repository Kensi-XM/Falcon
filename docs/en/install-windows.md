**English** · [Русский](../ru/install-windows.md)

# Installing on Windows

Windows 10, 11 or Windows Server, 64-bit. Falcon runs as a Windows service: it starts with
the computer, nobody has to be logged in. .NET does not need to be installed.

AIR_MONITOR (Bluetooth sensor) works on Linux only; everything else works on Windows.

## 1. Download

From the [Releases](../../../../releases) page take `falcon-<version>-win-x64.zip` and unpack it
(right click, Extract All).

## 2. Install

Open PowerShell **as administrator** (Start, type `PowerShell`, right click, Run as
administrator), go to the unpacked folder and run the installer:

```powershell
cd $HOME\Downloads\falcon-1.0.0-win-x64
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

It asks for the port (default 5080), whether other devices may open Falcon, which sections
to switch on, and the first administrator's name and password (or generates a password and
shows it once). If other devices may connect, it offers a firewall rule for **private**
(home) networks only.

At the end it prints the address, e.g. `http://192.168.1.20:5080`.

### Without questions

```powershell
$env:FALCON_ADMIN_PASSWORD = 'a long passphrase'
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Yes -Port 8080 -Modules chat,music,files -OpenFirewall
```

| Option | |
|---|---|
| `-Port N` | HTTP port |
| `-Listen 0.0.0.0` / `127.0.0.1` | open to the network / this computer only |
| `-Modules chat,music,files,wled` | sections to switch on; the rest go off |
| `-WledHost IP` | WLED controller address |
| `-Admin NAME` | first administrator (password from `$env:FALCON_ADMIN_PASSWORD`, else generated) |
| `-OpenFirewall` | add the firewall rule without asking |
| `-InstallDir`, `-DataDir` | other folders than the defaults below |
| `-Yes` | no questions |
| `-Uninstall` | remove the service and the app, keep the data |

## Where things are

| | |
|---|---|
| `C:\Program Files\Falcon` | the app (replaced on every update) |
| `C:\Program Files\Falcon\appsettings.Production.json` | your settings (kept on updates) |
| `C:\ProgramData\Falcon` | database, keys, uploaded files: **back this up** |
| service `Falcon` | runs as the virtual account `NT SERVICE\Falcon`, which may write only to the data folder |

## Everyday commands (PowerShell as administrator)

```powershell
Get-Service Falcon
Restart-Service Falcon        # after changing appsettings.Production.json
```

Errors and warnings go to Event Viewer → Windows Logs → Application.

## Changing settings

Run `install.ps1` again with other answers or options, or edit
`appsettings.Production.json` (JSON, same structure as
[`appsettings.json`](../../Falcon/appsettings.json)) and restart the service. Example:

```json
{
  "Kestrel": { "Endpoints": { "Http": { "Url": "http://0.0.0.0:5080" } } },
  "Falcon": {
    "DataDirectory": "C:\\ProgramData\\Falcon",
    "Modules": { "chat": true, "music": true, "files": true, "wled": true, "air": false }
  },
  "Wled": { "Host": "192.168.1.50" }
}
```

All settings: [configuration.md](configuration.md).

## Updating

Unpack the new release and run its `install.ps1`. Settings and data stay; the database is
migrated on the first start.

## Backup

Stop the service, copy `C:\ProgramData\Falcon` (and `appsettings.Production.json`), start it:

```powershell
Stop-Service Falcon
Compress-Archive C:\ProgramData\Falcon "$HOME\falcon-backup-$(Get-Date -Format yyyy-MM-dd).zip"
Start-Service Falcon
```

## Removing

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
```

The data folder stays; delete `C:\ProgramData\Falcon` yourself to remove everything.

## HTTPS

Over plain HTTP passwords travel unencrypted on your network, and browsers do not allow
voice messages or installing the app. On Windows, put a reverse proxy with a certificate in
front (e.g. [Caddy](https://caddyserver.com/), see
[configuration.md](configuration.md#behind-a-reverse-proxy)) or use a tunnel such as
Tailscale.

## Voice message compression

Optional: voice messages from phone recorder apps are made small on the server with ffmpeg.
The service runs under its own account, which sees neither your `PATH` nor your profile
folder, so put `ffmpeg.exe` where everyone can read it (PowerShell as administrator):

```powershell
winget install Gyan.FFmpeg
New-Item -ItemType Directory -Force 'C:\Program Files\ffmpeg' | Out-Null
Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter ffmpeg.exe |
  Select-Object -First 1 | Copy-Item -Destination 'C:\Program Files\ffmpeg\ffmpeg.exe'
```

Then add `"Voice": { "Ffmpeg": "C:\Program Files\ffmpeg\ffmpeg.exe" }` under `"Falcon"` in
`appsettings.Production.json` ([Changing settings](#changing-settings)) and run
`Restart-Service Falcon`. Details: [configuration.md](configuration.md#voice-message-compression-optional).
