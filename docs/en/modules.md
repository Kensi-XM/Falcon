**English** · [Русский](../ru/modules.md)

# Adding a module

A module is one section of Falcon: a menu item, its page, its API and, if needed, background
work and real-time updates. The built-in ones live in `Falcon/Modules/` and are good examples:

| Module | Shows how to |
|---|---|
| `Dashboard` | the smallest module: one API endpoint |
| `Wled` | call another device over HTTP, settings, a typed HTTP client |
| `Air` | a background service and live updates over SignalR |
| `Files` | database access, per-user data |
| `Chat` | a two-way SignalR hub, permissions inside a section |
| `Music` | a section that shares another one's access |

As an example, here is a NOTES section where each user keeps short notes.

## 1. Server: the module class

`Falcon/Modules/Notes/NotesModule.cs`:

```csharp
using System.Security.Claims;
using Falcon.Infrastructure.Modules;
using Falcon.Infrastructure.Storage;

namespace Falcon.Modules.Notes;

public sealed class NotesModule : IFalconModule
{
    public string Id => "notes";          // URL part (/api/notes), access id, panel file name
    public string Title => "NOTES";       // menu item
    public ModuleAccess Access => ModuleAccess.Granted;   // AnyUser | Granted | AdminOnly

    // Optional: options, HTTP clients, background services.
    public void AddServices(IServiceCollection services, IConfiguration configuration)
    {
        services.AddSingleton<NotesStore>();
    }

    // Every route here is under /api/notes and already requires the module's access.
    public void MapEndpoints(RouteGroupBuilder api)
    {
        api.MapGet("/", (ClaimsPrincipal me, NotesStore store) => store.List(me.UserId()!));
        api.MapPost("/", (NoteRequest req, ClaimsPrincipal me, NotesStore store) =>
        {
            if (string.IsNullOrWhiteSpace(req.Text) || req.Text.Length > 1000)
                return Results.BadRequest();
            return Results.Ok(store.Add(me.UserId()!, req.Text.Trim()));
        });
    }
}

public record NoteRequest(string Text);
```

(`NotesStore` is your own class; for data that must survive a restart use the database,
see step 5.)

`Access` decides who sees the section:

- `AnyUser`: everyone who is logged in;
- `Granted`: users the admin ticks in USERS (admins always);
- `AdminOnly`: admins only.

The check is done on the server for every request; the menu only hides what the API would
refuse anyway.

## 2. Register it

Add it to `Known` in `Falcon/Infrastructure/Modules/FalconModules.cs`; the position is the
position in the menu:

```csharp
    public static readonly IReadOnlyList<IFalconModule> Known =
    [
        new DashboardModule(),
        ...
        new NotesModule(),
        new AdminModule(),
    ];
```

That is all the wiring. You get for free:

- the `/api/notes` prefix with the access check;
- the menu item and an `Alt+<number>` shortcut;
- a checkbox in USERS (for `Granted`);
- a setting to switch it off: `Falcon:Modules:Notes=false` (say `public bool CanDisable => false;` if it must always be on);
- re-checking of open real-time connections when access is taken away.

## 3. Browser: the panel

`Falcon/wwwroot/js/panels/notes.js` (the file name is the module `Id`). It is loaded only
when the section is opened. It exports `mount(view, ctx)`, which fills `view` and may
return a cleanup function, called when the user leaves the section:

```js
// NOTES: the user's own short notes.
import { h, panel } from '../dom.js';

export async function mount(view, ctx) {
  const { t } = ctx;
  const list = h('ul');
  const input = h('input', { type: 'text', maxlength: '1000', placeholder: t('notes.placeholder') });

  async function load() {
    const notes = await ctx.api('/api/notes');
    list.replaceChildren(...notes.map((n) => h('li', null, n.text)));
  }

  async function add(e) {
    e.preventDefault();
    if (!input.value.trim()) return;
    await ctx.api('/api/notes', { method: 'POST', body: { text: input.value } });
    input.value = '';
    await load();
  }

  view.append(panel('NOTES', h('form', { onsubmit: add }, input), list));
  ctx.hotkeys([{ code: 'KeyN', label: 'N', desc: t('notes.keyNew'), run: () => input.focus() }]);
  await load();

  return () => { /* stop timers, close hubs... */ };
}
```

Rules worth keeping:

- Build elements with `h(tag, props, ...children)` from `dom.js`, never with `innerHTML`:
  text from users can then never become HTML. The Content-Security-Policy also forbids
  inline scripts.
- `ctx.api(url, { method, body })` sends JSON and returns the parsed answer; on 401 it goes
  to the login page.
- `ctx.t('key')` translates. Add your keys to both dictionaries (English and Russian) in
  `wwwroot/js/i18n.js`, prefixed with the module id: `'notes.placeholder': 'new note...'`.
- `ctx.hotkeys([...])` registers shortcuts for this section (shown in the `?` help); `code`
  is the physical key, so it works in every keyboard layout.
- `ctx.hasModule('chat')` tells whether the user has another section.
- `ctx.log('ok' | 'warn' | 'err', text)` writes to the event log on the dashboard.
- Styles go to `wwwroot/css/falcon.css`; use the theme variables (`var(--primary-color)`,
  `var(--border)`, `--ok`, `--warn`, `--err`) so every theme works.

## 4. Live updates (optional)

For data pushed by the server, add a SignalR hub, mark it with the module id and map it:

```csharp
[FalconHub("notes")]   // open connections are closed when the user loses access
public sealed class NotesHub : Hub { }

public void MapHubs(IEndpointRouteBuilder app, string policy) =>
    app.MapHub<NotesHub>("/hubs/notes").RequireAuthorization(policy);
```

Send from anywhere with `IHubContext<NotesHub>`; in the panel:

```js
const hub = await ctx.connectHub('/hubs/notes', { added: (note) => load() });
return () => hub.stop();
```

`Air` is the complete example (background service + hub).

## 5. Database (optional)

Add your entity class to `Falcon/Data/`, a `DbSet` to `FalconDbContext`, then create a
migration (from the repository root):

```bash
dotnet tool restore
dotnet dotnet-ef migrations add AddNotes --project Falcon
```

Migrations are applied automatically when Falcon starts, on every installation. Inject
`FalconDbContext` into your endpoints like any other service (see `FilesModule`).

## 6. Settings (optional)

Put defaults into a section of `Falcon/appsettings.json` and bind it in `AddServices`:

```csharp
services.Configure<NotesOptions>(configuration.GetSection("Notes"));
```

Then document the keys in [configuration.md](configuration.md) (and its Russian copy in `docs/ru`). Users override them like any
other setting (`Notes__MaxNotes=100`).

## Checklist

- [ ] `Modules/<Name>/<Name>Module.cs`, added to `FalconModules.Known`
- [ ] `wwwroot/js/panels/<id>.js` with `mount(view, ctx)`
- [ ] texts in both languages in `i18n.js`
- [ ] input checked on the server (lengths, ownership: whose data is it?)
- [ ] `dotnet build` without warnings; tried with a non-admin user who has, and has not, access
- [ ] the section described in `docs/en/features.md` and `docs/ru/features.md`
