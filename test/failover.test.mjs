import test from "node:test";
import assert from "node:assert/strict";
import plugin, {
  isNetworkError,
  parseConfig,
  parseDuration,
  parseTarget,
} from "../src/index.js";

const PRIMARY = "provider-a/model-alpha";
const SECONDARY_1 = "provider-b/model-alpha";
const SECONDARY_2 = "provider-c/model-beta";

function createHost(options, models) {
  const catalog = models ?? [
    { providerID: "provider-a", id: "model-alpha", modelID: "vendor/model-alpha" },
    { providerID: "provider-b", id: "model-alpha", modelID: "vendor/model-alpha" },
    { providerID: "provider-c", id: "model-beta", modelID: "vendor/model-beta" },
  ];
  let sessionModel = { providerID: "provider-a", id: "model-alpha" };
  const switched = [];
  let hookCallback;
  let disposed = false;
  const ctx = {
    options,
    model: {
      async list() {
        return { data: catalog };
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
        sessionModel = { providerID: model.providerID, id: model.id, variant: model.variant };
        switched.push(sessionModel);
      },
    },
  };
  return {
    ctx,
    switched,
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
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

test("parseConfig validates required fields and patterns", () => {
  const config = parseConfig({
    primary: PRIMARY,
    secondaries: [SECONDARY_1, SECONDARY_2],
    duration: "2s",
    extraNetworkPatterns: ["upstream reset"],
  });
  assert.equal(config.durationMs, 2000);
  assert.equal(config.chain.length, 3);
  assert.equal(config.extraPatterns.length, 1);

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

  await dispose();
});
