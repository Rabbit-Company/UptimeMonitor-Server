import { server } from ".";
import { cache } from "./cache";
import { config } from "./config";
import { propagateGroupStatus } from "./group-updater";
import { Logger } from "./logger";
import { NotificationManager } from "./notifications";
import { GRACE_PERIOD, isInGracePeriod, STARTUP_TIME } from "./times";
import type { DowntimeInfo, MissingPulseDetectorOptions, Monitor, MonitorState, NotificationsConfig } from "./types";

export class MissingPulseDetector {
	private readonly checkInterval: number;
	private intervalId?: NodeJS.Timeout;
	private readonly monitorStates = new Map<string, MonitorState>();
	private readonly notificationManager: NotificationManager;
	private readonly lastPulseTime = new Map<string, Date>();
	/** Abort controllers for pending deferred notifications (one per monitor) */
	private readonly pendingAbortControllers = new Map<string, AbortController>();

	constructor(options: MissingPulseDetectorOptions = {}) {
		this.checkInterval = options.checkInterval || 5000;
		this.notificationManager = new NotificationManager(config.notifications || { channels: {} });
	}

	/**
	 * Start the missing pulse detection
	 */
	start(): void {
		if (this.isRunning()) {
			Logger.warn("Missing pulse detector already running");
			return;
		}

		Logger.info("Starting missing pulse detector", {
			checkInterval: this.checkInterval,
			monitorCount: cache.getAllMonitors().length,
		});

		this.detectMissingPulses();

		this.intervalId = setInterval(() => {
			this.detectMissingPulses();
		}, this.checkInterval);
	}

	/**
	 * Stop the missing pulse detection
	 */
	stop(): void {
		if (!this.isRunning()) return;

		clearInterval(this.intervalId);
		this.intervalId = undefined;

		for (const controller of this.pendingAbortControllers.values()) {
			controller.abort();
		}
		this.pendingAbortControllers.clear();

		Logger.info("Stopped missing pulse detector");
	}

	/**
	 * Check if the detector is currently running
	 */
	private isRunning(): boolean {
		return !!this.intervalId;
	}

	/**
	 * Check all monitors for missing pulses.
	 * Monitors are processed in dependency-level order so that upstream
	 * entities (level 0) are evaluated before downstream ones.
	 *
	 * Two-phase approach:
	 * Phase 1: Check all monitors sequentially by level, update statuses,
	 *          send notifications immediately for monitors without dependencies.
	 * Phase 2: For monitors with dependencies whose deps weren't already down,
	 *          wait a short delay then recheck before sending notifications.
	 */
	private async detectMissingPulses(): Promise<void> {
		const now = Date.now();
		const monitors = cache.getMonitorsByDependencyLevel();

		const pendingNotifications: Array<{
			monitor: Monitor;
			state: MonitorState;
			downtimeInfo: DowntimeInfo;
			type: "down" | "still-down";
			abortSignal: AbortSignal;
		}> = [];

		// Phase 1: Process monitors in dependency order (level 0 first)
		for (const monitor of monitors) {
			try {
				await this.checkMonitor(monitor, now, pendingNotifications);
			} catch (error) {
				Logger.error("Error checking monitor for missing pulses", {
					monitorId: monitor.id,
					error: error instanceof Error ? error.message : "Unknown error",
				});
			}
		}

		// Phase 2: Process pending notifications after delay (fire and forget)
		if (pendingNotifications.length > 0) {
			this.processPendingNotifications(pendingNotifications);
		}
	}

	/**
	 * Check a single monitor for missing pulses with dependency awareness.
	 * Status updates happen immediately; notifications may be deferred.
	 */
	private async checkMonitor(
		monitor: Monitor,
		now: number,
		pendingNotifications: Array<{
			monitor: Monitor;
			state: MonitorState;
			downtimeInfo: DowntimeInfo;
			type: "down" | "still-down";
			abortSignal: AbortSignal;
		}>,
	): Promise<void> {
		const status = cache.getStatus(monitor.id);
		const trackedPulseTime = this.lastPulseTime.get(monitor.id);

		let lastCheck: number | undefined;
		if (trackedPulseTime && status?.lastCheck) {
			lastCheck = Math.max(trackedPulseTime.getTime(), status.lastCheck.getTime());
		} else if (trackedPulseTime) {
			lastCheck = trackedPulseTime.getTime();
		} else if (status?.lastCheck) {
			lastCheck = status.lastCheck.getTime();
		}

		if (!lastCheck) {
			this.handleNeverPulsedMonitor(monitor, now);
			return;
		}

		const timeSinceLastCheck = now - lastCheck;
		const maxAllowedInterval = this.getMaxAllowedInterval(monitor);

		if (timeSinceLastCheck > maxAllowedInterval) {
			await this.handleMissingPulse(monitor, timeSinceLastCheck, now, pendingNotifications);
		} else {
			this.handleMonitorUp(monitor.id);
		}
	}

	/**
	 * Handle monitors that have never received a pulse
	 */
	private handleNeverPulsedMonitor(monitor: Monitor, now: number): void {
		const timeSinceStartup = now - STARTUP_TIME;
		const maxAllowedInterval = this.getMaxAllowedInterval(monitor);

		// Only log after grace period + one full interval
		if (timeSinceStartup > GRACE_PERIOD + maxAllowedInterval) {
			Logger.silly("Monitor has never received a pulse", {
				monitorId: monitor.id,
				monitorName: monitor.name,
				timeSinceStartup: Math.round(timeSinceStartup / 1000) + "s",
				gracePeriod: GRACE_PERIOD / 1000 + "s",
			});
		}
	}

	/**
	 * Get the maximum allowed interval for a monitor
	 */
	private getMaxAllowedInterval(monitor: Monitor): number {
		return monitor.interval * 1000;
	}

	/**
	 * Handle when a monitor is detected as up
	 */
	private handleMonitorUp(monitorId: string): void {
		const state = this.getMonitorState(monitorId);
		if (state.missedCount > 0) {
			this.clearMonitorState(monitorId);
		}
	}

	/**
	 * Handle a detected missing pulse with dependency-aware notification suppression.
	 * Status is always updated immediately. Notifications for monitors with dependencies
	 * may be deferred for a short period to handle race conditions.
	 */
	private async handleMissingPulse(
		monitor: Monitor,
		timeSinceLastCheck: number,
		now: number,
		pendingNotifications: Array<{
			monitor: Monitor;
			state: MonitorState;
			downtimeInfo: DowntimeInfo;
			type: "down" | "still-down";
			abortSignal: AbortSignal;
		}>,
	): Promise<void> {
		const state = this.incrementMissedCount(monitor.id);
		const expectedInterval = monitor.interval * 1000;
		const missedIntervals = Math.floor(timeSinceLastCheck / expectedInterval);

		this.logMissingPulse(monitor, timeSinceLastCheck, expectedInterval, missedIntervals, state.missedCount);

		if (isInGracePeriod()) {
			Logger.info("Skipping status change during grace period", {
				monitorId: monitor.id,
				monitorName: monitor.name,
			});
			return;
		}

		if (state.missedCount > monitor.maxRetries) {
			const mState = this.incrementDownCount(monitor.id);
			const isFirstDown = mState.consecutiveDownCount === 1;

			if (isFirstDown || !mState.downStartTime) {
				this.initializeDowntime(monitor, now);
			}

			cache.setMonitorDown(monitor.id);
			propagateGroupStatus(monitor.id);

			if (this.shouldSendNotification(monitor, mState)) {
				const downtimeInfo = this.getDowntimeInfo(monitor.id, now);
				const hasDeps = cache.hasDependencies(monitor.id);
				const notificationType: "down" | "still-down" = mState.consecutiveDownCount === 1 ? "down" : "still-down";

				if (cache.isUnderActiveMaintenance(monitor.id)) {
					// Suppress immediately
					mState.notificationSuppressed = true;
					mState.lastNotificationCount = mState.consecutiveDownCount;

					Logger.info("Notification suppressed (active maintenance)", {
						monitorId: monitor.id,
						monitorName: monitor.name,
						maintenanceId: cache.isUnderActiveMaintenance(monitor.id),
						notificationType,
					});
				} else if (cache.isUnderActiveIncident(monitor.id)) {
					// Suppress immediately
					mState.notificationSuppressed = true;
					mState.lastNotificationCount = mState.consecutiveDownCount;

					Logger.info("Monitor notification suppressed (active incident)", {
						monitorId: monitor.id,
						monitorName: monitor.name,
						incidentId: cache.isUnderActiveIncident(monitor.id),
						notificationType,
					});
				} else if (hasDeps) {
					const downDep = cache.isAnyDependencyDown(monitor.id);
					if (downDep) {
						// Suppress immediately
						mState.notificationSuppressed = true;
						mState.lastNotificationCount = mState.consecutiveDownCount;

						Logger.info("Notification suppressed (dependency already down)", {
							monitorId: monitor.id,
							monitorName: monitor.name,
							suppressedBy: downDep,
							notificationType,
						});
					} else {
						// Queue for delayed recheck
						// Cancel any existing pending notification for this monitor
						this.pendingAbortControllers.get(monitor.id)?.abort();
						const abortController = new AbortController();
						this.pendingAbortControllers.set(monitor.id, abortController);

						mState.lastNotificationCount = mState.consecutiveDownCount;
						// Nothing has been sent yet - a recovery during the delay must stay silent too
						if (notificationType === "down") mState.notificationSuppressed = true;

						pendingNotifications.push({
							monitor,
							state: mState,
							downtimeInfo,
							type: notificationType,
							abortSignal: abortController.signal,
						});
					}
				} else {
					// No dependencies - send immediately (fire and forget)
					mState.notificationSuppressed = false;
					if (notificationType === "down") {
						this.notifyMonitorDown(monitor, downtimeInfo.actualDowntime);
					} else {
						this.notifyMonitorStillDown(monitor, mState.consecutiveDownCount, downtimeInfo.actualDowntime);
					}
					mState.lastNotificationCount = mState.consecutiveDownCount;
				}
			}
		}
	}

	/**
	 * After a delay, recheck dependencies for pending notifications.
	 * If a dependency went down during the delay, suppress the notification.
	 * If the monitor recovered during the delay (abortSignal.aborted), skip it.
	 * This handles the race condition where a downstream monitor detects
	 * failure before its upstream dependency.
	 */
	private async processPendingNotifications(
		pendingNotifications: Array<{
			monitor: Monitor;
			state: MonitorState;
			downtimeInfo: DowntimeInfo;
			type: "down" | "still-down";
			abortSignal: AbortSignal;
		}>,
	): Promise<void> {
		const delay = Math.max(Math.floor(((pendingNotifications?.[0]?.monitor?.interval || 30) / 2) * 1000), 5000);
		await new Promise((resolve) => setTimeout(resolve, delay));

		for (const pending of pendingNotifications) {
			const { monitor, state, downtimeInfo, type, abortSignal } = pending;

			this.pendingAbortControllers.delete(monitor.id);

			if (abortSignal.aborted) {
				Logger.debug("Pending notification cancelled (monitor recovered during delay)", {
					monitorId: monitor.id,
					monitorName: monitor.name,
					notificationType: type,
				});
				continue;
			}

			if (cache.isUnderActiveMaintenance(monitor.id)) {
				state.notificationSuppressed = true;
				Logger.info("Notification suppressed after delay (active maintenance)", {
					monitorId: monitor.id,
					monitorName: monitor.name,
					maintenanceId: cache.isUnderActiveMaintenance(monitor.id),
					notificationType: type,
					delayMs: delay,
				});
			} else if (cache.isUnderActiveIncident(monitor.id)) {
				state.notificationSuppressed = true;
				Logger.info("Notification suppressed after delay (active incident)", {
					monitorId: monitor.id,
					monitorName: monitor.name,
					incidentId: cache.isUnderActiveIncident(monitor.id),
					notificationType: type,
					delayMs: delay,
				});
			} else if (cache.isAnyDependencyDown(monitor.id)) {
				state.notificationSuppressed = true;
				Logger.info("Notification suppressed after delay (dependency now down)", {
					monitorId: monitor.id,
					monitorName: monitor.name,
					suppressedBy: cache.isAnyDependencyDown(monitor.id),
					notificationType: type,
					delayMs: delay,
				});
			} else {
				state.notificationSuppressed = false;
				if (type === "down") {
					await this.notifyMonitorDown(monitor, downtimeInfo.actualDowntime);
				} else {
					await this.notifyMonitorStillDown(monitor, state.consecutiveDownCount, downtimeInfo.actualDowntime);
				}
				state.lastNotificationCount = state.consecutiveDownCount;
			}
		}
	}

	/**
	 * Log missing pulse detection
	 */
	private logMissingPulse(monitor: Monitor, timeSinceLastCheck: number, expectedInterval: number, missedIntervals: number, missedCount: number): void {
		Logger.warn("Missing pulse detected", {
			monitorId: monitor.id,
			monitorName: monitor.name,
			timeSinceLastCheck: Math.round(timeSinceLastCheck / 1000) + "s",
			expectedInterval: expectedInterval / 1000 + "s",
			missedIntervals,
			consecutiveMisses: missedCount,
			maxRetries: monitor.maxRetries,
			inGracePeriod: isInGracePeriod(),
		});
	}

	/**
	 * Initialize downtime tracking for a monitor
	 */
	private initializeDowntime(monitor: Monitor, now: number): void {
		const status = cache.getStatus(monitor.id);
		const trackedPulseTime = this.lastPulseTime.get(monitor.id);

		// Use the most recent pulse time from either source
		let lastSuccessfulPulse = now;
		if (trackedPulseTime && status?.lastCheck) {
			lastSuccessfulPulse = Math.max(trackedPulseTime.getTime(), status.lastCheck.getTime());
		} else if (trackedPulseTime) {
			lastSuccessfulPulse = trackedPulseTime.getTime();
		} else if (status?.lastCheck) {
			lastSuccessfulPulse = status.lastCheck.getTime();
		}

		const downStartTime = lastSuccessfulPulse + this.getMaxAllowedInterval(monitor);

		const state = this.getMonitorState(monitor.id);
		state.downStartTime = downStartTime;

		Logger.error("Monitor marked as down due to missing pulses", {
			monitorId: monitor.id,
			monitorName: monitor.name,
			consecutiveMisses: state.missedCount,
			lastCheckTime: status?.lastCheck,
			trackedPulseTime: trackedPulseTime,
			consecutiveDownCount: state.consecutiveDownCount,
			downStartTime: new Date(downStartTime).toISOString(),
		});
	}

	/**
	 * Get downtime information for a monitor
	 */
	private getDowntimeInfo(monitorId: string, now: number): DowntimeInfo {
		const state = this.getMonitorState(monitorId);
		const downStartTime = state.downStartTime || now;
		return {
			downStartTime,
			actualDowntime: now - downStartTime,
		};
	}

	/**
	 * Determine if a notification should be sent
	 */
	private shouldSendNotification(monitor: Monitor, state: MonitorState): boolean {
		// First notification (monitor just went down)
		if (state.consecutiveDownCount === 1) return true;

		// Resend notifications disabled
		if (monitor.resendNotification === 0) return false;

		// Check if enough consecutive down checks have passed
		const downsSinceLastNotification = state.consecutiveDownCount - state.lastNotificationCount;
		return downsSinceLastNotification >= monitor.resendNotification;
	}

	/**
	 * Send notification about monitor being down
	 */
	private async notifyMonitorDown(monitor: Monitor, downtime: number): Promise<void> {
		Logger.error("MONITOR DOWN", {
			monitorId: monitor.id,
			monitorName: monitor.name,
			downtime: Math.round(downtime / 1000) + "s",
		});

		if (this.hasNotificationChannels(monitor)) {
			this.notificationManager.sendNotification(monitor.notificationChannels!, {
				type: "down",
				monitorId: monitor.id,
				monitorName: monitor.name,
				downtime,
				timestamp: new Date(),
				sourceType: "monitor",
			});
		}

		const slugs = cache.getStatusPageSlugsByItem(monitor.id);
		slugs.forEach((slug) => {
			server.publish(
				`slug-${slug}`,
				JSON.stringify({
					action: "monitor-down",
					data: { slug, monitorId: monitor.id, downtime },
					timestamp: new Date().toISOString(),
				}),
			);
		});
	}

	/**
	 * Send notification about monitor still being down
	 */
	private async notifyMonitorStillDown(monitor: Monitor, consecutiveDownCount: number, actualDowntime: number): Promise<void> {
		Logger.error("MONITOR STILL DOWN", {
			monitorId: monitor.id,
			monitorName: monitor.name,
			consecutiveDownCount,
			actualDowntime: Math.round(actualDowntime / 1000) + "s",
		});

		if (this.hasNotificationChannels(monitor)) {
			this.notificationManager.sendNotification(monitor.notificationChannels!, {
				type: "still-down",
				monitorId: monitor.id,
				monitorName: monitor.name,
				consecutiveDownCount,
				downtime: actualDowntime,
				timestamp: new Date(),
				sourceType: "monitor",
			});
		}

		const slugs = cache.getStatusPageSlugsByItem(monitor.id);
		slugs.forEach((slug) => {
			server.publish(
				`slug-${slug}`,
				JSON.stringify({
					action: "monitor-still-down",
					data: { slug, monitorId: monitor.id, consecutiveDownCount, downtime: actualDowntime },
					timestamp: new Date().toISOString(),
				}),
			);
		});
	}

	/**
	 * Check if monitor has notification channels configured
	 */
	private hasNotificationChannels(monitor: Monitor): boolean {
		return !!(monitor.notificationChannels && monitor.notificationChannels.length > 0);
	}

	/**
	 * Get or create monitor state
	 */
	private getMonitorState(monitorId: string): MonitorState {
		if (!this.monitorStates.has(monitorId)) {
			this.monitorStates.set(monitorId, {
				missedCount: 0,
				consecutiveDownCount: 0,
				lastNotificationCount: 0,
			});
		}
		return this.monitorStates.get(monitorId)!;
	}

	/**
	 * Increment missed pulse count
	 */
	private incrementMissedCount(monitorId: string): MonitorState {
		const state = this.getMonitorState(monitorId);
		state.missedCount++;
		return state;
	}

	/**
	 * Increment consecutive down count
	 */
	private incrementDownCount(monitorId: string): MonitorState {
		const state = this.getMonitorState(monitorId);
		state.consecutiveDownCount++;
		return state;
	}

	/**
	 * Clear monitor state
	 */
	private clearMonitorState(monitorId: string): void {
		this.monitorStates.delete(monitorId);
	}

	/**
	 * Get current status of missing pulse detection
	 */
	getStatus(): {
		running: boolean;
		checkInterval: number;
		monitorsWithMissingPulses: Array<{
			monitorId: string;
			monitorName: string;
			missedCount: number;
			maxRetries: number;
			consecutiveDownCount: number;
			resendNotification: number;
			actualDowntime?: number;
		}>;
	} {
		const now = Date.now();
		const monitorsWithMissingPulses = [];

		for (const [monitorId, state] of this.monitorStates.entries()) {
			if (state.missedCount === 0) continue;

			const monitor = cache.getMonitor(monitorId);
			if (!monitor) continue;

			const actualDowntime = state.downStartTime ? now - state.downStartTime : undefined;

			monitorsWithMissingPulses.push({
				monitorId,
				monitorName: monitor.name,
				missedCount: state.missedCount,
				maxRetries: monitor.maxRetries,
				consecutiveDownCount: state.consecutiveDownCount,
				resendNotification: monitor.resendNotification,
				actualDowntime,
			});
		}

		return {
			running: this.isRunning(),
			checkInterval: this.checkInterval,
			monitorsWithMissingPulses,
		};
	}

	/**
	 * Record pulse time for a monitor
	 * Called when a pulse is received to track the most recent pulse time
	 */
	recordPulse(monitorId: string, timestamp: Date): void {
		const previous = this.lastPulseTime.get(monitorId);
		if (previous && previous.getTime() >= timestamp.getTime()) return;
		this.lastPulseTime.set(monitorId, timestamp);
	}

	/**
	 * Reset missed pulse count for a specific monitor
	 * Called when a pulse is received
	 */
	resetMonitor(monitorId: string): void {
		this.pendingAbortControllers.get(monitorId)?.abort();
		this.pendingAbortControllers.delete(monitorId);

		const state = this.monitorStates.get(monitorId);
		if (!state || state.consecutiveDownCount === 0) {
			this.clearMonitorState(monitorId);
			return;
		}

		const monitor = cache.getMonitor(monitorId);
		if (!monitor) {
			this.clearMonitorState(monitorId);
			return;
		}

		const now = Date.now();
		const totalDowntime = this.calculateTotalDowntime(monitor, state, now);

		Logger.info("Monitor recovered", {
			monitorId,
			previousConsecutiveDownCount: state.consecutiveDownCount,
			totalDowntime: Math.round(totalDowntime / 1000) + "s",
		});

		if (this.hasNotificationChannels(monitor)) {
			if (state.notificationSuppressed) {
				Logger.info("Recovery notification suppressed (down notification was suppressed)", {
					monitorId,
					monitorName: monitor.name,
					previousConsecutiveDownCount: state.consecutiveDownCount,
					totalDowntime: Math.round(totalDowntime / 1000) + "s",
				});
			} else {
				this.notificationManager.sendNotification(monitor.notificationChannels!, {
					type: "recovered",
					monitorId,
					monitorName: monitor.name,
					previousConsecutiveDownCount: state.consecutiveDownCount,
					downtime: totalDowntime,
					timestamp: new Date(),
					sourceType: "monitor",
				});
			}
		}

		const slugs = cache.getStatusPageSlugsByItem(monitorId);
		slugs.forEach((slug) => {
			server.publish(
				`slug-${slug}`,
				JSON.stringify({
					action: "monitor-recovered",
					data: { slug, monitorId, previousConsecutiveDownCount: state.consecutiveDownCount, downtime: totalDowntime },
					timestamp: new Date().toISOString(),
				}),
			);
		});

		this.clearMonitorState(monitorId);
	}

	/**
	 * Calculate total downtime for a monitor
	 */
	private calculateTotalDowntime(monitor: Monitor, state: MonitorState, now: number): number {
		if (state.downStartTime) {
			return now - state.downStartTime;
		}
		// Fallback to estimated downtime
		return state.consecutiveDownCount * monitor.interval * 1000;
	}

	/**
	 * Update notification configuration
	 */
	updateNotificationConfig(notificationConfig: NotificationsConfig): void {
		this.notificationManager.updateConfig(notificationConfig);
	}
}

// Use the configured interval from config (in seconds), convert to milliseconds
// Default is 5 seconds if not configured
const checkIntervalMs = (config.missingPulseDetector?.interval ? config.missingPulseDetector.interval : 5) * 1000;

export const missingPulseDetector = new MissingPulseDetector({ checkInterval: checkIntervalMs });
