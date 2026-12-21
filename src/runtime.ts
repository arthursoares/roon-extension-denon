import { isDeepStrictEqual } from "node:util";
import type { Controller, ReceiverConfig, Settings } from "./contracts";
import { validate } from "./settings";
import { Storage } from "./storage";
import { startRoon } from "./roon";

export function run(storage: Storage, create: (config: ReceiverConfig) => Controller, bridge = startRoon) {
    let settings = storage.load();
    storage.loadState(); // Reject broken storage before advertising an identity.
    let controllers = settings.receivers.map(create);
    let online = false;
    let stopped = false;
    let roon: ReturnType<typeof startRoon> | undefined;
    function report() {
        return {
            running: !stopped, paired: online,
            receivers: controllers.map(c => ({
                id: c.config.id, transport: c.config.transport,
                zones: c.config.zones.map(({zone}) => {
                    const {status, lastSeen, power, volumeDb, muted, input, capabilities, warning} = c.snapshot(zone);
                    return {zone, status, lastSeen, power, volumeDb, muted, input, capabilities, degraded: !!warning};
                }),
            })),
        };
    }
    function save(value: Settings, dryRun: boolean) {
        const next = validate(value);
        if (dryRun || stopped) return;
        // A live controller owns the zone's pre-activation state. Replacing it
        // on an unrelated settings save would lose the user's restoration guard.
        const previous = controllers;
        const replacement = next.receivers.map(config =>
            previous.find(c => isDeepStrictEqual(c.config, config)) ?? create(config));
        storage.save(next);
        previous.filter(c => !replacement.includes(c)).forEach(c => c.stop());
        settings = next;
        controllers = replacement;
        roon?.refresh();
        if (online) controllers.filter(c => !previous.includes(c)).forEach(c => c.start());
    }
    storage.heartbeat(report());
    roon = bridge({
        controllers: () => controllers,
        settings: () => structuredClone(settings),
        save,
        loadState: () => storage.loadState(),
        saveState: value => storage.saveState(value),
        paired: paired => {
            if (stopped || online === paired) return;
            online = paired;
            controllers.forEach(c => paired ? c.start() : c.stop());
        },
    });
    const heartbeat = setInterval(() => storage.heartbeat(report()), 15_000);
    return {
        report,
        stop() {
            if (stopped) return;
            stopped = true;
            online = false;
            clearInterval(heartbeat);
            controllers.forEach(c => c.stop());
            roon?.stop();
            storage.heartbeat(report());
        },
    };
}
