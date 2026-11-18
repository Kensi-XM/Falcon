[English](../en/install-windows.md) · **Русский**

# Установка на Windows

Windows 10, 11 или Windows Server, 64-бит. Falcon работает как служба Windows: запускается
вместе с компьютером, входить в систему никому не нужно. Ставить .NET не нужно.

AIR_MONITOR (датчик по Bluetooth) работает только на Linux; всё остальное работает и на Windows.

## 1. Скачать

Со страницы [Releases](../../../../releases) возьмите `falcon-<версия>-win-x64.zip` и
распакуйте (правой кнопкой → «Извлечь всё»).

## 2. Установить

Откройте PowerShell **от имени администратора** (Пуск, наберите `PowerShell`, правой кнопкой →
«Запуск от имени администратора»), перейдите в распакованную папку и запустите установщик:

```powershell
cd $HOME\Downloads\falcon-1.0.0-win-x64
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Он спросит порт (по умолчанию 5080), можно ли открывать Falcon с других устройств, какие
разделы включить, имя и пароль первого администратора (или создаст пароль сам и покажет один
раз). Если подключаться можно с других устройств, он предложит правило брандмауэра только для
**частных** (домашних) сетей.

В конце он покажет адрес, например `http://192.168.1.20:5080`.

### Без вопросов

```powershell
$env:FALCON_ADMIN_PASSWORD = 'длинная фраза-пароль'
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Yes -Port 8080 -Modules chat,music,files -OpenFirewall
```

| Параметр | |
|---|---|
| `-Port N` | HTTP-порт |
| `-Listen 0.0.0.0` / `127.0.0.1` | открыть для сети / только этот компьютер |
| `-Modules chat,music,files,wled` | какие разделы включить; остальные выключаются |
| `-WledHost IP` | адрес контроллера WLED |
| `-Admin ИМЯ` | первый администратор (пароль из `$env:FALCON_ADMIN_PASSWORD`, иначе создаётся) |
| `-OpenFirewall` | добавить правило брандмауэра без вопроса |
| `-InstallDir`, `-DataDir` | другие папки вместо указанных ниже |
| `-Yes` | без вопросов |
| `-Uninstall` | удалить службу и программу, данные оставить |

## Где что лежит

| | |
|---|---|
| `C:\Program Files\Falcon` | программа (заменяется при каждом обновлении) |
| `C:\Program Files\Falcon\appsettings.Production.json` | ваши настройки (сохраняются при обновлении) |
| `C:\ProgramData\Falcon` | база, ключи, загруженные файлы: **это нужно резервировать** |
| служба `Falcon` | работает от виртуальной учётной записи `NT SERVICE\Falcon`, которая может писать только в папку данных |

## Повседневные команды (PowerShell от имени администратора)

```powershell
Get-Service Falcon
Restart-Service Falcon        # после изменения appsettings.Production.json
```

Ошибки и предупреждения пишутся в «Просмотр событий» → «Журналы Windows» → «Приложение».

## Изменить настройки

Запустите `install.ps1` ещё раз с другими ответами или параметрами либо отредактируйте
`appsettings.Production.json` (JSON с той же структурой, что
[`appsettings.json`](../../Falcon/appsettings.json)) и перезапустите службу. Пример:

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

Все настройки: [configuration.md](configuration.md).

## Обновление

Распакуйте новый релиз и запустите его `install.ps1`. Настройки и данные сохраняются; база
обновляется при первом запуске.

## Резервная копия

Остановите службу, скопируйте `C:\ProgramData\Falcon` (и `appsettings.Production.json`),
запустите снова:

```powershell
Stop-Service Falcon
Compress-Archive C:\ProgramData\Falcon "$HOME\falcon-backup-$(Get-Date -Format yyyy-MM-dd).zip"
Start-Service Falcon
```

## Удаление

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
```

Папка данных остаётся; чтобы удалить всё, удалите `C:\ProgramData\Falcon` сами.

## HTTPS

По обычному HTTP пароли идут по сети незашифрованными, а браузеры не разрешают голосовые
сообщения и установку приложения. На Windows поставьте перед Falcon обратный прокси с
сертификатом (например, [Caddy](https://caddyserver.com/), см.
[настройки](configuration.md#за-обратным-прокси)) или используйте туннель, например Tailscale.

## Сжатие голосовых

Необязательно: голосовые из диктофона телефона сервер делает маленькими с помощью ffmpeg.
Служба работает под своей учётной записью, которая не видит ни ваш `PATH`, ни папку вашего
профиля, поэтому положите `ffmpeg.exe` туда, где его могут читать все (PowerShell от имени
администратора):

```powershell
winget install Gyan.FFmpeg
New-Item -ItemType Directory -Force 'C:\Program Files\ffmpeg' | Out-Null
Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter ffmpeg.exe |
  Select-Object -First 1 | Copy-Item -Destination 'C:\Program Files\ffmpeg\ffmpeg.exe'
```

Затем добавьте `"Voice": { "Ffmpeg": "C:\Program Files\ffmpeg\ffmpeg.exe" }` в раздел
`"Falcon"` файла `appsettings.Production.json` ([Изменить настройки](#изменить-настройки)) и
выполните `Restart-Service Falcon`. Подробнее: [настройки](configuration.md#сжатие-голосовых-необязательно).
