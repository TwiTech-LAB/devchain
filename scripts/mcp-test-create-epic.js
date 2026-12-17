#!/usr/bin/env node
'use strict';

/**
 * Simple HTTP test script for the Devchain MCP endpoint.
 *
 * - Initializes an MCP session
 * - Calls devchain_create_epic twice:
 *   1) With an empty title to verify validation error surfaces (shows full error response)
 *   2) With a valid title to verify success path (shows full success response)
 *
 * Usage:
 *   node scripts/mcp-test-create-epic.js --session-id SESSION_ID [--url http://127.0.0.1:3000/mcp] [--title "My Epic"]
 *
 * Examples:
 *   # Test with auto-generated title
 *   node scripts/mcp-test-create-epic.js --session-id SESSION_ID
 *
 *   # Test with custom title
 *   node scripts/mcp-test-create-epic.js --session-id SESSION_ID --title "Implement new feature"
 *
 *   # Test with custom URL
 *   node scripts/mcp-test-create-epic.js --session-id SESSION_ID --url http://localhost:4000/mcp
 *
 * Notes:
 * - The Local App must be running and exposing /mcp.
 * - Use an active DevChain session ID from the target project. The session selects the project
 *   that gets the epic, so the script takes it only from --session-id, never from the environment.
 * - If --title is not provided, a timestamp-based title will be auto-generated.
 */

const DEFAULT_URL = process.env.MCP_URL || 'http://127.0.0.1:3000/mcp';

function getArg(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return fallback;
}

async function postJson(url, payload, sessionId) {
  // The SDK's Streamable HTTP transport requires clients to accept both
  // JSON responses and SSE streams.
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  return res;
}

function extractFirstTextContent(mcpResult) {
  const content = mcpResult && mcpResult.content;
  if (Array.isArray(content)) {
    const firstText = content.find((c) => c && c.type === 'text' && typeof c.text === 'string');
    return firstText ? firstText.text : null;
  }
  return null;
}

async function main() {
  const url = getArg('--url', DEFAULT_URL);
  const devchainSessionId = getArg('--session-id', null);
  const providedTitle = getArg('--title', null);

  // The session is the write target. An inherited DEVCHAIN_SESSION_ID must not select it, or the
  // retired --path and PROJECT_PATH forms would create the epic in the caller's own project.
  if (process.argv.some((arg) => arg === '--path' || arg.startsWith('--path='))) {
    throw new Error(
      '--path is retired. Pass --session-id with an active DevChain session ID of the target project.',
    );
  }
  if (!devchainSessionId || devchainSessionId.length < 8) {
    throw new Error(
      '--session-id is required: an active DevChain session ID of the target project, or its 8+ character prefix. The script does not read DEVCHAIN_SESSION_ID or PROJECT_PATH.',
    );
  }

  const validTitle = providedTitle || `Test Epic ${new Date().toISOString()}`;

  console.log(`[MCP] Initializing at ${url}`);
  const initPayload = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'devchain-mcp-test', version: '0.1.0' },
      capabilities: {},
    },
  };
  const initRes = await postJson(url, initPayload);
  const sessionId = initRes.headers.get('mcp-session-id') || initRes.headers.get('Mcp-Session-Id');
  const initBody = await initRes.json();
  if (!initRes.ok || !initBody.result || initBody.error) {
    throw new Error(`MCP initialize failed: ${JSON.stringify(initBody)}`);
  }
  console.log(`[MCP] Initialized. Session: ${sessionId || '<none>'}`);

  // Send initialized notification (some servers expect this after initialize)
  try {
    await postJson(url, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, sessionId);
  } catch {}

  // 1) Error case: empty title
  console.log('\n[MCP] Calling devchain_create_epic with empty title (expect validation error)');
  const badCall = {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'devchain_create_epic',
      arguments: { sessionId: devchainSessionId, title: '' },
    },
  };
  const badRes = await postJson(url, badCall, sessionId);
  const badBodyText = await badRes.text();
  console.log('[RESPONSE] Status:', badRes.status);
  console.log('[RESPONSE] Full body:');
  console.log(badBodyText);

  const badResult = JSON.parse(badBodyText).result;
  if (
    !badRes.ok ||
    !badResult?.isError ||
    !extractFirstTextContent(badResult)?.startsWith('VALIDATION_ERROR:')
  ) {
    throw new Error('Expected the tool to return a validation error for an empty title');
  }
  console.log('\n[OK] Tool validation error detected');

  // 2) Success case: valid title
  console.log('\n[MCP] Calling devchain_create_epic with valid title:', validTitle);
  const goodCall = {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'devchain_create_epic',
      arguments: { sessionId: devchainSessionId, title: validTitle },
    },
  };
  const goodRes = await postJson(url, goodCall, sessionId);
  const goodBodyText = await goodRes.text();
  console.log('[RESPONSE] Status:', goodRes.status);
  console.log('[RESPONSE] Full body:');
  console.log(goodBodyText);

  const goodResult = JSON.parse(goodBodyText).result;
  const text = extractFirstTextContent(goodResult);
  if (!goodRes.ok || goodResult?.isError || !text || typeof JSON.parse(text).id !== 'string') {
    throw new Error('Expected the tool to return the created epic');
  }
  console.log('\n[OK] Epic created successfully');

  // Clean up session if exists
  if (sessionId) {
    try {
      await fetch(url, {
        method: 'DELETE',
        headers: { 'Mcp-Session-Id': sessionId },
      });
    } catch {
      // non-fatal
    }
  }
}

// Repository scripts require Node >=24, where fetch is available.
if (typeof fetch !== 'function') {
  console.error('This script requires the supported Node.js v24+ runtime.');
  process.exit(1);
}

main().catch((err) => {
  console.error('[MCP] Script failed:', err?.stack || err);
  process.exit(1);
});
