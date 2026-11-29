**English** · [Русский](README.ru.md)

# Falcon

A small self-hosted home server with a retro terminal look: chat for family and friends,
file sharing, a music playlist and control of home devices, all in the browser. One program,
one SQLite database file, no cloud. It runs on a Raspberry Pi-class board, a Linux PC or
server, Windows, or in Docker.

Built with ASP.NET Core (.NET 10), SignalR and vanilla JavaScript. Pages are small and
cached, so Falcon stays usable even over Tor.

## Sections

| Section | What it does | Optional |
|---|---|---|
| DASHBOARD | CPU, memory, disk, uptime; quick actions; event log | always on |
| CHAT | rooms (open and closed), replies, edits, @mentions, formatting and code highlighting, attachments, voice messages, an image viewer, auto-delete rules, day lines with a calendar, who is online, notifications with sounds and Web Push | yes |
| MUSIC | one playlist of all music sent to the chat, with tags and covers | yes (needs CHAT) |
| FILES | personal and shared folders; resumable uploads up to 4 GB | yes |
| LED_CONTROL | a [WLED](https://kno.wled.ge/) LED strip: power, colours, effects, presets | yes |
| AIR_MONITOR | a Qingping air sensor (CO2, PM2.5, temperature...) over Bluetooth, Linux only | yes |
| MATRIX | a [Matrix](https://matrix.org) client with end-to-end encryption, for your own homeserver (Continuwuity, Synapse...) - in development | yes (off by default) |
| USERS | accounts and which sections each user may open (admins) | always on |

Turn sections on or off in the settings: [configuration](docs/en/configuration.md#sections).
What each section can do: [using Falcon](docs/en/features.md).

Also: themes, English and Russian, keyboard shortcuts everywhere (`?` shows them), a menu that
hides on computers, an installable app (PWA) with notifications also when it is closed,
login brute-force protection.

## Install

Pick one:

| Where | How | Guide |
|---|---|---|
| Linux with Docker (any CPU) | `docker compose up -d` | [docker](docs/en/docker.md) |
| Linux, x64 or ARM64 (Debian, Ubuntu, Raspberry Pi OS, Armbian, Fedora...) | download a release (or clone the repository), `sudo bash install.sh`; later `sudo falcon help` | [install on Linux](docs/en/install-linux.md) |
| Windows 10/11 | download a release, run `install.ps1` as administrator | [install on Windows](docs/en/install-windows.md) |
| Any OS, for development | `dotnet run --project Falcon` | [development](docs/en/development.md) |

Ready-made packages are on the [Releases](../../releases) page; they include everything
(.NET is not needed on the target machine).

The installers ask a few questions (port, sections, administrator password) or take
everything as command-line options, so they work in scripts too. On Linux the `falcon` command
then does the rest: settings, passwords, accounts, logs, Tor, backups.

## Documentation

- [Using Falcon](docs/en/features.md): chat, notifications, music, files, keyboard, the app on a phone
- [Configuration](docs/en/configuration.md): every setting, sections on/off, HTTPS, reverse proxies, Tor, Web Push
- [Linux install](docs/en/install-linux.md) · [Windows install](docs/en/install-windows.md) · [Docker](docs/en/docker.md)
- [Adding a module](docs/en/modules.md): your own section, step by step
- [Development](docs/en/development.md): run locally, code tour, database migrations, packages and releases
- [The author's board](docs/en/armbian-board.md): Armbian with Tor, Cloudflare Tunnel, disk encryption

The same documentation in Russian: [docs/ru](docs/ru/).

## Project layout

```
Falcon/                 the app
  Program.cs            startup: services, security headers, the request pipeline
  appsettings.json      all settings with comments (defaults)
  Data/                 database (EF Core + SQLite), migrations
  Infrastructure/       auth, module registry, file storage and uploads, page shell
  Modules/              one folder per section: Dashboard, Chat, Music, Files, Wled, Air, Admin
  Shell/                index.html, login.html (filled in by Infrastructure/Web/PageShell.cs)
  wwwroot/              browser side: css, js, js/panels/<module>.js, sw.js, fonts, icons
build/                  publish.sh / publish.ps1 - release packages for every platform
deploy/linux/           install.sh - Linux installer (systemd service); falcon - the console command
deploy/windows/         install.ps1 - Windows installer (Windows service)
deploy/                 the rest: the author's Armbian board scripts (docs/en/armbian-board.md)
docs/en, docs/ru        documentation in English and Russian
Dockerfile, docker-compose.yml
```
