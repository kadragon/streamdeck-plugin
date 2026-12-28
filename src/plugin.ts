import streamDeck from "@elgato/streamdeck";

import { BreakTimer } from "./actions/break-timer";
import { HcAgentStatus } from "./actions/hc-agent-status";
import { NextEvent } from "./actions/next-event";
import { PullRequests } from "./actions/pull-requests";
import { ServiceStatus } from "./actions/service-status";
import { SystemMonitor } from "./actions/system-metrics";
import { WeeklyLimit } from "./actions/weekly-limit";

streamDeck.logger.setLevel("info");

const weeklyLimit = new WeeklyLimit();
const hcAgentStatus = new HcAgentStatus();
const systemMonitor = new SystemMonitor();
const breakTimer = new BreakTimer();
const serviceStatus = new ServiceStatus();
const nextEvent = new NextEvent();
const pullRequests = new PullRequests();
streamDeck.actions.registerAction(weeklyLimit);
streamDeck.actions.registerAction(hcAgentStatus);
streamDeck.actions.registerAction(systemMonitor);
streamDeck.actions.registerAction(breakTimer);
streamDeck.actions.registerAction(serviceStatus);
streamDeck.actions.registerAction(nextEvent);
streamDeck.actions.registerAction(pullRequests);

// Nothing is read while the machine sleeps, so every key is out of date on wake.
streamDeck.system.onSystemDidWakeUp(() => {
	weeklyLimit.refreshAll().catch((err) => streamDeck.logger.error("wake refresh failed", err));
	systemMonitor.refreshAll({ force: "wake" }).catch((err) => streamDeck.logger.error("system monitor wake refresh failed", err));
	breakTimer.refreshAll().catch((err) => streamDeck.logger.error("break timer wake refresh failed", err));
	hcAgentStatus.refreshAll({ force: true }).catch((err) => streamDeck.logger.error("HC status wake refresh failed", err));
	serviceStatus.refreshAfterWake().catch((err) => streamDeck.logger.error("service status wake refresh failed", err));
	nextEvent.refreshAfterWake();
	pullRequests.refreshAfterWake();
});

streamDeck.connect();
