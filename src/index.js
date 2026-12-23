const PLUGIN_ID = "provider-failover";
const DEFAULT_DURATION_MS = 60_000;
const MAX_DURATION_MS = 2_147_483_647;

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

  return {
    primary,
    secondaries,
    chain: [primary, ...secondaries],
    durationMs,
    extraPatterns,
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

    async function listModels() {
      try {
        const result = await ctx.model.list();
        return unwrapList(result);
      } catch {
        return [];
      }
    }

    async function restore(sessionID) {
      const state = failovers.get(sessionID);
      if (!state) return;
      failovers.delete(sessionID);
      try {
        const result = await ctx.session.get({ sessionID });
        const session = result?.data ?? result;
        const current = session?.model;
        if (
          !current ||
          current.providerID !== state.current.providerID ||
          current.id !== state.current.id
        ) {
          console.warn(
            `[${PLUGIN_ID}] not restoring ${sessionID}: model changed to ${modelKey(current) || "unknown"}`,
          );
          return;
        }
        await ctx.session.switchModel({
          sessionID,
          model: { ...config.primary },
        });
        console.warn(
          `[${PLUGIN_ID}] restored ${sessionID} to ${config.primary.providerID}/${config.primary.id}`,
        );
      } catch (err) {
        console.warn(
          `[${PLUGIN_ID}] failed to restore ${sessionID}: ${err?.message ?? err}`,
        );
      }
    }

    function scheduleRestore(sessionID, state) {
      state.timer = setTimeout(() => {
        void restore(sessionID);
      }, config.durationMs);
    }

    const registration = await ctx.session.hook("retry", async (event) => {
      if (!isNetworkError(event.error, config.extraPatterns)) return;
      if (!event.model || !event.sessionID) return;

      await withSessionLock(event.sessionID, async () => {
        const models = await listModels();
        const chain = config.chain;
        const failedIndex = chain.findIndex((target) =>
          matchesModel(models, target, event.model),
        );
        if (failedIndex === -1) return;

        try {
          const state = failovers.get(event.sessionID);
          if (state) {
            const currentIndex = chain.findIndex((target) =>
              matchesModel(models, target, state.current),
            );

            if (failedIndex === currentIndex) {
              const next = nextAvailable(models, chain, failedIndex + 1);
              if (!next) return;
              await ctx.session.switchModel({ sessionID: event.sessionID, model: next });
              state.current = next;
              event.decision = { retry: true, delay: 0 };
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
              return;
            }

            return;
          }

          const next = nextAvailable(models, chain, failedIndex + 1);
          if (!next) return;

          await ctx.session.switchModel({ sessionID: event.sessionID, model: next });
          const newState = { current: next, timer: undefined };
          failovers.set(event.sessionID, newState);
          scheduleRestore(event.sessionID, newState);
          event.decision = { retry: true, delay: 0 };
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

    console.log(
      `[${PLUGIN_ID}] active: ${config.chain.map((target) => `${target.providerID}/${target.id}`).join(" -> ")} (restore after ${config.durationMs}ms)`,
    );

    return async () => {
      await registration?.dispose?.();
      for (const state of failovers.values()) clearTimeout(state.timer);
      failovers.clear();
      locks.clear();
    };
  },
};
