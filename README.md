# opencode-provider-failover

An [OpenCode](https://opencode.ai) V2 plugin that switches a session to a secondary provider/model when the primary model fails with a network error, retries immediately, and restores the primary model after a configurable duration.

It is intentionally provider-agnostic. You choose the primary and secondary targets at runtime through plugin options. The package contains no provider IDs, model IDs, API keys, or credentials.

## Behavior

- Watches the OpenCode `retry` hook for failures on the configured models.
- Recognizes transport/network failures, timeouts, connection resets/refusals/closures, DNS/TLS failures, wrapped provider connection errors, and HTTP `408`/`502`/`503`/`504` responses.
- On a network error:
  1. Switches the session to the next configured target (primary -> first secondary -> additional secondaries).
  2. Retries immediately so the current task continues.
  3. Restores the primary model after `duration` (default `60s`).
- Restoring changes the session model from its next model call onward, so it works even while the agent is in the middle of a task.
- If you manually change the session model during failover, the timer will not override your choice.
- Non-network errors (for example rate limits or invalid requests) are left to OpenCode's normal handling.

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
| `duration` / `durationMs` | No | Time to stay on failover targets before restoring the primary. Number of milliseconds or a duration string such as `"60s"`, `"1m"`, `"1h"`. Default: `"60s"` (`60000`). |
| `extraNetworkPatterns` | No | Array of extra case-insensitive regular expression strings to treat as network errors when matched against the error message or response body. |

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
