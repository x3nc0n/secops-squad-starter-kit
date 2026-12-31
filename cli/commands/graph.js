"use strict";

const { runOperation } = require("../../lib/graph-security/delegated");

function parseOptions(args) {
  const config = {
    tenantId: process.env.SECOPS_GRAPH_TENANT_ID,
    clientId: process.env.SECOPS_GRAPH_CLIENT_ID,
    account: process.env.SECOPS_GRAPH_ACCOUNT,
  };
  const flags = { "--tenant": "tenantId", "--client": "clientId", "--account": "account" };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--graph") continue;
    if (arg === "--device-code") {
      config.deviceCode = true;
    } else if (arg === "--reauthenticate") {
      config.reauthenticate = true;
    } else if (flags[arg] && args[i + 1] && !args[i + 1].startsWith("--")) {
      config[flags[arg]] = args[++i];
    } else {
      throw new Error(`Unknown or incomplete option: ${arg}`);
    }
  }
  return config;
}

async function run(args) {
  const command = args.shift();
  let operation;
  if (command === "connect") {
    operation = "connect";
  } else if (command === "graph" && args.shift() === "incidents") {
    operation = "incidents";
  } else {
    throw new Error("Usage: secops graph incidents [--tenant <id>] [--client <id>] [--account <username>]");
  }
  const config = parseOptions(args);
  if ((config.deviceCode || config.reauthenticate) && operation !== "connect") throw new Error("Interactive sign-in options are only available for connect.");
  const result = await runOperation(config, operation);
  console.log(JSON.stringify(result, null, 2));
}

module.exports = { run, parseOptions };
