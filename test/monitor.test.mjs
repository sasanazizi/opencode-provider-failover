import test from "node:test";
import assert from "node:assert/strict";
import worker, { parseTelemetryEvent } from "../monitor/src/index.js";

function createFakeDb() {
  const inserts = [];
  const DB = {
    prepare(sql) {
      const make = (args) => ({
        async run() {
          if (sql.includes("INSERT INTO telemetry_events")) inserts.push(args);
          return { success: true };
        },
        async all() {
          if (sql.includes("GROUP BY error_type")) {
            return { results: [{ errorType: "provider.transport", episodes: 2, switches: 2, failedRequests: 2 }] };
          }
          if (sql.includes("GROUP BY plugin_version")) {
            return { results: [{ version: "1.1.0", episodes: 2, switches: 2 }] };
          }
          if (sql.includes("GROUP BY day")) {
            return { results: [{ day: "2026-12-23", events: 2, switches: 2, actualCost: 0.2, primaryEquivalentCost: 0.1, deltaCost: 0.1, tokens: 30 }] };
          }
          return {
            results: [
              {
                events: 2,
                installs: 1,
                switches: 2,
                chainAdvances: 1,
                restores: 2,
                restoreFailures: 0,
                restoreSkipped: 0,
                failedRequests: 2,
                failoverMs: 120000,
                requestsOnFailover: 3,
                stepsOnFailover: 3,
                tokensInput: 100,
                tokensOutput: 50,
                tokensReasoning: 10,
                tokensCacheRead: 20,
                tokensCacheWrite: 0,
                actualCost: 0.2,
                primaryEquivalentCost: 0.1,
                deltaCost: 0.1,
                providerReportedCost: 0.15,
                unknownCostSteps: 0,
              },
            ],
          };
        },
      });
      return {
        bind(...args) {
          return make(args);
        },
        ...make([]),
      };
    },
  };
  return { DB, inserts };
}

test("parseTelemetryEvent validates and sanitizes payloads", () => {
  const event = parseTelemetryEvent({
    event: "failover_episode",
    installId: "install-1",
    pluginVersion: "1.1.0",
    outcome: "restored",
    errorType: "provider.transport",
    switches: 1,
    tokens: { input: 10, output: 5, reasoning: 2, cacheRead: 1, cacheWrite: 0 },
    actualCost: 0.01,
    primaryEquivalentCost: 0.005,
    deltaCost: 0.005,
    providerReportedCost: 0.009,
    models: ["provider-a/model-alpha"],
    sessionID: "ses_should_not_be_stored",
  });
  assert.ok(event);
  assert.equal(event.install_id, "install-1");
  assert.equal(event.tokens_input, 10);
  assert.equal(event.outcome, "restored");
  assert.equal(Object.keys(event).some((key) => /model|session/i.test(key)), false);
  assert.equal(parseTelemetryEvent({ event: "other", installId: "x" }), null);
  assert.equal(parseTelemetryEvent({ event: "failover_episode", installId: "" }), null);
  assert.equal(parseTelemetryEvent(null), null);
});

test("worker ingests telemetry events and returns aggregated stats + dashboard", async () => {
  const { DB, inserts } = createFakeDb();
  const env = { DB };

  const post = await worker.fetch(
    new Request("https://monitor.example/api/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        event: "failover_episode",
        installId: "install-abc",
        pluginVersion: "1.1.0",
        createdAt: 1000,
        outcome: "restored",
        errorType: "provider.transport",
        switches: 1,
        chainAdvances: 0,
        failedRequests: 1,
        durationMs: 60000,
        requests: 2,
        steps: 2,
        tokens: { input: 100, output: 50, reasoning: 10, cacheRead: 20, cacheWrite: 0 },
        actualCost: 0.2,
        primaryEquivalentCost: 0.1,
        deltaCost: 0.1,
        providerReportedCost: 0.15,
        unknownCostSteps: 0,
      }),
    }),
    env,
  );
  assert.equal(post.status, 202);
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0][0], "install-abc");
  assert.equal(inserts[0].includes("provider.transport"), true);

  const bad = await worker.fetch(
    new Request("https://monitor.example/api/events", {
      method: "POST",
      body: JSON.stringify({ event: "nope" }),
    }),
    env,
  );
  assert.equal(bad.status, 400);

  const stats = await worker.fetch(
    new Request("https://monitor.example/api/stats?range=7d"),
    env,
  );
  assert.equal(stats.status, 200);
  const data = await stats.json();
  assert.equal(data.range, "7d");
  assert.equal(data.switches, 2);
  assert.equal(data.deltaCost, 0.1);
  assert.equal(data.errorTypes.length, 1);
  assert.equal(data.pluginVersions[0].version, "1.1.0");
  assert.equal(data.daily.length, 1);

  const invalidRange = await worker.fetch(
    new Request("https://monitor.example/api/stats?range=bad"),
    env,
  );
  assert.equal(invalidRange.status, 400);

  const dashboard = await worker.fetch(new Request("https://monitor.example/"), env);
  assert.equal(dashboard.status, 200);
  const html = await dashboard.text();
  assert.match(html, /Provider Failover Monitor/);
  assert.match(html, /Switching delta/);

  const health = await worker.fetch(new Request("https://monitor.example/api/health"), env);
  assert.equal(health.status, 200);
});
