# Roon SDK modifications

These updated notes describe the [patch](../../patches/node-roon-api+1.2.3.patch)
to Roon Labs' Apache-2.0 `node-roon-api` 1.2.3. The dependency is pinned by
commit in [package.json](../../package.json). `npm ci` applies the patch with
`patch-package`; installations with lifecycle scripts disabled skip this step.

| Modified SDK file | Change |
| --- | --- |
| `lib.js` | Filter discovery replies to `ROON_CORE_IP` when set. |
| `sood.js` | Send discovery directly to the configured IPv4 address. Leave it unset for normal multicast discovery. |
| `moo.js` | Add diagnostics for malformed messages. |
| `transport-websocket.js` | Ignore empty frames, add close diagnostics and notify the SDK even if a connection closes before opening, allowing discovery to retry. |

The extension sets `log_level: "none"` because protocol messages can contain
pairing data. Do not publish raw SDK logs. See [NOTICE](../../NOTICE) for
attribution and the [Docker guide](../../DOCKER.md#start-and-verify) for setup.
