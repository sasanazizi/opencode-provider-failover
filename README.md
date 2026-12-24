# opencode-provider-failover

An [OpenCode](https://opencode.ai) V2 plugin that switches a session to a secondary provider/model when the primary model fails with a network error, retries immediately, and restores the primary model after a configurable duration.

It is intentionally provider-agnostic. You choose the primary and secondary targets at runtime through plugin options. The package contains no provider IDs, model IDs, API keys, or credentials.

## Behavior

- Watches the OpenCode `retry` hook for failures on the configured models.
- Recognizes transport/network failures, timeouts, connection resets/refusals/closures, DNS/TLS failures, wrapped provider connection errors, and HTTP `408`/`502`/`503`/`504` responses.
- On a network error:
  1. Retries the same model up to `retryAttempts` times (default `0`, meaning switch immediately) before failing over.
  2. Switches the session to the next configured target (primary -> first secondary -> additional secondaries).
  3. Retries immediately so the current task continues.
  4. After `duration` (default `60s`), checks whether the primary model is available again with a small probe request (`ctx.generate.text`). If the probe succeeds, it restores the primary model; if it fails, the session stays on the failover model and the probe is retried after another `duration`, so an unavailable primary does not cause a switch loop.
- Restoring changes the session model from its next model call onward, so it works even while the agent is in the middle of a task.
- If you manually change the session model during failover, the timer will not override your choice.
- Non-network errors (for example rate limits or invalid requests) are left to OpenCode's normal handling.
- Local monitoring always records switches, restores, tokens, and estimated failover cost, exposed through the `failover_stats` tool.
- Optional opt-in anonymous aggregate telemetry feeds a public dashboard.

## Install and configure

Add the plugin with options to your global or project `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-provider-failover",
      "options": {
        "primary": "provider-a/model-alpha",
        "secondaries": [
          "provider-b/model-alpha",
          "provider-c/model-beta"
        ],
        "duration": "1m"
      }
    }
  ]
}
```

`primary` and every entry in `secondaries` use the same OpenCode model reference format shown by `opencode models`: `providerID/modelID`.

OpenCode reads plugin options each time the plugin loads in a location/project. You can set different primary and secondary models in global config or per project.

Provider credentials are handled entirely by OpenCode's normal provider setup (`/connect`, environment variables, or your provider configuration). This plugin never reads, stores, or logs credentials.

### Interactive setup helper

The package also ships a small CLI that asks for the primary model, secondary models, and restore duration, then prints the config object to paste into `opencode.json(c)`:

```bash
npx opencode-provider-failover setup
```

You can also pass the values directly:

```bash
npx opencode-provider-failover setup \
  --primary provider-a/model-alpha \
  --secondaries provider-b/model-alpha,provider-c/model-beta \
  --duration 1m
```

## Options

| Option | Required | Description |
| --- | --- | --- |
| `primary` | Yes | Primary target. String `"providerID/modelID"` or object `{ "provider": "providerID", "model": "modelID", "variant": "high" }`. `providerID`/`id`/`modelID` and `model` are accepted in object form. |
| `secondaries` | Yes | Ordered list of failover targets (one or more), same format as `primary`. |
| `duration` / `durationMs` | No | Time to stay on failover targets before checking whether the primary is available again (and interval between availability checks while it stays unavailable). Number of milliseconds or a duration string such as `"60s"`, `"1m"`, `"1h"`. Default: `"60s"` (`60000`). |
| `retryAttempts` / `retries` | No | Number of retry attempts on the current model's own retry budget before switching to the next target. Non-negative integer, `0`–`100`. Default: `0` (switch on the first network error). For example `2` means retry the failing model on attempts 1 and 2, then switch on attempt 3. |
| `extraNetworkPatterns` | No | Array of extra case-insensitive regular expression strings to treat as network errors when matched against the error message or response body. |
| `telemetry` | No | Set to `true` to opt in to anonymous aggregate episode telemetry for the public dashboard. Default: `false`. |
| `telemetryEndpoint` | No | Optional override for the telemetry collector URL (`POST /api/events`). Defaults to the public dashboard collector. |

## Monitoring

### Local statistics

The plugin registers a `failover_stats` tool. Ask OpenCode to call it (for example: "show my failover stats") to see:

- switches and chain advances
- restores, failed restores, skipped restores
- failed requests and error types
- time spent on failover models
- requests, steps, and token usage on failover models (input, output, reasoning, cache read/write)
- **actual failover cost**: tokens × secondary model catalog pricing
- **primary-equivalent cost**: the same tokens × primary model pricing
- **switching delta**: actual − primary-equivalent (positive means extra cost, negative means savings)
- provider-reported cost when available, and steps with missing pricing metadata
- breakdowns by transition, error type, and failover model

Costs are estimates based on the OpenCode model catalog pricing and are displayed in USD. The tool accepts `{ "format": "json" }` and `{ "reset": true }` options.

### Public dashboard (opt-in telemetry)

Dashboard: https://opencode-provider-failover-monitor.sasan-azizi-sasan7359.workers.dev/

When `telemetry: true`, the plugin queues one anonymous event per completed failover episode and uploads it to the collector. Failed uploads are kept in a bounded local queue and retried later. `telemetryEndpoint` can override the default collector URL, for example when self-hosting the monitor.

```jsonc
{
  "package": "opencode-provider-failover",
  "options": {
    "primary": "provider-a/model-alpha",
    "secondaries": ["provider-b/model-alpha"],
    "telemetry": true
  }
}
```

Privacy properties:

- No prompts, messages, file paths, credentials, API keys, session IDs, provider IDs, or model IDs are sent.
- Each install gets a random UUID stored locally.
- Events contain only aggregate metrics: switches, tokens, estimated costs, duration, outcome, error type category, plugin version, and random install ID.
- Telemetry is disabled by default.

The dashboard shows total switches, reporting installs, restore success rate, failover duration, token usage, actual vs primary-equivalent cost, switching delta, error type breakdown, plugin version distribution, and daily activity.

The collector and dashboard live in [`monitor/`](./monitor/README.md) and run on Cloudflare Workers + D1. See that README for deployment instructions and the endpoint URL.

### Object form with variants

```jsonc
{
  "primary": { "provider": "provider-a", "model": "model-alpha", "variant": "high" },
  "secondaries": [
    { "provider": "provider-b", "model": "model-alpha" }
  ],
  "duration": "60s"
}
```

## Development

```bash
npm test
npm run check
```

## Publishing

### Automatic publishing (GitHub Actions)

Pushing to `main` runs `.github/workflows/publish.yml`. It runs the tests and publishes the package when the version in `package.json` is not already on npm:

1. Bump `version` in `package.json` (for example `npm version patch --no-git-tag-version`).
2. Commit and push to `main`.
3. The workflow publishes the new version to npm with provenance.

Pushes that do not change the version are skipped cleanly without failing the workflow.

#### Authentication

The workflow uses **npm Trusted Publishing (OIDC)** with no long-lived npm token.

One-time setup on npmjs.com:

1. Open the package settings for `opencode-provider-failover`.
2. Add a Trusted Publisher:
   - Publisher: GitHub Actions
   - Repository: `sasanazizi/opencode-provider-failover`
   - Workflow filename: `publish.yml`
   - Environment: leave empty
   - Permission: allow publish
3. Do not set `NODE_AUTH_TOKEN` or `NPM_TOKEN`; the workflow grants `id-token: write` and uses the latest npm CLI to mint a short-lived OIDC token during the run.

### Manual publishing

```bash
npm login
npm publish --access public
```

Before publishing, verify that your `opencode.json(c)` is not tracked in this repository and that no local configuration or credentials are present in the package:

```bash
npm pack --dry-run
```

## License

MIT
