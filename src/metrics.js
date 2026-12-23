export const STATS_VERSION = 1;
export const PLUGIN_VERSION = "1.1.0";

export function emptyTokens() {
  return {
    input: 0,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  };
}

export function emptyStats() {
  return {
    version: STATS_VERSION,
    switches: 0,
    chainAdvances: 0,
    restores: 0,
    restoreFailures: 0,
    restoreSkipped: 0,
    failedRequests: 0,
    failoverMs: 0,
    requestsOnFailover: 0,
    stepsOnFailover: 0,
    tokens: emptyTokens(),
    actualCost: 0,
    primaryEquivalentCost: 0,
    deltaCost: 0,
    providerReportedCost: 0,
    unknownCostSteps: 0,
    byErrorType: {},
    byTransition: {},
    byModel: {},
    updatedAt: 0,
  };
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function copyObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? { ...value }
    : {};
}

export function normalizeStats(raw) {
  const base = emptyStats();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;

  for (const key of [
    "version",
    "switches",
    "chainAdvances",
    "restores",
    "restoreFailures",
    "restoreSkipped",
    "failedRequests",
    "failoverMs",
    "requestsOnFailover",
    "stepsOnFailover",
    "actualCost",
    "primaryEquivalentCost",
    "deltaCost",
    "providerReportedCost",
    "unknownCostSteps",
    "updatedAt",
  ]) {
    if (raw[key] !== undefined) base[key] = finiteNumber(raw[key]);
  }
  base.version = STATS_VERSION;

  const tokens = copyObject(raw.tokens);
  base.tokens = {
    input: finiteNumber(tokens.input),
    output: finiteNumber(tokens.output),
    reasoning: finiteNumber(tokens.reasoning),
    cache: {
      read: finiteNumber(tokens.cache?.read),
      write: finiteNumber(tokens.cache?.write),
    },
  };

  base.byErrorType = copyObject(raw.byErrorType);
  base.byTransition = copyObject(raw.byTransition);
  base.byModel = copyObject(raw.byModel);
  for (const [key, value] of Object.entries(base.byModel)) {
    if (!value || typeof value !== "object") {
      delete base.byModel[key];
      continue;
    }
    base.byModel[key] = {
      switches: finiteNumber(value.switches),
      requests: finiteNumber(value.requests),
      steps: finiteNumber(value.steps),
      tokens: (() => {
        const item = copyObject(value.tokens);
        return {
          input: finiteNumber(item.input),
          output: finiteNumber(item.output),
          reasoning: finiteNumber(item.reasoning),
          cacheRead: finiteNumber(item.cacheRead ?? item.cache?.read),
          cacheWrite: finiteNumber(item.cacheWrite ?? item.cache?.write),
        };
      })(),
      actualCost: finiteNumber(value.actualCost),
      primaryEquivalentCost: finiteNumber(value.primaryEquivalentCost),
    };
  }
  return base;
}

export function normalizeUsage(usage) {
  const tokens = copyObject(usage);
  return {
    input: finiteNumber(tokens.input),
    output: finiteNumber(tokens.output),
    reasoning: finiteNumber(tokens.reasoning),
    cache: {
      read: finiteNumber(tokens.cache?.read),
      write: finiteNumber(tokens.cache?.write),
    },
  };
}

export function addTokens(target, usage) {
  const normalized = normalizeUsage(usage);
  target.input += normalized.input;
  target.output += normalized.output;
  target.reasoning += normalized.reasoning;
  target.cache.read += normalized.cache.read;
  target.cache.write += normalized.cache.write;
  return target;
}

export function emptyModelStats() {
  return {
    switches: 0,
    requests: 0,
    steps: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    actualCost: 0,
    primaryEquivalentCost: 0,
  };
}

export function addModelTokens(modelStats, usage) {
  const normalized = normalizeUsage(usage);
  modelStats.tokens.input += normalized.input;
  modelStats.tokens.output += normalized.output;
  modelStats.tokens.reasoning += normalized.reasoning;
  modelStats.tokens.cacheRead += normalized.cache.read;
  modelStats.tokens.cacheWrite += normalized.cache.write;
}

export function emptyEpisode(now = Date.now(), errorType = "unknown") {
  return {
    startedAt: now,
    outcome: "pending",
    errorType,
    switches: 0,
    chainAdvances: 0,
    failedRequests: 0,
    requests: 0,
    steps: 0,
    tokens: emptyTokens(),
    actualCost: 0,
    primaryEquivalentCost: 0,
    deltaCost: 0,
    providerReportedCost: 0,
    unknownCostSteps: 0,
    durationMs: 0,
  };
}

function costTiers(modelInfo) {
  const cost = modelInfo?.cost;
  if (!cost) return [];
  const tiers = Array.isArray(cost) ? cost : [cost];
  return tiers.filter((tier) => tier && typeof tier === "object");
}

function selectCostTier(modelInfo, inputTokens) {
  const tiers = costTiers(modelInfo);
  if (tiers.length === 0) return null;
  const sized = tiers
    .filter((tier) => Number.isFinite(Number(tier.tier?.size)))
    .sort((a, b) => Number(a.tier.size) - Number(b.tier.size));
  if (sized.length > 0) {
    const matched = sized.filter((tier) => inputTokens >= Number(tier.tier.size)).pop();
    if (matched) return matched;
  }
  return tiers[0];
}

/**
 * Estimate USD cost for one usage record using OpenCode's model catalog prices
 * (USD per million tokens). Returns null when the model has no pricing metadata.
 */
export function costForUsage(usage, modelInfo) {
  const normalized = normalizeUsage(usage);
  const tier = selectCostTier(modelInfo, normalized.input + normalized.cache.read);
  if (!tier) return null;

  const input = finiteNumber(tier.input);
  const output = finiteNumber(tier.output);
  const cacheRead = finiteNumber(tier.cache?.read);
  const cacheWrite = finiteNumber(tier.cache?.write);

  const total =
    normalized.input * input +
    (normalized.output + normalized.reasoning) * output +
    normalized.cache.read * cacheRead +
    normalized.cache.write * cacheWrite;
  return total / 1_000_000;
}

export function roundCost(value) {
  if (!Number.isFinite(value)) return 0;
  return Number(value.toFixed(8));
}

export function buildTelemetryEvent({ episode, installId, pluginVersion = PLUGIN_VERSION, createdAt = Date.now() }) {
  return {
    installId,
    pluginVersion,
    event: "failover_episode",
    createdAt,
    outcome: episode.outcome,
    errorType: episode.errorType || "unknown",
    switches: episode.switches,
    chainAdvances: episode.chainAdvances,
    failedRequests: episode.failedRequests,
    durationMs: Math.max(0, Math.round(episode.durationMs)),
    requests: episode.requests,
    steps: episode.steps,
    tokens: {
      input: episode.tokens.input,
      output: episode.tokens.output,
      reasoning: episode.tokens.reasoning,
      cacheRead: episode.tokens.cache.read,
      cacheWrite: episode.tokens.cache.write,
    },
    actualCost: roundCost(episode.actualCost),
    primaryEquivalentCost: roundCost(episode.primaryEquivalentCost),
    deltaCost: roundCost(episode.deltaCost),
    providerReportedCost: roundCost(episode.providerReportedCost),
    unknownCostSteps: episode.unknownCostSteps,
  };
}

export function formatDuration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  if (value < 3_600_000) {
    const minutes = Math.floor(value / 60_000);
    const seconds = Math.floor((value % 60_000) / 1000);
    return `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(value / 3_600_000);
  const minutes = Math.floor((value % 3_600_000) / 60_000);
  return `${hours}h ${minutes}m`;
}

export function formatMoney(value) {
  const number = Number(value) || 0;
  const sign = number < 0 ? "-" : "";
  const absolute = Math.abs(number);
  const digits = absolute > 0 && absolute < 0.01 ? 6 : 4;
  return `${sign}$${absolute.toFixed(digits)}`;
}

export function formatSignedMoney(value) {
  const number = Number(value) || 0;
  if (number > 0) return `+${formatMoney(number)}`;
  return formatMoney(number);
}

export function formatNumber(value) {
  const number = Number(value) || 0;
  return Math.round(number).toLocaleString("en-US");
}

function topEntries(map, limit = 10) {
  return Object.entries(map || {})
    .sort((a, b) => {
      const countA = typeof a[1] === "number" ? a[1] : a[1]?.switches ?? a[1]?.requests ?? 0;
      const countB = typeof b[1] === "number" ? b[1] : b[1]?.switches ?? b[1]?.requests ?? 0;
      return countB - countA || a[0].localeCompare(b[0]);
    })
    .slice(0, limit);
}

export function summarizeStats(statsInput) {
  const stats = normalizeStats(statsInput);
  if (stats.switches === 0 && stats.failedRequests === 0) {
    return "No failover events recorded yet.";
  }

  const lines = [
    "Provider failover statistics (local)",
    "",
    `Switches: ${formatNumber(stats.switches)} (chain advances: ${formatNumber(stats.chainAdvances)})`,
    `Restores: ${formatNumber(stats.restores)} (failed: ${formatNumber(stats.restoreFailures)}, skipped: ${formatNumber(stats.restoreSkipped)})`,
    `Failed requests detected: ${formatNumber(stats.failedRequests)}`,
    `Time on failover models: ${formatDuration(stats.failoverMs)}`,
    `Failover requests: ${formatNumber(stats.requestsOnFailover)} (steps: ${formatNumber(stats.stepsOnFailover)})`,
    `Tokens on failover models: input ${formatNumber(stats.tokens.input)}, output ${formatNumber(stats.tokens.output)}, reasoning ${formatNumber(stats.tokens.reasoning)}, cache read ${formatNumber(stats.tokens.cache.read)}, cache write ${formatNumber(stats.tokens.cache.write)}`,
    "",
    "Cost estimate:",
    `- Actual failover cost: ${formatMoney(stats.actualCost)}`,
    `- Primary-equivalent cost: ${formatMoney(stats.primaryEquivalentCost)}`,
    `- Switching delta: ${formatSignedMoney(stats.deltaCost)} ${stats.deltaCost > 0 ? "(extra cost)" : stats.deltaCost < 0 ? "(savings)" : ""}`.trim(),
    `- Provider-reported cost: ${formatMoney(stats.providerReportedCost)}`,
    `- Steps without pricing metadata: ${formatNumber(stats.unknownCostSteps)}`,
  ];

  const errorEntries = topEntries(stats.byErrorType, 10);
  if (errorEntries.length > 0) {
    lines.push("", "Errors:");
    for (const [type, count] of errorEntries) {
      lines.push(`- ${type}: ${formatNumber(count)}`);
    }
  }

  const transitionEntries = topEntries(stats.byTransition, 10);
  if (transitionEntries.length > 0) {
    lines.push("", "Transitions:");
    for (const [transition, count] of transitionEntries) {
      lines.push(`- ${transition}: ${formatNumber(count)}`);
    }
  }

  const modelEntries = topEntries(stats.byModel, 10);
  if (modelEntries.length > 0) {
    lines.push("", "Failover models:");
    for (const [model, item] of modelEntries) {
      lines.push(
        `- ${model}: switches ${formatNumber(item.switches)}, requests ${formatNumber(item.requests)}, steps ${formatNumber(item.steps)}, cost ${formatMoney(item.actualCost)}`,
      );
    }
  }

  return lines.join("\n");
}
