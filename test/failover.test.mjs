import test from "node:test";
import assert from "node:assert/strict";
import plugin, {
  isNetworkError,
  parseConfig,
  parseDuration,
  parseRetryAttempts,
  parseTarget,
} from "../src/index.js";
import {
  buildTelemetryEvent,
  costForUsage,
  emptyEpisode,
  formatDuration,
  formatMoney,
  summarizeStats,
} from "../src/metrics.js";

const PRIMARY = "provider-a/model-alpha";
const SECONDARY_1 = "provider-b/model-alpha";
const SECONDARY_2 = "provider-c/model-beta";

const DEFAULT_CATALOG = [
  {
    providerID: "provider-a",
    id: "model-alpha",
    modelID: "vendor/model-alpha",
    cost: [{ input: 1, output: 2, cache: { read: 0.1, write: 0.5 } }],
  },
  {
    providerID: "provider-b",
    id: "model-alpha",
    modelID: "vendor/model-alpha",
    cost: [{ input: 3, output: 4, cache: { read: 0.2, write: 0.5 } }],
  },
  {
    providerID: "provider-c",
    id: "model-beta",
    modelID: "vendor/model-beta",
    cost: [{ input: 2, output: 8, cache: { read: 0.2, write: 0.5 } }],
  },
];

function createHost(options, models) {
  const catalog = models ?? DEFAULT_CATALOG;
  let sessionModel = { providerID: "provider-a", id: "model-alpha" };
  const switched = [];
  const events = [];
  const tools = [];
  const storage = new Map();
  const probeCalls = [];
  let primaryAvailable = true;
  let hookCallback;
  let disposed = false;

  const ctx = {
    options,
    storage: {
      async get(key) {
        return storage.get(key);
      },
      async set(key, value) {
        storage.set(key, value);
      },
      async remove(key) {
        storage.delete(key);
      },
    },
    event: {
      async *subscribe({ signal }) {
        while (!signal?.aborted) {
          if (events.length > 0) {
            yield events.shift();
          } else {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
        }
      },
    },
    tool: {
      async transform(callback) {
        const editor = {
          list: () => tools,
          get: (id) => tools.find((tool) => tool.name === id),
          add: (tool) => tools.push(tool),
          update: () => {},
          remove: () => {},
          namespace: () => {},
        };
        callback(editor);
        return {
          async dispose() {
            tools.length = 0;
          },
        };
      },
    },
    model: {
      async list() {
        return { data: catalog };
      },
    },
    generate: {
      async text(input) {
        probeCalls.push(input);
        if (!primaryAvailable) {
          throw Object.assign(new Error("connect ECONNREFUSED"), { type: "provider.transport" });
        }
        return { data: { text: "OK" } };
      },
    },
    session: {
      async hook(name, callback) {
        assert.equal(name, "retry");
        hookCallback = callback;
        return {
          async dispose() {
            disposed = true;
          },
        };
      },
      async get() {
        return { data: { model: sessionModel } };
      },
      async switchModel({ model }) {
        sessionModel = {
          providerID: model.providerID,
          id: model.id,
          variant: model.variant,
        };
        switched.push(sessionModel);
      },
    },
  };
  return {
    ctx,
    switched,
    storage,
    tools,
    probeCalls,
    setPrimaryAvailable(value) {
      primaryAvailable = value;
    },
    get sessionModel() {
      return sessionModel;
    },
    get disposed() {
      return disposed;
    },
    setSessionModel(model) {
      sessionModel = model;
    },
    fire(event) {
      return hookCallback(event);
    },
    pushEvent(event) {
      events.push(event);
    },
    async statsJson() {
      const tool = tools.find((item) => item.name === "failover_stats");
      assert.ok(tool, "failover_stats tool should be registered");
      const result = await tool.execute({ format: "json" });
      return JSON.parse(result.content);
    },
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true;
    await delay(5);
  }
  return false;
}

test("parseTarget accepts string and object forms", () => {
  assert.deepEqual(parseTarget("provider-a/vendor/model-x"), {
    providerID: "provider-a",
    id: "vendor/model-x",
  });
  assert.deepEqual(
    parseTarget({ provider: "provider-a", model: "model-x", variant: "high" }),
    { providerID: "provider-a", id: "model-x", variant: "high" },
  );
  assert.deepEqual(parseTarget({ providerID: "provider-a", modelID: "model-y" }), {
    providerID: "provider-a",
    id: "model-y",
  });
  assert.deepEqual(parseTarget({ model: "provider-a/model-z" }), {
    providerID: "provider-a",
    id: "model-z",
  });
  assert.throws(() => parseTarget("missing-slash"), /providerID\/modelID/);
  assert.throws(() => parseTarget({ provider: "provider-a" }), /non-empty provider and model/);
});

test("parseDuration accepts milliseconds and duration strings", () => {
  assert.equal(parseDuration(undefined), 60_000);
  assert.equal(parseDuration(1500), 1500);
  assert.equal(parseDuration("2500"), 2500);
  assert.equal(parseDuration("30s"), 30_000);
  assert.equal(parseDuration("1m"), 60_000);
  assert.equal(parseDuration("2h"), 7_200_000);
  assert.throws(() => parseDuration("nope"), /options\.duration/);
  assert.throws(() => parseDuration(0), /greater than zero/);
});

test("parseRetryAttempts validates non-negative integers", () => {
  assert.equal(parseRetryAttempts(undefined), 0);
  assert.equal(parseRetryAttempts(null), 0);
  assert.equal(parseRetryAttempts("2"), 2);
  assert.equal(parseRetryAttempts(2), 2);
  assert.throws(() => parseRetryAttempts(-1), /non-negative integer/);
  assert.throws(() => parseRetryAttempts(1.5), /non-negative integer/);
  assert.throws(() => parseRetryAttempts("two"), /non-negative integer/);
  assert.throws(() => parseRetryAttempts(101), /too large/);
});

test("parseConfig validates required fields, telemetry options and patterns", () => {
  const config = parseConfig({
    primary: PRIMARY,
    secondaries: [SECONDARY_1, SECONDARY_2],
    duration: "2s",
    retryAttempts: 2,
    extraNetworkPatterns: ["upstream reset"],
    telemetry: true,
    telemetryEndpoint: "https://telemetry.example/api/events",
  });
  assert.equal(config.durationMs, 2000);
  assert.equal(config.retryAttempts, 2);
  assert.equal(config.chain.length, 3);
  assert.equal(config.extraPatterns.length, 1);
  assert.deepEqual(config.telemetry, {
    enabled: true,
    endpoint: "https://telemetry.example/api/events",
  });
  assert.equal(
    parseConfig({ primary: PRIMARY, secondaries: [SECONDARY_1], telemetry: true }).telemetry.endpoint,
    "https://opencode-provider-failover-monitor.sasan-azizi-sasan7359.workers.dev/api/events",
  );

  assert.throws(() => parseConfig(undefined), /missing plugin options/);
  assert.throws(() => parseConfig({ secondaries: [SECONDARY_1] }), /options\.primary is required/);
  assert.throws(() => parseConfig({ primary: PRIMARY }), /at least one model/);
  assert.throws(
    () => parseConfig({ primary: PRIMARY, secondaries: [SECONDARY_1], extraNetworkPatterns: ["["] }),
    /not a valid regular expression/,
  );
});

test("isNetworkError recognizes transport, wrapped and gateway failures", () => {
  assert.equal(isNetworkError({ type: "provider.transport", message: "failed" }), true);
  assert.equal(isNetworkError({ type: "provider.unknown", status: 200, message: "APIConnectionError: Connection closed." }), true);
  assert.equal(
    isNetworkError({
      type: "provider.unknown",
      message: "Provider reported an error",
      response: { body: '{"error":{"message":"upstream connect error: connection reset"}}' },
    }),
    true,
  );
  assert.equal(isNetworkError({ type: "provider.internal", status: 502, message: "bad" }), true);
  assert.equal(isNetworkError({ type: "provider.rate-limit", status: 429, message: "slow down" }), false);
  assert.equal(isNetworkError({ type: "provider.invalid-request", status: 400, message: "bad prompt" }), false);
  assert.equal(
    isNetworkError({ type: "provider.unknown", message: "weird upstream" }, [/weird upstream/]),
    true,
  );
});

test("switches to the first secondary on a primary network error and restores after duration", async () => {
  const host = createHost({
    primary: PRIMARY,
    secondaries: [SECONDARY_1],
    duration: 60,
  });
  const dispose = await plugin.setup(host.ctx);

  const event = {
    sessionID: "ses_1",
    model: { providerID: "provider-a", id: "model-alpha" },
    error: { type: "provider.transport", message: "connect ECONNREFUSED" },
    attempt: 1,
    decision: { retry: false },
  };
  await host.fire(event);

  assert.deepEqual(event.decision, { retry: true, delay: 0 });
  assert.deepEqual(host.sessionModel, { providerID: "provider-b", id: "model-alpha", variant: undefined });
  assert.equal(host.switched.length, 1);

  await delay(110);
  assert.deepEqual(host.sessionModel, { providerID: "provider-a", id: "model-alpha", variant: undefined });
  assert.equal(host.switched.length, 2);

  await dispose();
  assert.equal(host.disposed, true);
});

test("does not fail over for non-network errors or unrelated providers", async () => {
  const host = createHost({
    primary: PRIMARY,
    secondaries: [SECONDARY_1],
    duration: 60,
  });
  const dispose = await plugin.setup(host.ctx);

  const rateLimited = {
    sessionID: "ses_1",
    model: { providerID: "provider-a", id: "model-alpha" },
    error: { type: "provider.rate-limit", status: 429, message: "rate limited" },
    attempt: 1,
    decision: { retry: false },
  };
  await host.fire(rateLimited);
  assert.deepEqual(rateLimited.decision, { retry: false });
  assert.equal(host.switched.length, 0);

  const unrelated = {
    sessionID: "ses_2",
    model: { providerID: "provider-z", id: "other-model" },
    error: { type: "provider.transport", message: "ECONNRESET" },
    attempt: 1,
    decision: { retry: false },
  };
  await host.fire(unrelated);
  assert.deepEqual(unrelated.decision, { retry: false });
  assert.equal(host.switched.length, 0);

  const stats = await host.statsJson();
  assert.equal(stats.switches, 0);
  assert.equal(stats.failedRequests, 0);

  await dispose();
});

test("advances through multiple secondaries while keeping one restore timer", async () => {
  const host = createHost({
    primary: PRIMARY,
    secondaries: [SECONDARY_1, SECONDARY_2],
    duration: 80,
  });
  const dispose = await plugin.setup(host.ctx);

  const first = {
    sessionID: "ses_1",
    model: { providerID: "provider-a", id: "model-alpha" },
    error: { type: "provider.transport", message: "ECONNRESET" },
    attempt: 1,
    decision: { retry: false },
  };
  await host.fire(first);
  assert.deepEqual(first.decision, { retry: true, delay: 0 });
  assert.deepEqual(host.sessionModel, { providerID: "provider-b", id: "model-alpha", variant: undefined });

  await delay(20);
  const second = {
    sessionID: "ses_1",
    model: { providerID: "provider-b", id: "model-alpha" },
    error: { type: "provider.unknown", message: "APIConnectionError: Connection closed." },
    attempt: 1,
    decision: { retry: false },
  };
  await host.fire(second);
  assert.deepEqual(second.decision, { retry: true, delay: 0 });
  assert.deepEqual(host.sessionModel, { providerID: "provider-c", id: "model-beta", variant: undefined });

  await delay(90);
  assert.deepEqual(host.sessionModel, { providerID: "provider-a", id: "model-alpha", variant: undefined });

  const stats = await host.statsJson();
  assert.equal(stats.switches, 2);
  assert.equal(stats.chainAdvances, 1);
  assert.equal(stats.restores, 1);
  assert.equal(stats.failedRequests, 2);
  assert.equal(stats.byTransition["provider-a/model-alpha -> provider-b/model-alpha"], 1);
  assert.equal(stats.byTransition["provider-b/model-alpha -> provider-c/model-beta"], 1);

  await dispose();
});

test("probes the primary before restoring and keeps failover while it is unavailable", async () => {
  const host = createHost({
    primary: PRIMARY,
    secondaries: [SECONDARY_1],
    duration: 60,
  });
  host.setPrimaryAvailable(false);
  const dispose = await plugin.setup(host.ctx);

  const event = {
    sessionID: "ses_1",
    model: { providerID: "provider-a", id: "model-alpha" },
    error: { type: "provider.transport", message: "ECONNREFUSED" },
    attempt: 1,
    decision: { retry: false },
  };
  await host.fire(event);
  assert.deepEqual(host.sessionModel, { providerID: "provider-b", id: "model-alpha", variant: undefined });

  // After duration the probe fails, so the session stays on the secondary.
  await delay(110);
  assert.equal(host.probeCalls.length >= 1, true);
  assert.deepEqual(host.probeCalls[0].model, { providerID: "provider-a", id: "model-alpha" });
  assert.deepEqual(host.sessionModel, { providerID: "provider-b", id: "model-alpha", variant: undefined });
  assert.equal(host.switched.length, 1);

  // The probe keeps retrying on later duration ticks.
  const probesBefore = host.probeCalls.length;
  await delay(110);
  assert.equal(host.probeCalls.length > probesBefore, true);
  assert.deepEqual(host.sessionModel, { providerID: "provider-b", id: "model-alpha", variant: undefined });

  let stats = await host.statsJson();
  assert.equal(stats.restores, 0);
  assert.equal(stats.restoreFailures, 0);
  assert.equal(stats.switches, 1);

  // Once the primary recovers, the next probe restores the session.
  host.setPrimaryAvailable(true);
  assert.ok(
    await waitFor(
      () => host.sessionModel.providerID === "provider-a" && host.sessionModel.id === "model-alpha",
      500,
    ),
  );
  assert.equal(host.switched.length, 2);
  stats = await host.statsJson();
  assert.equal(stats.restores, 1);
  assert.equal(stats.restoreFailures, 0);

  await dispose();
});

test("retries the same model before switching when retryAttempts is set", async () => {
  const host = createHost({
    primary: PRIMARY,
    secondaries: [SECONDARY_1],
    duration: 60,
    retryAttempts: 2,
  });
  const dispose = await plugin.setup(host.ctx);

  const makeEvent = (attempt) => ({
    sessionID: "ses_1",
    model: { providerID: "provider-a", id: "model-alpha" },
    error: { type: "provider.transport", message: "ECONNREFUSED" },
    attempt,
    decision: { retry: false },
  });

  const first = makeEvent(1);
  await host.fire(first);
  assert.deepEqual(first.decision, { retry: true, delay: 0 });
  assert.equal(host.switched.length, 0);
  assert.equal(host.sessionModel.providerID, "provider-a");

  const second = makeEvent(2);
  await host.fire(second);
  assert.deepEqual(second.decision, { retry: true, delay: 0 });
  assert.equal(host.switched.length, 0);

  const third = makeEvent(3);
  await host.fire(third);
  assert.deepEqual(third.decision, { retry: true, delay: 0 });
  assert.deepEqual(host.sessionModel, { providerID: "provider-b", id: "model-alpha", variant: undefined });
  assert.equal(host.switched.length, 1);

  let stats = await host.statsJson();
  assert.equal(stats.failedRequests, 3);
  assert.equal(stats.switches, 1);
  assert.equal(stats.restores, 0);

  await delay(110);
  stats = await host.statsJson();
  assert.equal(stats.restores, 1);

  await dispose();
});

test("does not override a model the user changed during failover", async () => {
  const host = createHost({
    primary: PRIMARY,
    secondaries: [SECONDARY_1],
    duration: 60,
  });
  const dispose = await plugin.setup(host.ctx);

  const event = {
    sessionID: "ses_1",
    model: { providerID: "provider-a", id: "model-alpha" },
    error: { type: "provider.transport", message: "ECONNRESET" },
    attempt: 1,
    decision: { retry: false },
  };
  await host.fire(event);
  host.setSessionModel({ providerID: "provider-x", id: "manual" });

  await delay(100);
  assert.deepEqual(host.sessionModel, { providerID: "provider-x", id: "manual" });
  assert.equal(host.switched.length, 1);

  const stats = await host.statsJson();
  assert.equal(stats.restores, 0);
  assert.equal(stats.restoreSkipped, 1);

  await dispose();
});

test("metrics helpers calculate cost, format values and build privacy-safe telemetry", () => {
  const secondary = DEFAULT_CATALOG[1];
  const primary = DEFAULT_CATALOG[0];
  const usage = {
    input: 1_000_000,
    output: 500_000,
    reasoning: 100_000,
    cache: { read: 1_000_000, write: 0 },
  };
  const actual = costForUsage(usage, secondary);
  const baseline = costForUsage(usage, primary);
  assert.ok(Math.abs(actual - (3 + (0.6 * 4) + 0.2)) < 1e-9);
  assert.ok(Math.abs(baseline - (1 + (0.6 * 2) + 0.1)) < 1e-9);
  assert.equal(costForUsage(usage, { providerID: "x", id: "y" }), null);

  assert.equal(formatDuration(500), "500ms");
  assert.equal(formatDuration(61_500), "1m 1s");
  assert.equal(formatMoney(0.12345), "$0.1235");

  const episode = emptyEpisode(1000, "provider.transport");
  episode.outcome = "restored";
  episode.switches = 1;
  episode.requests = 2;
  episode.durationMs = 60_000;
  episode.tokens.input = 100;
  episode.actualCost = 0.12;
  const event = buildTelemetryEvent({
    episode,
    installId: "install-1",
    createdAt: 1234,
  });
  const serialized = JSON.stringify(event);
  assert.equal(event.outcome, "restored");
  assert.equal(event.tokens.input, 100);
  assert.equal(serialized.includes("provider-a"), false);
  assert.equal(serialized.includes("model-alpha"), false);
  assert.equal(serialized.includes("ses_"), false);
});

test("collects tokens, steps and switching cost during failover", async () => {
  const host = createHost({
    primary: PRIMARY,
    secondaries: [SECONDARY_1],
    duration: 120,
  });
  const dispose = await plugin.setup(host.ctx);

  await host.fire({
    sessionID: "ses_1",
    model: { providerID: "provider-a", id: "model-alpha" },
    error: { type: "provider.transport", message: "ECONNREFUSED" },
    attempt: 1,
    decision: { retry: false },
  });

  host.pushEvent({
    type: "session.step.started",
    data: {
      sessionID: "ses_1",
      assistantMessageID: "msg_1",
      model: { providerID: "provider-b", id: "model-alpha" },
    },
  });
  host.pushEvent({
    type: "session.step.ended",
    data: {
      sessionID: "ses_1",
      assistantMessageID: "msg_1",
      cost: 0.25,
      tokens: {
        input: 1_000_000,
        output: 500_000,
        reasoning: 100_000,
        cache: { read: 1_000_000, write: 0 },
      },
    },
  });

  assert.ok(await waitFor(async () => (await host.statsJson()).stepsOnFailover === 1));

  let stats = await host.statsJson();
  assert.equal(stats.switches, 1);
  assert.equal(stats.failedRequests, 1);
  assert.equal(stats.requestsOnFailover, 1);
  assert.equal(stats.stepsOnFailover, 1);
  assert.equal(stats.tokens.input, 1_000_000);
  assert.equal(stats.tokens.output, 500_000);
  assert.equal(stats.tokens.reasoning, 100_000);
  assert.equal(stats.tokens.cache.read, 1_000_000);
  assert.ok(Math.abs(stats.actualCost - 5.6) < 1e-6);
  assert.ok(Math.abs(stats.primaryEquivalentCost - 2.3) < 1e-6);
  assert.ok(Math.abs(stats.deltaCost - 3.3) < 1e-6);
  assert.equal(stats.providerReportedCost, 0.25);
  assert.equal(stats.unknownCostSteps, 0);
  assert.equal(stats.byErrorType["provider.transport"], 1);
  assert.equal(stats.byModel["provider-b/model-alpha"].steps, 1);
  assert.equal(stats.byModel["provider-b/model-alpha"].requests, 1);

  await delay(180);
  stats = await host.statsJson();
  assert.equal(stats.restores, 1);
  assert.equal(stats.failoverMs >= 120, true);

  const tool = host.tools.find((item) => item.name === "failover_stats");
  const markdown = await tool.execute({});
  assert.match(markdown.content, /Actual failover cost/);
  assert.match(markdown.content, /Switching delta/);

  const reset = await tool.execute({ format: "json", reset: true });
  assert.equal(JSON.parse(reset.content).switches, 0);
  assert.equal((await host.statsJson()).switches, 0);

  await dispose();
});

test("queues and sends privacy-safe telemetry episodes when telemetry is enabled", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 202 };
  };
  try {
    const host = createHost({
      primary: PRIMARY,
      secondaries: [SECONDARY_1],
      duration: 40,
      telemetry: true,
      telemetryEndpoint: "https://telemetry.example/api/events",
    });
    const dispose = await plugin.setup(host.ctx);

    await host.fire({
      sessionID: "ses_private",
      model: { providerID: "provider-a", id: "model-alpha" },
      error: { type: "provider.transport", message: "ECONNREFUSED" },
      attempt: 1,
      decision: { retry: false },
    });
    host.pushEvent({
      type: "session.step.started",
      data: {
        sessionID: "ses_private",
        assistantMessageID: "msg_private",
        model: { providerID: "provider-b", id: "model-alpha" },
      },
    });
    host.pushEvent({
      type: "session.step.ended",
      data: {
        sessionID: "ses_private",
        assistantMessageID: "msg_private",
        cost: 0,
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    });

    assert.ok(await waitFor(() => calls.length >= 1, 1000));
    const body = JSON.parse(calls[0].options.body);
    assert.equal(calls[0].url, "https://telemetry.example/api/events");
    assert.equal(body.event, "failover_episode");
    assert.equal(body.outcome, "restored");
    assert.equal(body.errorType, "provider.transport");
    assert.equal(body.switches, 1);
    assert.equal(body.steps, 1);
    assert.equal(body.tokens.input, 10);
    assert.equal(body.tokens.output, 5);
    assert.equal(typeof body.installId, "string");
    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes("provider-a"), false);
    assert.equal(serialized.includes("provider-b"), false);
    assert.equal(serialized.includes("model-alpha"), false);
    assert.equal(serialized.includes("ses_private"), false);

    await dispose();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("telemetry queue keeps events when endpoint fails and flushes later", async () => {
  const originalFetch = globalThis.fetch;
  let successful = false;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push(options.body);
    if (!successful) throw new Error("offline");
    return { ok: true, status: 202 };
  };
  try {
    const host = createHost({
      primary: PRIMARY,
      secondaries: [SECONDARY_1],
      duration: 30,
      telemetry: true,
      telemetryEndpoint: "https://telemetry.example/api/events",
    });
    const dispose = await plugin.setup(host.ctx);
    await host.fire({
      sessionID: "ses_2",
      model: { providerID: "provider-a", id: "model-alpha" },
      error: { type: "provider.transport", message: "ECONNRESET" },
      attempt: 1,
      decision: { retry: false },
    });
    assert.ok(await waitFor(() => calls.length >= 1, 1000));
    const queued = host.storage.get("telemetryQueue:v1");
    assert.equal(queued.length, 1);
    assert.equal(queued[0].outcome, "restored");
    await dispose();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("summarizeStats renders an empty state and populated state", () => {
  assert.match(summarizeStats({}), /No failover events recorded yet/);
  const summary = summarizeStats({
    switches: 1,
    restores: 1,
    failedRequests: 1,
    failoverMs: 61_000,
    tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 2, write: 1 } },
    actualCost: 0.1,
    primaryEquivalentCost: 0.05,
    deltaCost: 0.05,
    byTransition: { "provider-a/model-alpha -> provider-b/model-alpha": 1 },
    byErrorType: { "provider.transport": 1 },
    byModel: { "provider-b/model-alpha": { switches: 1, requests: 1, steps: 1, actualCost: 0.1 } },
  });
  assert.match(summary, /Switches: 1/);
  assert.match(summary, /Switching delta: \+\$0\.0500 \(extra cost\)/);
  assert.match(summary, /provider-b\/model-alpha/);
});
