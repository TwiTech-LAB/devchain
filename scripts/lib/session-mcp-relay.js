"use strict";

// This file also runs from the user's data directory after the CLI checkout is gone.
// Use only Node built-ins. Stdout belongs exclusively to the MCP client.
const { createInterface } = require("node:readline");

function connection() {
  const track = process.env.DEVCHAIN_MCP_TRACK_ID;
  if (track === undefined) return { url: process.argv[2], headers: {} };
  const id = process.env.DEVCHAIN_SESSION_ID;
  if (!/^[\da-f-]{36}$/i.test(track) || !process.env.DEVCHAIN_API_URL) {
    throw new Error("Missing session routing information");
  }
  return {
    url: process.env.DEVCHAIN_API_URL + "/mcp/track/" + track,
    headers: id ? { "x-devchain-session-id": id } : {},
  };
}

async function exchange(message) {
  // The HTTP endpoint is stateless and sends no server requests.
  if (!message.method || message.id === undefined) return;
  const { url, headers } = connection();
  const version =
    message.params?._meta?.["io.modelcontextprotocol/protocolVersion"];
  if (version) {
    headers["mcp-protocol-version"] = version;
    headers["mcp-method"] = message.method;
    if (message.params.name) headers["mcp-name"] = message.params.name;
  }
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(message),
    redirect: "error",
  });
  const reply = await response.json();
  if (reply.jsonrpc !== "2.0" || reply.id !== message.id)
    throw new Error("Invalid MCP response");
  process.stdout.write(JSON.stringify(reply) + "\n");
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  let message;
  try {
    message = JSON.parse(line);
    await exchange(message);
  } catch {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: message?.id ?? null,
        error: { code: -32603, message: "DevChain MCP request failed." },
      }) + "\n",
    );
  }
});
