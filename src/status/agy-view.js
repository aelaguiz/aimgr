import { projectGeminiReading } from "../pool/console-balance.js";
import { projectGeminiCredit } from "../pool/gemini-credit.js";
import { GEMINI_API_PROVIDER } from "../core/constants.js";
import { agyKeyAccountHome, isAgyLabel, listAgyConnections, readAgyConnection, validateAgyLabel } from "../credentials/agy-local.js";
import { checkAgyNativeRouteConfiguration } from "../network/agy-native-route.js";
import { agyBundleStore, hasAgyRuntime, supportsAgyPlatform } from "../privacy/agy-artifacts.js";
import { parseAgyObservation, readAgyUsageCache } from "./agy-observation.js";

export const AGY_STATUS_STALE_MS = 5 * 60 * 1000;

export const AGY_GRANT_STATE_TEXT = Object.freeze({
  ready: "local grant present",
  "needs-sign-in": "sign-in required",
  "not-enrolled": "not enrolled here",
  "invalid-state": "invalid local state",
  unknown: "unknown",
});

const availabilityStates = new Set([
  ...Object.keys(AGY_GRANT_STATE_TEXT),
  // Releases before November 30, 2026 reported in-use while a session ran.
  "in-use", "limited", "unsupported", "runtime-missing", "route-error",
]);

function grantAvailability(status, runtime) {
  if (status === "unknown") return status;
  return runtime === "unsupported" ? "unsupported" : status;
}

function readConnectionAvailability(connection, { config, platform, runtime, runtimeInstalled, checkRoute }) {
  const { label, status, profileRef } = connection;
  const availability = grantAvailability(status, runtime);
  if (availability !== "ready") return { availability };
  if (!runtimeInstalled) return { availability: "runtime-missing" };
  try {
    const routed = checkRoute({ config, label, profileRef, platform });
    return { availability, ...(routed ? { route: "unverified" } : {}) };
  } catch {
    return { availability: "route-error" };
  }
}

export function readLocalAgyStatus(homeDir, {
  config,
  label,
  platform = process.platform,
  arch = process.arch,
  runtimeRoot,
  bundleStore = agyBundleStore({ homeDir }),
  checkRoute = checkAgyNativeRouteConfiguration,
} = {}) {
  if (label !== undefined) validateAgyLabel(label);
  const supported = supportsAgyPlatform(platform, arch);
  const localRuntime = supported
    ? { runtime: "supported", runtimeInstalled: hasAgyRuntime({ runtimeRoot, platform, store: bundleStore }) }
    : { runtime: "unsupported" };
  let localConnections;
  try {
    localConnections = label === undefined ? listAgyConnections(homeDir) : [readAgyConnection(homeDir, label)];
  } catch {
    const connections = label === undefined ? [] : [{ label, status: "unknown", availability: "unknown" }];
    return { ...localRuntime, localState: "unavailable", connections };
  }
  const connections = localConnections.filter(connection => connection.kind !== "api-key").map((connection) => {
    const { label, status, accountHome } = connection;
    const readiness = readConnectionAvailability(connection, { ...localRuntime, config, platform, checkRoute });
    const cache = accountHome ? readAgyUsageCache(accountHome) : null;
    return { label, status, ...readiness, ...(cache?.observation ? { observation: cache.observation } : {}),
      ...(cache?.historyFailed ? { historyFailed: true } : {}) };
  });
  return { ...localRuntime, localState: "available", connections };
}

export function includeAgyRoster(status, roster) {
  const connections = new Map(status.connections.map((connection) => [connection.label, connection]));
  for (const { label } of roster) {
    if (!connections.has(label)) {
      const grantStatus = status.localState === "available" ? "not-enrolled" : "unknown";
      connections.set(label, { label, status: grantStatus, availability: grantAvailability(grantStatus, status.runtime) });
    }
  }
  return { ...status, connections: [...connections.values()].sort((a, b) => a.label.localeCompare(b.label)) };
}

export function geminiKeyAvailability(reading, credit) {
  return (credit && credit.state !== "ok") || (reading && reading.monthSpent >= reading.tierCap) ? "limited" : "ready";
}

export function geminiKeyRoom(reading) {
  return reading ? 100 * (1 - reading.monthSpent / reading.tierCap) : null;
}

export function includeAgyKeys(status, records, homeDir, label) {
  const connections = new Map(status.connections.map(connection => [connection.label, connection]));
  for (const record of records) {
    if (record.provider !== GEMINI_API_PROVIDER || (label !== undefined && record.label !== label)) continue;
    const accountHome = agyKeyAccountHome(homeDir, record.label);
    const reading = projectGeminiReading(record.reading);
    const credit = projectGeminiCredit(record.credit);
    // A key launches through the same local runtime as a sign-in.
    const machine = status.runtime === "unsupported" ? "unsupported"
      : status.runtimeInstalled === false ? "runtime-missing" : null;
    connections.set(record.label, {
      label: record.label, kind: "api-key", provider: GEMINI_API_PROVIDER, status: "ready",
      availability: machine ?? geminiKeyAvailability(reading, credit),
      room: geminiKeyRoom(reading), accountHome, reading, ...(credit ? { credit } : {}),
    });
  }
  return { ...status, connections: [...connections.values()].sort((a, b) => a.label.localeCompare(b.label)) };
}

export function parseAgyStatusReport(report) {
  if (!["supported", "unsupported"].includes(report?.runtime)
      || !["available", "unavailable"].includes(report.localState)
      || !Array.isArray(report.connections)) return null;
  const { runtime, runtimeInstalled, localState } = report;
  if (runtimeInstalled !== undefined && (runtime !== "supported" || typeof runtimeInstalled !== "boolean")) return null;
  const labels = new Set();
  const connections = [];
  for (const connection of report.connections) {
    const { label, status, availability, route } = connection ?? {};
    if (connection?.kind === "api-key") {
      if (!isAgyLabel(label) || labels.has(label) || connection.provider !== GEMINI_API_PROVIDER
        || status !== "ready" || !["ready", "limited", "runtime-missing", "unsupported"].includes(availability)) return null;
      const reading = projectGeminiReading(connection.reading);
      const credit = projectGeminiCredit(connection.credit);
      labels.add(label);
      connections.push({ label, kind: "api-key", provider: GEMINI_API_PROVIDER, status, availability,
        room: geminiKeyRoom(reading), reading, ...(credit ? { credit } : {}) });
      continue;
    }
    if (!isAgyLabel(label) || labels.has(label) || typeof status !== "string" || !Object.hasOwn(AGY_GRANT_STATE_TEXT, status)
        || ((status === "unknown") !== (localState === "unavailable"))) return null;
    if (availability !== undefined && (!availabilityStates.has(availability)
      || (status === "unknown" && availability !== "unknown")
      || (runtime === "unsupported" && status !== "unknown" && availability !== "unsupported"))) return null;
    if (route !== undefined && route !== "unverified") return null;
    const observation = status === "ready" ? parseAgyObservation(connection.observation) : null;
    labels.add(label);
    connections.push({ label, status,
      ...(availability === undefined ? {} : { availability }),
      ...(route === undefined ? {} : { route }),
      ...(status === "ready" && connection.historyFailed === true ? { historyFailed: true } : {}),
      ...(observation ? { observation } : {}),
    });
  }
  return { runtime, ...(runtimeInstalled === undefined ? {} : { runtimeInstalled }), localState, connections };
}
