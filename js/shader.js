// Draws shader layers in the editor, the way the phone app does (see docs/PACK_FORMAT.md in the
// app, "Writing shaders"): the same wrapper around a Shadertoy-style fragment, the same uniforms.
// One hidden WebGL 2 canvas is shared by everything; frame() draws into it and returns it, and
// the caller copies it out (drawImage) before asking for another frame.
//
// It is also the compiler check for the assistant: check() returns the driver's error log, with
// line numbers that match the shader as it was written.
(function () {
  'use strict';

  const VERTEX = `#version 300 es
layout(location = 0) in vec2 aPos;
out vec2 vUv;
void main() {
    vUv = aPos * 0.5 + 0.5;
    gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

  // Same names and types as ShaderSource.kt in the app.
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

  const COMMENTS = /\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
  const VERSION_LINE = /^[ \t]*#[ \t]*version\b[^\n]*/m;

  /** The author's text with comments blanked, for looking at what it declares and uses. */
  function codeOf(source) {
    return String(source).replace(COMMENTS, ' ');
  }

  /**
   * The source handed to the compiler. `opaque` forces alpha to 1: used for "add" layers, whose
   * alpha the phone ignores, so that the editor can add them with ordinary canvas blending.
   */
  function build(userSource, opaque) {
    const source = String(userSource).replace(/^﻿/, '').replace(/\r\n/g, '\n');
    const code = codeOf(source);
    const hasVersion = VERSION_LINE.test(code);
    const hasMain = /\bvoid\s+main\s*\(/.test(code);
    const hasMainImage = /\bvoid\s+mainImage\s*\(/.test(code);
    if (hasVersion && hasMain && !hasMainImage) return source;
    if (!hasMainImage || hasMain) {
      throw new Error('No entry point: define  void mainImage(out vec4 fragColor, in vec2 fragCoord)  and no main(), and do not write a #version line.');
    }
    const declared = (name) => new RegExp(`\\buniform\\s+(?:(?:highp|mediump|lowp)\\s+)?\\w+\\s+${name}\\b`).test(code);
    let out = '#version 300 es\nprecision highp float;\nprecision highp int;\nprecision highp sampler2D;\n';
    for (const [type, name, suffix] of BUILTINS) {
      if (!declared(name)) out += `uniform ${type} ${name}${suffix};\n`;
    }
    // GLSL ES 3.00: the line after "#line N" is line N, so errors carry the author's line numbers.
    out += '#line 1\n';
    out += source.replace(VERSION_LINE, '');
    out += '\nout vec4 planetariumFragColor;\nvoid main() {\n    vec4 color = vec4(0.0, 0.0, 0.0, 1.0);\n    mainImage(color, gl_FragCoord.xy);\n';
    out += opaque ? '    planetariumFragColor = vec4(color.rgb, 1.0);\n}\n' : '    planetariumFragColor = color;\n}\n';
    return out;
  }

  let canvas = null;
  let gl = null;
  /** build() output -> { program, uniforms }. A handful at most are in use at a time. */
  const programs = new Map();
  /** Picture element -> its texture in the current context. */
  let textures = new WeakMap();

  function context() {
    if (gl && !gl.isContextLost()) return gl;
    canvas = document.createElement('canvas');
    gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, preserveDrawingBuffer: true });
    programs.clear();
    textures = new WeakMap();
    if (!gl) throw new Error('This browser has no WebGL 2, so shader layers cannot be checked or previewed here.');
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.disable(gl.BLEND);
    return gl;
  }

  function compile(g, type, text) {
    const shader = g.createShader(type);
    g.shaderSource(shader, text);
    g.compileShader(shader);
    if (!g.getShaderParameter(shader, g.COMPILE_STATUS)) {
      const log = (g.getShaderInfoLog(shader) || 'the shader did not compile').replace(/\u0000/g, '').trim();
      g.deleteShader(shader);
      throw new Error(log);
    }
    return shader;
  }

  function programFor(source, opaque) {
    const g = context();
    const text = build(source, opaque);
    let entry = programs.get(text);
    if (entry) return entry;
    const program = g.createProgram();
    const vertex = compile(g, g.VERTEX_SHADER, VERTEX);
    const fragment = compile(g, g.FRAGMENT_SHADER, text);
    g.attachShader(program, vertex);
    g.attachShader(program, fragment);
    g.linkProgram(program);
    g.deleteShader(vertex);
    g.deleteShader(fragment);
    if (!g.getProgramParameter(program, g.LINK_STATUS)) {
      const log = (g.getProgramInfoLog(program) || 'the shader did not link').trim();
      g.deleteProgram(program);
      throw new Error(log);
    }
    const uniforms = {};
    for (const name of ['iResolution', 'iTime', 'iTimeDelta', 'iFrame', 'iMouse', 'uOffset', 'uTouch', 'uTilt', 'uPass',
      'iChannel0', 'iChannel1', 'iChannel2', 'iChannel3', 'iChannelResolution']) {
      uniforms[name] = g.getUniformLocation(program, name);
    }
    entry = { program, uniforms };
    if (programs.size >= 24) {
      const oldest = programs.keys().next().value;
      g.deleteProgram(programs.get(oldest).program);
      programs.delete(oldest);
    }
    programs.set(text, entry);
    return entry;
  }

  /** null when the shader compiles; otherwise the compiler's message. */
  function check(source) {
    try {
      programFor(source, false);
      return null;
    } catch (error) {
      return String(error.message || error);
    }
  }

  /**
   * Draws one frame and returns the shared canvas holding it (premultiplied alpha). `time` is in
   * seconds; tiltX / tiltY are -1..1 as on the phone. Throws if the shader does not compile.
   * `region` ([left, top, right, bottom], 0..1 from the top-left) limits what is drawn to that
   * box, as the app does for a layer that declares one. `channels` is up to four decoded
   * pictures (or null) for iChannel0..3.
   */
  function frame(source, width, height, time, tiltX, tiltY, opaque, region, channels) {
    const { program, uniforms } = programFor(source, opaque);
    const g = gl;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    g.viewport(0, 0, width, height);
    g.useProgram(program);
    g.uniform3f(uniforms.iResolution, width, height, 1);
    g.uniform1f(uniforms.iTime, time);
    g.uniform1f(uniforms.iTimeDelta, 1 / 30);
    g.uniform1i(uniforms.iFrame, Math.floor(time * 30));
    g.uniform4f(uniforms.iMouse, 0, 0, 0, 0);
    g.uniform1f(uniforms.uOffset, 0.5);
    g.uniform3f(uniforms.uTouch, 0, 0, 0);
    g.uniform2f(uniforms.uTilt, tiltX || 0, tiltY || 0);
    g.uniform1i(uniforms.uPass, 0);
    const sizes = new Float32Array(12);
    for (let i = 0; i < 4; i++) {
      const picture = channels && channels[i];
      g.activeTexture(g.TEXTURE0 + i);
      // A channel without a picture samples as black, as on the phone.
      g.bindTexture(g.TEXTURE_2D, picture ? textureFor(g, picture) : null);
      g.uniform1i(uniforms[`iChannel${i}`], i);
      if (picture) sizes.set([picture.naturalWidth || picture.width, picture.naturalHeight || picture.height, 1], i * 3);
    }
    g.activeTexture(g.TEXTURE0);
    g.uniform3fv(uniforms.iChannelResolution, sizes);
    g.disable(g.SCISSOR_TEST);
    g.clearColor(0, 0, 0, 0);
    g.clear(g.COLOR_BUFFER_BIT);
    if (region) {
      // GL counts rows from the bottom.
      const left = Math.floor(region[0] * width);
      const bottom = Math.floor((1 - region[3]) * height);
      g.enable(g.SCISSOR_TEST);
      g.scissor(left, bottom, Math.ceil(region[2] * width) - left, Math.ceil((1 - region[1]) * height) - bottom);
    }
    g.drawArrays(g.TRIANGLE_STRIP, 0, 4);
    g.disable(g.SCISSOR_TEST);
    return canvas;
  }

  /**
   * The picture as the phone gives it to a shader: v = 0 is its bottom row, colours premultiplied
   * by alpha, tiled, with mipmaps.
   */
  function textureFor(g, picture) {
    let texture = textures.get(picture);
    if (texture) return texture;
    texture = g.createTexture();
    g.bindTexture(g.TEXTURE_2D, texture);
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, true);
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, picture);
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.REPEAT);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.REPEAT);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR_MIPMAP_LINEAR);
    g.generateMipmap(g.TEXTURE_2D);
    textures.set(picture, texture);
    return texture;
  }

  /** Whether the shader moves by itself (the app redraws such a layer up to 30 times a second). */
  function animated(source) {
    return /\b(iTime|iTimeDelta|iFrame)\b/.test(codeOf(source));
  }

  /**
   * The desktop player's cost check (js/vendor/planetarium-player.js, a copy of
   * desktop-player/player.js), applied before a shader the assistant wrote is used, with the
   * player's own rules:
   *  - while / do loops (and sources over its size limit) are refused;
   *  - loops more than DISABLE_RATIO times over the loop budget are refused too, because the
   *    player would turn the layer off;
   *  - loops over the budget are allowed at a lower render scale: sqrt(budget / iterations),
   *    never below the lowest scale, which is the scale the player would start it at;
   *  - loops without a constant bound pass with a note (the player watches those at run time).
   * Returns { scale, notes } (scale is `asked`, lowered if needed); throws an Error whose message
   * is meant for the model, which then rewrites the shader, and which has `costRefused` set.
   * Used for every shader that comes from outside the editor's own code: the assistant's and
   * those in an imported pack.
   */
  function costGate(source, asked) {
    const P = window.PlanetariumPlayer;
    if (!P || typeof P.checkShaderCost !== 'function') throw new Error('The cost check (js/vendor/planetarium-player.js) is not loaded, so no shader can be accepted.');
    const refuse = (message) => Object.assign(new Error(message), { costRefused: true });
    const cost = P.checkShaderCost(source);
    if (!cost.ok) {
      throw refuse(`The shader was refused by the desktop player's cost check: ${cost.errors.join('; ')}. Rewrite it and call the tool again.`);
    }
    const budget = Math.min(P.LIMITS.loopIterations, P.LIMITS.nestedIterations);
    if (cost.ratio > P.DISABLE_RATIO) {
      throw refuse(`The shader's loops run ${cost.worstIterations} times per pixel, ${Math.round(cost.ratio)} times the budget of ${budget}; the player would turn this layer off. Use far fewer iterations (keep loops to a few dozen steps) and call the tool again.`);
    }
    const notes = [];
    let scale = asked;
    if (cost.overBudget) {
      const limit = Math.max(P.MIN_SHADER_SCALE, Math.sqrt(1 / cost.ratio));
      if (scale > limit) {
        scale = Math.floor(limit * 100) / 100;
        notes.push(`Its loops run ${cost.worstIterations} times per pixel, over the budget of ${budget}, so render_scale was lowered to ${scale}. Fewer iterations would let it run at full resolution.`);
      } else {
        notes.push(`Its loops run ${cost.worstIterations} times per pixel, over the budget of ${budget}; render_scale ${scale} keeps it within what the player allows.`);
      }
    }
    for (const w of cost.warnings) if (/without a constant bound/.test(w)) notes.push(`${w}. The player lowers or turns off a layer whose frames run too long; prefer a constant bound.`);
    return { scale, notes };
  }

  window.WallShader = { check, frame, animated, codeOf, costGate };
})();
