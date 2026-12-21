# Docker setup

This guide replaces the deployment instructions for the old extension.
Build this version from a full source checkout with Docker Compose v2.
The previous `latest` image and standalone Compose file are not upgrades
to this version. Use a host that can reach both your AVR and Roon Server.

## Migrate

Skip this section for a new installation. Otherwise, stop the old service
using its original Compose file. Back up its `data/config.json` privately.
Before starting the new service, import the settings once:

```sh
docker compose build avr
docker compose run --rm --no-deps -T --entrypoint sh avr -ec '
  file=$(mktemp)
  cat > "$file"
  node dist/main.js --import "$file"
' < /path/to/old/config.json
```

Replace the example path with the backup path. The temporary file lives in
the disposable container, not the state volume. The importer refuses to
overwrite settings and does not copy pairing tokens. It selects Telnet by
default. [Review the imported options](README.md#receivers-and-zones) before
playback. Keep the old deployment and its data for rollback.

## Start and verify

```sh
docker compose up --build -d
docker compose ps
docker compose exec avr node dist/main.js --status
```

Enable **Denon & Marantz AVR Control** in **Roon → Settings → Extensions**,
then [assign the controls](README.md#connect-to-roon). A healthy container
means the process is reporting status. Check `paired` and each zone's
`status` separately. The heartbeat refreshes every 15 seconds.

The service uses host networking. If multicast doesn't reach Docker Desktop,
add `ROON_CORE_IP=<your-roon-server-ipv4>` to `.env` beside `docker-compose.yml`,
using the **server's** LAN IPv4 address, not the receiver's. Run
`docker compose up -d` to apply the change. Remove the setting if the server
address changes or to restore multicast discovery.

## State and rollback

Compose mounts the named `state` volume at `/app/data`. Settings and pairing
are separate files in `/app/data/denon-marantz`. The host's old `./data`
directory is not mounted. To edit an existing configuration, stop the service
and edit only the settings file:

```sh
docker compose stop avr
docker compose run --rm --no-deps --entrypoint sh avr -c 'vi "$ROON_AVR_DATA/settings.json"'
docker compose up -d
```

Keep the volume private. `docker compose down` retains it; **`down -v` deletes
the settings and pairing**. To roll back, stop this service, start the previous
deployment with its original configuration, and reselect its controls in Roon.
