/**
 * Remembers recently stored pulse IDs so retried pulses (a PulseMonitor resends
 * a pulse until it receives the "pushed" acknowledgement) are stored only once.
 */
export class PulseDeduplicator {
	/** key -> time it was stored (ms). Map preserves insertion order, oldest first. */
	private readonly seen = new Map<string, number>();

	constructor(
		private readonly ttlMs: number = 15 * 60_000,
		private readonly maxEntries: number = 200_000,
	) {}

	private key(monitorId: string, pulseId: string): string {
		return `${monitorId}\u0000${pulseId}`;
	}

	/** Whether this pulse was already stored within the TTL. */
	has(monitorId: string, pulseId: string, now: number = Date.now()): boolean {
		const storedAt = this.seen.get(this.key(monitorId, pulseId));
		return storedAt !== undefined && now - storedAt <= this.ttlMs;
	}

	/** Record a stored pulse. */
	add(monitorId: string, pulseId: string, now: number = Date.now()): void {
		this.prune(now);
		this.seen.set(this.key(monitorId, pulseId), now);
	}

	private prune(now: number): void {
		for (const [key, storedAt] of this.seen) {
			if (now - storedAt <= this.ttlMs && this.seen.size < this.maxEntries) break;
			this.seen.delete(key);
		}
	}

	get size(): number {
		return this.seen.size;
	}

	clear(): void {
		this.seen.clear();
	}
}

export const pulseDeduplicator = new PulseDeduplicator();
