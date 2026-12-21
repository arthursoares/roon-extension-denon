export class QueueFullError extends Error {
    constructor(limit: number) {
        super(`command queue is full (${limit} pending)`);
        this.name = "QueueFullError";
    }
}

interface Waiter<R> {
    resolve: (value: R) => void;
    reject: (reason: unknown) => void;
}

interface Entry<P, R> {
    payload: P;
    waiters: Waiter<R>[];
}

/**
 * Strictly serial, bounded FIFO queue. Only the newest *pending* entry (the
 * tail) can absorb an incoming payload via `merge`, which keeps command order
 * intact. The entry that is already running is never modified.
 */
export class CommandQueue<P, R = void> {
    private pending: Entry<P, R>[] = [];
    private running = false;
    private scheduled = false;
    private closed: Error | undefined;

    constructor(
        private readonly run: (payload: P) => Promise<R>,
        private readonly limit = 64,
        private readonly merge?: (tail: P, incoming: P) => P | undefined,
    ) {}

    get size(): number {
        return this.pending.length + (this.running ? 1 : 0);
    }

    push(payload: P): Promise<R> {
        if (this.closed) return Promise.reject(this.closed);
        return new Promise<R>((resolve, reject) => {
            const waiter = { resolve, reject };
            const tail = this.pending[this.pending.length - 1];
            if (tail && this.merge) {
                const merged = this.merge(tail.payload, payload);
                if (merged !== undefined) {
                    tail.payload = merged;
                    tail.waiters.push(waiter);
                    return;
                }
            }
            if (this.pending.length >= this.limit) {
                reject(new QueueFullError(this.limit));
                return;
            }
            this.pending.push({ payload, waiters: [waiter] });
            this.schedule();
        });
    }

    /** Reject everything that has not started and refuse new work. */
    close(reason: Error): void {
        if (this.closed) return;
        this.closed = reason;
        const dropped = this.pending;
        this.pending = [];
        for (const entry of dropped) {
            for (const w of entry.waiters) w.reject(reason);
        }
    }

    // Starting on a microtask lets a synchronous burst of pushes merge.
    private schedule(): void {
        if (this.scheduled || this.running) return;
        this.scheduled = true;
        queueMicrotask(() => {
            this.scheduled = false;
            void this.pump();
        });
    }

    private async pump(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            while (!this.closed && this.pending.length > 0) {
                const entry = this.pending.shift()!;
                try {
                    const result = await this.run(entry.payload);
                    for (const w of entry.waiters) w.resolve(result);
                } catch (err) {
                    for (const w of entry.waiters) w.reject(err);
                }
            }
        } finally {
            this.running = false;
        }
    }
}
