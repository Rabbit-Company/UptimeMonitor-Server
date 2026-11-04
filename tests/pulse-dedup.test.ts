import { describe, expect, test } from "bun:test";
import { PulseDeduplicator } from "../src/pulse-dedup";

describe("PulseDeduplicator", () => {
	test("recognizes a pulse it has already stored", () => {
		const dedup = new PulseDeduplicator();
		expect(dedup.has("api", "p1", 0)).toBe(false);
		dedup.add("api", "p1", 0);
		expect(dedup.has("api", "p1", 1000)).toBe(true);
	});

	test("keys pulse IDs per monitor", () => {
		const dedup = new PulseDeduplicator();
		dedup.add("api", "p1", 0);
		expect(dedup.has("db", "p1", 0)).toBe(false);
	});

	test("forgets pulses after the TTL", () => {
		const dedup = new PulseDeduplicator(10_000);
		dedup.add("api", "p1", 0);
		expect(dedup.has("api", "p1", 10_001)).toBe(false);

		dedup.add("api", "p2", 20_000);
		expect(dedup.size).toBe(1);
	});

	test("evicts the oldest entries beyond the size limit", () => {
		const dedup = new PulseDeduplicator(60_000, 2);
		dedup.add("api", "p1", 0);
		dedup.add("api", "p2", 1);
		dedup.add("api", "p3", 2);

		expect(dedup.size).toBe(2);
		expect(dedup.has("api", "p1", 3)).toBe(false);
		expect(dedup.has("api", "p3", 3)).toBe(true);
	});
});
