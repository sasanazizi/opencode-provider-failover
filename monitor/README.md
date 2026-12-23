# Failover Monitor (Cloudflare Worker + D1)

Public dashboard and telemetry endpoint for `opencode-provider-failover`.

- `POST /api/events` — accepts anonymous opt-in failover episode events from the plugin.
- `GET /api/stats?range=24h|7d|30d|all` — aggregated JSON used by the dashboard.
- `GET /` — public dashboard.

No prompts, file paths, credentials, session IDs, or provider/model names are accepted or stored. The plugin sends only aggregate episode metrics (switches, tokens, costs, duration, error type, random install ID, plugin version).

## Local development

```bash
cd monitor
npm install
npx wrangler d1 execute opencode-provider-failover-telemetry --local --file=./schema.sql
npx wrangler dev --local
```

## Deploy

```bash
cd monitor
npm install
npx wrangler login
npx wrangler d1 create opencode-provider-failover-telemetry
```

Copy the printed `database_id` into `wrangler.toml`, replacing `REPLACE_WITH_D1_DATABASE_ID`, then:

```bash
npx wrangler d1 execute opencode-provider-failover-telemetry --remote --file=./schema.sql
npx wrangler deploy
```

After deploy, the Worker URL serves the dashboard. The current public deployment is:

- Dashboard: `https://opencode-provider-failover-monitor.sasan-azizi-sasan7359.workers.dev/`
- Telemetry endpoint: `https://opencode-provider-failover-monitor.sasan-azizi-sasan7359.workers.dev/api/events`

Enable telemetry in the plugin config (opt-in):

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

`telemetryEndpoint` is optional and defaults to the public collector above; set it when self-hosting the monitor.
