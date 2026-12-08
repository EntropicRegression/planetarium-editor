// The editor bridge end to end: mcp/server.mjs (driven over stdio like an MCP client) and the real
// editor page in headless Chrome / Edge, paired with the code the page shows. The built-in
// assistant runs a scripted model (spatialAssistant.setSessionFactory), so there is no network
// and no key. Also checks the refusals: a wrong code, a foreign web origin, prompts while not
// allowed, bad tool input. Skips (exit 0) when no Chrome / Edge is installed.
//   node tests/bridge.test.mjs
// GPL-3.0-or-later.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDITOR = path.join(HERE, '..');
const SERVER = path.join(EDITOR, 'mcp', 'server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  if (process.env.PLANETARIUM_CHROME && fs.existsSync(process.env.PLANETARIUM_CHROME)) return process.env.PLANETARIUM_CHROME;
  const bases = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
  const list = process.platform === 'win32'
    ? bases.flatMap((b) => [path.join(b, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe')])
    : ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'];
  return list.find((c) => fs.existsSync(c)) || null;
}
const browser = findBrowser();
if (!browser) {
  console.log('skip  no Chrome / Edge');
  process.exit(0);
}

async function freePort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

// The editor's files, served like the app does (from 127.0.0.1).
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css', png: 'image/png', json: 'application/json' };
const site = http.createServer((req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
  const file = path.resolve(EDITOR, rel);
  if (!file.startsWith(EDITOR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).slice(1)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const bridgePort = await freePort();

const top = fs.mkdtempSync(path.join(os.tmpdir(), 'planetarium-bridge-test-'));
const root = path.join(top, 'project');
fs.mkdirSync(root);
const profile = path.join(top, 'browser');

const server = spawn(process.execPath, [SERVER, '--root', root, '--bridge-port', String(bridgePort)], { stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
server.stderr.on('data', (d) => { stderr += d; });
const pending = new Map();
readline.createInterface({ input: server.stdout }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
let rpcId = 1;
const rpc = (method, params) => new Promise((resolve) => {
  const id = rpcId++;
  pending.set(id, resolve);
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const call = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
const json = (r) => JSON.parse(r.content.find((c) => c.type === 'text').text);
const errText = (r) => (r.isError ? r.content[0].text : '');

const chrome = spawn(browser, [
  '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`,
  '--enable-unsafe-swiftshader', '--no-first-run', '--no-default-browser-check', '--mute-audio', 'about:blank',
], { stdio: 'ignore' });

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(`ok    ${name}`);
  } catch (e) {
    results.push(`FAIL  ${name}\n      ${e.message.split('\n').join('\n      ')}`);
  }
}

let ws = null;
try {
  // DevTools connection to the page.
  let port = null;
  for (let i = 0; i < 100 && !port; i++) {
    try { port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch (e) { await sleep(100); }
  }
  let pageWs = null;
  for (let i = 0; i < 50 && !pageWs; i++) {
    try { pageWs = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page')?.webSocketDebuggerUrl; } catch (e) { /* not yet */ }
    if (!pageWs) await sleep(100);
  }
  ws = new WebSocket(pageWs);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let cdpId = 1;
  const waiting = new Map();
  const consoleErrors = [];
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
    if (msg.method === 'Runtime.exceptionThrown') consoleErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
  });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = cdpId++;
    waiting.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const page = async (expression) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await cdp('Runtime.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url: `http://127.0.0.1:${site.address().port}/index.html?bridgePort=${bridgePort}` });
  for (let i = 0; i < 100; i++) {
    if (await page('!!(window.spatialBridge && window.spatialAssistant && window.spatialEditor)').catch(() => false)) break;
    await sleep(100);
  }

  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bridge-test', version: '0' } });
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  await check('tools/list includes the editor tools', async () => {
    const names = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
    for (const n of ['editor_connect', 'editor_status', 'editor_tools', 'editor_tool', 'editor_prompt', 'editor_prompt_result', 'editor_open_pack', 'editor_save_pack', 'editor_disconnect']) assert.ok(names.includes(n), n);
  });

  await check('the 外部代理 boxes are off when the page loads, and nothing is connected', async () => {
    const s = await page(`({ enable: document.getElementById('bridgeEnable').checked, prompt: document.getElementById('bridgePrompt').checked, code: spatialBridge.code, connected: spatialBridge.connected })`);
    assert.deepEqual(s, { enable: false, prompt: false, code: '', connected: false });
    const st = json(await call('editor_status'));
    assert.equal(st.connected, false);
  });

  await check('without the box ticked, editor tools say no editor is connected', async () => {
    assert.match(errText(await call('editor_tool', { name: 'get_scene' })), /no editor is connected/);
  });

  // The person ticks "allow"; the page shows a code.
  const code = await page(`(() => { const box = document.getElementById('bridgeEnable'); box.checked = true; box.dispatchEvent(new Event('change')); return spatialBridge.code; })()`);

  await check('ticking "allow" shows a XXX-XXX code', async () => {
    assert.match(code, /^[A-HJ-NP-Z2-9]{3}-[A-HJ-NP-Z2-9]{3}$/);
    assert.equal(await page(`document.getElementById('bridgeCodeRow').hidden`), false);
  });

  await check('a wrong code does not pair', async () => {
    const wrong = code.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'));
    const r = await call('editor_connect', { code: wrong, timeout_sec: 5 });
    assert.match(errText(r), /no editor paired/);
    assert.equal(await page('spatialBridge.connected'), false);
  });

  await check('a request from another web origin is refused', async () => {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: bridgePort, path: '/bridge/hello', method: 'POST', headers: { Origin: 'https://example.com', 'Content-Type': 'text/plain' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end(JSON.stringify({ code }));
    });
    assert.equal(status, 403);
  });

  await check('editor_connect with the code pairs and returns the scene summary', async () => {
    const r = await call('editor_connect', { code: code.toLowerCase().replace('-', ' '), timeout_sec: 20 });
    assert.ok(!r.isError, errText(r));
    const info = json(r);
    assert.equal(info.connected, true);
    assert.equal(info.editor.prompts_allowed, false);
    assert.ok(info.editor.canvas.width > 0);
    for (let i = 0; i < 20 && !(await page('spatialBridge.connected')); i++) await sleep(100);
    assert.equal(await page('spatialBridge.connected'), true);
    assert.match(await page(`document.getElementById('bridgeBtn').textContent`), /已連線/);
  });

  await check('editor_tools lists the built-in assistant tools with schemas', async () => {
    const { tools } = json(await call('editor_tools'));
    const names = tools.map((t) => t.name);
    for (const n of ['get_scene', 'set_scene', 'add_svg_layer', 'view_canvas']) assert.ok(names.includes(n), n);
    assert.ok(tools.every((t) => t.parameters && t.parameters.type === 'object'));
  });

  await check('editor_tool get_scene / set_scene change the open scene', async () => {
    const before = json(await call('editor_tool', { name: 'get_scene' }));
    assert.ok(Array.isArray(before.layers_far_to_near));
    const r = await call('editor_tool', { name: 'set_scene', input: { name: 'From the agent' } });
    assert.ok(!r.isError, errText(r));
    assert.equal(await page('spatialEditor.state.name'), 'From the agent');
  });

  await check('editor_tool view_canvas returns a PNG picture', async () => {
    const r = await call('editor_tool', { name: 'view_canvas', input: {} });
    assert.ok(!r.isError, errText(r));
    const img = r.content.find((c) => c.type === 'image');
    assert.ok(img, 'no image part');
    assert.match(img.mimeType, /^image\//);
    assert.ok(Buffer.from(img.data, 'base64').length > 1000);
  });

  await check('editor_tool refuses bad input and unknown tools', async () => {
    assert.match(errText(await call('editor_tool', { name: 'set_scene', input: { parallax_strength: 'lots' } })), /the editor says/);
    assert.match(errText(await call('editor_tool', { name: 'read_api_key' })), /no editor tool named/);
  });

  await check('editor_prompt is refused until the person allows prompts', async () => {
    assert.match(errText(await call('editor_prompt', { text: 'hello', timeout_sec: 10 })), /not allowed/);
  });

  // A scripted model: first turn adds an SVG layer, second turn replies in text.
  await page(`(() => {
    let turn = 0;
    window.__prompts = [];
    spatialAssistant.setSessionFactory(() => ({
      addUser(parts) { window.__prompts.push(parts.map((p) => p.text || '').join(' ')); },
      addToolResults() {},
      async run({ onText }) {
        turn++;
        if (turn === 1) {
          const s = spatialEditor.state;
          return { stop: 'tools', usage: { input: 1, output: 1 }, toolCalls: [{ id: 'b1', name: 'add_svg_layer', input: { name: 'moon', depth: 0.3, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + s.canvasW + ' ' + s.canvasH + '"><circle cx="' + s.canvasW / 2 + '" cy="' + s.canvasH / 3 + '" r="' + s.canvasW / 10 + '" fill="#ffe9a8"/></svg>' } }] };
        }
        await new Promise((r) => setTimeout(r, 2500));
        onText('Added a moon.');
        return { stop: 'end', usage: { input: 1, output: 1 }, toolCalls: [] };
      },
      abort() {},
    }));
    const box = document.getElementById('bridgePrompt');
    box.checked = true;
    box.dispatchEvent(new Event('change'));
  })()`);

  await check('editor_prompt runs the built-in assistant and returns its replies and tools', async () => {
    const layersBefore = await page('spatialEditor.state.layers.length');
    const r = await call('editor_prompt', { text: 'add a moon', timeout_sec: 60 });
    assert.ok(!r.isError, errText(r));
    const out = json(r);
    assert.equal(out.running, false);
    assert.equal(out.ok, true);
    assert.deepEqual(out.tools, ['add_svg_layer']);
    assert.deepEqual(out.replies, ['Added a moon.']);
    assert.equal(out.scene.layers, layersBefore + 1);
    assert.ok((await page('window.__prompts')).some((p) => p.includes('add a moon')), 'the prompt reached the assistant');
    assert.equal(await page(`document.getElementById('assistantPanel') ? !document.getElementById('assistantPanel').hidden : true`), true);
  });

  await check('editor_prompt with a short wait returns running, then editor_prompt_result has the outcome', async () => {
    const r = json(await call('editor_prompt', { text: 'again', timeout_sec: 1 }));
    // timeout_sec is at least 10 s, and this turn takes ~2.5 s, so it normally finishes here;
    // either way editor_prompt_result must agree.
    let res = json(await call('editor_prompt_result'));
    for (let i = 0; i < 20 && res.running; i++) { await sleep(500); res = json(await call('editor_prompt_result')); }
    assert.equal(res.running, false);
    assert.ok(r.running === true || r.ok === true);
  });

  await check('editor_save_pack writes a zip and an unpacked, valid pack into the project folder', async () => {
    const r = await call('editor_save_pack', { output: 'exports/agent.zip', pack: 'packs/agent' });
    assert.ok(!r.isError, errText(r));
    const out = json(r);
    assert.equal(out.output, 'exports/agent.zip');
    assert.equal(out.pack, 'packs/agent');
    assert.ok(out.check.ok, JSON.stringify(out.check.errors));
    assert.ok(fs.existsSync(path.join(root, 'packs', 'agent', 'manifest.json')));
    assert.ok(fs.statSync(path.join(root, 'exports', 'agent.zip')).size === out.bytes);
    assert.match(errText(await call('editor_save_pack', { output: 'exports/agent.zip' })), /overwrite/);
    assert.match(errText(await call('editor_save_pack', { output: '../outside.zip' })), /\.\.|outside|leave/i);
    assert.ok(!fs.existsSync(path.join(top, 'outside.zip')));
  });

  await check('editor_open_pack loads a pack from the project folder into the editor', async () => {
    await call('set_manifest', { pack: 'packs/agent', name: 'Reopened' });
    const r = await call('editor_open_pack', { pack: 'packs/agent' });
    assert.ok(!r.isError, errText(r));
    const out = json(r);
    assert.ok(Array.isArray(out.notes));
    assert.equal(await page('spatialEditor.state.name'), 'Reopened');
  });

  await check('editor_disconnect closes the connection; the page goes back to waiting', async () => {
    const out = json(await call('editor_disconnect'));
    assert.equal(out.disconnected, true);
    for (let i = 0; i < 40 && (await page('spatialBridge.connected')); i++) await sleep(100);
    assert.equal(await page('spatialBridge.connected'), false);
    assert.equal(json(await call('editor_status')).connected, false);
  });

  await check('unticking "allow" in the page ends a connection from its side', async () => {
    const again = await page('spatialBridge.code');
    const pairing = call('editor_connect', { code: again, timeout_sec: 20 });
    const r = await pairing;
    assert.ok(!r.isError, errText(r));
    await page(`(() => { const box = document.getElementById('bridgeEnable'); box.checked = false; box.dispatchEvent(new Event('change')); })()`);
    for (let i = 0; i < 20 && json(await call('editor_status')).connected; i++) await sleep(100);
    assert.equal(json(await call('editor_status')).connected, false);
    assert.equal(await page('spatialBridge.code'), '');
  });

  await check('no script errors in the page', async () => {
    assert.deepEqual(consoleErrors, []);
  });
  await call('editor_disconnect');
} finally {
  try { ws?.close(); } catch (e) { /* closed */ }
  chrome.kill();
  await new Promise((r) => (chrome.exitCode !== null ? r() : chrome.once('exit', r)));
  server.stdin.end();
  await new Promise((r) => (server.exitCode !== null ? r() : server.once('exit', r)));
  site.close();
}

console.log(results.join('\n'));
if (stderr.trim()) console.log(`\nserver stderr:\n${stderr}`);
const failed = results.filter((r) => r.startsWith('FAIL')).length;
console.log(failed ? `\n${failed} failed` : '\nall passed');
for (let i = 0; i < 10; i++) {
  try { fs.rmSync(top, { recursive: true, force: true }); break; } catch (e) { await sleep(200); }
}
process.exit(failed ? 1 : 0);
