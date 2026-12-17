# DevChain Operator helper

Cloud agents should keep the host’s proxy and TLS settings (no `env -i`). If pairing fails, check `https://api.devchain.cc/ready` with Node’s `fetch` (expect 200).

Run the setup command from DevChain on the machine that runs your MCP client. The installer supports glibc Linux and macOS on x64 and arm64. It installs under `~/.devchain-helper/`, uses an existing Node.js 22 or newer when available, and verifies its pinned Node.js download when needed. The setup command requires `curl`, `tar`, and either `sha256sum` or `shasum`.

The helper is a Node.js 22+ MCP server. It serves MCP over stdio or over HTTP on `127.0.0.1`. Enrollment prints the safety code and the setup for both transports. Approve the helper in DevChain after you verify the safety code. To enroll an existing installation, run `devchain-operator-helper enroll` with the setup offer in `DEVCHAIN_HELPER_OFFER` or on stdin. [Claude Code](https://code.claude.com/docs/en/mcp) · [Codex](https://developers.openai.com/codex/mcp) · [Cursor](https://cursor.com/guides/coding-agent-mcp)

**Warning.** An approved helper can read and change every project on Home and its VMs. Existing Operator MCP restrictions still apply. Any process that runs as the helper's OS user can use the helper.

Use `devchain-operator-helper status` to check approval. Clients start the stdio helper with `devchain-operator-helper serve`. When several Home profiles exist, use `--instance <instanceId>` with either command. Each profile keeps its private identity and cached tool list under `~/.devchain-helper/<instanceId>/`.

For an MCP client on the same computer that can send a request header, run `devchain-operator-helper serve-http --instance <instanceId> --port <port>`. The helper reads its token from `DEVCHAIN_HELPER_HTTP_TOKEN`: 32 random bytes as 64 hex characters. The client connects to `http://127.0.0.1:<port>/mcp` and sends `Authorization: Bearer <token>`. In the client entry, use an environment reference for the token. Do not put the token in a command argument, in the terminal output or in a file.

A variable that you export in one terminal does not reach a client that you start from another terminal. Start the helper and the client from one shell:

```bash
export DEVCHAIN_HELPER_HTTP_TOKEN="$(head -c 32 /dev/urandom | od -An -v -tx1 | tr -d ' \n')"
~/.devchain-helper/bin/devchain-operator-helper serve-http --instance <instanceId> --port <port> &
# Wait for the ready message, then start the client from this shell.
```

Use a different token for each listener. To stop, exit the client first. Then stop the helper with Ctrl+C or `SIGTERM`. To rotate the token, stop both and start them again with a new token.

**Warning.** The hop from the client to the helper is not encrypted. Other processes of the same OS user can read the helper's environment. If the helper stops, another local process can listen on the same port and receive the token from the client.

Build the package from the workspace with `pnpm --filter devchain-operator-helper build`. The build emits `dist/helper.mjs` and `dist/helper-install-pins.json`. DevChain embeds the pins and verifies the helper and `install.sh` before running the installer.
