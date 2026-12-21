# Denon & Marantz AVR Control for Roon

A Roon extension for controlling networked Denon and Marantz AV receivers.
Use Roon to adjust Main Zone volume and mute, switch to your playback input,
and control power for Main Zone and Zone 2. Each receiver can use HTTP or Telnet.

**Upgrading from Denon/Marantz AVR?** This modified fork of Doc Bobo's extension
has a new Roon identity and separate storage. [Migrate your settings](#migrate-from-denonmarantz-avr)
before starting it. Roon will not transfer authorization or zone assignments.

**Hardware tested:** The Docker extension paired with Roon and reported both
zones ready on a Denon AVR-X2600H using HTTP on port 8080. Live control was
confirmed by the tester. Marantz hardware, Telnet and Audyssey on a physical
receiver remain unverified. See the [earlier HTTP investigation](docs/http-transport-investigation.md)
for model-specific behavior.

## Try it without hardware

From a checkout with Node.js 24 and npm:

```sh
npm ci && npm run build
npm start -- --demo
```

`--demo` runs the offline simulator and exits without starting Roon discovery
or reading your pairing data. Without arguments, `npm start` starts the live
extension. `--live` still works for existing scripts.

## Migrate from Denon/Marantz AVR

1. Stop the previous extension. Back up `data/config.json` (or `config.json` on
   older installations) and keep it private. It can contain pairing tokens.
2. Before configuring this version, run `npm start -- --import /path/to/old/config.json`
   after the build above, or follow the [Docker migration steps](DOCKER.md#migrate).
   Import creates new settings and refuses to overwrite an existing `settings.json`.
   It does not import the old Roon identity or tokens.
3. Check the imported receiver, zone, input, power-off behavior, volume mode
   and Audyssey settings before playback. Import selects Telnet. To start
   with HTTP instead, change `transport` in `settings.json` before startup.
4. [Enable the new extension](#connect-to-roon) and reassign your controls.

**Rollback:** Stop this version, start the previous version with its original
configuration, and select its controls again in Roon. Do not run both instances
against the same receiver. Some models allow only one Telnet connection.

## Connect to Roon

1. Run `npm start` or [start Docker Compose](DOCKER.md).
2. In **Settings → Extensions**, enable **Denon & Marantz AVR Control**
   (publisher **Arthur Soares**). Open the extension settings, enter your
   receiver's hostname or IP address, choose a transport and zone, and save.
3. In **Settings → Audio**, open **Device Setup** for your Roon output. Choose
   the matching **Volume Control** and **Source Control**. Zone 2 offers
   power control only.

### If Roon cannot find the extension

Set `ROON_CORE_IP` to your Roon Server's LAN IPv4 address to send discovery
requests directly and accept replies only from that address. This helps when
Docker Desktop host networking does not deliver multicast. To persist the
setting for Docker Compose, add `ROON_CORE_IP=<your-roon-server-ipv4>` to a local `.env` file.

- `npm start -- --discover` lists SSDP candidates advertising Denon or Marantz.
  This optional command never pairs or changes settings. Enter the host manually if not listed.
- `npm start -- --status` prints the last health report. A stale or stopped service
  returns a nonzero exit code. Check `paired` and each zone's `status` separately.
- State defaults to `data/denon-marantz`; set `ROON_AVR_DATA` to change it. Keep
  `pairing.json` private. Use a separate data directory for each instance.

## Receivers and zones

In Roon, select either configured zone on the first receiver and save before
switching zones. To add receivers or a second zone, stop the service and
edit `settings.json` in the data directory.
See [settings.example.json](settings.example.json). Use a
unique, permanent `id` per receiver. Display names and addresses can change.
Configure both zones under the same receiver so they share a connection.

| Setting | Behavior |
| --- | --- |
| Transport | Telnet (port 23) keeps a connection open for events. HTTP (port 8080) polls and checks status after writes. Changes can take a few seconds to appear. |
| Roon Input | Select an enabled input, enter a custom code, or disable switching. An optional `inputs` list restricts choices; `[]` disables all input choices. |
| Power Off Behavior | Turn off the selected zone only, or both physical zones, even if only one is configured. |
| Maximum Volume Control | Dynamic uses the receiver's reported limit (`maxVolumeMode: "dynamic"`). Fixed caps commands at 0 dB (`"fixed"`). Custom uses `maxDb` instead of `maxVolumeMode`. A lower known hardware limit wins. |
| Wake volume | `startupDb` only applies when waking a receiver from standby. Enter custom and wake levels from −79.5 to 0 dB in 0.5 dB steps. |
| Audyssey | Enable **Apply profile on activation** to apply Dynamic EQ, Dynamic Volume and Reference Level Offset. In HTTP mode this briefly uses Telnet on port 23 for profile readback and changes. |
| Restore | If the receiver was already on, `restore` can return to the previous input and profile on standby instead of powering down. Manual changes can prevent restoration. Track end does not trigger it. |

Dynamic mode can allow levels above 0 dB. Without a reported limit it grants
no extra headroom. These limits apply to extension commands, not the physical
volume knob. Profiles apply on activation, not on reconnection.

## Docker

Pull the prebuilt Linux `amd64` or `arm64` image from GHCR:

```sh
docker pull ghcr.io/arthursoares/roon-extension-denon:2026.12.22
```

`latest` tracks the latest stable release. **Do not auto-update a legacy
installation.** Pin `2026.12.4` until you [migrate](#migrate-from-denonmarantz-avr).
Starting with `2026.12.22`, Docker starts live without a command override.
The `2026.12.21` image still requires `--live`. Persist `/app/data` in either case.
See the [Docker guide](DOCKER.md) for installation and migration.

## Verification

```sh
npm run test:coverage
npm run soak -- 500
bash scripts/test-docker.sh
```

The soak test repeatedly drops loopback connections. It does not test physical
hardware or simulate a week of elapsed time.

## License and history

This project is a modified fork of [Boris Prüßmann's original extension](https://github.com/docbobo/roon-extension-denon)
(Doc Bobo), via [jcharr1](https://github.com/jcharr1/roon-extension-denon).
The extension retains the [Apache License 2.0](LICENSE) and original copyright.
See [NOTICE](NOTICE) for attribution and changes.

Earlier versions bundled Lukas Möller's GPL-3.0 `node-denon-client`. This
version uses TypeScript HTTP and Telnet transports instead. The [historical
license](lib/denon-client/LICENSE) and [fork notes](lib/denon-client/FORK-NOTES.md)
do not change the license of that earlier code. The [Roon SDK patch](lib/node-roon-api/PATCH-NOTES.md)
is applied during installation.
