**English** · [Русский](../ru/docker.md)

# Running in Docker

The image works on `linux/amd64` and `linux/arm64` (Raspberry Pi 4/5 and other 64-bit boards).

## Quick start

1. Get [`docker-compose.yml`](../../docker-compose.yml) (clone the repository, or download just
   that file into an empty folder).
2. Next to it create a file `.env` with the first administrator's password (12+ characters):

   ```
   FALCON_ADMIN_PASSWORD=a-long-passphrase
   ```

3. Start it:

   ```bash
   docker compose up -d
   docker compose logs -f        # "Administrator 'admin' created", "Now listening on: http://0.0.0.0:8080"
   ```

4. Open `http://<this computer>:8080` and log in as `admin`.

After the first start the password is in the database; you can delete it from `.env`.

## Settings

Everything is set with environment variables in `docker-compose.yml`; the file lists the
common ones. Any setting from [configuration.md](configuration.md) works: levels are joined
with `__`, e.g. `Files:UserQuotaMB` becomes `Files__UserQuotaMB`.

Sections:

```yaml
    environment:
      Falcon__Modules__Chat: "true"
      Falcon__Modules__Music: "true"
      Falcon__Modules__Files: "true"
      Falcon__Modules__Wled: "true"
      Wled__Host: 192.168.1.50
```

Apply changes with `docker compose up -d`.

## Data

Everything lives in the `falcon-data` volume (mounted at `/data`): the database, keys and
uploaded files. To keep files on a particular disk, mount a folder instead:

```yaml
    volumes:
      - /mnt/disk/falcon:/data
```

The container runs as user id 1654, which must be able to write there:
`sudo chown -R 1654:1654 /mnt/disk/falcon`.

Backup:

```bash
docker compose stop
docker run --rm -v falcon_falcon-data:/data -v "$PWD":/backup alpine tar -czf /backup/falcon-backup.tar.gz -C /data .
docker compose start
```

(The volume name is `<folder>_falcon-data`; `docker volume ls` shows it.)

## Updating

```bash
docker compose pull && docker compose up -d
```

The database is migrated on start.

## Building the image yourself

```bash
docker compose up -d --build        # from a clone of the repository
docker build -t falcon .            # just the image
docker buildx build --platform linux/arm64 -t falcon:arm64 .   # for another CPU
```

## HTTPS and reverse proxies

Put Falcon behind a proxy that handles certificates, e.g. Caddy in the same compose file:

```yaml
services:
  falcon:
    # ... as above, but without "ports:" (only the proxy is reachable)
    environment:
      Falcon__Forwarded__Port: "8080"
      Falcon__Forwarded__Networks__0: "172.16.0.0/12"   # Docker networks: trust the proxy's address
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

More in [configuration.md](configuration.md#behind-a-reverse-proxy).

## Air sensor

AIR_MONITOR talks to the host's Bluetooth stack (BlueZ) over D-Bus and is off in the image.
To use it, give the container the system bus and turn it on:

```yaml
    volumes:
      - /run/dbus/system_bus_socket:/run/dbus/system_bus_socket
    environment:
      Falcon__Modules__Air: "true"
      Air__DeviceMac: "CC:B5:D1:00:00:00"
```

BlueZ's D-Bus policy must allow the container's user (uid 1654) to talk to `org.bluez`;
running Falcon directly on the host ([install-linux.md](install-linux.md)) is simpler.

## Voice message compression

The image has no ffmpeg (it would add ~100 MB), so voice messages from phone recorder apps stay
as they are. To make them small, add one line to the `Dockerfile` before `USER app` and build
the image yourself (see above):

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
```

Details: [configuration.md](configuration.md#voice-message-compression-optional).
