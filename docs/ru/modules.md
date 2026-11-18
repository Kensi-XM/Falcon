[English](../en/modules.md) · **Русский**

# Как добавить модуль

Модуль - это один раздел Falcon: пункт меню, его страница, его API и, если нужно, фоновая
работа и обновления в реальном времени. Встроенные модули лежат в `Falcon/Modules/`, и по
ним удобно учиться:

| Модуль | Пример того, как |
|---|---|
| `Dashboard` | самый маленький модуль: один адрес API |
| `Wled` | обращаться к другому устройству по HTTP, настройки, типизированный HTTP-клиент |
| `Air` | фоновая служба и живые обновления через SignalR |
| `Files` | работа с базой, данные каждого пользователя |
| `Chat` | двусторонний хаб SignalR, права внутри раздела |
| `Music` | раздел, который использует права другого раздела |

Для примера - раздел NOTES, где каждый пользователь хранит короткие заметки.

## 1. Сервер: класс модуля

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

(`NotesStore` - ваш собственный класс; для данных, которые должны пережить перезапуск,
используйте базу, см. шаг 5.)

`Access` решает, кто видит раздел:

- `AnyUser`: все, кто вошёл;
- `Granted`: те, кому админ поставил галочку в USERS (админы всегда);
- `AdminOnly`: только админы.

Проверка делается на сервере при каждом запросе; меню только прячет то, что API и так не отдаст.

## 2. Зарегистрировать

Добавьте модуль в список `Known` в `Falcon/Infrastructure/Modules/FalconModules.cs`; место в
списке - место в меню:

```csharp
    public static readonly IReadOnlyList<IFalconModule> Known =
    [
        new DashboardModule(),
        ...
        new NotesModule(),
        new AdminModule(),
    ];
```

Больше ничего подключать не нужно. Само собой получается:

- префикс `/api/notes` с проверкой прав;
- пункт меню и горячая клавиша `Alt+<номер>`;
- галочка в USERS (для `Granted`);
- настройка, чтобы выключить раздел: `Falcon:Modules:Notes=false` (напишите
  `public bool CanDisable => false;`, если он должен быть включён всегда);
- перепроверка открытых соединений реального времени, когда права отбирают.

## 3. Браузер: панель

`Falcon/wwwroot/js/panels/notes.js` (имя файла - `Id` модуля). Загружается только когда
раздел открывают. Экспортирует `mount(view, ctx)`, которая заполняет `view` и может вернуть
функцию очистки, вызываемую при уходе из раздела:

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

Правила, которых стоит держаться:

- Элементы создаются через `h(тег, свойства, ...дети)` из `dom.js`, никогда через `innerHTML`:
  так текст пользователей никогда не станет HTML. Content-Security-Policy к тому же запрещает
  встроенные скрипты.
- `ctx.api(url, { method, body })` отправляет JSON и возвращает разобранный ответ; при 401
  переходит на страницу входа.
- `ctx.t('ключ')` переводит. Добавьте свои ключи в оба словаря (английский и русский) в
  `wwwroot/js/i18n.js` с префиксом id модуля: `'notes.placeholder': 'новая заметка...'`.
- `ctx.hotkeys([...])` регистрирует горячие клавиши раздела (они видны в справке `?`); `code` -
  физическая клавиша, поэтому работает в любой раскладке.
- `ctx.hasModule('chat')` говорит, есть ли у пользователя другой раздел.
- `ctx.log('ok' | 'warn' | 'err', текст)` пишет в журнал событий на дашборде.
- Стили - в `wwwroot/css/falcon.css`; используйте переменные темы (`var(--primary-color)`,
  `var(--border)`, `--ok`, `--warn`, `--err`), чтобы работали все темы.

## 4. Живые обновления (по желанию)

Для данных, которые присылает сервер, добавьте хаб SignalR, отметьте его id модуля и
подключите:

```csharp
[FalconHub("notes")]   // open connections are closed when the user loses access
public sealed class NotesHub : Hub { }

public void MapHubs(IEndpointRouteBuilder app, string policy) =>
    app.MapHub<NotesHub>("/hubs/notes").RequireAuthorization(policy);
```

Отправлять можно откуда угодно через `IHubContext<NotesHub>`; в панели:

```js
const hub = await ctx.connectHub('/hubs/notes', { added: (note) => load() });
return () => hub.stop();
```

Полный пример (фоновая служба + хаб) - модуль `Air`.

## 5. База данных (по желанию)

Добавьте класс сущности в `Falcon/Data/`, `DbSet` в `FalconDbContext`, затем создайте миграцию
(из корня репозитория):

```bash
dotnet tool restore
dotnet dotnet-ef migrations add AddNotes --project Falcon
```

Миграции применяются автоматически при запуске Falcon на любой установке. `FalconDbContext`
получается в обработчиках как любая другая служба (см. `FilesModule`).

## 6. Настройки (по желанию)

Положите значения по умолчанию в отдельный раздел `Falcon/appsettings.json` и привяжите его в
`AddServices`:

```csharp
services.Configure<NotesOptions>(configuration.GetSection("Notes"));
```

Затем опишите ключи в [configuration.md](configuration.md) (и в английской копии в `docs/en`).
Пользователи меняют их как любые другие настройки (`Notes__MaxNotes=100`).

## Проверьте перед готовностью

- [ ] `Modules/<Имя>/<Имя>Module.cs`, добавлен в `FalconModules.Known`
- [ ] `wwwroot/js/panels/<id>.js` с `mount(view, ctx)`
- [ ] тексты на обоих языках в `i18n.js`
- [ ] ввод проверяется на сервере (длины, принадлежность: чьи это данные?)
- [ ] `dotnet build` без предупреждений; проверено пользователем без прав админа - с доступом и без
- [ ] раздел описан в `docs/en/features.md` и `docs/ru/features.md`
