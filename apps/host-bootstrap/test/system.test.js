"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createSystem } = require("../lib/system");

const { run } = createSystem();
const URL = "https://u:s3cr3t@r.example/";

async function failureOf(args, options) {
  return run("sh", args, options).then(
    () => assert.fail("the command succeeded"),
    (error) => error.message,
  );
}

test("a failed command without stderr does not repeat its arguments", async () => {
  assert.equal(
    await failureOf(["-c", "exit 1", URL]),
    "sh -c failed: exit code 1",
  );
  assert.equal(
    await failureOf(["-c", "exec sleep 5", URL], { timeoutMs: 50 }),
    "sh -c failed: timed out",
  );
});

test("stderr keeps its text without the credentials of a URL", async () => {
  for (const url of [URL, "https://s3cr3t@r.example/"]) {
    assert.equal(
      await failureOf(["-c", 'echo "cannot GET $1" >&2; exit 1', "sh", url]),
      "sh -c failed: cannot GET https://r.example/",
    );
  }
});
