# Falcon

Домашний веб-дашборд: ASP.NET Core (.NET 10) + HTML/JS + Terminal.css, SignalR, ASP.NET Identity, SQLite.

## Запуск на Windows (разработка)

1. Открыть `Falcon.slnx` в Visual Studio, профиль **http**, F5.
2. Откроется `http://localhost:5080` → страница входа.
3. Логин `admin`, пароль — `Falcon:InitialAdmin:Password` из `Falcon/appsettings.Development.json`.
   Админ создаётся автоматически только при пустой базе (`Falcon/App_Data/falcon.db`).
   Чтобы начать с нуля — остановить приложение и удалить папку `Falcon/App_Data`.

Из терминала: `dotnet run --project Falcon`.

Функция Visual Studio **Browser Link** отключена в `launchSettings.json` (`ASPNETCORE_HOSTINGSTARTUPEXCLUDEASSEMBLIES`):
она встраивает скрипт в заранее сжатые страницы и портит их — браузер показывает пустой тёмный экран.

## Структура

```
Falcon/
  Program.cs                  точка входа: сервисы и конвейер запросов
  appsettings*.json           настройки (IP устройств, порты, папка данных)
  Data/                       база: пользователь, DbContext, миграции, создание админа
  Infrastructure/
    Auth/                     вход/выход/me, роли, claims, политики доступа
    Modules/                  IFalconModule + реестр FalconModules
  Modules/
    Dashboard/                RESOURCE_MONITOR (GET /api/dashboard/status)
    Wled/                     LED-лента (GET/POST /api/wled/...)
    Air/                      датчик воздуха (SignalR /hubs/air, пока демо-данные)
    Chat/                     чат (SignalR /hubs/chat)
    Admin/                    пользователи и галочки доступа (/api/admin/...)
  wwwroot/
    index.html, login.html    оболочка SPA и страница входа
    css/falcon.css            тёмная тема поверх Terminal.css
    js/app.js                 меню, роутер (#/модуль), KERNEL_LOG, SignalR
    js/panels/{id}.js         интерфейс каждого модуля (грузится только при открытии)
    lib/                      Terminal.css, SignalR, шрифт — локальные копии (libman.json)
deploy/                       systemd-юнит, пример torrc и env-файла
```

## Как добавить новый модуль

1. `Falcon/Modules/Foo/FooModule.cs` — класс `: IFalconModule` (`Id = "foo"`, `Title = "FOO_PANEL"`, `Access = Granted`).
2. Добавить `new FooModule()` в `FalconModules.All`.
3. Создать `wwwroot/js/panels/foo.js` с `export function mount(view, ctx) { ... }`.

API автоматически окажется под `/api/foo` и будет закрыт политикой; галочка появится в админке.

## Темы, язык, клавиатура

- **Темы** (`falcon`, `phosphor`, `amber`, `neon`, `paper`) — блоки `[data-theme="..."]` в `wwwroot/css/falcon.css`.
  Новая тема: скопировать блок, поменять цвета и добавить id в `THEMES` в `wwwroot/js/prefs.js`.
- **Язык** EN/RU — словари в `wwwroot/js/i18n.js`. В коде текст берётся через `t('ключ')`,
  в HTML — атрибутом `data-i18n="ключ"`. Заголовки панелей (RESOURCE_MONITOR и т.п.) не переводятся — это часть стиля.
- Выбор каждого пользователя хранится в базе (`PUT /api/auth/preferences`) и в браузере.
- API отдаёт ошибки с полем `code` (`InvalidCredentials`, `WledUnreachable`, ...) — клиент переводит его сам.
- **Клавиши** (`wwwroot/js/keyboard.js`): `1`–`9` разделы, `T` тема, `L` язык, `/` поле ввода, `?` подсказка,
  `Esc` выйти из поля. Свои клавиши панели — через `ctx.hotkeys([...])`. Работают в любой раскладке.

## Изменение базы

```
cd Falcon
dotnet ef migrations add ИмяИзменения -o Data/Migrations
```
Миграции применяются автоматически при старте приложения.

## Клиентские библиотеки

Список в `Falcon/libman.json`, файлы уже лежат в `wwwroot/lib` и хранятся в Git.
Обновить: поменять версию в `libman.json` и выполнить `dotnet libman restore` в папке `Falcon`.

## Развёртывание на Armbian

Сборка на Windows (самодостаточная — .NET на плате ставить не нужно):

```
dotnet publish Falcon -c Release -r linux-arm64 --self-contained -o publish
```
Для 32-битного Armbian — `-r linux-arm` (проверить на плате: `uname -m` → `aarch64` = arm64, `armv7l` = arm).

На плате (один раз):

```
sudo useradd --system --no-create-home falcon
sudo mkdir -p /opt/falcon /etc/falcon
sudo cp falcon.env.example /etc/falcon/falcon.env && sudo chmod 600 /etc/falcon/falcon.env   # вписать пароль
sudo cp falcon.service /etc/systemd/system/ && sudo systemctl daemon-reload
```

Каждое обновление: скопировать содержимое `publish/` в `/opt/falcon` (например, `scp -r`), затем
`sudo chmod +x /opt/falcon/Falcon && sudo systemctl restart falcon`. База лежит в `/var/lib/falcon` и не трогается.

Логи: `journalctl -u falcon -f`.

### Tor

Добавить строки из `deploy/torrc.example` в `/etc/tor/torrc`, `sudo systemctl restart tor`,
адрес — в `/var/lib/tor/falcon/hostname`. В Tor Browser уровень безопасности «Safest» отключает JavaScript —
для Falcon нужен «Standard» или «Safer».

### Cloudflare Tunnel (позже)

`cloudflared` на плате → `http://127.0.0.1:5080`. Заголовки `X-Forwarded-*` от локального прокси
уже принимаются (`UseForwardedHeaders` в Program.cs).
