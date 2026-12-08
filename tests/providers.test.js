// Checks that each provider turns the assistant's neutral conversation into the right requests
// and reads the replies back correctly, against canned responses (no network, no keys).
//
//   node tests/providers.test.js
//
// The provider scripts are browser scripts; they are loaded here into a small stand-in for the
// page (window, fetch, location).
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

// Objects made inside the page stand-in have another realm's prototypes; compare them by value.
const same = (actual, expected, message) => assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected, message);

const root = path.join(__dirname, '..');
const requests = [];
let replies = [];

/** A Response whose body is a server-sent-event stream of the given events. */
function sse(events, split) {
  const text = events.map((e) => (e.event ? `event: ${e.event}\n` : '') + `data: ${JSON.stringify(e.data)}\n\n`).join('');
  // Delivered in awkward pieces, as a network would.
  const size = split || 37;
  const chunks = [];
  for (let i = 0; i < text.length; i += size) chunks.push(Buffer.from(text.slice(i, i + size)));
  return new Response(new ReadableStream({
    start(controller) {
      chunks.forEach((c) => controller.enqueue(c));
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  TextDecoder,
  AbortController,
  Response,
  URL,
  location: { protocol: 'file:' }, // no helper: OpenAI requests go straight to api.openai.com
  fetch: async (url, init) => {
    requests.push({ url: String(url), init, body: init && init.body ? JSON.parse(init.body) : null });
    const next = replies.shift();
    if (!next) throw new Error(`unexpected request to ${url}`);
    return typeof next === 'function' ? next() : next;
  },
};
sandbox.window = sandbox;
vm.createContext(sandbox);
sandbox.navigator = { language: 'zh-TW' };
// What the bundled Anthropic SDK needs from a browser.
Object.assign(sandbox, { Headers, Request, ReadableStream, TextEncoder, FormData, Blob, File, URLSearchParams, AbortSignal, Event, EventTarget, crypto: globalThis.crypto });
for (const file of ['js/i18n.js', 'js/ai/core.js', 'js/ai/gemini.js', 'js/ai/openai.js', 'js/vendor/anthropic-sdk.js', 'js/ai/claude.js']) {
  vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), sandbox, { filename: file });
}
const AI = sandbox.WallAI;
const tools = AI.tools({ imageGeneration: true });
const system = AI.systemPrompt({ imageGeneration: true });

const watch = () => {
  const seen = { text: '', started: [], details: [] };
  return {
    seen,
    callbacks: {
      onText: (t) => { seen.text += t; },
      onToolStart: (id, name) => seen.started.push([id, name]),
      onToolDetail: (id, detail) => seen.details.push([id, detail]),
    },
  };
};

const PNG = 'iVBORw0KGgo=';
const userParts = [{ type: 'text', text: 'Picture ref:1 from the person (10×10 px):' }, { type: 'image', mediaType: 'image/png', data: PNG }, { type: 'text', text: '畫海邊' }];
const toolResults = [
  { id: 'c1', name: 'get_scene', isError: false, parts: [{ type: 'text', text: '{"layers":[]}' }] },
  { id: 'c2', name: 'view_canvas', isError: false, parts: [{ type: 'image', mediaType: 'image/jpeg', data: PNG }, { type: 'text', text: 'preview' }] },
  { id: 'c3', name: 'add_svg_layer', isError: true, parts: [{ type: 'text', text: 'SVG is not well-formed' }] },
];

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---------------------------------------------------------------- core

test('core: tool set and prompt depend on image generation', () => {
  const plain = AI.tools({});
  assert(!plain.some((t) => t.name === 'generate_image'));
  assert(tools.some((t) => t.name === 'generate_image'));
  assert(!AI.systemPrompt({}).includes('generate_image'));
  assert(system.includes('generate_image'));
  // Desktop (landscape) rules: icons on the left, taskbar, 21:9 crop, stronger parallax.
  assert(system.includes('# Desktop wallpapers (landscape canvas)') && system.includes('1920×1080') && system.includes('0.07'));
  for (const tool of tools) {
    assert.strictEqual(tool.parameters.type, 'object', tool.name);
    for (const key of tool.parameters.required || []) assert(tool.parameters.properties[key], `${tool.name}.${key}`);
  }
});

test('core: invalid() catches missing, mistyped and out-of-enum inputs', () => {
  const tool = (name) => tools.find((t) => t.name === name);
  assert.strictEqual(AI.invalid(tool('add_svg_layer'), { name: 'a', depth: 1, svg: '<svg/>' }), null);
  assert.match(AI.invalid(tool('add_svg_layer'), { name: 'a', depth: 1 }), /svg/);
  assert.match(AI.invalid(tool('add_svg_layer'), { name: 'a', depth: '1', svg: '' }), /depth/);
  assert.match(AI.invalid(tool('add_image_layer'), { image: 'ref:1', name: 'a', depth: 1, fit: 'stretch' }), /fit/);
  assert.match(AI.invalid(tool('add_pixel_layer'), { name: 'a', depth: 1, pixel_size: 6, palette: [], rows: ['a', 3] }), /rows/);
  assert.match(AI.invalid(tool('get_scene'), null), /object/);
  assert.strictEqual(AI.invalid(tool('get_scene'), {}), null);
});

test('core: readSse reassembles events split across chunks', async () => {
  const got = [];
  await AI.readSse(sse([{ data: { a: 1 } }, { event: 'x', data: { b: '跨\n行' } }], 5), (data, name) => got.push([data, name]));
  same(got, [[{ a: 1 }, ''], [{ b: '跨\n行' }, 'x']]);
});

// ---------------------------------------------------------------- Gemini

test('gemini: request shape, streamed call with signature, results with a picture', async () => {
  requests.length = 0;
  const session = AI.providers.gemini.createSession({ credential: 'KEY', model: 'gemini-4-hydrogen', system, tools });
  session.addUser(userParts);
  replies = [sse([
    { data: { candidates: [{ content: { role: 'model', parts: [{ text: '我先' }] } }] } },
    { data: { candidates: [{ content: { role: 'model', parts: [{ text: '看看。' }, { functionCall: { name: 'get_scene', args: {}, id: 'c1' }, thoughtSignature: 'SIG' }] } }] } },
    { data: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'add_svg_layer', args: { name: '天空', depth: 1, svg: '<svg/>' } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5 } } },
  ])];
  const w = watch();
  const reply = await session.run(w.callbacks);

  const first = requests[0];
  assert(first.url.endsWith('/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse'));
  assert.strictEqual(first.init.headers['x-goog-api-key'], 'KEY');
  assert.strictEqual(first.body.systemInstruction.parts[0].text, system);
  same(first.body.contents[0].parts[1], { inlineData: { mimeType: 'image/png', data: PNG } });
  const declarations = first.body.tools[0].functionDeclarations;
  assert.strictEqual(declarations.length, tools.length);
  assert(!('parameters' in declarations.find((d) => d.name === 'get_scene')), 'no empty schema for a tool without arguments');
  assert(declarations.find((d) => d.name === 'add_svg_layer').parameters.required.includes('svg'));

  assert.strictEqual(w.seen.text, '我先看看。');
  assert.strictEqual(reply.stop, 'tools');
  same(reply.usage, { input: 100, output: 25 });
  assert.strictEqual(reply.toolCalls.length, 2);
  assert.strictEqual(reply.toolCalls[0].id, 'c1');
  assert(reply.toolCalls[1].id, 'a call without an id is given one');
  same(w.seen.details, [[reply.toolCalls[1].id, '天空']]);

  // Second turn: the model turn goes back part for part, then every result in one user turn.
  session.addToolResults(toolResults);
  replies = [sse([{ data: { candidates: [{ content: { role: 'model', parts: [{ text: '完成。' }] }, finishReason: 'STOP' }] } }])];
  const end = await session.run(watch().callbacks);
  assert.strictEqual(end.stop, 'end');
  const contents = requests[1].body.contents;
  assert.strictEqual(contents.length, 3);
  assert.strictEqual(contents[1].role, 'model');
  assert.strictEqual(contents[1].parts.find((p) => p.functionCall).thoughtSignature, 'SIG', 'the signature stays on its part');
  const results = contents[2].parts;
  assert.strictEqual(contents[2].role, 'user');
  assert.strictEqual(results.length, 3);
  same(results[0].functionResponse, { name: 'get_scene', id: 'c1', response: { result: '{"layers":[]}' } });
  assert.strictEqual(results[1].functionResponse.parts[0].inlineData.mimeType, 'image/jpeg');
  assert.strictEqual(results[1].functionResponse.response.image.$ref, results[1].functionResponse.parts[0].inlineData.displayName);
  assert.strictEqual(results[2].functionResponse.response.error, 'SVG is not well-formed');
});

test('gemini: pictures move beside the result if the nested form is rejected', async () => {
  requests.length = 0;
  const session = AI.providers.gemini.createSession({ credential: 'KEY', model: 'gemini-4-carbon', system, tools });
  session.addUser([{ type: 'text', text: 'hi' }]);
  replies = [sse([{ data: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'view_canvas', args: {}, id: 'c2' } }] }, finishReason: 'STOP' }] } }])];
  await session.run(watch().callbacks);
  session.addToolResults([toolResults[1]]);
  replies = [
    json(400, { error: { code: 400, message: 'functionResponse.parts is not supported', status: 'INVALID_ARGUMENT' } }),
    sse([{ data: { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] } }]),
  ];
  await session.run(watch().callbacks);
  const retried = requests[2].body.contents[2].parts;
  assert(!retried[0].functionResponse.parts);
  same(retried[1], { inlineData: { mimeType: 'image/jpeg', data: PNG } });
});

test('gemini: errors and stops are classified', async () => {
  const make = () => {
    const s = AI.providers.gemini.createSession({ credential: 'KEY', model: 'm', system, tools });
    s.addUser([{ type: 'text', text: 'hi' }]);
    return s;
  };
  replies = [json(400, { error: { message: 'API key not valid', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } })];
  await assert.rejects(make().run(watch().callbacks), (e) => e.kind === 'auth');
  replies = [json(429, { error: { message: 'quota', status: 'RESOURCE_EXHAUSTED' } })];
  await assert.rejects(make().run(watch().callbacks), (e) => e.kind === 'rate');
  replies = [sse([{ data: { promptFeedback: { blockReason: 'SAFETY' } } }])];
  assert.strictEqual((await make().run(watch().callbacks)).stop, 'refusal');
  replies = [sse([{ data: { candidates: [{ content: { role: 'model', parts: [{ text: 'x' }] }, finishReason: 'MAX_TOKENS' }] } }])];
  assert.strictEqual((await make().run(watch().callbacks)).stop, 'max_tokens');
  // A malformed call is asked for again, then succeeds.
  replies = [
    sse([{ data: { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'MALFORMED_FUNCTION_CALL' }] } }]),
    sse([{ data: { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] } }]),
  ];
  assert.strictEqual((await make().run(watch().callbacks)).stop, 'end');
});

// ---------------------------------------------------------------- OpenAI

const openaiTurn = [
  { data: { type: 'response.output_item.done', item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC' } } },
  { data: { type: 'response.output_text.delta', delta: '好,' } },
  { data: { type: 'response.output_text.delta', delta: '開始。' } },
  { data: { type: 'response.output_item.done', item: { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: '好,開始。' }] } } },
  { data: { type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'add_svg_layer' } } },
  { data: { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"name":"天' } },
  { data: { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '空","depth":1,"svg":"<svg/>"}' } },
  { data: { type: 'response.output_item.done', item: { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'add_svg_layer', arguments: '{"name":"天空","depth":1,"svg":"<svg/>"}' } } },
  { data: { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 200, output_tokens: 40 } } } },
];

test('openai: request shape, streamed call, results with a picture, items echoed', async () => {
  requests.length = 0;
  const session = AI.providers.openai.createSession({ credential: 'sk-test', model: 'gpt-6.1-sol', system, tools });
  session.addUser(userParts);
  replies = [sse(openaiTurn)];
  const w = watch();
  const reply = await session.run(w.callbacks);

  const first = requests[0];
  assert.strictEqual(first.url, 'https://api.openai.com/v1/responses');
  assert.strictEqual(first.init.headers.authorization, 'Bearer sk-test');
  assert.strictEqual(first.body.store, false);
  assert.strictEqual(first.body.stream, true);
  assert.strictEqual(first.body.instructions, system);
  assert(!('max_output_tokens' in first.body) && !('temperature' in first.body), 'parameters the ChatGPT plan rejects are never sent');
  same(first.body.input[0].content[1], { type: 'input_image', image_url: `data:image/png;base64,${PNG}`, detail: 'auto' });
  assert.strictEqual(first.body.tools[0].type, 'function');
  assert.strictEqual(first.body.tools.length, tools.length);

  assert.strictEqual(w.seen.text, '好,開始。');
  same(w.seen.started, [['c1', 'add_svg_layer']]);
  same(w.seen.details.pop(), ['c1', '天空']);
  same(reply.toolCalls, [{ id: 'c1', name: 'add_svg_layer', input: { name: '天空', depth: 1, svg: '<svg/>' } }]);
  same(reply.usage, { input: 200, output: 40 });

  session.addToolResults([toolResults[1], { ...toolResults[2], id: 'c9' }]);
  replies = [sse([{ data: { type: 'response.completed', response: { status: 'completed', usage: {}, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }] } } }])];
  const end = await session.run(watch().callbacks);
  assert.strictEqual(end.stop, 'end');
  const input = requests[1].body.input;
  same(input.slice(1, 4).map((i) => i.type), ['reasoning', 'message', 'function_call'], 'the model\'s items go back in order');
  assert.strictEqual(input[1].encrypted_content, 'ENC');
  same(input[4], { type: 'function_call_output', call_id: 'c2', output: [{ type: 'input_image', image_url: `data:image/jpeg;base64,${PNG}`, detail: 'auto' }, { type: 'input_text', text: 'preview' }] });
  assert.strictEqual(input[5].output[0].text, 'ERROR:');
});

test('openai: errors, limits and incomplete turns are classified', async () => {
  const make = () => {
    const s = AI.providers.openai.createSession({ credential: 'sk-test', model: 'm', system, tools });
    s.addUser([{ type: 'text', text: 'hi' }]);
    return s;
  };
  replies = [json(401, { error: { message: 'Incorrect API key', code: 'invalid_api_key' } })];
  await assert.rejects(make().run(watch().callbacks), (e) => e.kind === 'auth');
  replies = [json(429, { error: { message: 'limit', code: 'subscription_sharing_usage_limit_exceeded' } })];
  await assert.rejects(make().run(watch().callbacks), (e) => e.kind === 'rate');
  // A rejected reasoning setting is dropped and the request sent again.
  requests.length = 0;
  replies = [json(400, { error: { message: 'unsupported reasoning effort' } }), sse([{ data: { type: 'response.completed', response: { status: 'completed', output: [] } } }])];
  await make().run(watch().callbacks);
  assert(requests[0].body.reasoning && !requests[1].body.reasoning);
  replies = [sse([{ data: { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } } }])];
  assert.strictEqual((await make().run(watch().callbacks)).stop, 'max_tokens');
  replies = [sse([{ data: { type: 'response.output_text.delta', delta: 'x' } }])];
  await assert.rejects(make().run(watch().callbacks), (e) => e.kind === 'network', 'a stream that ends without completion is not a turn');
  replies = [sse([{ data: { type: 'response.failed', response: { error: { message: 'boom' } } } }])];
  await assert.rejects(make().run(watch().callbacks), (e) => e.message === 'boom');
});

test('chatgpt: sign-in is unavailable without the helper', async () => {
  const status = await AI.providers.chatgpt.auth.status();
  assert.strictEqual(status.available, false);
  const session = AI.providers.chatgpt.createSession({ model: 'gpt-6.1-sol', system, tools });
  session.addUser([{ type: 'text', text: 'hi' }]);
  await assert.rejects(session.run(watch().callbacks), (e) => e.kind === 'auth');
});

// ---------------------------------------------------------------- Claude
// The real SDK (js/vendor/anthropic-sdk.js) runs against canned HTTP replies; the key is a dummy.

const FAKE_KEY = 'sk-ant-test-not-a-real-key';
const claudeSession = (model) => AI.providers.claude.createSession({
  credential: FAKE_KEY,
  model,
  system,
  tools,
  clientFactory: () => new sandbox.AnthropicSDK.default({ apiKey: FAKE_KEY, dangerouslyAllowBrowser: true, maxRetries: 0, fetch: sandbox.fetch }),
});
const anthropicEvents = (content, stopReason) => {
  const events = [{ event: 'message_start', data: { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } } }];
  content.forEach((block, index) => {
    if (block.type === 'text') {
      events.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } });
      events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } } });
    } else {
      events.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } } });
      events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } } });
    }
    events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
  });
  events.push({ event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: 5 } } });
  events.push({ event: 'message_stop', data: { type: 'message_stop' } });
  return sse(events);
};
const apiError = (status, type, message) => json(status, { type: 'error', error: { type, message } });
const header = (init, name) => new Headers(init.headers).get(name);

test('claude: request shape, browser access and a tool call', async () => {
  requests.length = 0;
  replies = [anthropicEvents([{ type: 'text', text: '好' }, { type: 'tool_use', id: 't1', name: 'get_scene', input: {} }], 'tool_use')];
  const session = claudeSession('claude-opus-5-5');
  session.addUser(userParts);
  const w = watch();
  const reply = await session.run(w.callbacks);
  assert.strictEqual(reply.stop, 'tools');
  same(reply.toolCalls, [{ id: 't1', name: 'get_scene', input: {} }]);
  assert.strictEqual(w.seen.text, '好');
  const r = requests[0];
  assert.match(r.url, /^https:\/\/api\.anthropic\.com\/v1\/messages/);
  // The SDK chooses the header (x-api-key, or Authorization: Bearer in recent versions).
  assert(header(r.init, 'x-api-key') === FAKE_KEY || header(r.init, 'authorization') === `Bearer ${FAKE_KEY}`, 'the key goes in an auth header');
  assert.strictEqual(header(r.init, 'anthropic-dangerous-direct-browser-access'), 'true');
  assert.match(header(r.init, 'anthropic-beta') || '', /server-side-fallback-2026-07-01/);
  assert.strictEqual(r.body.model, 'claude-opus-5-5');
  same(r.body.thinking, { type: 'adaptive' });
  assert.strictEqual(r.body.fallbacks, 'default');
  assert.strictEqual(r.body.stream, true);
  assert(!JSON.stringify(r.body).includes(FAKE_KEY), 'the key is never in the request body');
});

test('claude: a typed model name is sent as it is, without extras meant for listed models', async () => {
  requests.length = 0;
  replies = [anthropicEvents([{ type: 'text', text: 'OK' }], 'end_turn')];
  const session = claudeSession('claude-sonnet-4-6');
  session.addUser([{ type: 'text', text: 'hi' }]);
  const reply = await session.run(watch().callbacks);
  assert.strictEqual(reply.stop, 'end');
  assert.strictEqual(requests[0].body.model, 'claude-sonnet-4-6');
  assert.strictEqual(requests[0].body.fallbacks, undefined);
});

test('claude: errors are classified for the interface', async () => {
  const cases = [
    [apiError(401, 'authentication_error', 'invalid x-api-key'), 'auth'],
    [apiError(403, 'permission_error', 'not allowed'), 'permission'],
    [apiError(404, 'not_found_error', 'model: claude-nope'), 'model'],
    [apiError(429, 'rate_limit_error', 'slow down'), 'rate'],
    [apiError(400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.'), 'quota'],
    [apiError(529, 'overloaded_error', 'Overloaded'), 'overloaded'],
    [apiError(500, 'api_error', 'Internal server error'), 'server'],
    [() => { throw new TypeError('Failed to fetch'); }, 'network'],
  ];
  for (const [response, kind] of cases) {
    requests.length = 0;
    replies = [response];
    const session = claudeSession('claude-opus-5-5');
    session.addUser([{ type: 'text', text: 'hi' }]);
    await assert.rejects(session.run(watch().callbacks), (error) => {
      assert.strictEqual(error.name, 'AiError');
      assert.strictEqual(error.kind, kind, `expected ${kind}, got ${error.kind}: ${error.message}`);
      assert(!String(error.message).includes(FAKE_KEY), 'the key is never in an error message');
      return true;
    });
    assert.strictEqual(requests.length, 1, `${kind}: not retried with a changed request`);
  }
});

test('claude: other 400s are retried once with only what every model accepts', async () => {
  requests.length = 0;
  replies = [apiError(400, 'invalid_request_error', 'thinking: adaptive is not supported'), anthropicEvents([{ type: 'text', text: 'OK' }], 'end_turn')];
  const session = claudeSession('claude-opus-5-5');
  session.addUser([{ type: 'text', text: 'hi' }]);
  const reply = await session.run(watch().callbacks);
  assert.strictEqual(reply.stop, 'end');
  assert.strictEqual(requests.length, 2);
  for (const key of ['thinking', 'output_config', 'fallbacks', 'cache_control']) assert.strictEqual(requests[1].body[key], undefined, key);
});

test('claude: a reply cut off at max_tokens runs no tool and is not kept', async () => {
  requests.length = 0;
  replies = [anthropicEvents([{ type: 'tool_use', id: 't9', name: 'add_svg_layer', input: { name: 'a', depth: 1, svg: '<svg' } }], 'max_tokens'),
    anthropicEvents([{ type: 'text', text: 'again' }], 'end_turn')];
  const session = claudeSession('claude-opus-5-5');
  session.addUser([{ type: 'text', text: 'draw' }]);
  const reply = await session.run(watch().callbacks);
  assert.strictEqual(reply.stop, 'max_tokens');
  same(reply.toolCalls, []);
  session.addUser([{ type: 'text', text: 'smaller' }]);
  await session.run(watch().callbacks);
  assert(!requests[1].body.messages.some((m) => m.role === 'assistant'), 'the cut-off reply was not sent back');
});

// ---------------------------------------------------------------- shader cost gate
// js/shader.js + js/vendor/planetarium-player.js, the same rules as the desktop player 0.3.0.

const gateBox = { console, Blob };
gateBox.window = gateBox;
vm.createContext(gateBox);
for (const file of ['js/vendor/planetarium-player.js', 'js/shader.js']) {
  vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), gateBox, { filename: file });
}
const mainWith = (body) => `void mainImage(out vec4 c, in vec2 p) { float a = 0.0; ${body} c = vec4(a); }`;

test('shader cost gate: the desktop player rules decide what the assistant may apply', () => {
  const gate = gateBox.WallShader.costGate;
  assert.throws(() => gate(mainWith('while (a < 1.0) { a += 0.1; }'), 1), /refused/);
  assert.throws(() => gate(mainWith('int i = 0; do { i++; } while (i < 3);'), 1), /refused/);
  assert.throws(() => gate(mainWith('for (int i = 0; i < 1000; i++) { for (int j = 0; j < 1000; j++) { a += 1.0; } }'), 1), /turn this layer off/);
  same(gate(mainWith('for (int i = 0; i < 24; i++) { a += 0.01; }'), 1), { scale: 1, notes: [] });
  const over = gate(mainWith('for (int i = 0; i < 64; i++) { for (int j = 0; j < 64; j++) { a += 0.001; } }'), 1);
  assert.strictEqual(over.scale, 0.5, '4096 iterations: four times the budget, half the resolution');
  assert.match(over.notes[0], /lowered to 0.5/);
  const already = gate(mainWith('for (int i = 0; i < 4096; i++) { a += 0.001; }'), 0.25);
  assert.strictEqual(already.scale, 0.25, 'a lower scale the assistant asked for is kept');
  const dynamic = gate(mainWith('int n = int(iTime); for (int i = 0; i < n; i++) { a += 0.01; }'), 1);
  assert.strictEqual(dynamic.scale, 1);
  assert.match(dynamic.notes[0], /constant bound/);
});

test('shader cost gate: the bundled player is the desktop player of this repository', () => {
  const original = path.join(root, '..', 'desktop-player', 'player.js');
  if (!fs.existsSync(original)) return; // the editor on its own
  assert.strictEqual(fs.readFileSync(path.join(root, 'js/vendor/planetarium-player.js'), 'utf8'), fs.readFileSync(original, 'utf8'),
    'js/vendor/planetarium-player.js differs from desktop-player/player.js: copy it again');
});

// ---------------------------------------------------------------- image generators

test('image generators: request shapes', async () => {
  // Image() does not exist here; the generators only use it to measure the result.
  sandbox.Image = class {
    set src(value) {
      this.naturalWidth = 1024;
      this.naturalHeight = 1536;
      setTimeout(() => this.onload(), 0);
    }
  };
  requests.length = 0;
  replies = [json(200, { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG }, thought: true }, { inlineData: { mimeType: 'image/png', data: PNG } }] } }] })];
  const g = await AI.imageGenerators.gemini.generate({ credential: 'KEY', model: 'gemini-3.1-flash-image', prompt: 'a pine tree', shape: 'portrait', transparent: true, references: [{ type: 'image', mediaType: 'image/jpeg', data: PNG }] });
  assert.strictEqual(g.transparent, false);
  assert.strictEqual(g.width, 1024);
  const body = requests[0].body;
  same(body.generationConfig, { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '9:16', imageSize: '2K' } });
  assert.match(body.contents[0].parts[0].text, /magenta/, 'a green subject gets a magenta backdrop');
  assert.strictEqual(body.contents[0].parts[1].inlineData.mimeType, 'image/jpeg');

  replies = [json(200, { data: [{ b64_json: PNG }] })];
  const o = await AI.imageGenerators.openai.generate({ credential: 'sk-test', model: 'gpt-image-2.5-flare', prompt: 'a cat', shape: 'square', transparent: true, references: [] });
  assert.strictEqual(o.transparent, true);
  assert.strictEqual(requests[1].url, 'https://api.openai.com/v1/images/generations');
  same(requests[1].body, { model: 'gpt-image-2.5-flare', prompt: 'a cat', n: 1, size: '1024x1024', quality: 'medium', background: 'transparent', output_format: 'png' });

  replies = [json(200, { data: [{ b64_json: PNG }] })];
  await AI.imageGenerators.openai.generate({ credential: 'sk-test', model: 'gpt-image-2.5-flare', prompt: 'same', shape: 'portrait', transparent: false, references: [{ type: 'image', mediaType: 'image/png', data: PNG }] });
  assert.strictEqual(requests[2].url, 'https://api.openai.com/v1/images/edits');
  assert.strictEqual(requests[2].body.images[0].image_url, `data:image/png;base64,${PNG}`);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      replies = [];
      await fn();
      console.log(`ok    ${name}`);
    } catch (error) {
      failed++;
      console.log(`FAIL  ${name}\n      ${String(error.stack || error).split('\n').slice(0, 4).join('\n      ')}`);
    }
  }
  console.log(failed ? `\n${failed} of ${tests.length} failed` : `\nall ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
