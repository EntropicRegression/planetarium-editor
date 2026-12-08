#!/usr/bin/env node
// Planetarium editor MCP server: lets an AI agent (Claude Code or any MCP client) list, read,
// build, check, preview and export wallpaper packs inside one project folder.
//
//   node mcp/server.mjs --root <project folder>
//
// Transport: MCP over stdio (newline-delimited JSON-RPC 2.0). No packages needed (Node 18+).
// Everything is done on pack folders on disk; the editor page does not need to be open.
//
// Safety:
//  - every path a tool takes is relative to the project folder and may not leave it (no "..",
//    no absolute paths, no drive letters or ":" streams, no symlink or junction leading out);
//  - packs may only hold the data the app accepts (JSON, GLSL text, images, video): no scripts;
//  - render_preview opens a server on 127.0.0.1 only, on a random port behind a random token,
//    for the few seconds a render takes, and serves nothing but the player and that one pack;
//  - no API keys are read, stored or needed, and no tool touches the editor's settings.
//
// GPL-3.0-or-later.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const PLAYER_FILE = path.join(HERE, '..', 'js', 'vendor', 'planetarium-player.js');
const Player = require(PLAYER_FILE);
const SERVER_VERSION = '0.1.0';
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

// ---------------------------------------------------------------- the project folder

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const ROOT_ARG = argValue('--root') || process.env.PLANETARIUM_MCP_ROOT;
if (!ROOT_ARG) {
  process.stderr.write('planetarium-mcp: give the project folder with --root <folder> (or PLANETARIUM_MCP_ROOT).\n');
  process.exit(2);
}
let ROOT;
try {
  ROOT = fs.realpathSync(path.resolve(ROOT_ARG));
  if (!fs.statSync(ROOT).isDirectory()) throw new Error('not a folder');
} catch (e) {
  process.stderr.write(`planetarium-mcp: project folder ${ROOT_ARG} is not usable (${e.message}).\n`);
  process.exit(2);
}

class ToolError extends Error {}

const inside = (base, p) => p === base || p.startsWith(base.endsWith(path.sep) ? base : base + path.sep);

/**
 * Resolves `rel` (a path relative to `base`, itself inside the project folder) and refuses
 * anything that would end up outside `base`, including through a symlink or junction in an
 * existing part of the path.
 */
function resolveInside(base, rel, what) {
  if (typeof rel !== 'string' || !rel.trim()) throw new ToolError(`${what}: a relative path is required`);
  const clean = rel.replace(/\\/g, '/');
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(clean) || clean.startsWith('/')) throw new ToolError(`${what}: "${rel}" must be relative to the project folder`);
  if (clean.includes(':')) throw new ToolError(`${what}: "${rel}" may not contain ":"`);
  if (clean.split('/').some((part) => part === '..')) throw new ToolError(`${what}: "${rel}" may not contain ".."`);
  const full = path.resolve(base, clean);
  if (!inside(base, full)) throw new ToolError(`${what}: "${rel}" is outside the allowed folder`);
  // The nearest part of the path that exists must really be inside, after following links.
  let probe = full;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const real = fs.realpathSync(probe);
  if (!inside(fs.realpathSync(base), real)) throw new ToolError(`${what}: "${rel}" leads outside the allowed folder`);
  return full;
}

const rootPath = (rel, what) => resolveInside(ROOT, rel, what);
const relToRoot = (full) => path.relative(ROOT, full).split(path.sep).join('/');

// ---------------------------------------------------------------- packs

const MANIFEST = 'manifest.json';
const FORMAT = 1;
const EXT = {
  shader: ['frag', 'glsl', 'fs', 'txt'],
  image: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'heic', 'heif', 'avif'],
  video: ['mp4', 'm4v', 'webm', 'mkv', 'mov', '3gp'],
};
// What the app accepts in a pack (ShaderPackImporter.DATA_EXTENSIONS); files without an extension too.
const DATA_EXT = new Set([...EXT.shader, ...EXT.image, ...EXT.video, 'json', 'md', 'vert']);
const extOf = (name) => (name.includes('.') ? name.split('.').pop().toLowerCase() : '');

function packDir(rel) {
  const dir = rootPath(rel, 'pack');
  if (!fs.existsSync(path.join(dir, MANIFEST))) throw new ToolError(`pack "${rel}": no manifest.json there (use list_packs or create_pack)`);
  return dir;
}

function readManifest(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    throw new ToolError(`manifest.json is not valid JSON: ${e.message}`);
  }
}

function writeManifest(dir, manifest) {
  const tmp = path.join(dir, `.${MANIFEST}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n');
  fs.renameSync(tmp, path.join(dir, MANIFEST));
}

function filesOf(dir) {
  const out = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push({ path: path.relative(dir, full).split(path.sep).join('/'), bytes: fs.statSync(full).size });
    }
  };
  walk(dir);
  return out;
}

function layerIndex(manifest, index) {
  const layers = Array.isArray(manifest.layers) ? manifest.layers : [];
  if (!Number.isInteger(index) || index < 0 || index >= layers.length) throw new ToolError(`layer index ${index} does not exist (the pack has ${layers.length} layers, numbered from 0)`);
  return layers;
}

const clampDepth = (d) => {
  if (d === undefined) return 1;
  const v = Number(d);
  if (!Number.isFinite(v) || v < 0 || v > 1) throw new ToolError('depth must be a number from 0 (nearest) to 1 (farthest)');
  return v;
};

/** The desktop player's own cost check, plus the entry point check. Throws when refused. */
function gateShader(source) {
  if (typeof source !== 'string' || !source.trim()) throw new ToolError('glsl: the shader source is empty');
  try {
    Player.buildShaderSource(source, []);
  } catch (e) {
    throw new ToolError(`glsl: ${e.message}`);
  }
  const cost = Player.checkShaderCost(source);
  if (!cost.ok) throw new ToolError(`glsl refused by the player ${Player.VERSION} cost check: ${cost.errors.join('; ')}`);
  if (cost.ratio > Player.DISABLE_RATIO) throw new ToolError(`glsl: loops run ${cost.worstIterations} times per pixel, ${Math.round(cost.ratio)}x the budget; the player would turn this layer off. Use fewer iterations.`);
  return cost;
}

const OPTION_KEYS = new Set(['type', 'src', 'depth']);
function mergeOptions(layer, options) {
  if (options === undefined) return;
  if (options === null || typeof options !== 'object' || Array.isArray(options)) throw new ToolError('options must be an object');
  for (const [key, value] of Object.entries(options)) {
    if (OPTION_KEYS.has(key)) throw new ToolError(`options.${key}: set it with its own argument`);
    if (value === null) delete layer[key];
    else layer[key] = value;
  }
}

/** Checks a pack the way the app and the desktop player would load it. */
function validate(dir) {
  const errors = [];
  const warnings = [];
  const shaders = [];
  let manifest;
  try {
    manifest = readManifest(dir);
  } catch (e) {
    return { ok: false, errors: [e.message], warnings, shaders };
  }
  const fmt = manifest.format === undefined ? 1 : manifest.format;
  if (!Number.isInteger(fmt) || fmt > FORMAT) errors.push(`format ${fmt} is newer than ${FORMAT}: the app would refuse the pack`);
  if (manifest.name !== undefined && typeof manifest.name !== 'string') errors.push('name must be a string');
  if (manifest.canvas !== undefined) {
    const c = manifest.canvas;
    if (!c || !(Number(c.width) > 0) || !(Number(c.height) > 0)) errors.push('canvas must be { "width": >0, "height": >0 }');
  }
  if (manifest.parallax !== undefined) {
    const s = Number(manifest.parallax && manifest.parallax.strength);
    if (manifest.parallax.strength !== undefined && !(s >= 0 && s <= 0.2)) errors.push('parallax.strength must be 0..0.2');
  }
  if (!Array.isArray(manifest.layers) || !manifest.layers.length) errors.push('layers: the pack has no layers');
  const fileInPack = (src, what) => {
    try {
      const full = resolveInside(dir, src, what);
      if (!fs.existsSync(full)) {
        errors.push(`${what}: file "${src}" is missing`);
        return null;
      }
      return full;
    } catch (e) {
      errors.push(e.message);
      return null;
    }
  };
  (manifest.layers || []).forEach((layer, i) => {
    const what = `layers[${i}]`;
    if (!layer || !EXT[layer.type]) {
      errors.push(`${what}: type must be "image", "video" or "shader"`);
      return;
    }
    if (layer.depth !== undefined && !(Number(layer.depth) >= 0 && Number(layer.depth) <= 1)) errors.push(`${what}: depth must be 0..1`);
    const full = fileInPack(layer.src, `${what}.src`);
    if (full && !EXT[layer.type].includes(extOf(layer.src))) warnings.push(`${what}: "${layer.src}" has an unusual extension for a ${layer.type} layer`);
    for (const c of Array.isArray(layer.channels) ? layer.channels : []) if (c && c !== 'self') fileInPack(c, `${what}.channels`);
    for (const s of Array.isArray(layer.sprites) ? layer.sprites : []) if (s && s.src) fileInPack(s.src, `${what}.sprites`);
    if (layer.type === 'shader' && full) {
      const source = fs.readFileSync(full, 'utf8');
      const cost = Player.checkShaderCost(source);
      let entry = null;
      try {
        Player.buildShaderSource(source, (manifest.params || []).map((p) => p.id));
      } catch (e) {
        entry = e.message;
        errors.push(`${what}: ${e.message}`);
      }
      if (!cost.ok) errors.push(`${what}: refused by the player cost check: ${cost.errors.join('; ')}`);
      else if (cost.ratio > Player.DISABLE_RATIO) errors.push(`${what}: loops ${Math.round(cost.ratio)}x over budget, the player would turn the layer off`);
      else if (cost.overBudget) warnings.push(`${what}: loops ${cost.ratio.toFixed(1)}x over budget, the player starts it at a lower resolution`);
      for (const w of cost.warnings) warnings.push(`${what}: ${w}`);
      shaders.push({ layer: i, src: layer.src, ok: cost.ok && !entry, worstIterations: cost.worstIterations, ratio: cost.ratio, overBudget: cost.overBudget });
    }
  });
  for (const f of filesOf(dir)) {
    const ext = extOf(f.path.split('/').pop());
    if (ext && !DATA_EXT.has(ext)) errors.push(`"${f.path}": .${ext} files are not allowed in a pack (only JSON, GLSL text, images and video)`);
  }
  if (!manifest.canvas && (manifest.layers || []).some((l) => l && l.type === 'video' && (l.x || l.y || l.scale || l.rotation))) {
    warnings.push('video placement options need a "canvas" in the manifest');
  }
  return { ok: errors.length === 0, errors, warnings, shaders, player: Player.VERSION, limits: Player.LIMITS };
}

// ---------------------------------------------------------------- zip (deflate, no packages)

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const packed = zlib.deflateRawSync(data);
    const store = packed.length >= data.length;
    const body = store ? data : packed;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, body);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x0800, 8);
    head.writeUInt16LE(store ? 0 : 8, 10);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(body.length, 20);
    head.writeUInt32LE(data.length, 24);
    head.writeUInt16LE(nameBuf.length, 28);
    head.writeUInt32LE(offset, 42);
    central.push(head, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBuf, end]);
}

// ---------------------------------------------------------------- preview rendering

function findBrowser() {
  const env = process.env.PLANETARIUM_CHROME;
  if (env && fs.existsSync(env)) return env;
  const candidates = process.platform === 'win32'
    ? [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap((base) => [
      path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ])
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return candidates.find((c) => fs.existsSync(c)) || null;
}

const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', json: 'application/json', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A server on 127.0.0.1 for one render: the render page, the player, and files of one pack. */
async function startRenderServer(dir) {
  const token = randomBytes(16).toString('hex');
  const fixed = { 'render.html': path.join(HERE, 'render.html'), 'player.js': PLAYER_FILE };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const parts = decodeURIComponent(url.pathname).split('/').filter(Boolean);
    let file = null;
    if (parts[0] === token && parts.length === 2 && fixed[parts[1]]) file = fixed[parts[1]];
    else if (parts[0] === token && parts[1] === 'pack' && parts.length > 2) {
      try {
        file = resolveInside(dir, parts.slice(2).join('/'), 'file');
      } catch (e) {
        file = null;
      }
    }
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    const size = fs.statSync(file).size;
    const type = MIME[extOf(file)] || 'application/octet-stream';
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range) {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' });
      fs.createReadStream(file, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes' });
      fs.createReadStream(file).pipe(res);
    }
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).on('error', reject));
  return { server, base: `http://127.0.0.1:${server.address().port}/${token}/` };
}

/** Opens a page in headless Chrome / Edge, waits for its title to say DONE, screenshots it. */
async function renderPage(url, width, height, timeoutSec) {
  const browser = findBrowser();
  if (!browser) throw new ToolError('render_preview needs Google Chrome or Microsoft Edge (or set PLANETARIUM_CHROME to a Chromium browser)');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'planetarium-mcp-'));
  const child = spawn(browser, [
    '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`,
    '--enable-unsafe-swiftshader', '--hide-scrollbars', '--force-device-scale-factor=1', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--no-default-browser-check', 'about:blank',
  ], { stdio: 'ignore' });
  let ws = null;
  try {
    let port = null;
    for (let i = 0; i < 100 && !port; i++) {
      try {
        port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
      } catch (e) { await sleep(100); }
    }
    if (!port) throw new ToolError('the browser did not start');
    let pageWs = null;
    for (let i = 0; i < 50 && !pageWs; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const page = list.find((t) => t.type === 'page');
        if (page) pageWs = page.webSocketDebuggerUrl;
      } catch (e) { /* not ready */ }
      if (!pageWs) await sleep(100);
    }
    if (!pageWs) throw new ToolError('the browser has no page');
    ws = new WebSocket(pageWs);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new ToolError('could not reach the browser')), { once: true });
    });
    let nextId = 1;
    const waiting = new Map();
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && waiting.has(msg.id)) {
        waiting.get(msg.id)(msg);
        waiting.delete(msg.id);
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, (msg) => (msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)));
      ws.send(JSON.stringify({ id, method, params }));
    });
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url });
    const deadline = Date.now() + timeoutSec * 1000;
    let title = '';
    while (Date.now() < deadline && !/^(DONE|ERROR)/.test(title)) {
      await sleep(150);
      const r = await Promise.race([send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }), sleep(5000)]);
      if (r) title = r.result.value || '';
    }
    if (!/^DONE/.test(title)) throw new ToolError(title.startsWith('ERROR') ? `the player could not show the pack: ${title.slice(6)}` : 'the render timed out');
    const info = await send('Runtime.evaluate', { expression: 'JSON.stringify(window.renderInfo || {})', returnByValue: true });
    const shot = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 1 } });
    return { png: shot.data, info: JSON.parse(info.result.value || '{}') };
  } finally {
    try { if (ws) ws.close(); } catch (e) { /* closed */ }
    child.kill();
    await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
    for (let i = 0; i < 10; i++) {
      try {
        fs.rmSync(profile, { recursive: true, force: true });
        break;
      } catch (e) { await sleep(200); }
    }
  }
}

// ---------------------------------------------------------------- tools

const packArg = { type: 'string', description: 'The pack folder, relative to the project folder, e.g. "packs/night".' };

const TOOLS = [
  {
    name: 'list_packs',
    description: 'Lists the wallpaper packs (folders holding manifest.json) in the project folder, up to 3 levels deep.',
    inputSchema: { type: 'object', properties: {} },
    run() {
      const packs = [];
      const walk = (dir, depth) => {
        if (fs.existsSync(path.join(dir, MANIFEST))) {
          let m = {};
          try { m = readManifest(dir); } catch (e) { m = { name: '(manifest.json is not valid JSON)' }; }
          packs.push({ pack: relToRoot(dir) || '.', name: m.name || path.basename(dir), layers: Array.isArray(m.layers) ? m.layers.length : 0, canvas: m.canvas || null });
          return;
        }
        if (depth >= 3) return;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') walk(path.join(dir, e.name), depth + 1);
      };
      walk(ROOT, 0);
      return { root: ROOT, packs };
    },
  },
  {
    name: 'read_pack',
    description: 'Returns a pack\'s manifest.json and its files with their sizes. Layer indexes used by the other tools are positions in manifest.layers, from 0.',
    inputSchema: { type: 'object', properties: { pack: packArg }, required: ['pack'] },
    run({ pack }) {
      const dir = packDir(pack);
      return { pack, manifest: readManifest(dir), files: filesOf(dir) };
    },
  },
  {
    name: 'create_pack',
    description: 'Creates a new, empty pack folder with a manifest. Desktop wallpapers use canvas {width:1920,height:1080} and parallax {strength:0.07}; phone ones {width:1080,height:2400} and 0.045.',
    inputSchema: {
      type: 'object',
      properties: {
        pack: packArg,
        name: { type: 'string', description: 'Name shown in the app\'s library.' },
        canvas: { type: 'object', properties: { width: { type: 'integer' }, height: { type: 'integer' } }, required: ['width', 'height'], description: 'The shape the pack is laid out on.' },
        parallax: { type: 'object', properties: { strength: { type: 'number' }, focus: { type: 'number' } }, description: 'Tilt parallax: strength 0..0.2, focus 0..1 (the depth that stays still).' },
      },
      required: ['pack', 'name'],
    },
    run({ pack, name, canvas, parallax }) {
      const dir = rootPath(pack, 'pack');
      if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new ToolError(`"${pack}" already exists and is not empty`);
      fs.mkdirSync(dir, { recursive: true });
      const manifest = { format: FORMAT, name: String(name).slice(0, 80) };
      if (canvas) manifest.canvas = { width: Math.round(Number(canvas.width)), height: Math.round(Number(canvas.height)) };
      if (parallax) manifest.parallax = parallax;
      manifest.layers = [];
      writeManifest(dir, manifest);
      return { pack, manifest };
    },
  },
  {
    name: 'add_layer',
    description: 'Adds a layer to a pack. image / video: give copy_from (a file elsewhere in the project folder, copied into the pack) or src (a file already in the pack). shader: give glsl (Shadertoy style: define mainImage only), which must pass the desktop player 0.3.0 cost check (for loops with constant bounds, no while / do); it is saved as src (default layerN.frag). options holds the type\'s extra keys from docs/PACK_FORMAT.md, e.g. blend, scale, channels, region (shader); x, y, scale, rotation, opacity, blend, loop (video); sprites, depthMap (image).',
    inputSchema: {
      type: 'object',
      properties: {
        pack: packArg,
        type: { type: 'string', enum: ['image', 'video', 'shader'] },
        depth: { type: 'number', description: '1 = farthest (default), 0 = nearest.' },
        src: { type: 'string', description: 'File name inside the pack.' },
        copy_from: { type: 'string', description: 'image / video: a file in the project folder to copy into the pack.' },
        glsl: { type: 'string', description: 'shader: the fragment shader source.' },
        options: { type: 'object', description: 'Extra layer keys, see the description.' },
      },
      required: ['pack', 'type'],
    },
    run({ pack, type, depth, src, copy_from: copyFrom, glsl, options }) {
      const dir = packDir(pack);
      const manifest = readManifest(dir);
      if (!Array.isArray(manifest.layers)) manifest.layers = [];
      if (!EXT[type]) throw new ToolError('type must be "image", "video" or "shader"');
      const layer = { type, src: '', depth: clampDepth(depth) };
      let cost = null;
      if (type === 'shader') {
        const name = src || `layer${manifest.layers.length}.frag`;
        if (!EXT.shader.includes(extOf(name))) throw new ToolError(`src: a shader file ends in .${EXT.shader.join(', .')}`);
        const target = resolveInside(dir, name, 'src');
        if (glsl === undefined) {
          if (!fs.existsSync(target)) throw new ToolError('glsl is required (or src naming a shader file already in the pack)');
          cost = gateShader(fs.readFileSync(target, 'utf8'));
        } else {
          cost = gateShader(glsl);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, glsl);
        }
        layer.src = name;
      } else if (copyFrom) {
        const from = rootPath(copyFrom, 'copy_from');
        if (!fs.existsSync(from) || !fs.statSync(from).isFile()) throw new ToolError(`copy_from: "${copyFrom}" is not a file`);
        const name = src || path.basename(from);
        if (!EXT[type].includes(extOf(name))) throw new ToolError(`a ${type} layer needs a .${EXT[type].join(', .')} file`);
        const target = resolveInside(dir, name, 'src');
        if (path.resolve(from) !== path.resolve(target)) {
          if (fs.existsSync(target)) throw new ToolError(`"${name}" is already in the pack; give another src`);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.copyFileSync(from, target);
        }
        layer.src = name;
      } else if (src) {
        if (!fs.existsSync(resolveInside(dir, src, 'src'))) throw new ToolError(`src: "${src}" is not in the pack (use copy_from to bring a file in)`);
        if (!EXT[type].includes(extOf(src))) throw new ToolError(`a ${type} layer needs a .${EXT[type].join(', .')} file`);
        layer.src = src;
      } else {
        throw new ToolError(`a ${type} layer needs copy_from or src`);
      }
      mergeOptions(layer, options);
      manifest.layers.push(layer);
      writeManifest(dir, manifest);
      return { pack, index: manifest.layers.length - 1, layer, cost: cost && { worstIterations: cost.worstIterations, ratio: cost.ratio, overBudget: cost.overBudget, warnings: cost.warnings } };
    },
  },
  {
    name: 'update_layer',
    description: 'Changes a layer: depth, its extra keys (options; a null value removes the key), or, for a shader layer, its source (glsl, checked like add_layer).',
    inputSchema: {
      type: 'object',
      properties: { pack: packArg, index: { type: 'integer' }, depth: { type: 'number' }, options: { type: 'object' }, glsl: { type: 'string' } },
      required: ['pack', 'index'],
    },
    run({ pack, index, depth, options, glsl }) {
      const dir = packDir(pack);
      const manifest = readManifest(dir);
      const layer = layerIndex(manifest, index)[index];
      let cost = null;
      if (glsl !== undefined) {
        if (layer.type !== 'shader') throw new ToolError('glsl: only a shader layer has a source');
        cost = gateShader(glsl);
        fs.writeFileSync(resolveInside(dir, layer.src, 'src'), glsl);
      }
      if (depth !== undefined) layer.depth = clampDepth(depth);
      mergeOptions(layer, options);
      writeManifest(dir, manifest);
      return { pack, index, layer, cost: cost && { worstIterations: cost.worstIterations, ratio: cost.ratio, overBudget: cost.overBudget, warnings: cost.warnings } };
    },
  },
  {
    name: 'remove_layer',
    description: 'Removes a layer from the manifest. With delete_file true its file is deleted too, unless another layer still uses it.',
    inputSchema: { type: 'object', properties: { pack: packArg, index: { type: 'integer' }, delete_file: { type: 'boolean' } }, required: ['pack', 'index'] },
    run({ pack, index, delete_file: deleteFile }) {
      const dir = packDir(pack);
      const manifest = readManifest(dir);
      const [removed] = layerIndex(manifest, index).splice(index, 1);
      let deleted = null;
      if (deleteFile && removed.src && !manifest.layers.some((l) => l.src === removed.src)) {
        const file = resolveInside(dir, removed.src, 'src');
        if (fs.existsSync(file)) {
          fs.unlinkSync(file);
          deleted = removed.src;
        }
      }
      writeManifest(dir, manifest);
      return { pack, removed, deleted, layers: manifest.layers.length };
    },
  },
  {
    name: 'set_manifest',
    description: 'Changes pack-level settings: name, canvas, parallax, params (the user parameters of shader layers). A null value removes canvas, parallax or params.',
    inputSchema: {
      type: 'object',
      properties: {
        pack: packArg,
        name: { type: 'string' },
        canvas: { type: ['object', 'null'], properties: { width: { type: 'integer' }, height: { type: 'integer' } } },
        parallax: { type: ['object', 'null'], properties: { strength: { type: 'number' }, focus: { type: 'number' } } },
        params: { type: ['array', 'null'], items: { type: 'object' }, description: 'e.g. [{ "id": "speed", "type": "float", "min": 0, "max": 3, "default": 1 }]' },
      },
      required: ['pack'],
    },
    run({ pack, name, canvas, parallax, params }) {
      const dir = packDir(pack);
      const manifest = readManifest(dir);
      if (name !== undefined) manifest.name = String(name).slice(0, 80);
      for (const [key, value] of [['canvas', canvas], ['parallax', parallax], ['params', params]]) {
        if (value === null) delete manifest[key];
        else if (value !== undefined) manifest[key] = key === 'canvas' ? { width: Math.round(Number(value.width)), height: Math.round(Number(value.height)) } : value;
      }
      writeManifest(dir, manifest);
      return { pack, manifest };
    },
  },
  {
    name: 'validate_pack',
    description: 'Checks a pack the way the app and the desktop player load it: manifest fields, every referenced file present and inside the pack, nothing but JSON / GLSL / images / video in it, and each shader through the player 0.3.0 cost check (while / do loops refused, loops over 1024 iterations per pixel lower the resolution, 64x over turns the layer off). Shaders are compiled only by render_preview.',
    inputSchema: { type: 'object', properties: { pack: packArg }, required: ['pack'] },
    run({ pack }) {
      return { pack, ...validate(packDir(pack)) };
    },
  },
  {
    name: 'render_preview',
    description: 'Renders the pack with the desktop player in a headless browser and returns a PNG. Use it to look at the result, at a moment in time and with a tilt (mouse parallax) to check for exposed edges. Shader compile errors and player warnings come back with the picture.',
    inputSchema: {
      type: 'object',
      properties: {
        pack: packArg,
        width: { type: 'integer', description: 'Default 1280 (desktop canvas) or 540 (portrait canvas). 64..2560.' },
        height: { type: 'integer', description: 'Default 720 or 1200. 64..2560.' },
        time: { type: 'number', description: 'Seconds into the animation, 0..20. Default 2.' },
        tilt_x: { type: 'number', description: '-1..1, default 0.' },
        tilt_y: { type: 'number', description: '-1..1, default 0.' },
      },
      required: ['pack'],
    },
    async run({ pack, width, height, time, tilt_x: tiltX, tilt_y: tiltY }) {
      const dir = packDir(pack);
      const m = readManifest(dir);
      const landscape = !m.canvas || m.canvas.width >= m.canvas.height;
      const size = (v, d) => Math.min(2560, Math.max(64, Math.round(Number(v) || d)));
      const w = size(width, landscape ? 1280 : 540);
      const h = size(height, landscape ? 720 : 1200);
      const t = Math.min(20, Math.max(0, Number(time) || 2));
      const tilt = (v) => Math.min(1, Math.max(-1, Number(v) || 0));
      const { server, base } = await startRenderServer(dir);
      try {
        const q = new URLSearchParams({ w, h, t, tx: tilt(tiltX), ty: tilt(tiltY) });
        const { png, info } = await renderPage(`${base}render.html?${q}`, w, h, 60);
        return { content: [
          { type: 'image', data: png, mimeType: 'image/png' },
          { type: 'text', text: JSON.stringify({ pack, width: w, height: h, time: t, warnings: info.warnings || [], layers: info.layers || [] }, null, 2) },
        ] };
      } finally {
        server.close();
      }
    },
  },
  {
    name: 'export_pack',
    description: 'Checks the pack (validate_pack) and, if it has no errors, writes it as a .zip the phone app, the desktop player and the editor can open. The zip also carries NOTICE.md: made with the GPL-3.0 Planetarium editor, with the source link.',
    inputSchema: {
      type: 'object',
      properties: {
        pack: packArg,
        output: { type: 'string', description: 'Where to write the .zip, relative to the project folder. Default exports/<pack folder name>.zip.' },
        overwrite: { type: 'boolean', description: 'Replace an existing file. Default false.' },
      },
      required: ['pack'],
    },
    run({ pack, output, overwrite }) {
      const dir = packDir(pack);
      const check = validate(dir);
      if (!check.ok) throw new ToolError(`the pack has errors, fix them first:\n- ${check.errors.join('\n- ')}`);
      const out = rootPath(output || `exports/${path.basename(dir)}.zip`, 'output');
      if (extOf(out) !== 'zip') throw new ToolError('output must end in .zip');
      if (inside(dir, out)) throw new ToolError('output may not be inside the pack itself');
      if (fs.existsSync(out) && !overwrite) throw new ToolError(`"${relToRoot(out)}" exists; pass overwrite: true to replace it`);
      const entries = filesOf(dir)
        .filter((f) => !f.path.startsWith('.') && f.path !== 'NOTICE.md')
        .map((f) => ({ name: f.path, data: fs.readFileSync(path.join(dir, f.path)) }));
      entries.push({ name: 'NOTICE.md', data: Buffer.from(`Made with the Planetarium editor, free software under the GNU General Public License v3.0 or later.\nSource code: ${Player.SOURCE_URL}\n\nThe pictures, video and shaders in this pack belong to whoever made them.\n`) });
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, makeZip(entries));
      return { pack, output: relToRoot(out), bytes: fs.statSync(out).size, files: entries.length, warnings: check.warnings };
    },
  },
];

// ---------------------------------------------------------------- the open editor (bridge)
//
// The editor page cannot listen, so it connects out to us: while the person ticks "allow" in
// its 外部代理 dialog it shows a pairing code and keeps knocking on 127.0.0.1:<bridge port>.
// We open that port only when the agent calls editor_connect with the code, and pair only with
// the page that presents the same code. Commands then travel on the page's long polls.

const BRIDGE_PORT = Number(argValue('--bridge-port') || process.env.PLANETARIUM_BRIDGE_PORT) || 8767;
const bridge = { server: null, expected: null, session: null, info: null, queue: [], held: null, pending: new Map(), lastSeen: 0, onPaired: null, nextId: 1 };
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const ALLOWED_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

function bridgeConnected() {
  return !!bridge.session && Date.now() - bridge.lastSeen < 60000;
}

function dropSession(reason) {
  bridge.session = null;
  bridge.info = null;
  if (bridge.held) {
    bridge.held.writeHead(410).end();
    bridge.held = null;
  }
  for (const [, p] of bridge.pending) p.reject(new ToolError(reason));
  bridge.pending.clear();
  bridge.queue = [];
}

function flush() {
  if (!bridge.held || !bridge.queue.length) return;
  const res = bridge.held;
  bridge.held = null;
  clearTimeout(res.timer);
  const body = JSON.stringify(bridge.queue.shift());
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
}

function startBridge() {
  if (bridge.server) return Promise.resolve();
  const server = http.createServer((req, res) => {
    const origin = req.headers.origin;
    // Only the editor: served from this computer, or opened as a file (origin "null").
    if (origin && origin !== 'null' && !ALLOWED_ORIGIN.test(origin)) {
      res.writeHead(403).end();
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin || 'null');
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Private-Network': 'true' }).end();
      return;
    }
    const route = new URL(req.url, 'http://127.0.0.1').pathname;
    if (req.method !== 'POST' || !route.startsWith('/bridge/')) {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 200 * 1024 * 1024) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch (e) {
        res.writeHead(400).end();
        return;
      }
      const json = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      const op = route.slice('/bridge/'.length);
      if (op === 'hello') {
        if (!bridge.expected || normCode(body.code) !== bridge.expected) {
          json(403, { error: 'no agent is waiting for this code' });
          return;
        }
        if (bridge.session) dropSession('the editor connected again');
        bridge.expected = null; // one pairing per code
        bridge.session = randomBytes(24).toString('hex');
        bridge.info = body.info || null;
        bridge.lastSeen = Date.now();
        json(200, { session: bridge.session });
        if (bridge.onPaired) bridge.onPaired();
        return;
      }
      if (!bridge.session || body.session !== bridge.session) {
        json(403, { error: 'not paired' });
        return;
      }
      bridge.lastSeen = Date.now();
      if (op === 'next') {
        if (bridge.held) {
          clearTimeout(bridge.held.timer);
          bridge.held.writeHead(204).end();
        }
        bridge.held = res;
        res.timer = setTimeout(() => {
          if (bridge.held === res) {
            bridge.held = null;
            res.writeHead(204).end();
          }
        }, 20000);
        res.on('close', () => {
          if (bridge.held === res) bridge.held = null;
        });
        flush();
        return;
      }
      if (op === 'result') {
        const p = bridge.pending.get(body.id);
        if (p) {
          bridge.pending.delete(body.id);
          clearTimeout(p.timer);
          if (body.ok) p.resolve(body.result);
          else p.reject(new ToolError(`the editor says: ${body.error}`));
        }
        json(200, {});
        return;
      }
      if (op === 'bye') {
        dropSession('the editor closed the connection');
        json(200, {});
        return;
      }
      res.writeHead(404).end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', (e) => reject(new ToolError(e.code === 'EADDRINUSE'
      ? `port ${BRIDGE_PORT} on 127.0.0.1 is in use (another Planetarium MCP server is probably running; close it, or start this one with --bridge-port and open the editor with ?bridgePort=)`
      : `cannot open the bridge: ${e.message}`)));
    server.listen(BRIDGE_PORT, '127.0.0.1', () => {
      bridge.server = server;
      resolve();
    });
  });
}

function editorCommand(op, args, timeoutMs = 180000) {
  if (!bridgeConnected()) return Promise.reject(new ToolError('no editor is connected: open the editor, tick 允許外部代理連線 in its 外部代理 dialog, and call editor_connect with the code it shows'));
  const id = bridge.nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      bridge.pending.delete(id);
      reject(new ToolError(`the editor did not answer "${op}" within ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    bridge.pending.set(id, { resolve, reject, timer });
    bridge.queue.push({ id, op, args });
    flush();
  });
}

/** Reads a zip as written by the editor (stored) or by export_pack (deflated). */
function readZip(buf) {
  const files = [];
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new ToolError('not a zip file');
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(at + 10);
    const packed = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const extra = buf.readUInt16LE(at + 30);
    const comment = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + packed);
    if (!name.endsWith('/')) files.push({ name, data: method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw) });
    at += 46 + nameLen + extra + comment;
  }
  return files;
}

const EDITOR_TOOLS = [
  {
    name: 'editor_connect',
    description: 'Connects to the editor open on this computer. The person ticks 允許外部代理連線 in the editor\'s 外部代理 dialog, which shows a pairing code like "K7Q-4ZP"; ask them for it and pass it here. Waits until the editor pairs (default 60 s).',
    inputSchema: { type: 'object', properties: { code: { type: 'string', description: 'The pairing code the editor shows.' }, timeout_sec: { type: 'number', description: '5..300, default 60.' } }, required: ['code'] },
    async run({ code, timeout_sec: timeoutSec }) {
      const wanted = normCode(code);
      if (wanted.length < 6) throw new ToolError('the pairing code has 6 letters and digits, e.g. K7Q-4ZP');
      await startBridge();
      if (bridgeConnected()) dropSession('a new pairing was requested');
      bridge.expected = wanted;
      const limit = Math.min(300, Math.max(5, Number(timeoutSec) || 60)) * 1000;
      const paired = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), limit);
        bridge.onPaired = () => { clearTimeout(timer); resolve(true); };
      });
      bridge.onPaired = null;
      if (!paired) {
        bridge.expected = null;
        throw new ToolError(`no editor paired with code ${code} within ${limit / 1000} s. Check that the editor's 外部代理 dialog has 允許外部代理連線 ticked and shows this code (it changes each time the box is ticked).`);
      }
      return { connected: true, port: BRIDGE_PORT, editor: await editorCommand('status', {}) };
    },
  },
  {
    name: 'editor_status',
    description: 'Whether an editor is connected, and if so its scene (name, canvas, layer count) and whether its built-in assistant is set up, busy, and allowed to take prompts.',
    inputSchema: { type: 'object', properties: {} },
    async run() {
      const off = () => ({ connected: false, listening: !!bridge.server, port: BRIDGE_PORT });
      if (!bridgeConnected()) return off();
      try {
        return { connected: true, port: BRIDGE_PORT, editor: await editorCommand('status', {}) };
      } catch (e) {
        // The editor left while we asked (its box was unticked, or the page closed).
        if (!bridgeConnected()) return off();
        throw e;
      }
    },
  },
  {
    name: 'editor_tools',
    description: 'Lists the tools of the connected editor: the same ones its built-in assistant uses (get_scene, set_scene, add_svg_layer, add_pixel_layer, add_shader_layer, add_image_layer, update_layer_art, update_layer, delete_layer, view_canvas, ...), with their input schemas. Call them with editor_tool.',
    inputSchema: { type: 'object', properties: {} },
    async run() {
      return await editorCommand('tools', {});
    },
  },
  {
    name: 'editor_tool',
    description: 'Calls one of the connected editor\'s tools (see editor_tools) on the open scene; the person sees the change at once. view_canvas returns a picture. Start with get_scene.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, input: { type: 'object' } }, required: ['name'] },
    async run({ name, input }) {
      const result = await editorCommand('tool', { name, input: input || {} });
      return { content: result.parts.map((p) => (p.type === 'image' ? { type: 'image', data: p.data, mimeType: p.mimeType } : { type: 'text', text: p.text })) };
    },
  },
  {
    name: 'editor_prompt',
    description: 'Gives the editor\'s built-in AI assistant a prompt, as if the person typed it, and waits for it to finish (default up to 600 s). It runs with the person\'s own model and key (billed to them); you get its replies, the tools it used and any errors, never the key. Only works when the person has ticked 也允許它對內建 AI 助手下指令. If it is still working when the wait ends, call editor_prompt_result later.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, timeout_sec: { type: 'number', description: '10..1800, default 600.' } }, required: ['text'] },
    async run({ text, timeout_sec: timeoutSec }) {
      if (!String(text || '').trim()) throw new ToolError('text is empty');
      await editorCommand('prompt', { text: String(text) });
      const deadline = Date.now() + Math.min(1800, Math.max(10, Number(timeoutSec) || 600)) * 1000;
      for (;;) {
        await sleep(1500);
        const r = await editorCommand('prompt_result', {});
        if (!r.running) return r;
        if (Date.now() > deadline) return { running: true, seconds: r.seconds, hint: 'still working; call editor_prompt_result to get the outcome' };
      }
    },
  },
  {
    name: 'editor_prompt_result',
    description: 'The outcome of the last editor_prompt: { running } while the built-in assistant is still working, then its replies, tools, notices, error and the scene.',
    inputSchema: { type: 'object', properties: {} },
    async run() {
      return await editorCommand('prompt_result', {});
    },
  },
  {
    name: 'editor_open_pack',
    description: 'Opens a pack from the project folder in the connected editor, replacing the scene there (the person can undo with the editor\'s own controls only partly, so ask first if the scene has work in it). Returns notes about anything the editor cannot show.',
    inputSchema: { type: 'object', properties: { pack: packArg }, required: ['pack'] },
    async run({ pack }) {
      const dir = packDir(pack);
      const entries = filesOf(dir).filter((f) => !f.path.startsWith('.')).map((f) => ({ name: f.path, data: fs.readFileSync(path.join(dir, f.path)) }));
      return await editorCommand('load_pack', { zip: makeZip(entries).toString('base64') });
    },
  },
  {
    name: 'editor_save_pack',
    description: 'Exports the connected editor\'s scene as a wallpaper pack into the project folder: as a .zip (output) and/or unpacked into a pack folder (pack), which the other tools (validate_pack, render_preview, export_pack) can then use.',
    inputSchema: {
      type: 'object',
      properties: {
        output: { type: 'string', description: 'A .zip path in the project folder.' },
        pack: { type: 'string', description: 'A new (or empty) folder in the project folder to unpack into.' },
        overwrite: { type: 'boolean', description: 'Replace an existing .zip. Default false.' },
      },
    },
    async run({ output, pack, overwrite }) {
      if (!output && !pack) throw new ToolError('give output (a .zip), pack (a folder), or both');
      const out = output ? rootPath(output, 'output') : null;
      if (out && extOf(out) !== 'zip') throw new ToolError('output must end in .zip');
      if (out && fs.existsSync(out) && !overwrite) throw new ToolError(`"${output}" exists; pass overwrite: true to replace it`);
      const dir = pack ? rootPath(pack, 'pack') : null;
      if (dir && fs.existsSync(dir) && fs.readdirSync(dir).length) throw new ToolError(`"${pack}" is not empty`);
      const result = await editorCommand('export_pack', {});
      const zip = Buffer.from(result.zip, 'base64');
      const written = {};
      if (out) {
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, zip);
        written.output = relToRoot(out);
      }
      if (dir) {
        fs.mkdirSync(dir, { recursive: true });
        for (const f of readZip(zip)) {
          const target = resolveInside(dir, f.name, 'file in the zip');
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, f.data);
        }
        written.pack = relToRoot(dir);
        written.check = validate(dir);
      }
      return { ...written, bytes: zip.length, scene: result.scene };
    },
  },
  {
    name: 'editor_disconnect',
    description: 'Ends the connection to the editor and closes the bridge port.',
    inputSchema: { type: 'object', properties: {} },
    async run() {
      const was = bridgeConnected();
      dropSession('disconnected by the agent');
      bridge.expected = null;
      if (bridge.server) {
        bridge.server.close();
        bridge.server.closeAllConnections?.();
        bridge.server = null;
      }
      return { disconnected: was };
    },
  },
];
TOOLS.push(...EDITOR_TOOLS);

// ---------------------------------------------------------------- MCP over stdio

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const toolsByName = new Map(TOOLS.map((t) => [t.name, t]));

async function callTool(name, args) {
  const tool = toolsByName.get(name);
  if (!tool) return { content: [{ type: 'text', text: `Unknown tool "${name}".` }], isError: true };
  try {
    const result = await tool.run(args || {});
    if (result && Array.isArray(result.content)) return result;
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
  } catch (e) {
    if (!(e instanceof ToolError)) process.stderr.write(`planetarium-mcp: ${name}: ${e.stack || e}\n`);
    return { content: [{ type: 'text', text: e instanceof ToolError ? e.message : `${name} failed: ${e.message}` }], isError: true };
  }
}

async function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => id !== undefined && send({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => id !== undefined && send({ jsonrpc: '2.0', id, error: { code, message } });
  switch (method) {
    case 'initialize': {
      const asked = params && params.protocolVersion;
      reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'planetarium-editor', version: SERVER_VERSION },
        instructions: `Builds Planetarium wallpaper packs (docs/PACK_FORMAT.md) inside the project folder ${ROOT}. All paths are relative to it. Typical flow: list_packs or create_pack, add_layer from far (depth 1) to near (depth 0), validate_pack, render_preview to look at it (also with tilt_x/tilt_y at -1 and 1), export_pack.`,
      });
      return;
    }
    case 'ping':
      reply({});
      return;
    case 'tools/list':
      reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      return;
    case 'tools/call':
      reply(await callTool(params && params.name, params && params.arguments));
      return;
    default:
      if (method && method.startsWith('notifications/')) return;
      fail(-32601, `Method not found: ${method}`);
  }
}

// One request at a time, in order: tools write manifests, and the order of edits matters.
let queue = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (e) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  queue = queue.then(() => handle(msg)).catch((e) => process.stderr.write(`planetarium-mcp: ${e.stack || e}\n`));
}).on('close', () => queue.then(() => process.exit(0)));
process.stderr.write(`planetarium-mcp ${SERVER_VERSION}: project folder ${ROOT}\n`);
