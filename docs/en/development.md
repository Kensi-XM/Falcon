**English** · [Русский](../ru/development.md)

# Development

## Run locally

Needs the [.NET 10 SDK](https://dotnet.microsoft.com/download). Any OS.

```bash
dotnet run --project Falcon
```

Open `http://localhost:5080` and log in as `admin` with the password from
`Falcon:InitialAdmin:Password` in `Falcon/appsettings.Development.json` (development only;
that file is never copied into packages). The air sensor sends fake readings in development
(`Air:Mode = Demo`).

The database and keys go to `Falcon/App_Data/` (ignored by Git). Delete the folder for a
fresh start.

`dotnet watch --project Falcon` rebuilds and restarts by itself when C#, `.js` or `.css`
files change.

## Code tour

Server (`Falcon/`):

- `Program.cs`: services and the request pipeline: security headers, authentication,
  rate limiting, static files, pages, API.
- `Infrastructure/Modules/`: the module registry (`FalconModules`): access policies, the
  menu, sections on/off, re-checking open hub connections. Adding a section: [modules.md](modules.md).
- `Infrastructure/Auth/`: login, cookie, per-device brute-force protection (`LoginGuard`).
- `Infrastructure/Storage/`: files on disk, resumable chunked uploads, audio tags (`AudioTags`).
- `Infrastructure/Web/`: `PageShell.cs` builds `index.html` / `login.html` with fingerprinted
  asset URLs, an import map and preloads (few round trips over Tor) and the page's CSP;
  `LanHttps.cs` redirects the home network to HTTPS.
- `Data/`: EF Core context, entities, migrations.
- `Modules/Chat/`:
  - `ChatModule.cs`: the chat hub (send, edit, delete, rooms, members, auto-delete rules) and
    its API (history, older pages, calendar days, music list, files);
  - `ChatPresence.cs`: who is online (detected from open connections, or set by hand);
  - `ChatPush.cs`: Web Push: encryption (RFC 8291), Falcon's push key (VAPID), sending.

Browser (`Falcon/wwwroot/`):

- `js/app.js`: the shell: menu, routing, event log, theme, keyboard, the hideable menu, the
  "now playing" bar.
- `js/panels/<module>.js`: one file per section, loaded only when opened.
- `js/chat-session.js`: the chat connection and state that live for the whole page (messages
  keep arriving in other sections), presence reporting.
- `js/notify.js` + `js/sounds.js`: notification sounds (synthesized), system notifications,
  push subscription.
- `js/chat-calendar.js`: the calendar behind the day lines.
- `js/viewer.js`: the image viewer.
- `js/player.js`, `js/audio-card.js`: the page-wide audio player.
- `js/i18n.js`: all texts in English and Russian.
- `sw.js`: the service worker: installable app, offline page, push notifications.
- `css/falcon.css`: all styles and themes.

Conventions: comments and identifiers in English; user-facing text through `i18n.js`
(English and Russian); no `innerHTML` with data (elements are built with `h()` from
`dom.js`); every access check on the server.

## Database migrations

```bash
dotnet tool restore                                   # once: installs dotnet-ef locally
dotnet dotnet-ef migrations add <Name> --project Falcon
```

They run automatically at startup everywhere.

## Packages

Self-contained packages for Linux x64, Linux ARM64 and Windows x64 (.NET included):

```bash
./build/publish.sh                     # Linux / macOS
./build/publish.sh linux-arm64         # one platform
```

```powershell
.\build\publish.ps1                    # Windows
.\build\publish.ps1 -Runtime win-x64
```

They land in `artifacts/`: `falcon-<version>-<platform>.tar.gz` / `.zip`, each with the app
and its installer (Linux: also the `falcon` command). The version comes from `git describe`
(or `VERSION=1.2.0`). On Linux, `deploy/linux/install.sh` run from a clone builds the app itself.

## Releases

Pushing a tag `v*` runs `.github/workflows/release.yml`: it builds the three packages into a
GitHub Release and pushes a multi-arch Docker image to `ghcr.io/<owner>/falcon`:

```bash
git tag v1.0.0
git push origin v1.0.0
```

Every push to `main` and every pull request is built by `.github/workflows/ci.yml`
(warnings count as errors).

The image is private at first if the repository is private: make it public in the package
settings on GitHub (or log in with `docker login ghcr.io`) before others can pull it.

## Documentation

English in `docs/en/`, Russian in `docs/ru/`, the same files with the same content. Change
both when something changes.
