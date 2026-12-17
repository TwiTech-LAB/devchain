const { spawn } = require("node:child_process");
const { createServer } = require("node:http");
const { join } = require("node:path");

const SESSION = "6f1c2a9e-3b7d-4e21-9a0c-5d8e7f6a1b2c";
const INHERITED_SESSION = "0b5d4c3a-9e8f-4a7b-8c6d-1e2f3a4b5c6d";

// The script as a subprocess against a loopback recorder: the arguments, the inherited
// environment and the decision to send a write meet only there.
describe("mcp-test-create-epic script", () => {
  const script = join(__dirname, "..", "mcp-test-create-epic.js");
  let server;
  let url;
  let requests;

  function answer({ id, method, params }) {
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: { protocolVersion: params.protocolVersion },
      };
    }
    if (method !== "tools/call") return {};
    const text = params.arguments.title
      ? JSON.stringify({ id: "epic-1" })
      : "VALIDATION_ERROR: title: Required";
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: !params.arguments.title,
        content: [{ type: "text", text }],
      },
    };
  }

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const message = JSON.parse(body);
        requests.push(message);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(answer(message)));
      });
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${server.address().port}/mcp`;
  });
  afterAll(() => new Promise((done) => server.close(done)));

  beforeEach(() => {
    requests = [];
  });

  function run(args, env = {}) {
    const child = spawn(process.execPath, [script, "--url", url, ...args], {
      env: { ...process.env, DEVCHAIN_SESSION_ID: INHERITED_SESSION, ...env },
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdout.resume();
    return new Promise((done) =>
      child.on("close", (status) => done({ status, stderr })),
    );
  }

  it.each([
    ["the retired --path", ["--path", "/project/b"], {}, "--path is retired"],
    [
      "a PROJECT_PATH-only call",
      [],
      { PROJECT_PATH: "/project/b" },
      "--session-id is required",
    ],
  ])(
    "refuses %s before any request, also with an inherited session",
    async (_name, args, env, message) => {
      const result = await run(args, env);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(requests).toEqual([]);
    },
  );

  it("sends both calls for the --session-id session, not the inherited one", async () => {
    const result = await run(["--session-id", SESSION, "--title", "Smoke"]);

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(
      requests
        .filter(({ method }) => method === "tools/call")
        .map(({ params }) => params.arguments),
    ).toEqual([
      { sessionId: SESSION, title: "" },
      { sessionId: SESSION, title: "Smoke" },
    ]);
  });
});
