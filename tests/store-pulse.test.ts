import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { cache } from "../src/cache";
import { storePulse } from "../src/clickhouse";
import { missingPulseDetector } from "../src/missing-pulse-detector";
import { STARTUP_TIME } from "../src/times";
import { fakeServer } from "./helpers/fakes";
import { restoreConfig } from "./helpers/config";
import { resetState, setStatus, settle } from "./helpers/status";

/** A moment well past the startup grace period. */
const NOW = STARTUP_TIME + 10 * 60_000;
const SECOND = 1000;

const detector = missingPulseDetector as any;

function ago(seconds: number): Date {
	return new Date(Date.now() - seconds * SECOND);
}

function recovered(monitorId: string) {
	return fakeServer.byAction("monitor-recovered").filter((p) => p.message.data.monitorId === monitorId);
}

/** Put "api" (interval 30s) into a down state, as the detector would after missed pulses. */
async function markApiDown(lastPulseSecondsAgo: number): Promise<void> {
	setStatus("api", "up", { lastCheck: ago(lastPulseSecondsAgo) });
	await detector.detectMissingPulses();
	expect(cache.getStatus("api")?.status).toBe("down");
	fakeServer.reset();
}

beforeEach(() => {
	restoreConfig();
	resetState();
	detector.monitorStates.clear();
	detector.lastPulseTime.clear();
	setSystemTime(new Date(NOW));
});

afterEach(async () => {
	setSystemTime();
	await settle();
	detector.monitorStates.clear();
	detector.lastPulseTime.clear();
	restoreConfig();
	resetState();
});

describe("storePulse", () => {
	test("a fresh pulse recovers a down monitor", async () => {
		await markApiDown(90);

		await storePulse("api", 10, ago(2));

		expect(cache.getStatus("api")?.status).toBe("up");
		expect(
			recovered("api")
				.map((e) => e.channel)
				.sort(),
		).toEqual(["slug-main", "slug-private"]);
	});

	test("a late pulse older than the interval does not recover a down monitor", async () => {
		await markApiDown(120);

		// Replayed backlog pulse, ~100s old, for a 30s-interval monitor
		await storePulse("api", 10, ago(100));

		expect(cache.getStatus("api")?.status).toBe("down");
		expect(recovered("api")).toEqual([]);
		expect(detector.getStatus().monitorsWithMissingPulses).toEqual([expect.objectContaining({ monitorId: "api", consecutiveDownCount: 1 })]);
	});

	test("a pulse older than the last known check does not move the status backwards", async () => {
		const latest = ago(5);
		setStatus("api", "up", { lastCheck: latest });

		await storePulse("api", 10, ago(20));

		expect(cache.getStatus("api")?.lastCheck).toEqual(latest);
		expect(fakeServer.byAction("pulse")).toEqual([]);
	});

	test("the detector's tracked pulse time never moves backwards", () => {
		const newer = ago(5);
		missingPulseDetector.recordPulse("api", newer);
		missingPulseDetector.recordPulse("api", ago(60));
		expect(detector.lastPulseTime.get("api")).toEqual(newer);
	});
});
