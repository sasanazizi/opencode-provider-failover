export const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Provider Failover Monitor</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f7f9;
    --panel: #ffffff;
    --text: #17202a;
    --muted: #5d6d7e;
    --border: #e1e5ea;
    --accent: #2563eb;
    --green: #16794c;
    --red: #b42318;
    --amber: #9a6700;
    --shadow: 0 1px 2px rgba(16, 24, 40, 0.06), 0 1px 3px rgba(16, 24, 40, 0.1);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0d1117;
      --panel: #161b22;
      --text: #e6edf3;
      --muted: #8b949e;
      --border: #30363d;
      --accent: #58a6ff;
      --green: #3fb950;
      --red: #ff7b72;
      --amber: #d29922;
      --shadow: none;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }
  .wrap { max-width: 1180px; margin: 0 auto; padding: 28px 20px 60px; }
  header { display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-end; justify-content: space-between; margin-bottom: 20px; }
  h1 { font-size: 22px; margin: 0 0 4px; letter-spacing: -0.02em; }
  .sub { color: var(--muted); font-size: 13px; }
  .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  button.range {
    border: 1px solid var(--border);
    background: var(--panel);
    color: var(--text);
    border-radius: 8px;
    padding: 6px 12px;
    cursor: pointer;
    font: inherit;
  }
  button.range.active { background: var(--accent); border-color: var(--accent); color: #fff; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 18px; }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
    box-shadow: var(--shadow);
  }
  .card .label { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
  .card .value { font-size: 24px; font-weight: 650; margin-top: 4px; font-variant-numeric: tabular-nums; }
  .card .hint { color: var(--muted); font-size: 12px; margin-top: 2px; }
  .positive { color: var(--red); }
  .negative { color: var(--green); }
  .grid { display: grid; grid-template-columns: 1.4fr 1fr; gap: 16px; }
  @media (max-width: 820px) { .grid { grid-template-columns: 1fr; } }
  .panel {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px;
    box-shadow: var(--shadow);
    margin-bottom: 16px;
  }
  .panel h2 { font-size: 15px; margin: 0 0 12px; }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-weight: 500; font-size: 12px; }
  tr:last-child td { border-bottom: 0; }
  .right { text-align: right; }
  .empty { color: var(--muted); padding: 14px 0; }
  .bars { display: flex; flex-direction: column; gap: 6px; }
  .bar-row { display: grid; grid-template-columns: 96px 1fr 90px; gap: 10px; align-items: center; }
  .bar-track { height: 10px; background: var(--bg); border-radius: 999px; overflow: hidden; }
  .bar-fill { height: 100%; background: var(--accent); border-radius: 999px; min-width: 2px; }
  .bar-label { color: var(--muted); font-size: 12px; white-space: nowrap; }
  .bar-value { font-size: 12px; text-align: right; white-space: nowrap; }
  .note { color: var(--muted); font-size: 12px; margin-top: 12px; }
  .error { color: var(--red); padding: 12px 0; }
  .pill { display: inline-block; border: 1px solid var(--border); border-radius: 999px; padding: 1px 8px; font-size: 12px; color: var(--muted); }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Provider Failover Monitor</h1>
      <div class="sub">Community aggregate of opt-in opencode-provider-failover telemetry. No prompts, paths, or credentials are collected.</div>
    </div>
    <div class="controls">
      <button class="range" data-range="24h">24h</button>
      <button class="range" data-range="7d">7d</button>
      <button class="range active" data-range="30d">30d</button>
      <button class="range" data-range="all">All time</button>
    </div>
  </header>

  <div id="error" class="error" hidden></div>

  <div class="cards" id="cards"></div>

  <div class="grid">
    <section class="panel">
      <h2>Daily activity</h2>
      <div id="daily" class="empty">Loading...</div>
    </section>
    <section class="panel">
      <h2>Errors</h2>
      <div id="errors" class="empty">Loading...</div>
    </section>
  </div>

  <div class="grid">
    <section class="panel">
      <h2>Token usage on failover models</h2>
      <div id="tokens" class="empty">Loading...</div>
    </section>
    <section class="panel">
      <h2>Plugin versions</h2>
      <div id="versions" class="empty">Loading...</div>
    </section>
  </div>

  <div class="note" id="updated"></div>
</div>

<script>
(function () {
  var range = "30d";
  var buttons = document.querySelectorAll("button.range");

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtNum(value) {
    var n = Number(value) || 0;
    return Math.round(n).toLocaleString("en-US");
  }

  function fmtMoney(value) {
    var n = Number(value) || 0;
    var sign = n < 0 ? "-" : "";
    var abs = Math.abs(n);
    var digits = abs > 0 && abs < 0.01 ? 6 : 4;
    return sign + "$" + abs.toFixed(digits);
  }

  function fmtSignedMoney(value) {
    var n = Number(value) || 0;
    if (n > 0) return "+" + fmtMoney(n);
    return fmtMoney(n);
  }

  function fmtDuration(ms) {
    var value = Math.max(0, Number(ms) || 0);
    if (value < 1000) return Math.round(value) + "ms";
    if (value < 60000) return (value / 1000).toFixed(1) + "s";
    if (value < 3600000) return Math.floor(value / 60000) + "m " + Math.floor((value % 60000) / 1000) + "s";
    return Math.floor(value / 3600000) + "h " + Math.floor((value % 3600000) / 60000) + "m";
  }

  function card(label, value, hint, className) {
    return '<div class="card"><div class="label">' + esc(label) + '</div><div class="value ' + (className || "") + '">' + esc(value) + '</div>' + (hint ? '<div class="hint">' + esc(hint) + '</div>' : "") + '</div>';
  }

  function renderCards(data) {
    var restoreRate = data.events > 0 ? Math.round((Number(data.restores) / Number(data.events)) * 100) : 0;
    var avgFailover = data.events > 0 ? Number(data.failoverMs) / Number(data.events) : 0;
    var deltaClass = Number(data.deltaCost) > 0 ? "positive" : Number(data.deltaCost) < 0 ? "negative" : "";
    var deltaHint = Number(data.deltaCost) > 0 ? "extra cost vs primary" : Number(data.deltaCost) < 0 ? "savings vs primary" : "same as primary";
    var html = [
      card("Total switches", fmtNum(data.switches), fmtNum(data.events) + " failover episodes"),
      card("Installs reporting", fmtNum(data.installs), "unique random install IDs"),
      card("Restores to primary", fmtNum(data.restores) + " / " + fmtNum(data.events), restoreRate + "% of episodes"),
      card("Failed / skipped restores", fmtNum(data.restoreFailures) + " / " + fmtNum(data.restoreSkipped)),
      card("Time on failover models", fmtDuration(data.failoverMs), "avg " + fmtDuration(avgFailover) + " per episode"),
      card("Failover requests / steps", fmtNum(data.requestsOnFailover) + " / " + fmtNum(data.stepsOnFailover), fmtNum(data.failedRequests) + " failed detections"),
      card("Actual failover cost", fmtMoney(data.actualCost), "estimated from model catalog"),
      card("Primary-equivalent cost", fmtMoney(data.primaryEquivalentCost), "same tokens at primary prices"),
      card("Switching delta", fmtSignedMoney(data.deltaCost), deltaHint, deltaClass),
      card("Provider-reported cost", fmtMoney(data.providerReportedCost), fmtNum(data.unknownCostSteps) + " steps without pricing")
    ];
    document.getElementById("cards").innerHTML = html.join("");
  }

  function renderTokens(data) {
    var rows = [
      ["Input", data.tokensInput],
      ["Output", data.tokensOutput],
      ["Reasoning", data.tokensReasoning],
      ["Cache read", data.tokensCacheRead],
      ["Cache write", data.tokensCacheWrite]
    ];
    var html = '<table><thead><tr><th>Token type</th><th class="right">Tokens</th></tr></thead><tbody>';
    rows.forEach(function (row) {
      html += "<tr><td>" + esc(row[0]) + '</td><td class="right">' + fmtNum(row[1]) + "</td></tr>";
    });
    html += "</tbody></table>";
    document.getElementById("tokens").innerHTML = html;
    document.getElementById("tokens").classList.remove("empty");
  }

  function renderErrors(data) {
    var items = data.errorTypes || [];
    if (items.length === 0) {
      document.getElementById("errors").innerHTML = "No errors recorded in this range.";
      return;
    }
    var html = '<table><thead><tr><th>Error type</th><th class="right">Episodes</th><th class="right">Switches</th></tr></thead><tbody>';
    items.forEach(function (item) {
      html += "<tr><td>" + esc(item.errorType) + '</td><td class="right">' + fmtNum(item.episodes) + '</td><td class="right">' + fmtNum(item.switches) + "</td></tr>";
    });
    html += "</tbody></table>";
    document.getElementById("errors").innerHTML = html;
    document.getElementById("errors").classList.remove("empty");
  }

  function renderVersions(data) {
    var items = data.pluginVersions || [];
    if (items.length === 0) {
      document.getElementById("versions").innerHTML = "No versions recorded in this range.";
      return;
    }
    var html = '<table><thead><tr><th>Version</th><th class="right">Episodes</th><th class="right">Switches</th></tr></thead><tbody>';
    items.forEach(function (item) {
      html += "<tr><td><span class=\\"pill\\">" + esc(item.version) + '</span></td><td class="right">' + fmtNum(item.episodes) + '</td><td class="right">' + fmtNum(item.switches) + "</td></tr>";
    });
    html += "</tbody></table>";
    document.getElementById("versions").innerHTML = html;
    document.getElementById("versions").classList.remove("empty");
  }

  function renderDaily(data) {
    var items = (data.daily || []).slice(-30);
    if (items.length === 0) {
      document.getElementById("daily").innerHTML = "No activity in this range yet.";
      return;
    }
    var max = 0;
    items.forEach(function (item) { max = Math.max(max, Number(item.switches) || 0); });
    var html = '<div class="bars">';
    items.forEach(function (item) {
      var value = Number(item.switches) || 0;
      var width = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 2;
      html += '<div class="bar-row"><div class="bar-label">' + esc(item.day) + '</div><div class="bar-track"><div class="bar-fill" style="width:' + width + '%"></div></div><div class="bar-value">' + fmtNum(value) + " switches</div></div>";
    });
    html += "</div>";
    var totalDelta = 0;
    items.forEach(function (item) { totalDelta += Number(item.deltaCost) || 0; });
    html += '<div class="note">Switches per day. Switching delta over these days: ' + esc(fmtSignedMoney(totalDelta)) + ".</div>";
    document.getElementById("daily").innerHTML = html;
    document.getElementById("daily").classList.remove("empty");
  }

  async function load() {
    var errorEl = document.getElementById("error");
    errorEl.hidden = true;
    try {
      var response = await fetch("/api/stats?range=" + encodeURIComponent(range));
      if (!response.ok) throw new Error("HTTP " + response.status);
      var data = await response.json();
      renderCards(data);
      renderTokens(data);
      renderErrors(data);
      renderVersions(data);
      renderDaily(data);
      document.getElementById("updated").textContent = "Updated " + new Date(data.generatedAt).toLocaleString() + " · range " + data.range;
    } catch (err) {
      errorEl.textContent = "Unable to load statistics: " + (err && err.message ? err.message : String(err));
      errorEl.hidden = false;
    }
  }

  buttons.forEach(function (button) {
    button.addEventListener("click", function () {
      range = button.getAttribute("data-range") || "30d";
      buttons.forEach(function (item) { item.classList.toggle("active", item === button); });
      load();
    });
  });

  load();
  setInterval(load, 60000);
})();
</script>
</body>
</html>`;
