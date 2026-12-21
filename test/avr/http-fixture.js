"use strict";

const http = require("node:http");

const main = "/goform/formMainZone_MainZoneXmlStatusLite.xml";
const zone2 = "/goform/formZone2_Zone2XmlStatusLite.xml";
const direct = "/goform/formiPhoneAppDirect.xml";
const device = "/goform/Deviceinfo.xml";
const deviceRoot = "/Deviceinfo.xml";
const tag = (name, value) => `<${name}><value>${value}</value></${name}>`;
const model = "<Device_Info><ModelName>AVR-X2600H</ModelName></Device_Info>";

async function receiver() {
    const sim = {
        urls: [],
        commands: [],
        lagReads: 1,
        ignored: new Set(),
        state: {
            main: { power: true, input: "TV", volumeDb: -21, muted: false, maxDb: 0 },
            zone2: { power: false, input: "SOURCE", volumeDb: -28.5, muted: false },
        },
    };
    let pending;
    const server = http.createServer((req, res) => {
        sim.urls.push(req.url);
        const [path, query] = req.url.split("?");
        const command = path === direct ? decodeURIComponent(query) : undefined;
        if (command) sim.commands.push(command);
        if (sim.before?.(path, req, res)) return;
        if (command) {
            const power = /^(ZM|Z2)(ON|OFF)$/.exec(command);
            const mute = /^MU(ON|OFF)$/.exec(command);
            const input = /^SI(.+)$/.exec(command);
            const volume = /^MV(\d{2})(5?)$/.exec(command);
            const patch = power ? [power[1] === "ZM" ? "main" : "zone2", "power", power[2] === "ON"] :
                mute ? ["main", "muted", mute[1] === "ON"] :
                input ? ["main", "input", input[1]] :
                volume ? ["main", "volumeDb", Number(volume[1]) - 80 + (volume[2] ? 0.5 : 0)] :
                undefined;
            if (patch && !sim.ignored.has(command)) pending = { patch, readsLeft: sim.lagReads };
            // The receiver acknowledges even unsupported commands, without state.
            res.end();
            return;
        }
        if (path === main || path === zone2) {
            const zone = path === main ? "main" : "zone2";
            if (pending?.patch[0] === zone && pending.readsLeft-- <= 0) {
                sim.state[zone][pending.patch[1]] = pending.patch[2];
                pending = undefined;
            }
            const { power, input, volumeDb, muted, maxDb } = sim.state[zone];
            const extra = maxDb === undefined ? "" : tag("MaxVolume", maxDb);
            res.setHeader("Content-Type", "text/xml");
            res.end(`<?xml version="1.0" encoding="utf-8"?><item>${
                tag(zone === "main" ? "Power" : "ZonePower", power ? "ON" : zone === "main" ? "STANDBY" : "OFF")
            }${tag("InputFuncSelect", input)}${tag("MasterVolume", volumeDb.toFixed(1))}${
                tag("Mute", muted ? "ON" : "OFF")
            }${extra}${zone === "main" ? sim.sourceXml ?? "" : ""}</item>`);
            return;
        }
        if (path === deviceRoot) {
            res.end(sim.deviceXml ?? model);
            return;
        }
        res.writeHead(403).end();
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    return Object.assign(sim, {
        port: server.address().port,
        close: () => new Promise(resolve => {
            server.close(resolve);
            server.closeAllConnections();
        }),
    });
}

module.exports = { receiver, main, zone2, direct, device, deviceRoot };
