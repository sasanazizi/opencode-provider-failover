import { DASHBOARD_HTML } from "./dashboard.js";

const MAX_BODY_BYTES = 8192;
const RANGES = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  all: 0,
};

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...CORS_HEADERS,
    },
  });
}

function htmlResponse(html) {
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
    },
  });
}

function finiteNumber(value, max = 1e12) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(number, max);
}

function integer(value, max = 1e9) {
  return Math.round(finiteNumber(value, max));
}

function boundedText(value, maxLength, fallback = "unknown") {
  if (typeof value !== "string") return fallback;
  const text = value.trim();
  if (text === "") return fallback;
  return text.slice(0, maxLength);
}

export function parseTelemetryEvent(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  if (input.event !== "failover_episode") return null;
  const installId = boundedText(input.installId, 64, "");
  if (!installId) return null;

  const tokens = input.tokens && typeof input.tokens === "object" ? input.tokens : {};
  const outcome = ["restored", "skipped", "failed"].includes(input.outcome)
    ? input.outcome
    : "failed";
  const createdAt = integer(input.createdAt, 9e15) || Date.now();

  return {
    install_id: installId,
    plugin_version: boundedText(input.pluginVersion, 32, "unknown"),
    created_at: createdAt,
    received_at: Date.now(),
    outcome,
    error_type: boundedText(input.errorType, 64, "unknown"),
    switches: integer(input.switches),
    chain_advances: integer(input.chainAdvances),
    failed_requests: integer(input.failedRequests),
    duration_ms: integer(input.durationMs),
    requests: integer(input.requests),
    steps: integer(input.steps),
    tokens_input: integer(tokens.input),
    tokens_output: integer(tokens.output),
    tokens_reasoning: integer(tokens.reasoning),
    tokens_cache_read: integer(tokens.cacheRead),
    tokens_cache_write: integer(tokens.cacheWrite),
    actual_cost: finiteNumber(input.actualCost, 1e9),
    primary_equivalent_cost: finiteNumber(input.primaryEquivalentCost, 1e9),
    delta_cost: finiteNumber(input.deltaCost, 1e9),
    provider_reported_cost: finiteNumber(input.providerReportedCost, 1e9),
    unknown_cost_steps: integer(input.unknownCostSteps),
  };
}

function rangeFilter(range, now = Date.now()) {
  const duration = RANGES[range] ?? RANGES["30d"];
  return duration > 0 ? now - duration : 0;
}

function totalsQuery(cutoff) {
  const where = cutoff > 0 ? "WHERE received_at >= ?" : "";
  return {
    sql: `
      SELECT
        COUNT(*) AS events,
        COUNT(DISTINCT install_id) AS installs,
        COALESCE(SUM(switches), 0) AS switches,
        COALESCE(SUM(chain_advances), 0) AS chainAdvances,
        COALESCE(SUM(CASE WHEN outcome = 'restored' THEN 1 ELSE 0 END), 0) AS restores,
        COALESCE(SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END), 0) AS restoreFailures,
        COALESCE(SUM(CASE WHEN outcome = 'skipped' THEN 1 ELSE 0 END), 0) AS restoreSkipped,
        COALESCE(SUM(failed_requests), 0) AS failedRequests,
        COALESCE(SUM(duration_ms), 0) AS failoverMs,
        COALESCE(SUM(requests), 0) AS requestsOnFailover,
        COALESCE(SUM(steps), 0) AS stepsOnFailover,
        COALESCE(SUM(tokens_input), 0) AS tokensInput,
        COALESCE(SUM(tokens_output), 0) AS tokensOutput,
        COALESCE(SUM(tokens_reasoning), 0) AS tokensReasoning,
        COALESCE(SUM(tokens_cache_read), 0) AS tokensCacheRead,
        COALESCE(SUM(tokens_cache_write), 0) AS tokensCacheWrite,
        COALESCE(SUM(actual_cost), 0) AS actualCost,
        COALESCE(SUM(primary_equivalent_cost), 0) AS primaryEquivalentCost,
        COALESCE(SUM(delta_cost), 0) AS deltaCost,
        COALESCE(SUM(provider_reported_cost), 0) AS providerReportedCost,
        COALESCE(SUM(unknown_cost_steps), 0) AS unknownCostSteps
      FROM telemetry_events
      ${where}
    `,
    cutoff,
  };
}

function errorBreakdownQuery(cutoff) {
  const where = cutoff > 0 ? "WHERE received_at >= ?" : "";
  return {
    sql: `
      SELECT
        error_type AS errorType,
        COUNT(*) AS episodes,
        COALESCE(SUM(switches), 0) AS switches,
        COALESCE(SUM(failed_requests), 0) AS failedRequests
      FROM telemetry_events
      ${where}
      GROUP BY error_type
      ORDER BY episodes DESC, error_type ASC
      LIMIT 25
    `,
    cutoff,
  };
}

function versionBreakdownQuery(cutoff) {
  const where = cutoff > 0 ? "WHERE received_at >= ?" : "";
  return {
    sql: `
      SELECT
        plugin_version AS version,
        COUNT(*) AS episodes,
        COALESCE(SUM(switches), 0) AS switches
      FROM telemetry_events
      ${where}
      GROUP BY plugin_version
      ORDER BY episodes DESC, plugin_version ASC
      LIMIT 25
    `,
    cutoff,
  };
}

function dailyQuery(cutoff) {
  const where = cutoff > 0 ? "WHERE received_at >= ?" : "";
  return {
    sql: `
      SELECT
        strftime('%Y-%m-%d', received_at / 1000, 'unixepoch') AS day,
        COUNT(*) AS events,
        COALESCE(SUM(switches), 0) AS switches,
        COALESCE(SUM(actual_cost), 0) AS actualCost,
        COALESCE(SUM(primary_equivalent_cost), 0) AS primaryEquivalentCost,
        COALESCE(SUM(delta_cost), 0) AS deltaCost,
        COALESCE(SUM(tokens_input + tokens_output + tokens_reasoning), 0) AS tokens
      FROM telemetry_events
      ${where}
      GROUP BY day
      ORDER BY day ASC
      LIMIT 120
    `,
    cutoff,
  };
}

async function queryAll(db, query) {
  const statement = db.prepare(query.sql);
  const result = query.cutoff > 0 ? await statement.bind(query.cutoff).all() : await statement.all();
  return result.results ?? [];
}

async function handleStats(request, env) {
  const url = new URL(request.url);
  const range = url.searchParams.get("range") ?? "30d";
  if (!(range in RANGES)) return jsonResponse({ error: "invalid range" }, 400);
  if (!env.DB) return jsonResponse({ error: "telemetry database is not configured" }, 500);

  const cutoff = rangeFilter(range);
  const [totalsRows, errors, versions, daily] = await Promise.all([
    queryAll(env.DB, totalsQuery(cutoff)),
    queryAll(env.DB, errorBreakdownQuery(cutoff)),
    queryAll(env.DB, versionBreakdownQuery(cutoff)),
    queryAll(env.DB, dailyQuery(cutoff)),
  ]);
  const totals = totalsRows[0] ?? {};

  return jsonResponse({
    range,
    generatedAt: Date.now(),
    ...totals,
    errorTypes: errors,
    pluginVersions: versions,
    daily,
  });
}

async function handleEvents(request, env) {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY_BYTES) return jsonResponse({ error: "payload too large" }, 413);
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    return jsonResponse({ error: "payload too large" }, 413);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return jsonResponse({ error: "invalid json" }, 400);
  }
  const event = parseTelemetryEvent(body);
  if (!event) return jsonResponse({ error: "invalid event" }, 400);
  if (!env.DB) return jsonResponse({ error: "telemetry database is not configured" }, 500);

  await env.DB.prepare(
    `INSERT INTO telemetry_events (
      install_id, plugin_version, created_at, received_at, outcome, error_type,
      switches, chain_advances, failed_requests, duration_ms, requests, steps,
      tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
      actual_cost, primary_equivalent_cost, delta_cost, provider_reported_cost, unknown_cost_steps
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      event.install_id,
      event.plugin_version,
      event.created_at,
      event.received_at,
      event.outcome,
      event.error_type,
      event.switches,
      event.chain_advances,
      event.failed_requests,
      event.duration_ms,
      event.requests,
      event.steps,
      event.tokens_input,
      event.tokens_output,
      event.tokens_reasoning,
      event.tokens_cache_read,
      event.tokens_cache_write,
      event.actual_cost,
      event.primary_equivalent_cost,
      event.delta_cost,
      event.provider_reported_cost,
      event.unknown_cost_steps,
    )
    .run();

  return jsonResponse({ ok: true }, 202);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    if (url.pathname === "/api/health" && request.method === "GET") {
      return jsonResponse({ ok: true });
    }
    if (url.pathname === "/api/events" && request.method === "POST") {
      return handleEvents(request, env);
    }
    if (url.pathname === "/api/stats" && request.method === "GET") {
      return handleStats(request, env);
    }
    if (url.pathname === "/" && request.method === "GET") {
      return htmlResponse(DASHBOARD_HTML);
    }
    return jsonResponse({ error: "not found" }, 404);
  },
};
