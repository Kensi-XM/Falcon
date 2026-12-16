[English](../en/configuration.md) · **Русский**

# Настройки

Все настройки со значениями по умолчанию и комментариями лежат в
[`Falcon/appsettings.json`](../../Falcon/appsettings.json). На сервере этот файл не правьте:
обновление его заменит. Задавайте только то, что меняете, там, где это принято для вашего
способа установки:

| Установка | Где | После изменения |
|---|---|---|
| Linux (`install.sh`) | `/etc/falcon/falcon.conf`, по одной строке `Ключ = значение` (`sudo falcon config`) | `sudo falcon restart` |
| Windows (`install.ps1`) | `C:\Program Files\Falcon\appsettings.Production.json` (JSON) | `Restart-Service Falcon` |
| Docker | `environment:` в `docker-compose.yml` | `docker compose up -d` |
| Разработка | `Falcon/appsettings.Development.json` или командная строка | перезапустить `dotnet run` |

Одну и ту же настройку можно записать тремя способами. Уровни разделяются `:` в JSON и в
командной строке и `__` (два подчёркивания) в переменных окружения:

```
appsettings JSON        { "Falcon": { "Modules": { "Wled": false } } }
falcon.conf (Linux)      Falcon:Modules:Wled = false
переменная окружения    Falcon__Modules__Wled=false
командная строка        ./Falcon --Falcon:Modules:Wled=false
```

Регистр в именах не важен. Если одна настройка задана в нескольких местах, командная строка
важнее переменных окружения, они важнее `appsettings.Production.json`, а он важнее
`appsettings.json`.

## Разделы

| Настройка | По умолчанию | |
|---|---|---|
| `Falcon:Modules:Chat` | `true` | CHAT |
| `Falcon:Modules:Music` | `true` | MUSIC (выключается и вместе с CHAT) |
| `Falcon:Modules:Files` | `true` | FILES |
| `Falcon:Modules:Wled` | `true` | LED_CONTROL (нужен `Wled:Host`) |
| `Falcon:Modules:Air` | `true` | AIR_MONITOR (Linux с Bluetooth, нужен `Air:DeviceMac`) |
| `Falcon:Modules:Charger` | `false` | CHARGER: зарядное Anker Prime 250 Вт по Bluetooth (Linux) |

Установщики и `docker-compose.yml` начинают с включёнными CHAT, MUSIC и FILES и выключенными
разделами устройств. DASHBOARD и USERS выключить нельзя.

Выключенный раздел исчезает полностью: нет пункта меню, API, фоновой работы и галочки в USERS.
Права пользователей на него сохраняются, так что при включении всё вернётся. При каждом
запуске в журнале видно, что включено:

```
Modules on: dashboard, chat, music, files, admin; off: wled, air
```

## Сеть

| Настройка | По умолчанию | |
|---|---|---|
| `Kestrel:Endpoints:Http:Url` | `http://127.0.0.1:5080` | где Falcon принимает подключения. `0.0.0.0` - все сетевые карты, `127.0.0.1` - только этот компьютер. Установщики задают сами (Linux и Windows `http://0.0.0.0:5080`, Docker `http://0.0.0.0:8080`) |
| `Kestrel:Endpoints:Tor:Url` | `http://127.0.0.1:5081` | отдельный локальный порт для onion-сервиса Tor (см. [Tor](#tor)); если не используется, не мешает |

Так же добавляются и другие точки подключения, например HTTPS со своим сертификатом:

```
Kestrel__Endpoints__Https__Url=https://0.0.0.0:5443
Kestrel__Endpoints__Https__Certificate__Path=/etc/falcon-tls/falcon.crt
Kestrel__Endpoints__Https__Certificate__KeyPath=/etc/falcon-tls/falcon.key
```

### HTTPS в домашней сети

Пароли не должны идти по обычному HTTP, а голосовые сообщения (микрофон) и установка
приложения в браузерах работают только на HTTPS-страницах. Варианты:

1. **Собственный сертификат Falcon** (Linux): `sudo bash install.sh --https` или позже
   `sudo bash setup-https.sh` из папки релиза. Скрипт создаёт маленький собственный центр
   сертификации (только для частных адресов), сертификат для этого компьютера и HTTPS на порту
   5443; обычный HTTP с других устройств после этого перенаправляется на HTTPS. Сертификат
   центра один раз устанавливается на каждое устройство: он отдаётся по адресу `/falcon-ca.crt`.
   Добавляемые настройки: `Falcon:Https:Port`, `Falcon:Https:CaCertPath`.
2. **Обратный прокси** с настоящим сертификатом (Caddy, nginx, Traefik), см. ниже.
3. **Туннель** (Cloudflare Tunnel, Tailscale), см. ниже.

### За обратным прокси

Пусть Falcon слушает только `127.0.0.1` (`install.sh --listen 127.0.0.1`), а прокси
перенаправляет к нему. Прокси должен пропускать WebSocket (чат, данные датчика) и тела запросов
не меньше куска загрузки (`Files:ChunkSizeMB`, 8 МБ).

Caddy (сертификат получает сам):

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
        proxy_read_timeout 1h;   # соединения чата долго остаются открытыми
    }
}
```

Чтобы Falcon видел настоящие адреса посетителей (журнал, ограничения входа) и знал, что
страница открыта по HTTPS, ему нужно доверять прокси:

| Настройка | По умолчанию | |
|---|---|---|
| `Falcon:Forwarded:Port` | `0` (выкл.) | локальный порт, к которому подключается прокси; только запросы на этот порт могут задавать `X-Forwarded-For` / `X-Forwarded-Proto` |
| `Falcon:Forwarded:Networks` | пусто | прокси не на этом компьютере, например в другом Docker-контейнере: `Falcon__Forwarded__Networks__0=172.16.0.0/12` |

Никогда не доверяйте порту, к которому может подключиться кто-то ещё: он сможет подделать
свой адрес и обойти ограничения входа.

### Tor

Falcon работает как onion-сервис Tor. На Linux это настраивает `sudo falcon tor` (ставит Tor,
если нужно, добавляет строки ниже, показывает адрес). Вручную: направьте onion-сервис на
отдельный порт для Tor,
заголовкам с которого Falcon никогда не доверяет:

```
# /etc/tor/torrc
HiddenServiceDir /var/lib/tor/falcon/
HiddenServicePort 80 127.0.0.1:5081
```

## Пользователи и вход

| Настройка | По умолчанию | |
|---|---|---|
| `Falcon:InitialAdmin:UserName` | `admin` | первый администратор; создаётся только когда в базе нет пользователей |
| `Falcon:InitialAdmin:Password` | пусто | не короче 12 символов. Нужен только для первого запуска; установщики потом его удаляют |

Всё остальное о пользователях делается в разделе USERS: новые аккаунты (открытой регистрации
нет), пароли, какие разделы кому доступны, право модератора чата.

Неудачные входы ограничиваются для каждого устройства отдельно: 5 неверных паролей блокируют
это устройство на 15 минут, но не мешают настоящему владельцу войти с браузера, в котором он
уже входил раньше.

## Уведомления чата (Web Push)

Устройство, на котором включены системные уведомления (настройки чата → УВЕДОМЛЕНИЯ),
подписывается у push-сервиса производителя своего браузера. После этого Falcon присылает ему
новые сообщения, даже когда Falcon там закрыт. На телефонах это единственный способ: они
замораживают страницы и установленные приложения в фоне. Содержимое шифруется для устройства
(RFC 8291), push-сервис только передаёт его. В Tor Browser push нет: там уведомляет только
открытая страница.

| Настройка | По умолчанию | |
|---|---|---|
| `Falcon:Push:Enabled` | `true` | только значение по умолчанию: админы включают и выключают push в USERS → SERVER, и это решение главнее (`server-settings.json` в папке данных) |
| `Falcon:Push:Subject` | `mailto:falcon@localhost` | контакт для push-сервисов (`mailto:` или `https:`) |

Собственный ключ push Falcon создаёт при первом запуске: файл `webpush-vapid.pem` в папке
данных. Сохраняйте его вместе с резервной копией: с новым ключом все устройства подпишутся
заново, это происходит само при их следующем заходе. Falcon обращается только к известным
push-сервисам (Google, Microsoft, Mozilla, Apple), поэтому серверу нужен исходящий HTTPS к ним.

## Сжатие голосовых (необязательно)

Где браузер не умеет записывать (Tor Browser выключает микрофон), голосовые приходят из
диктофона телефона, обычно M4A ~128 кбит/с: в 4-8 раз больше записи из браузера. Если на
сервере есть [ffmpeg](https://ffmpeg.org/), Falcon пережимает такие файлы в маленький Opus
(16-48 кбит/с, выбирается на устройстве: настройки чата → ГОЛОС). Без ffmpeg всё работает,
просто файлы остаются как есть.

| Настройка | По умолчанию | |
|---|---|---|
| `Falcon:Voice:Ffmpeg` | `ffmpeg` (из `PATH`) | полный путь к ffmpeg, если он в другом месте |

Установите его; перезапуск не нужен: Falcon ищет ffmpeg при первом голосовом (или при
открытии настроек чата → ГОЛОС), а пока его нет - снова через минуту. Когда найдёт, напишет в журнал.

- Debian / Ubuntu / Raspberry Pi OS / Armbian: `sudo apt install ffmpeg`; Fedora: `sudo dnf
  install ffmpeg-free`.
- Windows: `winget install Gyan.FFmpeg`. winget добавляет его в *ваш* `PATH`, а не в `PATH`
  службы, поэтому укажите в `Falcon:Voice:Ffmpeg` полный путь к `ffmpeg.exe` ([установка на Windows](install-windows.md#сжатие-голосовых)).
- Docker: см. [Docker](docker.md#сжатие-голосовых).

Ограничения: ffmpeg читает только загруженный файл (без сети, только аудиоконтейнеры, никаких
плейлистов); по одному файлу за раз; файлы больше 40 МБ (около 40 минут при 128 кбит/с) и те,
что сжимались бы дольше 75 с (около 20 минут речи на маленькой ARM-плате), остаются как есть.
Загрузка ждёт результата, поэтому укладывается в 100 с, которые Cloudflare даёт на запрос.

## Данные и файлы

| Настройка | По умолчанию | |
|---|---|---|
| `Falcon:DataDirectory` | `App_Data` рядом с программой; установщики: `/var/lib/falcon`, `C:\ProgramData\Falcon`, Docker `/data` | база `falcon.db`, замеры `history.db` (CHARGER, AIR_MONITOR; чтобы забыть их, остановите Falcon и удалите файл), ключи шифрования, загруженные файлы. Эту папку нужно резервировать |
| `Files:StoragePath` | `<DataDirectory>/files` | загруженные файлы в другом месте, например на внешнем диске `/mnt/usb/falcon-files` (установщик Linux: после изменения запустите `install.sh` ещё раз, чтобы служба могла туда писать) |
| `Files:MaxFileSizeMB` | `4096` | самый большой файл |
| `Files:ChunkSizeMB` | `8` | размер куска загрузки; за Cloudflare держите меньше 100 |
| `Files:ReserveFreeSpaceMB` | `200` | загрузки отклоняются, если места останется меньше |
| `Files:UserQuotaMB` | `0` (без ограничения) | место на одного пользователя (на админов не действует) |

## Matrix

Раздел MATRIX (по умолчанию выключен) - клиент Matrix в браузере. Браузер не обращается к серверу
напрямую: Falcon передаёт ему `/api/matrix/hs/_matrix/client/...` и `.../_matrix/media/...` -
только вошедшим пользователям с MATRIX, без cookie Falcon и ничего больше (никакой федерации и
админских путей). Медиа отдаются в «песочнице».

| Настройка | По умолчанию | |
|---|---|---|
| `Falcon:Modules:Matrix` | `false` | включает раздел |
| `Matrix:Homeserver` | `http://127.0.0.1:8008` | клиентский API сервера, как его видит Falcon (обычно та же машина) |
| `Matrix:ServerName` | пусто | часть после `:` в именах пользователей, показывается при входе (`example.org`) |
| `Matrix:MaxUploadMB` | `100` | самый большой передаваемый файл |
| `Matrix:AllowOtherServers` | `true` | при входе можно указать другой сервер (matrix.org...); Falcon находит его через `.well-known` и передаёт запросы на `/api/matrix/ext/<сервер>/...` - только https, никогда на loopback / LAN / частные адреса (проверка при каждом соединении) |
| `Matrix:Proxy` | пусто | запросы Matrix через этот прокси, например Tor `socks5://127.0.0.1:9050`: к другим серверам (matrix.org...) всегда, к своему серверу этого Falcon - если он не на этой машине и не в домашней сети (`127.0.0.1:8008` остаётся напрямую - он и так не выходит из дома) (имена серверов разрешает сам прокси, так что и DNS-запросы напрямую не уходят). Если пусто, а `Matrix:Homeserver` - адрес `.onion`, сам собой используется Tor на `127.0.0.1:9050`. Через Tor при входе можно указать и `.onion`-сервер |

Странице нужен WebAssembly (`'wasm-unsafe-eval'` в CSP Falcon: только собственные файлы Falcon).
Библиотека лежит в `Falcon/wwwroot/js/vendor/matrix`, собирается из `tools/matrix-bundle` (Node.js
нужен только для обновления: `bash tools/matrix-bundle/build.sh --update`).

Админ может менять `Homeserver`, `ServerName`, `AllowOtherServers` и `Proxy` в самом Falcon
(USERS → MATRIX) без перезапуска; эти значения хранятся в `matrix-settings.json` в папке данных
и важнее этого файла (пустое поле там означает «значение из этого файла»).

**Matrix только через Tor** (Falcon, у которого Matrix-сервер чужой, где заблокирован Cloudflare,
или просто чтобы трафик Matrix не выходил мимо Tor): укажите onion-адрес сервера. Тогда Falcon
обращается к нему только через местный Tor (`sudo falcon tor` его ставит):

```ini
Falcon:Modules:Matrix = true
Matrix:Homeserver = http://<onion-адрес сервера>.onion
Matrix:ServerName = example.org
# Matrix:Proxy = socks5://127.0.0.1:9050   (подразумевается для адреса .onion)
```

Расшифрованные в странице картинки и звук показываются с адресов `blob:` (`img-src` /
`media-src blob:` в CSP; создать их может только сама страница). `POST /api/matrix/voice`
перекодирует записанное голосовое в Ogg/Opus через ffmpeg (`Falcon:Voice:Ffmpeg`) и ничего не хранит.

## Устройства

| Настройка | По умолчанию | |
|---|---|---|
| `Wled:Host` | пусто | IP-адрес или имя контроллера WLED |
| `Wled:TimeoutSeconds` | `3` | |
| `Air:Mode` | `Ble` | `Ble` - настоящий датчик по Bluetooth (Linux, BlueZ); `Demo` - случайные значения, чтобы попробовать |
| `Air:DeviceMac` | пусто | Bluetooth-адрес датчика (`bluetoothctl devices`) |
| `Air:Adapter` | `hci0` | Bluetooth-адаптер |
| `Air:StaleAfterSeconds` | `120` | через сколько секунд без данных датчик считается отключённым |
| `Charger:Mode` | `Ble` | `Ble` - настоящее зарядное по Bluetooth (Linux, BlueZ); `Demo` - выдуманные показания, чтобы попробовать страницу |
| `Charger:DeviceMac` | пусто | Bluetooth-адрес зарядного; пусто = первое найденное `A2345_xxxx` |
| `Charger:Adapter` | `hci0` | Bluetooth-адаптер |
| `Charger:Region` | `GB` | двухбуквенный регион, который сообщается зарядному после подключения (как делает приложение Anker) |

При первом подключении зарядное просит нажать на крутилку; потом Falcon хранит свой токен
клиента в `charger-client-token` в папке данных, и зарядное узнаёт его само. Что
делать, когда устройство зарядилось, записано там же в `charger-settings.json`. Протокол
перенесён из [SolixBLE](https://github.com/flip-dots/SolixBLE) (MIT).

## Журнал

`Logging:LogLevel:Default` (`Information`). Где журнал: Linux `sudo falcon logs`,
Windows - «Просмотр событий» (предупреждения и ошибки), Docker `docker compose logs -f`.

## Настройки внутри приложения

Часть настроек относится к человеку или устройству и задаётся в самом Falcon, а не в
настройках сервера ([возможности](features.md)):

- для пользователя, на сервере: тема, язык, часовой пояс, цвет имени, статус в чате, комнаты чата и их
  правила автоудаления, пользователи и их права (USERS);
- для устройства (в этом браузере): уведомления и звуки, автозагрузка фото и видео, ширина
  сообщений, формат времени, разделители дней, подсветка под мышкой, настройки голосовых, скрытое меню.
