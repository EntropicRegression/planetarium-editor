// Drives mcp/server.mjs the way an MCP client does (JSON-RPC over stdio) in a throw-away project
// folder: the whole flow from creating a pack to exporting it, plus the refusals (paths leaving
// the folder, a link out of it, scripts in a pack, a shader the cost check refuses). No network,
// no keys. render_preview runs only when Chrome or Edge is installed (SKIP_RENDER=1 skips it).
//   node tests/mcp.test.mjs
// GPL-3.0-or-later.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'mcp', 'server.mjs');

// A project folder, a file outside it, and a 4x4 PNG to use as a picture.
const top = fs.mkdtempSync(path.join(os.tmpdir(), 'planetarium-mcp-test-'));
const root = path.join(top, 'project');
fs.mkdirSync(path.join(root, 'art'), { recursive: true });
fs.writeFileSync(path.join(top, 'secret.png'), 'outside');
function png(w, h, rgba) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (tag, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(tag), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(body)); return Buffer.concat([len, body, c]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 6;
  const raw = Buffer.concat(Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), Buffer.from(Array(w).fill(rgba).flat())])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
fs.writeFileSync(path.join(root, 'art', 'sky.png'), png(16, 9, [40, 60, 140, 255]));
let linked = false;
try {
  fs.symlinkSync(top, path.join(root, 'link-out'), 'junction');
  linked = true;
} catch (e) { /* links not allowed here: that check is skipped */ }

const server = spawn(process.execPath, [SERVER, '--root', root], { stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
server.stderr.on('data', (d) => { stderr += d; });
const pending = new Map();
readline.createInterface({ input: server.stdout }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
let nextId = 1;
const rpc = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
const json = (result) => JSON.parse(result.content.find((c) => c.type === 'text').text);

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(`ok    ${name}`);
  } catch (e) {
    results.push(`FAIL  ${name}\n      ${e.message.split('\n').join('\n      ')}`);
  }
}

const SHADER = `void mainImage(out vec4 fragColor, in vec2 fragCoord) {
    vec2 uv = fragCoord / iResolution.xy;
    float glow = 0.0;
    for (int i = 0; i < 8; i++) glow += 0.02 / length(uv - vec2(0.1 + 0.1 * float(i), 0.6 + 0.05 * sin(iTime + float(i))));
    fragColor = vec4(vec3(1.0, 0.8, 0.5) * glow, 0.0);
}`;

try {
  await check('initialize: protocol, tools capability, server name', async () => {
    const r = (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })).result;
    assert.equal(r.protocolVersion, '2025-06-18');
    assert.ok(r.capabilities.tools);
    assert.equal(r.serverInfo.name, 'planetarium-editor');
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  });
  await check('tools/list: the ten disk tools, then the nine editor tools, each with an object schema', async () => {
    const { tools } = (await rpc('tools/list', {})).result;
    assert.deepEqual(tools.map((t) => t.name), ['list_packs', 'read_pack', 'create_pack', 'add_layer', 'update_layer', 'remove_layer', 'set_manifest', 'validate_pack', 'render_preview', 'export_pack',
      'editor_connect', 'editor_status', 'editor_tools', 'editor_tool', 'editor_prompt', 'editor_prompt_result', 'editor_open_pack', 'editor_save_pack', 'editor_disconnect']);
    for (const t of tools) assert.equal(t.inputSchema.type, 'object', t.name);
    assert.ok(!tools.some((t) => /key|secret|token|credential/i.test(t.name)), 'no tool about keys');
  });
  await check('unknown method: JSON-RPC error -32601', async () => {
    assert.equal((await rpc('resources/list', {})).error.code, -32601);
  });
  await check('create_pack: a desktop pack', async () => {
    const r = await call('create_pack', { pack: 'packs/dusk', name: 'Dusk', canvas: { width: 1920, height: 1080 }, parallax: { strength: 0.07, focus: 1 } });
    assert.ok(!r.isError, r.content[0].text);
    assert.deepEqual(json(r).manifest.canvas, { width: 1920, height: 1080 });
  });
  await check('add_layer image: copies a picture from the project folder', async () => {
    const r = await call('add_layer', { pack: 'packs/dusk', type: 'image', copy_from: 'art/sky.png', depth: 1 });
    assert.ok(!r.isError, r.content[0].text);
    assert.ok(fs.existsSync(path.join(root, 'packs', 'dusk', 'sky.png')));
  });
  await check('add_layer shader: passes the cost check and is saved', async () => {
    const r = await call('add_layer', { pack: 'packs/dusk', type: 'shader', glsl: SHADER, depth: 0.9, options: { blend: 'add', scale: 0.5 } });
    assert.ok(!r.isError, r.content[0].text);
    const out = json(r);
    assert.equal(out.layer.src, 'layer1.frag');
    assert.equal(out.cost.worstIterations, 8);
  });
  await check('add_layer shader: a while loop is refused by the player cost check', async () => {
    const r = await call('add_layer', { pack: 'packs/dusk', type: 'shader', glsl: 'void mainImage(out vec4 c, in vec2 p) { float x = 0.0; while (x < 1.0) x += 0.1; c = vec4(x); }' });
    assert.ok(r.isError && /cost check/.test(r.content[0].text), r.content[0].text);
  });
  await check('update_layer: depth and options, null removes a key', async () => {
    const r = await call('update_layer', { pack: 'packs/dusk', index: 1, depth: 0.95, options: { scale: null, region: [0, 0, 1, 0.7] } });
    const layer = json(r).layer;
    assert.equal(layer.depth, 0.95);
    assert.equal(layer.scale, undefined);
    assert.deepEqual(layer.region, [0, 0, 1, 0.7]);
  });
  await check('set_manifest and read_pack', async () => {
    await call('set_manifest', { pack: 'packs/dusk', name: 'Dusk (desktop)' });
    const r = json(await call('read_pack', { pack: 'packs/dusk' }));
    assert.equal(r.manifest.name, 'Dusk (desktop)');
    assert.equal(r.manifest.layers.length, 2);
    assert.ok(r.files.some((f) => f.path === 'layer1.frag'));
  });
  await check('list_packs finds the pack', async () => {
    const r = json(await call('list_packs', {}));
    assert.deepEqual(r.packs.map((p) => p.pack), ['packs/dusk']);
  });
  await check('validate_pack: clean pack is ok, with the shader cost', async () => {
    const r = json(await call('validate_pack', { pack: 'packs/dusk' }));
    assert.ok(r.ok, r.errors.join('; '));
    assert.equal(r.player, '0.3.0');
    assert.equal(r.shaders[0].worstIterations, 8);
  });
  await check('validate_pack: a script file in the pack and a missing file are errors', async () => {
    fs.writeFileSync(path.join(root, 'packs', 'dusk', 'evil.js'), 'alert(1)');
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packs', 'dusk', 'manifest.json'), 'utf8'));
    manifest.layers.push({ type: 'image', src: 'gone.png', depth: 0.2 });
    fs.writeFileSync(path.join(root, 'packs', 'dusk', 'manifest.json'), JSON.stringify(manifest));
    const r = json(await call('validate_pack', { pack: 'packs/dusk' }));
    assert.ok(!r.ok);
    assert.ok(r.errors.some((e) => /\.js files are not allowed/.test(e)), r.errors.join('; '));
    assert.ok(r.errors.some((e) => /gone\.png" is missing/.test(e)), r.errors.join('; '));
  });
  await check('export_pack refuses a pack with errors', async () => {
    const r = await call('export_pack', { pack: 'packs/dusk' });
    assert.ok(r.isError && /has errors/.test(r.content[0].text));
  });
  await check('remove_layer with delete_file, then the pack is clean again', async () => {
    fs.unlinkSync(path.join(root, 'packs', 'dusk', 'evil.js'));
    const r = json(await call('remove_layer', { pack: 'packs/dusk', index: 2, delete_file: true }));
    assert.equal(r.layers, 2);
    assert.ok(json(await call('validate_pack', { pack: 'packs/dusk' })).ok);
  });
  await check('paths: "..", absolute, drive letter and ":" are refused', async () => {
    for (const [tool, args] of [
      ['read_pack', { pack: '../' }],
      ['create_pack', { pack: '../escape', name: 'x' }],
      ['create_pack', { pack: path.join(top, 'abs'), name: 'x' }],
      ['create_pack', { pack: 'C:/Windows/Temp/x', name: 'x' }],
      ['add_layer', { pack: 'packs/dusk', type: 'image', copy_from: '../secret.png' }],
      ['add_layer', { pack: 'packs/dusk', type: 'shader', glsl: SHADER, src: '../../out.frag' }],
      ['add_layer', { pack: 'packs/dusk', type: 'image', copy_from: 'art/sky.png', src: 'x.png:stream' }],
      ['export_pack', { pack: 'packs/dusk', output: '../out.zip' }],
    ]) {
      const r = await call(tool, args);
      assert.ok(r.isError, `${tool} ${JSON.stringify(args)} was allowed`);
    }
    assert.ok(!fs.existsSync(path.join(top, 'escape')) && !fs.existsSync(path.join(top, 'out.zip')) && !fs.existsSync(path.join(top, 'out.frag')));
  });
  await check(linked ? 'paths: a junction leading out of the project folder is refused' : 'paths: junction check skipped (links not allowed)', async () => {
    if (!linked) return;
    for (const [tool, args] of [
      ['add_layer', { pack: 'packs/dusk', type: 'image', copy_from: 'link-out/secret.png' }],
      ['create_pack', { pack: 'link-out/made-outside', name: 'x' }],
    ]) {
      const r = await call(tool, args);
      assert.ok(r.isError && /outside/.test(r.content[0].text), `${tool} ${JSON.stringify(args)}: ${r.content[0].text}`);
    }
    assert.ok(!fs.existsSync(path.join(top, 'made-outside')));
  });
  await check('export_pack: zip with the manifest, files and the GPL notice', async () => {
    const r = await call('export_pack', { pack: 'packs/dusk' });
    assert.ok(!r.isError, r.content[0].text);
    const out = json(r);
    assert.equal(out.output, 'exports/dusk.zip');
    const zip = fs.readFileSync(path.join(root, out.output));
    const text = zip.toString('latin1');
    for (const name of ['manifest.json', 'sky.png', 'layer1.frag', 'NOTICE.md']) assert.ok(text.includes(name), name);
    assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
    const again = await call('export_pack', { pack: 'packs/dusk' });
    assert.ok(again.isError && /overwrite/.test(again.content[0].text), 'second export without overwrite');
  });
  if (process.env.SKIP_RENDER) {
    results.push('skip  render_preview (SKIP_RENDER)');
  } else {
    await check('render_preview: a PNG of the pack, with the player\'s warnings', async () => {
      const r = await call('render_preview', { pack: 'packs/dusk', width: 640, height: 360, time: 1 });
      if (r.isError && /needs Google Chrome/.test(r.content[0].text)) return results.push('skip  render_preview (no Chrome / Edge)');
      assert.ok(!r.isError, r.content[0].text);
      const image = r.content.find((c) => c.type === 'image');
      assert.equal(image.mimeType, 'image/png');
      const bytes = Buffer.from(image.data, 'base64');
      assert.equal(bytes.toString('latin1', 1, 4), 'PNG');
      assert.equal(bytes.readUInt32BE(16), 640);
      const info = json(r);
      assert.deepEqual(info.warnings, [], info.warnings.join('; '));
      fs.writeFileSync(path.join(top, 'preview.png'), bytes);
    });
  }
} finally {
  server.stdin.end();
  await new Promise((r) => server.once('exit', r));
}

console.log(results.join('\n'));
const failed = results.filter((r) => r.startsWith('FAIL')).length;
console.log(failed ? `\n${failed} failed` : `\nall passed${process.env.KEEP ? `  (project folder: ${top})` : ''}`);
if (!process.env.KEEP) fs.rmSync(top, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
