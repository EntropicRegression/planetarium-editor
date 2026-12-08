// Lets an outside AI agent (through mcp/server.mjs) work in this open editor: call the same tools
// the built-in assistant has, open and save packs, and, if the person allows it, give the
// built-in assistant a prompt.
//
// The page connects out to the MCP server's bridge on 127.0.0.1 (it cannot listen itself). It
// does so only while "allow" is ticked in the 外部代理 dialog, which is off whenever the page
// loads. Ticking it shows a one-time code; the person gives that code to their agent, whose
// editor_connect call must present it. So no other program and no other web page can pair with
// the editor without the person seeing the code, and the agent never gets the AI keys: prompts
// run inside the page with the person's own settings. GPL-3.0-or-later.
(function () {
  'use strict';

  const t = window.WallI18n.t;
  const $ = (id) => document.getElementById(id);
  const PORT = Number(new URLSearchParams(location.search).get('bridgePort')) || 8767;
  const BASE = `http://127.0.0.1:${PORT}/bridge`;
  // Unambiguous letters and digits: no 0/O, 1/I/L.
  const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

  let enabled = false;
  let code = '';
  let session = '';
  let loop = 0; // bumped to stop a running loop
  let lastPrompt = null; // { promise, outcome, startedAt }

  function newCode() {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    const chars = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
    return `${chars.slice(0, 3)}-${chars.slice(3)}`;
  }

  function setStatus(kind, message) {
    $('bridgeStatus').textContent = message;
    $('bridgeStatus').dataset.kind = kind;
    const btn = $('bridgeBtn');
    btn.classList.toggle('bridge-on', kind === 'connected');
    btn.classList.toggle('bridge-wait', kind === 'waiting');
    btn.textContent = kind === 'connected' ? t`外部代理・已連線` : t`外部代理`;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function post(pathName, body) {
    const response = await fetch(`${BASE}/${pathName}`, {
      method: 'POST',
      // text/plain keeps it a simple request (no preflight); the body is JSON.
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify(body),
    });
    return response;
  }

  function bytesToBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  function base64ToBytes(b64) {
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  function summary() {
    const s = window.spatialEditor.state;
    const A = window.spatialAssistant;
    return {
      name: s.name,
      canvas: { width: s.canvasW, height: s.canvasH },
      layers: s.layers.length,
      prompts_allowed: $('bridgePrompt').checked,
      assistant_ready: A.isReady(),
      assistant_busy: A.isRunning(),
    };
  }

  /** Tool results come as parts: text, or an image as a data URL. */
  function encodeParts(parts) {
    return (Array.isArray(parts) ? parts : [parts]).map((p) => {
      if (p && p.type === 'image') {
        const m = /^data:([^;]+);base64,(.*)$/.exec(p.dataUrl || p.url || '') || [];
        return { type: 'image', mimeType: p.mediaType || m[1] || 'image/png', data: p.data || m[2] || '' };
      }
      return { type: 'text', text: p && typeof p.text === 'string' ? p.text : JSON.stringify(p) };
    });
  }

  async function run(op, args) {
    const E = window.spatialEditor;
    const A = window.spatialAssistant;
    switch (op) {
      case 'status':
        return summary();
      case 'tools':
        return { tools: A.toolList() };
      case 'tool': {
        const tool = A.toolList().find((x) => x.name === args.name);
        if (!tool) throw new Error(`there is no editor tool named "${args.name}"`);
        const problem = window.WallAI.invalid(tool, args.input || {});
        if (problem) throw new Error(problem);
        return { parts: encodeParts(await A.runTool(args.name, args.input || {})) };
      }
      case 'prompt': {
        if (!$('bridgePrompt').checked) throw new Error('prompts to the built-in assistant are not allowed: the person has to tick that in the editor\'s 外部代理 dialog');
        if (A.isRunning()) throw new Error('the built-in assistant is busy with another message');
        if (!A.isReady()) throw new Error('the built-in assistant has no model or key set up; the person has to do that in its settings');
        A.setOpen(true);
        const entry = { outcome: null, startedAt: Date.now() };
        entry.promise = A.send(String(args.text || '')).then((outcome) => { entry.outcome = outcome; return outcome; });
        lastPrompt = entry;
        return { started: true };
      }
      case 'prompt_result': {
        if (!lastPrompt) return { running: false, none: true };
        if (!lastPrompt.outcome) return { running: true, seconds: Math.round((Date.now() - lastPrompt.startedAt) / 1000) };
        return { running: false, ...lastPrompt.outcome, scene: summary() };
      }
      case 'load_pack': {
        const notes = await E.loadPack(base64ToBytes(args.zip));
        return { notes, scene: summary() };
      }
      case 'export_pack':
        return { zip: bytesToBase64(await E.buildPackZip()), scene: summary() };
      default:
        throw new Error(`unknown operation ${op}`);
    }
  }

  async function connectLoop(id) {
    let wait = 1000;
    while (id === loop) {
      if (!session) {
        // Pair: the MCP server answers only once the agent has given it this code.
        try {
          const r = await post('hello', { code, info: summary() });
          if (id !== loop) return;
          if (r.ok) {
            session = (await r.json()).session;
            setStatus('connected', t`已和外部代理連線。它可以操作這個編輯器的圖層${$('bridgePrompt').checked ? t`,也可以對內建 AI 助手下指令` : ''}。`);
            wait = 1000;
            continue;
          }
          setStatus('waiting', t`等待外部代理連線…把上面的配對碼告訴它。`);
        } catch (error) {
          if (id !== loop) return;
          setStatus('waiting', t`等待外部代理連線…(還找不到 MCP 伺服器,請讓代理先呼叫 editor_connect)`);
        }
        await sleep(2000);
        continue;
      }
      // Paired: take the next command (long poll), do it, send the result.
      try {
        const r = await post('next', { session });
        if (id !== loop) return;
        if (r.status === 204) continue;
        if (r.status === 403 || r.status === 410) {
          session = '';
          setStatus('waiting', t`外部代理已中斷連線。等待重新連線…`);
          continue;
        }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const command = await r.json();
        let reply;
        try {
          reply = { id: command.id, ok: true, result: await run(command.op, command.args || {}) };
        } catch (error) {
          reply = { id: command.id, ok: false, error: String((error && error.message) || error) };
        }
        if (id !== loop) return;
        await post('result', { session, ...reply });
        wait = 1000;
      } catch (error) {
        if (id !== loop) return;
        setStatus('waiting', t`和外部代理的連線中斷了,重試中…`);
        await sleep(wait);
        wait = Math.min(wait * 2, 10000);
        session = '';
      }
    }
  }

  function setEnabled(on) {
    enabled = on;
    loop++;
    if (session) post('bye', { session }).catch(() => {});
    session = '';
    $('bridgeCodeRow').hidden = !on;
    if (!on) {
      code = '';
      setStatus('off', t`未開啟。`);
      return;
    }
    code = newCode();
    $('bridgeCode').textContent = code;
    setStatus('waiting', t`等待外部代理連線…把上面的配對碼告訴它。`);
    connectLoop(loop);
  }

  function init() {
    $('bridgeBtn').addEventListener('click', () => $('bridgeDialog').showModal());
    $('bridgeDone').addEventListener('click', () => $('bridgeDialog').close());
    $('bridgeEnable').checked = false;
    $('bridgePrompt').checked = false;
    $('bridgeEnable').addEventListener('change', () => setEnabled($('bridgeEnable').checked));
    $('bridgePrompt').addEventListener('change', () => {
      if (session) setStatus('connected', t`已和外部代理連線。它可以操作這個編輯器的圖層${$('bridgePrompt').checked ? t`,也可以對內建 AI 助手下指令` : ''}。`);
    });
    $('bridgePort').textContent = String(PORT);
    // The desktop program says where its installer put the MCP server; show the command that
    // registers it. In a browser (serve.py) there is no such field and the row stays hidden.
    if (location.protocol !== 'file:') {
      fetch('/api/status', { headers: { 'x-wall-editor': '1' } })
        .then((r) => (r.ok ? r.json() : null))
        .then((status) => {
          if (!status || typeof status.mcp_server !== 'string') return;
          const portArgs = PORT === 8767 ? '' : ` --bridge-port ${PORT}`;
          $('bridgeSetup').textContent = `claude mcp add planetarium --scope user -- node "${status.mcp_server}" --root "${t`你的專案資料夾`}"${portArgs}`;
          $('bridgeSetupRow').hidden = false;
        })
        .catch(() => {});
    }
    setStatus('off', t`未開啟。`);
    window.addEventListener('pagehide', () => {
      if (session) navigator.sendBeacon(`${BASE}/bye`, new Blob([JSON.stringify({ session })], { type: 'text/plain' }));
    });
  }

  init();
  window.spatialBridge = { setEnabled, get code() { return code; }, get connected() { return !!session; } };
})();
