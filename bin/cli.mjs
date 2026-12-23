#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { parseConfig, parseTarget } from "../src/index.js";

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = value;
      index += 1;
    }
  }
  return args;
}

function splitList(value) {
  if (Array.isArray(value)) return value;
  return String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function printSnippet(primary, secondaries, duration) {
  const targetText = (target) => {
    const base = `${target.providerID}/${target.id}`;
    return target.variant ? { providerID: target.providerID, id: target.id, variant: target.variant } : base;
  };
  const options = {
    primary: targetText(primary),
    secondaries: secondaries.map(targetText),
    duration,
  };
  const entry = {
    package: "opencode-provider-failover",
    options,
  };
  console.log("\nAdd this object to the \"plugins\" array in your OpenCode config:\n");
  console.log(JSON.stringify(entry, null, 2));
  console.log(
    "\nOr paste the options into an existing entry for opencode-provider-failover.\n",
  );
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] && !argv[0].startsWith("--") ? argv[0] : "setup";
  if (command !== "setup" && command !== "--help" && command !== "-h") {
    throw new Error(`unknown command "${command}" (expected "setup")`);
  }
  if (command === "--help" || command === "-h" || argv.includes("--help") || argv.includes("-h")) {
    console.log("Usage: opencode-provider-failover setup [--primary provider/model] [--secondaries provider/model,provider/model] [--duration 1m]");
    return;
  }

  const args = parseArgs(argv.slice(argv[0]?.startsWith("--") ? 0 : 1));
  let primaryInput = args.primary;
  let secondariesInput = args.secondaries;
  let durationInput = args.duration;

  if (!primaryInput || !secondariesInput) {
    if (!input.isTTY) {
      throw new Error(
        "interactive terminal required; pass --primary and --secondaries (and optionally --duration)",
      );
    }
    const rl = createInterface({ input, output });
    try {
      if (!primaryInput) {
        primaryInput = await rl.question("Primary model (provider/model): ");
      }
      if (!secondariesInput) {
        secondariesInput = await rl.question(
          "Secondary models in failover order (comma-separated provider/model): ",
        );
      }
      if (!durationInput) {
        durationInput = (await rl.question("Restore to primary after [1m]: ")) || "1m";
      }
    } finally {
      rl.close();
    }
  }

  const secondaries = splitList(secondariesInput);
  const raw = {
    primary: primaryInput,
    secondaries,
    duration: durationInput ?? "1m",
  };
  const config = parseConfig(raw);
  if (!Array.isArray(raw.secondaries) || raw.secondaries.length === 0) {
    throw new Error("at least one secondary model is required");
  }
  // Validate every target through the same parser the plugin uses.
  parseTarget(raw.primary, "primary");
  printSnippet(config.primary, config.secondaries, raw.duration);
}

main().catch((err) => {
  console.error(`error: ${err?.message ?? err}`);
  process.exitCode = 1;
});
