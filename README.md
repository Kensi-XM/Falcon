# Falcon

A self-hosted home dashboard (ASP.NET Core, SignalR, SQLite) with a retro terminal look. Modules: resource monitor, WLED LED control, air sensor, chat, and admin with per-user access. Runs on Armbian, reachable locally or via Tor.

## Quick start

```
dotnet run --project Falcon
```

Open `http://localhost:5080` and log in as `admin` with the password from `Falcon:InitialAdmin:Password` in `Falcon/appsettings.Development.json`.

## Structure

```
Falcon/
  Program.cs          entry point
  Data/               database, migrations
  Infrastructure/     auth, module registry
  Modules/            Dashboard, Wled, Air, Chat, Admin
  wwwroot/            SPA: html, css, js, panels
deploy/               systemd unit, torrc, env example
```
