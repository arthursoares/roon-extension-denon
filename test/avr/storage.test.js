"use strict";
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { Storage } = require("../../dist/storage");
const { validate } = require("../../dist/settings");
const main = { zone: "main", name: "Study", input: "CD", maxDb: -15 };
const receiver = { id: "one", host: "avr.local", transport: "telnet", zones: [main] };
const settings = { version: 1, receivers: [receiver] };
let dir, store;
beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), "roon-avr-"));
    store = new Storage(dir);
});
afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

test("separate private settings and pairing files survive restarts", () => {
    const state = {tokens: {one: "fixture"}};
    store.saveState(state);
    store.save(settings);
    const again = new Storage(dir);
    expect(again.load()).toEqual(settings);
    expect(again.loadState()).toEqual(state);
    expect(fs.statSync(join(dir, "pairing.json")).mode & 0o777).toBe(0o600);
});
test.each(["null", "{", "[]", '{"tokens": 1}'])("fail closed on malformed state: %s", text => {
    fs.writeFileSync(join(dir, "pairing.json"), text);
    expect(() => store.loadState()).toThrow();
    expect(fs.readFileSync(join(dir, "pairing.json"), "utf8")).toBe(text);
});
test("import only settings, reject overwrite", () => {
    const path = join(dir, "legacy.json");
    fs.writeFileSync(path, JSON.stringify({
        settings: {hostname: "Avr", setsource: "CD", zone: "main"},
        roonstate: {tokens: {old: "do-not-import"}},
    }));
    store.import(path);
    expect(store.load().receivers[0].host).toBe("avr");
    expect(store.loadState()).toEqual({});
    expect(JSON.stringify(store.load())).not.toContain("do-not-import");
    expect(() => store.import(path)).toThrow();
});
test("write errors are not acknowledged", () => {
    fs.mkdirSync(join(dir, "settings.json"));
    expect(() => store.save(settings)).toThrow();
    expect(fs.readdirSync(dir)).toEqual(["settings.json"]);
});
test.each([
    {zones: [main, main]}, {host: "avr/other"}, {inputs: ["TV"]},
    {zones: [{...main, startupDb: -10}]}, {zones: [{...main, maxDb: -18.3}]},
    {zones: [{...main, input: "CD\rPWON"}]}, {zones: [{...main, zone: "zone2"}]},
])("invalid settings never replace last good state: %j", patch => {
    store.save(settings);
    expect(() => store.save({ version: 1, receivers: [{...receiver, ...patch}] })).toThrow();
    expect(store.load()).toEqual(settings);
});
test("one session per physical receiver host", () => {
    expect(() => validate({version: 1, receivers: [receiver, {...receiver, id:"two"}]})).toThrow();
});
