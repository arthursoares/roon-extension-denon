# Investigation: HTTP control API as an alternative to Telnet

> Historical test notes for the previous extension. The TypeScript fork now
> supports HTTP and optional Telnet sessions for Audyssey. For current setup
> and limitations, see the [receiver guide](../README.md#receivers-and-zones).

**Date:** 2026-06-18
**Status:** Investigated, validated on hardware — **no change made** (documented for future reference)
**Hardware tested:** Denon AVR-X2600H (CommApiVers 0301, 2 zones)

## Background

This extension controls the receiver over **Telnet (port 23)** via the bundled
`lib/denon-client`. Telnet is event-driven (the receiver pushes
`masterVolumeChanged`, `powerChanged`, `inputChanged`, `zone2Changed`), but it
accepts **only one connection at a time** and requires a persistent socket with
keep-alive + reconnect logic — the source of much of the lifecycle complexity
addressed in v2026.04–v2026.06.

The alternative repo
[`intrepidsilence/roon-volume-marantz`](https://github.com/intrepidsilence/roon-volume-marantz)
uses the receiver's **HTTP control API** instead (port 8080, `goform`
endpoints). This investigation evaluated whether that HTTP path could replace or
augment Telnet. API reference:
<https://cheat.readthedocs.io/en/latest/denon.html>

## Key insight

`GET /goform/formiPhoneAppDirect.xml?<CMD>` is a **transparent passthrough for
the entire Telnet command set** — the same command strings (`MV50`, `MUON`,
`ZMON`, `SITV`, `Z2ON`, `PS…`) work over HTTP. So command parity is essentially
free; the real differences are in *reading state* and *connection model*.

## Live test results (AVR-X2600H @ port 8080)

### Write path — all confirmed working (via `formiPhoneAppDirect.xml?CMD`)

| Feature        | Command            | Result                         |
| -------------- | ------------------ | ------------------------------ |
| Main power     | `ZMON` / `ZMOFF`   | works, reflects in ms          |
| Volume         | `MV##`             | works, exact (`MV59` = -21 dB) |
| Mute           | `MUON` / `MUOFF`   | works (reflect lags a few s)   |
| Input select   | `SI<src>`          | works (lags) — **enabled sources only** |
| Zone 2 power   | `Z2ON` / `Z2OFF`   | works (lags a few s)           |

- **Volume scale:** receiver value = `80 + dB` (e.g. `MV59` → -21 dB).
- **Input gotcha:** `SI` to a *trimmed/disabled* source returns HTTP 200 but
  silently no-ops. `SITUNER`/`SIBD` were ignored (disabled on this unit);
  `SIMPLAY` and `SITV` switched correctly. An HTTP implementation must only send
  `SI` codes for sources the receiver actually has enabled.
- `…/MainZone/index.put.asp?cmd0=PutZone_InputFunction/…` → **403** (don't use;
  the direct endpoint is the reliable one).

### Read path — polling only, partially locked down on this firmware

| Endpoint                                   | Result                              |
| ------------------------------------------ | ----------------------------------- |
| `formMainZone_MainZoneXmlStatusLite.xml`   | OK — Power/Input/Volume/Mute        |
| `formZone2_Zone2XmlStatusLite.xml`         | OK — incl. Zone 2 volume (readable) |
| `formMainZone_MainZoneXml.xml` (full)      | **403 Forbidden**                   |
| `formZone2_Zone2XmlStatus.xml` (full)      | **403 Forbidden**                   |
| `AppCommand.xml` / `AppCommand0300.xml`    | **Dead** — empty `<rx>` for every query (incl. `GetVolumeLevel`) |
| `Deviceinfo.xml`                           | OK — model, zones, capabilities     |

- Latency 3–10 ms/request.
- Status is **eventually-consistent**: volume/main-power reflect in ms;
  input/mute/Zone 2 power lag a few seconds.
- Note: Zone 2 **volume is readable over HTTP**, unlike Telnet (which exposes no
  Zone 2 volume).

## Constraints / conclusions

1. **No push.** The goform API is request/response only — no webhook/SSE/
   subscribe. Status updates require **polling** (diff against last state).
   Telnet remains the only push channel for power/volume/input. Keeping Telnet
   just for events would re-introduce the single-connection socket this would be
   trying to escape.
2. **Audyssey is not HTTP-syncable on this firmware.** Full status XML is 403 and
   `AppCommand` is dead, so MultEQ/DynEQ/DynVol state **cannot be read back**.
   `PS…` commands could be fired blind, but with no confirmation/sync. This is
   the one feature HTTP cannot fully cover here.

## Recommendation (not implemented)

HTTP cleanly covers **volume, mute, power, input, and Zone 2**, and would
eliminate the single-Telnet-connection constraint and the reconnect/deadlock
state machine. If revisited, the preferred shape is a **pluggable transport**,
ideally **hybrid**: HTTP for high-frequency control (with ~1–2 s polling +
optimistic local state after writes) and Telnet on-demand only for Audyssey.
Dependencies for this already exist in the project (`node-fetch`,
`fast-xml-parser`).

**Decision: no change made at this time.** Documented so the validated findings
are not lost.
