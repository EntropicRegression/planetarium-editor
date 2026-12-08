/*!
 * Planetarium desktop player 0.3.0 (prototype)
 * Plays a Planetarium wallpaper pack (docs/PACK_FORMAT.md) in a WebGL 2 canvas, for desktop
 * hosts: an embedding page (a background layer), Lively Wallpaper, or an exporter that renders
 * still frames and video.
 *
 * Copyright (C) Planetarium contributors.
 * This program is free software: you can redistribute it and/or modify it under the terms of the
 * GNU General Public License as published by the Free Software Foundation, version 3 or later.
 * It is distributed WITHOUT ANY WARRANTY; see <https://www.gnu.org/licenses/gpl-3.0.html>.
 * Source code: https://github.com/EntropicRegression/planetarium (folder desktop-player/)
 */
// A port of the Android engine (app/src/main/java/app/planetarium/engine): Scene, ImageLayer,
// ShaderLayer, ShaderSource. Where this file and the Kotlin code disagree, the Kotlin code and
// docs/PACK_FORMAT.md are the reference, except for the desktop rules listed in README.md.
//
// A pack is data only. This player fetches manifest.json, params.json, GLSL text and raster
// images; it never loads or runs a script from a pack.
(function (root) {
  'use strict';

  const VERSION = '0.3.0';
  const SOURCE_URL = 'https://github.com/EntropicRegression/planetarium';
  const LICENSE = 'GPL-3.0-or-later';

  const FORMAT = 1;
  const CLEAR = [0.04, 0.04, 0.06, 1];
  const MAX_CHANNELS = 4;
  const MIN_SHADER_SCALE = 0.25;
  const MAX_SPRITES = 4;
  const SPRITE_UNIT = 2;
  const DEPTH_MAP_SIZE = 1024;
  const MAX_FRAME_STEP_SEC = 0.1;

  /**
   * Desktop budget for shaders: see checkShaderCost. Set from measurements on an RTX 4060 Ti
   * (tools/shaderbench.html; numbers in the README). 1024 iterations per pixel of the costliest
   * loop body measured (one value-noise octave) take 72 ms per frame at 3840x2160 and 18 ms at
   * 1920x1080: far from the driver's 2 s timeout even before the render scale comes down.
   * Full-screen passes themselves are cheap (16 at 4K: 1.3 ms), so the layer and pass counts are
   * about memory and sanity more than time.
   * Going over a loop limit is not an error: the layer starts at a lower render scale, and is
   * turned off only past DISABLE_RATIO times the limit. Too many layers or passes: the extra
   * layers are turned off.
   */
  const LIMITS = {
    sourceBytes: 1 << 20,
    loopIterations: 1024,
    nestedIterations: 1024,
    shaderLayers: 8,
    passesPerFrame: 16,
  };
  /** Over this many times a loop limit, a shader is off: even its lowest render scale (1/16 of the pixels) would be 4x over. */
  const DISABLE_RATIO = 64;
  /** Load-time probe: stop enlarging the test drawing once one takes this long. */
  const PROBE_STOP_MS = 4;

  const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp']);
  const SHADER_EXT = new Set(['frag', 'glsl', 'fs', 'txt']);

  // ------------------------------------------------------------------ pack reading

  /**
   * A path from the manifest, made relative to the pack root. Refuses anything that could reach
   * outside the pack: URLs, absolute paths, and ".." past the root.
   */
  function packPath(src) {
    if (typeof src !== 'string' || !src) throw new Error('empty path');
    const s = src.replace(/\\/g, '/');
    if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('/')) throw new Error(`path must be inside the pack: ${src}`);
    const out = [];
    for (const part of s.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') {
        if (!out.length) throw new Error(`path must be inside the pack: ${src}`);
        out.pop();
      } else {
        out.push(part);
      }
    }
    if (!out.length) throw new Error(`empty path: ${src}`);
    return out.join('/');
  }

  function extensionOf(path) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
  }

  /**
   * Where a pack's files come from:
   *  - a string: the URL of the pack's folder (the one holding manifest.json);
   *  - { files: Map<path, Blob> }: an unpacked zip or dropped folder;
   *  - { read: async (path) => Blob }: anything else.
   * Returns { read(path) -> Blob, head(path, n) -> Uint8Array, media(path) -> { url, release } }.
   * media() is for <video>: a pack on a server is streamed from its URL (the server should answer
   * Range requests), anything else goes through a blob: URL.
   */
  function readerFor(source) {
    const fromBlobs = (read) => ({
      read,
      head: async (path, n) => new Uint8Array(await (await read(path)).slice(0, n).arrayBuffer()),
      media: async (path) => {
        const url = URL.createObjectURL(await read(path));
        return { url, release: () => URL.revokeObjectURL(url) };
      },
    });
    if (typeof source === 'string') {
      const base = new URL(source.endsWith('/') ? source : source + '/', root.location ? root.location.href : undefined);
      const urlOf = (path) => new URL(path.split('/').map(encodeURIComponent).join('/'), base);
      const read = async (path) => {
        const response = await fetch(urlOf(path), { credentials: 'same-origin' });
        if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
        return response.blob();
      };
      return {
        read,
        // The first bytes only, without downloading a whole video.
        head: async (path, n) => {
          const response = await fetch(urlOf(path), { credentials: 'same-origin', headers: { Range: `bytes=0-${n - 1}` } });
          if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
          const reader = response.body.getReader();
          const out = new Uint8Array(n);
          let got = 0;
          while (got < n) {
            const { done, value } = await reader.read();
            if (done) break;
            const take = Math.min(n - got, value.length);
            out.set(value.subarray(0, take), got);
            got += take;
          }
          reader.cancel().catch(() => {});
          return out.subarray(0, got);
        },
        media: async (path) => ({ url: urlOf(path).href, release() {} }),
      };
    }
    if (source && source.files instanceof Map) {
      return fromBlobs(async (path) => {
        const blob = source.files.get(path);
        if (!blob) throw new Error(`${path}: not in the pack`);
        return blob;
      });
    }
    if (source && typeof source.read === 'function') return fromBlobs((path) => source.read(path));
    throw new Error('unknown pack source');
  }

  /** Reads manifest.json (and params.json if there is one). Assets are read when a player loads the pack. */
  async function loadPack(source) {
    const reader = readerFor(source);
    const read = reader.read;
    const manifest = JSON.parse(await (await read('manifest.json')).text());
    if (!manifest || typeof manifest !== 'object') throw new Error('manifest.json is not an object');
    const format = Number.isFinite(manifest.format) ? manifest.format : 1;
    if (format > FORMAT) throw new Error(`pack format ${format} is newer than supported ${FORMAT}`);
    const layers = (Array.isArray(manifest.layers) ? manifest.layers : []).map((l) => ({
      type: String(l && l.type),
      src: String(l && l.src),
      depth: Number.isFinite(l && l.depth) ? l.depth : 1,
      options: l || {},
    }));
    let savedParams = {};
    try {
      savedParams = JSON.parse(await (await read('params.json')).text()) || {};
    } catch (e) {
      // No params.json: the defaults apply.
    }
    return { manifest, name: String(manifest.name || ''), layers, read, head: reader.head, media: reader.media, savedParams };
  }

  async function readText(pack, src, maxBytes) {
    const blob = await pack.read(packPath(src));
    if (blob.size > maxBytes) throw new Error(`${src}: file too large`);
    return blob.text();
  }

  /** True if the bytes start like a raster image the player accepts (no SVG, HTML or anything else). */
  async function looksLikeRaster(blob) {
    const b = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    const is = (...magic) => magic.every((v, i) => b[i] === v);
    return is(0x89, 0x50, 0x4e, 0x47) || is(0xff, 0xd8, 0xff) || is(0x47, 0x49, 0x46, 0x38) || is(0x42, 0x4d) ||
      (is(0x52, 0x49, 0x46, 0x46) && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50);
  }

  /**
   * Decodes a pack image so its longest side is at most maxSize. Colours premultiplied, as the
   * Android bitmaps are. flip: row 0 at the bottom (shader channels, Shadertoy convention).
   * Returns { bitmap, width, height }: width and height are the file's own size, before any
   * downscaling, which is what sprite positions are measured in.
   */
  async function decodeImage(pack, src, maxSize, flip) {
    const path = packPath(src);
    if (!IMAGE_EXT.has(extensionOf(path))) throw new Error(`${src}: not an image file type the player accepts`);
    const blob = await pack.read(path);
    if (!(await looksLikeRaster(blob))) throw new Error(`${src}: not a PNG, JPEG, WebP, GIF or BMP image`);
    const options = { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none', imageOrientation: flip ? 'flipY' : 'from-image' };
    let bitmap = await createImageBitmap(blob, options);
    const width = bitmap.width;
    const height = bitmap.height;
    const longest = Math.max(width, height);
    if (longest > maxSize) {
      const k = maxSize / longest;
      const resized = await createImageBitmap(blob, Object.assign({}, options, {
        resizeWidth: Math.max(1, Math.floor(width * k)),
        resizeHeight: Math.max(1, Math.floor(height * k)),
        resizeQuality: 'high',
      }));
      bitmap.close();
      return { bitmap: resized, width, height };
    }
    return { bitmap, width, height };
  }

  /** Width / height of the pack's canvas, or null (see canvasAspect in Scene.kt). */
  function canvasAspect(manifest) {
    const c = manifest.canvas;
    if (!c) return null;
    const w = Number(c.width);
    const h = Number(c.height);
    return w > 0 && h > 0 ? w / h : null;
  }

  function parallaxOf(manifest) {
    const p = manifest.parallax || {};
    const num = (v, d) => (Number.isFinite(v) ? v : d);
    const strength = Math.min(0.2, Math.max(0, num(p.strength, 0.04)));
    const focus = Math.min(1, Math.max(0, num(p.focus, 1)));
    return {
      strength,
      focus,
      factor: (depth) => focus - depth,
      margin: (depth) => strength * Math.abs(focus - depth),
    };
  }

  // ------------------------------------------------------------------ shader source

  const VERTEX = `#version 300 es
layout(location = 0) in vec2 aPos;
out vec2 vUv;
void main() {
    vUv = aPos * 0.5 + 0.5;
    gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

  const BUILTINS = [
    ['vec3', 'iResolution', ''],
    ['float', 'iTime', ''],
    ['float', 'iTimeDelta', ''],
    ['int', 'iFrame', ''],
    ['vec4', 'iMouse', ''],
    ['sampler2D', 'iChannel0', ''],
    ['sampler2D', 'iChannel1', ''],
    ['sampler2D', 'iChannel2', ''],
    ['sampler2D', 'iChannel3', ''],
    ['vec3', 'iChannelResolution', '[4]'],
    ['float', 'uOffset', ''],
    ['vec3', 'uTouch', ''],
    ['vec2', 'uTilt', ''],
    ['int', 'uPass', ''],
  ];
  const ORIGIN = 'planetariumOrigin';
  const RESERVED = new Set(BUILTINS.map((b) => b[1]).concat(['main', 'mainImage', 'planetariumFragColor', ORIGIN, 'vUv', 'aPos']));
  const COMMENTS = /\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
  const VERSION_LINE = /^[ \t]*#[ \t]*version\b[^\n]*/m;
  const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

  /** The author's shader as handed to the compiler: ShaderSource.build in the app. */
  function buildShaderSource(userSource, paramIds) {
    const source = String(userSource).replace(/^﻿/, '').replace(/\r\n/g, '\n');
    const code = source.replace(COMMENTS, ' ');
    const hasVersion = VERSION_LINE.test(code);
    const hasMain = /\bvoid\s+main\s*\(/.test(code);
    const hasMainImage = /\bvoid\s+mainImage\s*\(/.test(code);
    if (hasMainImage && !hasMain) {
      const declared = (name) => new RegExp(`\\buniform\\s+(?:(?:highp|mediump|lowp)\\s+)?\\w+\\s+${name}\\b`).test(code);
      let out = '#version 300 es\nprecision highp float;\nprecision highp int;\nprecision highp sampler2D;\n';
      for (const [type, name, suffix] of BUILTINS) if (!declared(name)) out += `uniform ${type} ${name}${suffix};\n`;
      for (const id of paramIds || []) if (!declared(id)) out += `uniform float ${id};\n`;
      out += '#line 1\n';
      out += source.replace(new RegExp(VERSION_LINE.source, 'gm'), '');
      out += `\nuniform vec2 ${ORIGIN};\nout vec4 planetariumFragColor;\nvoid main() {\n` +
        '    vec4 color = vec4(0.0, 0.0, 0.0, 1.0);\n' +
        `    mainImage(color, gl_FragCoord.xy + ${ORIGIN});\n` +
        '    planetariumFragColor = color;\n}\n';
      return out;
    }
    if (hasVersion && hasMain) return source;
    if (hasMain) throw new Error('A complete shader must start with #version 300 es; or define only void mainImage(out vec4 fragColor, in vec2 fragCoord).');
    throw new Error('No entry point: define void mainImage(out vec4 fragColor, in vec2 fragCoord), or a complete shader with #version 300 es and void main().');
  }

  /**
   * Static cost check for one shader, before it is compiled. A desktop wallpaper runs behind
   * everything else the person does, so a pack gets a fixed budget:
   *  - while / do-while loops are refused (their length cannot be known): the only refusal,
   *    with a source over limits.sourceBytes;
   *  - a for loop with a constant bound should run at most limits.loopIterations times, and loops
   *    nested in one another at most limits.nestedIterations times together. Going over is a
   *    warning; `ratio` (how many times over, 1 when within) lets the layer start at a lower
   *    render scale, or be turned off past DISABLE_RATIO;
   *  - a for loop whose bound is not a constant is allowed but reported as a warning.
   * Loops reached through function calls are not multiplied together: this is a guard against
   * runaway packs, not a profiler. The load-time probe and the runtime guards cover the rest.
   */
  function checkShaderCost(source, limits) {
    const L = Object.assign({}, LIMITS, limits || {});
    const errors = [];
    const warnings = [];
    const text = String(source);
    if (new Blob([text]).size > L.sourceBytes) errors.push(`source larger than ${L.sourceBytes} bytes`);
    const code = text.replace(COMMENTS, ' ');
    if (/\bwhile\s*\(/.test(code) || /\bdo\s*\{/.test(code)) errors.push('while / do loops are not allowed; use a for loop with a constant bound');

    const stack = []; // { depth, iterations }
    let depth = 0;
    let worst = 1;
    let ratio = 1;
    for (let i = 0; i < code.length; i++) {
      const c = code[i];
      if (c === '{') {
        depth++;
        continue;
      }
      if (c === '}') {
        depth--;
        while (stack.length && stack[stack.length - 1].depth > depth) stack.pop();
        continue;
      }
      if (c !== 'f' || code.slice(i, i + 3) !== 'for' || /\w/.test(code[i - 1] || '') || /\w/.test(code[i + 3] || '')) continue;
      let j = i + 3;
      while (/\s/.test(code[j] || '')) j++;
      if (code[j] !== '(') continue;
      let k = j;
      let parens = 0;
      for (; k < code.length; k++) {
        if (code[k] === '(') parens++;
        else if (code[k] === ')' && --parens === 0) break;
      }
      const header = code.slice(j + 1, k);
      const iterations = loopIterations(header);
      if (iterations === null) {
        warnings.push(`loop without a constant bound: for (${header.trim()})`);
      } else if (iterations > L.loopIterations) {
        warnings.push(`loop runs ${iterations} times (budget ${L.loopIterations}): for (${header.trim()})`);
        ratio = Math.max(ratio, iterations / L.loopIterations);
      }
      let m = k + 1;
      while (/\s/.test(code[m] || '')) m++;
      const total = stack.reduce((p, s) => p * s.iterations, 1) * (iterations || 1);
      worst = Math.max(worst, total);
      if (total > L.nestedIterations && stack.length) {
        warnings.push(`nested loops run ${total} times (budget ${L.nestedIterations})`);
        ratio = Math.max(ratio, total / L.nestedIterations);
      }
      // A braced body: the loop is open until its closing brace.
      if (code[m] === '{') stack.push({ depth: depth + 1, iterations: iterations || 1 });
      i = k;
    }
    return { ok: errors.length === 0, errors, warnings, worstIterations: worst, ratio, overBudget: ratio > 1 };
  }

  /** Iterations of `for (init; cond; step)` when all three are simple constants, else null. */
  function loopIterations(header) {
    const parts = header.split(';');
    if (parts.length !== 3) return null;
    const init = /=\s*(-?[0-9]+(?:\.[0-9]*)?)\s*$/.exec(parts[0].trim());
    const cond = /^\s*\w+\s*(<=|<|>=|>)\s*(-?[0-9]+(?:\.[0-9]*)?)\s*$/.exec(parts[1]);
    const step = parts[2].trim();
    if (!init || !cond) return null;
    let delta = null;
    if (/^(\+\+\w+|\w+\+\+)$/.test(step)) delta = 1;
    else if (/^(--\w+|\w+--)$/.test(step)) delta = -1;
    else {
      const m = /^\w+\s*([+-])=\s*([0-9]+(?:\.[0-9]*)?)$/.exec(step);
      if (m) delta = (m[1] === '-' ? -1 : 1) * Number(m[2]);
    }
    if (!delta) return null;
    const a = Number(init[1]);
    const b = Number(cond[2]);
    const span = cond[1] === '<' || cond[1] === '>' ? b - a : b - a + Math.sign(delta);
    const n = Math.ceil(span / delta);
    return Number.isFinite(n) ? Math.max(0, n) : null;
  }

  // ------------------------------------------------------------------ GL helpers

  function compileProgram(gl, vertexSrc, fragmentSrc) {
    const compile = (type, src) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, src);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const log = (gl.getShaderInfoLog(shader) || 'compile failed').replace(/\u0000/g, '').trim();
        gl.deleteShader(shader);
        throw new Error(log);
      }
      return shader;
    };
    const vs = compile(gl.VERTEX_SHADER, vertexSrc);
    let fs;
    try {
      fs = compile(gl.FRAGMENT_SHADER, fragmentSrc);
    } catch (e) {
      gl.deleteShader(vs);
      throw e;
    }
    const program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.bindAttribLocation(program, 0, 'aPos');
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = (gl.getProgramInfoLog(program) || 'link failed').trim();
      gl.deleteProgram(program);
      throw new Error(log);
    }
    return program;
  }

  function createTexture(gl, bitmap, { filter = gl.LINEAR, wrap = gl.CLAMP_TO_EDGE, mipmap = false } = {}) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmap ? gl.LINEAR_MIPMAP_LINEAR : filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    if (mipmap) gl.generateMipmap(gl.TEXTURE_2D);
    return { id: texture, width: bitmap.width, height: bitmap.height };
  }

  /** An RGBA8 texture with a framebuffer around it, cleared to transparent black. */
  function createTarget(gl, width, height) {
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    if (complete) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return {
      texture, framebuffer, width, height, complete,
      release() {
        gl.deleteFramebuffer(framebuffer);
        gl.deleteTexture(texture);
      },
    };
  }

  /**
   * Cover fit for content of `aspect`, zoomed in by `margin` on every side so a parallax slide of
   * up to `margin` never shows the edge; `shift` is the slide at full tilt. coverFit in Scene.kt,
   * without page scrolling (uOffset is fixed at 0.5 on the desktop).
   */
  function coverFit(aspect, frame, margin, shift) {
    const viewAspect = frame.width / frame.height;
    const baseX = aspect > viewAspect ? viewAspect / aspect : 1;
    const baseY = aspect > viewAspect ? 1 : aspect / viewAspect;
    const zoom = 1 / (1 + 2 * margin);
    const scaleX = baseX * zoom;
    const scaleY = baseY * zoom;
    return { scaleX, scaleY, offsetX: -frame.input.tiltX * shift * scaleX, offsetY: -frame.input.tiltY * shift * scaleY };
  }

  // ------------------------------------------------------------------ image layer

  const IMAGE_VERT = `#version 300 es
layout(location = 0) in vec2 aPos;
uniform vec2 uScale;
uniform vec2 uOffset;
out vec2 vUv;
void main() {
    vec2 uv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
    vUv = (uv - 0.5) * uScale + 0.5 + uOffset;
    gl_Position = vec4(aPos, 0.0, 1.0);
}
`;
  const IMAGE_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform sampler2D uDepth;
uniform float uHasDepth;
uniform vec2 uShift;
uniform float uFocus;
uniform sampler2D uSprite0;
uniform sampler2D uSprite1;
uniform sampler2D uSprite2;
uniform sampler2D uSprite3;
uniform vec4 uSpriteRect0;
uniform vec4 uSpriteRect1;
uniform vec4 uSpriteRect2;
uniform vec4 uSpriteRect3;
uniform vec2 uSpriteFrame0;
uniform vec2 uSpriteFrame1;
uniform vec2 uSpriteFrame2;
uniform vec2 uSpriteFrame3;
in vec2 vUv;
out vec4 fragColor;
vec4 sprite(sampler2D tex, vec4 rect, vec2 frame, vec2 uv, vec4 base) {
    vec2 p = (uv - rect.xy) / rect.zw;
    if (frame.y < 0.5 || p.x < 0.0 || p.x >= 1.0 || p.y < 0.0 || p.y >= 1.0) return base;
    return texture(tex, vec2((p.x + frame.x) / frame.y, p.y));
}
void main() {
    vec2 uv = vUv;
    if (uHasDepth > 0.5) {
        float depth = 1.0 - texture(uDepth, vUv).r;
        uv += uShift * (uFocus - depth);
    }
    vec4 color = texture(uTex, uv);
    color = sprite(uSprite0, uSpriteRect0, uSpriteFrame0, uv, color);
    color = sprite(uSprite1, uSpriteRect1, uSpriteFrame1, uv, color);
    color = sprite(uSprite2, uSpriteRect2, uSpriteFrame2, uv, color);
    color = sprite(uSprite3, uSpriteRect3, uSpriteFrame3, uv, color);
    fragColor = color;
}
`;

  /** Frame of a sprite strip at `t` seconds: Sprite.frameAt in ImageLayer.kt. */
  function spriteFrame(s, t) {
    if (s.frames <= 1) return 0;
    let index;
    if (s.play === 'swing') {
      index = Math.round((0.5 - 0.5 * Math.cos(2 * Math.PI * t / s.period)) * (s.frames - 1));
    } else if (s.play === 'sometimes') {
      const duration = (s.frames - 1) / s.fps;
      const slot = Math.floor(t / s.every);
      const noise = Math.sin(slot * 12.9898) * 43758.5453;
      const jitter = noise - Math.floor(noise);
      const into = t - (slot * s.every + jitter * Math.max(0, s.every - duration));
      index = into < 0 || into >= duration ? 0 : 1 + Math.floor(into * s.fps);
    } else {
      index = ((Math.floor(t * s.fps) % s.frames) + s.frames) % s.frames;
    }
    return Math.min(s.frames - 1, Math.max(0, index));
  }

  async function createImageLayer(ctx, pack, spec) {
    const { gl } = ctx;
    const parallax = parallaxOf(pack.manifest);
    const decoded = await decodeImage(pack, spec.src, ctx.maxTextureSize, false);
    const picture = decoded.bitmap;
    const imageW = decoded.width;
    const imageH = decoded.height;
    const owned = [];
    try {
      const texture = createTexture(gl, picture);
      owned.push(texture.id);
      let depthMap = null;
      if (spec.options.depthMap) {
        const bitmap = (await decodeImage(pack, spec.options.depthMap, Math.min(DEPTH_MAP_SIZE, ctx.maxTextureSize), false)).bitmap;
        depthMap = createTexture(gl, bitmap);
        bitmap.close();
        owned.push(depthMap.id);
      }
      const sprites = [];
      const list = Array.isArray(spec.options.sprites) ? spec.options.sprites.slice(0, MAX_SPRITES) : [];
      for (const json of list) {
        if (!json || typeof json !== 'object') continue;
        const frames = Math.max(1, Math.floor(Number(json.frames) || 1));
        const decodedSheet = await decodeImage(pack, json.src, ctx.maxTextureSize, false);
        const sheet = decodedSheet.bitmap;
        const sheetW = decodedSheet.width;
        const sheetH = decodedSheet.height;
        const tex = createTexture(gl, sheet, { filter: gl.NEAREST });
        sheet.close();
        owned.push(tex.id);
        const num = (v, d) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : d);
        // Positions and sizes are in pixels of the files as authored, whatever size they were decoded at.
        sprites.push({
          texture: tex, frames,
          u: num(json.x, 0) / imageW, v: num(json.y, 0) / imageH,
          w: sheetW / frames / imageW, h: sheetH / imageH,
          play: typeof json.play === 'string' ? json.play : 'loop',
          fps: Math.min(60, Math.max(0.1, num(json.fps, 8))),
          period: Math.max(0.1, num(json.period, 2)),
          every: Math.max(0.1, num(json.every, 6)),
        });
      }
      picture.close();

      const program = ctx.imageProgram();
      const u = (name) => gl.getUniformLocation(program, name);
      const uni = {
        scale: u('uScale'), offset: u('uOffset'), tex: u('uTex'), depth: u('uDepth'), hasDepth: u('uHasDepth'),
        shift: u('uShift'), focus: u('uFocus'),
        sprites: [0, 1, 2, 3].map((i) => u(`uSprite${i}`)),
        rects: [0, 1, 2, 3].map((i) => u(`uSpriteRect${i}`)),
        frames: [0, 1, 2, 3].map((i) => u(`uSpriteFrame${i}`)),
      };
      const usesTilt = parallax.strength > 0 && (depthMap !== null || parallax.factor(spec.depth) !== 0);

      return {
        kind: 'image',
        src: spec.src,
        animated: sprites.length > 0,
        usesTilt,
        passes: 1,
        prepare() {},
        draw(frame) {
          const aspect = texture.width / texture.height;
          const fit = depthMap
            ? coverFit(aspect, frame, parallax.strength * Math.max(parallax.focus, 1 - parallax.focus), 0)
            : coverFit(aspect, frame, parallax.margin(spec.depth), parallax.strength * parallax.factor(spec.depth));
          gl.useProgram(program);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, texture.id);
          gl.uniform1i(uni.tex, 0);
          gl.uniform2f(uni.scale, fit.scaleX, fit.scaleY);
          gl.uniform2f(uni.offset, fit.offsetX, fit.offsetY);
          gl.uniform1i(uni.depth, 1);
          if (depthMap) {
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, depthMap.id);
            gl.uniform1f(uni.hasDepth, 1);
            gl.uniform1f(uni.focus, parallax.focus);
            gl.uniform2f(uni.shift, -frame.input.tiltX * parallax.strength * fit.scaleX, -frame.input.tiltY * parallax.strength * fit.scaleY);
          } else {
            gl.uniform1f(uni.hasDepth, 0);
          }
          for (let i = 0; i < MAX_SPRITES; i++) {
            const s = sprites[i];
            gl.uniform1i(uni.sprites[i], SPRITE_UNIT + i);
            if (!s) {
              gl.uniform2f(uni.frames[i], 0, 0);
              continue;
            }
            gl.activeTexture(gl.TEXTURE0 + SPRITE_UNIT + i);
            gl.bindTexture(gl.TEXTURE_2D, s.texture.id);
            gl.uniform4f(uni.rects[i], s.u, s.v, s.w, s.h);
            gl.uniform2f(uni.frames[i], spriteFrame(s, frame.timeSec), s.frames);
          }
          gl.activeTexture(gl.TEXTURE0);
          ctx.drawQuad();
        },
        release() {
          owned.forEach((t) => gl.deleteTexture(t));
        },
      };
    } catch (e) {
      owned.forEach((t) => gl.deleteTexture(t));
      picture.close();
      throw e;
    }
  }

  // ------------------------------------------------------------------ shader layer

  const BLIT_FRAG = `#version 300 es
precision mediump float;
uniform sampler2D uTex;
in vec2 vUv;
out vec4 fragColor;
void main() {
    fragColor = texture(uTex, vUv);
}
`;

  /** Pack parameters as ShaderConfig.readParams reads them, with the host's overrides on top. */
  function paramsOf(pack, overrides) {
    const defs = Array.isArray(pack.manifest.params) ? pack.manifest.params : [];
    const seen = new Set();
    const out = [];
    for (const def of defs) {
      if (!def || typeof def !== 'object') continue;
      const id = String(def.id || '');
      const type = def.type === undefined ? 'float' : def.type;
      if (type !== 'float' || !IDENTIFIER.test(id) || id.startsWith('gl_') || id.includes('__') || RESERVED.has(id) || seen.has(id)) continue;
      seen.add(id);
      const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
      const fallback = Number.isNaN(num(def.default)) ? 0 : num(def.default);
      let value = num(overrides && overrides[id]);
      if (Number.isNaN(value)) value = num(pack.savedParams[id]);
      if (Number.isNaN(value)) value = fallback;
      const min = num(def.min);
      const max = num(def.max);
      if (!Number.isNaN(min)) value = Math.max(value, min);
      if (!Number.isNaN(max)) value = Math.min(value, max);
      out.push({ id, value, min: Number.isNaN(min) ? null : min, max: Number.isNaN(max) ? null : max, default: fallback });
    }
    return out;
  }

  async function createShaderLayer(ctx, pack, spec) {
    const { gl } = ctx;
    const options = spec.options;
    const path = packPath(spec.src);
    if (!SHADER_EXT.has(extensionOf(path))) throw new Error(`${spec.src}: not a shader file type (.frag, .glsl, .fs, .txt)`);
    const source = await readText(pack, spec.src, LIMITS.sourceBytes);
    const cost = checkShaderCost(source, ctx.limits);
    if (!cost.ok) throw new Error(`${spec.src}: refused: ${cost.errors.join('; ')}`);
    cost.warnings.forEach((w) => ctx.warn(`${spec.src}: ${w}`));
    if (cost.ratio > DISABLE_RATIO) {
      throw new Error(`${spec.src}: turned off: loops ${Math.round(cost.ratio)} times over the desktop budget, too slow even at the lowest render scale`);
    }
    // Over the loop budget: start with fewer pixels, in proportion.
    const staticScale = cost.ratio > 1 ? Math.max(MIN_SHADER_SCALE, Math.sqrt(1 / cost.ratio)) : 1;
    if (staticScale < 1) ctx.warn(`${spec.src}: over the loop budget; render scale starts at ${staticScale.toFixed(2)}`);

    // channels: up to four, each an image of the pack or "self".
    const list = Array.isArray(options.channels) ? options.channels : [];
    const channels = [];
    for (let i = 0; i < MAX_CHANNELS; i++) {
      const entry = i < list.length && list[i] !== null && list[i] !== undefined ? String(list[i]) : '';
      channels.push(entry === '' ? { kind: 'none' } : entry === 'self' ? { kind: 'self' } : { kind: 'image', src: entry });
    }
    const hasSelf = channels.some((c) => c.kind === 'self');
    const s = Number(options.scale);
    const configScale = Number.isFinite(s) ? Math.min(1, Math.max(MIN_SHADER_SCALE, s)) : 1;
    const additive = options.blend === 'add';
    let region = null;
    if (Array.isArray(options.region) && options.region.length === 4) {
      const v = options.region.map((x) => (Number.isFinite(Number(x)) ? Math.min(1, Math.max(0, Number(x))) : NaN));
      if (!v.some(Number.isNaN) && v[2] > v[0] && v[3] > v[1]) region = v;
    }
    const params = paramsOf(pack, ctx.paramOverrides);
    const program = compileProgram(gl, VERTEX, buildShaderSource(source, params.map((p) => p.id)));

    const textures = [];
    try {
      for (let i = 0; i < MAX_CHANNELS; i++) {
        const c = channels[i];
        if (c.kind !== 'image') {
          textures.push(null);
          continue;
        }
        const bitmap = (await decodeImage(pack, c.src, ctx.maxTextureSize, true)).bitmap;
        textures.push(createTexture(gl, bitmap, { wrap: gl.REPEAT, mipmap: true }));
        bitmap.close();
      }
    } catch (e) {
      textures.forEach((t) => t && gl.deleteTexture(t.id));
      gl.deleteProgram(program);
      throw e;
    }

    const loc = (name) => gl.getUniformLocation(program, name);
    const uni = {
      resolution: loc('iResolution'), time: loc('iTime'), timeDelta: loc('iTimeDelta'), frame: loc('iFrame'),
      mouse: loc('iMouse'), channelResolution: loc('iChannelResolution'), offset: loc('uOffset'), touch: loc('uTouch'),
      pass: loc('uPass'), tilt: loc('uTilt'), origin: loc(ORIGIN),
      channels: [0, 1, 2, 3].map((i) => loc(`iChannel${i}`)),
    };
    const paramUniforms = params.map((p) => ({ location: loc(p.id), param: p })).filter((p) => p.location !== null);
    // A feedback shader reads its own buffer by screen position, so it keeps drawing on the screen itself.
    const aspect = hasSelf ? null : canvasAspect(pack.manifest);
    const twoPass = hasSelf && uni.pass !== null;

    let blitProgram = null;
    let blitTex = null;
    let targets = [];
    let current = 0;
    let fboBroken = false;
    let prepared = false;
    let presented = null;
    let frameCount = 0;
    let lastTimeSec = NaN;
    let timeDelta = 1 / 30;
    const channelResolution = new Float32Array(MAX_CHANNELS * 3);
    // Pointer: see updatePointer in ShaderLayer.kt.
    const pointer = { seen: false, lastX: 0, lastY: 0, wasPressed: false, everPressed: false, pressed: false, click: false, pressX: 0, pressY: 0 };
    // Performance guard: see watchFrameRate in ShaderLayer.kt.
    const guard = { factor: 1, last: 0, warmup: 30, samples: 0, slow: 0 };
    // Desktop budget: `scale` multiplies the render scale. `ceiling` is the most it may be: lowered
    // by the loop budget and by a frame timeout, never raised again; the frame budget picks a
    // value under it. msPerMpx: what the load-time probe measured. disabled: turned off.
    const budget = { ceiling: staticScale, scale: staticScale, msPerMpx: null, disabled: false, gpuMs: null, epoch: 0 };

    function effectiveScale() {
      let scale = Math.min(1, Math.max(MIN_SHADER_SCALE, configScale * guard.factor * budget.scale));
      // Desktop rule: a feedback buffer is at most maxFeedbackScale of the screen.
      if (hasSelf) scale = Math.min(scale, ctx.maxFeedbackScale);
      return scale;
    }

    function canvasSize(width, height) {
      let w = width;
      let h = height;
      if (uni.origin !== null && aspect !== null) {
        if (aspect > w / h) w = h * aspect;
        else h = w / aspect;
      }
      return [w, h];
    }

    function clipToRegion(width, height) {
      if (!region || hasSelf) {
        gl.disable(gl.SCISSOR_TEST);
        return;
      }
      const [cw, ch] = canvasSize(width, height);
      const ox = (cw - width) / 2;
      const oy = (ch - height) / 2;
      const clamp = (v, hi) => Math.min(hi, Math.max(0, v));
      const left = clamp(Math.floor(region[0] * cw - ox) - 1, width);
      const right = clamp(Math.ceil(region[2] * cw - ox) + 1, width);
      const bottom = clamp(Math.floor((1 - region[3]) * ch - oy) - 1, height);
      const top = clamp(Math.ceil((1 - region[1]) * ch - oy) + 1, height);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(left, bottom, right - left, top - bottom);
    }

    function render(frame, width, height, pass, selfTex, selfW, selfH) {
      gl.useProgram(program);
      const sx = width / frame.width;
      const sy = height / frame.height;
      const [cw, ch] = canvasSize(width, height);
      const ox = (cw - width) / 2;
      const oy = (ch - height) / 2;
      gl.uniform2f(uni.origin, ox, oy);
      gl.uniform3f(uni.resolution, cw, ch, 1);
      gl.uniform1f(uni.time, frame.timeSec);
      gl.uniform1f(uni.timeDelta, timeDelta);
      gl.uniform1i(uni.frame, frameCount);
      const input = frame.input;
      if (pointer.everPressed) {
        const startX = pointer.pressX * sx + ox;
        const startY = (frame.height - pointer.pressY) * sy + oy;
        gl.uniform4f(uni.mouse, pointer.lastX * sx + ox, (frame.height - pointer.lastY) * sy + oy,
          pointer.pressed ? startX : -startX, pointer.click ? startY : -startY);
        gl.uniform3f(uni.touch, (pointer.lastX * sx + ox) / cw, ((frame.height - pointer.lastY) * sy + oy) / ch, pointer.pressed ? 1 : 0);
      } else {
        gl.uniform4f(uni.mouse, 0, 0, 0, 0);
        gl.uniform3f(uni.touch, 0.5, 0.5, 0);
      }
      gl.uniform1f(uni.offset, input.offsetX);
      gl.uniform2f(uni.tilt, input.tiltX, input.tiltY);
      gl.uniform1i(uni.pass, pass);
      for (const p of paramUniforms) gl.uniform1f(p.location, p.param.value);
      for (let i = 0; i < MAX_CHANNELS; i++) {
        let tex = null;
        let w = 0;
        let h = 0;
        const c = channels[i];
        if (c.kind === 'self') {
          tex = selfTex;
          w = selfW;
          h = selfH;
        } else if (c.kind === 'image' && textures[i]) {
          tex = textures[i].id;
          w = textures[i].width;
          h = textures[i].height;
        }
        channelResolution[i * 3] = w;
        channelResolution[i * 3 + 1] = h;
        channelResolution[i * 3 + 2] = 1;
        if (uni.channels[i] === null) continue;
        gl.activeTexture(gl.TEXTURE0 + i);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.uniform1i(uni.channels[i], i);
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform3fv(uni.channelResolution, channelResolution);
      ctx.drawQuad();
    }

    function blit(texture) {
      if (!blitProgram) {
        blitProgram = compileProgram(gl, VERTEX, BLIT_FRAG);
        blitTex = gl.getUniformLocation(blitProgram, 'uTex');
      }
      gl.useProgram(blitProgram);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(blitTex, 0);
      ctx.drawQuad();
    }

    function ensureTargets(width, height) {
      const old = targets;
      if (old.length && old[0].width === width && old[0].height === height) return true;
      const fresh = [];
      for (let i = 0; i < (hasSelf ? 2 : 1); i++) fresh.push(createTarget(gl, width, height));
      if (fresh.some((t) => !t.complete)) {
        ctx.warn(`${spec.src}: offscreen buffer ${width}x${height} unsupported; drawing directly`);
        fresh.concat(old).forEach((t) => t.release());
        targets = [];
        fboBroken = true;
        return false;
      }
      if (hasSelf && old.length) {
        // Carry the feedback state over to the new size, nearest so packed values survive.
        const from = old[current];
        gl.bindFramebuffer(gl.FRAMEBUFFER, fresh[0].framebuffer);
        gl.viewport(0, 0, width, height);
        gl.disable(gl.BLEND);
        gl.disable(gl.SCISSOR_TEST);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, from.texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        blit(from.texture);
      }
      old.forEach((t) => t.release());
      targets = fresh;
      current = 0;
      return true;
    }

    function watchFrameRate(targetFps, now) {
      const gap = now - guard.last;
      const first = guard.last === 0;
      guard.last = now;
      if (first || gap > 1000) {
        guard.warmup = Math.max(guard.warmup, 10);
        guard.samples = 0;
        guard.slow = 0;
        return;
      }
      if (guard.warmup > 0) {
        guard.warmup--;
        return;
      }
      guard.samples++;
      if (gap > (1000 / Math.min(240, Math.max(1, targetFps))) * 1.35) guard.slow++;
      if (guard.samples < 60) return;
      const slow = guard.slow;
      guard.samples = 0;
      guard.slow = 0;
      const scale = configScale * guard.factor;
      if (slow * 10 < 60 * 6 || scale <= MIN_SHADER_SCALE || fboBroken) return;
      guard.factor = Math.max(MIN_SHADER_SCALE, scale * 0.75) / configScale;
      guard.warmup = 30;
      ctx.warn(`${spec.src}: ${slow} of 60 frames were late; render scale ${scale.toFixed(2)} -> ${(configScale * guard.factor).toFixed(2)}`);
    }

    /**
     * Load-time probe: draws the shader into small offscreen buffers, from a few pixels up,
     * waiting for each, until one takes PROBE_STOP_MS. From the time per pixel the player predicts
     * the full-size cost before the first real frame, so a shader far too heavy for this GPU never
     * gets drawn at full size (where one frame could reach the driver's timeout). Each step is
     * drawn only if the previous one, scaled to its size, predicts under twice PROBE_STOP_MS; the
     * first (8 pixels) is bounded by the loop budget (at most DISABLE_RATIO times over).
     */
    function probe() {
      const pixel = new Uint8Array(4);
      const frame = { width: 1, height: 1, timeSec: 1, input: { offsetX: 0.5, tiltX: 0, tiltY: 0 } };
      const time = (w, h, repeat = 1) => {
        const t = createTarget(gl, w, h);
        try {
          gl.bindFramebuffer(gl.FRAMEBUFFER, t.framebuffer);
          gl.viewport(0, 0, w, h);
          gl.disable(gl.BLEND);
          gl.disable(gl.SCISSOR_TEST);
          frame.width = w;
          frame.height = h;
          gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel); // start from an idle GPU
          const t0 = performance.now();
          for (let i = 0; i < repeat; i++) render(frame, w, h, 0, null, 0, 0);
          gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          return performance.now() - t0;
        } finally {
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          t.release();
        }
      };
      time(1, 1); // the driver compiles on the first draw
      const base = time(1, 1);
      let last = null;
      for (const [w, h] of [[4, 2], [8, 4], [16, 9], [32, 18], [64, 36], [128, 72], [256, 144], [512, 288]]) {
        if (last && last.ms * ((w * h) / last.pixels) > 2 * PROBE_STOP_MS) break;
        const ms = time(w, h);
        last = { w, h, pixels: w * h, ms };
        if (ms >= PROBE_STOP_MS) break;
      }
      // A cheap shader finishes within the browser's clock resolution (0.1 ms in Chrome), which
      // at 4K would read as several ms: draw it several times in one measurement instead.
      let repeat = 1;
      if (last.ms < 2) {
        repeat = Math.min(16, Math.ceil(2 / Math.max(0.1, last.ms)));
        last.ms = time(last.w, last.h, repeat);
      }
      return Math.max(0, last.ms - base) / repeat / (last.pixels / 1e6);
    }
    try {
      if (!gl.isContextLost()) budget.msPerMpx = probe();
    } catch (e) {
      ctx.warn(`${spec.src}: cost probe failed: ${e.message || e}`);
    }

    const animated = uni.time !== null || uni.timeDelta !== null || uni.frame !== null || hasSelf;

    return {
      kind: 'shader',
      src: spec.src,
      animated,
      usesTilt: uni.tilt !== null,
      passes: twoPass ? 2 : 1,
      params,
      budget,
      get disabled() { return budget.disabled; },
      /** Predicted GPU ms per frame on a canvas of `mpx` megapixels at the current scale (null: unknown). */
      predictMs(mpx) {
        if (budget.msPerMpx === null) return null;
        const s = effectiveScale();
        // A two-pass feedback shader draws its second pass at full size.
        return budget.msPerMpx * mpx * (s * s + (twoPass ? 1 : 0));
      },
      /** Frame budget: multiplies the render scale; never below the layer's lowest scale. */
      setBudgetScale(value) {
        const next = Math.min(budget.ceiling, Math.max(MIN_SHADER_SCALE / configScale, value));
        if (next !== budget.scale) budget.epoch++;
        budget.scale = next;
      },
      atLowestScale() { return effectiveScale() <= MIN_SHADER_SCALE + 1e-6; },
      turnOff(reason) {
        if (budget.disabled) return;
        budget.disabled = true;
        ctx.warn(`${spec.src}: turned off: ${reason}`);
      },
      /**
       * One frame's measured GPU time for this layer. Over the frame timeout: half the render
       * scale at once (a quarter of the pixels); already at the lowest scale: turned off.
       */
      gpuSample(ms, timeoutMs, epoch) {
        // Frames already in flight when the scale last changed say nothing about the new scale.
        if (epoch !== budget.epoch) return false;
        budget.gpuMs = ms;
        if (budget.disabled || !(ms > timeoutMs)) return false;
        if (this.atLowestScale()) {
          this.turnOff(`one frame took ${ms.toFixed(0)} ms on the GPU (limit ${timeoutMs}) at the lowest render scale`);
        } else {
          const before = effectiveScale();
          budget.scale = Math.max(MIN_SHADER_SCALE / configScale, budget.scale * 0.5);
          budget.ceiling = Math.min(budget.ceiling, budget.scale);
          budget.epoch++;
          ctx.warn(`${spec.src}: one frame took ${ms.toFixed(0)} ms on the GPU (limit ${timeoutMs}); render scale ${before.toFixed(2)} -> ${effectiveScale().toFixed(2)}`);
        }
        return true;
      },
      onVisibilityChanged() {
        guard.last = 0;
      },
      prepare(frame) {
        prepared = true;
        if (animated && frame.live) watchFrameRate(frame.targetFps, frame.now);
        timeDelta = Number.isNaN(lastTimeSec) ? 1 / 30 : Math.min(0.1, Math.max(0, frame.timeSec - lastTimeSec));
        lastTimeSec = frame.timeSec;
        const t = frame.input;
        const tapped = !t.touchDown && pointer.seen && (t.touchX !== pointer.lastX || t.touchY !== pointer.lastY);
        pointer.pressed = t.touchDown || tapped;
        pointer.click = pointer.pressed && !pointer.wasPressed;
        if (pointer.click) {
          pointer.pressX = t.touchX;
          pointer.pressY = t.touchY;
          pointer.everPressed = true;
        }
        pointer.wasPressed = pointer.pressed;
        pointer.lastX = t.touchX;
        pointer.lastY = t.touchY;
        pointer.seen = true;

        presented = null;
        const scale = effectiveScale();
        const offscreen = (hasSelf || scale < 1) && !fboBroken &&
          ensureTargets(Math.max(1, Math.round(frame.width * scale)), Math.max(1, Math.round(frame.height * scale)));
        if (!offscreen) return;
        const sourceTarget = targets[current];
        const dest = hasSelf ? targets[1 - current] : targets[0];
        gl.bindFramebuffer(gl.FRAMEBUFFER, dest.framebuffer);
        gl.viewport(0, 0, dest.width, dest.height);
        gl.disable(gl.BLEND);
        gl.disable(gl.DITHER);
        gl.disable(gl.SCISSOR_TEST);
        if (!hasSelf) {
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
        }
        clipToRegion(dest.width, dest.height);
        render(frame, dest.width, dest.height, 0, sourceTarget.texture, sourceTarget.width, sourceTarget.height);
        if (hasSelf) current = 1 - current;
        presented = dest;
        gl.disable(gl.SCISSOR_TEST);
        gl.enable(gl.DITHER);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, frame.width, frame.height);
      },
      draw(frame) {
        if (!prepared) this.prepare(frame);
        prepared = false;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, frame.width, frame.height);
        gl.enable(gl.BLEND);
        if (additive) gl.blendFunc(gl.ONE, gl.ONE);
        clipToRegion(frame.width, frame.height);
        const buffer = presented;
        if (!buffer) render(frame, frame.width, frame.height, 0, null, 0, 0);
        else if (twoPass) render(frame, frame.width, frame.height, 1, buffer.texture, buffer.width, buffer.height);
        else blit(buffer.texture);
        if (additive) gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.disable(gl.SCISSOR_TEST);
        frameCount++;
      },
      release() {
        gl.deleteProgram(program);
        if (blitProgram) gl.deleteProgram(blitProgram);
        textures.forEach((t) => t && gl.deleteTexture(t.id));
        targets.forEach((t) => t.release());
        targets = [];
      },
    };
  }

  // ------------------------------------------------------------------ video layer

  const VIDEO_EXT = new Set(['mp4', 'm4v', 'webm', 'mkv', 'mov']);

  /** MP4 / MOV ("ftyp" box first) or WebM / Matroska (EBML header). */
  function looksLikeVideo(b) {
    return (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) ||
      (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3);
  }

  // VideoLayer.kt: the vertex shader maps the screen to the pack's canvas (cover fit and tilt
  // parallax, like an image layer); the fragment shader finds where that canvas point falls in
  // the video's own rectangle (x, y, scale, rotation).
  const VIDEO_VERT = `#version 300 es
layout(location = 0) in vec2 aPos;
uniform vec2 uScale;
uniform vec2 uOffset;
out vec2 vCanvas;
void main() {
    vec2 uv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
    vCanvas = (uv - 0.5) * uScale + 0.5 + uOffset;
    gl_Position = vec4(aPos, 0.0, 1.0);
}
`;
  const VIDEO_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uCentre;
uniform vec2 uSize;
uniform vec2 uRotation;
uniform float uCanvasAspect;
uniform float uOpacity;
in vec2 vCanvas;
out vec4 fragColor;
void main() {
    vec2 d = vCanvas - uCentre;
    d.x *= uCanvasAspect;
    vec2 p = vec2(d.x * uRotation.x + d.y * uRotation.y, d.y * uRotation.x - d.x * uRotation.y);
    vec2 uv = vec2(p.x / (uSize.x * uCanvasAspect), p.y / uSize.y) + 0.5;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
        fragColor = vec4(0.0);
        return;
    }
    // A video frame's first row is its top, and v runs downwards here: no flip.
    fragColor = vec4(texture(uTex, uv).rgb * uOpacity, uOpacity);
}
`;

  /**
   * A muted video (VideoLayer.kt). Decoded by the browser into a <video> element that is never
   * put into the page. Not animated: each new decoded frame asks for one draw (within maxFps), so
   * nothing is drawn while the video is paused, and the video is paused whenever the player is.
   */
  async function createVideoLayer(ctx, pack, spec) {
    const { gl } = ctx;
    const path = packPath(spec.src);
    if (!VIDEO_EXT.has(extensionOf(path))) throw new Error(`${spec.src}: not a video file type (.mp4, .m4v, .webm, .mkv, .mov)`);
    if (!looksLikeVideo(await pack.head(path, 12))) throw new Error(`${spec.src}: not an MP4 or WebM video`);
    const o = spec.options;
    const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
    const parallax = parallaxOf(pack.manifest);
    const depth = spec.depth;
    const offsetX = num(o.x, 0);
    const offsetY = num(o.y, 0);
    const scale = Math.min(20, Math.max(0.01, num(o.scale, 1)));
    const opacity = Math.min(1, Math.max(0, num(o.opacity, 1)));
    const radians = (num(o.rotation, 0) * Math.PI) / 180;
    const blend = o.blend === 'add' || o.blend === 'screen' ? o.blend : 'normal';
    const canvasShape = canvasAspect(pack.manifest) || 0;

    const media = await pack.media(path);
    const video = document.createElement('video');
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.loop = o.loop !== false;
    video.preload = 'auto';
    video.disablePictureInPicture = true;
    video.disableRemotePlayback = true;
    let released = false;
    try {
      await new Promise((resolve, reject) => {
        video.addEventListener('loadeddata', resolve, { once: true });
        video.addEventListener('error', () => {
          const e = video.error;
          reject(new Error(`${spec.src}: cannot play (${e ? `code ${e.code}${e.message ? ': ' + e.message : ''}` : 'unknown error'})`));
        }, { once: true });
        video.src = media.url;
      });
    } catch (e) {
      video.removeAttribute('src');
      video.load();
      media.release();
      throw e;
    }

    const program = ctx.program('video', VIDEO_VERT, VIDEO_FRAG);
    const u = (name) => gl.getUniformLocation(program, name);
    const uni = {
      scale: u('uScale'), offset: u('uOffset'), tex: u('uTex'), centre: u('uCentre'), size: u('uSize'),
      rotation: u('uRotation'), canvasAspect: u('uCanvasAspect'), opacity: u('uOpacity'),
    };
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    let uploaded = false;
    let fresh = true;
    let frameHandle = 0;
    const stats = { uploads: 0, uploadMs: 0, width: video.videoWidth, height: video.videoHeight };

    // A new decoded frame: draw it (the player keeps to maxFps). The callback runs only while the
    // video plays, so a paused player gets none.
    const hasFrameCallback = typeof video.requestVideoFrameCallback === 'function';
    const onVideoFrame = () => {
      frameHandle = 0;
      if (released) return;
      fresh = true;
      ctx.requestFrame();
      if (!video.paused) frameHandle = video.requestVideoFrameCallback(onVideoFrame);
    };
    const onPlay = () => {
      if (hasFrameCallback && !frameHandle && !released) frameHandle = video.requestVideoFrameCallback(onVideoFrame);
    };
    const onSeeked = () => {
      fresh = true;
      ctx.requestFrame();
    };
    video.addEventListener('playing', onPlay);
    video.addEventListener('seeked', onSeeked);
    const onError = () => ctx.warn(`${spec.src}: playback error ${video.error ? video.error.code : ''}`);
    video.addEventListener('error', onError);

    return {
      kind: 'video',
      src: spec.src,
      // Without requestVideoFrameCallback the only way to see new frames is to keep drawing.
      animated: !hasFrameCallback,
      usesTilt: parallax.strength > 0 && parallax.factor(depth) !== 0,
      passes: 1,
      video,
      stats,
      prepare() {},
      onVisibilityChanged(visible) {
        if (released) return;
        if (visible) {
          // A video that is not looping and has ended stays on its last frame.
          if (!(video.ended && !video.loop)) video.play().catch((e) => ctx.warn(`${spec.src}: play() refused: ${e.message || e}`));
        } else {
          video.pause();
        }
      },
      draw(frame) {
        if (released || video.readyState < 2) return;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        if (!uploaded || fresh || !hasFrameCallback) {
          const t0 = performance.now();
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
          stats.uploadMs += performance.now() - t0;
          stats.uploads++;
          stats.width = video.videoWidth;
          stats.height = video.videoHeight;
          uploaded = true;
          fresh = false;
        }
        const aspect = video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : frame.width / frame.height;
        // Without a canvas in the manifest the video itself is the canvas.
        const canvas = canvasShape > 0 ? canvasShape : aspect;
        const fit = coverFit(canvas, frame, parallax.margin(depth), parallax.strength * parallax.factor(depth));
        const sizeX = aspect > canvas ? (scale * aspect) / canvas : scale;
        const sizeY = aspect > canvas ? scale : (scale * canvas) / aspect;
        gl.useProgram(program);
        gl.uniform1i(uni.tex, 0);
        gl.uniform2f(uni.scale, fit.scaleX, fit.scaleY);
        gl.uniform2f(uni.offset, fit.offsetX, fit.offsetY);
        gl.uniform2f(uni.centre, 0.5 + offsetX, 0.5 + offsetY);
        gl.uniform2f(uni.size, sizeX, sizeY);
        gl.uniform2f(uni.rotation, Math.cos(radians), Math.sin(radians));
        gl.uniform1f(uni.canvasAspect, canvas);
        gl.uniform1f(uni.opacity, opacity);
        if (blend === 'add') gl.blendFunc(gl.ONE, gl.ONE);
        else if (blend === 'screen') gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR);
        ctx.drawQuad();
        if (blend !== 'normal') gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      },
      release() {
        if (released) return;
        released = true;
        if (frameHandle && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(frameHandle);
        video.removeEventListener('playing', onPlay);
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', onError);
        video.pause();
        video.removeAttribute('src');
        video.load();
        media.release();
        gl.deleteTexture(texture);
      },
    };
  }

  // ------------------------------------------------------------------ player

  const DEFAULTS = {
    /** Most frames per second while something moves. */
    maxFps: 30,
    /** Fraction of the canvas's device pixels to render (0.5..1), like the app's resolution setting. */
    renderScale: 1,
    /** Mouse-driven parallax. */
    tilt: true,
    /** Tilt at the edge of the canvas, as a fraction of the phone's full tilt. */
    tiltAmount: 0.4,
    /** Seconds for the tilt to cover about two thirds of the way to where the pointer points. */
    tiltSmoothing: 0.45,
    /** Slow drift of the tilt when the pointer has not moved for a while. */
    ambient: true,
    /** Ambient drift as a fraction of tiltAmount. */
    ambientAmount: 0.35,
    /** Seconds without pointer movement before the ambient drift fades in. */
    ambientDelay: 3,
    /** Listen to pointermove on the window (passive). Off: the host calls setPointer. */
    trackPointer: true,
    /**
     * Turn presses into iMouse / uTouch: passive pointerdown / pointerup / pointercancel on the
     * window. Off: the host calls setTouch.
     */
    trackClicks: true,
    /**
     * Which presses count: 'canvas' only those whose target is the player's canvas (or the
     * element it was mounted in), so a click on a host's own controls laid over the wallpaper
     * does not reach it; 'any' every press over the canvas's rectangle.
     */
    clickTarget: 'canvas',
    /** Pause while document.hidden. */
    pauseWhenHidden: true,
    /** Largest feedback ("self") buffer, as a fraction of the canvas. */
    maxFeedbackScale: 0.5,
    /** Keep the last frame readable (for PNG export from the visible canvas). */
    preserveDrawingBuffer: false,
    /** Overrides of the pack's params, by id. */
    params: null,
    /** Budget overrides, see LIMITS. */
    limits: null,
    /**
     * GPU milliseconds per frame that the shader layers together should stay under, from what the
     * load-time probe measured: their render scales come down to fit (never below the lowest).
     * 0 turns it off, e.g. for an exporter that wants full size whatever it costs.
     */
    frameBudgetMs: 8,
    /**
     * One frame of one shader layer taking longer than this on the GPU (timer queries, where the
     * browser has them): its render scale halves at once; at the lowest scale it is turned off.
     * 0 turns it off.
     */
    frameTimeoutMs: 50,
    onWarning: null,
  };

  class Player {
    /**
     * target: a <canvas>, or an element the player puts a canvas into (filling it). The player
     * never touches anything outside that element and listens only to passive pointermove on
     * the window (when trackPointer is on) and to visibilitychange.
     */
    constructor(target, options) {
      this.options = Object.assign({}, DEFAULTS, options || {});
      this.warnings = [];
      if (target instanceof HTMLCanvasElement) {
        this.canvas = target;
        this.ownsCanvas = false;
      } else if (target instanceof Element) {
        this.canvas = document.createElement('canvas');
        this.canvas.style.cssText = 'display:block;width:100%;height:100%';
        target.appendChild(this.canvas);
        this.ownsCanvas = true;
      } else {
        throw new Error('PlanetariumPlayer: target must be a canvas or an element');
      }
      const gl = this.canvas.getContext('webgl2', {
        alpha: false, depth: false, stencil: false, antialias: false, premultipliedAlpha: true,
        preserveDrawingBuffer: !!this.options.preserveDrawingBuffer, powerPreference: 'low-power',
      });
      if (!gl) throw new Error('PlanetariumPlayer: WebGL 2 is not available');
      this.gl = gl;

      this.input = { offsetX: 0.5, tiltX: 0, tiltY: 0, touchX: 0, touchY: 0, touchDown: false };
      this.scene = null;
      this.sceneTime = 0;
      this.lastDraw = 0;
      this.rafId = 0;
      this.waitId = 0;
      this.dirty = true;
      /** A frame is wanted but may wait for the frame-rate cap (video frames, touches). */
      this._wantFrame = false;
      /** A press released before any frame saw it: let one frame see it first. */
      this._releaseAfterFrame = false;
      this._pressSeen = false;
      this.hostPaused = false;
      this.docHidden = false;
      this.destroyed = false;
      this.contextLost = false;
      this.stats = { fps: 0, drawMs: 0 };
      this._statsFrames = 0;
      this._statsStart = 0;
      this._statsDraw = 0;
      // Tilt: where the pointer points (-1..1, y up), the external override, the smoothed value.
      this._pointer = null;
      this._pointerAt = -Infinity;
      this._externalTilt = null;
      this._tilt = { x: 0, y: 0 };
      this._ambientClock = 0;
      this._lastTick = 0;
      this._nextDueWall = 0;

      this._initGl();
      this._onFrame = this._onFrame.bind(this);
      this._onPointerMove = (e) => this._pointerFromEvent(e);
      this._onVisibility = () => {
        this.docHidden = !!(this.options.pauseWhenHidden && document.hidden);
        this._playingChanged();
      };
      this._onLost = (e) => {
        // Needed for the browser to give the context back.
        e.preventDefault();
        this.contextLost = true;
        this._cancel();
      };
      this._onRestored = () => {
        this.contextLost = false;
        this._initGl();
        if (this._pack) this.load(this._pack).catch((err) => this._warn(String(err)));
      };
      this.canvas.addEventListener('webglcontextlost', this._onLost);
      this.canvas.addEventListener('webglcontextrestored', this._onRestored);
      this._onPointerDown = (e) => this._pressFromEvent(e, true);
      this._onPointerUp = (e) => this._pressFromEvent(e, false);
      if (this.options.trackPointer || this.options.trackClicks) root.addEventListener('pointermove', this._onPointerMove, { passive: true });
      if (this.options.trackClicks) {
        root.addEventListener('pointerdown', this._onPointerDown, { passive: true });
        root.addEventListener('pointerup', this._onPointerUp, { passive: true });
        root.addEventListener('pointercancel', this._onPointerUp, { passive: true });
      }
      document.addEventListener('visibilitychange', this._onVisibility);
      this._onVisibility();
      this._resizeObserver = new ResizeObserver((entries) => this._resized(entries[entries.length - 1]));
      try {
        this._resizeObserver.observe(this.canvas, { box: 'device-pixel-content-box' });
      } catch (e) {
        this._resizeObserver.observe(this.canvas);
      }
    }

    _initGl() {
      const gl = this.gl;
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      const vbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      this._programs = {};
      this._timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
      this._gpuPending = [];
      const self = this;
      this.ctx = {
        gl,
        maxTextureSize: Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), 4096),
        get maxFeedbackScale() { return Math.min(1, Math.max(MIN_SHADER_SCALE, self.options.maxFeedbackScale)); },
        get paramOverrides() { return self.options.params; },
        get limits() { return self.options.limits; },
        drawQuad() { gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); },
        imageProgram() {
          return this.program('image', IMAGE_VERT, IMAGE_FRAG);
        },
        /** A program shared by every layer of one kind, compiled once per context. */
        program(key, vert, frag) {
          if (!self._programs[key]) self._programs[key] = compileProgram(gl, vert, frag);
          return self._programs[key];
        },
        /** One more frame, within maxFps (a new video frame). Any time; ignored while paused. */
        requestFrame() {
          self._wantFrame = true;
          self._schedule();
        },
        warn: (message) => self._warn(message),
      };
    }

    _warn(message) {
      this.warnings.push(message);
      if (this.options.onWarning) this.options.onWarning(message);
      else console.warn('[planetarium]', message);
    }

    /** Loads a pack (a source for loadPack, or what loadPack returned) and shows it. */
    async load(source) {
      const pack = source && source.manifest && source.read ? source : await loadPack(source);
      this._pack = pack;
      const layers = [];
      let shaders = 0;
      let passes = 0;
      // Far layers first; a layer that fails is skipped (Scene.load).
      const specs = pack.layers.map((s, i) => ({ s, i })).sort((a, b) => b.s.depth - a.s.depth || a.i - b.i).map((x) => x.s);
      for (const spec of specs) {
        try {
          let layer;
          if (spec.type === 'image') {
            layer = await createImageLayer(this.ctx, pack, spec);
          } else if (spec.type === 'shader') {
            const limits = Object.assign({}, LIMITS, this.options.limits || {});
            if (shaders >= limits.shaderLayers) throw new Error(`turned off: more than ${limits.shaderLayers} shader layers`);
            layer = await createShaderLayer(this.ctx, pack, spec);
            if (passes + layer.passes > limits.passesPerFrame) {
              layer.release();
              throw new Error(`turned off: more than ${limits.passesPerFrame} shader passes per frame`);
            }
            shaders++;
            passes += layer.passes;
          } else if (spec.type === 'video') {
            layer = await createVideoLayer(this.ctx, pack, spec);
          } else {
            throw new Error(`unknown layer type ${spec.type}`);
          }
          layers.push(layer);
        } catch (e) {
          this._warn(`layer ${spec.src} skipped: ${e.message || e}`);
        }
      }
      if (this.destroyed) {
        layers.forEach((l) => l.release());
        return this;
      }
      this._dropGpuQueries();
      if (this.scene) this.scene.layers.forEach((l) => l.release());
      this.scene = {
        name: pack.name,
        layers,
        animated: layers.some((l) => l.animated),
        usesTilt: layers.some((l) => l.usesTilt),
        params: (layers.find((l) => l.params) || {}).params || paramsOf(pack, this.options.params),
      };
      this._fitBudget();
      // Videos start playing only now, and only if the player is playing.
      layers.forEach((l) => l.onVisibilityChanged && l.onVisibilityChanged(this.playing));
      this.dirty = true;
      this._schedule();
      return this;
    }

    /** Stops everything: no frames, no rAF, no timers, until resume(). */
    pause() {
      this.hostPaused = true;
      this._playingChanged();
    }

    resume() {
      this.hostPaused = false;
      this._playingChanged();
    }

    get playing() {
      return !this.hostPaused && !this.docHidden && !this.destroyed && !this.contextLost;
    }

    /** Pointer position over the canvas, -1..1 on each axis with y up; null when it is not over it. */
    setPointer(x, y) {
      this._pointer = x === null || x === undefined ? null : { x: clamp1(x), y: clamp1(y) };
      this._pointerAt = performance.now();
      if (this.scene && this.scene.usesTilt) this._schedule();
    }

    /** Overrides the tilt (-1..1, the phone's convention), e.g. from a host's own motion; null to go back to the pointer. */
    setTilt(x, y) {
      this._externalTilt = x === null || x === undefined ? null : { x: clamp1(x), y: clamp1(y) };
      if (this.scene && this.scene.usesTilt) this._schedule();
    }

    /** A touch for iMouse / uTouch, in CSS pixels from the canvas's top-left corner. Optional. */
    setTouch(x, y, down) {
      const rect = this.canvas.getBoundingClientRect();
      this._touchAt(rect.width ? (x * this.canvas.width) / rect.width : 0, rect.height ? (y * this.canvas.height) / rect.height : 0, !!down);
    }

    /** A press, its move or its release, in drawing-buffer pixels from the top-left. */
    _touchAt(x, y, down) {
      const wasDown = this.input.touchDown;
      this.input.touchX = x;
      this.input.touchY = y;
      if (down) {
        this.input.touchDown = true;
        this._releaseAfterFrame = false;
        if (!wasDown) this._pressSeen = false;
      } else if (wasDown && !this._pressSeen) {
        // Pressed and released between two frames: keep it pressed for one frame so that the
        // shaders see the click at all.
        this._releaseAfterFrame = true;
      } else {
        this.input.touchDown = false;
      }
      // A finger or mouse reports far more often than is worth drawing: keep to the cap.
      this._wantFrame = true;
      this._schedule();
    }

    /** pointerdown / pointerup / pointercancel on the window (passive; nothing is prevented). */
    _pressFromEvent(e, down) {
      if (down && e.pointerType === 'mouse' && e.button !== 0) return;
      if (!down && !this.input.touchDown) return;
      const rect = this.canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      if (down) {
        if (x < 0 || y < 0 || x >= rect.width || y >= rect.height) return;
        if (this.options.clickTarget !== 'any') {
          const t = e.target;
          const mount = this.ownsCanvas ? this.canvas.parentElement : null;
          if (t !== this.canvas && t !== mount) return;
        }
      }
      const cx = Math.min(rect.width, Math.max(0, x));
      const cy = Math.min(rect.height, Math.max(0, y));
      this._touchAt((cx * this.canvas.width) / rect.width, (cy * this.canvas.height) / rect.height, down);
    }

    /** Changes options at run time (maxFps, renderScale, tilt, tiltAmount, ambient, ...). */
    setOptions(changes) {
      Object.assign(this.options, changes || {});
      if ('renderScale' in (changes || {})) this._applySize();
      this.dirty = true;
      this._schedule();
    }

    /** Changes pack params by id; values are kept within the pack's min..max. */
    setParams(values) {
      this.options.params = Object.assign({}, this.options.params || {}, values);
      if (!this.scene) return;
      for (const p of this.scene.params) {
        const v = Number(values[p.id]);
        if (!Number.isFinite(v)) continue;
        p.value = Math.min(p.max === null ? Infinity : p.max, Math.max(p.min === null ? -Infinity : p.min, v));
      }
      for (const layer of this.scene.layers) {
        if (!layer.params) continue;
        for (const p of layer.params) {
          const match = this.scene.params.find((q) => q.id === p.id);
          if (match) p.value = match.value;
        }
      }
      this.dirty = true;
      this._schedule();
    }

    /** The pack's params: id, value, min, max, default. */
    get params() {
      return this.scene ? this.scene.params.map((p) => Object.assign({}, p)) : [];
    }

    /**
     * Draws one frame at exactly `timeSec` of animation with the given tilt, whether playing or
     * not, and returns the canvas. For exporters: call in order of increasing time (feedback
     * layers simulate from one call to the next), then read the canvas in the same task.
     */
    renderAt(timeSec, tilt) {
      if (!this.scene || this.contextLost) return this.canvas;
      this._applySize();
      this.input.tiltX = tilt ? clamp1(tilt.x || 0) : 0;
      this.input.tiltY = tilt ? clamp1(tilt.y || 0) : 0;
      this.sceneTime = timeSec;
      this._draw(false, performance.now());
      return this.canvas;
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this._cancel();
      root.removeEventListener('pointermove', this._onPointerMove);
      root.removeEventListener('pointerdown', this._onPointerDown);
      root.removeEventListener('pointerup', this._onPointerUp);
      root.removeEventListener('pointercancel', this._onPointerUp);
      document.removeEventListener('visibilitychange', this._onVisibility);
      this.canvas.removeEventListener('webglcontextlost', this._onLost);
      this.canvas.removeEventListener('webglcontextrestored', this._onRestored);
      this._resizeObserver.disconnect();
      this._dropGpuQueries();
      if (this.scene) this.scene.layers.forEach((l) => l.release());
      this.scene = null;
      for (const key of Object.keys(this._programs)) this.gl.deleteProgram(this._programs[key]);
      this._programs = {};
      if (this.ownsCanvas) this.canvas.remove();
    }

    // -------------------------------------------------------------- internals

    _pointerFromEvent(e) {
      const rect = this.canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      // A press being dragged moves the touch with it.
      if (this.options.trackClicks && this.input.touchDown && !this._releaseAfterFrame) {
        const cx = Math.min(rect.width, Math.max(0, e.clientX - rect.left));
        const cy = Math.min(rect.height, Math.max(0, e.clientY - rect.top));
        this._touchAt((cx * this.canvas.width) / rect.width, (cy * this.canvas.height) / rect.height, true);
      }
      if (!this.options.trackPointer) return;
      const x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const y = 1 - ((e.clientY - rect.top) / rect.height) * 2;
      this._pointer = { x: clamp1(x), y: clamp1(y) };
      this._pointerAt = performance.now();
      if (this.playing && this.scene && this.scene.usesTilt && this.options.tilt) this._schedule();
    }

    _resized(entry) {
      let w;
      let h;
      if (entry && entry.devicePixelContentBoxSize && entry.devicePixelContentBoxSize[0]) {
        w = entry.devicePixelContentBoxSize[0].inlineSize;
        h = entry.devicePixelContentBoxSize[0].blockSize;
      } else {
        const rect = this.canvas.getBoundingClientRect();
        w = rect.width * (root.devicePixelRatio || 1);
        h = rect.height * (root.devicePixelRatio || 1);
      }
      this._deviceSize = { w, h };
      this._applySize();
      this.dirty = true;
      this._schedule();
    }

    _applySize() {
      if (!this._deviceSize) return;
      const k = Math.min(1, Math.max(0.5, this.options.renderScale || 1));
      const w = Math.max(1, Math.round(this._deviceSize.w * k));
      const h = Math.max(1, Math.round(this._deviceSize.h * k));
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
        this._fitBudget();
      }
    }

    /**
     * Fits the shader layers into options.frameBudgetMs at the canvas's size, from the load-time
     * probe: every scalable layer's pixels shrink by the same factor until the prediction fits or
     * the layers are at their lowest scale. A layer that alone would still take longer than
     * options.frameTimeoutMs at its lowest scale is turned off.
     */
    _fitBudget() {
      if (!this.scene) return;
      const budgetMs = Number(this.options.frameBudgetMs);
      const timeoutMs = Number(this.options.frameTimeoutMs);
      const mpx = (this.canvas.width * this.canvas.height) / 1e6;
      const shaders = this.scene.layers.filter((l) => l.kind === 'shader' && !l.disabled && l.predictMs(mpx) !== null);
      const total = () => shaders.reduce((sum, l) => sum + (l.disabled ? 0 : l.predictMs(mpx)), 0);
      for (const l of shaders) l.setBudgetScale(budgetMs > 0 ? l.budget.ceiling : 1);
      if (budgetMs > 0) {
        for (let i = 0; i < 8 && total() > budgetMs * 1.01; i++) {
          const k = Math.sqrt(budgetMs / total());
          const before = shaders.map((l) => l.budget.scale);
          shaders.forEach((l) => l.setBudgetScale(l.budget.scale * k));
          if (shaders.every((l, j) => l.budget.scale === before[j])) break; // all at their lowest
        }
      }
      if (timeoutMs > 0) {
        for (const l of shaders) {
          const ms = l.predictMs(mpx);
          if (l.atLowestScale() && ms > timeoutMs) {
            l.turnOff(`predicted ${ms.toFixed(0)} ms per frame at ${this.canvas.width}x${this.canvas.height} even at the lowest render scale (limit ${timeoutMs})`);
          }
        }
      }
      for (const l of shaders) {
        const key = `${l.budget.scale.toFixed(2)}@${this.canvas.width}x${this.canvas.height}`;
        if (l.disabled || l.budget.scale >= 0.999 || l._budgetWarned === key) continue;
        l._budgetWarned = key;
        this._warn(`${l.src}: predicted ${(l.budget.msPerMpx * mpx).toFixed(1)} ms per frame at full size on ${this.canvas.width}x${this.canvas.height}; render scale x${l.budget.scale.toFixed(2)} to fit ${budgetMs} ms`);
      }
      this.scene.animated = this.scene.layers.some((l) => l.animated && !l.disabled);
    }

    /** What the shader budget decided, per shader layer (for hosts and for reports). */
    budgetReport() {
      if (!this.scene) return [];
      const mpx = (this.canvas.width * this.canvas.height) / 1e6;
      return this.scene.layers.filter((l) => l.kind === 'shader').map((l) => ({
        src: l.src,
        disabled: l.disabled,
        scale: +l.budget.scale.toFixed(3),
        msPerMpx: l.budget.msPerMpx === null ? null : +l.budget.msPerMpx.toFixed(3),
        predictedMs: l.predictMs(mpx) === null ? null : +l.predictMs(mpx).toFixed(2),
        gpuMs: l.budget.gpuMs === null ? null : +l.budget.gpuMs.toFixed(2),
      }));
    }

    /**
     * Frame timeout: reads back the GPU times of earlier frames (timer queries answer a frame or
     * two later, without waiting) and hands them to their layers.
     */
    _collectGpuTimes() {
      const t = this._timer;
      const gl = this.gl;
      if (!t || !this._gpuPending.length) return;
      const disjoint = gl.getParameter(t.GPU_DISJOINT_EXT);
      const timeoutMs = Number(this.options.frameTimeoutMs);
      let changed = false;
      while (this._gpuPending.length) {
        const entry = this._gpuPending[0];
        if (!entry.queries.every((q) => gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE))) break;
        this._gpuPending.shift();
        const ns = entry.queries.reduce((sum, q) => sum + gl.getQueryParameter(q, gl.QUERY_RESULT), 0);
        entry.queries.forEach((q) => gl.deleteQuery(q));
        if (!disjoint && timeoutMs > 0 && this.scene && this.scene.layers.includes(entry.layer)) {
          changed = entry.layer.gpuSample(ns / 1e6, timeoutMs, entry.epoch) || changed;
        }
      }
      // Answers that never come (a lost context, a driver that does not): do not pile up.
      while (this._gpuPending.length > 64) this._gpuPending.shift().queries.forEach((q) => gl.deleteQuery(q));
      if (changed) {
        this.scene.animated = this.scene.layers.some((l) => l.animated && !l.disabled);
        this.dirty = true;
      }
    }

    _dropGpuQueries() {
      if (this._gpuPending) this._gpuPending.forEach((e) => e.queries.forEach((q) => this.gl.deleteQuery(q)));
      this._gpuPending = [];
    }

    /** Runs `work` inside a GPU timer query for `layer` (when the timeout guard is on). */
    _timed(layer, queries, work) {
      if (!queries) return work();
      const gl = this.gl;
      const q = gl.createQuery();
      gl.beginQuery(this._timer.TIME_ELAPSED_EXT, q);
      try {
        return work();
      } finally {
        gl.endQuery(this._timer.TIME_ELAPSED_EXT);
        queries.push(q);
      }
    }

    _playingChanged() {
      if (this.scene) this.scene.layers.forEach((l) => l.onVisibilityChanged && l.onVisibilityChanged(this.playing));
      if (this.playing) {
        this.lastDraw = 0;
        this._lastTick = 0;
        this.dirty = true;
        this._schedule();
      } else {
        this._cancel();
      }
    }

    _cancel() {
      if (this.rafId) cancelAnimationFrame(this.rafId);
      if (this.waitId) clearTimeout(this.waitId);
      this.rafId = 0;
      this.waitId = 0;
    }

    _schedule() {
      if (this.rafId || this.waitId || !this.playing || !this.scene) return;
      this.rafId = requestAnimationFrame(this._onFrame);
    }

    /**
     * Next frame in `ms`: one timer, then the next vsync. Keeps a high-refresh screen from waking
     * the page on every refresh only to skip it. Exists only while playing; pause clears it.
     */
    _scheduleAfter(ms) {
      if (this.rafId || this.waitId || !this.playing || !this.scene) return;
      this.waitId = setTimeout(() => {
        this.waitId = 0;
        this._schedule();
      }, ms);
    }

    /** Moves the smoothed tilt towards its target. True while it is still moving. */
    _stepTilt(dt) {
      const o = this.options;
      let target = { x: 0, y: 0 };
      if (this._externalTilt) {
        target = this._externalTilt;
      } else if (o.tilt && this.scene && this.scene.usesTilt) {
        const amount = Math.min(1, Math.max(0, o.tiltAmount));
        // Looking from where the pointer is: near layers move away from it.
        if (this._pointer) target = { x: -this._pointer.x * amount, y: this._pointer.y * amount };
        if (o.ambient) {
          this._ambientClock += dt;
          const idle = (performance.now() - this._pointerAt) / 1000 - o.ambientDelay;
          const weight = this._pointer ? Math.min(1, Math.max(0, idle / 2)) : 1;
          if (weight > 0) {
            const t = this._ambientClock;
            const a = amount * o.ambientAmount * weight;
            const ax = a * (0.7 * Math.sin(t * 0.21) + 0.3 * Math.sin(t * 0.53 + 1.7));
            const ay = a * 0.6 * (0.7 * Math.sin(t * 0.17 + 0.9) + 0.3 * Math.sin(t * 0.41 + 2.3));
            target = { x: target.x * (1 - weight) + ax, y: target.y * (1 - weight) + ay };
          }
        }
      }
      const k = 1 - Math.exp(-dt / Math.max(0.01, o.tiltSmoothing));
      this._tilt.x += (target.x - this._tilt.x) * k;
      this._tilt.y += (target.y - this._tilt.y) * k;
      const moving = Math.abs(target.x - this._tilt.x) > 1e-4 || Math.abs(target.y - this._tilt.y) > 1e-4;
      const drifting = !this._externalTilt && o.tilt && o.ambient && this.scene && this.scene.usesTilt;
      return moving || drifting;
    }

    _onFrame(now) {
      this.rafId = 0;
      if (!this.playing || !this.scene) return;
      const dt = this._lastTick ? Math.min(0.1, (now - this._lastTick) / 1000) : 0;
      this._lastTick = now;
      const tiltMoving = this.scene.usesTilt && this._stepTilt(dt);
      const changed = this.dirty || this._wantFrame || this.scene.animated || tiltMoving;
      if (!changed) {
        // Nothing moves: no more frames until an input or a resize asks for one.
        this._lastTick = 0;
        return;
      }
      const interval = 1000 / Math.max(1, this.options.maxFps);
      // Wall clock: a rAF timestamp is when the vsync began, which can be well before the callback runs.
      // Frames are due on a fixed grid (last due time + interval), not "interval after the last draw":
      // the average stays at maxFps, but a frame that lands a little early on a vsync is not pushed
      // back a whole vsync (which held 30 fps video at about 23 fps).
      const wallNow = performance.now();
      const wait = this._nextDueWall - 2 - wallNow;
      if (!this.dirty && this.lastDraw && wait > 0) {
        // Sleep until just before the frame is due, then take the next vsync.
        if (wait > 2) this._scheduleAfter(wait - 1);
        else this._schedule();
        return;
      }
      this.input.tiltX = this._tilt.x;
      this.input.tiltY = this._tilt.y;
      if (this.lastDraw) this.sceneTime += Math.min(MAX_FRAME_STEP_SEC, Math.max(0, (now - this.lastDraw) / 1000));
      this._draw(true, now);
      // Next slot on the grid. More than a slot behind (idle, slow frame) or ahead (a forced redraw):
      // start a new grid from now.
      let next = this._nextDueWall + interval;
      if (next < wallNow || next > wallNow + interval) next = wallNow + interval;
      this._nextDueWall = next;
      if (this.scene.animated || tiltMoving) this._scheduleAfter(Math.max(0, interval - 4));
      else this._lastTick = 0;
    }

    _draw(live, now) {
      const gl = this.gl;
      const width = this.canvas.width;
      const height = this.canvas.height;
      const started = performance.now();
      const frame = {
        width, height, timeSec: this.sceneTime, input: this.input, targetFps: this.options.maxFps, live, now,
      };
      this._collectGpuTimes();
      const layers = this.scene.layers.filter((l) => !l.disabled);
      const timing = this._timer && Number(this.options.frameTimeoutMs) > 0 && !this.contextLost;
      const queries = new Map();
      for (const layer of layers) {
        const list = timing && layer.kind === 'shader' ? [] : null;
        if (list) queries.set(layer, list);
        this._timed(layer, list, () => layer.prepare(frame));
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(CLEAR[0], CLEAR[1], CLEAR[2], CLEAR[3]);
      gl.clear(gl.COLOR_BUFFER_BIT);
      for (const layer of layers) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, width, height);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        this._timed(layer, queries.get(layer) || null, () => layer.draw(frame));
      }
      for (const [layer, list] of queries) this._gpuPending.push({ layer, queries: list, epoch: layer.budget.epoch });
      this.dirty = false;
      this._wantFrame = false;
      this._pressSeen = true;
      if (this._releaseAfterFrame) {
        // The click has been seen by one frame; now let it go (on the next frame).
        this._releaseAfterFrame = false;
        this.input.touchDown = false;
        this._wantFrame = true;
        this._schedule();
      }
      if (live) {
        this._countFrame(now, performance.now() - started);
        this.lastDraw = now;
      }
    }

    _countFrame(now, drawMs) {
      if (this._statsFrames === 0 || now - this.lastDraw > 500) {
        this._statsStart = now;
        this._statsFrames = 0;
        this._statsDraw = 0;
      }
      this._statsFrames++;
      this._statsDraw += drawMs;
      const elapsed = now - this._statsStart;
      if (elapsed < 2000) return;
      this.stats = { fps: ((this._statsFrames - 1) * 1000) / elapsed, drawMs: this._statsDraw / this._statsFrames };
      this._statsFrames = 0;
    }
  }

  function clamp1(v) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(1, Math.max(-1, n)) : 0;
  }

  const api = {
    VERSION, SOURCE_URL, LICENSE, LIMITS,
    /** Over this many times a loop limit a shader is turned off; MIN_SHADER_SCALE is the lowest render scale. */
    DISABLE_RATIO, MIN_SHADER_SCALE,
    /** new Player(target, options); then await player.load(source). */
    Player,
    /** Shorthand: creates a player and loads `source` into it. */
    async create(target, source, options) {
      const player = new Player(target, options);
      try {
        await player.load(source);
      } catch (e) {
        player.destroy();
        throw e;
      }
      return player;
    },
    loadPack,
    buildShaderSource,
    checkShaderCost,
    packPath,
  };
  root.PlanetariumPlayer = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
