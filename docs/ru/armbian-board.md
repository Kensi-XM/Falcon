[English](../en/armbian-board.md) · **Русский**

# Как это устроено у автора: плата с Armbian

Как Falcon работает дома у автора: плата ARM64 с Armbian, обновляется с компьютера на Windows
по SSH, доступна дома по HTTPS, снаружи - через Tor и (по желанию) Cloudflare Tunnel, данные лежат на
зашифрованном разделе. Скрипты лежат в `deploy/` и рассчитаны именно на эту установку; для
обычной установки используйте [install-linux.md](install-linux.md).

## Выкатка с Windows

Один раз: разрешить этому компьютеру входить по SSH-ключу (пароль платы вводится один раз):

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\setup-ssh-key.ps1 root@<плата>
```

Первая установка (создаёт служебного пользователя `falcon`, папки, спрашивает пароль админа и
нужен ли адрес Tor):

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\deploy.ps1 -Setup
```

Каждое следующее обновление (сборка для `linux-arm64`, загрузка, перезапуск, проверка, что
всё работает, и автоматический откат, если новая версия не запустилась):

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\deploy.ps1
```

Другие ключи `deploy.ps1`:

| Ключ | Что запускается на плате |
|---|---|
| `-Https` | `setup-https.sh`: свой центр сертификации + HTTPS на 5443 для домашней сети |
| `-Encrypt` | `setup-encryption.sh`: переносит данные в раздел LUKS (после перезагрузки открывается вручную: `deploy\unlock.ps1`) |
| `-Tunnel` | `setup-tunnel.sh`: Cloudflare Tunnel на 5080, Tor на собственном порту 5081 |

## На плате

| | |
|---|---|
| `/opt/falcon` | программа |
| `/var/lib/falcon` | данные (после `-Encrypt` - на зашифрованном разделе) |
| `/etc/falcon/falcon.env` | настройки и секреты |
| `journalctl -u falcon -f` | журнал |
| `ffmpeg` (`apt install ffmpeg`) | сжимает голосовые из диктофона телефона ([настройки](configuration.md#сжатие-голосовых-необязательно)) |
| `deploy/health-report.sh`, `deploy/chat-report.py` | быстрые проверки платы и данных чата |

Файл службы - `deploy/falcon.service` (его ставит `install-on-board.sh`); он настроен под
плату с 2 ГБ памяти (ограничение памяти .NET, группа Bluetooth для датчика воздуха).

## Отключить Cloudflare Tunnel

Туннель необязателен: домашняя сеть (HTTPS на 5443) и Tor (порт 5081) работают без него.
Отключить полностью (на плате от root):

```bash
B=/root/cloudflared-backup; install -d -m 700 $B
cp -a /etc/cloudflared/token /etc/systemd/system/cloudflared.service \
      /etc/apt/sources.list.d/cloudflared.list /usr/share/keyrings/cloudflare-main.gpg $B/
systemctl disable --now cloudflared cloudflared-update.timer
apt purge -y cloudflared
rm -f /etc/apt/sources.list.d/cloudflared.list /usr/share/keyrings/cloudflare-main.gpg
rm -rf /etc/cloudflared /etc/systemd/system/cloudflared*.service /etc/systemd/system/cloudflared-update.timer
sed -i 's/^Falcon__Forwarded__Port=5080$/# &/' /etc/falcon/falcon.env   # больше не доверять X-Forwarded-*
systemctl daemon-reload && systemctl restart falcon
```

Falcon по-прежнему слушает 127.0.0.1:5080 (только локально, этим пользуются проверки при
выкатке). Туннель и его публичный адрес остаются в панели Cloudflare (как неработающие):
удалите их там или верните туннель, снова установив cloudflared (`cloudflared service install
<токен>`, токен лежит в резервной копии) и раскомментировав `Falcon__Forwarded__Port=5080`.

## Файлы на внешнем диске

Пропишите `Files__StoragePath=/mnt/usb/falcon-files` в `/etc/falcon/falcon.env`, добавьте эту
папку в `ReadWritePaths` в `deploy/falcon.service` и выкатите заново.
