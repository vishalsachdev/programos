/**
 * Runs only in container/foundry-compat.Dockerfile, under Docker --network
 * none. The fake Foundry endpoint, credential proxy and locked runner share
 * one network namespace. It retains only paths, tool types and beta headers.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import {
  hasMainResult,
  validateTrace,
} from './foundry-compatibility-metadata.mjs';
import {
  registerProxyCaller,
  revokeProxyCaller,
  startCredentialProxy,
} from '/host/dist/credential-proxy.js';

const webTools = process.argv.includes('--web');
process.env.AGENT_WEB_TOOLS = webTools ? '1' : '0';
const token = randomBytes(32).toString('hex');
const requests = [];
let modelCalls = 0;
let reviewerRequested = false;
let requestedTools = false;

function toolTypes(value, found = new Set()) {
  if (Array.isArray(value)) value.forEach((item) => toolTypes(item, found));
  else if (value && typeof value === 'object') {
    if (Array.isArray(value.tools))
      for (const tool of value.tools)
        if (tool && typeof tool.type === 'string') found.add(tool.type);
    Object.values(value).forEach((item) => toolTypes(item, found));
  }
  return [...found].sort();
}

function event(type, data) {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function textResponse(id, text) {
  return [
    event('message_start', {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }),
    event('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    }),
    event('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    }),
    event('message_stop', { type: 'message_stop' }),
  ].join('');
}

function taskResponse(id, name) {
  const input =
    name === 'ToolSearch'
      ? JSON.stringify({ query: 'select:WebSearch,WebFetch' })
      : '{"description":"local gate check","prompt":"Reply with OK.","subagent_type":"kb-gate-reviewer"}';
  return [
    event('message_start', {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }),
    event('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'tool_local_' + id,
        name,
        input: {},
      },
    }),
    event('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: input },
    }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 1 },
    }),
    event('message_stop', { type: 'message_stop' }),
  ].join('');
}

const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body = {};
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {}
  const isTitle = body?.output_config?.format?.type === 'json_schema';
  const isGate =
    body.model === 'claude-haiku-5-5' &&
    JSON.stringify(body.system ?? '').includes('skeptical knowledge auditor');
  const role = isGate ? 'reviewer' : isTitle ? 'title' : 'main';
  const agentTool = body.tools?.find((t) => ['Task', 'Agent'].includes(t.name));
  const askReviewer = role === 'main' && agentTool && !reviewerRequested;
  const discoverTools =
    webTools &&
    role === 'main' &&
    reviewerRequested &&
    !requestedTools &&
    body.tools?.some((t) => t.name === 'ToolSearch');
  if (askReviewer) reviewerRequested = true;
  if (discoverTools) requestedTools = true;
  modelCalls++;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(
    isTitle
      ? textResponse(`msg_local_${modelCalls}`, '{"title":"Local trace"}')
      : askReviewer
        ? taskResponse(`msg_local_${modelCalls}`, agentTool.name)
        : discoverTools
          ? taskResponse(`msg_local_${modelCalls}`, 'ToolSearch')
          : textResponse(
              `msg_local_${modelCalls}`,
              isGate ? 'REVIEW_DONE' : 'MAIN_DONE',
            ),
  );
});

await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const upstreamPort = upstream.address().port;
process.chdir('/host');

fs.writeFileSync(
  '.env',
  `MODEL_PROVIDERS=foundry\nANTHROPIC_FOUNDRY_BASE_URL=http://127.0.0.1:${upstreamPort}/anthropic\nANTHROPIC_FOUNDRY_API_KEY=local-only-key\n`,
  { mode: 0o600, flag: 'wx' },
);
registerProxyCaller(token, 'foundry');
const proxy = await startCredentialProxy(0);
// Read the same bytes as the proxy, before any refusal or normalization.
// Only retain known metadata. Never include a path token, query values or body.
proxy.prependListener('request', (req) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    let body = {};
    try {
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    } catch {
      throw new Error('Expected JSON in the local Foundry trace');
    }
    const route = new URL(req.url, 'http://localhost');
    const path =
      route.pathname.replace(/^\/_t\/[a-f0-9]{64}\//, '/') +
      (route.searchParams.get('beta') === 'true' ? '?beta=true' : '');
    const reviewer =
      body.model === 'claude-haiku-5-5' &&
      JSON.stringify(body.system ?? '').includes('skeptical knowledge auditor');
    requests.push({
      role: reviewer
        ? 'reviewer'
        : body?.output_config?.format?.type === 'json_schema'
          ? 'title'
          : 'main',
      method: req.method,
      path,
      beta: String(req.headers['anthropic-beta'] || ''),
      toolTypes: toolTypes(body),
      clientTools: (body.tools ?? [])
        .filter((t) => !t.type)
        .map((t) => t.name)
        .sort(),
    });
  });
});
const proxyPort = proxy.address().port;
const runner = spawn('node', ['/runner/dist/index.js'], {
  timeout: 45000,
  env: {
    NANOCLAW_WEB_TOOLS: webTools ? '1' : '0',
    CLAUDE_CONFIG_DIR: '/home/node/.claude',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    PATH: process.env.PATH,
    HOME: '/home/node',
    ANTHROPIC_FOUNDRY_BASE_URL: `http://127.0.0.1:${proxyPort}/_t/${token}/anthropic`,
    ANTHROPIC_FOUNDRY_API_KEY: 'placeholder',
    CLAUDE_CODE_USE_FOUNDRY: '1',
    NANOCLAW_AGENT_MODEL: 'claude-opus-5-5',
    NANOCLAW_GATE_MODEL: 'claude-haiku-5-5',
  },
  stdio: ['pipe', 'pipe', 'ignore'],
});
let completed = false;
let output = '';
runner.stdout.on('data', (chunk) => {
  output = (output + chunk).slice(-8192);
  if (!completed && hasMainResult(output)) {
    completed = true;
    fs.writeFileSync('/workspace/ipc/input/_close', '');
  }
});
runner.stdin.end(
  JSON.stringify({
    prompt: 'Reply with MAIN_DONE after review.',
    groupFolder: 'test',
    chatJid: 'test',
    isMain: true,
  }),
);
const code = await new Promise((resolve) => runner.once('exit', resolve));
await new Promise((resolve) => proxy.close(resolve));
await new Promise((resolve) => upstream.close(resolve));
revokeProxyCaller(token);
fs.rmSync('/host/.env', { force: true });

if (requests.length !== modelCalls)
  throw new Error(
    'The proxy refused a request. Inspect the local trace before claiming compatibility.',
  );
if (code !== 0 || !completed)
  throw new Error(`Agent runner failed (exit ${code})`);
console.log(
  JSON.stringify(
    { webTools, forwarded: modelCalls, requests: validateTrace(requests) },
    null,
    2,
  ),
);
