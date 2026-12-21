import { createSocket } from "node:dgram";

// Only report the sender. Never follow a LOCATION URL or change settings from SSDP.
export function candidate(packet: string, host: string) {
    if (!/^HTTP\/1\.[01] 200\b/.test(packet)) return;
    const identity = packet.split(/\r?\n/).filter(h => /^(server|usn|st):/i.test(h)).join(" ");
    const brand = /denon|marantz/i.exec(identity);
    if (brand) return {host, brand: brand[0].toLowerCase()};
}

export async function discover() {
    const socket = createSocket("udp4");
    const results = new Map<string, NonNullable<ReturnType<typeof candidate>>>();
    const request = [
        "M-SEARCH * HTTP/1.1", "HOST: 239.255.255.250:1900", 'MAN: "ssdp:discover"',
        "MX: 2", "ST: urn:schemas-upnp-org:device:MediaRenderer:1", "", "",
    ].join("\r\n");
    let timer: NodeJS.Timeout | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            socket.once("error", reject);
            socket.on("message", (packet, sender) => {
                const match = candidate(packet.toString("ascii"), sender.address);
                if (match) results.set(sender.address, match);
            });
            timer = setTimeout(resolve, 3000);
            socket.send(request, 1900, "239.255.255.250", error => { if (error) reject(error); });
        });
        return [...results.values()];
    } finally {
        clearTimeout(timer);
        socket.close();
    }
}
