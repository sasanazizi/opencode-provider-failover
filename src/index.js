import {
  PLUGIN_VERSION,
  addModelTokens,
  addTokens,
  buildTelemetryEvent,
  costForUsage,
  emptyEpisode,
  emptyModelStats,
  emptyStats,
  normalizeStats,
  normalizeUsage,
  summarizeStats,
} from "./metrics.js";

const PLUGIN_ID = "provider-failover";
const DEFAULT_DURATION_MS = 60_000;
const MAX_DURATION_MS = 2_147_483_647;
const STATS_STORAGE_KEY = "stats:v1";
const TELEMETRY_QUEUE_KEY = "telemetryQueue:v1";
const TELEMETRY_INSTALL_KEY = "telemetryInstallId:v1";
const MAX_TELEMETRY_QUEUE = 100;
const PROBE_TIMEOUT_MS = 15_000;
const PROBE_PROMPT = "Reply with OK.";
const DEFAULT_TELEMETRY_ENDPOINT =
  "https://opencode-provider-failover-monitor.sasan-azizi-sasan7359.workers.dev/api/events";

const NETWORK_ERROR_PATTERN =
  /APIConnectionError|APITimeoutError|connection (?:closed|reset|refused|aborted|error|timed out)|socket hang up|fetch failed|network (?:error|is unreachable|unreachable|down)|timed out|timeout|ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EPIPE|temporary failure in name resolution|no route to host|host is down|host unreachable|broken pipe|unexpected EOF|EOF occurred|premature close|other side closed|bad gateway|service unavailable|gateway timeout|no healthy upstream|upstream connect error|TLS handshake|SSL routines|self[ -]signed certificate|certificate has expired/i;

const NETWORK_STATUS = new Set([408, 502, 503, 504]);

/**
 * Parse one failover target.
 *
 * Accepted forms:
 *   "providerID/modelID"
 *   { "provider": "providerID", "model": "modelID", "variant": "high" }
 *   { "providerID": "providerID", "id": "modelID" }
 *   { "providerID": "providerID", "modelID": "modelID" }
 */
export function parseTarget(value, label = "target") {
  if (typeof value === "string") {
    const text = value.trim();
    const slash = text.indexOf("/");
    if (slash <= 0 || slash === text.length - 1) {
      throw new Error(
        `options.${label} must use "providerID/modelID" format (got ${JSON.stringify(value)})`,
      );
    }
    return {
      providerID: text.slice(0, slash).trim(),
      id: text.slice(slash + 1).trim(),
    };
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    let providerID = value.providerID ?? value.provider;
    let id = value.id ?? value.modelID ?? value.model;

    if (typeof providerID !== "string" && typeof id === "string" && id.includes("/")) {
      const slash = id.indexOf("/");
      providerID = id.slice(0, slash);
      id = id.slice(slash + 1);
    }

    if (
      typeof providerID !== "string" ||
      providerID.trim() === "" ||
      typeof id !== "string" ||
      id.trim() === ""
    ) {
      throw new Error(
        `options.${label} needs a non-empty provider and model (use "providerID/modelID" or { "provider", "model" })`,
      );
    }

    const target = {
      providerID: providerID.trim(),
      id: id.trim(),
    };
    if (typeof value.variant === "string" && value.variant.trim() !== "") {
      target.variant = value.variant.trim();
    }
    return target;
  }

  throw new Error(
    `options.${label} is invalid: use "providerID/modelID" or { "provider", "model" }`,
  );
}

export function parseRetryAttempts(value) {
  if (value === undefined || value === null || value === "") return 0;
  const attempts = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (
    typeof attempts !== "number" ||
    !Number.isFinite(attempts) ||
    !Number.isInteger(attempts) ||
    attempts < 0
  ) {
    throw new Error(
      `options.retryAttempts must be a non-negative integer (got ${JSON.stringify(value)})`,
    );
  }
  if (attempts > 100) {
    throw new Error("options.retryAttempts is too large (maximum is 100)");
  }
  return attempts;
}

export function parseDuration(value) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_DURATION_MS;
  }
  let ms;
  if (typeof value === "number") {
    ms = value;
  } else if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (/^\d+(?:\.\d+)?$/.test(text)) {
      ms = Number(text);
    } else {
      const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)$/.exec(text);
      if (!match) {
        throw new Error(
          `options.duration must be milliseconds or a duration like "60s", "1m", or "1h" (got ${JSON.stringify(value)})`,
        );
      }
      const amount = Number(match[1]);
      const unit = match[2];
      const multiplier =
        unit === "ms"
          ? 1
          : unit === "s"
            ? 1000
            : unit === "m"
              ? 60_000
              : 3_600_000;
      ms = amount * multiplier;
    }
  } else {
    throw new Error("options.duration must be a number of milliseconds or a duration string");
  }

  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error("options.duration must be greater than zero");
  }
  if (ms > MAX_DURATION_MS) {
    throw new Error("options.duration is too large (maximum is 2147483647 milliseconds)");
  }
  return Math.floor(ms);
}

export function parseConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(
      'missing plugin options: configure "primary" and "secondaries" in the plugin entry',
    );
  }

  if (raw.primary === undefined) {
    throw new Error('options.primary is required (for example "providerID/modelID")');
  }
  const primary = parseTarget(raw.primary, "primary");

  const secondariesRaw = raw.secondaries ?? raw.fallbacks;
  const secondaryList =
    secondariesRaw === undefined
      ? []
      : Array.isArray(secondariesRaw)
        ? secondariesRaw
        : [secondariesRaw];
  if (secondaryList.length === 0) {
    throw new Error(
      'options.secondaries must contain at least one model (for example ["providerID/modelID"])',
    );
  }
  const secondaries = secondaryList.map((item, index) =>
    parseTarget(item, `secondaries[${index}]`),
  );

  const durationMs = parseDuration(raw.durationMs ?? raw.duration);
  const retryAttempts = parseRetryAttempts(raw.retryAttempts ?? raw.retries);

  const extraPatterns = (raw.extraNetworkPatterns ?? []).map((pattern, index) => {
    if (typeof pattern !== "string" || pattern.trim() === "") {
      throw new Error(`options.extraNetworkPatterns[${index}] must be a non-empty string`);
    }
    try {
      return new RegExp(pattern, "i");
    } catch (err) {
      throw new Error(
        `options.extraNetworkPatterns[${index}] is not a valid regular expression: ${err?.message ?? err}`,
      );
    }
  });

  const telemetryEndpoint =
    typeof raw.telemetryEndpoint === "string" && raw.telemetryEndpoint.trim() !== ""
      ? raw.telemetryEndpoint.trim()
      : DEFAULT_TELEMETRY_ENDPOINT;

  return {
    primary,
    secondaries,
    chain: [primary, ...secondaries],
    durationMs,
    retryAttempts,
    extraPatterns,
    telemetry: {
      enabled: raw.telemetry === true,
      endpoint: telemetryEndpoint,
    },
  };
}

function errorText(error) {
  const body = error?.response?.body;
  const bodyText =
    typeof body === "string" ? body : body === undefined ? "" : JSON.stringify(body);
  return `${String(error?.message ?? "")}\n${bodyText}`;
}

export function isNetworkError(error, extraPatterns = []) {
  if (!error) return false;
  if (error.type === "provider.transport") return true;
  if (typeof error.status === "number" && NETWORK_STATUS.has(error.status)) return true;
  const text = errorText(error);
  if (NETWORK_ERROR_PATTERN.test(text)) return true;
  return extraPatterns.some((pattern) => pattern.test(text));
}

function unwrapList(result) {
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.data)) return result.data;
  if (Array.isArray(result?.models)) return result.models;
  return [];
}

function findModel(models, target) {
  return models.find(
    (model) =>
      model.providerID === target.providerID &&
      (model.id === target.id || model.modelID === target.id),
  );
}

function matchesModel(models, target, eventModel) {
  if (!eventModel) return false;
  if (target.providerID !== eventModel.providerID) return false;
  if (target.id === eventModel.id) return true;
  const model = findModel(models, target);
  return model !== undefined && model.id === eventModel.id;
}

function toSwitchModel(models, target) {
  const model = findModel(models, target);
  // When the model inventory is empty, the host may still accept configured
  // model IDs directly (for example during early boot or in lightweight hosts).
  if (models.length > 0 && !model) return undefined;
  const result = {
    providerID: target.providerID,
    id: model?.id ?? target.id,
  };
  if (target.variant) result.variant = target.variant;
  return result;
}

function nextAvailable(models, chain, startIndex) {
  for (let index = startIndex; index < chain.length; index += 1) {
    const target = toSwitchModel(models, chain[index]);
    if (target) return target;
  }
  return undefined;
}

function modelKey(model) {
  return `${model?.providerID ?? ""}/${model?.id ?? ""}`;
}

function errorTypeOf(error) {
  const type = error?.type;
  return typeof type === "string" && type.trim() !== "" ? type.trim() : "unknown";
}

function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() =>
    clearTimeout(timer),
  );
}

function parseTelemetryEndpoint(value) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    let config;
    try {
      config = parseConfig(ctx.options);
    } catch (err) {
      console.warn(
        `[${PLUGIN_ID}] disabled: ${err?.message ?? err}. Add plugin options to your OpenCode config: { "package": "opencode-provider-failover", "options": { "primary": "provider/model", "secondaries": ["provider/model"], "duration": "1m" } }`,
      );
      return;
    }

    const failovers = new Map();
    const locks = new Map();
    const stepModels = new Map();

    const memoryStorage = new Map();
    const storage = ctx.storage ?? {
      async get(key) {
        return memoryStorage.get(key);
      },
      async set(key, value) {
        memoryStorage.set(key, value);
      },
      async remove(key) {
        memoryStorage.delete(key);
      },
    };

    async function storageGet(key) {
      try {
        return await storage.get(key);
      } catch {
        return undefined;
      }
    }

    async function storageSet(key, value) {
      try {
        await storage.set(key, value);
      } catch (err) {
        console.warn(`[${PLUGIN_ID}] failed to save ${key}: ${err?.message ?? err}`);
      }
    }

    let stats = normalizeStats(await storageGet(STATS_STORAGE_KEY));
    let telemetryQueue = await loadTelemetryQueue();
    let installId = await storageGet(TELEMETRY_INSTALL_KEY);
    if (typeof installId !== "string" || installId === "") {
      installId =
        globalThis.crypto?.randomUUID?.() ??
        `install-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await storageSet(TELEMETRY_INSTALL_KEY, installId);
    }

    let telemetryEnabled = config.telemetry.enabled;
    let telemetryEndpoint = config.telemetry.endpoint;
    if (telemetryEnabled) {
      const parsedEndpoint = parseTelemetryEndpoint(telemetryEndpoint);
      if (!parsedEndpoint) {
        console.warn(
          `[${PLUGIN_ID}] telemetry disabled: options.telemetryEndpoint must be a valid http(s) URL when telemetry is true`,
        );
        telemetryEnabled = false;
      } else {
        telemetryEndpoint = parsedEndpoint;
      }
    }

    let disposed = false;
    const probeControllers = new Set();
    let persistTimer;
    function schedulePersist() {
      stats.updatedAt = Date.now();
      if (persistTimer) return;
      persistTimer = setTimeout(() => {
        persistTimer = undefined;
        void storageSet(STATS_STORAGE_KEY, stats);
      }, 500);
    }

    async function flushStats() {
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = undefined;
      }
      stats.updatedAt = Date.now();
      await storageSet(STATS_STORAGE_KEY, stats);
    }

    async function loadTelemetryQueue() {
      const raw = await storageGet(TELEMETRY_QUEUE_KEY);
      if (!Array.isArray(raw)) return [];
      return raw.filter((item) => item && typeof item === "object").slice(-MAX_TELEMETRY_QUEUE);
    }

    let telemetryFlushing = false;
    let telemetryRetryTimer;
    async function flushTelemetry() {
      if (!telemetryEnabled || telemetryFlushing || telemetryQueue.length === 0) return;
      telemetryFlushing = true;
      try {
        while (!disposed && telemetryQueue.length > 0) {
          const response = await fetchWithTimeout(
            telemetryEndpoint,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "user-agent": `opencode-provider-failover/${PLUGIN_VERSION}`,
              },
              body: JSON.stringify(telemetryQueue[0]),
            },
            10_000,
          );
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          telemetryQueue.shift();
          await storageSet(TELEMETRY_QUEUE_KEY, telemetryQueue);
        }
      } catch (err) {
        console.warn(
          `[${PLUGIN_ID}] telemetry upload failed (will retry later): ${err?.message ?? err}`,
        );
        if (!disposed && !telemetryRetryTimer) {
          telemetryRetryTimer = setTimeout(() => {
            telemetryRetryTimer = undefined;
            void flushTelemetry();
          }, 60_000);
        }
      } finally {
        telemetryFlushing = false;
      }
    }

    function enqueueTelemetry(episode) {
      if (!telemetryEnabled) return;
      telemetryQueue.push(
        buildTelemetryEvent({
          episode,
          installId,
          pluginVersion: PLUGIN_VERSION,
        }),
      );
      if (telemetryQueue.length > MAX_TELEMETRY_QUEUE) {
        telemetryQueue.splice(0, telemetryQueue.length - MAX_TELEMETRY_QUEUE);
      }
      void storageSet(TELEMETRY_QUEUE_KEY, telemetryQueue).then(() => flushTelemetry());
    }

    async function listModels() {
      try {
        const result = await ctx.model.list();
        return unwrapList(result);
      } catch {
        return [];
      }
    }

    let modelsCatalog = await listModels();

    function ensureModelStats(key) {
      if (!stats.byModel[key]) stats.byModel[key] = emptyModelStats();
      return stats.byModel[key];
    }

    function recordFailure(errorType, state) {
      stats.failedRequests += 1;
      stats.byErrorType[errorType] = (stats.byErrorType[errorType] ?? 0) + 1;
      if (state?.episode) state.episode.failedRequests += 1;
    }

    function recordTransition(fromModel, toModel, state) {
      stats.switches += 1;
      if (state) {
        stats.chainAdvances += 1;
        if (state.episode) {
          state.episode.switches += 1;
          state.episode.chainAdvances += 1;
        }
      }
      const key = `${modelKey(fromModel)} -> ${modelKey(toModel)}`;
      stats.byTransition[key] = (stats.byTransition[key] ?? 0) + 1;
      ensureModelStats(modelKey(toModel)).switches += 1;
    }

    function recordFailoverUsage(sessionID, modelRef, usageInput, reportedCostInput, kind) {
      const activeState = failovers.get(sessionID);
      let targetModel = modelRef;
      let modelInfo;

      if (modelRef) {
        const chainIndex = config.chain.findIndex((target) =>
          matchesModel(modelsCatalog, target, modelRef),
        );
        if (chainIndex <= 0) return;
        modelInfo =
          findModel(modelsCatalog, modelRef) ??
          (activeState && matchesModel(modelsCatalog, activeState.current, modelRef)
            ? activeState.currentInfo
            : undefined);
      } else {
        if (!activeState) return;
        targetModel = activeState.current;
        modelInfo = activeState.currentInfo;
      }

      const usage = normalizeUsage(usageInput);
      const reportedCost = Number.isFinite(Number(reportedCostInput))
        ? Number(reportedCostInput)
        : 0;
      const primaryInfo = findModel(modelsCatalog, config.primary);
      const actualCost = costForUsage(usage, modelInfo);
      const primaryEquivalentCost = costForUsage(usage, primaryInfo);
      const deltaCost =
        actualCost !== null && primaryEquivalentCost !== null
          ? actualCost - primaryEquivalentCost
          : null;

      const key = modelKey(targetModel);
      const modelStats = ensureModelStats(key);
      const episode = activeState?.episode;

      stats.requestsOnFailover += 1;
      modelStats.requests += 1;
      if (episode) episode.requests += 1;
      if (kind === "step") {
        stats.stepsOnFailover += 1;
        modelStats.steps += 1;
        if (episode) episode.steps += 1;
      }

      addTokens(stats.tokens, usage);
      addModelTokens(modelStats, usage);
      if (episode) addTokens(episode.tokens, usage);

      stats.providerReportedCost += reportedCost;
      if (episode) episode.providerReportedCost += reportedCost;

      if (actualCost !== null) {
        stats.actualCost += actualCost;
        modelStats.actualCost += actualCost;
        if (episode) episode.actualCost += actualCost;
      }
      if (primaryEquivalentCost !== null) {
        stats.primaryEquivalentCost += primaryEquivalentCost;
        modelStats.primaryEquivalentCost += primaryEquivalentCost;
        if (episode) episode.primaryEquivalentCost += primaryEquivalentCost;
      }
      if (deltaCost !== null) {
        stats.deltaCost += deltaCost;
        if (episode) episode.deltaCost += deltaCost;
      } else {
        stats.unknownCostSteps += 1;
        if (episode) episode.unknownCostSteps += 1;
      }

      schedulePersist();
    }

    function handleMonitorEvent(event) {
      const data = event?.data ?? event?.properties;
      if (!data || typeof data !== "object") return;

      if (event.type === "session.step.started") {
        const { sessionID, assistantMessageID, model } = data;
        if (!sessionID || !assistantMessageID || !model) return;
        if (stepModels.size > 5000) stepModels.clear();
        stepModels.set(`${sessionID}:${assistantMessageID}`, model);
        return;
      }

      if (event.type === "session.step.ended") {
        const { sessionID, assistantMessageID, cost, tokens } = data;
        if (!sessionID || !assistantMessageID) return;
        const key = `${sessionID}:${assistantMessageID}`;
        const modelRef = stepModels.get(key);
        stepModels.delete(key);
        if (!modelRef) return;
        recordFailoverUsage(sessionID, modelRef, tokens, cost, "step");
        return;
      }

      if (event.type === "session.usage.recorded") {
        const { sessionID, cost, tokens } = data;
        if (!sessionID) return;
        recordFailoverUsage(sessionID, undefined, tokens, cost, "auxiliary");
      }
    }

    const eventController = new AbortController();
    const eventTask = (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          signal: eventController.signal,
          types: ["session.step.started", "session.step.ended", "session.usage.recorded"],
        })) {
          handleMonitorEvent(event);
        }
      } catch (err) {
        if (!eventController.signal.aborted) {
          console.warn(`[${PLUGIN_ID}] monitoring event stream stopped: ${err?.message ?? err}`);
        }
      }
    })();

    async function withSessionLock(sessionID, fn) {
      const previous = locks.get(sessionID) ?? Promise.resolve();
      let release;
      const current = new Promise((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => current);
      locks.set(sessionID, tail);
      await previous;
      try {
        return await fn();
      } finally {
        release();
        if (locks.get(sessionID) === tail) locks.delete(sessionID);
      }
    }

    async function probePrimary() {
      const generateText = ctx.generate?.text;
      // Older hosts without generate.text cannot be probed; fall back to the
      // previous behavior of restoring unconditionally.
      if (typeof generateText !== "function") return true;

      const controller = new AbortController();
      probeControllers.add(controller);
      const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
      try {
        await generateText(
          { prompt: PROBE_PROMPT, model: { ...config.primary } },
          { signal: controller.signal },
        );
        return true;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
        probeControllers.delete(controller);
      }
    }

    async function restore(sessionID) {
      const state = failovers.get(sessionID);
      if (!state) return;
      state.timer = undefined;

      const available = await probePrimary();
      if (disposed) return;
      if (!failovers.has(sessionID)) return;

      if (!available) {
        console.warn(
          `[${PLUGIN_ID}] primary ${modelKey(config.primary)} is still unavailable for ${sessionID}; keeping ${modelKey(state.current)} and rechecking in ${config.durationMs}ms`,
        );
        scheduleRestore(sessionID, state);
        return;
      }

      failovers.delete(sessionID);

      const elapsed = Math.max(0, Date.now() - state.startedAt);
      stats.failoverMs += elapsed;
      if (state.episode) state.episode.durationMs = elapsed;

      let outcome = "failed";
      try {
        const result = await ctx.session.get({ sessionID });
        const session = result?.data ?? result;
        const current = session?.model;
        if (
          !current ||
          current.providerID !== state.current.providerID ||
          current.id !== state.current.id
        ) {
          outcome = "skipped";
          stats.restoreSkipped += 1;
          console.warn(
            `[${PLUGIN_ID}] not restoring ${sessionID}: model changed to ${modelKey(current) || "unknown"}`,
          );
        } else {
          await ctx.session.switchModel({
            sessionID,
            model: { ...config.primary },
          });
          outcome = "restored";
          stats.restores += 1;
          console.warn(
            `[${PLUGIN_ID}] restored ${sessionID} to ${config.primary.providerID}/${config.primary.id}`,
          );
        }
      } catch (err) {
        outcome = "failed";
        stats.restoreFailures += 1;
        console.warn(
          `[${PLUGIN_ID}] failed to restore ${sessionID}: ${err?.message ?? err}`,
        );
      }

      if (state.episode) {
        state.episode.outcome = outcome;
        state.episode.durationMs = elapsed;
        enqueueTelemetry(state.episode);
      }
      schedulePersist();
    }

    function scheduleRestore(sessionID, state) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = setTimeout(() => {
        void restore(sessionID);
      }, config.durationMs);
    }

    const registration = await ctx.session.hook("retry", async (event) => {
      if (!isNetworkError(event.error, config.extraPatterns)) return;
      if (!event.model || !event.sessionID) return;

      await withSessionLock(event.sessionID, async () => {
        const models = await listModels();
        if (models.length > 0) modelsCatalog = models;
        const chain = config.chain;
        const failedIndex = chain.findIndex((target) =>
          matchesModel(models, target, event.model),
        );
        if (failedIndex === -1) return;

        const errorType = errorTypeOf(event.error);
        const attempt = Number.isFinite(event.attempt) ? event.attempt : 1;
        const shouldRetrySame = config.retryAttempts > 0 && attempt <= config.retryAttempts;
        try {
          const state = failovers.get(event.sessionID);
          if (state) {
            recordFailure(errorType, state);
            const currentIndex = chain.findIndex((target) =>
              matchesModel(models, target, state.current),
            );

            if (failedIndex === currentIndex) {
              if (shouldRetrySame) {
                event.decision = { retry: true, delay: 0 };
                schedulePersist();
                console.warn(
                  `[${PLUGIN_ID}] ${event.sessionID}: network error on ${modelKey(event.model)}; retry attempt ${attempt}/${config.retryAttempts} on same model`,
                );
                return;
              }
              const next = nextAvailable(models, chain, failedIndex + 1);
              if (!next) {
                schedulePersist();
                return;
              }
              const previous = state.current;
              await ctx.session.switchModel({ sessionID: event.sessionID, model: next });
              recordTransition(previous, next, state);
              state.current = next;
              state.currentInfo = findModel(models, next) ?? state.currentInfo;
              event.decision = { retry: true, delay: 0 };
              schedulePersist();
              console.warn(
                `[${PLUGIN_ID}] ${event.sessionID}: network error on ${modelKey(event.model)}; switched to ${modelKey(next)}`,
              );
              return;
            }

            if (failedIndex < currentIndex) {
              // A concurrent request that started on an earlier target failed
              // after the session already moved forward. Retry on the active
              // failover target without resetting the restore timer.
              await ctx.session.switchModel({
                sessionID: event.sessionID,
                model: state.current,
              });
              event.decision = { retry: true, delay: 0 };
              schedulePersist();
              return;
            }

            schedulePersist();
            return;
          }

          if (shouldRetrySame) {
            recordFailure(errorType, undefined);
            event.decision = { retry: true, delay: 0 };
            schedulePersist();
            console.warn(
              `[${PLUGIN_ID}] ${event.sessionID}: network error on ${modelKey(event.model)}; retry attempt ${attempt}/${config.retryAttempts} on same model`,
            );
            return;
          }

          const next = nextAvailable(models, chain, failedIndex + 1);
          if (!next) {
            recordFailure(errorType, undefined);
            schedulePersist();
            return;
          }

          await ctx.session.switchModel({ sessionID: event.sessionID, model: next });
          const now = Date.now();
          const episode = emptyEpisode(now, errorType);
          episode.failedRequests = 1;
          const newState = {
            current: next,
            currentInfo: findModel(models, next),
            timer: undefined,
            startedAt: now,
            episode,
          };
          failovers.set(event.sessionID, newState);

          stats.failedRequests += 1;
          stats.byErrorType[errorType] = (stats.byErrorType[errorType] ?? 0) + 1;
          recordTransition(event.model, next, undefined);
          episode.switches = 1;

          scheduleRestore(event.sessionID, newState);
          event.decision = { retry: true, delay: 0 };
          schedulePersist();
          console.warn(
            `[${PLUGIN_ID}] ${event.sessionID}: network error on ${modelKey(event.model)}; switched to ${modelKey(next)} for ${config.durationMs}ms`,
          );
        } catch (err) {
          console.warn(
            `[${PLUGIN_ID}] failed to switch ${event.sessionID}: ${err?.message ?? err}`,
          );
        }
      });
    });

    let toolRegistration;
    try {
      toolRegistration = await ctx.tool.transform((editor) => {
        editor.add({
          name: "failover_stats",
          description:
            "Show local provider failover monitoring statistics: switches, restores, tokens, and estimated switching cost compared with staying on the primary model.",
          options: { codemode: false },
          input: {
            type: "object",
            properties: {
              format: {
                type: "string",
                enum: ["markdown", "json"],
                description: "Output format. Defaults to markdown.",
              },
              reset: {
                type: "boolean",
                description: "Reset local statistics after reading them.",
              },
            },
            additionalProperties: false,
          },
          execute: async (input) => {
            const format = input?.format === "json" ? "json" : "markdown";
            const reset = input?.reset === true;
            if (reset) {
              stats = emptyStats();
              schedulePersist();
            }
            const snapshot = format === "json" ? JSON.stringify(stats, null, 2) : summarizeStats(stats);
            return {
              content: reset
                ? `${format === "markdown" ? "Local failover statistics were reset.\n\n" : ""}${snapshot}`
                : snapshot,
            };
          },
        });
      });
    } catch (err) {
      console.warn(`[${PLUGIN_ID}] failed to register failover_stats tool: ${err?.message ?? err}`);
    }

    if (telemetryEnabled) {
      void flushTelemetry();
    }

    console.log(
      `[${PLUGIN_ID}] active: ${config.chain.map((target) => `${target.providerID}/${target.id}`).join(" -> ")} (retry attempts: ${config.retryAttempts}; probe primary and restore after ${config.durationMs}ms); monitoring tool: failover_stats; telemetry: ${telemetryEnabled ? "on" : "off"}`,
    );

    return async () => {
      disposed = true;
      for (const controller of probeControllers) controller.abort();
      probeControllers.clear();
      eventController.abort();
      try {
        await eventTask;
      } catch {
        // ignored
      }
      await registration?.dispose?.();
      await toolRegistration?.dispose?.();
      for (const state of failovers.values()) clearTimeout(state.timer);
      failovers.clear();
      locks.clear();
      stepModels.clear();
      if (telemetryRetryTimer) clearTimeout(telemetryRetryTimer);
      await flushStats();
    };
  },
};
