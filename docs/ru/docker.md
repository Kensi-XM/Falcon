[English](../en/docker.md) · **Русский**

# Запуск в Docker

Образ работает на `linux/amd64` и `linux/arm64` (Raspberry Pi 4/5 и другие 64-битные платы).

## Быстрый старт

1. Возьмите [`docker-compose.yml`](../../docker-compose.yml) (клонируйте репозиторий или
   скачайте только этот файл в пустую папку).
2. Рядом создайте файл `.env` с паролем первого администратора (12 символов и больше):

   ```
   FALCON_ADMIN_PASSWORD=длинная-фраза-пароль
   ```

3. Запустите:

   ```bash
   docker compose up -d
   docker compose logs -f        # "Administrator 'admin' created", "Now listening on: http://0.0.0.0:8080"
   ```

4. Откройте `http://<этот компьютер>:8080` и войдите как `admin`.

После первого запуска пароль хранится в базе, из `.env` его можно удалить.

## Настройки

Всё задаётся переменными окружения в `docker-compose.yml`; в файле перечислены основные.
Работает любая настройка из [configuration.md](configuration.md): уровни соединяются через
`__`, например `Files:UserQuotaMB` превращается в `Files__UserQuotaMB`.

Разделы:

```yaml
    environment:
      Falcon__Modules__Chat: "true"
      Falcon__Modules__Music: "true"
      Falcon__Modules__Files: "true"
      Falcon__Modules__Wled: "true"
      Wled__Host: 192.168.1.50
```

Изменения применяются командой `docker compose up -d`.

## Данные

Всё хранится в томе `falcon-data` (подключён как `/data`): база, ключи и загруженные файлы.
Чтобы хранить файлы на определённом диске, подключите вместо него папку:

```yaml
    volumes:
      - /mnt/disk/falcon:/data
```

Контейнер работает от пользователя с id 1654, у него должны быть права на запись:
`sudo chown -R 1654:1654 /mnt/disk/falcon`.

Резервная копия:

```bash
docker compose stop
docker run --rm -v falcon_falcon-data:/data -v "$PWD":/backup alpine tar -czf /backup/falcon-backup.tar.gz -C /data .
docker compose start
```

(Том называется `<папка>_falcon-data`; его покажет `docker volume ls`.)

## Обновление

```bash
docker compose pull && docker compose up -d
```

База обновляется при запуске.

## Собрать образ самому

```bash
docker compose up -d --build        # из клона репозитория
docker build -t falcon .            # только образ
docker buildx build --platform linux/arm64 -t falcon:arm64 .   # для другого процессора
```

## HTTPS и обратный прокси

Поставьте Falcon за прокси, который занимается сертификатами, например Caddy в том же
compose-файле:

```yaml
services:
  falcon:
    # ... как выше, но без "ports:" (доступен только прокси)
    environment:
      Falcon__Forwarded__Port: "8080"
      Falcon__Forwarded__Networks__0: "172.16.0.0/12"   # сети Docker: доверять адресу прокси
  caddy:
    image: caddy:2
    restart: unless-stopped
    ports: ["80:80", "443:443"]
    command: caddy reverse-proxy --from falcon.example.com --to falcon:8080
    volumes: [caddy-data:/data]
volumes:
  falcon-data:
  caddy-data:
```

Подробнее: [настройки](configuration.md#за-обратным-прокси).

## Датчик воздуха

AIR_MONITOR работает с Bluetooth хоста (BlueZ) через D-Bus и в образе выключен. Чтобы
включить, дайте контейнеру системную шину и включите раздел:

```yaml
    volumes:
      - /run/dbus/system_bus_socket:/run/dbus/system_bus_socket
    environment:
      Falcon__Modules__Air: "true"
      Air__DeviceMac: "CC:B5:D1:00:00:00"
```

Политика D-Bus в BlueZ должна разрешать пользователю контейнера (uid 1654) обращаться к
`org.bluez`; проще запускать Falcon прямо на хосте ([install-linux.md](install-linux.md)).

## Сжатие голосовых

В образе нет ffmpeg (он добавил бы ~100 МБ), поэтому голосовые из диктофона телефона остаются
как есть. Чтобы они становились маленькими, добавьте строку в `Dockerfile` перед `USER app` и
соберите образ сами (см. выше):

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
```

Подробнее: [настройки](configuration.md#сжатие-голосовых-необязательно).
