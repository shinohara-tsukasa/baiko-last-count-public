'use strict';
// Zero-build Ren'Py ADV Live Preview runtime and modal UI (no eval/Function, strict CSP safe).
window.AdvPreview = (() => {
  const MAX_HISTORY = 200;
  const MAX_BACKLOG = 200;
  const MAX_STEP_OPS = 1200;
  const MAX_NVL_LINES = 60;
  const AUTO_RELOAD_MS = 2000;
  const AUTO_READ_MS = 2200;
  const SKIP_MS = 90;

  // ---- Safe expression evaluator (evaluates JSON AST produced by program/renpy_preview.py) ----
  function evalExpr(node, vars, ctx = null) {
    if (!node || typeof node !== 'object') return null;
    switch (node.t) {
      case 'const':
        return node.v;
      case 'var':
        return Object.prototype.hasOwnProperty.call(vars, node.n) ? vars[node.n] : null;
      case 'pvar': {
        const pv = ctx && ctx.persistent ? ctx.persistent : {};
        return Object.prototype.hasOwnProperty.call(pv, node.n) ? pv[node.n] : null;
      }
      case 'seen_img':
        return Boolean(ctx && ctx.seenImage && ctx.seenImage(node.n));
      case 'seen_lbl':
        return Boolean(ctx && ctx.seenLabel && ctx.seenLabel(node.n));
      case 'ach':
        return Boolean(ctx && ctx.hasAchievement && ctx.hasAchievement(node.n));
      case 'unary': {
        const a = evalExpr(node.a, vars, ctx);
        if (node.op === 'not') return !a;
        if (node.op === '+') return +a;
        if (node.op === '-') return -a;
        return a;
      }
      case 'bin': {
        const l = evalExpr(node.l, vars, ctx);
        const r = evalExpr(node.r, vars, ctx);
        switch (node.op) {
          case '+': return (typeof l === 'string' || typeof r === 'string') ? String(l ?? '') + String(r ?? '') : Number(l || 0) + Number(r || 0);
          case '-': return Number(l || 0) - Number(r || 0);
          case '*': return Number(l || 0) * Number(r || 0);
          case '/': return Number(r) === 0 ? 0 : Number(l || 0) / Number(r);
          case '//': return Number(r) === 0 ? 0 : Math.floor(Number(l || 0) / Number(r));
          case '%': return Number(r) === 0 ? 0 : Number(l || 0) % Number(r);
          default: return null;
        }
      }
      case 'bool': {
        if (node.op === 'and') {
          let last = true;
          for (const item of node.vals || []) {
            last = evalExpr(item, vars, ctx);
            if (!last) return last;
          }
          return last;
        }
        let last = false;
        for (const item of node.vals || []) {
          last = evalExpr(item, vars, ctx);
          if (last) return last;
        }
        return last;
      }
      case 'cmp': {
        let left = evalExpr(node.l, vars, ctx);
        const ops = node.ops || [];
        const comps = node.comps || [];
        for (let i = 0; i < ops.length; i++) {
          const right = evalExpr(comps[i], vars, ctx);
          const op = ops[i];
          let ok = false;
          if (op === '==') ok = left === right;
          else if (op === '!=') ok = left !== right;
          else if (op === '<') ok = left < right;
          else if (op === '<=') ok = left <= right;
          else if (op === '>') ok = left > right;
          else if (op === '>=') ok = left >= right;
          else if (op === 'in') ok = Array.isArray(right) ? right.includes(left) : (typeof right === 'string' ? right.includes(String(left ?? '')) : false);
          else if (op === 'not in') ok = Array.isArray(right) ? !right.includes(left) : (typeof right === 'string' ? !right.includes(String(left ?? '')) : true);
          if (!ok) return false;
          left = right;
        }
        return true;
      }
      case 'ifexp':
        return evalExpr(node.test, vars, ctx) ? evalExpr(node.body, vars, ctx) : evalExpr(node.orelse, vars, ctx);
      case 'list':
        return (node.elts || []).map(e => evalExpr(e, vars, ctx));
      case 'sub': {
        const container = evalExpr(node.v, vars, ctx);
        const idx = evalExpr(node.i, vars, ctx);
        if (Array.isArray(container) || typeof container === 'string') {
          const n = Number(idx);
          return Number.isInteger(n) ? container[n < 0 ? container.length + n : n] : null;
        }
        return null;
      }
      case 'call': {
        const args = (node.args || []).map(a => evalExpr(a, vars, ctx));
        switch (node.fn) {
          case 'len': return args[0] && typeof args[0].length === 'number' ? args[0].length : 0;
          case 'abs': return Math.abs(Number(args[0] || 0));
          case 'min': return args.length ? Math.min(...args.map(Number)) : 0;
          case 'max': return args.length ? Math.max(...args.map(Number)) : 0;
          case 'int': return Math.trunc(Number(args[0] || 0)) || 0;
          case 'float': return Number(args[0] || 0) || 0;
          case 'str': return args[0] === null || args[0] === undefined ? '' : String(args[0]);
          case 'bool': return Boolean(args[0]);
          default: return null;
        }
      }
      default:
        return null;
    }
  }

  // ---- Ren'Py text interpolation ([var], [persistent.var]) and safe tag tokenizer ----
  function interpolateText(raw, vars, pvars = null) {
    if (!raw) return '';
    return String(raw).replace(/\[\[|\[(persistent\.)?([A-Za-z_][A-Za-z0-9_]*)(?:![a-z]+)?\]/g, (m, pfx, name) => {
      if (m === '[[') return '[';
      const src = pfx ? (pvars || {}) : vars;
      const val = Object.prototype.hasOwnProperty.call(src, name) ? src[name] : '';
      return val === null || val === undefined ? '' : String(val);
    });
  }

  // Styling ({b} {i} {color}) plus timing ({w} {p} {nw} {fast} {cps}). Returns
  // {segments, waits:[{at, seconds|null}], fastAt, noWait, plain}; `at` counts visible characters.
  function parseTextTiming(text) {
    const segs = [];
    const waits = [];
    let bold = false, italic = false;
    const colors = [];
    const speeds = [];
    let plain = '';
    let fastAt = 0;
    let noWait = false;
    const src = String(text ?? '');
    const re = /\{\{|\{([^{}]+)\}/g;
    let last = 0, m;
    const push = str => {
      if (!str) return;
      const sp = speeds[speeds.length - 1] || null;
      // `instant` survives the JSON copies made for 戻る (Infinity would turn into null there).
      segs.push({text: str, bold, italic, color: colors[colors.length - 1] || null,
        cps: sp && sp.cps ? sp.cps : null, cpsMult: sp && sp.mult ? sp.mult : null, instant: Boolean(sp && sp.cps === Infinity)});
      plain += str;
    };
    const seconds = v => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? Math.min(n, 60) : null;
    };
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) push(src.slice(last, m.index));
      if (m[0] === '{{') {
        push('{');
      } else {
        const tag = m[1].trim();
        if (tag === 'b') bold = true;
        else if (tag === '/b') bold = false;
        else if (tag === 'i') italic = true;
        else if (tag === '/i') italic = false;
        else if (tag.startsWith('color=')) {
          const c = tag.slice(6).trim();
          if (/^#[0-9a-fA-F]{3,8}$/.test(c)) colors.push(c);
        } else if (tag === '/color') {
          colors.pop();
        } else if (tag === 'w' || tag.startsWith('w=') || tag === 'p' || tag.startsWith('p=')) {
          waits.push({at: plain.length, seconds: tag.includes('=') ? seconds(tag.slice(2)) : null});
          if (tag[0] === 'p') push('\n');
        } else if (tag === 'nw') {
          noWait = true;
        } else if (tag === 'fast') {
          fastAt = plain.length;
          waits.length = 0;
          noWait = false;
        } else if (tag.startsWith('cps=')) {
          const v = tag.slice(4).trim();
          const mult = v.startsWith('*') ? Number(v.slice(1)) : null;
          const cps = mult === null ? Number(v) : null;
          speeds.push(mult !== null ? {mult: Number.isFinite(mult) && mult > 0 ? mult : 1}
            : {cps: cps === 0 ? Infinity : (Number.isFinite(cps) && cps > 0 ? Math.min(cps, 2000) : null)});
        } else if (tag === '/cps') {
          speeds.pop();
        }
        // Other tags ({size}, {u}, {a}, {font}, ...) are ignored safely in preview.
      }
      last = m.index + m[0].length;
    }
    if (last < src.length) push(src.slice(last));
    return {segments: segs, waits, fastAt, noWait, plain};
  }

  function parseRichSegments(text) {
    return parseTextTiming(text).segments;
  }

  function normKey(spec) {
    return String(spec || '').trim().toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ');
  }

  // ---- ATL subset: transforms become Web Animations keyframes ----
  const ATL_DEFAULT_STATE = Object.freeze({
    xpos: 0.5, xanchor: 0.5, ypos: 1.0, yanchor: 1.0, xoffset: 0, yoffset: 0,
    zoom: 1, xzoom: 1, yzoom: 1, alpha: 1, rotate: 0,
  });
  const ATL_BUILTINS = Object.freeze({
    left: {xpos: 0.0, xanchor: 0.0, ypos: 1.0, yanchor: 1.0},
    right: {xpos: 1.0, xanchor: 1.0, ypos: 1.0, yanchor: 1.0},
    center: {xpos: 0.5, xanchor: 0.5, ypos: 1.0, yanchor: 1.0},
    default: {xpos: 0.5, xanchor: 0.5, ypos: 1.0, yanchor: 1.0},
    truecenter: {xpos: 0.5, xanchor: 0.5, ypos: 0.5, yanchor: 0.5},
    top: {xpos: 0.5, xanchor: 0.5, ypos: 0.0, yanchor: 0.0},
    topleft: {xpos: 0.0, xanchor: 0.0, ypos: 0.0, yanchor: 0.0},
    topright: {xpos: 1.0, xanchor: 1.0, ypos: 0.0, yanchor: 0.0},
    offscreenleft: {xpos: 0.0, xanchor: 1.0, ypos: 1.0, yanchor: 1.0},
    offscreenright: {xpos: 1.0, xanchor: 0.0, ypos: 1.0, yanchor: 1.0},
    reset: {...ATL_DEFAULT_STATE},
  });
  const LEGACY_POSITIONS = ['left', 'right', 'center', 'truecenter'];
  const MAX_ATL_FRAMES = 400;

  // Ren'Py names the curve after where it eases *into*: easein = fast start (CSS ease-out).
  function atlEasing(warper) {
    const w = String(warper || 'linear');
    if (w === 'linear') return 'linear';
    if (w.startsWith('easein')) return 'ease-out';
    if (w.startsWith('easeout')) return 'ease-in';
    return 'ease-in-out';
  }

  // Positions arrive as a fraction, or {px: n} for Ren'Py integers (pixels).
  function atlFraction(v, size) {
    if (v && typeof v === 'object') return Number(v.px || 0) / (size || 1);
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  function atlNormalize(props, screenW, screenH) {
    const out = {};
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'xpos' || k === 'xanchor') out[k] = atlFraction(v, screenW);
      else if (k === 'ypos' || k === 'yanchor') out[k] = atlFraction(v, screenH);
      else {
        const n = Number(v);
        if (Number.isFinite(n)) out[k] = n;
      }
    }
    return out;
  }

  // Returns {prefix: steps, loop: steps|null}; whatever follows an endless loop never runs.
  function flattenAtl(block, depth = 0) {
    const prefix = [];
    if (!block || depth > 8) return {prefix, loop: null};
    for (const st of block.steps || []) {
      if (prefix.length > MAX_ATL_FRAMES) break;
      if (st && st.k === 'block') {
        const inner = flattenAtl(st, depth + 1);
        prefix.push(...inner.prefix);
        if (inner.loop) return {prefix, loop: inner.loop};
      } else if (st) {
        prefix.push(st);
      }
    }
    if (block.rep === 0) return {prefix: [], loop: prefix};
    if (Number(block.rep) > 1) {
      const out = [];
      for (let i = 0; i < Number(block.rep) && out.length <= MAX_ATL_FRAMES; i++) out.push(...prefix);
      return {prefix: out.slice(0, MAX_ATL_FRAMES), loop: null};
    }
    return {prefix, loop: null};
  }

  // Steps -> {frames: [{t, state, easing}], end, duration} starting from `startState`.
  function compileAtlSteps(steps, startState, screenW, screenH) {
    let t = 0;
    let state = {...startState};
    const frames = [{t: 0, state: {...state}, easing: 'linear'}];
    for (const st of steps || []) {
      if (frames.length > MAX_ATL_FRAMES) break;
      if (st.k === 'set') {
        state = {...state, ...atlNormalize(st.p, screenW, screenH)};
        frames.push({t, state: {...state}, easing: 'linear'});
      } else if (st.k === 'pause') {
        t += Math.max(0, Number(st.d) || 0);
        frames.push({t, state: {...state}, easing: 'linear'});
      } else if (st.k === 'tw') {
        const d = Math.max(0, Number(st.d) || 0);
        frames[frames.length - 1].easing = atlEasing(st.w);
        t += d;
        state = {...state, ...atlNormalize(st.p, screenW, screenH)};
        frames.push({t, state: {...state}, easing: 'linear'});
      }
    }
    return {frames, end: state, duration: t};
  }

  // `mode`: 'sprite' places by left/top + anchor; 'bg' and 'inner' only move relative to themselves.
  function atlStateToCss(s, mode, screenW, screenH) {
    const W = screenW || 1280;
    const H = screenH || 720;
    const r = n => Math.round((Number(n) || 0) * 10000) / 10000;
    const ax = Number(s.xanchor) || 0;
    const ay = Number(s.yanchor) || 0;
    const sx = r((Number(s.zoom) || 0) * (Number(s.xzoom) || 0));
    const sy = r((Number(s.zoom) || 0) * (Number(s.yzoom) || 0));
    const tail = `rotate(${r(s.rotate)}deg) scale(${sx}, ${sy})`;
    const css = {opacity: String(r(Math.max(0, Math.min(1, Number(s.alpha)))))};
    const ox = (Number(s.xoffset) || 0) / W;
    const oy = (Number(s.yoffset) || 0) / H;
    if (mode === 'sprite') {
      css.left = `${r(((Number(s.xpos) || 0) + ox) * 100)}%`;
      css.top = `${r(((Number(s.ypos) || 0) + oy) * 100)}%`;
      css.transform = `translate(${r(-ax * 100)}%, ${r(-ay * 100)}%) ${tail}`;
    } else {
      // 'bg' is screen-sized, so its own percentages are screen fractions; 'inner' only uses offsets.
      const dx = mode === 'bg' ? (Number(s.xpos) || 0) - ax + ox : ox;
      const dy = mode === 'bg' ? (Number(s.ypos) || 0) - ay + oy : oy;
      css.transform = `translate(${r(dx * 100)}%, ${r(dy * 100)}%) ${tail}`;
    }
    return css;
  }

  // Merge `at a, b` and inline ATL into {base, animated: [timeline...]}.
  // The first animated transform runs on the outer slot (starting from `base`); any additional
  // stacked transforms run on nested `.adv-atl-inner` wrappers and therefore start from a neutral
  // state so static `zoom`/`alpha`/`rotate`/`offset` in `base` are never applied twice.
  function resolveAtlChain(atList, inlineAtl, transforms, screenW, screenH) {
    let base = {...ATL_DEFAULT_STATE};
    const animated = [];
    const blocks = [];
    for (const name of atList || []) {
      if (Object.prototype.hasOwnProperty.call(ATL_BUILTINS, name)) {
        base = {...base, ...ATL_BUILTINS[name]};
      } else if (transforms && transforms[name]) {
        blocks.push(transforms[name]);
      }
    }
    if (inlineAtl) blocks.push(inlineAtl);
    for (const block of blocks) {
      const flat = flattenAtl(block);
      const startState = animated.length === 0 ? base : {...ATL_DEFAULT_STATE};
      const pre = compileAtlSteps(flat.prefix, startState, screenW, screenH);
      const loop = flat.loop ? compileAtlSteps(flat.loop, pre.end, screenW, screenH) : null;
      if (pre.duration <= 0 && (!loop || loop.duration <= 0)) {
        if (animated.length === 0) {
          base = loop ? {...loop.end} : {...pre.end};
        } else {
          animated.push({prefix: loop ? {frames: loop.frames, end: loop.end, duration: 0} : pre, loop: null});
        }
      } else {
        animated.push({prefix: pre, loop: loop && loop.duration > 0 ? loop : null});
      }
    }
    return {base, animated};
  }

  // `layeredimage`: pick one attribute per group (or the default), then stack the layers in order.
  function composeLayered(def, attrs, evalCond, resolveDisp) {
    const chosen = new Set(attrs || []);
    const groupOf = new Map();
    for (const item of def.items || []) {
      if (item.k === 'group') for (const a of item.attrs || []) groupOf.set(a.a, item);
    }
    for (const item of def.items || []) {
      if (item.k !== 'group' || item.multiple) continue;
      if (!(item.attrs || []).some(a => chosen.has(a.a))) {
        const dflt = (item.attrs || []).find(a => a.default);
        if (dflt) chosen.add(dflt.a);
      }
    }
    for (const item of def.items || []) {
      if (item.k === 'attr' && item.default && !chosen.has('-' + item.a)) chosen.add(item.a);
    }
    const condOk = a => {
      if (a.if_all && !a.if_all.every(x => chosen.has(x))) return false;
      if (a.if_any && !a.if_any.some(x => chosen.has(x))) return false;
      if (a.if_not && a.if_not.some(x => chosen.has(x))) return false;
      return true;
    };
    const layers = [];
    const add = d => { if (d) layers.push(resolveDisp(d)); };
    for (const item of def.items || []) {
      if (item.k === 'always') { if (condOk(item)) add(item.d); }
      else if (item.k === 'group') {
        for (const a of item.attrs || []) if (chosen.has(a.a) && condOk(a)) add(a.d);
      } else if (item.k === 'attr') {
        if (chosen.has(item.a) && condOk(item)) add(item.d);
      } else if (item.k === 'if') {
        for (const br of item.branches || []) {
          if (br.cond === null || evalCond(br.cond)) { add(br.d); break; }
        }
      }
    }
    return {type: 'layered', layers, attrs: [...chosen].filter(a => !a.startsWith('-')), groups: groupOf};
  }

  // New attributes replace those of the same group; `-attr` removes one.
  function mergeLayeredAttrs(def, prevAttrs, newAttrs) {
    const groupOf = new Map();
    for (const item of def.items || []) {
      if (item.k === 'group' && !item.multiple) for (const a of item.attrs || []) groupOf.set(a.a, item.g);
    }
    let out = [...(prevAttrs || [])];
    for (const raw of newAttrs || []) {
      const a = String(raw || '');
      if (!a || a === '@') continue;
      if (a.startsWith('-')) {
        // Keep the `-attr` marker so a default attribute outside any group stays off.
        out = out.filter(x => x !== a.slice(1) && x !== a);
        out.push(a);
        continue;
      }
      const g = groupOf.get(a);
      if (g) out = out.filter(x => groupOf.get(x) !== g);
      out = out.filter(x => x !== '-' + a);
      if (!out.includes(a)) out.push(a);
    }
    return out;
  }

  // ---- Pure ADV execution engine (testable in Node.js without DOM) ----
  function createEngine(bundle, options = {}) {
    const labels = bundle.labels || {};
    // プレビューだけ Ren'Py の画面（call screen）で止まって案内を出す。書き出したブラウザ版は今までどおり飛ばす
    const screenStops = Boolean(options.screenStops);
    const characters = bundle.characters || {};
    const images = bundle.images || {};
    const audio = bundle.audio || {};
    const movies = bundle.movies || {};
    const transforms = bundle.transforms || {};
    const layered = bundle.layered || {};
    const screenW = Number(bundle.screen_width) || 1280;
    const screenH = Number(bundle.screen_height) || 720;
    const onPersistent = typeof options.onPersistent === 'function' ? options.onPersistent : null;

    // Persistent data (survives restarts and is never rolled back, like Ren'Py's `persistent`).
    function freshPersistent(saved) {
      const src = saved && typeof saved === 'object' ? saved : {};
      const base = {vars: {...(bundle.persistent_defaults || {})}, seen_images: {}, seen_labels: {}, achievements: {}};
      for (const key of ['seen_images', 'seen_labels', 'achievements']) {
        if (src[key] && typeof src[key] === 'object') {
          for (const k of Object.keys(src[key]).slice(0, 2000)) base[key][k] = true;
        }
      }
      if (src.vars && typeof src.vars === 'object') {
        for (const [k, v] of Object.entries(src.vars)) {
          if (v === null || ['boolean', 'string'].includes(typeof v) || (typeof v === 'number' && Number.isFinite(v))) base.vars[k] = v;
        }
      }
      return base;
    }
    let pdata = freshPersistent(options.persistent);
    let pdirty = false;
    const ctx = {
      get persistent() { return pdata.vars; },
      seenImage: n => Boolean(pdata.seen_images[normKey(n)]),
      seenLabel: n => Boolean(pdata.seen_labels[n]),
      hasAchievement: n => Boolean(pdata.achievements[n]),
    };
    const ev = node => evalExpr(node, vars, ctx);
    function touchPersistent() { pdirty = true; }
    function markLabel(name) {
      if (name && !pdata.seen_labels[name]) { pdata.seen_labels[name] = true; touchPersistent(); }
    }
    function markImage(spec) {
      const k = normKey(spec);
      if (k && !pdata.seen_images[k]) { pdata.seen_images[k] = true; touchPersistent(); }
    }

    let vars = {};
    let frames = [];
    let callStack = [];
    let bg = null;
    let sprites = {};
    let spriteOrder = [];
    let tempSpriteRestore = {};
    let music = null;
    let musicFadeout = 0;
    let lastSound = null;
    let lastVoice = null;
    let transition = null;
    let windowHidden = false;
    let screensShown = [];      // show screen で出ている Ren'Py の画面の名前（プレビューでは描かない。印だけ出す）
    let nvlLines = [];
    let nvlVisible = false;
    let notices = [];
    let current = null;
    let lastLocation = {label: '', file: '', line: 0};
    let activeLabel = '';
    let labelEntryVars = {};
    let labelEntryStage = {bg: null, music: null};
    let labelActions = [];
    let history = [];
    let backlog = [];
    const MAX_BOOKMARK_ACTIONS = 2000;

    function cloneState() {
      return {
        vars: JSON.parse(JSON.stringify(vars)),
        frames: frames.map(f => ({stmts: f.stmts, index: f.index, label: f.label})),
        callStack: callStack.map(cs => cs.map(f => ({stmts: f.stmts, index: f.index, label: f.label}))),
        bg: bg ? {...bg} : null,
        sprites: Object.fromEntries(Object.entries(sprites).map(([k, v]) => [k, {...v}])),
        spriteOrder: [...spriteOrder],
        tempSpriteRestore: Object.fromEntries(Object.entries(tempSpriteRestore).map(([k, v]) => [k, {...v}])),
        music: music ? {...music} : null,
        windowHidden,
        screensShown: [...screensShown],
        nvlLines: JSON.parse(JSON.stringify(nvlLines)),
        nvlVisible,
        current: current ? JSON.parse(JSON.stringify(current)) : null,
        lastLocation: {...lastLocation},
        activeLabel,
        labelEntryVars: JSON.parse(JSON.stringify(labelEntryVars)),
        labelActions: JSON.parse(JSON.stringify(labelActions)),
        backlogLen: backlog.length,
      };
    }

    function restoreState(snap) {
      vars = JSON.parse(JSON.stringify(snap.vars));
      frames = snap.frames.map(f => ({stmts: f.stmts, index: f.index, label: f.label}));
      callStack = snap.callStack.map(cs => cs.map(f => ({stmts: f.stmts, index: f.index, label: f.label})));
      bg = snap.bg ? {...snap.bg} : null;
      sprites = Object.fromEntries(Object.entries(snap.sprites).map(([k, v]) => [k, {...v}]));
      spriteOrder = [...snap.spriteOrder];
      tempSpriteRestore = Object.fromEntries(Object.entries(snap.tempSpriteRestore || {}).map(([k, v]) => [k, {...v}]));
      music = snap.music ? {...snap.music} : null;
      musicFadeout = 0;
      lastSound = null;
      lastVoice = null;
      transition = null;
      windowHidden = snap.windowHidden;
      screensShown = [...(snap.screensShown || [])];
      nvlLines = JSON.parse(JSON.stringify(snap.nvlLines || []));
      nvlVisible = Boolean(snap.nvlVisible);
      notices = [];
      current = snap.current ? JSON.parse(JSON.stringify(snap.current)) : null;
      lastLocation = {...snap.lastLocation};
      activeLabel = snap.activeLabel || '';
      labelEntryVars = JSON.parse(JSON.stringify(snap.labelEntryVars || {}));
      labelActions = JSON.parse(JSON.stringify(snap.labelActions || []));
      backlog.length = Math.min(backlog.length, snap.backlogLen);
    }

    function resolveImage(spec) {
      const cleaned = String(spec || '').trim();
      if (!cleaned) return {type: 'solid', color: '#000000', spec: 'black'};
      if (/^#[0-9a-fA-F]{3,8}$/.test(cleaned)) return {type: 'solid', color: cleaned, spec: cleaned};
      const low = cleaned.toLowerCase();
      const norm = normKey(cleaned);
      const hit = images[norm] || images[low] || (/[./]/.test(low) ? (images['images/' + low.replace(/^\/+/, '')]) : null);
      if (hit) return {...hit, spec: cleaned};
      return {type: 'missing', spec: cleaned};
    }

    function resolveDisp(d) {
      if (!d) return {type: 'missing', spec: ''};
      if (d.type === 'solid') return {...d, spec: d.color};
      if (d.type === 'file') return resolveImage(d.path);
      return resolveImage(d.name);
    }

    // The longest leading words that name a layeredimage ("hana school smile" -> "hana school").
    function layeredDef(spec) {
      const words = String(spec || '').split(/\s+/).filter(Boolean);
      for (let i = words.length; i > 0; i--) {
        const key = normKey(words.slice(0, i).join(' '));
        if (layered[key]) return {key, def: layered[key], nameWords: i};
      }
      return null;
    }

    // Build the shown sprite (plain image or layeredimage) and remember it as seen.
    function placeSprite(tag, spec, prev, stmt) {
      const words = String(spec || '').split(/\s+/).filter(Boolean);
      const li = layeredDef(spec);
      let attrs = [];
      let shownSpec = spec;
      if (li) {
        const keep = prev && prev.layered === li.key ? prev.attrs : [];
        attrs = mergeLayeredAttrs(li.def, keep, words.slice(li.nameWords));
        shownSpec = [...words.slice(0, li.nameWords), ...attrs.filter(a => !a.startsWith('-'))].join(' ');
      }
      const hasAt = Boolean(stmt && ((stmt.at_list && stmt.at_list.length) || stmt.at));
      const hasAtl = Boolean(stmt && stmt.atl);
      const at = hasAt ? (stmt.at_list ? [...stmt.at_list] : [stmt.at]) : (hasAtl ? [] : (prev ? [...(prev.at || [])] : []));
      const atl = hasAtl ? stmt.atl : (hasAt ? null : (prev ? prev.atl : null));
      const pos = (stmt && stmt.at) || (prev ? prev.pos : 'center');
      markImage(shownSpec);
      return {tag, spec: shownSpec, asset: li ? null : resolveImage(spec), layered: li ? li.key : null, attrs, pos, at, atl};
    }

    function spriteForSnapshot(sp) {
      if (!sp) return sp;
      const out = {...sp};
      if (sp.layered && layered[sp.layered]) {
        out.asset = composeLayered(layered[sp.layered], sp.attrs, ev, resolveDisp);
        delete out.asset.groups;
      }
      out.atlMode = Boolean((sp.at || []).some(n => !LEGACY_POSITIONS.includes(n)) || sp.atl);
      return out;
    }

    function resolveAudio(path) {
      if (!path) return null;
      const low = String(path).trim().toLowerCase().replace(/^\/+/, '');
      return audio[low] || audio['audio/' + low] || null;
    }

    function resolveMovie(path) {
      if (!path) return null;
      const low = String(path).trim().toLowerCase().replace(/^\/+/, '');
      return movies[low] || movies['movies/' + low] || null;
    }

    function applyAssign(stmt) {
      const val = ev(stmt.expr);
      const target = stmt.scope === 'persistent' ? pdata.vars : vars;
      const cur = Object.prototype.hasOwnProperty.call(target, stmt.var) ? target[stmt.var] : 0;
      if (stmt.op === '=') target[stmt.var] = val;
      else if (stmt.op === '+=') target[stmt.var] = (typeof cur === 'string' || typeof val === 'string') ? String(cur ?? '') + String(val ?? '') : Number(cur || 0) + Number(val || 0);
      else if (stmt.op === '-=') target[stmt.var] = Number(cur || 0) - Number(val || 0);
      else if (stmt.op === '*=') target[stmt.var] = Number(cur || 0) * Number(val || 0);
      else if (stmt.op === '/=') target[stmt.var] = Number(val) === 0 ? 0 : Number(cur || 0) / Number(val);
      if (stmt.scope === 'persistent') touchPersistent();
    }

    function isNvlSpeaker(stmt) {
      if (stmt.centered) return false;
      if (stmt.who && characters[stmt.who]) return Boolean(characters[stmt.who].nvl);
      if (!stmt.who && !stmt.who_name && characters.narrator) return Boolean(characters.narrator.nvl);
      return false;
    }

    function restoreTempSprites() {
      for (const [tag, prev] of Object.entries(tempSpriteRestore)) {
        if (sprites[tag]) sprites[tag] = {...prev};
      }
      tempSpriteRestore = {};
    }

    function applyAttrsToSprite(tag, attrs) {
      const prev = sprites[tag];
      if (!prev || !attrs.length) return;
      if (prev.layered) {
        sprites[tag] = placeSprite(tag, `${prev.layered} ${attrs.join(' ')}`, prev, null);
        return;
      }
      const candidate = `${tag} ${attrs.filter(a => !a.startsWith('-')).join(' ')}`.trim();
      if (resolveImage(candidate).type !== 'missing') sprites[tag] = placeSprite(tag, candidate, prev, null);
    }

    // `h smile "…"` changes the attributes permanently; `h @ smile "…"` reverts on the next line.
    function applySayAttributes(stmt) {
      const raw = (stmt.attrs || []).filter(Boolean);
      const ch = stmt.who && characters[stmt.who];
      if (!raw.length || !ch || !ch.image) return;
      const tag = String(ch.image).split(/\s+/)[0];
      if (!sprites[tag]) return;
      const atIdx = raw.indexOf('@');
      const perm = (atIdx >= 0 ? raw.slice(0, atIdx) : raw).filter(a => a !== '@');
      const temp = (atIdx >= 0 ? raw.slice(atIdx + 1) : []).filter(a => a !== '@');
      if (perm.length) {
        delete tempSpriteRestore[tag];
        applyAttrsToSprite(tag, perm);
      }
      if (temp.length && sprites[tag]) {
        if (!tempSpriteRestore[tag]) tempSpriteRestore[tag] = {...sprites[tag]};
        applyAttrsToSprite(tag, temp);
      }
    }

    function formatSay(stmt, prevText) {
      let speaker = stmt.who_name || null;
      let color = null;
      if (stmt.who && characters[stmt.who]) {
        speaker = characters[stmt.who].name;
        color = characters[stmt.who].color;
      } else if (stmt.who && !speaker) {
        speaker = stmt.who;
      }
      const interpolated = interpolateText(stmt.text, vars, pdata.vars);
      // `extend` keeps the earlier part on screen and types only the new words.
      const fullText = stmt.extend && prevText ? prevText + '{fast}' + interpolated : interpolated;
      const timing = parseTextTiming(fullText);
      return {
        type: 'say',
        who: stmt.who || null,
        speaker,
        color,
        text: fullText,
        plain: timing.plain,
        segments: timing.segments,
        waits: timing.waits,
        fastAt: timing.fastAt,
        noWait: timing.noWait,
        centered: Boolean(stmt.centered),
        file: stmt.file,
        line: stmt.line,
      };
    }

    function stepUntilPause() {
      musicFadeout = 0;
      lastSound = null;
      lastVoice = null;
      transition = null;
      notices = [];
      if (current && current.type === 'say' && current.nvl) {
        nvlLines.push({speaker: current.speaker, color: current.color, segments: current.segments, file: current.file, line: current.line});
        if (nvlLines.length > MAX_NVL_LINES) nvlLines.shift();
      }
      let ops = 0;
      while (ops++ < MAX_STEP_OPS) {
        while (frames.length && frames[frames.length - 1].index >= frames[frames.length - 1].stmts.length) {
          frames.pop();
        }
        if (!frames.length) {
          if (callStack.length) {
            frames = callStack.pop();
            continue;
          }
          restoreTempSprites();
          current = {type: 'ended', file: lastLocation.file, line: lastLocation.line};
          return snapshot();
        }
        const top = frames[frames.length - 1];
        const stmt = top.stmts[top.index++];
        if (!stmt) continue;
        lastLocation = {label: top.label || lastLocation.label, file: stmt.file || lastLocation.file, line: stmt.line || lastLocation.line};

        switch (stmt.t) {
          case 'scene':
            bg = stmt.image ? resolveImage(stmt.image) : null;
            if (bg && (stmt.atl || (stmt.at_list && stmt.at_list.length))) {
              bg.at = stmt.at_list ? [...stmt.at_list] : [];
              bg.atl = stmt.atl || null;
            }
            if (stmt.image) markImage(stmt.image);
            sprites = {};
            spriteOrder = [];
            tempSpriteRestore = {};
            if (stmt.with) transition = stmt.with;
            break;
          case 'show': {
            const spec = stmt.image || '';
            const tag = stmt.as || spec.split(/\s+/)[0] || spec;
            delete tempSpriteRestore[tag];
            sprites[tag] = placeSprite(tag, spec, sprites[tag], stmt);
            if (!spriteOrder.includes(tag)) spriteOrder.push(tag);
            if (stmt.with && !/fade/i.test(String(transition || ''))) transition = stmt.with;
            break;
          }
          case 'hide': {
            const tag = stmt.tag;
            if (tag) delete tempSpriteRestore[tag];
            if (tag && sprites[tag]) {
              delete sprites[tag];
              spriteOrder = spriteOrder.filter(k => k !== tag);
            }
            if (stmt.with && !/fade/i.test(String(transition || ''))) transition = stmt.with;
            break;
          }
          case 'with':
            transition = stmt.name;
            break;
          case 'window':
            windowHidden = stmt.action === 'hide';
            break;
          case 'nvl':
            if (stmt.action === 'clear') nvlLines = [];
            else nvlVisible = stmt.action === 'show';
            break;
          case 'achieve':
            if (stmt.name && !pdata.achievements[stmt.name]) {
              pdata.achievements[stmt.name] = true;
              touchPersistent();
              notices.push(`🏆 実績解除: ${stmt.name}`);
            }
            break;
          case 'notify':
            notices.push(interpolateText(stmt.text, vars, pdata.vars));
            break;
          case 'input': {
            restoreTempSprites();
            windowHidden = false;
            current = {
              type: 'input',
              prompt: interpolateText(stmt.prompt || '', vars, pdata.vars),
              value: String(stmt.default ?? ''),
              length: Number(stmt.length) || 0,
              var: stmt.var,
              scope: stmt.scope || null,
              strip: Boolean(stmt.strip),
              fallback: stmt.fallback ?? null,
              file: stmt.file,
              line: stmt.line,
            };
            return snapshot();
          }
          case 'play': {
            const resolved = resolveAudio(stmt.path);
            const item = {
              path: resolved, requested: stmt.path, loop: Boolean(stmt.loop),
              volume: stmt.volume ?? 1.0, fadein: Number(stmt.fadein) || 0, fadeout: Number(stmt.fadeout) || 0,
            };
            if (stmt.channel === 'music') {
              if (item.fadeout > 0) musicFadeout = item.fadeout;
              music = item;
            } else if (stmt.channel === 'sound') {
              lastSound = item;
            } else if (stmt.channel === 'voice') {
              lastVoice = item;
            }
            break;
          }
          case 'stop': {
            const fo = Number(stmt.fadeout) || 0;
            if (stmt.channel === 'music') {
              music = null;
              musicFadeout = fo;
            } else if (stmt.channel === 'sound') {
              lastSound = {stop: true, fadeout: fo};
            } else if (stmt.channel === 'voice') {
              lastVoice = {stop: true, fadeout: fo};
            }
            break;
          }
          case 'queue':
            if (stmt.channel === 'music' && !music) {
              const resolved = resolveAudio(stmt.path);
              music = {path: resolved, requested: stmt.path, loop: Boolean(stmt.loop), volume: stmt.volume ?? 1.0, fadein: Number(stmt.fadein) || 0, fadeout: 0};
            }
            break;
          case 'set':
            applyAssign(stmt);
            break;
          case 'if': {
            for (const br of stmt.branches || []) {
              if (br.cond === null || ev(br.cond)) {
                if (br.body && br.body.length) {
                  frames.push({stmts: br.body, index: 0, label: top.label});
                }
                break;
              }
            }
            break;
          }
          case 'jump': {
            const target = labels[stmt.target];
            if (!target) {
              current = {type: 'error', message: `ラベル "${stmt.target}" が見つかりません。`, file: stmt.file, line: stmt.line};
              return snapshot();
            }
            frames = [{stmts: target.stmts, index: 0, label: target.name}];
            markLabel(target.name);
            if (!callStack.length) {
              activeLabel = target.name;
              labelEntryVars = JSON.parse(JSON.stringify(vars));
              labelEntryStage = {
                bg: bg ? JSON.parse(JSON.stringify(bg)) : null,
                music: music ? JSON.parse(JSON.stringify(music)) : null,
              };
              labelActions = [];
            }
            break;
          }
          case 'call': {
            const target = labels[stmt.target];
            if (!target) {
              current = {type: 'error', message: `呼び出し先ラベル "${stmt.target}" が見つかりません。`, file: stmt.file, line: stmt.line};
              return snapshot();
            }
            callStack.push(frames);
            frames = [{stmts: target.stmts, index: 0, label: target.name}];
            markLabel(target.name);
            break;
          }
          case 'return': {
            if (callStack.length) {
              frames = callStack.pop();
            } else {
              frames = [];
              current = {type: 'ended', file: stmt.file, line: stmt.line};
              return snapshot();
            }
            break;
          }
          case 'quit': {
            frames = [];
            callStack = [];
            current = {type: 'ended', quit: true, file: stmt.file, line: stmt.line};
            return snapshot();
          }
          case 'pause':
            current = {type: 'pause', seconds: stmt.seconds, file: stmt.file, line: stmt.line};
            return snapshot();
          case 'movie':
            current = {type: 'movie', path: resolveMovie(stmt.path), requested: stmt.path, file: stmt.file, line: stmt.line};
            return snapshot();
          case 'screen': {
            // Ren'Py の画面（Python で作った画面など）。プレビューでは動かせない。call は止まって案内を出す（RENPY_NATIVE_TRY.md の B）
            if (!screenStops) break;
            const name = String(stmt.name || '');
            if (stmt.mode === 'show') {
              if (name && !screensShown.includes(name) && screensShown.length < 8) screensShown.push(name);
              break;
            }
            if (stmt.mode === 'hide') {
              screensShown = screensShown.filter(n => n !== name);
              break;
            }
            current = {type: 'screen', name, args: String(stmt.args || ''), file: stmt.file, line: stmt.line};
            return snapshot();
          }
          case 'credits':
            current = {
              type: 'credits',
              title: stmt.title || '',
              lines: Array.isArray(stmt.lines) ? stmt.lines : [],
              duration: Number(stmt.duration) > 0 ? Number(stmt.duration) : 18,
              bg: stmt.bg ? resolveImage(stmt.bg) : null,
              bgSpec: stmt.bg || '',
              file: stmt.file,
              line: stmt.line,
            };
            return snapshot();
          case 'say': {
            if (!stmt.extend) restoreTempSprites();
            windowHidden = false;
            const prevText = current && current.type === 'say' ? current.text : '';
            const prevNvl = Boolean(current && current.type === 'say' && current.nvl);
            applySayAttributes(stmt);
            current = formatSay(stmt, prevText);
            if (isNvlSpeaker(stmt) || (stmt.extend && prevNvl)) {
              current.nvl = true;
              if (stmt.extend && prevNvl && nvlLines.length) nvlLines.pop();
              nvlVisible = true;
            } else {
              nvlVisible = false;
            }
            if (stmt.with) transition = stmt.with;
            backlog.push({speaker: current.speaker, color: current.color, text: current.plain, file: current.file, line: current.line});
            if (backlog.length > MAX_BACKLOG) backlog.shift();
            return snapshot();
          }
          case 'menu': {
            restoreTempSprites();
            windowHidden = false;
            if (stmt.nvl) nvlVisible = true;
            const visible = [];
            for (let i = 0; i < (stmt.choices || []).length; i++) {
              const ch = stmt.choices[i];
              if (ch.cond === null || ev(ch.cond)) {
                visible.push({
                  idx: i,
                  text: interpolateText(ch.text, vars, pdata.vars),
                  body: ch.body || [],
                  file: ch.file,
                  line: ch.line,
                });
              }
            }
            const caption = stmt.caption ? formatSay(stmt.caption, '') : null;
            current = {
              type: 'menu',
              caption,
              choices: visible,
              nvl: Boolean(stmt.nvl),
              file: stmt.file,
              line: stmt.line,
            };
            return snapshot();
          }
          default:
            break;
        }
      }
      current = {type: 'error', message: 'ステップ数が上限を超えました（無限ループの可能性があります）。', file: lastLocation.file, line: lastLocation.line};
      return snapshot();
    }

    function snapshot() {
      const snap = {
        current,
        bg,
        sprites: spriteOrder.map(k => spriteForSnapshot(sprites[k])).filter(Boolean),
        nvl: {visible: nvlVisible && !windowHidden, lines: nvlLines.map(l => ({...l}))},
        notices: [...notices],
        persistent: {
          vars: {...pdata.vars},
          achievements: Object.keys(pdata.achievements),
          seenImages: Object.keys(pdata.seen_images).length,
          seenLabels: Object.keys(pdata.seen_labels).length,
        },
        music,
        musicFadeout,
        sound: lastSound,
        voice: lastVoice,
        transition,
        windowHidden,
        screens: [...screensShown],
        vars: {...vars},
        location: {...lastLocation},
        canBack: history.length > 0,
        backlog: [...backlog],
      };
      if (pdirty && onPersistent) {
        pdirty = false;
        try { onPersistent(getPersistent()); } catch {}
      }
      return snap;
    }

    function getPersistent() {
      return JSON.parse(JSON.stringify(pdata));
    }

    function setPersistentVar(name, value) {
      pdata.vars[name] = value;
      touchPersistent();
      return snapshot();
    }

    function resetPersistent() {
      pdata = freshPersistent(null);
      touchPersistent();
      return snapshot();
    }

    // Name input: the typed text goes into the variable, then the story continues.
    function submitInput(text) {
      const req = current;
      if (!req || req.type !== 'input' || !req.var) return snapshot();
      history.push(cloneState());
      if (history.length > MAX_HISTORY) history.shift();
      let val = String(text ?? '');
      if (req.length > 0) val = [...val].slice(0, req.length).join('');
      if (req.strip) val = val.trim();
      if (!val && req.fallback !== null && req.fallback !== undefined) val = String(req.fallback);
      if (req.scope === 'persistent') { pdata.vars[req.var] = val; touchPersistent(); }
      else vars[req.var] = val;
      if (labelActions.length < MAX_BOOKMARK_ACTIONS) labelActions.push({input: val.slice(0, 200)});
      backlog.push({speaker: '入力', color: '#a5b4fc', text: `▸ ${val}`, file: current.file, line: current.line});
      if (backlog.length > MAX_BACKLOG) backlog.shift();
      current = {type: 'resume', file: req.file, line: req.line};
      return stepUntilPause();
    }

    function hasStageSeed(st) {
      return Boolean(st && typeof st === 'object' && (st.bg || st.music));
    }

    function cloneStageState(st) {
      return {
        bg: st?.bg ? JSON.parse(JSON.stringify(st.bg)) : null,
        music: st?.music ? JSON.parse(JSON.stringify(st.music)) : null,
      };
    }

    function collectJumpTargets(stmts, out) {
      for (const st of stmts || []) {
        if (!st) continue;
        if ((st.t === 'jump' || st.t === 'call') && st.target && labels[st.target]) {
          out.push(st.target);
        } else if (st.t === 'if') {
          for (const br of st.branches || []) collectJumpTargets(br.body, out);
        } else if (st.t === 'menu') {
          for (const ch of st.choices || []) collectJumpTargets(ch.body, out);
        }
      }
    }

    // Branch-safe scan: sibling if/menu branches do not clobber state when looking for stopTarget.
    function scanStageBeforeTarget(stmts, stopTarget, state, callDepth = 0, seenCalls = new Set()) {
      for (const st of stmts || []) {
        if (!st) continue;
        if (st.t === 'scene') {
          const resolved = st.image ? resolveImage(st.image) : null;
          if (resolved && (st.atl || (st.at_list && st.at_list.length))) {
            resolved.at = st.at_list ? [...st.at_list] : [];
            resolved.atl = st.atl || null;
          }
          state.bg = resolved;
        } else if (st.t === 'play' && st.channel === 'music') {
          state.music = {
            path: resolveAudio(st.path),
            requested: st.path,
            loop: Boolean(st.loop),
            volume: st.volume ?? 1.0,
            fadein: Number(st.fadein) || 0,
            fadeout: Number(st.fadeout) || 0,
          };
        } else if (st.t === 'stop' && st.channel === 'music') {
          state.music = null;
        } else if ((st.t === 'jump' || st.t === 'call') && stopTarget && st.target === stopTarget) {
          return true;
        } else if (st.t === 'call' && st.target && labels[st.target] && callDepth < 6 && !seenCalls.has(st.target)) {
          const nextSeen = new Set(seenCalls);
          nextSeen.add(st.target);
          scanStageBeforeTarget(labels[st.target].stmts, null, state, callDepth + 1, nextSeen);
        } else if (st.t === 'if') {
          if (stopTarget) {
            for (const br of st.branches || []) {
              const branchState = cloneStageState(state);
              if (scanStageBeforeTarget(br.body, stopTarget, branchState, callDepth, seenCalls)) {
                state.bg = branchState.bg;
                state.music = branchState.music;
                return true;
              }
            }
          } else if (st.branches && st.branches.length) {
            scanStageBeforeTarget(st.branches[0].body, null, state, callDepth, seenCalls);
          }
        } else if (st.t === 'menu') {
          if (stopTarget) {
            for (const ch of st.choices || []) {
              const choiceState = cloneStageState(state);
              if (scanStageBeforeTarget(ch.body, stopTarget, choiceState, callDepth, seenCalls)) {
                state.bg = choiceState.bg;
                state.music = choiceState.music;
                return true;
              }
            }
          }
        }
      }
      return false;
    }

    function inferEntryStageForLabel(targetName) {
      if (!targetName || targetName === bundle.start_label || !labels[targetName]) {
        return {bg: null, music: null};
      }
      const startLbl = bundle.start_label;
      let chain = null;
      if (startLbl && labels[startLbl]) {
        const visited = new Set([startLbl]);
        const queue = [[startLbl]];
        let guard = 0;
        while (queue.length && guard++ < 500) {
          const path = queue.shift();
          const curName = path[path.length - 1];
          const nexts = [];
          collectJumpTargets(labels[curName]?.stmts, nexts);
          for (const nxt of nexts) {
            if (nxt === targetName) {
              chain = [...path, nxt];
              break;
            }
            if (!visited.has(nxt)) {
              visited.add(nxt);
              queue.push([...path, nxt]);
            }
          }
          if (chain) break;
        }
      }
      const state = {bg: null, music: null};
      if (chain && chain.length > 1) {
        for (let i = 0; i < chain.length - 1; i++) {
          scanStageBeforeTarget(labels[chain[i]]?.stmts, chain[i + 1], state);
        }
        return state;
      }
      // Fallback: check preceding labels in the same file (in label_order) for scene/music
      const targetFile = labels[targetName]?.file || '';
      const order = Array.isArray(bundle.label_order) ? bundle.label_order : Object.keys(labels);
      const idx = order.indexOf(targetName);
      if (idx > 0 && targetFile) {
        for (let i = 0; i < idx; i++) {
          const lbl = labels[order[i]];
          if (lbl && lbl.file === targetFile) {
            scanStageBeforeTarget(lbl.stmts, null, state);
          }
        }
      }
      return state;
    }

    function start(labelName, keepVars = false, seedStage = null) {
      const targetName = (labelName && labels[labelName]) ? labelName : bundle.start_label;
      if (!keepVars) vars = JSON.parse(JSON.stringify(bundle.defaults || {}));
      const seeded = hasStageSeed(seedStage)
        ? seedStage
        : ((targetName && targetName !== bundle.start_label) ? inferEntryStageForLabel(targetName) : null);
      bg = seeded?.bg ? JSON.parse(JSON.stringify(seeded.bg)) : null;
      sprites = {};
      spriteOrder = [];
      tempSpriteRestore = {};
      music = seeded?.music ? JSON.parse(JSON.stringify(seeded.music)) : null;
      musicFadeout = 0;
      lastSound = null;
      lastVoice = null;
      transition = null;
      windowHidden = false;
      screensShown = [];
      nvlLines = [];
      nvlVisible = false;
      notices = [];
      current = null;
      callStack = [];
      history = [];
      backlog = [];
      const target = labels[targetName];
      if (!target) {
        lastLocation = {label: '', file: '', line: 0};
        activeLabel = '';
        labelEntryVars = {};
        labelEntryStage = {bg: null, music: null};
        labelActions = [];
        current = {type: 'error', message: '開始できるラベル（label start: 等）が見つかりません。', file: '', line: 0};
        return snapshot();
      }
      lastLocation = {label: target.name, file: target.file, line: target.line};
      markLabel(target.name);
      activeLabel = target.name;
      labelEntryVars = JSON.parse(JSON.stringify(vars));
      labelEntryStage = {
        bg: bg ? JSON.parse(JSON.stringify(bg)) : null,
        music: music ? JSON.parse(JSON.stringify(music)) : null,
      };
      labelActions = [];
      frames = [{stmts: target.stmts, index: 0, label: target.name}];
      return stepUntilPause();
    }

    function next() {
      if (!current || current.type === 'ended' || current.type === 'error' || current.type === 'menu' || current.type === 'input') {
        return snapshot();
      }
      history.push(cloneState());
      if (history.length > MAX_HISTORY) history.shift();
      if (labelActions.length < MAX_BOOKMARK_ACTIONS) labelActions.push('next');
      return stepUntilPause();
    }

    function choose(visibleIndex) {
      if (!current || current.type !== 'menu') return snapshot();
      const chosen = current.choices[visibleIndex];
      if (!chosen) return snapshot();
      history.push(cloneState());
      if (history.length > MAX_HISTORY) history.shift();
      if (labelActions.length < MAX_BOOKMARK_ACTIONS) {
        labelActions.push({choose: visibleIndex, text: String(chosen.text || '').slice(0, 120)});
      }
      backlog.push({speaker: '選択', color: '#a5b4fc', text: `▸ ${chosen.text}`, file: chosen.file, line: chosen.line});
      if (backlog.length > MAX_BACKLOG) backlog.shift();
      const topLabel = frames.length ? frames[frames.length - 1].label : lastLocation.label;
      if (chosen.body && chosen.body.length) {
        frames.push({stmts: chosen.body, index: 0, label: topLabel});
      }
      return stepUntilPause();
    }

    function back() {
      if (!history.length) return snapshot();
      const snap = history.pop();
      restoreState(snap);
      return snapshot();
    }

    function setVar(name, value) {
      vars[name] = value;
      return snapshot();
    }

    function isSafePrimitive(val) {
      return val === null || typeof val === 'boolean' || typeof val === 'string' || (typeof val === 'number' && Number.isFinite(val));
    }

    function copySafeVars(src) {
      const out = {};
      if (!src || typeof src !== 'object') return out;
      for (const [k, v] of Object.entries(src)) {
        if (isSafePrimitive(v)) out[k] = v;
      }
      return out;
    }

    function exportBookmark() {
      let previewText = '';
      if (current && current.type === 'say') {
        previewText = current.speaker ? `${current.speaker}「${current.plain ?? current.text}」` : `「${current.plain ?? current.text}」`;
      } else if (current && current.type === 'menu') {
        previewText = '選択肢: ' + (current.choices || []).map(c => c.text).join(' / ');
      } else if (current && current.type === 'input') {
        previewText = '入力: ' + (current.prompt || '');
      } else if (current && current.type === 'screen') {
        previewText = '画面: ' + (current.name || '');
      }
      return {
        label: activeLabel || lastLocation.label || bundle.start_label || '',
        current_label: lastLocation.label || activeLabel || bundle.start_label || '',
        file: lastLocation.file || '',
        line: Number(lastLocation.line) || 0,
        preview_text: previewText.slice(0, 140),
        vars: copySafeVars(vars),
        label_entry_vars: copySafeVars(labelEntryVars),
        label_entry_stage: {
          bg: labelEntryStage?.bg ? JSON.parse(JSON.stringify(labelEntryStage.bg)) : null,
          music: labelEntryStage?.music ? JSON.parse(JSON.stringify(labelEntryStage.music)) : null,
        },
        stage: {
          bg: bg ? JSON.parse(JSON.stringify(bg)) : null,
          music: music ? JSON.parse(JSON.stringify(music)) : null,
        },
        actions: labelActions.slice(0, MAX_BOOKMARK_ACTIONS),
      };
    }

    function resumeBookmark(bm) {
      const hasEntryLabel = Boolean(bm && bm.label && labels[bm.label]);
      const fallbackLabel = (bm && bm.current_label && labels[bm.current_label]) ? bm.current_label : '';
      if (!bm || (!hasEntryLabel && !fallbackLabel)) {
        const snap = start(bundle.start_label, false);
        return {snap, resumed: false, reason: bm?.label ? 'missing_label' : 'empty'};
      }
      vars = JSON.parse(JSON.stringify(bundle.defaults || {}));
      const entryVars = (bm.label_entry_vars && typeof bm.label_entry_vars === 'object') ? bm.label_entry_vars : {};
      for (const [k, v] of Object.entries(entryVars)) {
        if (isSafePrimitive(v)) vars[k] = v;
      }
      const entryStage = hasStageSeed(bm.label_entry_stage) ? bm.label_entry_stage : null;
      let snap = start(hasEntryLabel ? bm.label : fallbackLabel, true, entryStage);
      let replayedAll = hasEntryLabel;
      const actions = (hasEntryLabel && Array.isArray(bm.actions)) ? bm.actions.slice(0, MAX_BOOKMARK_ACTIONS) : [];
      for (const act of actions) {
        if (!current || current.type === 'ended' || current.type === 'error') { replayedAll = false; break; }
        if (act === 'next') {
          if (current.type === 'say' || current.type === 'pause' || current.type === 'movie' || current.type === 'credits' || current.type === 'screen') {
            snap = next();
          } else {
            replayedAll = false;
            break;
          }
        } else if (act && typeof act === 'object' && typeof act.choose === 'number') {
          if (current.type !== 'menu') { replayedAll = false; break; }
          let idx = -1;
          if (typeof act.text === 'string' && act.text) {
            idx = current.choices.findIndex(c => c.text === act.text);
          }
          if (idx < 0 && act.choose >= 0 && act.choose < current.choices.length) {
            idx = act.choose;
          }
          if (idx < 0) { replayedAll = false; break; }
          snap = choose(idx);
        } else if (act && typeof act === 'object' && typeof act.input === 'string') {
          if (current.type !== 'input') { replayedAll = false; break; }
          snap = submitInput(act.input);
        }
      }
      const targetLine = Number(bm.line) || 0;
      const targetLabel = fallbackLabel || (hasEntryLabel ? bm.label : '');
      const lineMismatch = targetLine > 0 && targetLabel && (
        !replayedAll
        || (Array.isArray(bm.actions) && bm.actions.length >= MAX_BOOKMARK_ACTIONS)
        || (bm.file && lastLocation.file !== bm.file)
        || (Boolean(bm._preferLine) && Number(lastLocation.line) !== targetLine)
        || (fallbackLabel && lastLocation.label !== fallbackLabel)
      );
      if (lineMismatch && (!bm.file || labels[targetLabel]?.file === bm.file)) {
        const savedReplay = cloneState();
        vars = JSON.parse(JSON.stringify(bundle.defaults || {}));
        const mergedVars = {...entryVars, ...(bm.vars && typeof bm.vars === 'object' ? bm.vars : {})};
        for (const [k, v] of Object.entries(mergedVars)) {
          if (isSafePrimitive(v)) vars[k] = v;
        }
        const byLine = runToLine(targetLabel, targetLine, {keepVars: true});
        if (!byLine.reached) {
          restoreState(savedReplay);
        }
      }
      const finalVars = (bm.vars && typeof bm.vars === 'object') ? bm.vars : {};
      for (const [k, v] of Object.entries(finalVars)) {
        if (isSafePrimitive(v)) vars[k] = v;
      }
      if (!bg && bm.stage?.bg) bg = JSON.parse(JSON.stringify(bm.stage.bg));
      if (!music && bm.stage?.music) music = JSON.parse(JSON.stringify(bm.stage.music));
      const stageLabel = activeLabel || fallbackLabel || bm.label;
      if ((!bg || !music) && stageLabel && stageLabel !== bundle.start_label) {
        const inferred = inferEntryStageForLabel(stageLabel);
        if (!bg && inferred.bg) bg = JSON.parse(JSON.stringify(inferred.bg));
        if (!music && inferred.music) music = JSON.parse(JSON.stringify(inferred.music));
      }
      snap = snapshot();
      return {snap, resumed: true};
    }

    // The menu choices (by original index) that lead to `line` inside a label body.
    function lastLineOf(stmts) {
      let m = 0;
      for (const st of stmts || []) {
        m = Math.max(m, Number(st.line) || 0);
        if (st.t === 'if') for (const br of st.branches || []) m = Math.max(m, Number(br.line) || 0, lastLineOf(br.body));
        if (st.t === 'menu') for (const ch of st.choices || []) m = Math.max(m, Number(ch.line) || 0, lastLineOf(ch.body));
      }
      return m;
    }

    function planPathToLine(stmts, line, depth = 0) {
      if (depth > 40) return [];
      for (const st of stmts || []) {
        if (st.t === 'menu') {
          const choices = st.choices || [];
          for (let i = 0; i < choices.length; i++) {
            const lo = Number(choices[i].line) || 0;
            const hi = Math.max(lo, lastLineOf(choices[i].body));
            if (line >= lo && line <= hi) {
              return [{menuLine: Number(st.line) || 0, choice: i}, ...planPathToLine(choices[i].body, line, depth + 1)];
            }
          }
        } else if (st.t === 'if') {
          for (const br of st.branches || []) {
            const lo = Number(br.line) || 0;
            const hi = Math.max(lo, lastLineOf(br.body));
            if (line >= lo && line <= hi) return planPathToLine(br.body, line, depth + 1);
          }
        }
      }
      return [];
    }

    // Play from the top of `labelName` until the line `line` of its file is on screen.
    // Menus on the way take the branch that contains the line (otherwise one that does not
    // jump away); name inputs take their default. Returns {snap, reached, exact, reason}.
    function runToLine(labelName, line, opts = {}) {
      const target = labels[labelName];
      if (!target) return {snap: snapshot(), reached: false, exact: false, reason: 'missing_label'};
      const want = Math.max(0, Number(line) || 0);
      const file = target.file;
      const plan = planPathToLine(target.stmts, want).map(p => ({...p, used: false}));
      let snap = start(labelName, opts.keepVars !== false);
      const maxSteps = Math.max(1, Math.min(20000, Number(opts.maxSteps) || 5000));
      for (let steps = 0; steps < maxSteps; steps++) {
        const cur = current;
        if (!cur || cur.type === 'ended' || cur.type === 'error') {
          return {snap, reached: false, exact: false, reason: cur ? cur.type : 'empty'};
        }
        const here = lastLocation;
        if (here.label === labelName && here.file === file && (Number(here.line) || 0) >= want) {
          return {snap, reached: true, exact: (Number(here.line) || 0) === want, reason: ''};
        }
        if (here.label !== labelName && !callStack.length) {
          return {snap, reached: false, exact: false, reason: 'left_label'};
        }
        if (cur.type === 'menu') {
          const step = plan.find(p => !p.used && p.menuLine === Number(cur.line));
          let pick = -1;
          if (step) {
            step.used = true;
            pick = cur.choices.findIndex(c => c.idx === step.choice);
            if (pick < 0) return {snap, reached: false, exact: false, reason: 'choice_hidden'};
          } else {
            pick = cur.choices.findIndex(c => !(c.body || []).some(b => b.t === 'jump' || b.t === 'return' || b.t === 'quit'));
            if (pick < 0) pick = cur.choices.length ? 0 : -1;
          }
          if (pick < 0) return {snap, reached: false, exact: false, reason: 'no_choice'};
          snap = choose(pick);
        } else if (cur.type === 'input') {
          snap = submitInput(cur.value || '');
        } else {
          snap = next();
        }
      }
      return {snap, reached: false, exact: false, reason: 'step_limit'};
    }

    function quoteText() {
      const loc = lastLocation;
      const where = loc.file ? `${loc.file}:${loc.line || 1}` : '(位置不明)';
      const lbl = loc.label ? ` / ラベル: ${loc.label}` : '';
      const lines = [`Ren'Pyプレビュー中のシーン（${where}${lbl}）を修正したいです。`];
      if (current && current.type === 'say') {
        const who = current.speaker ? `${current.speaker}「${current.plain ?? current.text}」` : `「${current.plain ?? current.text}」`;
        lines.push(`対象台詞: ${who.slice(0, 140)}`);
      } else if (current && current.type === 'menu') {
        const opts = current.choices.map(c => c.text).join(' / ');
        lines.push(`対象選択肢: ${opts.slice(0, 140)}`);
      } else if (current && current.type === 'screen') {
        lines.push(`対象: Ren'Py の画面 ${current.name}${current.args ? `(${current.args.slice(0, 120)})` : ''}`);
      }
      lines.push('修正内容: ');
      return lines.join('\n');
    }

    return {start, next, choose, back, setVar, snapshot, quoteText, exportBookmark, resumeBookmark,
      submitInput, getPersistent, setPersistentVar, resetPersistent, runToLine};
  }

  // ---- Browser Modal UI Controller ----
  let deps = null;
  let workspace = '';
  let project = '';
  let lastSyncedProjectKey = '';
  let projects = [];
  let bundle = null;
  let engine = null;
  let lastSnap = null;
  let autoReloadTimer = null;
  let autoReadTimer = null;
  let skipTimer = null;
  let autoMode = false;
  let skipMode = false;
  let paused = true;
  let pauseResume = null;
  let stageActive = false;
  // 制作タブの「この章だけ再生」：章の場面（と、そこから call で呼ぶ場面）の外へ出たら一時停止する
  let chapterLimit = null;   // {title, labels: Set}
  let muted = false;
  const volumes = {bgm: 0.7, se: 0.85, voice: 1.0};
  let currentMusicPath = null;
  let musicAudio = null;
  let sfxAudio = null;
  let voiceAudio = null;
  let pendingAutoplayMusic = null;
  let musicSeq = 0;
  let sfxSeq = 0;
  let voiceSeq = 0;
  let previewTextLang = '';
  let previewVoiceLang = '';

  function previewI18n() {
    return (bundle && bundle.i18n && typeof bundle.i18n === 'object') ? bundle.i18n : null;
  }
  function previewActiveTl() {
    const i18n = previewI18n();
    const src = i18n?.config?.source_lang || 'ja';
    if (!i18n || !previewTextLang || previewTextLang === src) return null;
    return i18n.translations?.[previewTextLang] || null;
  }
  function prevTrSpeaker(whoId, spName) {
    const tl = previewActiveTl();
    if (!tl) return spName || '';
    if (whoId && tl.characters_by_id?.[whoId]) return tl.characters_by_id[whoId];
    if (spName && tl.characters_by_src?.[spName]) return tl.characters_by_src[spName];
    return spName || '';
  }
  function prevTrLine(text, loc) {
    const tl = previewActiveTl();
    if (!tl || !text) return text || '';
    if (loc && loc.file && loc.line) {
      const hit = tl.lines_by_loc?.[`${loc.file}:${loc.line}`];
      if (hit) return hit;
    }
    return tl.lines_by_src?.[text] || text;
  }
  function prevTrChoice(text) {
    const tl = previewActiveTl();
    if (!tl || !text) return text || '';
    return tl.choices_by_src?.[text] || text;
  }
  function prevTrCredit(text) {
    const tl = previewActiveTl();
    if (!tl || !text) return text || '';
    return tl.credits_by_src?.[text] || text;
  }
  function prevResolveVoicePath(rawPath) {
    const p = String(rawPath || '').trim();
    const i18n = previewI18n();
    const src = i18n?.config?.source_lang || 'ja';
    if (!p || !i18n || !previewVoiceLang || previewVoiceLang === src) return {path: p, fallback: ''};
    const vmap = i18n.voice_by_lang?.[previewVoiceLang];
    if (vmap && vmap[p.toLowerCase()]) return {path: vmap[p.toLowerCase()], fallback: ''};
    if (i18n.config?.voice_fallback === 'silent') return {path: '', fallback: 'silent'};
    return {path: p, fallback: 'source'};
  }
  function syncPreviewLangControls() {
    const i18n = previewI18n();
    const cfg = i18n?.config;
    const tSel = $('#advPrevTextLang');
    const vSel = $('#advPrevVoiceLang');
    if (!cfg) {
      previewTextLang = '';
      previewVoiceLang = '';
      tSel?.classList.add('hidden');
      vSel?.classList.add('hidden');
      return;
    }
    const src = cfg.source_lang || 'ja';
    const tLangs = Array.isArray(cfg.text_languages) ? cfg.text_languages : [src];
    const vLangs = Array.isArray(cfg.voice_languages) ? cfg.voice_languages : [src];
    if (!tLangs.includes(previewTextLang)) previewTextLang = src;
    if (!vLangs.includes(previewVoiceLang)) previewVoiceLang = cfg.default_voice_lang && vLangs.includes(cfg.default_voice_lang) ? cfg.default_voice_lang : src;
    if (tSel) {
      tSel.classList.toggle('hidden', tLangs.length <= 1);
      if (tLangs.length > 1) {
        tSel.replaceChildren();
        for (const c of tLangs) {
          const o = el('option', `🌐 ${i18n.lang_labels?.[c] || c}`);
          o.value = c;
          tSel.append(o);
        }
        tSel.value = previewTextLang;
      }
    }
    if (vSel) {
      vSel.classList.toggle('hidden', vLangs.length <= 1);
      if (vLangs.length > 1) {
        vSel.replaceChildren();
        for (const c of vLangs) {
          const o = el('option', `🔊 ${i18n.lang_labels?.[c] || c}`);
          o.value = c;
          vSel.append(o);
        }
        vSel.value = previewVoiceLang;
      }
    }
  }
  const activeFades = new Map();
  const fadingOut = new Set();
  const blobCache = new Map();
  let typewriterTimer = null;
  let typingDone = true;
  const STATE_STORAGE_KEY = 'lomulra-lenquira-adv-preview-v1';
  let previewState = {
    version: 1,
    last_key: '',
    prefs: {bgm: 0.7, se: 0.85, voice: 1.0, muted: false, auto_reload: true},
    recent: [],
  };
  let saveBookmarkTimer = null;
  let savePrefsTimer = null;
  let prefsApplied = false;

  const $ = s => document.querySelector(s);
  const el = (tag, text, cls) => {
    const n = document.createElement(tag);
    if (text !== undefined && text !== null) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };

  function clamp01(v) {
    return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  }

  function channelTargetVol(channel, trackVol = 1) {
    if (muted) return 0;
    const chVol = volumes[channel] ?? 1;
    return clamp01(chVol * (Number.isFinite(Number(trackVol)) ? Number(trackVol) : 1));
  }

  function cancelFade(audioEl) {
    if (!audioEl) return;
    const timer = activeFades.get(audioEl);
    if (timer !== undefined) {
      clearInterval(timer);
      activeFades.delete(audioEl);
    }
  }

  function fadeAudio(audioEl, fromVol, toVol, seconds, onDone) {
    cancelFade(audioEl);
    const startV = clamp01(fromVol);
    const endV = clamp01(toVol);
    const durMs = Math.max(0, (Number(seconds) || 0) * 1000);
    if (!audioEl) {
      if (onDone) onDone();
      return;
    }
    if (durMs <= 20 || Math.abs(endV - startV) < 0.001) {
      try { audioEl.volume = endV; } catch {}
      if (onDone) onDone();
      return;
    }
    try { audioEl.volume = startV; } catch {}
    const t0 = Date.now();
    const timer = setInterval(() => {
      const ratio = Math.min(1, (Date.now() - t0) / durMs);
      try { audioEl.volume = clamp01(startV + (endV - startV) * ratio); } catch {}
      if (ratio >= 1) {
        clearInterval(timer);
        activeFades.delete(audioEl);
        if (onDone) onDone();
      }
    }, 25);
    activeFades.set(audioEl, timer);
  }

  function fadeOutAndStop(audioEl, seconds) {
    if (!audioEl) return;
    if (pendingAutoplayMusic === audioEl) pendingAutoplayMusic = null;
    const fo = Number(seconds) || 0;
    const startV = typeof audioEl.volume === 'number' ? audioEl.volume : 0;
    if (fo <= 0.02 || audioEl.paused || startV <= 0.001) {
      cancelFade(audioEl);
      fadingOut.delete(audioEl);
      try { audioEl.pause(); audioEl.src = ''; } catch {}
      return;
    }
    fadingOut.add(audioEl);
    fadeAudio(audioEl, startV, 0, fo, () => {
      fadingOut.delete(audioEl);
      try { audioEl.pause(); audioEl.src = ''; } catch {}
    });
  }

  function unlockPendingAudio() {
    if (paused) return;
    if (!pendingAutoplayMusic || pendingAutoplayMusic !== musicAudio) {
      pendingAutoplayMusic = null;
      return;
    }
    const a = pendingAutoplayMusic;
    pendingAutoplayMusic = null;
    const fadeInSec = Number(a._pendingFadeIn || 0);
    a._pendingFadeIn = 0;
    const p = a.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (musicAudio !== a) return;
        const target = channelTargetVol('bgm', a._trackVol ?? 1);
        if (fadeInSec > 0.02) fadeAudio(a, 0, target, fadeInSec);
        else try { a.volume = target; } catch {}
      }).catch(() => {});
    }
  }

  let movieSeq = 0;
  let creditsAnim = null;
  let fadeOverlayAnim = null;
  let prevBgKey = '';
  let prevSpritesMap = new Map(); // tag -> {key, slot}

  function parseTransition(expr) {
    const raw = String(expr || '').trim();
    if (!raw || raw.toLowerCase() === 'none') {
      return {kind: 'none', duration: 0, outSec: 0, holdSec: 0, inSec: 0, color: '#000000'};
    }
    const mDis = /^Dissolve\(\s*([0-9]+(?:\.[0-9]+)?)\s*\)$/i.exec(raw);
    if (mDis) {
      const d = Math.max(0.05, Math.min(10, Number(mDis[1]) || 0.5));
      return {kind: 'dissolve', duration: d, outSec: 0, holdSec: 0, inSec: d, color: '#000000'};
    }
    const mFade = /^Fade\(\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)(?:\s*,\s*color\s*=\s*["'](#[0-9a-fA-F]{3,8})["'])?\s*\)$/i.exec(raw);
    if (mFade) {
      const outSec = Math.max(0.05, Math.min(8, Number(mFade[1]) || 0.5));
      const holdSec = Math.max(0, Math.min(4, Number(mFade[2]) || 0));
      const inSec = Math.max(0.05, Math.min(8, Number(mFade[3]) || 0.5));
      return {kind: 'fade', duration: outSec + holdSec + inSec, outSec, holdSec, inSec, color: mFade[4] || '#000000'};
    }
    const low = raw.toLowerCase();
    if (low.includes('vpunch')) return {kind: 'vpunch', duration: 0.32, outSec: 0, holdSec: 0, inSec: 0.32, color: '#000000'};
    if (low.includes('hpunch')) return {kind: 'hpunch', duration: 0.32, outSec: 0, holdSec: 0, inSec: 0.32, color: '#000000'};
    if (low.includes('moveinleft')) return {kind: 'moveinleft', duration: 0.45, outSec: 0, holdSec: 0, inSec: 0.45, color: '#000000'};
    if (low.includes('moveinright')) return {kind: 'moveinright', duration: 0.45, outSec: 0, holdSec: 0, inSec: 0.45, color: '#000000'};
    if (low.includes('fade')) return {kind: 'fade', duration: 0.9, outSec: 0.42, holdSec: 0.06, inSec: 0.42, color: '#000000'};
    return {kind: 'dissolve', duration: 0.45, outSec: 0, holdSec: 0, inSec: 0.45, color: '#000000'};
  }

  function stopMovie() {
    movieSeq += 1;
    const layer = $('#advPrevMovieLayer');
    const vid = $('#advPrevMovie');
    if (vid) {
      vid.onended = null;
      vid.onerror = null;
      try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch {}
    }
    if (layer) layer.classList.add('hidden');
  }

  function stopCredits() {
    if (creditsAnim) {
      try { creditsAnim.onfinish = null; creditsAnim.cancel(); } catch {}
      creditsAnim = null;
    }
    const layer = $('#advPrevCreditsLayer');
    if (layer) layer.classList.add('hidden');
  }

  let pendingFadeMidpoint = null;
  let pendingFadeComplete = null;
  let fadeSeq = 0;
  let bgSwapSeq = 0;

  function flushPendingFade({applyMidpoint = true, applyComplete = false} = {}) {
    fadeSeq += 1;
    if (fadeOverlayAnim) {
      try { fadeOverlayAnim.onfinish = null; fadeOverlayAnim.cancel(); } catch {}
      fadeOverlayAnim = null;
    }
    const midCb = pendingFadeMidpoint;
    const doneCb = pendingFadeComplete;
    pendingFadeMidpoint = null;
    pendingFadeComplete = null;
    if (applyMidpoint && midCb) {
      try { midCb(); } catch {}
    }
    const ov = $('#advPrevFadeOverlay');
    if (ov) {
      ov.classList.add('hidden');
      ov.style.opacity = '';
    }
    if (applyComplete && doneCb) {
      try { doneCb(); } catch {}
    }
  }

  function runFadeOverlay(trInfo, onMidpoint = null, {fadeInOnly = false, onComplete = null} = {}) {
    const ov = $('#advPrevFadeOverlay');
    flushPendingFade({applyMidpoint: false, applyComplete: false});
    if (!ov || typeof ov.animate !== 'function') {
      if (onMidpoint) { try { onMidpoint(); } catch {} }
      if (onComplete) { try { onComplete(); } catch {} }
      return;
    }
    const outMs = Math.max(60, Math.round((trInfo.outSec || 0.42) * 1000));
    const holdMs = Math.max(0, Math.round((trInfo.holdSec || 0.06) * 1000));
    const inMs = Math.max(60, Math.round((trInfo.inSec || 0.42) * 1000));
    ov.style.backgroundColor = trInfo.color || '#000000';
    ov.classList.remove('hidden');
    const mySeq = fadeSeq;
    pendingFadeComplete = onComplete || null;

    const runPhase2 = () => {
      if (fadeSeq !== mySeq) return;
      const holdInMs = Math.max(60, holdMs + inMs);
      const holdOff = Math.min(0.92, Math.max(0, holdMs / holdInMs));
      const kfs = holdOff > 0.01
        ? [{opacity: 1, offset: 0}, {opacity: 1, offset: holdOff}, {opacity: 0, offset: 1}]
        : [{opacity: 1}, {opacity: 0}];
      fadeOverlayAnim = ov.animate(kfs, {duration: holdInMs, easing: 'ease-out', fill: 'forwards'});
      fadeOverlayAnim.onfinish = () => {
        if (fadeSeq !== mySeq) return;
        ov.classList.add('hidden');
        ov.style.opacity = '';
        fadeOverlayAnim = null;
        const doneCb = pendingFadeComplete;
        pendingFadeComplete = null;
        if (doneCb) { try { doneCb(); } catch {} }
      };
    };

    if (fadeInOnly) {
      if (onMidpoint) { try { onMidpoint(); } catch {} }
      runPhase2();
      return;
    }

    pendingFadeMidpoint = onMidpoint || null;
    fadeOverlayAnim = ov.animate(
      [{opacity: 0}, {opacity: 1}],
      {duration: outMs, easing: 'ease-in', fill: 'forwards'},
    );
    fadeOverlayAnim.onfinish = () => {
      if (fadeSeq !== mySeq) return;
      const cb = pendingFadeMidpoint;
      pendingFadeMidpoint = null;
      if (cb) { try { cb(); } catch {} }
      runPhase2();
    };
  }

  function syncLiveVolumes(changedChannel = null) {
    const pairs = [
      ['bgm', musicAudio],
      ['se', sfxAudio],
      ['voice', voiceAudio],
    ];
    for (const [ch, audioEl] of pairs) {
      if (!audioEl) continue;
      if (changedChannel && changedChannel !== ch) continue;
      cancelFade(audioEl);
      try { audioEl.volume = channelTargetVol(ch, audioEl._trackVol ?? 1); } catch {}
    }
    if (!changedChannel || changedChannel === 'bgm') {
      const vid = $('#advPrevMovie');
      if (vid) {
        try { vid.volume = channelTargetVol('bgm', 1); vid.muted = Boolean(muted); } catch {}
      }
    }
    if (muted) {
      for (const a of fadingOut) {
        try { a.volume = 0; } catch {}
      }
    }
  }

  let statusAutoHideTimer = null;

  function clearBlobCache() {
    const vid = $('#advPrevMovie');
    const inUse = new Set(
      [musicAudio?.src, sfxAudio?.src, voiceAudio?.src, vid?.src].filter(Boolean)
    );
    for (const sel of ['#advPrevBg', '#advPrevSprites']) {
      const root = $(sel);
      for (const img of (root?.querySelectorAll ? root.querySelectorAll('img') : [])) {
        if (img?.src) inUse.add(img.src);
      }
    }
    for (const url of blobCache.values()) {
      if (inUse.has(url)) continue;
      try { URL.revokeObjectURL(url); } catch {}
    }
    blobCache.clear();
  }

  function stopTimers({keepPaused = false} = {}) {
    clearInterval(autoReloadTimer); autoReloadTimer = null;
    clearTimeout(autoReadTimer); autoReadTimer = null;
    clearInterval(skipTimer); skipTimer = null;
    stopTyping();
    clearTimeout(noticeTimer); noticeTimer = null;
    clearTimeout(statusAutoHideTimer); statusAutoHideTimer = null;
    autoMode = false;
    skipMode = false;
    paused = Boolean(keepPaused);
    if (paused) stageActive = false;
    pauseResume = null;
    updateModeButtons();
  }

  function resetStageTransitionState() {
    flushPendingFade({applyMidpoint: false});
    bgSwapSeq += 1;
    prevBgKey = '';
    prevSpritesMap = new Map();
  }

  function stopTransientAudio() {
    sfxSeq += 1;
    voiceSeq += 1;
    if (sfxAudio) {
      const oldSfx = sfxAudio;
      sfxAudio = null;
      fadeOutAndStop(oldSfx, 0);
    }
    if (voiceAudio) {
      const oldVoice = voiceAudio;
      voiceAudio = null;
      fadeOutAndStop(oldVoice, 0);
    }
  }

  function stopAudio() {
    stopMovie();
    stopCredits();
    resetStageTransitionState();
    window.AdvBlocks?.stopAudition?.();
    musicSeq += 1;
    sfxSeq += 1;
    voiceSeq += 1;
    for (const timer of activeFades.values()) clearInterval(timer);
    activeFades.clear();
    const all = new Set([musicAudio, sfxAudio, voiceAudio, ...fadingOut]);
    for (const a of all) {
      if (a) { try { a.pause(); a.src = ''; } catch {} }
    }
    fadingOut.clear();
    musicAudio = sfxAudio = voiceAudio = pendingAutoplayMusic = null;
    currentMusicPath = null;
  }

  // ---- 本物の Ren'Py で開く（設計書 RENPY_NATIVE_TRY.md）。このPCの Ren'Py SDK で、プレビューの今の場所から開く ----
  const TRY_POLL_MS = 1500;
  let tryState = {id: '', running: false, phase: ''};
  let tryPollTimer = null;

  function updateNativeButton() {
    const btn = $('#advPrevNative');
    if (!btn) return;
    btn.textContent = tryState.running ? "■ 本物の Ren'Py を閉じる" : "🐍 本物の Ren'Py で開く";
    btn.setAttribute('aria-pressed', tryState.running ? 'true' : 'false');
  }

  function tryFinishedText(st) {
    const ex = st.exit || {};
    if (ex.reason === 'error') return {text: `本物の Ren'Py を開けませんでした：${ex.error || '理由がわかりません。'}`, error: true};
    if (ex.error) return {text: `本物の Ren'Py でエラーがありました：\n${ex.error}`, error: true};
    if (ex.returned != null && st.target?.screen) {
      return {text: `画面「${st.target.screen}」が閉じたので、本物の Ren'Py を閉じました（戻った値：${ex.returned}）。`, error: false, keep: true};
    }
    if (ex.reason === 'stopped') return {text: "本物の Ren'Py を閉じました。", error: false};
    if (ex.rc && ex.rc !== 0) {
      return {text: `本物の Ren'Py が止まりました（終了コード ${ex.rc}）。${ex.log ? `\n${ex.log}` : ''}`, error: true};
    }
    return {text: "本物の Ren'Py を閉じました。", error: false};
  }

  function applyTryStatus(st, {announce = true} = {}) {
    if (!st || (tryState.id && st.id && st.id !== tryState.id)) return;
    const wasPhase = tryState.phase;
    tryState = {id: st.id || tryState.id, running: Boolean(st.running), phase: st.phase || ''};
    updateNativeButton();
    if (!tryState.running) {
      clearInterval(tryPollTimer);
      tryPollTimer = null;
      if (announce && st.exit && wasPhase && wasPhase !== 'done') {
        const r = tryFinishedText(st);
        setStatus(r.text, r.error, {persist: Boolean(r.error || r.keep)});
      }
      return;
    }
    if (announce && st.phase !== wasPhase) {
      if (st.phase === 'installing') {
        setStatus("このPCに Ren'Py SDK を入れています（初めの1回だけ・数分かかります）。入れ終わると本物の Ren'Py が開きます。", false, {persist: true});
      } else if (st.phase === 'running') {
        setStatus("本物の Ren'Py を別の窓で開いています（作品を写して準備するので、少しかかります）。閉じるときは、ゲームの窓を閉じるか「■ 本物の Ren'Py を閉じる」を押してください（窓が見えないときは、タスクバーを見てください）。", false, {persist: true});
      }
    }
  }

  async function pollTry() {
    try {
      applyTryStatus(await deps.api('/api/renpy/try/status', {}));
    } catch {
      // 一時的に読めないだけなら次で読み直す
    }
  }

  function startTryPoll() {
    clearInterval(tryPollTimer);
    tryPollTimer = setInterval(pollTry, TRY_POLL_MS);
  }

  async function syncTryStatus() {
    try {
      const st = await deps.api('/api/renpy/try/status', {});
      if (st && st.running) {
        tryState = {id: st.id, running: true, phase: st.phase || ''};
        updateNativeButton();
        startTryPoll();
      }
    } catch {
      // 状態を読めなくても、プレビューはそのまま使える
    }
  }

  async function openNativeTry({file = '', line = 0, screen = '', args = ''} = {}) {
    if (!workspace || !bundle) {
      setStatus('先に作品を開いてください。', true);
      return;
    }
    const loc = file ? {file, line} : (lastSnap?.location || {});
    if (!screen && !loc.file) {
      setStatus('今の場所（ファイルと行）がわかりません。台詞か場面まで進めてから押してください。', true);
      return;
    }
    const body = {
      workspace: bundle.workspace || workspace,
      project: bundle.project !== undefined ? bundle.project : project,
      vars: lastSnap?.vars && typeof lastSnap.vars === 'object' ? lastSnap.vars : {},
    };
    if (screen) {
      body.screen = screen;
      body.args = args || '';
    } else {
      body.file = loc.file;
      body.line = Number(loc.line) || 1;
    }
    const where = screen ? `画面「${screen}」` : `${loc.file}:${Number(loc.line) || 1}`;
    setStatus(`本物の Ren'Py を開いています（${where}）…`, false, {persist: true});
    try {
      const res = await deps.api('/api/renpy/try/start', body);
      tryState = {id: res.id || '', running: true, phase: 'starting'};
      updateNativeButton();
      const passed = (res.vars_passed || []).length;
      const first = res.sdk_ready ? '' : "初めは Ren'Py SDK を入れるので数分かかります。";
      setStatus(`本物の Ren'Py を開いています（${where}${passed ? `・変数 ${passed} 個を渡しました` : ''}）。${first}${res.notice ? `\n${res.notice}` : ''}`, false, {persist: true});
      startTryPoll();
    } catch (err) {
      setStatus(String(err?.message || err), true, {persist: true});
    }
  }

  async function stopNativeTry() {
    try {
      await deps.api('/api/renpy/try/stop', {});
      await pollTry();
    } catch (err) {
      setStatus(String(err?.message || err), true);
    }
  }

  function renderTryScreens() {
    const sel = $('#advPrevTryScreen');
    const hint = $('#advPrevTryScreenHint');
    const openBtn = $('#advPrevTryScreenOpen');
    const editBtn = $('#advPrevTryScreenEdit');
    if (!sel) return;
    const list = Array.isArray(bundle?.screens) ? bundle.screens : [];
    const keep = sel.value;
    sel.replaceChildren();
    if (!list.length) {
      sel.append(el('option', '作品に画面（screen）がありません'));
      sel.disabled = true;
      if (openBtn) openBtn.disabled = true;
      if (editBtn) editBtn.disabled = true;
      if (hint) hint.textContent = '';
      return;
    }
    sel.disabled = false;
    if (openBtn) openBtn.disabled = false;
    if (editBtn) editBtn.disabled = false;
    for (const sc of list) {
      const opt = el('option', `${sc.name}${sc.params ? `(${sc.params})` : ''}${sc.std ? '（標準）' : ''}`);
      opt.value = sc.name;
      sel.append(opt);
    }
    if (list.some(sc => sc.name === keep)) sel.value = keep;
    updateTryScreenHint();
  }

  function updateTryScreenHint() {
    const sel = $('#advPrevTryScreen');
    const hint = $('#advPrevTryScreenHint');
    const sc = (bundle?.screens || []).find(x => x.name === sel?.value);
    if (!hint) return;
    hint.textContent = sc
      ? `${sc.file}:${sc.line}${sc.params ? `　引数：(${sc.params})。引数は Python の式で書きます（例：where="港"）。` : ''}　今のプレビューの変数（default のもの）も渡します。`
      : '';
  }

  function setStatus(msg, isError = false, {persist = false} = {}) {
    const bar = $('#advPrevNotice');
    clearTimeout(statusAutoHideTimer);
    statusAutoHideTimer = null;
    if (!bar) return;
    if (!msg) {
      bar.textContent = '';
      if (typeof bar.replaceChildren === 'function') bar.replaceChildren();
      bar.classList.add('hidden');
      bar.classList.remove('error', 'is-info', 'is-closable');
      return;
    }
    if (typeof bar.replaceChildren === 'function') {
      bar.textContent = '';
      const span = el('span', msg, 'notice-msg');
      const closeBtn = el('button', '×', 'notice-close');
      closeBtn.type = 'button';
      closeBtn.setAttribute?.('aria-label', '閉じる');
      closeBtn.title = '閉じる';
      closeBtn.addEventListener?.('click', ev => { ev?.stopPropagation?.(); setStatus(''); });
      bar.replaceChildren(span, closeBtn);
      if (!bar.textContent) bar.textContent = msg;
    } else {
      bar.textContent = msg;
    }
    bar.classList.add('is-closable');
    bar.classList.remove('hidden');
    bar.classList.toggle('error', Boolean(isError));
    bar.classList.toggle('is-info', !isError);
    if (!isError && !persist) {
      statusAutoHideTimer = setTimeout(() => { setStatus(''); }, 4500);
      statusAutoHideTimer?.unref?.();
    }
  }

  function getCachedAssetBlobUrl(relPath) {
    if (!relPath) return null;
    const key = `${bundle?.revision || ''}:${relPath}`;
    return blobCache.get(key) || null;
  }

  async function fetchAssetBlobUrl(relPath, {fresh = false} = {}) {
    if (!relPath) return null;
    const key = `${bundle?.revision || ''}:${relPath}`;
    if (!fresh && blobCache.has(key)) return blobCache.get(key);
    if (fresh && blobCache.has(key)) {
      try { URL.revokeObjectURL(blobCache.get(key)); } catch {}
      blobCache.delete(key);
    }
    const params = new URLSearchParams({workspace, project, path: relPath});
    const res = await fetch('/api/renpy/preview/asset?' + params.toString(), {
      headers: {'X-App-Token': window.APP_TOKEN || ''},
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    blobCache.set(key, url);
    return url;
  }

  async function fetchVoiceTestBlobUrl(payload) {
    const res = await fetch('/api/renpy/voice/test', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-App-Token': window.APP_TOKEN || '',
      },
      body: JSON.stringify(payload || {}),
      cache: 'no-store',
    });
    if (!res.ok) {
      let msg = `音声試聴に失敗しました (HTTP ${res.status})`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  }

  function collectAtlAnims() {
    const anims = [];
    for (const sel of ['#advPrevBg', '#advPrevSprites']) {
      const root = $(sel);
      if (!root) continue;
      for (const elNode of [root, ...(root.querySelectorAll ? root.querySelectorAll('*') : [])]) {
        for (const a of elNode._advAnims || []) anims.push(a);
      }
    }
    return anims;
  }

  function ensurePauseResume() {
    if (!pauseResume) {
      pauseResume = {music: false, voice: false, sfx: false, movie: false, credits: false, typing: false, atl: []};
    }
    return pauseResume;
  }

  function setPaused(nextPaused, {resumeMedia = true} = {}) {
    const want = Boolean(nextPaused);
    if (want === paused) {
      updateModeButtons();
      return;
    }
    const vid = $('#advPrevMovie');
    if (want) {
      if (pendingFadeMidpoint || pendingFadeComplete) {
        flushPendingFade({applyMidpoint: true, applyComplete: true});
      }
      const snap = {
        music: Boolean(musicAudio && !musicAudio.paused && !musicAudio.ended),
        voice: Boolean(voiceAudio && !voiceAudio.paused && !voiceAudio.ended),
        sfx: Boolean(sfxAudio && !sfxAudio.paused && !sfxAudio.ended),
        movie: Boolean(vid && !vid.paused && !vid.ended),
        credits: Boolean(creditsAnim && creditsAnim.playState === 'running'),
        typing: Boolean(!typingDone && typeJob && !typeJob.waitingClick),
        atl: [],
      };
      clearTimeout(autoReadTimer); autoReadTimer = null;
      if (skipMode) { clearInterval(skipTimer); skipTimer = null; skipMode = false; }
      clearInterval(typewriterTimer); typewriterTimer = null;
      clearTimeout(typePauseTimer); typePauseTimer = null;
      if (snap.music) { try { musicAudio.pause(); } catch {} }
      if (snap.voice) { try { voiceAudio.pause(); } catch {} }
      if (snap.sfx) { try { sfxAudio.pause(); } catch {} }
      if (snap.movie) { try { vid.pause(); } catch {} }
      if (snap.credits) { try { creditsAnim.pause(); } catch {} }
      for (const a of collectAtlAnims()) {
        if (a && a.playState === 'running') {
          try { a.pause(); snap.atl.push(a); } catch {}
        }
      }
      pauseResume = snap;
      paused = true;
      updateModeButtons();
      return;
    }
    const snap = pauseResume || {};
    pauseResume = null;
    paused = false;
    updateModeButtons();
    if (!resumeMedia) return;
    const isMovie = lastSnap?.current?.type === 'movie';
    const wantBgm = !isMovie ? (lastSnap?.music?.path || null) : null;
    const needBgmLoad = Boolean(wantBgm && (!musicAudio || musicAudio.error || currentMusicPath !== wantBgm));
    const needSfxLoad = Boolean(lastSnap?.sound?.path && !lastSnap.sound.stop && !sfxAudio);
    const needVoiceLoad = Boolean(lastSnap?.voice?.path && !lastSnap.voice.stop && !voiceAudio && !snap.voice);
    if (wantBgm && musicAudio && !musicAudio.error && currentMusicPath === wantBgm) {
      if (pendingAutoplayMusic === musicAudio) pendingAutoplayMusic = null;
      cancelFade(musicAudio);
      try { musicAudio.volume = channelTargetVol('bgm', musicAudio._trackVol ?? 1); } catch {}
      if (snap.music || musicAudio.paused) {
        try {
          const pr = musicAudio.play();
          if (pr && typeof pr.catch === 'function') {
            pr.catch(() => { if (musicAudio) pendingAutoplayMusic = musicAudio; });
          }
        } catch {}
      }
    } else if (!isMovie && snap.music && musicAudio) {
      if (pendingAutoplayMusic === musicAudio) pendingAutoplayMusic = null;
      cancelFade(musicAudio);
      try { musicAudio.volume = channelTargetVol('bgm', musicAudio._trackVol ?? 1); } catch {}
      try { const pr = musicAudio.play(); if (pr && typeof pr.catch === 'function') pr.catch(() => {}); } catch {}
    }
    if (snap.voice && voiceAudio) {
      cancelFade(voiceAudio);
      try { voiceAudio.volume = channelTargetVol('voice', voiceAudio._trackVol ?? 1); } catch {}
      try { const pr = voiceAudio.play(); if (pr && typeof pr.catch === 'function') pr.catch(() => {}); } catch {}
    }
    if (sfxAudio && (snap.sfx || (lastSnap?.sound?.path && sfxAudio.paused && !sfxAudio.ended))) {
      cancelFade(sfxAudio);
      try { sfxAudio.volume = channelTargetVol('se', sfxAudio._trackVol ?? 1); } catch {}
      try { const pr = sfxAudio.play(); if (pr && typeof pr.catch === 'function') pr.catch(() => {}); } catch {}
    }
    if (lastSnap && (needBgmLoad || needSfxLoad || needVoiceLoad) && (!lastSnap.current || lastSnap.current.type !== 'movie')) {
      applyAudio(lastSnap, {sameStep: false, skipVoice: Boolean(snap.voice && voiceAudio)});
    }
    if (snap.movie && vid && !vid.ended) {
      try {
        const pr = vid.play();
        if (pr && typeof pr.catch === 'function') {
          pr.catch(() => { if (!paused && !vid.ended) { vid.muted = true; vid.play().catch(() => {}); } });
        }
      } catch {}
    }
    if (snap.credits && creditsAnim) { try { creditsAnim.play(); } catch {} }
    for (const a of snap.atl || []) {
      try { if (a.playState === 'paused') a.play(); } catch {}
    }
    if (snap.typing && typeJob && !typingDone && !typeJob.waitingClick) {
      runTyping(typeJob);
    } else if (autoMode && stageActive && typingDone && lastSnap?.current?.type === 'say') {
      scheduleAutoRead();
    }
  }

  function updateModeButtons() {
    const autoBtn = $('#advPrevAuto');
    const skipBtn = $('#advPrevSkip');
    const pauseBtn = $('#advPrevPause');
    const badge = $('#advPrevPausedBadge');
    if (autoBtn) autoBtn.classList.toggle('active', autoMode);
    if (skipBtn) skipBtn.classList.toggle('active', skipMode);
    if (pauseBtn) {
      pauseBtn.classList.toggle('active', paused);
      pauseBtn.setAttribute?.('aria-pressed', String(paused));
      pauseBtn.textContent = paused ? '▶ 再生を再開' : '⏸ 再生を一時停止';
    }
    if (badge) badge.classList.toggle('hidden', !paused);
  }

  function scheduleAutoRead() {
    clearTimeout(autoReadTimer);
    autoReadTimer = null;
    if (paused || !autoMode || !stageActive || !engine || lastSnap?.current?.type !== 'say' || lastSnap.current.noWait) return;
    if (voiceAudio && !voiceAudio.paused && !voiceAudio.ended) {
      const a = voiceAudio;
      const done = () => {
        if (!autoMode || !engine || voiceAudio !== a) return;
        clearTimeout(autoReadTimer);
        autoReadTimer = setTimeout(() => {
          if (autoMode && !paused && stageActive && engine) renderStage(engine.next());
        }, 650);
      };
      a.addEventListener?.('ended', done, {once: true});
      a.addEventListener?.('error', done, {once: true});
      // Safety ceiling in case browser audio stalls
      autoReadTimer = setTimeout(() => {
        if (autoMode && !paused && stageActive && engine) renderStage(engine.next());
      }, 30000);
      return;
    }
    autoReadTimer = setTimeout(() => {
      if (autoMode && !paused && stageActive && engine) renderStage(engine.next());
    }, AUTO_READ_MS);
  }

  function resolveUrlNowOrLater(relPath, onReady) {
    const cached = getCachedAssetBlobUrl(relPath);
    if (cached) {
      onReady(cached);
      return;
    }
    fetchAssetBlobUrl(relPath).then(url => {
      if (url) onReady(url);
    });
  }

  function applyAudio(snap, {sameStep = false, skipVoice = false, voiceOnly = false} = {}) {
    const wantMusic = snap.music && snap.music.path ? snap.music.path : null;
    const bgmTrackVol = snap.music?.volume ?? 1;

    // While paused (e.g. initial code-review mode), do not play audio or poison currentMusicPath.
    // Pre-warm the blob cache silently so clicking "▶ 再生を再開" can start playback synchronously.
    if (paused) {
      if (!voiceOnly && musicAudio && wantMusic !== currentMusicPath) {
        const oldMusic = musicAudio;
        musicAudio = null;
        currentMusicPath = null;
        fadeOutAndStop(oldMusic, 0);
      }
      if (!sameStep) stopTransientAudio();
      if (!voiceOnly && wantMusic) fetchAssetBlobUrl(wantMusic).catch(() => {});
      if (!voiceOnly && snap.sound && !snap.sound.stop && snap.sound.path) fetchAssetBlobUrl(snap.sound.path).catch(() => {});
      if (snap.voice && !snap.voice.stop && snap.voice.path) fetchAssetBlobUrl(snap.voice.path).catch(() => {});
      return;
    }

    // BGM
    if (!voiceOnly) {
      if (wantMusic !== currentMusicPath || (wantMusic && (!musicAudio || musicAudio.error))) {
        const seq = ++musicSeq;
        const fadeOutSec = Number(snap.musicFadeout || snap.music?.fadeout || 0);
        if (musicAudio) {
          const oldMusic = musicAudio;
          musicAudio = null;
          fadeOutAndStop(oldMusic, fadeOutSec);
        }
        currentMusicPath = wantMusic;
        if (wantMusic) {
          const fadeInSec = Number(snap.music?.fadein || 0);
          const loop = Boolean(snap.music?.loop ?? true);
          resolveUrlNowOrLater(wantMusic, url => {
            if (paused || seq !== musicSeq || currentMusicPath !== wantMusic) return;
            const a = new Audio(url);
            a.loop = loop;
            a._trackVol = bgmTrackVol;
            const target = channelTargetVol('bgm', bgmTrackVol);
            a.volume = fadeInSec > 0.02 ? 0 : target;
            musicAudio = a;
            const p = a.play();
            if (p && typeof p.then === 'function') {
              p.then(() => {
                if (musicAudio !== a || paused) return;
                const liveTarget = channelTargetVol('bgm', bgmTrackVol);
                if (fadeInSec > 0.02) fadeAudio(a, 0, liveTarget, fadeInSec);
                else try { a.volume = liveTarget; } catch {}
              }).catch(() => {
                if (musicAudio === a) {
                  a._pendingFadeIn = fadeInSec;
                  pendingAutoplayMusic = a;
                }
              });
            } else if (fadeInSec > 0.02) {
              fadeAudio(a, 0, target, fadeInSec);
            }
          });
        }
      } else if (musicAudio) {
        musicAudio._trackVol = bgmTrackVol;
        if (!activeFades.has(musicAudio)) {
          try { musicAudio.volume = channelTargetVol('bgm', bgmTrackVol); } catch {}
        }
        if (musicAudio.paused && !pendingAutoplayMusic && !fadingOut.has(musicAudio)) {
          const p = musicAudio.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        }
      }

      // SE
      if (snap.sound && !sameStep) {
        const seq = ++sfxSeq;
        const seFadeOut = Number(snap.sound.fadeout || 0);
        if (sfxAudio) {
          const oldSfx = sfxAudio;
          sfxAudio = null;
          fadeOutAndStop(oldSfx, seFadeOut);
        }
        if (!snap.sound.stop && snap.sound.path) {
          const seTrackVol = snap.sound.volume ?? 1;
          const seFadeIn = Number(snap.sound.fadein || 0);
          const seLoop = Boolean(snap.sound.loop);
          resolveUrlNowOrLater(snap.sound.path, url => {
            if (paused || seq !== sfxSeq) return;
            const a = new Audio(url);
            a.loop = seLoop;
            a._trackVol = seTrackVol;
            const target = channelTargetVol('se', seTrackVol);
            a.volume = seFadeIn > 0.02 ? 0 : target;
            sfxAudio = a;
            const pr = a.play();
            if (pr && typeof pr.catch === 'function') pr.catch(() => {});
            if (seFadeIn > 0.02) fadeAudio(a, 0, target, seFadeIn);
          });
        }
      }
    }

    // Voice (Ren'Py default: advancing to any new step stops previous voice even if new step has no voice)
    if (!sameStep && skipVoice) {
      ++voiceSeq;
      if (voiceAudio) {
        const oldVoice = voiceAudio;
        voiceAudio = null;
        fadeOutAndStop(oldVoice, Number(snap.voice?.fadeout || 0));
      }
      if (snap.voice && !snap.voice.stop && snap.voice.path) {
        fetchAssetBlobUrl(snap.voice.path).catch(() => {});
      }
    } else if (!sameStep && !skipVoice) {
      const seq = ++voiceSeq;
      const voiceFadeOut = Number(snap.voice?.fadeout || 0);
      if (voiceAudio) {
        const oldVoice = voiceAudio;
        voiceAudio = null;
        fadeOutAndStop(oldVoice, voiceFadeOut);
      }
      if (snap.voice && !snap.voice.stop && snap.voice.path) {
        const rv = prevResolveVoicePath(snap.voice.path);
        if (rv.fallback === 'silent') {
          showNotice(`音声（${previewVoiceLang}）未収録のため無音設定でスキップしました: ${snap.voice.path}`, false);
        } else if (rv.path) {
          if (rv.fallback === 'source') {
            showNotice(`音声（${previewVoiceLang}）未収録のため原語音声で再生しています: ${snap.voice.path}`, false);
          }
          const voiceTrackVol = snap.voice.volume ?? 1;
          const voiceFadeIn = Number(snap.voice.fadein || 0);
          resolveUrlNowOrLater(rv.path, url => {
            if (paused || seq !== voiceSeq) return;
            const a = new Audio(url);
            a._trackVol = voiceTrackVol;
            const target = channelTargetVol('voice', voiceTrackVol);
            a.volume = voiceFadeIn > 0.02 ? 0 : target;
            voiceAudio = a;
            const p = a.play();
            if (voiceFadeIn > 0.02) fadeAudio(a, 0, target, voiceFadeIn);
            if (p && typeof p.then === 'function') {
              p.then(() => {
                if (voiceAudio === a && autoMode && stageActive && typingDone) scheduleAutoRead();
              }).catch(() => {
                if (voiceAudio === a && autoMode && stageActive && typingDone) scheduleAutoRead();
              });
            } else if (autoMode && stageActive && typingDone) {
              scheduleAutoRead();
            }
          });
        }
      }
    }
  }

  function renderRichText(container, segments, charLimit = Infinity) {
    container.replaceChildren();
    let remaining = charLimit;
    for (const seg of segments) {
      if (remaining <= 0) break;
      const chunk = seg.text.slice(0, remaining);
      remaining -= chunk.length;
      if (!seg.bold && !seg.italic && !seg.color) {
        container.append(document.createTextNode(chunk));
      } else {
        const span = document.createElement('span');
        span.textContent = chunk;
        if (seg.bold) span.classList.add('adv-bold');
        if (seg.italic) span.classList.add('adv-italic');
        if (seg.color) span.style.color = seg.color;
        container.append(span);
      }
    }
  }

  // ---- ATL / layeredimage DOM helpers ----
  function cancelAnims(node) {
    if (!node) return;
    for (const a of node._advAnims || []) { try { a.cancel(); } catch {} }
    node._advAnims = [];
    for (const child of node.querySelectorAll ? node.querySelectorAll('.adv-atl-inner') : []) {
      for (const a of child._advAnims || []) { try { a.cancel(); } catch {} }
      child._advAnims = [];
    }
  }

  function applyCss(node, css) {
    for (const [k, v] of Object.entries(css)) node.style[k] = v;
  }

  function runAtlTimeline(node, tl, mode) {
    const W = Number(bundle?.screen_width) || 1280;
    const H = Number(bundle?.screen_height) || 720;
    const toFrames = part => part.frames.map(f => ({
      offset: part.duration > 0 ? Math.min(1, f.t / part.duration) : 0,
      easing: f.easing || 'linear',
      ...atlStateToCss(f.state, mode, W, H),
    }));
    node._advAnims = node._advAnims || [];
    const startLoop = () => {
      if (!tl.loop || typeof node.animate !== 'function') return;
      node._advAnims.push(node.animate(toFrames(tl.loop), {duration: tl.loop.duration * 1000, iterations: Infinity, fill: 'both'}));
    };
    const idleState = (tl.loop && tl.loop.frames[0]?.state?.alpha !== 0) ? tl.loop.frames[0].state : tl.prefix.end;
    applyCss(node, atlStateToCss(idleState, mode, W, H));
    if (paused) return;
    if (tl.prefix.duration > 0 && typeof node.animate === 'function') {
      const a = node.animate(toFrames(tl.prefix), {duration: tl.prefix.duration * 1000, fill: 'forwards'});
      node._advAnims.push(a);
      if (tl.loop) a.onfinish = startLoop;
    } else {
      startLoop();
    }
  }

  // Applies the merged base state and the first animated transform; returns the remaining timelines.
  function applyAtlChain(node, atList, inlineAtl, mode) {
    const W = Number(bundle?.screen_width) || 1280;
    const H = Number(bundle?.screen_height) || 720;
    const chain = resolveAtlChain(atList, inlineAtl, bundle?.transforms || {}, W, H);
    const first = chain.animated[0];
    const anchorState = first ? first.prefix.end : chain.base;
    node.style.transformOrigin = `${(Number(anchorState.xanchor) || 0) * 100}% ${(Number(anchorState.yanchor) || 0) * 100}%`;
    applyCss(node, atlStateToCss(chain.base, mode, W, H));
    if (first) runAtlTimeline(node, first, mode);
    return chain.animated.slice(1);
  }

  function spriteVisualKey(sp) {
    const a = sp.asset || {};
    if (a.type === 'layered') return `L|${(a.layers || []).map(l => l.path || l.color || ('?' + l.spec)).join('+')}`;
    return `${sp.spec}|${a.path || a.color || ''}`;
  }

  function decodeBlobUrl(url) {
    if (!url || typeof Image !== 'function') return url;
    try {
      const pre = new Image();
      pre.src = url;
      if (typeof pre.decode === 'function') {
        return pre.decode().then(() => url, () => url);
      }
    } catch {}
    return url;
  }

  function buildSpriteVisual(sp) {
    const asset = sp.asset;
    if (asset && asset.type === 'layered') {
      const parts = (asset.layers || []).filter(l => l.type === 'file' || l.type === 'solid');
      const missing = (asset.layers || []).filter(l => l.type === 'missing').map(l => l.spec);
      if (!parts.length) {
        return el('div', `立ち絵未配置\n${sp.spec}${missing.length ? `\n（${missing.join(', ')}）` : ''}`, 'adv-missing-sprite');
      }
      const wrap = el('div', undefined, 'adv-layered');
      const pending = [];
      parts.forEach((layer, i) => {
        if (layer.type === 'solid') {
          const sw = el('div', i === 0 ? sp.spec : '', i === 0 ? 'adv-missing-sprite' : 'adv-layer-solid');
          sw.style.backgroundColor = layer.color;
          wrap.append(sw);
          return;
        }
        const img = document.createElement('img');
        img.alt = sp.spec;
        img.className = i === 0 ? 'adv-sprite-img' : 'adv-sprite-img adv-layer-img';
        wrap.append(img);
        const cached = getCachedAssetBlobUrl(layer.path);
        if (cached) {
          img.src = cached;
        } else {
          pending.push(fetchAssetBlobUrl(layer.path).then(decodeBlobUrl).then(url => { if (url) img.src = url; }));
        }
      });
      if (missing.length) wrap.title = `未配置のパーツ: ${missing.join(', ')}`;
      if (pending.length) wrap._advReadyPromise = Promise.all(pending);
      return wrap;
    }
    if (asset && asset.type === 'file') {
      const img = document.createElement('img');
      img.alt = sp.spec;
      img.className = 'adv-sprite-img';
      const cached = getCachedAssetBlobUrl(asset.path);
      if (cached) {
        img.src = cached;
      } else {
        img._advReadyPromise = fetchAssetBlobUrl(asset.path).then(decodeBlobUrl).then(url => { if (url) img.src = url; });
      }
      return img;
    }
    if (asset && asset.type === 'solid') {
      const swatch = el('div', sp.spec, 'adv-missing-sprite');
      swatch.style.backgroundColor = asset.color;
      return swatch;
    }
    return el('div', `立ち絵未配置\n${sp.spec}`, 'adv-missing-sprite');
  }

  // ---- Typewriter with Ren'Py timing tags ({w}, {p}, {nw}, {fast}, {cps}) ----
  let typeJob = null;
  let typePauseTimer = null;

  function stopTyping() {
    clearInterval(typewriterTimer);
    typewriterTimer = null;
    clearTimeout(typePauseTimer);
    typePauseTimer = null;
    typeJob = null;
  }

  function typeLimit(job) {
    const w = job.waits[job.waitIdx];
    return w ? Math.min(w.at, job.total) : job.total;
  }

  function scrollNvlBottom() {
    const nl = $('#advPrevNvl');
    if (nl && !nl.classList.contains('hidden')) nl.scrollTop = nl.scrollHeight;
  }

  function showNextHint(on) {
    $('#advPrevNextHint')?.classList.toggle('hidden', !on);
    $('#advPrevNvl')?.querySelector?.('.adv-nvl-hint')?.classList.toggle('hidden', !on);
  }

  function startTyping(target, cur) {
    stopTyping();
    const total = (cur.plain ?? cur.text ?? '').length;
    const baseRate = Math.max(1, Math.ceil(total / 35));
    const rates = [];
    for (const seg of cur.segments || []) {
      const r = (seg.instant || seg.cps === Infinity) ? Infinity : (seg.cps ? seg.cps * 0.018 : (seg.cpsMult ? baseRate * seg.cpsMult : baseRate));
      for (let i = 0; i < seg.text.length; i++) rates.push(r);
    }
    const job = {cur, target, total, rates, shown: Math.min(cur.fastAt || 0, total), acc: 0,
      waits: (cur.waits || []).filter(w => w.at >= (cur.fastAt || 0)), waitIdx: 0, waitingClick: false};
    typeJob = job;
    showNextHint(false);
    if (paused || skipMode || (total <= 2 && !job.waits.length)) {
      finishTyping(job);
      return;
    }
    typingDone = false;
    renderRichText(target, cur.segments, job.shown);
    scrollNvlBottom();
    runTyping(job);
  }

  function advanceInstant(job, limit) {
    let moved = false;
    while (job.shown < limit && job.rates[job.shown] === Infinity) {
      job.shown += 1;
      moved = true;
    }
    if (moved) {
      job.acc = 0;
      renderRichText(job.target, job.cur.segments, job.shown);
      scrollNvlBottom();
    }
  }

  function runTyping(job) {
    if (typeJob !== job) return;
    clearInterval(typewriterTimer);
    const limit0 = typeLimit(job);
    advanceInstant(job, limit0);
    if (job.shown >= limit0) { reachTypeLimit(job); return; }
    const tick = () => {
      if (typeJob !== job) { clearInterval(typewriterTimer); return; }
      const limit = typeLimit(job);
      const r = job.rates[Math.min(job.shown, job.rates.length - 1)] || 1;
      if (r === Infinity) {
        advanceInstant(job, limit);
      } else {
        job.acc += r;
        while (job.acc >= 1 && job.shown < limit) {
          job.shown += 1;
          job.acc -= 1;
          if (job.shown < limit && job.rates[job.shown] === Infinity) {
            advanceInstant(job, limit);
            break;
          }
        }
        renderRichText(job.target, job.cur.segments, job.shown);
        scrollNvlBottom();
      }
      if (job.shown >= limit) {
        clearInterval(typewriterTimer);
        typewriterTimer = null;
        reachTypeLimit(job);
      }
    };
    typewriterTimer = setInterval(tick, 18);
  }

  function reachTypeLimit(job) {
    const w = job.waits[job.waitIdx];
    if (!w || w.at >= job.total && w.seconds === null) { finishTyping(job); return; }
    job.waitIdx += 1;
    if (w.seconds !== null) {
      typePauseTimer = setTimeout(() => runTyping(job), skipMode ? 0 : w.seconds * 1000);
      return;
    }
    job.waitingClick = true;
    showNextHint(true);
    scrollNvlBottom();
    if (autoMode) typePauseTimer = setTimeout(() => resumeTyping(job), 900);
  }

  function resumeTyping(job) {
    if (typeJob !== job || !job.waitingClick) return;
    job.waitingClick = false;
    showNextHint(false);
    clearTimeout(typePauseTimer);
    runTyping(job);
  }

  // A click shows the text up to the next {w} (timed waits are skipped), or the whole line.
  function revealToNextStop(job) {
    clearInterval(typewriterTimer);
    clearTimeout(typePauseTimer);
    for (;;) {
      job.shown = typeLimit(job);
      const w = job.waits[job.waitIdx];
      if (w && w.seconds !== null) { job.waitIdx += 1; continue; }
      break;
    }
    renderRichText(job.target, job.cur.segments, job.shown);
    scrollNvlBottom();
    reachTypeLimit(job);
  }

  function finishTyping(job) {
    clearInterval(typewriterTimer);
    typewriterTimer = null;
    typingDone = true;
    renderRichText(job.target, job.cur.segments, Infinity);
    scrollNvlBottom();
    if (job.cur.noWait) {
      showNextHint(false);
      if (!paused && !skipMode) {
        typePauseTimer = setTimeout(() => {
          if (!paused && engine && lastSnap?.current === job.cur) renderStage(engine.next());
        }, 60);
      }
      return;
    }
    showNextHint(true);
    scrollNvlBottom();
    if (!paused && autoMode) scheduleAutoRead();
  }

  let noticeTimer = null;
  function showNotices(list) {
    const box = $('#advPrevToast');
    if (!box || !list.length) return;
    box.textContent = list.join('\n');
    box.classList.remove('hidden');
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => box.classList.add('hidden'), 2800);
  }

  function submitNameInput() {
    if (!engine || lastSnap?.current?.type !== 'input') return;
    const field = $('#advPrevInputField');
    renderStage(engine.submitInput(field ? field.value : ''));
  }

  function renderStage(snap, opts = {}) {
    lastSnap = snap;
    const leftLabel = snap?.location?.label;
    if (chapterLimit && leftLabel && !chapterLimit.labels.has(leftLabel) && opts.fromBack) {
      chapterLimit = null;      // 「戻る」で章の前へ戻ったときは止めず、章だけの再生をやめる
    } else if (chapterLimit && leftLabel && !chapterLimit.labels.has(leftLabel)) {
      const lim = chapterLimit;
      chapterLimit = null;
      // 次の章の最初で止める（描き終えてから。音や文字送りも止まる）
      setTimeout(() => {
        setPaused(true);
        setStatus(`「${lim.title}」の終わりまで再生しました（次の場面 ${leftLabel} で止めています）。「▶ 再生を再開」で続きも再生できます。`, false, {persist: true});
      }, 0);
    }
    clearTimeout(autoReadTimer);
    stopTyping();
    typingDone = true;

    const stage = $('#advPrevStage');
    const bgLayer = $('#advPrevBg');
    const spriteLayer = $('#advPrevSprites');
    const menuLayer = $('#advPrevMenu');
    const box = $('#advPrevTextBox');
    const whoEl = $('#advPrevSpeaker');
    const textEl = $('#advPrevDialogue');
    const nextHint = $('#advPrevNextHint');
    if (!stage || !bgLayer || !spriteLayer || !menuLayer || !box) return;

    // Pixel-art crisp nearest-neighbor rendering
    stage.classList.toggle('adv-pixel-art', Boolean(bundle?.pixel_art));

    // Transition animation (supports Dissolve(t), Fade(out, hold, in, color), vpunch, hpunch, moveinleft/right)
    const trInfo = parseTransition(snap.transition);
    const durMs = Math.max(120, Math.round((trInfo.duration || 0.45) * 1000));
    stage.classList.remove('adv-tr-fade', 'adv-tr-dissolve', 'adv-tr-vpunch', 'adv-tr-hpunch');
    if (trInfo.kind === 'vpunch' || trInfo.kind === 'hpunch') {
      void stage.offsetWidth;
      stage.classList.add(trInfo.kind === 'vpunch' ? 'adv-tr-vpunch' : 'adv-tr-hpunch');
    }

    // Background (true two-phase Fade overlay or smooth Dissolve crossfade). An unchanged background
    // keeps its node so a running ATL (slow zoom, pan) is not restarted by every click.
    if (pendingFadeMidpoint || pendingFadeComplete) flushPendingFade({applyMidpoint: true, applyComplete: false});
    const bgAtlSig = snap.bg && (snap.bg.atl || (snap.bg.at && snap.bg.at.length)) ? `|${(snap.bg.at || []).join(',')}|${JSON.stringify(snap.bg.atl || null)}` : '';
    const nextBgKey = snap.bg ? `${snap.bg.type}:${snap.bg.path || snap.bg.color || snap.bg.spec || ''}${bgAtlSig}` : '';
    const prevBgKeyBefore = prevBgKey;
    const bgChanged = nextBgKey !== prevBgKey;
    prevBgKey = nextBgKey;

    const applyBgAndSprites = ({fadeManaged = false} = {}) => {
      const effTrKind = fadeManaged ? 'none' : trInfo.kind;
      if (bgChanged) {
        const myBgSeq = ++bgSwapSeq;
        if (snap.bg && snap.bg.type === 'file') {
          const wantSpec = snap.bg.path;
          const mountBg = url => {
            if (!url || bgSwapSeq !== myBgSeq) return;
            const prevBgNodes = (!paused && effTrKind === 'dissolve')
              ? [...bgLayer.children].filter(n => !n.classList.contains('adv-bg-exiting'))
              : [];
            if (!prevBgNodes.length) {
              for (const oldN of [...bgLayer.children]) { cancelAnims(oldN); oldN.remove(); }
            } else {
              for (const oldN of [...bgLayer.children]) {
                if (!prevBgNodes.includes(oldN)) { cancelAnims(oldN); oldN.remove(); }
              }
              for (const oldN of prevBgNodes) oldN.classList.add('adv-bg-exiting');
            }
            bgLayer.style.backgroundColor = '#0b0e14';
            const img = document.createElement('img');
            img.alt = snap.bg.spec || '';
            img.className = 'adv-bg-img';
            img.src = url;
            let bgRoot = img;
            if (bgAtlSig) {
              const outer = el('div', undefined, 'adv-bg-atl');
              bgLayer.append(outer);
              const extra = applyAtlChain(outer, snap.bg.at, snap.bg.atl, 'bg');
              let holder = outer;
              for (const tl of extra) {
                const inner = el('div', undefined, 'adv-atl-inner adv-bg-atl-inner');
                holder.append(inner);
                runAtlTimeline(inner, tl, 'inner');
                holder = inner;
              }
              holder.append(img);
              bgRoot = outer;
            } else {
              bgLayer.append(img);
            }
            if (prevBgNodes.length && typeof bgRoot.animate === 'function') {
              const a = bgRoot.animate([{opacity: 0}, {opacity: 1}], {duration: durMs, easing: 'ease-out'});
              a.onfinish = () => {
                for (const oldN of prevBgNodes) { try { cancelAnims(oldN); oldN.remove(); } catch {} }
              };
            } else {
              for (const oldN of prevBgNodes) { try { cancelAnims(oldN); oldN.remove(); } catch {} }
            }
          };
          const cachedBg = getCachedAssetBlobUrl(wantSpec);
          if (cachedBg) {
            mountBg(cachedBg);
          } else {
            fetchAssetBlobUrl(wantSpec).then(decodeBlobUrl).then(mountBg);
          }
        } else {
          for (const oldN of [...bgLayer.children]) { cancelAnims(oldN); oldN.remove(); }
          bgLayer.style.backgroundColor = '#0b0e14';
          if (snap.bg) {
            if (snap.bg.type === 'solid') {
              bgLayer.style.backgroundColor = snap.bg.color || '#000000';
            } else {
              bgLayer.append(el('div', `背景未配置: ${snap.bg.spec}`, 'adv-missing-bg'));
            }
          }
        }
      }

      // Sprites: a sprite whose placement (position / transforms) is unchanged keeps its node, so ATL
      // loops keep running; only its picture is swapped when the expression changes.
      const nextSprites = snap.sprites || [];
      const nextTags = new Set(nextSprites.map(s => s.tag || s.spec));
      for (const [tag, prevInfo] of prevSpritesMap.entries()) {
        if (nextTags.has(tag) || !prevInfo?.slot) continue;
        const ghost = prevInfo.slot;
        if (!paused && (effTrKind === 'dissolve' || effTrKind === 'fade') && typeof ghost.animate === 'function' && ghost.isConnected) {
          ghost.classList.add('adv-sprite-exiting');
          const target = ghost.firstElementChild || ghost;
          const a = target.animate([{opacity: 1}, {opacity: 0}], {duration: durMs, easing: 'ease-out', fill: 'forwards'});
          a.onfinish = () => { try { cancelAnims(ghost); ghost.remove(); } catch {} };
        } else {
          cancelAnims(ghost);
          ghost.remove();
        }
      }
      const nextSpritesMap = new Map();
      const orderedSlots = [];
      for (const sp of nextSprites) {
        const tag = sp.tag || sp.spec;
        const visualKey = spriteVisualKey(sp);
        const placeKey = sp.atlMode ? `atl|${(sp.at || []).join(',')}|${JSON.stringify(sp.atl || null)}` : `pos|${LEGACY_POSITIONS.includes(sp.pos) ? sp.pos : 'center'}`;
        const prevInfo = prevSpritesMap.get(tag);
        let slot = prevInfo && prevInfo.placeKey === placeKey && prevInfo.slot?.isConnected ? prevInfo.slot : null;
        const isEntering = !slot || prevInfo.visualKey !== visualKey;
        if (!slot) {
          if (prevInfo?.slot) { cancelAnims(prevInfo.slot); prevInfo.slot.remove(); }
          slot = el('div', undefined, 'adv-sprite-slot');
          if (sp.atlMode) {
            slot.classList.add('adv-atl');
          } else {
            slot.classList.add(`adv-pos-${LEGACY_POSITIONS.includes(sp.pos) ? sp.pos : 'center'}`);
          }
        }
        if (isEntering) {
          let holder = slot;
          if (slot === prevInfo?.slot) {
            // Kept slot: swap only the picture; the ATL wrappers (and their running loops) stay.
            // Never remove the previous sprite before the new image is loaded/decoded — otherwise
            // same-character expression switches blink out to blank for one or more frames.
            while (holder.firstElementChild && holder.firstElementChild.classList.contains('adv-atl-inner')) holder = holder.firstElementChild;
            for (const xf of [...holder.children]) {
              if (xf.classList.contains('adv-sprite-crossfade')) { cancelAnims(xf); xf.remove(); }
            }
            const swapSeq = (holder._advSwapSeq = (holder._advSwapSeq || 0) + 1);
            const oldImg = sp.asset && sp.asset.type === 'file'
              ? [...holder.children].find(c => c.tagName === 'IMG' && c.classList.contains('adv-sprite-img') && !c.classList.contains('adv-sprite-crossfade'))
              : null;
            if (oldImg) {
              const commitSingle = url => {
                if (!url || holder._advSwapSeq !== swapSeq || !oldImg.isConnected) return;
                if (!paused && (effTrKind === 'dissolve' || effTrKind === 'fade') && typeof oldImg.animate === 'function') {
                  const overlay = document.createElement('img');
                  overlay.alt = sp.spec;
                  overlay.className = 'adv-sprite-img adv-sprite-crossfade';
                  overlay.src = url;
                  holder.append(overlay);
                  const anim = overlay.animate([{opacity: 0}, {opacity: 1}], {duration: durMs, easing: 'ease-out', fill: 'forwards'});
                  anim.onfinish = () => {
                    try {
                      if (holder._advSwapSeq === swapSeq && oldImg.isConnected) {
                        oldImg.src = url;
                        oldImg.alt = sp.spec;
                      }
                    } finally {
                      try { cancelAnims(overlay); overlay.remove(); } catch {}
                    }
                  };
                } else {
                  oldImg.src = url;
                  oldImg.alt = sp.spec;
                  if (!paused && effTrKind === 'moveinleft' && typeof oldImg.animate === 'function') {
                    oldImg.animate([{opacity: 0, transform: 'translateX(-48px)'}, {opacity: 1, transform: 'translateX(0)'}], {duration: durMs, easing: 'ease-out'});
                  } else if (!paused && effTrKind === 'moveinright' && typeof oldImg.animate === 'function') {
                    oldImg.animate([{opacity: 0, transform: 'translateX(48px)'}, {opacity: 1, transform: 'translateX(0)'}], {duration: durMs, easing: 'ease-out'});
                  }
                }
              };
              const cachedUrl = getCachedAssetBlobUrl(sp.asset.path);
              if (cachedUrl) {
                commitSingle(cachedUrl);
              } else {
                fetchAssetBlobUrl(sp.asset.path).then(decodeBlobUrl).then(commitSingle);
              }
            } else {
              const visual = buildSpriteVisual(sp);
              const commitGeneral = () => {
                if (holder._advSwapSeq !== swapSeq || !holder.isConnected) return;
                for (const old of [...holder.children]) {
                  if (!old.classList.contains('adv-atl-inner')) old.remove();
                }
                holder.append(visual);
                if (!paused && effTrKind === 'moveinleft' && typeof visual.animate === 'function') {
                  visual.animate([{opacity: 0, transform: 'translateX(-48px)'}, {opacity: 1, transform: 'translateX(0)'}], {duration: durMs, easing: 'ease-out'});
                } else if (!paused && effTrKind === 'moveinright' && typeof visual.animate === 'function') {
                  visual.animate([{opacity: 0, transform: 'translateX(48px)'}, {opacity: 1, transform: 'translateX(0)'}], {duration: durMs, easing: 'ease-out'});
                }
              };
              if (visual._advReadyPromise) {
                visual._advReadyPromise.then(commitGeneral);
              } else {
                commitGeneral();
              }
            }
          } else {
            const visual = buildSpriteVisual(sp);
            if (sp.atlMode) {
              const extra = applyAtlChain(slot, sp.at, sp.atl, 'sprite');
              for (const tl of extra) {
                const inner = el('div', undefined, 'adv-atl-inner');
                holder.append(inner);
                runAtlTimeline(inner, tl, 'inner');
                holder = inner;
              }
            }
            holder.append(visual);
            if (!paused && effTrKind === 'moveinleft' && typeof visual.animate === 'function') {
              visual.animate([{opacity: 0, transform: 'translateX(-48px)'}, {opacity: 1, transform: 'translateX(0)'}], {duration: durMs, easing: 'ease-out'});
            } else if (!paused && effTrKind === 'moveinright' && typeof visual.animate === 'function') {
              visual.animate([{opacity: 0, transform: 'translateX(48px)'}, {opacity: 1, transform: 'translateX(0)'}], {duration: durMs, easing: 'ease-out'});
            } else if (!paused && (effTrKind === 'dissolve' || effTrKind === 'fade') && typeof visual.animate === 'function') {
              visual.animate([{opacity: 0}, {opacity: 1}], {duration: durMs, easing: 'ease-out'});
            }
          }
        }
        orderedSlots.push(slot);
        nextSpritesMap.set(tag, {placeKey, visualKey, slot});
      }
      const keepSlots = new Set(orderedSlots);
      for (const child of [...spriteLayer.children]) {
        if (!keepSlots.has(child) && !child.classList.contains('adv-sprite-exiting')) { cancelAnims(child); child.remove(); }
      }
      const liveOrder = [...spriteLayer.children].filter(c => keepSlots.has(c));
      if (liveOrder.length !== orderedSlots.length || liveOrder.some((c, i) => c !== orderedSlots[i])) {
        for (const slot of orderedSlots) spriteLayer.append(slot);
      }
      prevSpritesMap = nextSpritesMap;
    };

    const cur = snap.current;
    const nvlLayer = $('#advPrevNvl');
    const inputLayer = $('#advPrevInput');
    const useFadeDefer = Boolean(
      bgChanged && trInfo.kind === 'fade' && !paused && !skipMode
      && (!cur || !['movie', 'credits'].includes(cur.type))
    );

    const screensBadge = $('#advPrevScreensBadge');
    if (screensBadge) {
      const shown = Array.isArray(snap.screens) ? snap.screens : [];
      screensBadge.textContent = shown.length ? `Ren'Py の画面 ${shown.map(n => `「${n}」`).join('')}（プレビューでは出ません）` : '';
      screensBadge.classList.toggle('hidden', !shown.length);
    }

    const revealForeground = ({fromFade = false} = {}) => {
      if (fromFade && lastSnap !== snap) return;

      // Choice Menu
      menuLayer.replaceChildren();
      menuLayer.classList.add('hidden');
      if (cur && cur.type === 'menu') {
        menuLayer.classList.remove('hidden');
        if (skipMode) { clearInterval(skipTimer); skipTimer = null; skipMode = false; updateModeButtons(); }
        if (autoMode) { clearTimeout(autoReadTimer); autoMode = false; updateModeButtons(); }
        cur.choices.forEach((ch, idx) => {
          const btn = el('button', `${idx + 1}. ${prevTrChoice(ch.text)}`, 'adv-choice-btn');
          btn.type = 'button';
          btn.onclick = ev => { ev.stopPropagation(); if (paused) return; renderStage(engine.choose(idx)); };
          menuLayer.append(btn);
        });
        if (!cur.choices.length) {
          menuLayer.append(el('div', '条件を満たす選択肢がありません（変数パネルでフラグを変更して確認できます）', 'adv-choice-empty'));
        }
      } else if (cur && cur.type === 'screen') {
        // 止まる所の案内：Ren'Py の画面はプレビューでは動かせない。本物の Ren'Py で開くか、飛ばして続ける
        menuLayer.classList.remove('hidden');
        if (skipMode) { clearInterval(skipTimer); skipTimer = null; skipMode = false; updateModeButtons(); }
        if (autoMode) { clearTimeout(autoReadTimer); autoMode = false; updateModeButtons(); }
        const card = el('div', '', 'adv-screen-card');
        card.append(el('div', `ここは Ren'Py の画面「${cur.name}」です（プレビューでは動かせません）`, 'adv-screen-card-title'));
        card.append(el('div', `${cur.file}:${cur.line}${cur.args ? `　引数：${cur.args}` : ''}`, 'adv-screen-card-where'));
        menuLayer.append(card);
        const openBtn = el('button', "▶ 本物の Ren'Py で開く（この画面から）", 'adv-choice-btn');
        openBtn.type = 'button';
        openBtn.onclick = ev => { ev.stopPropagation(); openNativeTry({file: cur.file, line: cur.line}); };
        const skipBtn = el('button', '飛ばして続ける', 'adv-choice-btn');
        skipBtn.type = 'button';
        skipBtn.onclick = ev => { ev.stopPropagation(); if (paused) return; renderStage(engine.next()); };
        menuLayer.append(openBtn, skipBtn);
      }

      // Dialogue box / NVL page / name input
      const isNvlSay = Boolean(cur && cur.type === 'say' && cur.nvl);
      const nvlOn = isNvlSay || Boolean(snap.nvl?.visible && cur && cur.type !== 'say');
      let nvlTarget = null;
      if (nvlLayer) {
        nvlLayer.replaceChildren();
        nvlLayer.classList.toggle('hidden', !nvlOn);
        if (nvlOn) {
          const addRow = (line, withHint = false) => {
            const row = el('div', undefined, 'adv-nvl-line');
            const spDisp = prevTrSpeaker(line.who, line.speaker);
            if (spDisp) {
              const who = el('strong', spDisp, 'adv-nvl-speaker');
              if (line.color) who.style.color = line.color;
              row.append(who);
            }
            const body = el('span', undefined, 'adv-nvl-text');
            row.append(body);
            if (withHint) {
              row.append(el('span', '▼', 'adv-nvl-hint hidden'));
            }
            nvlLayer.append(row);
            return body;
          };
          for (const line of snap.nvl?.lines || []) {
            const trNvl = line.text ? prevTrLine(line.text, line) : '';
            const segs = (trNvl && trNvl !== line.text) ? parseRichSegments(trNvl) : (line.segments || []);
            renderRichText(addRow(line), segs, Infinity);
          }
          if (isNvlSay) nvlTarget = addRow(cur, true);
          scrollNvlBottom();
        }
      }
      if (inputLayer) {
        inputLayer.classList.toggle('hidden', !(cur && cur.type === 'input'));
        if (cur && cur.type === 'input') {
          if (skipMode) { clearInterval(skipTimer); skipTimer = null; skipMode = false; updateModeButtons(); }
          if (autoMode) { clearTimeout(autoReadTimer); autoMode = false; updateModeButtons(); }
          const promptEl = $('#advPrevInputPrompt');
          const field = $('#advPrevInputField');
          if (promptEl) promptEl.textContent = cur.prompt || '入力してください';
          if (field) {
            field.value = cur.value || '';
            if (cur.length > 0) field.maxLength = cur.length; else field.removeAttribute('maxlength');
            setTimeout(() => { try { field.focus(); field.select(); } catch {} }, 0);
          }
        }
      }
      if (!opts.sameStep) showNotices(snap.notices || []);

      box.classList.toggle('hidden', (Boolean(snap.windowHidden) && cur?.type !== 'say') || isNvlSay
        || (nvlOn && !['say', 'ended', 'error'].includes(cur?.type) && !(cur?.type === 'menu' && cur.caption)) || cur?.type === 'input' || cur?.type === 'screen');
      whoEl.textContent = '';
      whoEl.classList.add('hidden');
      whoEl.style.color = '';
      textEl.replaceChildren();
      nextHint.classList.add('hidden');

      if (cur && cur.type === 'say') {
        const spDisp = prevTrSpeaker(cur.who, cur.speaker);
        if (spDisp && !isNvlSay) {
          whoEl.textContent = spDisp;
          whoEl.classList.remove('hidden');
          if (cur.color) whoEl.style.color = cur.color;
        }
        const trTxt = prevTrLine(cur.text || '', snap.location);
        let curDisp = cur;
        if (trTxt && trTxt !== (cur.text || '')) {
          const interp = interpolateText(trTxt, snap.vars || {}, snap.persistent || {});
          const timed = parseTextTiming(interp);
          curDisp = {...cur, text: interp, plain: timed.plain, segments: timed.segments, waits: timed.waits, fastAt: timed.fastAt, noWait: timed.noWait};
        }
        startTyping(isNvlSay && nvlTarget ? nvlTarget : textEl, curDisp);
      } else if (cur && cur.type === 'menu' && cur.caption) {
        const capSp = prevTrSpeaker(cur.caption.who, cur.caption.speaker);
        if (capSp) {
          whoEl.textContent = capSp;
          whoEl.classList.remove('hidden');
          if (cur.caption.color) whoEl.style.color = cur.caption.color;
        }
        const capTr = prevTrChoice(cur.caption.text || '');
        const capSegs = (capTr && capTr !== (cur.caption.text || '')) ? parseRichSegments(capTr) : cur.caption.segments;
        renderRichText(textEl, capSegs, Infinity);
      } else if (cur && cur.type === 'pause') {
        textEl.textContent = cur.seconds ? `（待機 ${cur.seconds} 秒 — クリックで進む）` : '（一時停止 — クリックで進む）';
        nextHint.classList.remove('hidden');
      } else if (cur && cur.type === 'movie') {
        if (skipMode) { clearInterval(skipTimer); skipTimer = null; skipMode = false; updateModeButtons(); }
        if (autoMode) { clearTimeout(autoReadTimer); autoMode = false; updateModeButtons(); }
        stopTransientAudio();
        if (!cur.path) {
          stopMovie();
          whoEl.textContent = 'MOVIE';
          whoEl.classList.remove('hidden');
          textEl.textContent = `（動画未配置: ${cur.requested || ''} — クリックで次へ）`;
          nextHint.classList.remove('hidden');
        } else {
          const layer = $('#advPrevMovieLayer');
          const vid = $('#advPrevMovie');
          if (layer && vid) {
            const seq = ++movieSeq;
            if (musicAudio) { try { musicAudio.pause(); } catch {} }
            layer.classList.remove('hidden');
            fetchAssetBlobUrl(cur.path).then(url => {
              if (seq !== movieSeq) return;
              if (!url) {
                stopMovie();
                setStatus(`動画の読み込みに失敗しました: ${cur.requested || cur.path}`, true);
                return;
              }
              vid.src = url;
              vid.volume = channelTargetVol('bgm', 1);
              vid.muted = Boolean(muted);
              vid.onended = () => {
                if (seq !== movieSeq) return;
                stopMovie();
                if (engine) renderStage(engine.next());
              };
              vid.onerror = () => {
                if (seq !== movieSeq) return;
                stopMovie();
                setStatus(`動画の再生に失敗しました: ${cur.requested || cur.path}`, true);
              };
              if (paused) {
                ensurePauseResume().movie = true;
                return;
              }
              vid.play().catch(() => {
                // If browser autoplay policy blocks unmuted video, retry muted so the user sees the OP immediately
                if (seq !== movieSeq) return;
                vid.muted = true;
                vid.play().catch(() => {});
              });
            });
          }
        }
      } else if (cur && cur.type === 'credits') {
        if (skipMode) { clearInterval(skipTimer); skipTimer = null; skipMode = false; updateModeButtons(); }
        if (autoMode) { clearTimeout(autoReadTimer); autoMode = false; updateModeButtons(); }
        stopCredits();
        const layer = $('#advPrevCreditsLayer');
        const bgEl = $('#advPrevCreditsBg');
        const track = $('#advPrevCreditsTrack');
        if (layer && track) {
          layer.classList.remove('hidden');
          if (bgEl) {
            bgEl.replaceChildren();
            bgEl.style.backgroundColor = '';
            if (cur.bg && cur.bg.type === 'file' && cur.bg.path) {
              const img = document.createElement('img');
              img.className = 'adv-bg-img';
              img.alt = cur.bgSpec || '';
              bgEl.append(img);
              fetchAssetBlobUrl(cur.bg.path).then(url => { if (url && img.isConnected) img.src = url; });
            } else if (cur.bg && cur.bg.type === 'solid') {
              bgEl.style.backgroundColor = cur.bg.color || '#05080f';
            }
          }
          track.replaceChildren();
          if (cur.title) track.append(el('div', prevTrCredit(cur.title), 'adv-credits-title'));
          for (const ln of cur.lines || []) {
            track.append(el('div', ln ? prevTrCredit(ln) : '\u00A0', ln ? 'adv-credits-line' : 'adv-credits-gap'));
          }
          const ms = Math.max(2000, Math.round((Number(cur.duration) || 18) * 1000));
          const vpH = (track.parentElement && track.parentElement.clientHeight) ? track.parentElement.clientHeight : 420;
          if (typeof track.animate === 'function') {
            creditsAnim = track.animate([
              {transform: `translateY(${vpH}px)`},
              {transform: 'translateY(-100%)'},
            ], {duration: ms, easing: 'linear', fill: 'forwards'});
            creditsAnim.onfinish = () => {
              if (!creditsAnim) return;
              stopCredits();
              if (engine) renderStage(engine.next());
            };
            if (paused) {
              try { creditsAnim.pause(); } catch {}
              ensurePauseResume().credits = true;
            }
          }
        }
      } else if (cur && cur.type === 'ended') {
        if (skipMode) { clearInterval(skipTimer); skipTimer = null; skipMode = false; updateModeButtons(); }
        if (autoMode) { clearTimeout(autoReadTimer); autoMode = false; updateModeButtons(); }
        whoEl.textContent = cur.quit ? 'QUIT' : 'END';
        whoEl.classList.remove('hidden');
        textEl.textContent = cur.quit
          ? 'ゲーム終了命令（$ renpy.quit()）に到達しました。実機（.exe）ではアプリを終了し、ブラウザ版では終了画面を表示します。'
          : 'このルートは終了しました。「最初から」または上部のラベル選択から別ルートを確認できます。';
      } else if (cur && cur.type === 'error') {
        whoEl.textContent = '停止';
        whoEl.classList.remove('hidden');
        textEl.textContent = cur.message || 'プレビューが停止しました。';
      }

      if (fromFade && (!cur || cur.type !== 'movie')) {
        applyAudio(snap, {...opts, voiceOnly: true});
      }
      if (!paused && cur && cur.type === 'say' && typingDone && autoMode && !skipMode) {
        scheduleAutoRead();
      }
    };

    if (!cur || cur.type !== 'movie') {
      stopMovie();
    }
    if (!cur || cur.type !== 'credits') {
      stopCredits();
    }

    if (useFadeDefer) {
      // Hide previous dialogue/menu/NVL during the black fade-out/fade-in and reveal once the new scene is visible
      box.classList.add('hidden');
      menuLayer.replaceChildren();
      menuLayer.classList.add('hidden');
      if (nvlLayer) nvlLayer.classList.add('hidden');
      if (inputLayer) inputLayer.classList.add('hidden');
      whoEl.textContent = '';
      whoEl.classList.add('hidden');
      textEl.replaceChildren();
      nextHint.classList.add('hidden');
      if (snap.bg && snap.bg.type === 'file' && !getCachedAssetBlobUrl(snap.bg.path)) {
        fetchAssetBlobUrl(snap.bg.path).then(decodeBlobUrl);
      }
      if (!cur || cur.type !== 'movie') applyAudio(snap, {...opts, skipVoice: true});
      runFadeOverlay(
        trInfo,
        () => applyBgAndSprites({fadeManaged: true}),
        {fadeInOnly: !prevBgKeyBefore, onComplete: () => revealForeground({fromFade: true})},
      );
    } else {
      applyBgAndSprites({fadeManaged: false});
      revealForeground({fromFade: false});
      if (!cur || cur.type !== 'movie') applyAudio(snap, opts);
    }

    // Back / Next button states
    const backBtn = $('#advPrevBack');
    const nextBtn = $('#advPrevNext');
    if (backBtn) backBtn.disabled = !snap.canBack;
    if (nextBtn) nextBtn.disabled = !cur || cur.type === 'menu' || cur.type === 'ended' || cur.type === 'error' || cur.type === 'screen';

    // Sync label select
    const lblSel = $('#advPrevLabel');
    if (lblSel && snap.location.label && [...lblSel.options].some(o => o.value === snap.location.label)) {
      lblSel.value = snap.location.label;
    }

    if (paused) {
      const resume = ensurePauseResume();
      const kept = (resume.atl || []).filter(a => a && a.playState === 'paused');
      for (const a of collectAtlAnims()) {
        if (a && a.playState === 'running') {
          try { a.pause(); kept.push(a); } catch {}
        }
      }
      resume.atl = kept;
    }
    renderDebug(snap);
    scheduleSaveBookmark();
  }

  function varEditorRow(label, v, onSet) {
    const row = el('div', undefined, 'adv-var-row');
    row.append(el('code', label, 'adv-var-name'));
    const inp = document.createElement('input');
    if (typeof v === 'boolean') {
      inp.type = 'checkbox';
      inp.checked = v;
      inp.onchange = () => onSet(inp.checked);
    } else if (typeof v === 'number') {
      inp.type = 'number';
      inp.className = 'adv-var-input';
      inp.value = String(v);
      inp.onchange = () => {
        const num = Number(inp.value);
        if (Number.isFinite(num)) onSet(num);
      };
    } else {
      inp.type = 'text';
      inp.className = 'adv-var-input';
      inp.value = v === null || v === undefined ? '' : String(v);
      inp.onchange = () => onSet(inp.value);
    }
    row.append(inp);
    return row;
  }

  function renderDebug(snap) {
    const locBadge = $('#advPrevLoc');
    const loc = snap.location || {};
    const locText = loc.file ? `${loc.file}:${loc.line || 1}${loc.label ? ` (${loc.label})` : ''}` : '—';
    if (locBadge) locBadge.textContent = locText;
    const lineGenBtn = $('#advPrevLineVoiceGen');
    const lineDelBtn = $('#advPrevLineVoiceDel');
    const isSayLine = Boolean(snap.current?.type === 'say' && loc.file && Number(loc.line) > 0);
    if (lineGenBtn) lineGenBtn.disabled = !isSayLine;
    if (lineDelBtn) lineDelBtn.disabled = !(isSayLine && snap.voice?.path);

    // Source view covering the current label or user-selected file (scrollable, auto-centered)
    const srcBox = $('#advPrevSource');
    if (srcBox && !srcEdit) {
      srcBox.classList.remove('hidden');
      srcBox.replaceChildren();
      const viewFile = srcTargetFile || loc.file;
      const viewLine = srcTargetFile ? Math.max(1, Number(srcTargetLine) || 1) : (Number(loc.line) || 0);
      const lines = bundle?.sources?.[viewFile];
      if (lines && lines.length && viewLine > 0) {
        const clampedLine = Math.min(lines.length, viewLine);
        const {start, end} = computeLabelLineRange(lines, clampedLine);
        let curRow = null;
        for (let ln = start; ln <= end; ln++) {
          const isCur = srcTargetFile ? (ln === clampedLine) : (ln === loc.line);
          const row = el('div', `${String(ln).padStart(4, ' ')} | ${lines[ln - 1] ?? ''}`,
            'adv-src-line' + (isCur ? ' is-current' : ''));
          const flagged = Boolean(findFlag(viewFile, ln));
          const star = el('button', flagged ? '★' : '☆', 'adv-src-flag' + (flagged ? ' is-on' : ''));
          star.type = 'button';
          star.title = flagged ? 'この行の印を外す' : 'この行に印を付ける（あとで「しおり・行の印」から飛べます）';
          const fileForRow = viewFile;
          const lineForRow = ln;
          star.onclick = ev => { ev.stopPropagation?.(); toggleFlag(fileForRow, lineForRow); };
          row.prepend?.(star);
          srcBox.append(row);
          if (isCur) curRow = row;
        }
        if (curRow && typeof curRow.scrollIntoView === 'function') {
          try { curRow.scrollIntoView({block: 'center'}); } catch {}
        }
      } else if (srcTargetFile) {
        srcBox.append(el('p', `${srcTargetFile} を読み込んでいます…（「✏ 編集」を押すと開けます）`, 'muted'));
      } else {
        srcBox.append(el('p', 'ソース位置がありません。', 'muted'));
      }
    }

    // Variables inspector (live editable!)
    const varBox = $('#advPrevVars');
    if (varBox) {
      varBox.replaceChildren();
      const keys = Object.keys(snap.vars || {}).sort();
      if (!keys.length) {
        varBox.append(el('p', '変数はまだありません（default で定義すると表示されます）。', 'muted'));
      } else {
        for (const k of keys) varBox.append(varEditorRow(k, snap.vars[k], v => renderStage(engine.setVar(k, v), {sameStep: true})));
      }
    }

    // Persistent data (kept across playthroughs; never rolled back)
    const pBox = $('#advPrevPersistent');
    if (pBox) {
      pBox.replaceChildren();
      const pd = snap.persistent || {vars: {}, achievements: []};
      const pKeys = Object.keys(pd.vars || {}).sort();
      for (const k of pKeys) {
        pBox.append(varEditorRow(`persistent.${k}`, pd.vars[k], v => renderStage(engine.setPersistentVar(k, v), {sameStep: true})));
      }
      const ach = pd.achievements || [];
      pBox.append(el('p', ach.length ? `実績: ${ach.join('、')}` : '実績: まだありません', 'adv-persist-meta'));
      pBox.append(el('p', `見た画像 ${pd.seenImages || 0} 件・通ったラベル ${pd.seenLabels || 0} 件`, 'adv-persist-meta muted'));
    }

    // Warnings list
    const warnBox = $('#advPrevWarnings');
    const warnCount = $('#advPrevWarnCount');
    const warns = bundle?.warnings || [];
    if (warnCount) warnCount.textContent = warns.length ? String(warns.length) : '';
    if (warnBox) {
      warnBox.replaceChildren();
      if (!warns.length) {
        warnBox.append(el('p', '不足素材・警告はありません。', 'muted'));
      } else {
        for (const w of warns.slice(0, 60)) {
          const item = el('div', `${w.file}:${w.line} — ${w.message}`, 'adv-warn-item');
          warnBox.append(item);
        }
      }
    }

    // Backlog drawer (if open)
    const logBox = $('#advPrevBacklogList');
    if (logBox && !$('#advPrevBacklog')?.classList.contains('hidden')) {
      logBox.replaceChildren();
      for (const item of (snap.backlog || []).slice().reverse()) {
        const row = el('div', undefined, 'adv-log-row');
        if (item.speaker) {
          const sp = el('strong', item.speaker, 'adv-log-speaker');
          if (item.color) sp.style.color = item.color;
          row.append(sp);
        }
        row.append(el('span', item.text, 'adv-log-text'));
        row.append(el('small', item.file ? `${item.file}:${item.line}` : '', 'adv-log-loc'));
        logBox.append(row);
      }
    }
  }

  function advanceOrFinishTyping(opts = {}) {
    if (!engine || !lastSnap) return;
    if (paused) {
      if (!opts.allowWhilePaused) return;
      setPaused(false, {resumeMedia: true});
    }
    if (pendingFadeMidpoint || pendingFadeComplete) {
      flushPendingFade({applyMidpoint: true, applyComplete: true});
      return;
    }
    if (!typingDone && lastSnap.current?.type === 'say' && typeJob && typeJob.cur === lastSnap.current) {
      if (typeJob.waitingClick) resumeTyping(typeJob);
      else revealToNextStop(typeJob);
      return;
    }
    if (lastSnap.current?.type === 'movie') {
      stopMovie();
      renderStage(engine.next());
      return;
    }
    if (lastSnap.current?.type === 'credits') {
      stopCredits();
      renderStage(engine.next());
      return;
    }
    if (lastSnap.current?.type === 'say' || lastSnap.current?.type === 'pause') {
      renderStage(engine.next());
    }
  }

  function normalizeWorkspacePath(ws) {
    return String(ws || '').trim().replace(/[\\/]+$/, '');
  }

  function makeProjectKey(ws, proj) {
    const cleanWs = normalizeWorkspacePath(ws);
    const cleanProj = String(proj || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    return `${cleanWs}::${cleanProj}`;
  }

  function readLocalState() {
    try {
      const raw = window.localStorage?.getItem(STATE_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object') ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeLocalState(st) {
    try {
      window.localStorage?.setItem(STATE_STORAGE_KEY, JSON.stringify(st));
    } catch {
      // Ignore storage quota / private mode errors
    }
  }

  // Ren'Py `persistent` (flags, seen images/labels, achievements), kept per project in this browser.
  const PERSIST_STORAGE_KEY = 'lomulra-lenquira-adv-persistent-v1';
  const MAX_PERSIST_PROJECTS = 30;
  const MAX_PERSIST_BYTES = 256 * 1024;

  function readPersistAll() {
    try {
      const parsed = JSON.parse(window.localStorage?.getItem(PERSIST_STORAGE_KEY) || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function readPersistent(key) {
    const entry = readPersistAll()[key];
    return entry && typeof entry === 'object' ? entry.data : null;
  }

  function writePersistent(key, data) {
    try {
      const all = readPersistAll();
      all[key] = {data, at: Date.now()};
      const keys = Object.keys(all).sort((a, b) => (all[b]?.at || 0) - (all[a]?.at || 0));
      for (const old of keys.slice(MAX_PERSIST_PROJECTS)) delete all[old];
      const text = JSON.stringify(all);
      if (text.length <= MAX_PERSIST_BYTES) window.localStorage?.setItem(PERSIST_STORAGE_KEY, text);
    } catch {
      // Ignore storage quota / private mode errors
    }
  }

  function mergePreviewState(nextState) {
    if (!nextState || typeof nextState !== 'object') return;
    previewState = {
      version: 1,
      last_key: String(nextState.last_key || ''),
      prefs: {
        bgm: clamp01(Number(nextState.prefs?.bgm ?? volumes.bgm)),
        se: clamp01(Number(nextState.prefs?.se ?? volumes.se)),
        voice: clamp01(Number(nextState.prefs?.voice ?? volumes.voice)),
        muted: Boolean(nextState.prefs?.muted ?? muted),
        auto_reload: nextState.prefs?.auto_reload !== false,
      },
      recent: Array.isArray(nextState.recent) ? nextState.recent.slice(0, 20) : [],
      marks: Array.isArray(nextState.marks) ? nextState.marks.slice(0, 50) : (previewState.marks || []),
    };
    writeLocalState(previewState);
    renderRecentSelect();
  }

  async function fetchPreviewState() {
    const cached = readLocalState();
    if (cached) mergePreviewState(cached);
    try {
      const res = await deps.api('/api/renpy/preview/state');
      if (res?.state) mergePreviewState(res.state);
    } catch {
      // Keep local cache if server state endpoint is temporarily unreachable
    }
    return previewState;
  }

  function currentPrefsPayload() {
    const cb = $('#advPrevAutoReload');
    return {
      bgm: clamp01(volumes.bgm),
      se: clamp01(volumes.se),
      voice: clamp01(volumes.voice),
      muted: Boolean(muted),
      auto_reload: cb ? Boolean(cb.checked) : true,
    };
  }

  function applySavedPrefs() {
    const p = previewState.prefs || {};
    volumes.bgm = clamp01(Number(p.bgm ?? 0.7));
    volumes.se = clamp01(Number(p.se ?? 0.85));
    volumes.voice = clamp01(Number(p.voice ?? 1.0));
    muted = Boolean(p.muted);
    const bgmEl = $('#advPrevVolBgm');
    const seEl = $('#advPrevVolSe');
    const voiceEl = $('#advPrevVolVoice');
    if (bgmEl) bgmEl.value = String(volumes.bgm);
    if (seEl) seEl.value = String(volumes.se);
    if (voiceEl) voiceEl.value = String(volumes.voice);
    const muteBtn = $('#advPrevMute');
    if (muteBtn) muteBtn.textContent = muted ? '🔇' : '🔊';
    const cb = $('#advPrevAutoReload');
    if (cb) {
      cb.checked = p.auto_reload !== false;
      cb.dataset.initialized = '1';
    }
    prefsApplied = true;
    syncLiveVolumes();
  }

  function findSavedBookmark(ws, proj) {
    if (!ws) return null;
    const key = makeProjectKey(ws, proj);
    const list = previewState.recent || [];
    let hit = list.find(r => r.key === key);
    if (!hit) {
      const normWs = normalizeWorkspacePath(ws);
      const normProj = String(proj || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      hit = list.find(r => normalizeWorkspacePath(r.workspace) === normWs && String(r.project || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') === normProj);
    }
    return hit || null;
  }

  function getLastExistingRecent() {
    const list = previewState.recent || [];
    if (!list.length) return null;
    const byLast = list.find(r => r.key === previewState.last_key && r.exists !== false);
    if (byLast) return byLast;
    return list.find(r => r.exists !== false) || list[0];
  }

  function renderRecentSelect() {
    const sel = $('#advPrevRecent');
    const forgetBtn = $('#advPrevForgetRecent');
    if (!sel) return;
    const list = previewState.recent || [];
    sel.replaceChildren();
    if (!list.length) {
      const opt = el('option', '最近のADVプロジェクト（履歴なし）');
      opt.value = '';
      sel.append(opt);
      sel.disabled = true;
      if (forgetBtn) forgetBtn.disabled = true;
      return;
    }
    sel.disabled = false;
    const curKey = workspace ? makeProjectKey(workspace, project) : '';
    let matchedKey = '';
    for (const item of list) {
      const title = item.title || item.workspace.split(/[\\/]/).filter(Boolean).pop() || '(無題)';
      const locPart = item.label ? `${item.label}${item.line ? ':' + item.line : ''}` : (item.file || '');
      const prefix = item.exists === false ? '[不在] ' : '';
      const label = locPart ? `${prefix}${title} — ${locPart}` : `${prefix}${title}`;
      const opt = el('option', label);
      opt.value = item.key;
      opt.title = item.workspace + (item.project ? '/' + item.project : '');
      sel.append(opt);
      if (item.key === curKey) matchedKey = item.key;
    }
    if (!matchedKey && curKey) {
      const placeholder = el('option', '（現在のプロジェクト）');
      placeholder.value = '';
      sel.prepend(placeholder);
      sel.value = '';
    } else if (matchedKey) {
      sel.value = matchedKey;
    }
    if (forgetBtn) forgetBtn.disabled = !sel.value;
  }

  function buildCurrentBookmark() {
    if (!workspace || !bundle || !engine) return null;
    const bm = engine.exportBookmark();
    const ws = bundle.workspace || workspace;
    const proj = bundle.project !== undefined ? bundle.project : project;
    return {
      key: makeProjectKey(ws, proj),
      workspace: ws,
      project: proj,
      title: bundle.title || ws.split(/[\\/]/).filter(Boolean).pop() || 'ADV',
      ...bm,
      updated_at: Math.floor(Date.now() / 1000),
    };
  }

  function upsertLocalRecent(bm) {
    if (!bm) return;
    const nextRecent = [{...bm, exists: true}, ...(previewState.recent || []).filter(r => r.key !== bm.key)].slice(0, 20);
    previewState = {
      ...previewState,
      last_key: bm.key,
      prefs: currentPrefsPayload(),
      recent: nextRecent,
    };
    writeLocalState(previewState);
    renderRecentSelect();
  }

  async function flushBookmarkNow() {
    clearTimeout(saveBookmarkTimer);
    saveBookmarkTimer = null;
    const bm = buildCurrentBookmark();
    if (!bm) return;
    upsertLocalRecent(bm);
    if (!deps?.api) return;
    try {
      const res = await deps.api('/api/renpy/preview/state', {
        action: 'save_bookmark',
        bookmark: bm,
        prefs: currentPrefsPayload(),
      });
      if (res?.state) mergePreviewState(res.state);
    } catch {
      // Local cache already saved
    }
  }

  function scheduleSaveBookmark() {
    if (!workspace || !bundle || !engine) return;
    clearTimeout(saveBookmarkTimer);
    saveBookmarkTimer = setTimeout(() => { flushBookmarkNow(); }, 250);
  }

  function scheduleSavePrefs() {
    previewState = {...previewState, prefs: currentPrefsPayload()};
    writeLocalState(previewState);
    if (!deps?.api) return;
    clearTimeout(savePrefsTimer);
    savePrefsTimer = setTimeout(async () => {
      savePrefsTimer = null;
      try {
        const res = await deps.api('/api/renpy/preview/state', {
          action: 'save_prefs',
          prefs: currentPrefsPayload(),
        });
        if (res?.state) mergePreviewState(res.state);
      } catch {
        // Local cache already saved
      }
    }, 250);
  }

  async function removeRecentEntry(key) {
    if (!key) return;
    previewState = {
      ...previewState,
      recent: (previewState.recent || []).filter(r => r.key !== key),
      last_key: previewState.last_key === key ? '' : previewState.last_key,
    };
    writeLocalState(previewState);
    renderRecentSelect();
    if (deps?.api) {
      try {
        const res = await deps.api('/api/renpy/preview/state', {action: 'remove_recent', key});
        if (res?.state) mergePreviewState(res.state);
      } catch {}
    }
    setStatus('履歴一覧から外しました（PC上の作品ファイルはそのまま残っています）。', false);
  }

  async function loadBundle(opts = {}) {
    bundleLoading = true;
    try {
      return await loadBundleInner(opts);
    } finally {
      bundleLoading = false;
      refreshSourceEditor();
      renderMarks();
    }
  }

  function refreshSourceEditor() {
    if (!srcEdit || srcEditDirty()) return;
    if (!fillSourceEditor(srcEdit.file, srcEdit.center, getSrcEditSpan())) closeSourceEditor(true);
  }

  async function loadBundleInner({keepLabel = false, keepVars = false, keepBookmark = false, restoreSaved = false, fallbackToRecent = false, silentBlocks = false, editShift = null} = {}) {
    setStatus('');
    if (!keepBookmark) chapterLimit = null;     // 作品を開き直したら章だけの再生はやめる（保存後の読み直しでは続ける）
    const liveBookmark = (keepBookmark && engine) ? engine.exportBookmark() : null;
    if (liveBookmark && editShift && liveBookmark.file === editShift.file && liveBookmark.line > 0) {
      if (liveBookmark.line > editShift.oldEnd) {
        liveBookmark.line = Math.max(1, liveBookmark.line + editShift.delta);
      } else if (liveBookmark.line >= editShift.oldStart) {
        liveBookmark.line = Math.min(editShift.newEnd, Math.max(editShift.newStart, liveBookmark.line));
      }
      liveBookmark._preferLine = true;
    }
    const prevLabel = keepLabel ? lastSnap?.location?.label : '';
    const prevVars = keepVars && lastSnap ? {...lastSnap.vars} : null;
    try {
      let st = await deps.api('/api/renpy/status' + (workspace ? '?workspace=' + encodeURIComponent(workspace) : ''));
      let foundProjects = st.projects || [];
      if ((!st.workspace || !foundProjects.length) && fallbackToRecent) {
        const lastRec = getLastExistingRecent();
        if (lastRec && lastRec.workspace && normalizeWorkspacePath(lastRec.workspace) !== normalizeWorkspacePath(workspace)) {
          workspace = lastRec.workspace;
          project = lastRec.project || '';
          st = await deps.api('/api/renpy/status?workspace=' + encodeURIComponent(workspace));
          foundProjects = st.projects || [];
        }
      }
      workspace = st.workspace || workspace;
      projects = foundProjects;
      const projSel = $('#advPrevProject');
      if (projSel) {
        projSel.replaceChildren();
        if (!projects.length) {
          projSel.append(el('option', 'Ren\'Pyプロジェクト未検出'));
        } else {
          for (const p of projects) {
            const opt = el('option', `${p.name} (${p.project || 'ルート'} / ${p.scripts}本)`);
            opt.value = p.project;
            projSel.append(opt);
          }
          if (!projects.some(p => p.project === project)) project = projects[0].project;
          projSel.value = project;
        }
      }
      if (!workspace || !projects.length) {
        bundle = null; engine = null; lastSnap = null;
        lastSyncedProjectKey = '';
        $('#advPrevTitle').textContent = 'ADV ライブプレビュー';
        renderRecentSelect();
        renderWordSearch();
        if (!silentBlocks) window.AdvBlocks?.syncContext?.({projectChanged: true});
        setStatus('Ren\'Py プロジェクト（game/*.rpy）が見つかりません。「フォルダー選択」または「最近のADVプロジェクト」から作品を選んでください。', false, {persist: true});
        return;
      }

      const q = new URLSearchParams({workspace, project});
      const nextBundle = await deps.api('/api/renpy/preview/bundle?' + q.toString());
      if (bundle && bundle.revision !== nextBundle.revision) {
        clearBlobCache();
      }
      bundle = nextBundle;
      workspace = bundle.workspace || workspace;
      project = bundle.project !== undefined ? bundle.project : project;
      $('#advPrevTitle').textContent = `${bundle.title}（ビルド不要ライブプレビュー）`;
      syncPreviewLangControls();

      // Populate label jump select
      const lblSel = $('#advPrevLabel');
      if (lblSel) {
        lblSel.replaceChildren();
        for (const name of bundle.label_order || []) {
          const info = bundle.labels[name];
          const opt = el('option', `${name} (${info?.file || ''}:${info?.line || 1})`);
          opt.value = name;
          lblSel.append(opt);
        }
      }

      renderTryScreens();
      renderSourceFileSelect();
      if (!tryState.running) syncTryStatus();

      const persistKey = makeProjectKey(workspace, project);
      engine = createEngine(bundle, {
        screenStops: true,
        persistent: readPersistent(persistKey),
        onPersistent: data => writePersistent(persistKey, data),
      });
      let snap = null;
      let resumedBanner = '';
      if (liveBookmark) {
        const res = engine.resumeBookmark(liveBookmark);
        snap = res.snap;
      } else if (restoreSaved) {
        const savedBm = findSavedBookmark(workspace, project);
        if (savedBm && savedBm.label) {
          const res = engine.resumeBookmark(savedBm);
          snap = res.snap;
          const hasProgress = (savedBm.actions && savedBm.actions.length > 0) || savedBm.label !== bundle.start_label || Object.keys(savedBm.vars || {}).some(k => savedBm.vars[k] !== (bundle.defaults || {})[k]);
          if (res.resumed && hasProgress) {
            const loc = snap.location || {};
            const where = loc.file ? `${loc.file}:${loc.line || 1}` : savedBm.label;
            resumedBanner = `前回の続き（${loc.label || savedBm.label} / ${where}）から再開しました。「最初から」で先頭に戻せます。`;
          } else if (!res.resumed && res.reason === 'missing_label') {
            resumedBanner = `前回保存していたラベル「${savedBm.label}」が見つからなかったため、先頭から開始しました。`;
          }
        }
      }
      if (!snap) {
        const startAt = (prevLabel && bundle.labels[prevLabel]) ? prevLabel : bundle.start_label;
        snap = engine.start(startAt, false);
        if (prevVars) {
          for (const [k, v] of Object.entries(prevVars)) {
            if (Object.prototype.hasOwnProperty.call(bundle.defaults || {}, k)) {
              snap = engine.setVar(k, v);
            }
          }
        }
      }
      resetStageTransitionState();
      renderStage(snap);
      updateModeButtons();
      await flushBookmarkNow();
      const nextProjectKey = makeProjectKey(workspace, project);
      const projectChanged = nextProjectKey !== lastSyncedProjectKey;
      lastSyncedProjectKey = nextProjectKey;
      if (!silentBlocks) {
        window.AdvBlocks?.syncContext?.({projectChanged, reloaded: !projectChanged});
      }
      if ($('#advPrevWordQuery')?.value?.trim()) renderWordSearch();
      if (resumedBanner) setStatus(resumedBanner, false);
    } catch (e) {
      setStatus(e.message || String(e), true);
    }
  }

  function jumpToLine(targetLabel, targetLine, {keepPaused = false} = {}) {
    if (!engine || !bundle || !targetLabel || !bundle.labels?.[targetLabel]) return null;
    chapterLimit = null;     // ほかの場所へ飛んだら、章だけの再生はやめる
    if (paused && !keepPaused) setPaused(false, {resumeMedia: false});
    resetStageTransitionState();
    const res = engine.runToLine(targetLabel, Number(targetLine || 0));
    if (res && res.snap) renderStage(res.snap);
    return res;
  }

  function searchSources(sources, labelsMap, query, {scope = 'file', currentFile = '', limit = 120} = {}) {
    const q = String(query || '').trim();
    if (!q || !sources || typeof sources !== 'object') return {hits: [], total: 0, filesSearched: 0, scope};
    const qLow = q.toLowerCase();
    const allFiles = Object.keys(sources).sort();
    let files;
    if (scope === 'all') {
      files = allFiles;
    } else {
      const targetFile = (currentFile && sources[currentFile]) ? currentFile : (allFiles[0] || '');
      files = targetFile ? [targetFile] : [];
    }
    const labelListByFile = {};
    for (const [name, info] of Object.entries(labelsMap || {})) {
      if (!info || !info.file) continue;
      if (!labelListByFile[info.file]) labelListByFile[info.file] = [];
      labelListByFile[info.file].push({name, line: Number(info.line) || 0});
    }
    for (const arr of Object.values(labelListByFile)) arr.sort((a, b) => a.line - b.line);
    const resolveLbl = (file, ln) => {
      const arr = labelListByFile[file];
      if (!arr) return '';
      let hit = '';
      for (const item of arr) {
        if (item.line <= ln) hit = item.name;
        else break;
      }
      return hit;
    };
    const hits = [];
    let total = 0;
    for (const file of files) {
      const lines = sources[file];
      if (!Array.isArray(lines)) continue;
      for (let i = 0; i < lines.length; i++) {
        const raw = String(lines[i] ?? '');
        const idx = raw.toLowerCase().indexOf(qLow);
        if (idx < 0) continue;
        total += 1;
        if (hits.length < limit) {
          const trimmed = raw.trim();
          const tIdx = trimmed.toLowerCase().indexOf(qLow);
          hits.push({
            file,
            line: i + 1,
            label: resolveLbl(file, i + 1),
            text: trimmed.slice(0, 160),
            matchIndex: tIdx,
            matchLength: q.length,
          });
        }
      }
    }
    return {hits, total, filesSearched: files.length, scope, currentFile: files[0] || ''};
  }

  // ---- v1.10.190.137: しおり（セーブ）・行の印・デバッグ欄のソース編集 ----
  let bundleLoading = false;
  let srcEdit = null; // {file, start, end, center, original: [lines]}
  let srcTargetFile = ''; // 空なら再生中の現在位置に追従、指定時はその .rpy を表示・編集
  let srcTargetLine = 1;
  const SRC_SETTING_FILES = new Set(['options.rpy', 'definitions.rpy', 'gui.rpy', 'screens.rpy', 'guisupport.rpy']);

  function listAllSourceFiles() {
    const raw = Array.isArray(bundle?.source_files) && bundle.source_files.length
      ? bundle.source_files
      : Object.keys(bundle?.sources || {});
    return [...new Set(raw.filter(Boolean))];
  }

  function renderSourceFileSelect() {
    const sel = $('#advPrevSrcFile');
    if (!sel) return;
    const files = listAllSourceFiles();
    if (srcTargetFile && !files.includes(srcTargetFile)) {
      srcTargetFile = '';
      srcTargetLine = 1;
    }
    sel.replaceChildren();
    const followOpt = el('option', '現在位置に追従');
    followOpt.value = '';
    sel.append(followOpt);
    const settings = files.filter(f => SRC_SETTING_FILES.has(String(f).split('/').pop())).sort();
    const scripts = files.filter(f => !SRC_SETTING_FILES.has(String(f).split('/').pop())).sort();
    const addGroup = (label, items) => {
      if (!items.length) return;
      const grp = typeof document?.createElement === 'function' ? document.createElement('optgroup') : null;
      if (grp) {
        grp.label = label;
        for (const f of items) {
          const opt = el('option', f);
          opt.value = f;
          grp.append(opt);
        }
        sel.append(grp);
      } else {
        for (const f of items) {
          const opt = el('option', `${label}: ${f}`);
          opt.value = f;
          sel.append(opt);
        }
      }
    };
    addGroup('設定・UI（ラベル外も編集可）', settings);
    addGroup('台本ファイル', scripts);
    sel.value = srcTargetFile || '';
  }

  async function ensureSourceLines(file) {
    const rel = String(file || '').trim();
    if (!rel || !bundle) return null;
    if (Array.isArray(bundle.sources?.[rel])) return bundle.sources[rel];
    if (!deps?.api || !workspace) return null;
    const q = new URLSearchParams({workspace, project: project || '', file: rel});
    const res = await deps.api('/api/renpy/source/file?' + q.toString());
    if (res && Array.isArray(res.lines)) {
      bundle.sources = bundle.sources || {};
      bundle.sources[rel] = res.lines;
      return res.lines;
    }
    return null;
  }

  const SRC_REASON = {
    ended: 'その前に物語が終わりました',
    error: '途中で停止しました',
    left_label: 'その前に別のラベルへ移動しました',
    choice_hidden: 'その行に通じる選択肢が、今の変数では表示されません',
    no_choice: '選べる選択肢がありません',
    step_limit: '手数の上限に達しました',
    missing_label: 'ラベルが見つかりません',
  };

  function newMarkId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function normProjPath(p) {
    return String(p || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  }

  function isSameProject(m, ws, proj) {
    return Boolean(m) && normalizeWorkspacePath(m.workspace) === normalizeWorkspacePath(ws) && normProjPath(m.project) === normProjPath(proj);
  }

  function marksEntry() {
    const ws = bundle?.workspace || workspace;
    const proj = bundle && bundle.project !== undefined ? bundle.project : project;
    if (!ws) return null;
    const list = Array.isArray(previewState.marks) ? previewState.marks : [];
    const hit = list.find(m => isSameProject(m, ws, proj));
    return {workspace: ws, project: proj || '', slots: hit?.slots ? [...hit.slots] : [], flags: hit?.flags ? [...hit.flags] : []};
  }

  async function saveMarks(slots, flags) {
    const entry = marksEntry();
    if (!entry) return false;
    const others = (previewState.marks || []).filter(m => !isSameProject(m, entry.workspace, entry.project));
    const mine = {workspace: entry.workspace, project: entry.project, slots, flags, updated_at: Math.floor(Date.now() / 1000)};
    previewState = {...previewState, marks: (slots.length || flags.length) ? [mine, ...others] : others};
    writeLocalState(previewState);
    renderMarks();
    try {
      const res = await deps.api('/api/renpy/preview/state', {
        action: 'save_marks', workspace: entry.workspace, project: entry.project, slots, flags,
      });
      if (res?.state) mergePreviewState(res.state);
      renderMarks();
      return true;
    } catch (e) {
      setStatus(`しおり・行の印を保存できませんでした: ${e.message || e}`, true);
      return false;
    }
  }

  function findFlag(file, line) {
    const entry = marksEntry();
    return entry ? entry.flags.find(f => f.file === file && Number(f.line) === Number(line)) || null : null;
  }

  function toggleFlag(file, line) {
    const entry = marksEntry();
    if (!entry || !file || !(line > 0)) return;
    const hit = entry.flags.find(f => f.file === file && Number(f.line) === Number(line));
    let flags;
    if (hit) {
      flags = entry.flags.filter(f => f.id !== hit.id);
    } else {
      if (entry.flags.length >= 100) {
        setStatus('行の印は1作品100個までです。いらない印を外してください。', true);
        return;
      }
      const text = String(bundle?.sources?.[file]?.[line - 1] ?? '').trim().slice(0, 200);
      flags = [{id: newMarkId(), file, line, text, note: '', created_at: Math.floor(Date.now() / 1000)}, ...entry.flags];
    }
    saveMarks(entry.slots, flags);
    if (lastSnap) renderDebug(lastSnap);
  }

  // A flagged line may have moved after edits: find the same text nearest to where it was.
  function relocateFlag(flag) {
    const lines = bundle?.sources?.[flag.file];
    if (!lines) return {line: Number(flag.line) || 0, moved: false, lost: false};
    const want = Number(flag.line) || 0;
    if (!flag.text || String(lines[want - 1] ?? '').trim() === flag.text) return {line: want, moved: false, lost: false};
    let best = -1;
    for (let i = 0; i < lines.length; i++) {
      if (String(lines[i]).trim() === flag.text && (best < 0 || Math.abs(i + 1 - want) < Math.abs(best - want))) best = i + 1;
    }
    return best > 0 ? {line: best, moved: true, lost: false} : {line: want, moved: false, lost: true};
  }

  function labelForLine(file, line) {
    let hit = null;
    for (const [name, info] of Object.entries(bundle?.labels || {})) {
      if (info.file === file && (Number(info.line) || 0) <= line && (!hit || info.line > hit.line)) hit = {name, line: info.line};
    }
    return hit ? hit.name : '';
  }

  let lastWordHits = [];
  let lastWordHitIdx = -1;

  function jumpToSearchHit(hit) {
    if (!hit || !engine || !bundle) return;
    const label = hit.label || labelForLine(hit.file, hit.line);
    const where = `${hit.file}:${hit.line}`;
    if (!label) {
      openSourceEditorAt(hit.file, hit.line, {
        statusMsg: `${where} はラベル外の行のため、再生位置は動かさずソース編集で開きました。`,
      });
      return;
    }
    const res = jumpToLine(label, hit.line, {keepPaused: true});
    const focusedEdit = Boolean(window.AdvBlocks?.focusLineInEditor?.(label, hit.line));
    window.AdvBlocks?.syncContext?.({labelChanged: true, skipEdit: focusedEdit});
    if (!res) return;
    if (res.reached) {
      const note = res.exact ? '' : '（その行では止まらないため、すぐ後の場面で止めています）';
      setStatus(`検索結果（${where} / ${label}）へ移動しました。${note}`, false);
    } else {
      setStatus(`検索結果（${where}）まで進めませんでした（${SRC_REASON[res.reason] || res.reason}）。止まった位置を表示しています。`, true);
    }
  }

  function renderWordSearch() {
    const inp = $('#advPrevWordQuery');
    const scopeSel = $('#advPrevWordScope');
    const clearBtn = $('#advPrevWordClear');
    const box = $('#advPrevWordResults');
    if (!inp || !box) return;
    const q = inp.value.trim();
    if (clearBtn) clearBtn.classList.toggle('hidden', !q);
    if (!q || !bundle?.sources) {
      lastWordHits = [];
      lastWordHitIdx = -1;
      box.replaceChildren();
      box.classList.add('hidden');
      return;
    }
    const scope = scopeSel?.value === 'all' ? 'all' : 'file';
    const currentFile = srcTargetFile || lastSnap?.location?.file || bundle.labels?.[bundle.start_label]?.file || '';
    const out = searchSources(bundle.sources, bundle.labels, q, {scope, currentFile, limit: 120});
    lastWordHits = out.hits;
    lastWordHitIdx = -1;
    box.replaceChildren();
    box.classList.remove('hidden');
    const scopeLabel = scope === 'all' ? `全体（${out.filesSearched}ファイル）` : (out.currentFile || '現在のファイル');
    const more = out.total > out.hits.length ? `・上位${out.hits.length}件を表示` : '';
    box.append(el('div', `${out.total}件ヒット（${scopeLabel}${more}）`, 'adv-word-meta'));
    if (!out.hits.length) {
      box.append(el('div', '一致する行が見つかりませんでした。', 'muted'));
      return;
    }
    const mkTxt = s => (typeof document?.createTextNode === 'function' ? document.createTextNode(s) : s);
    for (const hit of out.hits) {
      const row = el('button', undefined, 'adv-word-hit' + (hit.label ? '' : ' is-unlabeled'));
      row.type = 'button';
      const locStr = scope === 'all' ? `${hit.file}:${hit.line}` : `L${hit.line}`;
      row.append(el('span', locStr, 'adv-word-hit-loc'));
      const txtEl = el('span', undefined, 'adv-word-hit-text');
      if (hit.matchIndex >= 0) {
        const pre = hit.text.slice(0, hit.matchIndex);
        const mid = hit.text.slice(hit.matchIndex, hit.matchIndex + hit.matchLength);
        const post = hit.text.slice(hit.matchIndex + hit.matchLength);
        if (pre) txtEl.append(mkTxt(pre));
        txtEl.append(el('mark', mid, 'adv-word-mark'));
        if (post) txtEl.append(mkTxt(post));
      } else {
        txtEl.textContent = hit.text;
      }
      row.append(txtEl);
      row.title = `${hit.file}:${hit.line}${hit.label ? ` (${hit.label})` : '（ラベル外・クリックでソース編集）'}\n${hit.text}`;
      row.onclick = () => jumpToSearchHit(hit);
      box.append(row);
    }
  }

  function gotoFlag(flag) {
    if (!engine || !bundle) return;
    const pos = relocateFlag(flag);
    const label = labelForLine(flag.file, pos.line);
    if (!label) {
      openSourceEditorAt(flag.file, pos.line, {
        statusMsg: `印の行（${flag.file}:${pos.line}）はラベル外のため、ソース編集で開きました。`,
      });
      return;
    }
    const res = jumpToLine(label, pos.line);
    window.AdvBlocks?.syncContext?.({labelChanged: true});
    if (pos.moved) {
      const entry = marksEntry();
      if (entry) saveMarks(entry.slots, entry.flags.map(f => (f.id === flag.id ? {...f, line: pos.line} : f)));
    }
    const where = `${flag.file}:${pos.line}`;
    if (!res) return;
    if (res.reached) {
      const parts = [`印の行（${where}）へ移動しました。`];
      if (pos.moved) parts.push(`編集で行がずれていたため、${flag.line}行目から${pos.line}行目に付け直しました。`);
      if (pos.lost) parts.push('印を付けた行の内容が見つからないため、元の行番号で移動しました。');
      if (!res.exact) parts.push('その行では止まらないため、すぐ後の場面で止めています。');
      setStatus(parts.join(''), false);
    } else {
      setStatus(`印の行（${where}）まで進めませんでした（${SRC_REASON[res.reason] || res.reason}）。止まった位置を表示しています。`, true);
    }
  }

  async function saveSlot() {
    if (!engine || !bundle) return;
    const entry = marksEntry();
    if (!entry) return;
    if (entry.slots.length >= 30) {
      setStatus('しおりは1作品30個までです。いらないしおりを削除してください。', true);
      return;
    }
    const bm = engine.exportBookmark();
    if (!bm.label) {
      setStatus('今の位置のラベルが分からないため、しおりを保存できません。場面を進めてから保存してください。', true);
      return;
    }
    const nameInput = $('#advPrevSlotName');
    const typed = String(nameInput?.value || '').trim();
    const slot = {
      id: newMarkId(),
      name: (typed || bm.preview_text || `${bm.label} ${bm.file}:${bm.line}`).slice(0, 80),
      label: bm.label,
      file: bm.file,
      line: bm.line,
      preview_text: bm.preview_text,
      vars: bm.vars,
      label_entry_vars: bm.label_entry_vars,
      actions: bm.actions,
      created_at: Math.floor(Date.now() / 1000),
    };
    if (nameInput) nameInput.value = '';
    if (await saveMarks([slot, ...entry.slots], entry.flags)) {
      setStatus(`しおり「${slot.name}」を保存しました。`, false);
    }
  }

  function gotoSlot(slot) {
    if (!engine || !bundle) return;
    chapterLimit = null;
    if (paused) setPaused(false, {resumeMedia: false});
    resetStageTransitionState();
    const res = engine.resumeBookmark(slot);
    renderStage(res.snap);
    window.AdvBlocks?.syncContext?.({labelChanged: true});
    if (res.resumed) setStatus(`しおり「${slot.name}」の位置へ移動しました。`, false);
    else setStatus(`しおり「${slot.name}」のラベル「${slot.label}」が見つからないため、先頭から開始しました。`, true);
  }

  function removeSlot(slot) {
    const entry = marksEntry();
    if (entry) saveMarks(entry.slots.filter(x => x.id !== slot.id), entry.flags);
  }

  function removeFlag(flag) {
    const entry = marksEntry();
    if (entry) saveMarks(entry.slots, entry.flags.filter(x => x.id !== flag.id));
    if (lastSnap) renderDebug(lastSnap);
  }

  function fmtTime(sec) {
    const d = new Date((Number(sec) || 0) * 1000);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function renderMarks() {
    const box = $('#advPrevMarks');
    if (!box) return;
    box.replaceChildren();
    const entry = marksEntry();
    if (!entry || !bundle) {
      box.append(el('p', '作品を開くと使えます。', 'muted'));
      return;
    }
    const mkBtn = (text, cls, onClick) => {
      const b = el('button', text, cls);
      b.type = 'button';
      b.onclick = ev => { ev.stopPropagation?.(); onClick(); };
      return b;
    };
    box.append(el('h4', `しおり（${entry.slots.length}）`, 'adv-marks-title'));
    if (!entry.slots.length) box.append(el('p', 'まだありません。「今の位置をしおりに保存」で、いつでもこの場面に戻れます。', 'muted'));
    for (const slot of entry.slots) {
      const row = el('div', undefined, 'adv-mark-row');
      const info = el('div', undefined, 'adv-mark-info');
      info.append(el('strong', slot.name || slot.label, 'adv-mark-name'));
      info.append(el('small', `${slot.label}${slot.file ? ` · ${slot.file}:${slot.line}` : ''} · ${fmtTime(slot.created_at)}`, 'adv-mark-meta'));
      row.append(info, mkBtn('移動', 'secondary', () => gotoSlot(slot)), mkBtn('削除', 'text-button', () => removeSlot(slot)));
      box.append(row);
    }
    box.append(el('h4', `行の印（${entry.flags.length}）`, 'adv-marks-title'));
    if (!entry.flags.length) box.append(el('p', '「現在位置のソース」の ☆ を押すと、その行に印が付きます。', 'muted'));
    for (const flag of entry.flags) {
      const row = el('div', undefined, 'adv-mark-row');
      const info = el('div', undefined, 'adv-mark-info');
      info.append(el('strong', `★ ${flag.file}:${flag.line}`, 'adv-mark-name'));
      info.append(el('small', flag.text || '（空行）', 'adv-mark-meta'));
      row.append(info, mkBtn('移動', 'secondary', () => gotoFlag(flag)), mkBtn('外す', 'text-button', () => removeFlag(flag)));
      box.append(row);
    }
  }

  // Quick edit of the current label, screen definition, or arbitrary .rpy file (including non-label UI/settings files).
  const SRC_LABEL_LINE_RE = /^label\s+[A-Za-z_][A-Za-z0-9_.]*(?:\s*\([^)]*\))?\s*:/;
  const SRC_SCREEN_LINE_RE = /^(?:init(?:\s+-?\d+)?\s+)?screen\s+[A-Za-z_][A-Za-z0-9_]*\s*(?:\([^)]*\))?\s*:/;
  const MAX_LABEL_EDIT_LINES = 2000;
  const AUTO_WHOLE_FILE_MAX_LINES = 400;

  function computeSourceBlockRange(lines, center, maxLines = MAX_LABEL_EDIT_LINES) {
    if (!Array.isArray(lines) || !lines.length) return {start: 1, end: 1, kind: 'file'};
    const total = lines.length;
    const c = Math.max(1, Math.min(total, Number(center) || 1));

    // Check whether center falls inside a `screen ...:` or `label ...:` block
    let blockStart = 0;
    let blockKind = '';
    for (let ln = c; ln >= 1; ln--) {
      const raw = String(lines[ln - 1] || '');
      if (SRC_LABEL_LINE_RE.test(raw)) {
        blockStart = ln;
        blockKind = 'label';
        break;
      }
      if (SRC_SCREEN_LINE_RE.test(raw)) {
        blockStart = ln;
        blockKind = 'screen';
        break;
      }
      // If we hit a non-indented non-comment/non-empty line above center (not label/screen), we are in top-level declarations
      if (ln < c && raw.trim() && !raw.trimStart().startsWith('#') && !/^\s/.test(raw)) {
        break;
      }
    }

    let start = 1;
    let end = total;
    let kind = blockKind || 'file';
    if (blockKind === 'label') {
      start = blockStart;
      for (let ln = c + 1; ln <= total; ln++) {
        if (SRC_LABEL_LINE_RE.test(lines[ln - 1] || '')) {
          end = ln - 1;
          break;
        }
      }
      while (end > c && !String(lines[end - 1] || '').trim()) end--;
    } else if (blockKind === 'screen') {
      start = blockStart;
      for (let ln = blockStart + 1; ln <= total; ln++) {
        const raw = String(lines[ln - 1] || '');
        if (raw.trim() && !raw.trimStart().startsWith('#') && !/^\s/.test(raw)) {
          end = ln - 1;
          break;
        }
      }
      while (end > c && !String(lines[end - 1] || '').trim()) end--;
    } else {
      // Top-level non-label file (options.rpy, definitions.rpy, gui.rpy, etc.)
      if (total > AUTO_WHOLE_FILE_MAX_LINES) {
        const win = 30;
        start = Math.max(1, c - win);
        end = Math.min(total, c + win);
        kind = 'window';
      }
    }

    if (end - start + 1 > maxLines) {
      const half = Math.floor((maxLines - 1) / 2);
      start = Math.max(start, c - half);
      end = Math.min(end, start + maxLines - 1);
    }
    return {start, end, kind};
  }

  function computeLabelLineRange(lines, center, maxLines = MAX_LABEL_EDIT_LINES) {
    const {start, end} = computeSourceBlockRange(lines, center, maxLines);
    return {start, end};
  }

  function getSrcEditSpan() {
    const raw = String($('#advPrevSrcSpan')?.value ?? 'label').trim();
    if (!raw || raw === 'label') return 'label';
    if (raw === 'file') return 'file';
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(60, Math.trunc(n))) : 'label';
  }

  function srcEditDirty() {
    const ta = $('#advPrevSrcText');
    return Boolean(srcEdit && ta && ta.value !== srcEdit.original.join('\n'));
  }

  function setSrcMsg(text, isError = false) {
    const msg = $('#advPrevSrcMsg');
    if (!msg) return;
    msg.textContent = text || '';
    msg.classList.toggle('is-error', Boolean(isError));
  }

  function fillSourceEditor(file, center, span = 'label') {
    const lines = bundle?.sources?.[file];
    if (!lines || !lines.length) return false;
    const c = Math.max(1, Math.min(lines.length, Number(center) || 1));
    let start = 1;
    let end = lines.length;
    let kind = 'file';
    const isLabelMode = span === 'label';
    const isFileMode = span === 'file';
    if (isLabelMode) {
      ({start, end, kind} = computeSourceBlockRange(lines, c));
    } else if (isFileMode) {
      if (lines.length > MAX_LABEL_EDIT_LINES) {
        const half = Math.floor((MAX_LABEL_EDIT_LINES - 1) / 2);
        start = Math.max(1, c - half);
        end = Math.min(lines.length, start + MAX_LABEL_EDIT_LINES - 1);
      }
      kind = 'file';
    } else {
      const nSpan = Math.max(1, Math.min(60, Number(span) || 8));
      start = Math.max(1, c - nSpan);
      end = Math.min(lines.length, c + nSpan);
      kind = 'window';
    }
    srcEdit = {file, center: c, span: isLabelMode ? 'label' : isFileMode ? 'file' : (Number(span) || 8), start, end, original: lines.slice(start - 1, end)};
    const ta = $('#advPrevSrcText');
    if (ta) {
      const joined = srcEdit.original.join('\n');
      ta.value = joined;
      ta.rows = Math.max(12, Math.min(28, end - start + 2));
      // Place cursor on current line and scroll it smoothly into the middle of the textarea
      const relIdx = Math.max(0, Math.min(srcEdit.original.length - 1, c - start));
      let charOffset = 0;
      for (let i = 0; i < relIdx; i++) charOffset += srcEdit.original[i].length + 1;
      try {
        if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(charOffset, charOffset);
        const linePx = 18;
        const viewH = ta.clientHeight || (ta.rows * linePx);
        ta.scrollTop = Math.max(0, relIdx * linePx - Math.floor(viewH * 0.4));
      } catch {}
    }
    const range = $('#advPrevSrcRange');
    if (range) {
      const kindLabel = kind === 'screen' ? 'screen全体' : kind === 'label' ? 'ラベル全体' : kind === 'file' ? 'ファイル全体' : '指定範囲';
      range.textContent = isLabelMode || isFileMode
        ? `${file}  ${start}〜${end}行（${kindLabel}・現在 ${c}行目）`
        : `${file}  ${start}〜${end}行（再生位置が動いても、この範囲を編集します）`;
    }
    const diffBox = $('#advPrevSrcDiffBox');
    if (diffBox) { diffBox.textContent = ''; diffBox.classList.add('hidden'); }
    return true;
  }

  async function openSourceEditorAt(file, line = 1, opts = {}) {
    if (!bundle) return false;
    const targetFile = String(file || '').trim();
    if (!targetFile) {
      setStatus('編集するファイルが指定されていません。', true);
      return false;
    }
    if (srcEditDirty() && !closeSourceEditor(false)) return false;
    if (window.AdvBlocks?.isDirty?.()) {
      const ok = typeof window.confirm === 'function'
        ? window.confirm('「ブロック編集」タブに未保存の変更があります。このままデバッグ欄でソース編集を開きますか？（両方を同時保存すると競合します）')
        : false;
      if (!ok) return false;
    }
    let lines = bundle.sources?.[targetFile];
    if (!Array.isArray(lines)) {
      try {
        lines = await ensureSourceLines(targetFile);
      } catch (e) {
        setStatus(`${targetFile} を開けませんでした: ${e.message || e}`, true);
        return false;
      }
    }
    if (!Array.isArray(lines) || !lines.length) {
      setStatus(`${targetFile} の内容を読み込めませんでした。`, true);
      return false;
    }
    const targetLine = Math.max(1, Math.min(lines.length, Number(line) || 1));
    if (opts.followCurrent !== true) {
      srcTargetFile = targetFile;
      srcTargetLine = targetLine;
      const fileSel = $('#advPrevSrcFile');
      if (fileSel) fileSel.value = targetFile;
    }
    if (opts.switchToDebug !== false) {
      $('#advTabDebug')?.click?.();
    }
    const span = opts.span || getSrcEditSpan();
    const spanSel = $('#advPrevSrcSpan');
    if (spanSel && opts.span) spanSel.value = String(opts.span);
    if (!fillSourceEditor(targetFile, targetLine, span)) return false;
    $('#advPrevSrcEditor')?.classList.remove('hidden');
    $('#advPrevSource')?.classList.add('hidden');
    $('#advPrevSrcEdit')?.classList.add('active');
    setSrcMsg('書き換えたら「保存して反映」（Ctrl+S）。保存前の内容は自動で退避され、「直前に戻す」で戻せます。');
    if (opts.statusMsg) setStatus(opts.statusMsg, false);
    setTimeout(() => { try { $('#advPrevSrcText')?.focus(); } catch {} }, 0);
    return true;
  }

  function openSourceEditor() {
    if (!bundle) return;
    if (srcTargetFile) {
      openSourceEditorAt(srcTargetFile, srcTargetLine || 1, {switchToDebug: false});
      return;
    }
    const loc = lastSnap?.location || {};
    if (!loc.file || !(loc.line > 0)) {
      const fallback = listAllSourceFiles()[0] || '';
      if (fallback) {
        openSourceEditorAt(fallback, 1, {switchToDebug: false});
        return;
      }
      setStatus('ソースの位置がないため編集できません。ファイルを選ぶか場面を進めてから開いてください。', true);
      return;
    }
    openSourceEditorAt(loc.file, loc.line, {followCurrent: true, switchToDebug: false});
  }

  function closeSourceEditor(force = false) {
    if (!srcEdit) return true;
    if (!force && srcEditDirty()) {
      const ok = typeof window.confirm === 'function' ? window.confirm('保存していない編集を破棄しますか？') : false;
      if (!ok) return false;
    }
    srcEdit = null;
    $('#advPrevSrcEditor')?.classList.add('hidden');
    $('#advPrevSource')?.classList.remove('hidden');
    $('#advPrevSrcEdit')?.classList.remove('active');
    if (lastSnap) renderDebug(lastSnap);
    return true;
  }

  async function postSourceEdit(dryRun) {
    if (!srcEdit) return null;
    const ta = $('#advPrevSrcText');
    return deps.api('/api/renpy/source/save', {
      workspace, project,
      file: srcEdit.file,
      start_line: srcEdit.start,
      end_line: srcEdit.end,
      expected_lines: srcEdit.original,
      text: ta ? ta.value : '',
      dry_run: Boolean(dryRun),
    });
  }

  async function showSourceDiff() {
    if (!srcEdit) return;
    try {
      const res = await postSourceEdit(true);
      const diffBox = $('#advPrevSrcDiffBox');
      if (diffBox) {
        diffBox.textContent = res.changed ? res.diff : '変更はありません。';
        diffBox.classList.remove('hidden');
      }
      setSrcMsg(res.changed ? `+${res.added_lines}行 / −${res.removed_lines}行` : '変更はありません。');
    } catch (e) {
      setSrcMsg(e.message || String(e), true);
    }
  }

  let srcSaving = false;
  async function saveSourceEdit() {
    if (!srcEdit || srcSaving) return;
    if (!srcEditDirty()) {
      setSrcMsg('変更はありません。');
      return;
    }
    srcSaving = true;
    const restart = Boolean($('#advPrevSrcRestart')?.checked);
    const oldStart = srcEdit.start;
    const oldEnd = srcEdit.end;
    try {
      const res = await postSourceEdit(false);
      const where = res.end_line >= res.start_line ? `${res.file} ${res.start_line}〜${res.end_line}行` : `${res.file} ${res.start_line}行`;
      const editShift = {
        file: res.file,
        oldStart,
        oldEnd,
        newStart: res.start_line,
        newEnd: res.end_line,
        delta: (res.end_line - res.start_line) - (oldEnd - oldStart),
      };
      closeSourceEditor(true);
      setQuickUndo(res?.backup_id ? {id: res.backup_id, where} : null);
      await loadBundle(restart ? {} : {keepBookmark: true, editShift});
      window.AdvWorkflow?.refresh?.();
      const tail = paused
        ? (restart ? '先頭に戻して一時停止のまま反映しました。「▶ 再生を再開」で再開できます。' : '一時停止のまま反映しました。「▶ 再生を再開」で再開できます。')
        : (restart ? '最初から再生しています。' : '今の場面から続けて確認できます。');
      setStatus(`${where} を保存して反映しました（+${res.added_lines}行 / −${res.removed_lines}行）。${tail}`, false);
    } catch (e) {
      setSrcMsg(`保存できませんでした: ${e.message || e}`, true);
    } finally {
      srcSaving = false;
    }
  }

  // デバッグ欄の「↩ 直前に戻す」（閉じた欄の横）：このデバッグ欄で保存した1回分だけを戻す。1回戻したら消す。
  // 後に別の保存（ブロック編集・置き換えなど）があれば、それを巻き込まないように戻さない。
  let quickUndo = null;
  function setQuickUndo(info) {
    quickUndo = info || null;
    const btn = $('#advPrevSrcUndoQuick');
    if (!btn) return;
    btn.classList.toggle('hidden', !quickUndo);
    btn.title = quickUndo ? `デバッグ欄で保存した ${quickUndo.where} を、保存前の内容に戻します` : '';
  }

  async function undoSourceEdit(opts = {}) {
    if (!workspace) return;
    if (srcEditDirty() && !closeSourceEditor(false)) return;
    const quick = Boolean(opts.quick && quickUndo);
    const ok = typeof window.confirm === 'function'
      ? window.confirm(quick
        ? `デバッグ欄で保存した ${quickUndo.where} を、保存前の内容に戻しますか？`
        : '直前の保存（ブロック編集・デバッグ欄の編集・素材の追加）を、保存前の内容に戻しますか？')
      : false;
    if (!ok) return;
    try {
      const payload = {workspace, project};
      if (quick) payload.expect_backup_id = quickUndo.id;
      let res = await deps.api('/api/renpy/blocks/undo', payload);
      if (res && res.ok === false && res.not_latest) {
        setQuickUndo(null);
        setStatus(`このあとに別の保存（${(res.files || []).join('、') || res.label || 'ほかの編集'}）があるため、デバッグ欄の保存だけを戻すことはできません。戻すときは、ブロック編集の「直前に戻す」で新しい方から順に戻してください。`, true);
        return;
      }
      if (res && res.ok === false && res.stale) {
        // 保存のあとで外（VS Code など）から書き換えられたファイルは、黙って上書きしない
        const again = typeof window.confirm === 'function' && window.confirm(
          `次のファイルは、保存のあとで外（VS Code など）から書き換えられています：${(res.stale_files || []).join('、')}\n` +
          '戻すと、その書き換えは消えます。それでも保存前の内容に戻しますか？');
        if (!again) {
          setStatus(`戻すのをやめました（外で書き換えられたファイル：${(res.stale_files || []).join('、')}）。`, true);
          return;
        }
        res = await deps.api('/api/renpy/blocks/undo', {...payload, force: true});
      }
      closeSourceEditor(true);
      setQuickUndo(null);
      await loadBundle({keepBookmark: true});
      const lost = (res.missing || []).length ? `戻せなかったファイル：${res.missing.join('、')}（退避が見つかりません）。` : '';
      setStatus(`${(res.files || []).length > 1 ? `${res.files.length}個のファイル（${res.files.join('、')}）` : (res.file || 'ファイル')} を保存前の内容に戻しました。${lost}`, Boolean(lost));
    } catch (e) {
      setStatus(e.message || String(e), true);
    }
  }

  function confirmDiscardEdits(actionLabel) {
    if (srcEditDirty()) {
      const ok = typeof window.confirm === 'function'
        ? window.confirm(`デバッグ欄のソース編集が保存されていません。「${actionLabel}」を行うと、その内容は失われます。続けますか？`)
        : false;
      if (!ok) return false;
      closeSourceEditor(true);
    }
    if (window.AdvBlocks && typeof window.AdvBlocks.confirmDiscardIfDirty === 'function') {
      return window.AdvBlocks.confirmDiscardIfDirty(actionLabel);
    }
    return true;
  }

  function syncAutoReload() {
    clearInterval(autoReloadTimer);
    autoReloadTimer = null;
    const dlg = $('#advPreviewDialog');
    const cb = $('#advPrevAutoReload');
    if (!dlg?.open || !cb?.checked || !workspace) return;
    autoReloadTimer = setInterval(async () => {
      if (!dlg.open || !cb.checked || !workspace || !bundle) return;
      if (window.AdvBlocks?.isVoiceBusy?.()) return;
      try {
        const q = new URLSearchParams({workspace, project});
        const ver = await deps.api('/api/renpy/preview/version?' + q.toString());
        if (ver.revision && ver.revision !== bundle.revision) {
          if (bundleLoading || window.AdvBlocks?.isVoiceBusy?.()) return;
          if (srcEditDirty()) {
            setStatus('ファイルの外部更新を検知しましたが、デバッグ欄のソース編集が未保存のため自動再読込を保留しています。', false);
            return;
          }
          if (window.AdvBlocks?.isDirty?.()) {
            setStatus('ファイルの外部更新を検知しましたが、ブロック編集に未保存の変更があるため自動再読込を保留しています（保存または破棄後に「再読込」してください）。', false);
            return;
          }
          await loadBundle({keepBookmark: true});
          setStatus('ファイルの更新を検知したため、現在の位置を保ったまま再読込しました。', false);
        }
      } catch {
        // Ignore transient poll errors while files are mid-save
      }
    }, AUTO_RELOAD_MS);
  }

  // v1.10.190.137: fill the browser window (default) or the old fixed size; remembered per browser.
  const MAX_STORAGE_KEY = 'lomulra-lenquira-adv-maximized';

  function readMaximized() {
    try {
      const v = window.localStorage?.getItem(MAX_STORAGE_KEY);
      return v === null || v === undefined ? true : v === '1';
    } catch {
      return true;
    }
  }

  function applyMaximized(on, save = false) {
    $('#advPreviewDialog')?.classList.toggle('adv-max', Boolean(on));
    const btn = $('#advPrevMax');
    if (btn) {
      btn.textContent = on ? '🗗 元の大きさ' : '⛶ 最大化';
      btn.setAttribute?.('aria-pressed', String(Boolean(on)));
    }
    if (save) {
      try { window.localStorage?.setItem(MAX_STORAGE_KEY, on ? '1' : '0'); } catch {}
    }
  }

  // v1.10.190.137: the right-hand work panel can be dragged wider or narrower. Its width is kept as a
  // fraction of the window (separately for デバッグ and for the other tabs) and remembered per browser.
  const SIDE_STORAGE_KEY = 'lomulra-lenquira-adv-side-ratio-v1';
  const SIDE_MIN_RATIO = 0.15;
  const SIDE_MAX_RATIO = 0.75;
  const SIDE_VARS = {debug: '--adv-side-w', wide: '--adv-side-wide-w'};

  function clampSideRatio(r) {
    const n = Number(r);
    return Number.isFinite(n) ? Math.max(SIDE_MIN_RATIO, Math.min(SIDE_MAX_RATIO, n)) : null;
  }

  function readSideRatios() {
    try {
      const parsed = JSON.parse(window.localStorage?.getItem(SIDE_STORAGE_KEY) || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function sideMode() {
    return $('#advPrevSide')?.classList?.contains('adv-side-wide') ? 'wide' : 'debug';
  }

  function setSideVar(mode, ratio) {
    const style = $('#advPrevSide')?.style;
    if (!style || typeof style.setProperty !== 'function') return;
    if (ratio === null) style.removeProperty?.(SIDE_VARS[mode]);
    else style.setProperty(SIDE_VARS[mode], `${(ratio * 100).toFixed(2)}%`);
  }

  function applySideRatios(ratios = readSideRatios()) {
    for (const mode of Object.keys(SIDE_VARS)) {
      const raw = ratios[mode];
      setSideVar(mode, raw === undefined || raw === null ? null : clampSideRatio(raw));
    }
  }

  function saveSideRatio(mode, ratio) {
    const all = readSideRatios();
    if (ratio === null) delete all[mode];
    else all[mode] = Math.round(ratio * 10000) / 10000;
    try { window.localStorage?.setItem(SIDE_STORAGE_KEY, JSON.stringify(all)); } catch {}
    applySideRatios(all);
  }

  function initSplitter() {
    const sp = $('#advPrevSplitter');
    const body = sp?.parentElement;
    if (!sp || !body || typeof body.getBoundingClientRect !== 'function') return;
    let drag = null;
    const ratioAt = clientX => {
      const rect = body.getBoundingClientRect();
      return rect.width > 0 ? clampSideRatio((rect.right - clientX) / rect.width) : null;
    };
    const finish = () => {
      if (!drag) return;
      const done = drag;
      drag = null;
      sp.classList.remove('dragging');
      $('#advPreviewDialog')?.classList.remove('adv-resizing');
      if (done.ratio !== null) saveSideRatio(done.mode, done.ratio);
    };
    sp.addEventListener('pointerdown', ev => {
      if (ev.button !== undefined && ev.button !== 0) return;
      ev.preventDefault();
      drag = {mode: sideMode(), ratio: null};
      try { sp.setPointerCapture?.(ev.pointerId); } catch {}
      sp.classList.add('dragging');
      $('#advPreviewDialog')?.classList.add('adv-resizing');
    });
    sp.addEventListener('pointermove', ev => {
      if (!drag) return;
      const r = ratioAt(ev.clientX);
      if (r === null) return;
      drag.ratio = r;
      setSideVar(drag.mode, r);
    });
    sp.addEventListener('pointerup', finish);
    sp.addEventListener('pointercancel', finish);
    sp.addEventListener('lostpointercapture', finish);
    sp.addEventListener('dblclick', () => saveSideRatio(sideMode(), null));
    sp.addEventListener('keydown', ev => {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      ev.preventDefault();
      ev.stopPropagation?.();
      const side = $('#advPrevSide');
      const total = body.getBoundingClientRect().width;
      if (!side || !(total > 0)) return;
      const nowRatio = side.getBoundingClientRect().width / total;
      saveSideRatio(sideMode(), clampSideRatio(nowRatio + (ev.key === 'ArrowLeft' ? 0.02 : -0.02)));
    });
  }

  async function open(opts = {}) {
    const dlg = $('#advPreviewDialog');
    if (!dlg) return;
    applyMaximized(readMaximized());
    applySideRatios();
    await fetchPreviewState();
    if (!prefsApplied) applySavedPrefs();
    renderRecentSelect();
    if (opts.workspace) {
      workspace = opts.workspace;
      if (opts.project !== undefined) project = opts.project;
    } else if (!workspace) {
      const lastRec = getLastExistingRecent();
      if (lastRec) {
        workspace = lastRec.workspace;
        project = lastRec.project || '';
      }
    }
    paused = true;
    pauseResume = null;
    stageActive = false;
    updateModeButtons();
    if (!dlg.open) dlg.showModal();
    // VOICEVOXエンジンが起動していれば声一覧を先に取っておく（待たない・失敗しても何も出さない）。
    try { window.AdvBlocks?.prefetchVoicevoxSpeakers?.()?.catch?.(() => {}); } catch (_) { /* 声一覧の先読みはプレビューを止めない */ }
    await loadBundle({restoreSaved: true, fallbackToRecent: Boolean(opts.fallbackToRecent || !opts.workspace)});
    renderMarks();
    syncAutoReload();
    // 作品を開けなかった（初めて・最近の作品が無い）ときは、作品づくりの入口（制作タブ）を出す
    if (!bundle || !projects.length) window.AdvBlocks?.setTab?.('make');
  }

  function close(force = false) {
    if (!force && !confirmDiscardEdits('閉じる')) return false;
    chapterLimit = null;
    flushBookmarkNow();
    stopTimers({keepPaused: true});
    stopAudio();
    window.AdvBlocks?.stopVoicePolling?.();
    window.AdvWorkflow?.stopPreview?.();
    window.AdvFlowchart?.setExpanded?.(false);
    const dlg = $('#advPreviewDialog');
    if (dlg?.open) dlg.close();
    return true;
  }

  function init(options) {
    deps = options;
    const dlg = $('#advPreviewDialog');
    if (!dlg) return;

    $('#advPrevClose')?.addEventListener('click', () => close(false));
    dlg.addEventListener('cancel', ev => {
      if (window.AdvFlowchart?.isExpanded?.()) {
        ev.preventDefault();
        window.AdvFlowchart.setExpanded(false);
        return;
      }
      if (lastSnap?.current?.type === 'movie' || lastSnap?.current?.type === 'credits') {
        ev.preventDefault();
        advanceOrFinishTyping();
        return;
      }
      if (!confirmDiscardEdits('閉じる')) ev.preventDefault();
    });
    dlg.addEventListener('close', () => {
      flushBookmarkNow();
      stopTimers({keepPaused: true});
      stopAudio();
      window.AdvBlocks?.stopVoicePolling?.();
      window.AdvWorkflow?.stopPreview?.();
      window.AdvFlowchart?.setExpanded?.(false);
    });
    dlg.addEventListener('pointerdown', ev => {
      const inStage = Boolean(ev.target?.closest?.('#advPrevStage'));
      stageActive = inStage;
      if (!inStage) { clearTimeout(autoReadTimer); autoReadTimer = null; }
      if (!paused) unlockPendingAudio();
    });
    dlg.addEventListener('focusin', ev => {
      if (!ev.target?.closest?.('#advPrevStage')) {
        stageActive = false;
        clearTimeout(autoReadTimer); autoReadTimer = null;
      }
    });
    dlg.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' && (lastSnap?.current?.type === 'movie' || lastSnap?.current?.type === 'credits')) {
        ev.preventDefault();
        advanceOrFinishTyping();
        return;
      }
      const tag = ev.target?.tagName;
      if (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A', 'SUMMARY'].includes(tag) || ev.target?.isContentEditable) return;
      if (ev.target?.closest?.('#advPrevSide')) return;
      if (!stageActive) return;
      unlockPendingAudio();
      if (ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); advanceOrFinishTyping(); }
      else if (ev.key === 'Backspace') { ev.preventDefault(); if (!paused && engine) renderStage(engine.back(), {fromBack: true}); }
      else if (lastSnap?.current?.type === 'menu' && /^[1-9]$/.test(ev.key)) {
        const idx = Number(ev.key) - 1;
        if (!paused && idx < lastSnap.current.choices.length) { ev.preventDefault(); renderStage(engine.choose(idx)); }
      }
    });

    $('#advPrevStage')?.addEventListener('click', () => {
      stageActive = true;
      advanceOrFinishTyping();
    });
    $('#advPrevInput')?.addEventListener('click', ev => ev.stopPropagation());
    $('#advPrevInputOk')?.addEventListener('click', ev => { ev.stopPropagation(); submitNameInput(); });
    $('#advPrevInputField')?.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); ev.stopPropagation(); submitNameInput(); }
    });
    $('#advPrevPersistentReset')?.addEventListener('click', () => {
      if (!engine) return;
      if (!window.confirm('この作品の周回データ（persistent・実績・既読の画像とラベル）を消しますか？')) return;
      renderStage(engine.resetPersistent(), {sameStep: true});
    });
    $('#advPrevBacklog')?.addEventListener('click', ev => ev.stopPropagation());
    $('#advPrevPause')?.addEventListener('click', () => {
      if (!engine) return;
      setPaused(!paused);
    });
    $('#advPrevNext')?.addEventListener('click', () => advanceOrFinishTyping({allowWhilePaused: true}));
    $('#advPrevBack')?.addEventListener('click', () => {
      if (!engine) return;
      if (paused) setPaused(false, {resumeMedia: true});
      renderStage(engine.back(), {fromBack: true});
    });
    $('#advPrevRestart')?.addEventListener('click', () => {
      chapterLimit = null;
      stopTimers({keepPaused: false});
      stageActive = true;
      resetStageTransitionState();
      if (engine && bundle) {
        renderStage(engine.start(bundle.start_label, false));
        flushBookmarkNow();
        syncAutoReload();
      }
    });

    $('#advPrevAuto')?.addEventListener('click', () => {
      if (paused) setPaused(false, {resumeMedia: true});
      if (skipMode) { clearInterval(skipTimer); skipTimer = null; skipMode = false; }
      autoMode = !autoMode;
      updateModeButtons();
      clearTimeout(autoReadTimer);
      if (autoMode) stageActive = true;
      if (autoMode && typingDone && engine && lastSnap?.current?.type === 'say') {
        scheduleAutoRead();
      }
    });

    $('#advPrevSkip')?.addEventListener('click', () => {
      if (paused) setPaused(false, {resumeMedia: true});
      if (autoMode) { clearTimeout(autoReadTimer); autoMode = false; }
      skipMode = !skipMode;
      updateModeButtons();
      clearInterval(skipTimer);
      if (skipMode) {
        skipTimer = setInterval(() => {
          if (!skipMode || !engine || !lastSnap) { clearInterval(skipTimer); skipTimer = null; return; }
          if (lastSnap.current?.type === 'say' || lastSnap.current?.type === 'pause') {
            renderStage(engine.next());
          } else {
            clearInterval(skipTimer); skipTimer = null; skipMode = false; updateModeButtons();
          }
        }, SKIP_MS);
      }
    });

    $('#advPrevReload')?.addEventListener('click', () => {
      if (!confirmDiscardEdits('再読込')) return;
      loadBundle({keepBookmark: true});
    });
    $('#advPrevAutoReload')?.addEventListener('change', () => {
      syncAutoReload();
      scheduleSavePrefs();
    });
    $('#advPrevRecent')?.addEventListener('change', async ev => {
      const key = ev.target.value || '';
      if (key) await openRecentProject(key);
    });
    $('#advPrevForgetRecent')?.addEventListener('click', async () => {
      const sel = $('#advPrevRecent');
      const key = sel?.value || (workspace ? makeProjectKey(workspace, project) : '');
      if (key) await removeRecentEntry(key);
    });
    $('#advPrevProject')?.addEventListener('change', async ev => {
      if (!confirmDiscardEdits('プロジェクト切替')) {
        ev.target.value = project;
        return;
      }
      await flushBookmarkNow();
      stopAudio();
      project = ev.target.value || '';
      await loadBundle({restoreSaved: true});
      syncAutoReload();
    });
    $('#advPrevLabel')?.addEventListener('change', ev => {
      if (engine && ev.target.value) {
        chapterLimit = null;
        if (paused) setPaused(false, {resumeMedia: false});
        resetStageTransitionState();
        renderStage(engine.start(ev.target.value, true));
        window.AdvBlocks?.syncContext?.({labelChanged: true});
      }
    });
    $('#advPrevTextLang')?.addEventListener('change', ev => {
      previewTextLang = ev.target.value || '';
      if (lastSnap) renderStage(lastSnap, {sameStep: true});
    });
    $('#advPrevVoiceLang')?.addEventListener('change', ev => {
      previewVoiceLang = ev.target.value || '';
      if (lastSnap) applyAudio(lastSnap, {sameStep: false, voiceOnly: true});
    });

    $('#advPrevPickFolder')?.addEventListener('click', async () => {
      if (!confirmDiscardEdits('フォルダー切替')) return;
      try {
        const picked = await deps.api('/api/pick', {kind: 'folder', initial: workspace || ''});
        if (picked?.path) {
          await flushBookmarkNow();
          stopAudio();
          workspace = picked.path;
          project = '';
          await loadBundle({restoreSaved: true});
          syncAutoReload();
        }
      } catch (e) {
        setStatus(e.message || String(e), true);
      }
    });

    const syncMuteIcon = () => {
      const btn = $('#advPrevMute');
      if (btn) btn.textContent = muted ? '🔇' : '🔊';
    };
    $('#advPrevMute')?.addEventListener('click', () => {
      muted = !muted;
      syncMuteIcon();
      syncLiveVolumes();
      scheduleSavePrefs();
    });
    const bindVolSlider = (selector, channel) => {
      const input = $(selector);
      if (!input) return;
      volumes[channel] = clamp01(Number(input.value));
      input.addEventListener('input', ev => {
        const v = clamp01(Number(ev.target.value));
        volumes[channel] = v;
        if (muted && v > 0) {
          muted = false;
          syncMuteIcon();
          syncLiveVolumes();
          scheduleSavePrefs();
          return;
        }
        syncLiveVolumes(channel);
        scheduleSavePrefs();
      });
    };
    bindVolSlider('#advPrevVolBgm', 'bgm');
    bindVolSlider('#advPrevVolSe', 'se');
    bindVolSlider('#advPrevVolVoice', 'voice');
    $('#advPrevVol')?.addEventListener('input', ev => {
      const v = clamp01(Number(ev.target.value));
      volumes.bgm = volumes.se = volumes.voice = v;
      muted = v === 0;
      syncMuteIcon();
      syncLiveVolumes();
      scheduleSavePrefs();
    });

    $('#advPrevToggleDebug')?.addEventListener('click', () => {
      $('#advPrevSide')?.classList.toggle('hidden');
    });
    $('#advPrevToggleBacklog')?.addEventListener('click', () => {
      const panel = $('#advPrevBacklog');
      if (!panel) return;
      panel.classList.toggle('hidden');
      if (!panel.classList.contains('hidden') && lastSnap) renderDebug(lastSnap);
    });
    $('#advPrevBacklogClose')?.addEventListener('click', ev => {
      ev.stopPropagation();
      $('#advPrevBacklog')?.classList.add('hidden');
    });

    const quoteHandler = () => {
      if (!engine || !deps?.quoteToChat) return;
      const text = engine.quoteText();
      if (!close(false)) return;
      deps.quoteToChat(text);
    };
    $('#advPrevQuoteChat')?.addEventListener('click', quoteHandler);
    $('#advPrevQuoteChatSide')?.addEventListener('click', quoteHandler);
    initSplitter();
    applySideRatios();
    $('#advPrevMax')?.addEventListener('click', () => {
      const on = !$('#advPreviewDialog')?.classList.contains('adv-max');
      applyMaximized(on, true);
    });
    $('#advPrevLineVoiceGen')?.addEventListener('click', async () => {
      if (!engine || !lastSnap || !workspace) return;
      if (srcEditDirty()) { setStatus('ソース編集が未保存です。先に「保存して反映」を押してください。', true); return; }
      if (window.AdvBlocks?.isDirty?.()) { setStatus('ブロック編集に未保存の変更があります。先に「保存して反映」を押してください。', true); return; }
      if (window.AdvBlocks?.isVoiceBusy?.()) { setStatus('他のボイス処理が実行中です。完了してから再実行してください。', true); return; }
      const loc = lastSnap.location || {};
      if (lastSnap.current?.type !== 'say' || !loc.file || !Number(loc.line)) {
        setStatus('現在表示中の行はセリフではないため、音声を生成できません。', true);
        return;
      }
      const dlg = $('#advVoiceApprovalDlg');
      if (typeof window.AdvBlocks?.openLocalVoiceReview === 'function' && dlg && typeof dlg.showModal === 'function') {
        await window.AdvBlocks.openLocalVoiceReview({
          local_mode: 'items',
          items: [{file: loc.file, line: Number(loc.line)}],
        });
        return;
      }
      const btn = $('#advPrevLineVoiceGen');
      if (btn) { btn.disabled = true; btn.textContent = '生成中…'; }
      setStatus('この行の音声を生成しています…', false);
      try {
        const res = await deps.api('/api/renpy/voice/generate', {
          workspace,
          project: project || '',
          mode: 'items',
          items: [{file: loc.file, line: Number(loc.line)}],
          sync: true,
        });
        clearBlobCache();
        await loadBundle({keepBookmark: true});
        if (res.failed > 0 && res.errors?.length) {
          setStatus(`この行の音声生成に失敗しました: ${res.errors[0].error}`, true);
        } else {
          setStatus(`この行の音声を生成しました（${loc.file}:${loc.line}）。`, false);
        }
      } catch (e) {
        setStatus(e.message || String(e), true);
      } finally {
        if (btn) { btn.textContent = '🎙 この行の音声を生成'; btn.disabled = !(lastSnap?.current?.type === 'say' && lastSnap?.location?.file); }
      }
    });
    $('#advPrevLineVoiceDel')?.addEventListener('click', async () => {
      if (!engine || !lastSnap || !workspace) return;
      if (srcEditDirty()) { setStatus('ソース編集が未保存です。先に「保存して反映」を押してください。', true); return; }
      if (window.AdvBlocks?.isDirty?.()) { setStatus('ブロック編集に未保存の変更があります。先に「保存して反映」を押してください。', true); return; }
      if (window.AdvBlocks?.isVoiceBusy?.()) { setStatus('他のボイス処理が実行中です。完了してから再実行してください。', true); return; }
      const loc = lastSnap.location || {};
      if (lastSnap.current?.type !== 'say' || !loc.file || !Number(loc.line) || !lastSnap.voice?.path) {
        setStatus('この行には削除できる音声がありません。', false);
        return;
      }
      if (!window.confirm(`この行（${loc.file}:${loc.line}）の音声を削除しますか？`)) return;
      const btn = $('#advPrevLineVoiceDel');
      if (btn) btn.disabled = true;
      try {
        const res = await deps.api('/api/renpy/voice/delete', {
          workspace,
          project: project || '',
          mode: 'items',
          items: [{file: loc.file, line: Number(loc.line)}],
        });
        clearBlobCache();
        await loadBundle({keepBookmark: true});
        setStatus(`この行の音声を削除しました（${res.removed_lines || 0}行）。`, false);
      } catch (e) {
        setStatus(e.message || String(e), true);
      } finally {
        if (btn) btn.disabled = !(lastSnap?.current?.type === 'say' && lastSnap?.voice?.path);
      }
    });
    $('#advPrevSrcEdit')?.addEventListener('click', () => {
      if (srcEdit) closeSourceEditor(false);
      else openSourceEditor();
    });
    $('#advPrevSrcFile')?.addEventListener('change', async ev => {
      const next = String(ev.target.value || '');
      if (srcEditDirty()) {
        const ok = typeof window.confirm === 'function' ? window.confirm('ファイルを切り替えると、保存していない編集は破棄されます。続けますか？') : false;
        if (!ok) { ev.target.value = srcTargetFile || ''; return; }
      }
      const wasEditing = Boolean(srcEdit);
      if (srcEdit) closeSourceEditor(true);
      srcTargetFile = next;
      srcTargetLine = 1;
      if (next && !Array.isArray(bundle?.sources?.[next])) {
        try { await ensureSourceLines(next); } catch (e) { setStatus(`${next} を読み込めませんでした: ${e.message || e}`, true); }
      }
      if (wasEditing && next) {
        openSourceEditorAt(next, 1, {switchToDebug: false});
      } else if (lastSnap) {
        renderDebug(lastSnap);
      }
    });
    $('#advPrevSrcSave')?.addEventListener('click', () => { saveSourceEdit(); });
    $('#advPrevSrcDiff')?.addEventListener('click', () => { showSourceDiff(); });
    $('#advPrevSrcUndo')?.addEventListener('click', () => { undoSourceEdit(); });
    $('#advPrevSrcUndoQuick')?.addEventListener('click', () => { undoSourceEdit({quick: true}); });
    $('#advPrevSrcCancel')?.addEventListener('click', () => { closeSourceEditor(false); });
    $('#advPrevSrcSpan')?.addEventListener('change', ev => {
      if (!srcEdit) return;
      if (srcEditDirty()) {
        const ok = typeof window.confirm === 'function' ? window.confirm('範囲を変えると、保存していない編集は破棄されます。続けますか？') : false;
        if (!ok) { ev.target.value = String(srcEdit.span || 'label'); return; }
      }
      fillSourceEditor(srcEdit.file, srcEdit.center, getSrcEditSpan());
    });
    $('#advPrevSrcText')?.addEventListener('keydown', ev => {
      if ((ev.ctrlKey || ev.metaKey) && String(ev.key || '').toLowerCase() === 's') {
        ev.preventDefault();
        ev.stopPropagation?.();
        saveSourceEdit();
      }
    });
    $('#advPrevWordQuery')?.addEventListener('input', renderWordSearch);
    $('#advPrevWordScope')?.addEventListener('change', renderWordSearch);
    // 検索欄の「⇄ 置換」（一括置換）
    window.AdvReplace?.init?.({
      api: (...args) => deps.api(...args),
      getContext: () => ({workspace, project}),
      currentFile: () => srcTargetFile || lastSnap?.location?.file || bundle?.labels?.[bundle?.start_label]?.file || '',
      canWrite: () => {
        if (srcEditDirty()) { setStatus('デバッグ欄の編集が保存されていません。先に保存するか閉じてから置き換えてください。', true); return false; }
        if (window.AdvBlocks?.isDirty?.()) { setStatus('ブロック編集に未保存の変更があります。先に「保存して反映」を押してから置き換えてください。', true); return false; }
        return true;
      },
      jumpToHit: hit => jumpToSearchHit(hit),
      afterApply: async () => { closeSourceEditor(true); await loadBundle({keepBookmark: true}); },
      setStatus: (msg, isErr) => setStatus(msg, isErr),
    });
    $('#advPrevWordClear')?.addEventListener('click', () => {
      const inp = $('#advPrevWordQuery');
      if (inp) { inp.value = ''; inp.focus?.(); }
      renderWordSearch();
    });
    $('#advPrevWordQuery')?.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        if (!lastWordHits.length) renderWordSearch();
        if (lastWordHits.length) {
          lastWordHitIdx = (lastWordHitIdx + 1) % lastWordHits.length;
          jumpToSearchHit(lastWordHits[lastWordHitIdx]);
        }
      }
    });
    $('#advPrevSlotSave')?.addEventListener('click', () => { saveSlot(); });
    $('#advPrevSlotName')?.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); saveSlot(); }
    });

    $('#advPrevNative')?.addEventListener('click', () => {
      if (tryState.running) stopNativeTry();
      else openNativeTry();
    });
    $('#advPrevTryScreen')?.addEventListener('change', updateTryScreenHint);
    $('#advPrevTryScreenEdit')?.addEventListener('click', () => {
      const name = $('#advPrevTryScreen')?.value || '';
      const sc = (bundle?.screens || []).find(x => x.name === name);
      if (!sc || !sc.file) {
        setStatus('編集する画面（screen）が見つかりません。', true);
        return;
      }
      openSourceEditorAt(sc.file, sc.line || 1, {
        span: 'label',
        statusMsg: `画面 \`${sc.name}\`（${sc.file}:${sc.line || 1}）をソース編集で開きました。保存後、すぐ横の「開く」で実機確認できます。`,
      });
    });
    $('#advPrevTryScreenOpen')?.addEventListener('click', () => {
      const name = $('#advPrevTryScreen')?.value || '';
      if (!name) return;
      openNativeTry({screen: name, args: $('#advPrevTryArgs')?.value || ''});
    });
    $('#advPrevTryArgs')?.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); $('#advPrevTryScreenOpen')?.click(); }
    });

    $('#advPrevOpenBuild')?.addEventListener('click', () => {
      const ws = workspace, proj = project;
      if (!close(false)) return;
      deps?.openBuild?.({workspace: ws, project: proj});
    });

    if (window.AdvBlocks && typeof window.AdvBlocks.init === 'function') {
      window.AdvBlocks.init({
        api: (...args) => deps.api(...args),
        getContext: () => ({
          workspace,
          project,
          label: lastSnap?.location?.label || bundle?.start_label || '',
          file: lastSnap?.location?.file || '',
          line: Number(lastSnap?.location?.line) || 0,
        }),
        jumpToLabel: (lbl, opts = {}) => {
          if (engine && lbl && bundle?.labels?.[lbl]) {
            chapterLimit = null;
            resetStageTransitionState();
            renderStage(engine.start(lbl, true));
            if (!opts.silentSync) window.AdvBlocks?.syncContext?.({labelChanged: true});
          }
        },
        jumpToLine,
        reloadPreview: opts => loadBundle(opts),
        openProject: async (wsPath, projRel = '') => {
          await flushBookmarkNow();
          stopAudio();
          stopCredits();
          srcTargetFile = '';
          srcTargetLine = 1;
          workspace = wsPath;
          project = projRel || '';
          await loadBundle({restoreSaved: false});
          syncAutoReload();
        },
        fetchAssetBlobUrl,
        clearBlobCache,
        fetchVoiceTestBlobUrl,
        quoteToChat: text => {
          if (!deps?.quoteToChat) return;
          close(true);
          deps.quoteToChat(text);
        },
        setNotice: (msg, isErr) => setStatus(msg, isErr),
      });
    }
    // デバッグ欄「現在位置のソース」の「✏ 編集」にも補完（候補）を付ける
    if (window.AdvComplete && $('#advPrevSrcText')) {
      window.AdvComplete.attach($('#advPrevSrcText'), {getCatalog: () => window.AdvBlocks?.getCatalog?.() || {}, mode: 'code'});
      window.AdvHighlight?.attach?.($('#advPrevSrcText'), {getCatalog: () => window.AdvBlocks?.getCatalog?.() || {}, toggleHost: document.querySelector('#advPrevSrcEditor .adv-src-editor-head')});
      $('#advPrevSrcText').addEventListener('focus', () => { window.AdvBlocks?.ensureCatalog?.(); });
    }
    // 制作タブ（作品づくりの手順）
    if (window.AdvWorkflow && typeof window.AdvWorkflow.init === 'function') {
      window.AdvWorkflow.init({
        api: (...args) => deps.api(...args),
        getContext: () => ({workspace, project, loaded: Boolean(bundle && projects.length),
          label: lastSnap?.location?.label || bundle?.start_label || ''}),
        recentProjects: () => (previewState.recent || []).map(r => ({
          key: r.key, workspace: r.workspace, project: r.project || '', exists: r.exists !== false,
          title: r.title || String(r.workspace || '').split(/[\\/]/).filter(Boolean).pop() || '(無題)',
        })),
        openRecent: key => openRecentProject(key),
        pickFolder: () => $('#advPrevPickFolder')?.click(),
        // opts.chapter = {title, labels}：その章の外へ出たら止める。opts.play：一時停止を解いて再生する
        jumpToLabel: (lbl, opts = {}) => {
          if (!(engine && lbl && bundle?.labels?.[lbl])) return false;
          const labels = Array.isArray(opts.chapter?.labels) ? opts.chapter.labels.filter(n => bundle.labels[n]) : [];
          chapterLimit = labels.length ? {title: String(opts.chapter.title || ''), labels: new Set(labels)} : null;
          resetStageTransitionState();
          renderStage(engine.start(lbl, true));
          if (opts.play) {
            stageActive = true;
            if (paused) setPaused(false, {resumeMedia: true});
            if (chapterLimit) setStatus(`「${chapterLimit.title}」だけを再生しています（章の外へ出たら止まります）。`, false, {persist: true});
          }
          return true;
        },
        openSourceFile: (file, line = 1, opts = {}) => openSourceEditorAt(file, line, opts),
        openNativeTry: opts => openNativeTry(opts || {}),
        fetchAssetBlobUrl,
        // チャットへ依頼文を入れる（プレビューを閉じる。未保存の変更があれば閉じてよいか確かめる）
        quoteToChat: text => {
          if (!deps?.quoteToChat) return false;
          if (!close(false)) return false;
          deps.quoteToChat(text);
          return true;
        },
        openBuild: () => $('#advPrevOpenBuild')?.click(),
        reloadPreview: opts => loadBundle(opts),
        setNotice: (msg, isErr) => setStatus(msg, isErr),
      });
    }
  }

  // 最近の作品を開く（上の「最近のADVプロジェクト」と制作タブの両方から使う）
  async function openRecentProject(key) {
    const target = (previewState.recent || []).find(r => r.key === key);
    if (!target) return false;
    if (!confirmDiscardEdits('プロジェクト切替')) {
      renderRecentSelect();
      return false;
    }
    await flushBookmarkNow();
    stopAudio();
    srcTargetFile = '';
    srcTargetLine = 1;
    workspace = target.workspace;
    project = target.project || '';
    await loadBundle({restoreSaved: true});
    syncAutoReload();
    return true;
  }

  return {init, open, close, createEngine, evalExpr, interpolateText, parseRichSegments, parseTextTiming, parseTransition,
    fadeAudio, makeProjectKey, flattenAtl, compileAtlSteps, resolveAtlChain, atlStateToCss, composeLayered, mergeLayeredAttrs,
    searchSources, computeLabelLineRange, computeSourceBlockRange, openSourceFile: openSourceEditorAt};
})();
