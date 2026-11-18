# Falcon in Docker (linux/amd64 and linux/arm64). Usage: docs/en/docker.md
#   docker compose up -d            with the docker-compose.yml next to this file
#   docker build -t falcon .        just the image

# ---- build (runs on the build machine's own architecture, compiles for the target one) ----
FROM --platform=$BUILDPLATFORM mcr.microsoft.com/dotnet/sdk:10.0 AS build
ARG TARGETARCH
ARG VERSION=0.0.0
WORKDIR /src
COPY Falcon/Falcon.csproj Falcon/
RUN dotnet restore Falcon/Falcon.csproj -a $TARGETARCH
COPY Falcon/ Falcon/
RUN dotnet publish Falcon/Falcon.csproj -c Release -a $TARGETARCH --no-restore --self-contained false \
      -p:DebugType=none -p:Version=$VERSION -o /app

# ---- run ----
FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
COPY --from=build /app .

# Database, keys and uploaded files: mount a volume here (and back it up).
RUN mkdir /data && chown app:app /data
VOLUME /data

# The air sensor needs the host's Bluetooth (BlueZ over D-Bus): off in a container by default.
ENV ASPNETCORE_ENVIRONMENT=Production \
    DOTNET_PRINT_TELEMETRY_MESSAGE=false \
    Falcon__DataDirectory=/data \
    Kestrel__Endpoints__Http__Url=http://0.0.0.0:8080 \
    Falcon__Modules__Air=false

EXPOSE 8080
# The image's unprivileged user (uid 1654), not root.
USER app
ENTRYPOINT ["dotnet", "Falcon.dll"]
