[English](../en/install-linux.md) · **Русский**

# Установка на Linux

Для любого Linux с systemd на 64-битном процессоре x86 или ARM: Debian, Ubuntu, Raspberry Pi
OS (64-бит), Armbian, Fedora, Arch и другие. Хватит Raspberry Pi 4 или похожей платы с 1 ГБ
памяти. Ставить .NET не нужно: в пакете есть всё.

Удобнее контейнеры? См. [docker.md](docker.md).

## 1. Скачать

Со страницы [Releases](../../../../releases) возьмите пакет для своего процессора:

| Процессор | Пакет | Проверка: `uname -m` |
|---|---|---|
| Intel / AMD (ПК, сервер, виртуальная машина) | `falcon-<версия>-linux-x64.tar.gz` | `x86_64` |
| ARM 64-бит (Raspberry Pi 3/4/5, Orange Pi, большинство плат) | `falcon-<версия>-linux-arm64.tar.gz` | `aarch64` |

```bash
tar -xzf falcon-*-linux-*.tar.gz
cd falcon-*/
```

(Или соберите пакет сами: [development.md](development.md#пакеты).)

## 2. Установить

```bash
sudo bash install.sh
```

Установщик спросит:

- **порт** (по умолчанию 5080);
- можно ли открывать Falcon с других устройств в сети (нет - только с этого компьютера,
  например когда перед ним стоит обратный прокси);
- какие **разделы** включить (CHAT, MUSIC, FILES, LED_CONTROL, AIR_MONITOR), а для разделов
  устройств - адрес устройства;
- первого **администратора**: имя и пароль (или создаст пароль сам и покажет его один раз);
- настроить ли **HTTPS** для домашней сети ([настройки](configuration.md#https-в-домашней-сети)).

Потом он ставит Falcon как службу, которая запускается вместе с компьютером, ждёт, пока
Falcon ответит, и показывает адрес. Откройте его в браузере и войдите.

### Без вопросов

Любой ответ можно передать параметром, например для скриптов или Ansible:

```bash
sudo FALCON_ADMIN_PASSWORD='длинная фраза-пароль' bash install.sh --yes \
    --port 8080 --modules chat,music,files --admin admin
```

`sudo bash install.sh --help` показывает все параметры:

| Параметр | |
|---|---|
| `--port N` | HTTP-порт (по умолчанию 5080) |
| `--listen 0.0.0.0` / `127.0.0.1` | открыть для сети / только этот компьютер |
| `--modules chat,music,files,wled,air` | какие разделы включить; остальные выключаются |
| `--wled-host IP`, `--air-mac MAC` | адреса устройств |
| `--admin ИМЯ` | первый администратор (пароль из `FALCON_ADMIN_PASSWORD`, иначе создаётся) |
| `--https` | заодно настроить HTTPS с собственным сертификатом Falcon |
| `--yes` | без вопросов |
| `--uninstall` | удалить службу и программу, данные оставить |

## Где что лежит

| | |
|---|---|
| `/opt/falcon` | программа (заменяется при каждом обновлении) |
| `/var/lib/falcon` | база, ключи, загруженные файлы: **это нужно резервировать** |
| `/etc/falcon/falcon.env` | настройки, `КЛЮЧ=значение` (доступ только у root) |
| `falcon.service` | служба systemd; работает от непривилегированного пользователя `falcon`, система вокруг неё только для чтения |

## Повседневные команды

```bash
systemctl status falcon             # работает?
journalctl -u falcon -f             # журнал в реальном времени (неудачные входы: journalctl -u falcon | grep "Failed login")
sudo systemctl restart falcon       # после изменения /etc/falcon/falcon.env
```

## Изменить настройки

Либо запустите установщик ещё раз с новыми ответами или параметрами (остальное он сохранит):

```bash
sudo bash install.sh --modules chat,music,files,wled --wled-host 192.168.1.50
```

либо отредактируйте `/etc/falcon/falcon.env` и перезапустите. Все настройки:
[configuration.md](configuration.md).

## Обновление

Скачайте новый релиз, распакуйте и запустите его `install.sh` так же. База обновляется сама
при первом запуске. Если новая версия (или новые настройки, например занятый порт) не
запускается, установщик возвращает прежнюю версию и прежние настройки.

## Резервная копия

Остановите Falcon, чтобы копия базы была целой, скопируйте папку данных и запустите снова:

```bash
sudo systemctl stop falcon
sudo tar -czf falcon-backup-$(date +%F).tar.gz -C /var/lib falcon
sudo systemctl start falcon
```

Настройки из `/etc/falcon` тоже стоит сохранить. Чтобы восстановить, верните папку на место
(владелец `falcon`, права 700) до запуска Falcon.

## Удаление

```bash
sudo bash install.sh --uninstall                       # служба и программа; данные и настройки остаются
sudo rm -rf /var/lib/falcon /etc/falcon && sudo userdel falcon   # всё полностью
```

## Датчик воздуха (AIR_MONITOR)

Нужен Bluetooth с BlueZ (работает `bluetoothctl`). Найдите адрес датчика командой
`bluetoothctl devices` (датчики воздуха Qingping), затем
`sudo bash install.sh --modules chat,music,files,air --air-mac CC:B5:D1:00:00:00`.
Служба входит в группу `bluetooth`, чтобы работать с BlueZ.

## Сжатие голосовых (необязательно)

Голосовые из диктофона телефона (Tor Browser не умеет записывать) сервер делает маленькими,
если установлен ffmpeg:

```bash
sudo apt install ffmpeg          # Fedora: sudo dnf install ffmpeg-free
sudo systemctl restart falcon
```

Подробнее: [настройки](configuration.md#сжатие-голосовых-необязательно).
