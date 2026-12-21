# Docker setup

This guide replaces the deployment instructions for the old extension.
Use a host that can reach both your AVR and Roon Server. Choose either the
prebuilt image or Docker Compose from source. Don't run both instances.

**Upgrading from the old extension?** Pin `ghcr.io/arthursoares/roon-extension-denon:2026.12.4`
until you [migrate](#migrate). The new extension has a separate Roon identity
and a different data path.

Starting with `2026.12.22`, images start live without a `command` override.
Pass `--demo` to run the offline simulator and exit. Existing stacks can keep
`command: ["--live"]` for compatibility. It is required on `2026.12.21`.

## Prebuilt images

GHCR serves Linux `amd64` and `arm64` from the same tag. Docker selects the
platform automatically. Use a versioned tag for repeatable deployments or
`latest` for the latest stable release.

```sh
image=ghcr.io/arthursoares/roon-extension-denon:2026.12.22
docker pull "$image"
docker run --rm --network none "$image" --demo
```

For a new installation, or after importing settings, start the live service:

```sh
docker run -d --name roon-avr --network host --restart unless-stopped \
  -v roon-extension-denon-marantz_state:/app/data \
  "$image"
```

After startup, check `docker exec roon-avr node dist/main.js --status`.
To direct discovery to a specific Roon Server, add
`-e ROON_CORE_IP=<your-roon-server-ipv4>` before the image name when
creating the container. [Enable and assign the controls](README.md#connect-to-roon).
Use `docker stop roon-avr` to stop the service. Remove the stopped container
with `docker rm roon-avr` before recreating it; keep the named volume.

### Publishing and retries

The **Publish release images to GHCR** workflow publishes stable GitHub
releases tagged `vMAJOR.MINOR.PATCH` from `main`. It strips the `v` for
the image tag and promotes only GitHub's latest stable release to `latest`.
For a failed or missed publication, use **Actions → Publish release images
to GHCR → Run workflow** on `main` and enter the published tag, including
the `v`. Retries check an existing image rather than overwriting it.

## Migrate

Skip this section for a new installation. Otherwise, stop the old service
using its original Compose file. Back up its `data/config.json` privately.
Before starting the new service, import the settings **once**. For the
prebuilt image, set `image` as above and run:

```sh
docker run --rm -i --network none --entrypoint sh \
  -v roon-extension-denon-marantz_state:/app/data "$image" -ec '
  file=$(mktemp)
  cat > "$file"
  node dist/main.js --import "$file"
' < /path/to/old/config.json
```

For Compose from source, use this instead:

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

From a full source checkout with Docker Compose v2, build and start locally:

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

Both examples use the same named volume at `/app/data` with the default
Compose project name. Settings and pairing are separate files in
`/app/data/denon-marantz`. The host's old `./data` directory is not mounted.
For a Compose installation, stop the service and edit only the settings file:

```sh
docker compose stop avr
docker compose run --rm --no-deps --entrypoint sh avr -c 'vi "$ROON_AVR_DATA/settings.json"'
docker compose up -d
```

Keep the volume private. `docker compose down` retains it; **`down -v` deletes
the settings and pairing**. To roll back, stop this service, start the previous
deployment with its original configuration, and reselect its controls in Roon.
