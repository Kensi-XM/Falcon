# Falcon

A self-hosted home dashboard (ASP.NET Core, SignalR, SQLite) with a retro terminal look. Modules: resource monitor, WLED LED control, air sensor, chat with attachments, file sharing (personal + shared folders), and admin with per-user access. Runs on Armbian, reachable locally or via Tor.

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
  Infrastructure/     auth, module registry, file storage + chunked uploads
  Modules/            Dashboard, Wled, Air, Chat, Files, Admin
  wwwroot/            SPA: html, css, js, panels
deploy/               systemd unit, torrc, env example
```

## File storage

Uploaded files (FILES and chat attachments) go to `Files:StoragePath` in `appsettings.json`
(default `<DataDirectory>/files`). Max file size is `Files:MaxFileSizeMB` (4096 = 4 GB).
Uploads are sent in 8 MB chunks and resume automatically after a dropped connection.
On Armbian, a custom storage folder must also be added to `ReadWritePaths` in `deploy/falcon.service`.
