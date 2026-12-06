/* Lomulra Lenquira — Standalone HTML5 Visual Novel Player (runs directly via file:// or any web host) */
(() => {
  'use strict';

  const STORY = window.__LOMULRA_STORY__;
  const CORE = window.AdvPreview;
  const $ = s => document.querySelector(s);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  if (!STORY || !CORE || typeof CORE.createEngine !== 'function') {
    const root = document.getElementById('vnStage') || document.body;
    root.textContent = 'ゲームの読み込みに失敗しました（story_data.js / adv_engine.js を確認してください）。';
    return;
  }

  const GAME_OPTS = (STORY.game_options && typeof STORY.game_options === 'object') ? STORY.game_options : null;
  const I18N = (STORY.i18n && typeof STORY.i18n === 'object') ? STORY.i18n : null;
  const I18N_CFG = (I18N && I18N.config && typeof I18N.config === 'object') ? I18N.config : null;
  const SAVE_SLOTS = (GAME_OPTS && [6, 12, 18, 24].includes(Number(GAME_OPTS.save_slots))) ? Number(GAME_OPTS.save_slots) : 12;
  const SAVE_KEY = 'lomulra_web_saves::' + (STORY.save_key || STORY.build_name || 'game');
  const PERSIST_KEY = 'lomulra_web_persist::' + (STORY.save_key || STORY.build_name || 'game');
  const SEEN_KEY = 'lomulra_web_seen::' + (STORY.save_key || STORY.build_name || 'game');
  const CFG_KEY = 'lomulra_web_cfg::' + (STORY.save_key || STORY.build_name || 'game');

  function detectBrowserLang(allowed, fallback) {
    const list = Array.isArray(allowed) ? allowed : [];
    if (!list.length) return fallback;
    try {
      const langs = (Array.isArray(navigator?.languages) && navigator.languages.length)
        ? navigator.languages
        : [navigator?.language || ''];
      for (const raw of langs) {
        const s = String(raw || '').trim().toLowerCase().replace(/-/g, '_');
        if (!s) continue;
        if (list.includes(s)) return s;
        if (s.startsWith('zh_tw') || s.startsWith('zh_hk') || s.startsWith('zh_mo') || s.includes('hant')) {
          if (list.includes('zh_hant')) return 'zh_hant';
        }
        if (s.startsWith('zh')) {
          if (list.includes('zh_hans')) return 'zh_hans';
          if (list.includes('zh_hant')) return 'zh_hant';
        }
        const prefix = s.split('_')[0];
        if (list.includes(prefix)) return prefix;
      }
    } catch {}
    return fallback;
  }

  const SRC_LANG = I18N_CFG?.source_lang || 'ja';
  const TEXT_LANGS = Array.isArray(I18N_CFG?.text_languages) && I18N_CFG.text_languages.length ? I18N_CFG.text_languages : [SRC_LANG];
  const VOICE_LANGS = Array.isArray(I18N_CFG?.voice_languages) && I18N_CFG.voice_languages.length ? I18N_CFG.voice_languages : [SRC_LANG];
  const INIT_TEXT_LANG = I18N_CFG
    ? (I18N_CFG.default_text_lang === 'auto' ? detectBrowserLang(TEXT_LANGS, SRC_LANG) : (TEXT_LANGS.includes(I18N_CFG.default_text_lang) ? I18N_CFG.default_text_lang : SRC_LANG))
    : SRC_LANG;
  const INIT_VOICE_LANG = (I18N_CFG && VOICE_LANGS.includes(I18N_CFG.default_voice_lang)) ? I18N_CFG.default_voice_lang : SRC_LANG;

  const _optNum = (v, lo, hi, fb) => (v != null && Number.isFinite(Number(v))) ? Math.max(lo, Math.min(hi, Number(v))) : fb;
  const DEFAULT_CFG = {
    textSpeed: GAME_OPTS ? _optNum(GAME_OPTS.default_text_cps, 0, 120, 42) : 42,
    autoWaitMs: GAME_OPTS ? Math.max(400, Math.min(4000, Math.round(_optNum(GAME_OPTS.default_afm_time, 1, 30, 12) * 120))) : 1400,
    bgmVol: GAME_OPTS ? _optNum(GAME_OPTS.default_music_vol, 0, 100, 85) / 100 : 0.85,
    seVol: GAME_OPTS ? _optNum(GAME_OPTS.default_sfx_vol, 0, 100, 95) / 100 : 0.95,
    voiceVol: GAME_OPTS ? _optNum(GAME_OPTS.default_voice_vol, 0, 100, 100) / 100 : 1.0,
    muted: false,
    mobileRotate: true,
    skipUnread: GAME_OPTS ? Boolean(GAME_OPTS.allow_skip_unseen) : false,
    textLang: INIT_TEXT_LANG,
    voiceLang: INIT_VOICE_LANG,
  };

  function loadJson(key, fallback) {
    try {
      const raw = window.localStorage?.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch {
      return fallback;
    }
  }
  function saveJson(key, value) {
    try { window.localStorage?.setItem(key, JSON.stringify(value)); } catch {}
  }

  let cfg = {...DEFAULT_CFG, ...loadJson(CFG_KEY, {})};
  if (!TEXT_LANGS.includes(cfg.textLang)) cfg.textLang = INIT_TEXT_LANG;
  if (!VOICE_LANGS.includes(cfg.voiceLang)) cfg.voiceLang = INIT_VOICE_LANG;

  function activeTl() {
    if (!I18N || !cfg.textLang || cfg.textLang === SRC_LANG) return null;
    return I18N.translations?.[cfg.textLang] || null;
  }
  function tUi(key, fallback) {
    if (!I18N) return fallback;
    const tl = activeTl();
    if (tl && tl.ui && tl.ui[key]) return tl.ui[key];
    const defs = I18N.ui_defaults?.[cfg.textLang];
    if (defs && defs[key]) return defs[key];
    return fallback;
  }
  function trMeta(key, fallback) {
    const tl = activeTl();
    return (tl && tl.meta && tl.meta[key]) ? tl.meta[key] : fallback;
  }
  function trSpeaker(whoId, speakerName) {
    const tl = activeTl();
    if (!tl) return speakerName || '';
    if (whoId && tl.characters_by_id?.[whoId]) return tl.characters_by_id[whoId];
    if (speakerName && tl.characters_by_src?.[speakerName]) return tl.characters_by_src[speakerName];
    return speakerName || '';
  }
  function trLineText(text, loc) {
    const tl = activeTl();
    if (!tl || !text) return text || '';
    if (loc && loc.file && loc.line) {
      const hit = tl.lines_by_loc?.[`${loc.file}:${loc.line}`];
      if (hit) return hit;
    }
    return tl.lines_by_src?.[text] || text;
  }
  function trChoiceText(text) {
    const tl = activeTl();
    if (!tl || !text) return text || '';
    return tl.choices_by_src?.[text] || text;
  }
  function trCreditText(text) {
    const tl = activeTl();
    if (!tl || !text) return text || '';
    return tl.credits_by_src?.[text] || text;
  }
  function resolveVoiceForLang(rawPath) {
    const p = String(rawPath || '').trim();
    if (!p || !I18N || !cfg.voiceLang || cfg.voiceLang === SRC_LANG) return p;
    const vmap = I18N.voice_by_lang?.[cfg.voiceLang];
    if (vmap && typeof vmap === 'object') {
      const hit = vmap[p.toLowerCase()];
      if (hit) return hit;
    }
    if (I18N_CFG?.voice_fallback === 'silent') return '';
    return p;
  }

  let seenLines = loadJson(SEEN_KEY, {});
  let voiceByLine = new Map();
  let engine = null;
  let lastSnap = null;
  let mode = 'title'; // 'title' | 'play'
  let autoMode = false;
  let skipMode = false;
  let typingTimer = null;
  let typingFullSegments = null;
  let typingDone = true;
  let autoTimer = null;
  let skipTimer = null;
  let fadeSeq = 0;
  let fadeInProgress = false;
  let pendingAfterFade = null;
  let movieSeq = 0;
  let creditsTimer = null;
  let currentBgKey = '';
  let currentSprites = new Map();
  let bgmAudio = null;
  let bgmPath = '';
  let titleBgmPlaying = false;
  let voiceAudio = null;
  let voiceDoneCallbacks = [];
  let voicePlaying = false;
  let seAudios = new Set();
  let audioUnlocked = false;
  let audioGateActive = false;
  // 利用者が一度でも画面に触れた・キーを押したか（自動再生の取り消し判定に使う）。
  let userGestured = false;
  let toastTimer = null;
  let titleFxRaf = 0;
  let titleFxMode = 'none';
  let titleUiResolved = {};

  function setDataAttr(node, camelKey, val) {
    if (!node) return;
    if (node.dataset) {
      node.dataset[camelKey] = val;
    } else if (typeof node.setAttribute === 'function') {
      const kebab = camelKey.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
      node.setAttribute('data-' + kebab, val);
    }
  }

  function resolveTitleUi(raw) {
    const src = (raw && typeof raw === 'object') ? raw : {};
    const legacyLayout = ['left', 'center', 'right', 'bottom'].includes(src.layout) ? src.layout : 'left';
    const legacyMap = {
      left: {title_pos: 'top_left', menu_pos: 'bottom_left'},
      center: {title_pos: 'top_center', menu_pos: 'bottom_center'},
      right: {title_pos: 'top_right', menu_pos: 'bottom_right'},
      bottom: {title_pos: 'top_center', menu_pos: 'bottom_row'},
    };
    const base = legacyMap[legacyLayout] || legacyMap.left;
    const pick = (v, list, fb) => list.includes(v) ? v : fb;
    return {
      layout: legacyLayout,
      title_pos: pick(src.title_pos, ['top_left', 'middle_left', 'bottom_left', 'top_center', 'center', 'top_right', 'middle_right', 'bottom_right'], base.title_pos),
      title_size: pick(src.title_size, ['sm', 'md', 'lg'], 'md'),
      menu_pos: pick(src.menu_pos, ['under_title', 'under_title_row', 'bottom_left', 'middle_left', 'middle_center', 'bottom_right', 'middle_right', 'bottom_center', 'bottom_row'], base.menu_pos),
      title_menu_gap: pick(src.title_menu_gap, ['tight', 'normal', 'wide'], 'normal'),
      bg_movie: typeof src.bg_movie === 'string' ? src.bg_movie.trim() : '',
      bg_anim: pick(src.bg_anim, ['none', 'zoom_in', 'zoom_out', 'pan_lr', 'float'], 'none'),
      fx: pick(src.fx, ['none', 'sparkles', 'snow', 'embers', 'rain', 'scanlines'], 'none'),
      intro_anim: pick(src.intro_anim, ['none', 'fade', 'slide_up', 'zoom_drop', 'type_glow'], 'none'),
      scrim: pick(src.scrim, ['auto', 'soft', 'strong', 'none'], 'auto'),
      chara_image: typeof src.chara_image === 'string' ? src.chara_image.trim() : '',
      chara_pos: pick(src.chara_pos, ['left', 'center', 'right'], 'right'),
      chara_anim: pick(src.chara_anim, ['none', 'breathe', 'slide_in'], 'none'),
      logo: typeof src.logo === 'string' ? src.logo.trim() : '',
      show_version: src.show_version !== false,
      show_about: src.show_about !== false,
      show_about_btn: src.show_about_btn !== false,
      show_quit_btn: src.show_quit_btn !== false,
      start_label: typeof src.start_label === 'string' ? src.start_label : '',
      continue_label: typeof src.continue_label === 'string' ? src.continue_label : '',
      config_label: typeof src.config_label === 'string' ? src.config_label : '',
      about_label: typeof src.about_label === 'string' ? src.about_label : '',
      quit_label: typeof src.quit_label === 'string' ? src.quit_label : '',
    };
  }

  function prefersReducedMotion() {
    try {
      return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    } catch {
      return false;
    }
  }

  function triggerTitleIntro() {
    const ts = $('#vnTitleScreen');
    if (!ts) return;
    ts.classList?.remove?.('vn-intro-run');
    try { void ts.offsetWidth; } catch {}
    ts.classList?.add?.('vn-intro-run');
  }

  function stopTitleFx() {
    if (titleFxRaf && typeof window.cancelAnimationFrame === 'function') {
      try { window.cancelAnimationFrame(titleFxRaf); } catch {}
    }
    titleFxRaf = 0;
    titleFxMode = 'none';
    const cv = $('#vnTitleFx');
    if (cv) {
      cv.classList?.add?.('hidden');
      try {
        const ctx = cv.getContext?.('2d');
        if (ctx) ctx.clearRect(0, 0, cv.width || 0, cv.height || 0);
      } catch {}
    }
  }

  function startTitleFx(fxMode) {
    stopTitleFx();
    const m = String(fxMode || 'none');
    if (!['sparkles', 'snow', 'embers', 'rain'].includes(m)) return;
    if (prefersReducedMotion()) return;
    const cv = $('#vnTitleFx');
    if (!cv || typeof cv.getContext !== 'function' || typeof window.requestAnimationFrame !== 'function') return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;

    const W = 960;
    const H = 540;
    cv.width = W;
    cv.height = H;
    cv.classList?.remove?.('hidden');
    titleFxMode = m;

    const count = m === 'rain' ? 60 : (m === 'snow' ? 46 : 36);
    const particles = [];
    for (let i = 0; i < count; i++) {
      particles.push({
        x: Math.random() * W,
        y: Math.random() * H,
        r: m === 'snow' ? (1.5 + Math.random() * 3.0) : (m === 'sparkles' ? (1.5 + Math.random() * 4.2) : (1.2 + Math.random() * 2.4)),
        vx: m === 'rain' ? (-2.2 - Math.random() * 1.4) : (m === 'snow' ? ((Math.random() - 0.5) * 0.6) : ((Math.random() - 0.5) * 0.45)),
        vy: m === 'rain' ? (11 + Math.random() * 7) : (m === 'embers' ? (-0.7 - Math.random() * 1.3) : (m === 'snow' ? (0.55 + Math.random() * 1.1) : (-0.25 - Math.random() * 0.45))),
        phase: Math.random() * Math.PI * 2,
        len: m === 'rain' ? (14 + Math.random() * 14) : 0,
      });
    }

    let prevTs = 0;
    const tick = (ts) => {
      if (mode !== 'title' || titleFxMode !== m) {
        titleFxRaf = 0;
        return;
      }
      const dt = prevTs ? Math.min(2.5, (ts - prevTs) / 16.67) : 1;
      prevTs = ts;
      ctx.clearRect(0, 0, W, H);
      for (const p of particles) {
        p.phase += 0.03 * dt;
        p.x += (p.vx + (m === 'snow' ? Math.sin(p.phase) * 0.45 : (m === 'embers' ? Math.sin(p.phase * 1.4) * 0.35 : 0))) * dt;
        p.y += p.vy * dt;
        if (p.y > H + 20) { p.y = -20; p.x = Math.random() * W; }
        if (p.y < -20) { p.y = H + 20; p.x = Math.random() * W; }
        if (p.x < -20) p.x = W + 20;
        if (p.x > W + 20) p.x = -20;

        if (m === 'rain') {
          ctx.strokeStyle = 'rgba(195, 224, 255, 0.42)';
          ctx.lineWidth = 1.15;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.x + p.vx * 1.8, p.y + p.len);
          ctx.stroke();
        } else if (m === 'snow') {
          const alpha = 0.45 + 0.35 * Math.sin(p.phase);
          ctx.fillStyle = `rgba(244, 250, 255, ${alpha.toFixed(2)})`;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fill();
        } else if (m === 'embers') {
          const alpha = 0.42 + 0.48 * (0.5 + 0.5 * Math.sin(p.phase * 2));
          ctx.fillStyle = `rgba(255, 168, 86, ${alpha.toFixed(2)})`;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fill();
        } else {
          const alpha = 0.22 + 0.52 * (0.5 + 0.5 * Math.sin(p.phase * 1.3));
          ctx.fillStyle = `rgba(255, 236, 184, ${alpha.toFixed(2)})`;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      titleFxRaf = window.requestAnimationFrame(tick);
    };
    titleFxRaf = window.requestAnimationFrame(tick);
  }

  function startTitleMediaAndFx() {
    const vid = $('#vnTitleVideo');
    if (vid && titleUiResolved.bg_movie && !vid.classList?.contains?.('hidden')) {
      try {
        const p = vid.play?.();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {}
    }
    startTitleFx(titleUiResolved.fx || 'none');
    triggerTitleIntro();
  }

  function stopTitleMediaAndFx() {
    stopTitleFx();
    const vid = $('#vnTitleVideo');
    if (vid) {
      try { vid.pause?.(); } catch {}
    }
  }

  function assetUrl(rel) {
    if (!rel) return '';
    const clean = String(rel).replace(/^\/+/, '');
    const enc = clean.split('/').map(seg => encodeURIComponent(seg)).join('/');
    return 'assets/' + enc;
  }

  function showToast(msg) {
    const t = $('#vnToast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
  }

  function effVol(ch) {
    if (cfg.muted) return 0;
    if (ch === 'bgm') return Math.max(0, Math.min(1, Number(cfg.bgmVol) || 0));
    if (ch === 'se') return Math.max(0, Math.min(1, Number(cfg.seVol) || 0));
    if (ch === 'voice') return Math.max(0, Math.min(1, Number(cfg.voiceVol) || 0));
    return 1;
  }

  function syncAudioVolumes() {
    if (bgmAudio) {
      const target = effVol('bgm') * (bgmAudio._baseVol ?? 1);
      bgmAudio.muted = Boolean(cfg.muted || target <= 0);
      if (typeof CORE.fadeAudio === 'function') CORE.fadeAudio(bgmAudio, target, target, 0);
      else bgmAudio.volume = target;
    }
    if (voiceAudio) {
      const vTarget = effVol('voice') * (voiceAudio._baseVol ?? 1);
      voiceAudio.muted = Boolean(cfg.muted || vTarget <= 0);
      voiceAudio.volume = vTarget;
    }
    for (const a of seAudios) {
      const sTarget = effVol('se') * (a._baseVol ?? 1);
      a.muted = Boolean(cfg.muted || sTarget <= 0);
      a.volume = sTarget;
    }
    const mv = $('#vnMovieVideo');
    if (mv) {
      const mvVol = effVol('bgm') > 0 ? Math.max(effVol('bgm'), effVol('voice')) : effVol('voice');
      mv.muted = Boolean(cfg.muted || mvVol <= 0);
      mv.volume = mvVol;
    }
    const muteBtn = $('#vnMuteBtn');
    if (muteBtn) muteBtn.textContent = cfg.muted ? tUi('audio_off', '🔇 消音') : tUi('audio_on', '🔊 音声');
  }

  function showAudioGate() {
    const gate = $('#vnAudioGate');
    const title = $('#vnTitleScreen');
    if (!gate || !title || mode !== 'title' || audioUnlocked) return;
    audioGateActive = true;
    gate.classList.remove('hidden', 'leaving');
    title.classList.add('audio-gated');
  }

  function hideAudioGateImmediate() {
    audioGateActive = false;
    $('#vnTitleScreen')?.classList.remove('audio-gated');
    const gate = $('#vnAudioGate');
    if (gate) gate.classList.add('hidden');
  }

  function dismissAudioGate(ev) {
    if (!audioGateActive) return;
    ev?.preventDefault?.();
    ev?.stopPropagation?.();
    audioGateActive = false;
    unlockAudio();
    $('#vnTitleScreen')?.classList.remove('audio-gated');
    triggerTitleIntro();
    const gate = $('#vnAudioGate');
    if (gate) {
      gate.classList.add('leaving');
      setTimeout(() => {
        gate.classList.add('hidden');
        gate.classList.remove('leaving');
      }, 250);
    }
  }

  // 自動再生がまだ許されていないかを、音を出さずに見積もる。
  // iPad/iPhone の Safari は「音量0（実質ミュート）の再生」なら play() を成功させるため、
  // 試しに鳴らして成否を見るだけでは判定できない。成功扱いでゲートを消したあと
  // 音量を上げる段階で止められ、タイトルが無音のまま「タップして開始」も出なくなる。
  function autoplayLikelyBlocked() {
    try {
      if (navigator.userActivation && navigator.userActivation.hasBeenActive) return false;
      if (typeof navigator.getAutoplayPolicy === 'function') {
        const policy = navigator.getAutoplayPolicy('mediaelement');
        if (policy === 'allowed') return false;
        if (policy === 'disallowed' || policy === 'allowed-muted') return true;
      }
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (typeof Ctx !== 'function') return false;
      const ctx = new Ctx();
      const blocked = ctx.state === 'suspended';
      try { ctx.close?.(); } catch {}
      return blocked;
    } catch {
      return false;
    }
  }

  function tryAutoplayTitleBgm() {
    if (!STORY.main_menu_music || cfg.muted || audioUnlocked || mode !== 'title') return;
    // Show gate immediately to prevent title-menu flicker if autoplay is blocked;
    // hide immediately without flicker if the browser allows autoplay (e.g. portal Run Game).
    showAudioGate();
    // 自動再生が止められている見込みなら、試し再生をせずゲート（タップして開始）を残す。
    if (autoplayLikelyBlocked()) return;
    const a = new Audio(assetUrl(STORY.main_menu_music));
    a.loop = true;
    a._baseVol = 1.0;
    // 音量0から上げる演出はしない（音量0の再生はSafariで「許可済み」と誤判定されるため）。
    const initTarget = effVol('bgm') * a._baseVol;
    a.muted = Boolean(cfg.muted || initTarget <= 0);
    a.volume = initTarget;
    bgmAudio = a;
    bgmPath = STORY.main_menu_music;
    const revertToGate = () => {
      if (bgmAudio !== a || userGestured || mode !== 'title') return;
      try { a.pause(); a.src = ''; } catch {}
      bgmAudio = null;
      bgmPath = '';
      audioUnlocked = false;
      titleBgmPlaying = false;
      showAudioGate();
    };
    const p = a.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (bgmAudio !== a) return;
        audioUnlocked = true;
        titleBgmPlaying = true;
        hideAudioGateImmediate();
        const liveTarget = effVol('bgm') * a._baseVol;
        a.muted = Boolean(cfg.muted || liveTarget <= 0);
        a.volume = liveTarget;
        // 再生成功と返っても実際には進んでいない場合（無音）は、ゲートを出し直す。
        setTimeout(() => {
          if (bgmAudio === a && (a.paused || (a.readyState >= 2 && a.currentTime <= 0))) revertToGate();
        }, 900);
      }).catch(() => {
        if (bgmAudio !== a) return;
        // 試し再生の失敗が返る前に利用者がタップしていたら、その操作で鳴らし直す。
        if (audioUnlocked) {
          a.play().catch(() => {});
          return;
        }
        try { a.pause(); a.src = ''; } catch {}
        bgmAudio = null;
        bgmPath = '';
        // Keep #vnAudioGate visible so user gets a clear Click/Tap-to-Start experience
      });
    } else {
      audioUnlocked = true;
      titleBgmPlaying = true;
      hideAudioGateImmediate();
    }
  }

  function unlockAudio() {
    if (audioUnlocked) return;
    audioUnlocked = true;
    if (mode === 'title' && STORY.main_menu_music && !titleBgmPlaying) {
      playBgm(STORY.main_menu_music, {loop: true, volume: 1.0, fadein: 0.6});
      titleBgmPlaying = true;
    } else if (bgmAudio && bgmAudio.paused && bgmPath) {
      bgmAudio.play().catch(() => {});
    }
  }

  function stopBgm(fadeout = 0) {
    if (!bgmAudio) return;
    const old = bgmAudio;
    bgmAudio = null;
    bgmPath = '';
    titleBgmPlaying = false;
    const fadeSec = Number(fadeout) || 0;
    if (fadeSec > 0.02 && typeof CORE.fadeAudio === 'function') {
      CORE.fadeAudio(old, old.volume, 0, fadeSec, () => {
        try { old.pause(); old.src = ''; } catch {}
      });
    } else {
      try { old.pause(); old.src = ''; } catch {}
    }
  }

  function playBgm(relPath, opts = {}) {
    if (!relPath) { stopBgm(opts.fadeout || 0.3); return; }
    if (bgmPath === relPath && bgmAudio) {
      const nextBase = opts.volume ?? 1;
      if (bgmAudio._baseVol !== nextBase) {
        bgmAudio._baseVol = nextBase;
        const target = effVol('bgm') * bgmAudio._baseVol;
        bgmAudio.muted = Boolean(cfg.muted || target <= 0);
        if (typeof CORE.fadeAudio === 'function') CORE.fadeAudio(bgmAudio, bgmAudio.volume, target, 0.15);
        else bgmAudio.volume = target;
      }
      if (bgmAudio.paused) bgmAudio.play().catch(() => {});
      return;
    }
    stopBgm(opts.fadeout || 0.25);
    const a = new Audio(assetUrl(relPath));
    a.loop = opts.loop !== false;
    a._baseVol = opts.volume ?? 1;
    const fadeInSec = Number(opts.fadein) || 0;
    const canFade = fadeInSec > 0.02 && typeof CORE.fadeAudio === 'function';
    const target = effVol('bgm') * a._baseVol;
    a.muted = Boolean(cfg.muted || target <= 0);
    a.volume = canFade ? 0 : target;
    bgmAudio = a;
    bgmPath = relPath;
    const p = a.play();
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (bgmAudio !== a) return;
        const liveTarget = effVol('bgm') * a._baseVol;
        a.muted = Boolean(cfg.muted || liveTarget <= 0);
        if (canFade) CORE.fadeAudio(a, 0, liveTarget, fadeInSec);
        else a.volume = liveTarget;
      }).catch(() => {});
    } else if (canFade) {
      CORE.fadeAudio(a, 0, target, fadeInSec);
    }
  }

  function stopVoice() {
    if (voiceAudio) {
      try { voiceAudio.pause(); voiceAudio.src = ''; } catch {}
      voiceAudio = null;
    }
    voicePlaying = false;
    voiceDoneCallbacks = [];
  }

  function playVoice(voiceItem) {
    stopVoice();
    if (!voiceItem || voiceItem.stop) return;
    const rawRelPath = typeof voiceItem === 'string' ? voiceItem : voiceItem.path;
    const relPath = resolveVoiceForLang(rawRelPath);
    if (!relPath) return;
    const a = new Audio(assetUrl(relPath));
    a._baseVol = typeof voiceItem === 'object' ? (voiceItem.volume ?? 1) : 1;
    const vTarget = effVol('voice') * a._baseVol;
    a.muted = Boolean(cfg.muted || vTarget <= 0);
    a.volume = vTarget;
    voiceAudio = a;
    voicePlaying = true;
    const finish = () => {
      if (voiceAudio !== a) return;
      voicePlaying = false;
      const cbs = voiceDoneCallbacks.splice(0);
      for (const fn of cbs) { try { fn(); } catch {} }
    };
    a.addEventListener('ended', finish, {once: true});
    a.addEventListener('error', finish, {once: true});
    const p = a.play();
    if (p && typeof p.catch === 'function') p.catch(finish);
  }

  function playSe(sfx) {
    if (!sfx) return;
    if (sfx.stop) {
      for (const a of seAudios) { try { a.pause(); a.src = ''; } catch {} }
      seAudios.clear();
      return;
    }
    if (!sfx.path) return;
    const a = new Audio(assetUrl(sfx.path));
    a._baseVol = sfx.volume ?? 1;
    a.loop = Boolean(sfx.loop);
    const sTarget = effVol('se') * a._baseVol;
    a.muted = Boolean(cfg.muted || sTarget <= 0);
    a.volume = sTarget;
    seAudios.add(a);
    const cleanup = () => seAudios.delete(a);
    if (!a.loop) {
      a.addEventListener('ended', cleanup, {once: true});
      a.addEventListener('error', cleanup, {once: true});
    }
    a.play().catch(cleanup);
  }

  function clearStepTimers() {
    if (typingTimer) { clearTimeout(typingTimer); typingTimer = null; }
    if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
    if (skipTimer) { clearTimeout(skipTimer); skipTimer = null; }
  }

  function setAutoMode(on) {
    autoMode = Boolean(on);
    if (autoMode) skipMode = false;
    syncModeBadges();
    if (autoMode && typingDone) scheduleAutoOrSkip();
  }

  function setSkipMode(on) {
    skipMode = Boolean(on);
    if (skipMode) autoMode = false;
    syncModeBadges();
    if (skipMode) scheduleAutoOrSkip();
  }

  function syncModeBadges() {
    $('#vnQmAuto')?.classList.toggle('active', autoMode);
    $('#vnQmSkip')?.classList.toggle('active', skipMode);
    const pill = $('#vnModePill');
    if (pill) {
      if (skipMode) { pill.textContent = 'SKIP >>'; pill.classList.remove('hidden'); }
      else if (autoMode) { pill.textContent = 'AUTO'; pill.classList.remove('hidden'); }
      else { pill.classList.add('hidden'); }
    }
  }

  function persistNow() {
    if (!engine || typeof engine.getPersistent !== 'function') return;
    saveJson(PERSIST_KEY, engine.getPersistent());
  }

  function lineKey(loc) {
    if (!loc || !loc.file || !loc.line) return '';
    return `${loc.file}:${loc.line}`;
  }
  function isCurrentLineSeen(snap) {
    const k = lineKey(snap?.location);
    return Boolean(k && seenLines[k]);
  }
  function markCurrentLineSeen(snap) {
    const k = lineKey(snap?.location);
    if (k && !seenLines[k]) {
      seenLines[k] = 1;
      saveJson(SEEN_KEY, seenLines);
    }
  }

  // ---- Save / Load storage ----
  function readSaves() {
    const raw = loadJson(SAVE_KEY, {slots: {}, quick: null});
    return {
      slots: raw.slots && typeof raw.slots === 'object' ? raw.slots : {},
      quick: raw.quick && typeof raw.quick === 'object' ? raw.quick : null,
    };
  }
  function writeSaves(db) { saveJson(SAVE_KEY, db); }

  function buildSaveRecord() {
    if (!engine || !lastSnap) return null;
    const bm = engine.exportBookmark();
    const cur = lastSnap.current;
    let excerpt = '';
    if (cur && cur.type === 'say') {
      const who = cur.speaker ? cur.speaker + '「' : '';
      const close = cur.speaker ? '」' : '';
      const plain = String(cur.plain ?? cur.text ?? '').replace(/\s+/g, ' ').trim();
      excerpt = who + plain.slice(0, 46) + (plain.length > 46 ? '…' : '') + close;
    } else if (cur && cur.type === 'menu') {
      excerpt = '[選択肢] ' + (cur.choices?.[0]?.text || '');
    } else {
      excerpt = lastSnap.location?.label || STORY.title;
    }
    return {
      savedAt: Date.now(),
      label: lastSnap.location?.label || '',
      excerpt,
      bookmark: bm,
    };
  }

  function latestSaveRecord() {
    const db = readSaves();
    let best = db.quick || null;
    for (const rec of Object.values(db.slots)) {
      if (rec && (!best || (rec.savedAt || 0) > (best.savedAt || 0))) best = rec;
    }
    return best;
  }

  function saveToSlot(slotId) {
    const rec = buildSaveRecord();
    if (!rec) return false;
    const db = readSaves();
    if (slotId === 'quick') {
      db.quick = rec;
      writeSaves(db);
      showToast('クイックセーブしました');
      return true;
    }
    if (db.slots[slotId] && !window.confirm(`スロット ${slotId} に上書き保存しますか？`)) return false;
    db.slots[slotId] = rec;
    writeSaves(db);
    showToast(`スロット ${slotId} に保存しました`);
    return true;
  }

  function loadFromRecord(rec) {
    if (!rec || !rec.bookmark) { showToast('セーブデータがありません'); return false; }
    stopMovie();
    stopCredits();
    clearStepTimers();
    setAutoMode(false);
    setSkipMode(false);
    ensureEngine();
    const res = engine.resumeBookmark(rec.bookmark);
    if (!res || !res.snap) { showToast('セーブデータを読み込めませんでした'); return false; }
    enterPlayMode();
    currentBgKey = '';
    currentSprites.clear();
    $('#vnBgLayer').replaceChildren();
    $('#vnSpriteLayer').replaceChildren();
    renderSnapshot(res.snap, {fromLoad: true});
    showToast('ロードしました');
    return true;
  }

  function ensureEngine() {
    if (engine) return engine;
    const savedPersist = loadJson(PERSIST_KEY, null);
    engine = CORE.createEngine(STORY, {
      persistent: savedPersist || undefined,
      onPersistent: p => saveJson(PERSIST_KEY, p),
    });
    return engine;
  }

  // ---- Rich segments & typewriter ----
  function appendSegment(container, seg) {
    if (!seg) return;
    if (seg.ruby) {
      const rb = document.createElement('ruby');
      rb.append(document.createTextNode(seg.text || ''));
      const rt = document.createElement('rt');
      rt.textContent = seg.ruby;
      rb.append(rt);
      container.append(rb);
      return;
    }
    const hasStyle = seg.b || seg.i || seg.u || seg.s || seg.color || seg.size;
    if (!hasStyle) {
      container.append(document.createTextNode(seg.text || ''));
      return;
    }
    const sp = document.createElement('span');
    if (seg.b) sp.style.fontWeight = '700';
    if (seg.i) sp.style.fontStyle = 'italic';
    if (seg.u || seg.s) sp.style.textDecoration = [seg.u ? 'underline' : '', seg.s ? 'line-through' : ''].filter(Boolean).join(' ');
    if (seg.color) sp.style.color = seg.color;
    if (seg.size) sp.style.fontSize = seg.size;
    sp.textContent = seg.text || '';
    container.append(sp);
  }

  function appendRichSegments(container, segments) {
    for (const seg of (segments || [])) appendSegment(container, seg);
  }

  function appendRichText(container, rawText) {
    const segs = CORE.parseRichSegments ? CORE.parseRichSegments(rawText || '') : [{text: rawText || ''}];
    appendRichSegments(container, segs);
  }

  function finishTypingImmediately() {
    if (typingDone) return false;
    clearTimeout(typingTimer);
    typingTimer = null;
    typingDone = true;
    const box = $('#vnDialogueText');
    if (box && typingFullSegments != null) {
      box.replaceChildren();
      appendRichSegments(box, typingFullSegments);
    }
    $('#vnNextIndicator')?.classList.remove('hidden');
    if (lastSnap?.current?.noWait) {
      setTimeout(() => { if (mode === 'play') stepNext(); }, 30);
      return true;
    }
    scheduleAutoOrSkip();
    return true;
  }

  function startTypewriter(cur, instantText = false) {
    clearTimeout(typingTimer);
    typingTimer = null;
    const box = $('#vnDialogueText');
    if (!box) return;
    const segs = Array.isArray(cur.segments) ? cur.segments : (CORE.parseRichSegments ? CORE.parseRichSegments(cur.text || '') : [{text: cur.text || ''}]);
    typingFullSegments = segs;

    const allZeroCps = segs.length > 0 && segs.every(s => s.cps === 0);
    const instant = Boolean(instantText) || skipMode || Number(cfg.textSpeed) <= 0 || allZeroCps;
    if (instant) {
      box.replaceChildren();
      appendRichSegments(box, segs);
      typingDone = true;
      $('#vnNextIndicator')?.classList.remove('hidden');
      if (cur.noWait) {
        typingTimer = setTimeout(() => { if (mode === 'play') stepNext(); }, 40);
      } else {
        scheduleAutoOrSkip();
      }
      return;
    }

    const units = [];
    for (const seg of segs) {
      if (seg.ruby) {
        units.push(seg);
      } else {
        for (const ch of Array.from(seg.text || '')) {
          units.push({...seg, text: ch});
        }
      }
    }
    box.replaceChildren();
    typingDone = false;
    $('#vnNextIndicator')?.classList.add('hidden');
    const baseCps = Math.max(10, Number(cfg.textSpeed) || 42);
    const fastAt = typeof cur.fastAt === 'number' ? cur.fastAt : 0;
    let idx = 0;

    // Show `{fast}` prefix immediately
    while (idx < fastAt && idx < units.length) {
      appendSegment(box, units[idx++]);
    }

    const tick = () => {
      if (idx >= units.length) {
        typingDone = true;
        typingTimer = null;
        $('#vnNextIndicator')?.classList.remove('hidden');
        if (cur.noWait) {
          typingTimer = setTimeout(() => { if (mode === 'play') stepNext(); }, 60);
        } else {
          scheduleAutoOrSkip();
        }
        return;
      }
      const u = units[idx++];
      appendSegment(box, u);
      const unitCps = (typeof u.cps === 'number' && u.cps >= 0) ? u.cps : baseCps;
      if (unitCps === 0) {
        tick();
        return;
      }
      const stepMs = Math.max(8, Math.round(1000 / unitCps));
      const delay = (u.text === '。' || u.text === '！' || u.text === '？') ? Math.min(220, stepMs * 3) : stepMs;
      typingTimer = setTimeout(tick, delay);
    };
    tick();
  }

  function scheduleAutoOrSkip() {
    clearTimeout(autoTimer); autoTimer = null;
    clearTimeout(skipTimer); skipTimer = null;
    if (mode !== 'play' || !lastSnap) return;
    const cur = lastSnap.current;
    if (!cur || (cur.type !== 'say' && cur.type !== 'pause')) return;

    if (skipMode) {
      const canSkip = cfg.skipUnread || isCurrentLineSeen(lastSnap);
      if (!canSkip) {
        setSkipMode(false);
        return;
      }
      skipTimer = setTimeout(() => { if (mode === 'play' && skipMode) stepNext(); }, 75);
      return;
    }

    if (autoMode && typingDone) {
      const wait = Math.max(300, Number(cfg.autoWaitMs) || 1400);
      const go = () => {
        if (!autoMode || mode !== 'play') return;
        autoTimer = setTimeout(() => { if (autoMode && mode === 'play') stepNext(); }, wait);
      };
      if (voicePlaying) {
        voiceDoneCallbacks.push(go);
      } else {
        go();
      }
    }
  }

  // ---- Visual rendering ----
  function makeAssetEl(asset, cls) {
    if (!asset) return null;
    if (asset.type === 'solid') {
      const d = el('div', cls);
      d.style.background = asset.color || '#000';
      return d;
    }
    if (asset.type === 'layered' && Array.isArray(asset.layers)) {
      const wrap = el('div', 'vn-sprite-layered');
      for (const layer of asset.layers) {
        if (layer.type === 'file' && layer.path) {
          const img = document.createElement('img');
          img.src = assetUrl(layer.path);
          img.alt = '';
          wrap.append(img);
        }
      }
      return wrap;
    }
    if (asset.type === 'file' && asset.path) {
      const img = document.createElement('img');
      img.className = cls || '';
      img.src = assetUrl(asset.path);
      img.alt = '';
      return img;
    }
    return null;
  }

  function renderBackground(bg, transition) {
    const layer = $('#vnBgLayer');
    if (!layer) return;
    const asset = bg ? (bg.asset || bg) : null;
    const key = asset ? JSON.stringify(asset) : '';
    if (key === currentBgKey && layer.children.length > 0) return;
    currentBgKey = key;

    const node = makeAssetEl(asset, 'vn-bg-node');
    if (!node) { layer.replaceChildren(); return; }

    const tr = transition ? CORE.parseTransition(transition) : null;
    if (tr && tr.kind === 'dissolve' && layer.children.length > 0) {
      node.style.opacity = '0';
      node.style.transition = `opacity ${Math.max(0.15, tr.dur || 0.4)}s ease`;
      layer.append(node);
      requestAnimationFrame(() => { node.style.opacity = '1'; });
      setTimeout(() => {
        while (layer.children.length > 1) layer.firstChild.remove();
      }, Math.round((tr.dur || 0.4) * 1000) + 60);
    } else {
      layer.replaceChildren(node);
    }
  }

  function applyAtlToSlot(slot, sp) {
    if (!sp.atlMode) return;
    const sw = STORY.screen_width || 1280;
    const sh = STORY.screen_height || 720;
    const chain = CORE.resolveAtlChain(sp.at || [], sp.atl, STORY.transforms || {});
    if (!chain || !chain.length) return;
    const target = slot.firstElementChild;
    if (!target) return;
    const flat = CORE.flattenAtl(chain);
    const compiled = CORE.compileAtlSteps(flat, sw, sh);
    if (compiled && compiled.staticState) {
      const css = CORE.atlStateToCss(compiled.staticState, 'sprite', sw, sh);
      Object.assign(target.style, css);
    }
    if (compiled && compiled.keyframes && compiled.keyframes.length > 1 && typeof target.animate === 'function') {
      try {
        target.animate(compiled.keyframes, {
          duration: Math.max(100, compiled.totalMs || 500),
          iterations: compiled.repeat ? Infinity : 1,
          fill: 'forwards',
        });
      } catch {}
    }
  }

  function syncSpriteScale(content, slot) {
    if (!content || !slot) return;
    const sh = Number(STORY.screen_height) || 720;
    const img = content.tagName === 'IMG' ? content : content.querySelector?.('img');
    if (!img) return;
    const apply = () => {
      const nh = img.naturalHeight || 0;
      const nw = img.naturalWidth || 0;
      if (nh > 0 && sh > 0) {
        const pct = Math.min(100, (nh / sh) * 100);
        slot.style.setProperty('--vn-sprite-h', pct.toFixed(3) + '%');
        if (nw > 0) slot.style.setProperty('--vn-sprite-ar', `${nw} / ${nh}`);
      }
    };
    if (img.complete && img.naturalHeight > 0) apply();
    else img.addEventListener('load', apply, {once: true});
  }

  function renderSprites(spritesList, transition) {
    const layer = $('#vnSpriteLayer');
    if (!layer) return;
    const list = Array.isArray(spritesList) ? spritesList : Object.values(spritesList || {});
    const wantedTags = new Set(list.map(sp => sp.tag));

    for (const [tag, entry] of [...currentSprites.entries()]) {
      if (!wantedTags.has(tag)) {
        entry.slot.remove();
        currentSprites.delete(tag);
      }
    }

    const tr = transition ? CORE.parseTransition(transition) : null;
    for (const sp of list) {
      const tag = sp.tag;
      const sig = JSON.stringify({asset: sp.asset, pos: sp.pos, at: sp.at, atl: sp.atl});
      const existing = currentSprites.get(tag);
      if (existing && existing.sig === sig) continue;

      const slot = existing ? existing.slot : el('div', 'vn-sprite-slot');
      slot.className = 'vn-sprite-slot ' + (sp.atlMode ? 'pos-atl' : ('pos-' + (sp.pos || 'center')));

      const content = makeAssetEl(sp.asset, '');
      if (!content) {
        slot.remove();
        currentSprites.delete(tag);
        continue;
      }
      syncSpriteScale(content, slot);

      if (sp.atlMode) {
        const wrap = el('div', 'vn-atl-wrap');
        wrap.append(content);
        slot.replaceChildren(wrap);
        applyAtlToSlot(slot, sp);
      } else if (existing && content.tagName === 'IMG' && existing.slot.firstElementChild?.tagName === 'IMG') {
        const oldImg = existing.slot.firstElementChild;
        const swap = () => {
          if (currentSprites.get(tag)?.slot === slot) {
            syncSpriteScale(content, slot);
            slot.replaceChildren(content);
          }
        };
        if (content.complete && content.naturalWidth > 0) {
          swap();
        } else {
          content.onload = swap;
          content.onerror = swap;
          if (!oldImg.parentNode) slot.replaceChildren(oldImg);
        }
      } else {
        slot.replaceChildren(content);
        if (!existing && tr && tr.kind === 'dissolve') {
          slot.style.setProperty('--vn-dur', Math.max(0.15, tr.dur || 0.3) + 's');
          slot.classList.add('fade-in');
        }
      }

      if (!existing) layer.append(slot);
      currentSprites.set(tag, {sig, slot});
    }
  }

  // ---- Movie & Credits ----
  function stopMovie() {
    movieSeq += 1;
    const layer = $('#vnMovieLayer');
    const vid = $('#vnMovieVideo');
    if (vid) {
      try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch {}
    }
    layer?.classList.add('hidden');
    $('#vnStage')?.classList.remove('playing-movie');
  }

  function playMovie(relPath) {
    stopMovie();
    stopVoice();
    stopBgm(0.15);
    const seq = ++movieSeq;
    const layer = $('#vnMovieLayer');
    const vid = $('#vnMovieVideo');
    const skipBtn = $('#vnMovieSkipBtn');
    if (!layer || !vid || !relPath) { stepNext(); return; }
    layer.classList.remove('hidden');
    $('#vnStage')?.classList.add('playing-movie');
    skipBtn?.classList.remove('dim');
    setTimeout(() => { if (seq === movieSeq) skipBtn?.classList.add('dim'); }, 2500);
    vid.src = assetUrl(relPath);
    vid.muted = Boolean(cfg.muted);
    vid.volume = Math.max(effVol('bgm'), effVol('voice'));
    const done = () => {
      if (seq !== movieSeq) return;
      stopMovie();
      stepNext();
    };
    vid.onended = done;
    vid.onerror = done;
    const p = vid.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => {
        if (seq !== movieSeq) return;
        vid.muted = true;
        vid.play().catch(done);
      });
    }
  }

  function stopCredits() {
    if (creditsTimer) { clearTimeout(creditsTimer); creditsTimer = null; }
    $('#vnCreditsLayer')?.classList.add('hidden');
    $('#vnStage')?.classList.remove('playing-movie');
  }

  function playCredits(cur) {
    stopCredits();
    const layer = $('#vnCreditsLayer');
    const scroll = $('#vnCreditsScroll');
    const bgImg = $('#vnCreditsBg');
    const skipBtn = $('#vnCreditsSkipBtn');
    if (!layer || !scroll) { stepNext(); return; }
    scroll.replaceChildren();
    if (cur.title) scroll.append(el('div', 'vn-credits-title', trCreditText(cur.title)));
    for (const ln of (cur.lines || [])) {
      scroll.append(ln ? el('div', 'vn-credits-line', trCreditText(ln)) : el('div', 'vn-credits-gap'));
    }
    if (bgImg) {
      if (cur.bg && cur.bg.type === 'file' && cur.bg.path) {
        bgImg.src = assetUrl(cur.bg.path);
        bgImg.classList.remove('hidden');
      } else {
        bgImg.classList.add('hidden');
      }
    }
    const dur = Math.max(3, Number(cur.duration) || 18);
    layer.classList.remove('hidden');
    $('#vnStage')?.classList.add('playing-movie');
    skipBtn?.classList.remove('dim');
    setTimeout(() => { if (!layer.classList.contains('hidden')) skipBtn?.classList.add('dim'); }, 2500);
    scroll.style.transition = 'none';
    scroll.style.top = '102%';
    requestAnimationFrame(() => {
      scroll.style.transition = `top ${dur}s linear`;
      scroll.style.top = `-${scroll.offsetHeight + 40}px`;
    });
    creditsTimer = setTimeout(() => {
      stopCredits();
      stepNext();
    }, Math.round((dur + 0.5) * 1000));
  }

  // ---- Main snapshot renderer ----
  function renderSnapshot(snap, opts = {}) {
    if (!snap) return;
    lastSnap = snap;
    persistNow();
    clearStepTimers();

    if (snap.voice && !snap.voice.stop && snap.voice.path && snap.location?.file && snap.location?.line) {
      voiceByLine.set(`${snap.location.file}:${snap.location.line}`, snap.voice.path);
    }

    const cur = snap.current;
    const tr = (!opts.fromLoad && snap.transition) ? CORE.parseTransition(snap.transition) : null;

    if (tr && tr.kind === 'fade' && !skipMode && !opts.skipFade && cur && cur.type !== 'movie' && cur.type !== 'credits') {
      const seq = ++fadeSeq;
      fadeInProgress = true;
      const curtain = $('#vnFadeCurtain');
      const halfMs = Math.max(120, Math.round(((tr.dur || 0.8) * 1000) / 2));
      $('#vnDialogueWrap')?.classList.add('hidden');
      $('#vnNvlBox')?.classList.add('hidden');
      $('#vnChoicesWrap')?.classList.add('hidden');
      stopVoice();
      if (curtain) {
        curtain.style.background = tr.color || '#000';
        curtain.style.transition = `opacity ${halfMs}ms ease`;
        curtain.classList.add('active');
      }
      const finishFade = () => {
        if (seq !== fadeSeq) return;
        fadeInProgress = false;
        pendingAfterFade = null;
        if (curtain) curtain.classList.remove('active');
        renderSnapshot(snap, {...opts, skipFade: true});
      };
      pendingAfterFade = finishFade;
      setTimeout(() => {
        if (seq !== fadeSeq) return;
        renderBackground(snap.bg, null);
        renderSprites(snap.sprites, null);
        if (snap.music) playBgm(snap.music.path, snap.music);
        else if (snap.music === null) stopBgm(snap.musicFadeout || 0.3);
        if (curtain) curtain.classList.remove('active');
        setTimeout(() => {
          if (seq !== fadeSeq) return;
          fadeInProgress = false;
          pendingAfterFade = null;
          renderSnapshotContent(snap, opts);
        }, halfMs);
      }, halfMs);
      return;
    }

    renderBackground(snap.bg, opts.fromLoad ? null : snap.transition);
    renderSprites(snap.sprites, opts.fromLoad ? null : snap.transition);
    if (!cur || cur.type !== 'movie') {
      if (snap.music) playBgm(snap.music.path, snap.music);
      else if (snap.music === null) stopBgm(snap.musicFadeout || 0.3);
    }
    renderSnapshotContent(snap, opts);
  }

  function renderSnapshotContent(snap, opts = {}) {
    const cur = snap.current;
    $('#vnChoicesWrap')?.classList.add('hidden');
    $('#vnInputWrap')?.classList.add('hidden');
    $('#vnNvlBox')?.classList.add('hidden');
    $('#vnDialogueWrap')?.classList.add('hidden');
    $('#vnQmBack').disabled = !snap.canBack;

    if (!opts.fromLoad && snap.sound) playSe(snap.sound);

    if (!cur || cur.type === 'ended') {
      stopVoice();
      setAutoMode(false);
      setSkipMode(false);
      if (cur && cur.quit) {
        performQuitGame();
      } else {
        showEndModal();
      }
      return;
    }
    if (cur.type === 'error') {
      stopVoice();
      setAutoMode(false);
      setSkipMode(false);
      showToast(cur.message || 'スクリプトエラー');
      return;
    }
    if (cur.type === 'movie') {
      setAutoMode(false);
      setSkipMode(false);
      playMovie(cur.path);
      return;
    }
    if (cur.type === 'credits') {
      setAutoMode(false);
      setSkipMode(false);
      playCredits(cur);
      return;
    }
    if (cur.type === 'input') {
      setAutoMode(false);
      setSkipMode(false);
      stopVoice();
      $('#vnInputPrompt').textContent = cur.prompt || tUi('input_prompt', '入力してください');
      const f = $('#vnInputField');
      f.value = cur.default || '';
      $('#vnInputWrap').classList.remove('hidden');
      setTimeout(() => { f.focus(); f.select(); }, 30);
      return;
    }
    if (cur.type === 'menu') {
      const resumeSkipAfterChoice = skipMode && Boolean(GAME_OPTS?.allow_skip_after_choices);
      setAutoMode(false);
      setSkipMode(false);
      stopVoice();
      const wrap = $('#vnChoicesWrap');
      wrap.replaceChildren();
      if (cur.caption && (cur.caption.text || cur.caption.segments)) {
        const cap = el('div', '', '');
        cap.id = 'vnChoicesCaption';
        const capText = cur.caption.text ? trChoiceText(cur.caption.text) : '';
        if (capText && capText !== cur.caption.text) appendRichText(cap, capText);
        else if (cur.caption.segments) appendRichSegments(cap, cur.caption.segments);
        else appendRichText(cap, cur.caption.text);
        wrap.append(cap);
      }
      for (let i = 0; i < (cur.choices || []).length; i++) {
        const ch = cur.choices[i];
        const btn = el('button', 'vn-choice-btn');
        btn.type = 'button';
        appendRichText(btn, trChoiceText(ch.text || ''));
        btn.addEventListener('click', ev => {
          ev.stopPropagation();
          unlockAudio();
          renderSnapshot(engine.choose(i));
          if (resumeSkipAfterChoice) setSkipMode(true);
        });
        wrap.append(btn);
      }
      wrap.classList.remove('hidden');
      return;
    }
    if (cur.type === 'pause') {
      stopVoice();
      if (skipMode) {
        skipTimer = setTimeout(() => { if (mode === 'play') stepNext(); }, 60);
      } else if (typeof cur.seconds === 'number' && cur.seconds > 0) {
        autoTimer = setTimeout(() => { if (mode === 'play') stepNext(); }, Math.round(cur.seconds * 1000));
      }
      return;
    }

    // Say (ADV or NVL)
    if (!opts.keepVoice) {
      if (snap.voice && !snap.voice.stop && snap.voice.path) playVoice(snap.voice);
      else stopVoice();
    }

    if (cur.nvl && snap.nvl?.visible) {
      const box = $('#vnNvlBox');
      box.replaceChildren();
      const allLines = [...(snap.nvl.lines || []), {speaker: cur.speaker, who: cur.who, color: cur.color, text: cur.text, segments: cur.segments, loc: snap.location}];
      for (const line of allLines) {
        const row = el('div', 'vn-nvl-entry');
        const spDisp = trSpeaker(line.who, line.speaker);
        if (spDisp) {
          const w = el('span', 'vn-nvl-who', spDisp);
          if (line.color) w.style.color = line.color;
          row.append(w);
        }
        const trTxt = line.text ? trLineText(line.text, line.loc) : '';
        if (trTxt && trTxt !== line.text && CORE.parseRichSegments) {
          appendRichSegments(row, CORE.parseRichSegments(trTxt));
        } else {
          appendRichSegments(row, line.segments || []);
        }
        box.append(row);
      }
      box.classList.remove('hidden');
      box.scrollTop = box.scrollHeight;
      typingDone = true;
      scheduleAutoOrSkip();
      markCurrentLineSeen(snap);
      return;
    }

    const wrap = $('#vnDialogueWrap');
    const nameBox = $('#vnNameBox');
    const spDisplay = trSpeaker(cur.who, cur.speaker);
    if (spDisplay) {
      nameBox.textContent = spDisplay;
      nameBox.style.color = cur.color || 'var(--accent-warm)';
      nameBox.classList.remove('hidden');
    } else {
      nameBox.classList.add('hidden');
    }
    wrap.classList.remove('hidden');
    const trText = trLineText(cur.text || '', snap.location);
    let curForDisplay = cur;
    if (trText && trText !== (cur.text || '')) {
      const interp = typeof CORE.interpolateText === 'function' ? CORE.interpolateText(trText, snap.vars || {}, snap.persistent || {}) : trText;
      const timed = typeof CORE.parseTextTiming === 'function' ? CORE.parseTextTiming(interp) : null;
      curForDisplay = timed
        ? {...cur, text: interp, plain: timed.plain, segments: timed.segments, waits: timed.waits, fastAt: timed.fastAt, noWait: timed.noWait}
        : {...cur, text: interp, segments: CORE.parseRichSegments ? CORE.parseRichSegments(interp) : [{text: interp}]};
    }
    startTypewriter(curForDisplay, Boolean(opts.instantText));
    markCurrentLineSeen(snap);
  }

  function stepNext() {
    unlockAudio();
    if (mode !== 'play' || !engine) return;
    if (fadeInProgress && pendingAfterFade) { pendingAfterFade(); return; }
    if (!typingDone) { finishTypingImmediately(); return; }
    const cur = lastSnap?.current;
    if (!cur || cur.type === 'menu' || cur.type === 'input') return;
    if (cur.type === 'movie') { stopMovie(); renderSnapshot(engine.next()); return; }
    if (cur.type === 'credits') { stopCredits(); renderSnapshot(engine.next()); return; }
    renderSnapshot(engine.next());
  }

  function stepBack() {
    unlockAudio();
    if (mode !== 'play' || !engine || !lastSnap?.canBack) return;
    setAutoMode(false);
    setSkipMode(false);
    stopMovie();
    stopCredits();
    renderSnapshot(engine.back(), {skipFade: true});
  }

  // ---- Screen transitions ----
  function showTitleScreen() {
    mode = 'title';
    clearStepTimers();
    stopMovie();
    stopCredits();
    stopVoice();
    setAutoMode(false);
    setSkipMode(false);
    closeAllModals();
    $('#vnQuitScreen')?.classList.add('hidden');
    $('#vnDialogueWrap')?.classList.add('hidden');
    $('#vnNvlBox')?.classList.add('hidden');
    $('#vnChoicesWrap')?.classList.add('hidden');
    $('#vnInputWrap')?.classList.add('hidden');
    $('#vnTitleScreen')?.classList.remove('hidden');
    startTitleMediaAndFx();
    const contBtn = $('#vnTitleContinue');
    if (contBtn) contBtn.disabled = !latestSaveRecord();
    if (STORY.main_menu_music && audioUnlocked) {
      playBgm(STORY.main_menu_music, {loop: true, volume: 1.0, fadein: 0.6});
      titleBgmPlaying = true;
    } else if (!STORY.main_menu_music) {
      stopBgm(0.4);
    }
  }

  function enterPlayMode() {
    mode = 'play';
    stopTitleMediaAndFx();
    $('#vnTitleScreen')?.classList.add('hidden');
    $('#vnQuitScreen')?.classList.add('hidden');
    closeAllModals();
  }

  function startNewGame() {
    unlockAudio();
    stopBgm(0.25);
    currentBgKey = '';
    currentSprites.clear();
    $('#vnBgLayer').replaceChildren();
    $('#vnSpriteLayer').replaceChildren();
    ensureEngine();
    enterPlayMode();
    const entry = STORY.labels?.splashscreen ? 'splashscreen' : (STORY.start_label || 'start');
    renderSnapshot(engine.start(entry, false));
  }

  function performQuitGame() {
    mode = 'quit';
    clearStepTimers();
    stopMovie();
    stopCredits();
    stopVoice();
    stopBgm(0.3);
    stopTitleMediaAndFx();
    setAutoMode(false);
    setSkipMode(false);
    closeAllModals();
    $('#vnDialogueWrap')?.classList.add('hidden');
    $('#vnNvlBox')?.classList.add('hidden');
    $('#vnChoicesWrap')?.classList.add('hidden');
    $('#vnInputWrap')?.classList.add('hidden');
    $('#vnTitleScreen')?.classList.add('hidden');
    try { window.close(); } catch {}
    $('#vnQuitScreen')?.classList.remove('hidden');
  }

  function requestQuitGame(fromGameplay) {
    const msg = fromGameplay
      ? 'ゲームを終了しますか？（未保存の進行は失われます）'
      : 'ゲームを終了しますか？';
    if (window.confirm(msg)) performQuitGame();
  }

  // ---- Modals ----
  function closeAllModals() {
    for (const id of ['#vnSaveModal', '#vnConfigModal', '#vnBacklogModal', '#vnAboutModal', '#vnEndModal']) {
      $(id)?.classList.add('hidden');
    }
  }

  function openSaveLoadModal(action) {
    setAutoMode(false);
    setSkipMode(false);
    closeAllModals();
    const modal = $('#vnSaveModal');
    const title = $('#vnSaveModalTitle');
    const grid = $('#vnSlotGrid');
    title.textContent = action === 'save' ? tUi('save_title', 'セーブ') : tUi('load_title', 'ロード');
    grid.replaceChildren();
    const db = readSaves();

    const renderCard = (slotKey, label, rec) => {
      const card = el('div', 'vn-slot-card');
      if (action === 'load' && !rec) card.style.opacity = '0.45';
      const top = el('div', 'vn-slot-top');
      top.append(el('span', 'vn-slot-num', label));
      top.append(el('span', 'vn-slot-time', rec ? new Date(rec.savedAt).toLocaleString() : '—'));
      card.append(top);
      card.append(el('div', 'vn-slot-text', rec ? (rec.excerpt || rec.label || 'Save') : '—'));
      if (rec) {
        const acts = el('div', 'vn-slot-actions');
        const del = el('button', 'vn-slot-del', cfg.textLang === 'ja' ? '削除' : 'Delete');
        del.type = 'button';
        del.addEventListener('click', ev => {
          ev.stopPropagation();
          if (!window.confirm(`${label} ?`)) return;
          const fresh = readSaves();
          if (slotKey === 'quick') fresh.quick = null;
          else delete fresh.slots[slotKey];
          writeSaves(fresh);
          openSaveLoadModal(action);
        });
        acts.append(del);
        card.append(acts);
      }
      card.addEventListener('click', () => {
        if (action === 'save') {
          if (saveToSlot(slotKey)) openSaveLoadModal('save');
        } else if (rec) {
          loadFromRecord(rec);
        }
      });
      return card;
    };

    if (action === 'load' && db.quick) {
      grid.append(renderCard('quick', tUi('qsave', 'Qセーブ'), db.quick));
    }
    for (let i = 1; i <= SAVE_SLOTS; i++) {
      grid.append(renderCard(String(i), `Slot ${String(i).padStart(2, '0')}`, db.slots[String(i)] || null));
    }
    modal.classList.remove('hidden');
  }

  function openConfigModal() {
    setAutoMode(false);
    setSkipMode(false);
    closeAllModals();
    const bindRange = (id, valId, key, fmt) => {
      const inp = $(id), out = $(valId);
      if (!inp || !out) return;
      inp.value = String(cfg[key]);
      out.textContent = fmt(cfg[key]);
      inp.oninput = () => {
        cfg[key] = Number(inp.value);
        out.textContent = fmt(cfg[key]);
        saveJson(CFG_KEY, cfg);
        syncAudioVolumes();
      };
    };
    bindRange('#vnCfgTextSpeed', '#vnCfgTextSpeedVal', 'textSpeed', v => v <= 0 ? '瞬間' : `${v}字/秒`);
    bindRange('#vnCfgAutoWait', '#vnCfgAutoWaitVal', 'autoWaitMs', v => `${(v / 1000).toFixed(1)}秒`);
    bindRange('#vnCfgBgm', '#vnCfgBgmVal', 'bgmVol', v => `${Math.round(v * 100)}%`);
    bindRange('#vnCfgSe', '#vnCfgSeVal', 'seVol', v => `${Math.round(v * 100)}%`);
    bindRange('#vnCfgVoice', '#vnCfgVoiceVal', 'voiceVol', v => `${Math.round(v * 100)}%`);
    const sk = $('#vnCfgSkipUnread');
    if (sk) {
      sk.checked = Boolean(cfg.skipUnread);
      sk.onchange = () => { cfg.skipUnread = sk.checked; saveJson(CFG_KEY, cfg); };
    }
    const ps = GAME_OPTS?.prefs_sections || {};
    const allowTextSwitch = TEXT_LANGS.length > 1 && ps.text_language !== false && (mode === 'title' || I18N_CFG?.allow_text_switch_in_game !== false);
    const tlRow = $('#vnCfgTextLangRow');
    const tlSel = $('#vnCfgTextLang');
    if (tlRow && tlSel) {
      tlRow.classList.toggle('hidden', !allowTextSwitch);
      if (allowTextSwitch) {
        tlSel.replaceChildren();
        for (const c of TEXT_LANGS) {
          const o = el('option', '', I18N?.lang_labels?.[c] || c);
          o.value = c;
          tlSel.append(o);
        }
        tlSel.value = cfg.textLang;
        tlSel.onchange = () => {
          cfg.textLang = tlSel.value;
          saveJson(CFG_KEY, cfg);
          applyLanguageUi(true);
        };
      }
    }
    const allowVoiceSwitch = VOICE_LANGS.length > 1 && ps.voice_language !== false && (mode === 'title' || I18N_CFG?.allow_voice_switch_in_game !== false);
    const vlRow = $('#vnCfgVoiceLangRow');
    const vlSel = $('#vnCfgVoiceLang');
    if (vlRow && vlSel) {
      vlRow.classList.toggle('hidden', !allowVoiceSwitch);
      if (allowVoiceSwitch) {
        vlSel.replaceChildren();
        for (const c of VOICE_LANGS) {
          const o = el('option', '', I18N?.lang_labels?.[c] || c);
          o.value = c;
          vlSel.append(o);
        }
        vlSel.value = cfg.voiceLang;
        vlSel.onchange = () => {
          cfg.voiceLang = vlSel.value;
          saveJson(CFG_KEY, cfg);
          renderTitleLangBar();
        };
      }
    }
    $('#vnConfigModal').classList.remove('hidden');
  }

  function openBacklogModal() {
    setAutoMode(false);
    setSkipMode(false);
    closeAllModals();
    const list = $('#vnBacklogList');
    list.replaceChildren();
    const items = (lastSnap && Array.isArray(lastSnap.backlog)) ? lastSnap.backlog : [];
    if (!items.length) {
      list.append(el('div', 'vn-backlog-text', tUi('backlog_empty', 'まだ履歴はありません。')));
    } else {
      for (const item of items) {
        const card = el('div', 'vn-backlog-item');
        const head = el('div', 'vn-backlog-head');
        const spDisp = trSpeaker(item.who, item.speaker) || (cfg.textLang === 'ja' ? '（地の文）' : '—');
        const who = el('span', 'vn-backlog-who', spDisp);
        if (item.color) who.style.color = item.color;
        head.append(who);
        const vp = (item.file && item.line) ? voiceByLine.get(`${item.file}:${item.line}`) : '';
        if (vp) {
          const vb = el('button', 'vn-backlog-voice', tUi('voice_replay', '🔊 再生'));
          vb.type = 'button';
          vb.addEventListener('click', () => playVoice(vp));
          head.append(vb);
        }
        card.append(head);
        const body = el('div', 'vn-backlog-text');
        body.textContent = trLineText(item.text || '', item) || '';
        card.append(body);
        list.append(card);
      }
    }
    $('#vnBacklogModal').classList.remove('hidden');
    const modalBody = $('#vnBacklogModal .vn-modal-body');
    if (modalBody) modalBody.scrollTop = modalBody.scrollHeight;
  }

  function showEndModal() {
    if (lastSnap?.location?.label === 'splashscreen' && STORY.labels?.[STORY.start_label]) {
      renderSnapshot(engine.start(STORY.start_label, false));
      return;
    }
    closeAllModals();
    $('#vnEndModal').classList.remove('hidden');
  }

  function isIosPhoneDevice() {
    return /\b(?:iPhone|iPod)\b/i.test(String(navigator?.userAgent || ''));
  }

  function isStandaloneDisplay() {
    try {
      return Boolean(navigator?.standalone === true || window.matchMedia?.('(display-mode: standalone)')?.matches);
    } catch {
      return false;
    }
  }

  function canUseFullscreen() {
    const target = $('#vnViewport') || document.documentElement;
    if (!target) return false;
    // iPhone / iPod Safari blocks non-video Fullscreen API even when webkitRequestFullscreen exists on prototype.
    if (isIosPhoneDevice() && document.fullscreenEnabled !== true) return false;
    const hasStd = typeof target.requestFullscreen === 'function' && document.fullscreenEnabled !== false;
    const hasWebkit = typeof target.webkitRequestFullscreen === 'function' && document.webkitFullscreenEnabled === true;
    return hasStd || hasWebkit;
  }

  function syncFullscreenButtonVisibility() {
    const fsBtn = $('#vnFsBtn');
    if (!fsBtn) return;
    if (GAME_OPTS?.prefs_sections?.display_mode === false) return;
    const hideHudFs = isStandaloneDisplay() || (isIosPhoneDevice() && !canUseFullscreen());
    fsBtn.classList?.toggle?.('hidden', hideHudFs);
  }

  function toggleFullscreen() {
    const target = $('#vnViewport') || document.documentElement;
    if (!canUseFullscreen()) {
      showToast(tUi('fs_ios_hint', 'iPhone はアドレスバーの「ツールバーを非表示」または「ホーム画面に追加」で全画面になります'));
      return;
    }
    const curFs = document.fullscreenElement || document.webkitFullscreenElement;
    try {
      if (!curFs) {
        const req = target.requestFullscreen || target.webkitRequestFullscreen;
        const ret = req?.call(target);
        if (ret && typeof ret.catch === 'function') {
          ret.catch(() => {
            showToast(tUi('fs_ios_hint', 'iPhone はアドレスバーの「ツールバーを非表示」または「ホーム画面に追加」で全画面になります'));
          });
        }
      } else {
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        const ret = exit?.call(document);
        if (ret && typeof ret.catch === 'function') ret.catch(() => {});
      }
    } catch {}
  }

  let mobileRotateActive = false;
  let orientationSyncTimer = null;

  function viewportSize() {
    const vp = $('#vnViewport');
    const cw = Number(vp?.clientWidth || 0);
    const ch = Number(vp?.clientHeight || 0);
    const iw = Number(window.innerWidth || 0);
    const ih = Number(window.innerHeight || 0);
    return {
      w: cw > 0 ? cw : iw,
      h: ch > 0 ? ch : ih,
    };
  }

  function isTouchPrimary() {
    const ua = String(navigator?.userAgent || '');
    const mobileUa = /\b(?:iPhone|iPod|iPad|Android|Windows Phone|Mobile Safari)\b/i.test(ua);
    let coarse = false;
    let fineHover = false;
    try {
      coarse = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches || window.matchMedia?.('(hover: none)')?.matches);
      fineHover = Boolean(window.matchMedia?.('(hover: hover) and (pointer: fine)')?.matches);
    } catch {}
    const touch = Number(navigator?.maxTouchPoints || 0) > 0;
    return mobileUa || coarse || (touch && !fineHover);
  }

  function isPhoneTouchDevice(w, h) {
    if (!w || !h) return false;
    const shortSide = Math.min(w, h);
    if (shortSide > 560) return false;
    return isTouchPrimary();
  }

  function updateSkipHintLabels() {
    const txt = isTouchPrimary()
      ? tUi('skip_hint_touch', 'スキップ >>')
      : tUi('skip_hint', 'クリック / Space / Esc でスキップ  >>');
    const mBtn = $('#vnMovieSkipBtn');
    const cBtn = $('#vnCreditsSkipBtn');
    if (mBtn && txt) mBtn.textContent = txt;
    if (cBtn && txt) cBtn.textContent = txt;
  }

  function updateRotateBtnLabel() {
    const btn = $('#vnRotateBtn');
    if (!btn) return;
    btn.textContent = mobileRotateActive
      ? tUi('hud_portrait', '↻ 縦表示')
      : tUi('hud_landscape', '↻ 横表示');
    btn.setAttribute?.('aria-pressed', mobileRotateActive ? 'true' : 'false');
  }

  function isSoftKeyboardInputFocused() {
    const active = document.activeElement;
    if (!active) return false;
    const tag = String(active.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const t = String(active.type || 'text').toLowerCase();
      return !['range', 'checkbox', 'radio', 'button', 'submit', 'reset'].includes(t);
    }
    return false;
  }

  function syncViewportOrientation(force) {
    if (!force && isSoftKeyboardInputFocused()) return;
    const vp = $('#vnViewport');
    const btn = $('#vnRotateBtn');
    if (!vp) return;
    const sw = STORY.screen_width || 1280;
    const sh = STORY.screen_height || 720;
    const isLandscapeGame = sw > sh * 1.05;
    const {w, h} = viewportSize();
    const isPortrait = h > w && w > 0;
    const canRotate = isLandscapeGame && isPortrait && isPhoneTouchDevice(w, h);
    mobileRotateActive = canRotate && cfg.mobileRotate !== false;
    vp.classList?.toggle?.('vn-mobile-rotated', mobileRotateActive);
    if (mobileRotateActive) {
      vp.style?.setProperty?.('--vn-rot-w', `${w}px`);
      vp.style?.setProperty?.('--vn-rot-h', `${h}px`);
    } else if (typeof vp.style?.removeProperty === 'function') {
      vp.style.removeProperty('--vn-rot-w');
      vp.style.removeProperty('--vn-rot-h');
    } else {
      vp.style?.setProperty?.('--vn-rot-w', '');
      vp.style?.setProperty?.('--vn-rot-h', '');
    }
    if (btn) {
      btn.classList?.toggle?.('hidden', !canRotate);
    }
    updateRotateBtnLabel();
  }

  function scheduleOrientationSync() {
    syncViewportOrientation(false);
    if (orientationSyncTimer) clearTimeout(orientationSyncTimer);
    orientationSyncTimer = setTimeout(() => {
      orientationSyncTimer = null;
      syncViewportOrientation(false);
    }, 140);
  }

  // タイトル画面の題名で副題や末尾の区切り記号が変な位置で折り返されないよう整える
  function renderTitleText(node, raw) {
    if (!node) return;
    const s = String(raw || 'Visual Novel').trim() || 'Visual Novel';
    if (s.includes('\n')) {
      node.textContent = s;
      return;
    }
    const m = s.match(/^(.+?)\s+([—―–\-~〜～].*)$/) || s.match(/^(.+?)([—―〜～][^—―〜～]+[—―〜～])$/);
    if (m && m[1].trim() && m[2].trim() && !/^[—―–\-~〜～\s]+$/.test(m[2])) {
      const main = m[1].trim();
      const sub = m[2].trim()
        .replace(/^([—―–\-~〜～]+)\s+/, '$1\u00A0')
        .replace(/\s+([—―–\-~〜～]+)$/, '\u00A0$1');
      node.textContent = '';
      node.append(el('span', 'vn-title-main', main));
      node.append(el('span', 'vn-title-sub', sub));
      return;
    }
    node.textContent = s.replace(/\s+([—―–\-~〜～]+)$/, '\u00A0$1');
  }

  function renderTitleLogoOrText(node, rawTitle, logoPath) {
    if (!node) return;
    const altText = String(rawTitle || 'Visual Novel').trim() || 'Visual Novel';
    if (logoPath) {
      node.textContent = '';
      const img = el('img', 'vn-title-logo');
      img.src = assetUrl(logoPath);
      img.alt = altText;
      img.onerror = () => { renderTitleText(node, altText); };
      node.append(img);
      return;
    }
    renderTitleText(node, altText);
  }

  function hexToRgba(hex, alpha) {
    const clean = String(hex || '').trim().replace(/^#/, '');
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return `rgba(11, 20, 36, ${alpha})`;
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
  }

  function applyIngameUi(ui) {
    if (!ui || typeof ui !== 'object') return;
    const stage = $('#vnStage');
    if (!stage) return;
    setDataAttr(stage, 'uiCustom', '1');
    setDataAttr(stage, 'tbStyle', ui.textbox_style || 'glass');
    setDataAttr(stage, 'nbStyle', ui.namebox_style || 'tab');
    setDataAttr(stage, 'choiceStyle', ui.choice_style || 'bar');
    setDataAttr(stage, 'choiceAlign', ui.choice_align || 'center');
    setDataAttr(stage, 'qmPos', ui.quick_menu_pos || 'bottom_center');

    const op = Number.isFinite(Number(ui.textbox_opacity)) ? Math.max(0, Math.min(100, Number(ui.textbox_opacity))) / 100 : 0.86;
    const bgHex = ui.textbox_bg_color || '#0b1424';
    const borderHex = ui.textbox_border_color || '#6cb8ff';
    const textHex = ui.text_color || '#f1f6ff';
    const accentHex = ui.accent_color || '#ffd38a';
    const radii = {none: '0px', sm: '6px', md: '12px', lg: '20px'};
    const heights = {sm: ['5.8em', '8.2em'], md: ['7.4em', '10.2em'], lg: ['9.2em', '12.6em']};
    const fonts = {
      sans: "'Segoe UI', 'Hiragino Kaku Gothic ProN', 'Yu Gothic UI', 'Noto Sans JP', sans-serif",
      serif: "'Yu Mincho', 'Hiragino Mincho ProN', 'Noto Serif JP', Georgia, serif",
      mono: "'BIZ UDGothic', 'MS Gothic', 'Consolas', 'Noto Sans Mono CJK JP', monospace",
    };
    const sizes = {sm: '0.92em', md: '1.04em', lg: '1.18em'};
    const hPair = heights[ui.textbox_height] || heights.md;

    stage.style.setProperty('--ui-tb-bg', hexToRgba(bgHex, op));
    stage.style.setProperty('--ui-tb-bg-top', hexToRgba(bgHex, Math.max(0.15, op * 0.72)));
    stage.style.setProperty('--ui-nb-bg', hexToRgba(bgHex, Math.min(1, op + 0.1)));
    stage.style.setProperty('--ui-tb-border', hexToRgba(borderHex, 0.72));
    stage.style.setProperty('--ui-border-soft', hexToRgba(borderHex, 0.42));
    stage.style.setProperty('--ui-tb-radius', radii[ui.textbox_radius] ?? radii.md);
    stage.style.setProperty('--ui-tb-min-h', hPair[0]);
    stage.style.setProperty('--ui-tb-max-h', hPair[1]);
    stage.style.setProperty('--ui-text-color', textHex);
    stage.style.setProperty('--ui-accent-color', accentHex);
    stage.style.setProperty('--ui-font-family', fonts[ui.font_family] || fonts.sans);
    stage.style.setProperty('--ui-dialogue-size', sizes[ui.dialogue_font_size] || sizes.md);

    if (ui.textbox_image) {
      const safeUrl = assetUrl(ui.textbox_image).replace(/["'()\\]/g, encodeURIComponent);
      stage.style.setProperty('--ui-tb-image', `url("${safeUrl}")`);
      stage.classList.add('has-tb-image');
    } else {
      stage.classList.remove('has-tb-image');
    }

    if (Array.isArray(ui.quick_menu_buttons)) {
      const allow = new Set(ui.quick_menu_buttons);
      const qmMap = {
        back: '#vnQmBack',
        history: '#vnQmLog',
        skip: '#vnQmSkip',
        auto: '#vnQmAuto',
        save: '#vnQmSave',
        load: '#vnQmLoad',
        qsave: '#vnQmQSave',
        qload: '#vnQmQLoad',
        prefs: '#vnQmConfig',
        title: '#vnQmTitle',
        quit: '#vnQmQuit',
      };
      for (const [key, sel] of Object.entries(qmMap)) {
        const btn = $(sel);
        if (btn) btn.classList.toggle('hidden', !allow.has(key));
      }
    }
  }

  function applyGameOptions(opt) {
    if (!opt || typeof opt !== 'object') return;
    if (opt.enable_qsave === false) {
      $('#vnQmQSave')?.classList.add('hidden');
      $('#vnQmQLoad')?.classList.add('hidden');
    }
    if (opt.enable_backlog === false) {
      $('#vnQmLog')?.classList.add('hidden');
    }
    const ps = opt.prefs_sections;
    if (ps && typeof ps === 'object') {
      if (ps.mute_all === false) $('#vnMuteBtn')?.classList.add('hidden');
      if (ps.display_mode === false) $('#vnFsBtn')?.classList.add('hidden');
      for (const node of document.querySelectorAll('[data-pref-sec]')) {
        const key = node.dataset?.prefSec || node.getAttribute?.('data-pref-sec');
        if (key && Object.prototype.hasOwnProperty.call(ps, key) && ps[key] === false) {
          node.classList.add('hidden');
        }
      }
    }
  }

  function renderTitleLangBar() {
    const bar = $('#vnTitleLangBar');
    if (!bar) return;
    const show = Boolean(I18N && I18N_CFG && I18N_CFG.show_lang_on_title !== false && (TEXT_LANGS.length > 1 || VOICE_LANGS.length > 1));
    bar.classList.toggle('hidden', !show);
    if (!show) return;
    bar.replaceChildren();
    if (TEXT_LANGS.length > 1) {
      for (const code of TEXT_LANGS) {
        const lbl = I18N.lang_labels?.[code] || code;
        const btn = el('button', 'vn-lang-pill' + (cfg.textLang === code ? ' is-active' : ''), lbl);
        btn.type = 'button';
        btn.setAttribute('aria-pressed', cfg.textLang === code ? 'true' : 'false');
        btn.addEventListener('click', ev => {
          ev.stopPropagation();
          cfg.textLang = code;
          saveJson(CFG_KEY, cfg);
          applyLanguageUi(false);
        });
        bar.append(btn);
      }
    }
    if (VOICE_LANGS.length > 1) {
      const vLbl = I18N.lang_labels?.[cfg.voiceLang] || cfg.voiceLang;
      const vBtn = el('button', 'vn-lang-pill is-voice', `🔊 ${tUi('voice_lang', '音声')}: ${vLbl}`);
      vBtn.type = 'button';
      vBtn.addEventListener('click', ev => {
        ev.stopPropagation();
        const curIdx = VOICE_LANGS.indexOf(cfg.voiceLang);
        cfg.voiceLang = VOICE_LANGS[(curIdx + 1) % VOICE_LANGS.length];
        saveJson(CFG_KEY, cfg);
        renderTitleLangBar();
      });
      bar.append(vBtn);
    }
  }

  function applyLanguageUi(reRenderPlay) {
    if (!I18N) return;
    try { document.documentElement.lang = cfg.textLang.replace('_', '-'); } catch {}
    const titleStr = trMeta('title', STORY.title || 'Visual Novel');
    document.title = titleStr;
    renderTitleLogoOrText($('#vnTitleName'), titleStr, titleUiResolved.logo || '');
    renderTitleLogoOrText($('#vnGateTitle'), titleStr, titleUiResolved.logo || '');

    const aboutStr = trMeta('about', (STORY.about || '').trim());
    const aboutEl = $('#vnTitleAbout');
    if (aboutEl) {
      if (aboutStr && titleUiResolved.show_about !== false) {
        aboutEl.textContent = aboutStr;
        aboutEl.classList.remove('hidden');
      } else {
        aboutEl.classList.add('hidden');
      }
    }

    const isSrc = cfg.textLang === SRC_LANG;
    const setTxt = (sel, txt) => { const n = $(sel); if (n && txt) n.textContent = txt; };
    setTxt('#vnTitleStart', (isSrc && titleUiResolved.start_label) || tUi('start', '▶ はじめから'));
    setTxt('#vnTitleContinue', (isSrc && titleUiResolved.continue_label) || tUi('continue', '↻ つづきから'));
    setTxt('#vnTitleConfig', (isSrc && titleUiResolved.config_label) || tUi('prefs', '⚙ 設定'));
    setTxt('#vnTitleAboutBtn', (isSrc && titleUiResolved.about_label) || tUi('about', 'ℹ 作品・操作について'));
    setTxt('#vnTitleQuit', (isSrc && titleUiResolved.quit_label) || tUi('quit', '⏻ 終了'));

    setTxt('#vnQmBack', tUi('back', '戻る'));
    setTxt('#vnQmLog', tUi('history', '履歴'));
    setTxt('#vnQmSkip', tUi('skip', 'スキップ'));
    setTxt('#vnQmAuto', tUi('auto', 'オート'));
    setTxt('#vnQmSave', tUi('save', 'セーブ'));
    setTxt('#vnQmLoad', tUi('load', 'ロード'));
    setTxt('#vnQmQSave', tUi('qsave', 'Qセーブ'));
    setTxt('#vnQmQLoad', tUi('qload', 'Qロード'));
    setTxt('#vnQmConfig', tUi('qm_prefs', '設定'));
    setTxt('#vnQmTitle', tUi('title', 'タイトル'));
    setTxt('#vnQmQuit', tUi('qm_quit', '終了'));

    setTxt('#vnFsBtn', tUi('hud_fs', '⛶ 全画面'));
    updateRotateBtnLabel();
    setTxt('#vnMuteBtn', cfg.muted ? tUi('audio_off', '🔇 消音') : tUi('audio_on', '🔊 音声'));
    setTxt('#vnConfigModalTitle', tUi('prefs_title', '設定'));
    setTxt('#vnCfgTextLangLbl', tUi('text_lang', '表示言語'));
    setTxt('#vnCfgVoiceLangLbl', tUi('voice_lang', '音声言語'));
    setTxt('#vnCfgTextSpeedLbl', tUi('text_speed', '文字表示速度'));
    setTxt('#vnCfgAutoWaitLbl', tUi('auto_speed', 'オート待ち時間'));
    setTxt('#vnCfgBgmLbl', tUi('volume_bgm', 'BGM 音量'));
    setTxt('#vnCfgSeLbl', tUi('volume_sfx', '効果音 音量'));
    setTxt('#vnCfgVoiceLbl', tUi('volume_voice', 'ボイス 音量'));
    setTxt('#vnCfgSkipUnreadLbl', tUi('skip_unread', '未読テキストもスキップ'));
    setTxt('#vnCfgFsBtn', tUi('fullscreen', '⛶ フルスクリーン切替'));
    setTxt('#vnCfgResetPersist', tUi('reset_persist', '周回データをリセット'));
    setTxt('#vnBacklogModalTitle', tUi('backlog_title', 'バックログ（履歴）'));
    setTxt('#vnAboutModalTitle', tUi('about_title', '作品・操作について'));
    setTxt('#vnEndThanks', tUi('end_thanks', 'プレイしていただきありがとうございました。'));
    setTxt('#vnEndTitleBtn', tUi('end_to_title', 'タイトルへ戻る'));
    setTxt('#vnEndReplayBtn', tUi('end_replay', '最初からもう一度遊ぶ'));
    setTxt('#vnEndQuitBtn', tUi('end_quit', '⏻ ゲーム終了'));
    setTxt('#vnQuitTitle', tUi('quit_title', 'ゲームを終了しました'));
    setTxt('#vnQuitBody', tUi('quit_body', 'プレイしていただきありがとうございました。このブラウザのタブ（またはウィンドウ）を閉じて終了してください。'));
    setTxt('#vnQuitReturnBtn', '↩ ' + tUi('end_to_title', 'タイトルへ戻る'));
    setTxt('#vnInputOk', tUi('input_ok', '決定'));
    updateSkipHintLabels();
    for (const cb of document.querySelectorAll('[data-close-modal]')) {
      cb.textContent = tUi('close', '閉じる');
    }
    renderTitleLangBar();
    if (reRenderPlay && mode === 'play' && lastSnap) {
      renderSnapshotContent(lastSnap, {fromLoad: true, keepVoice: true, instantText: true});
    }
  }

  // ---- Boot & DOM wiring ----
  function boot() {
    const sw = STORY.screen_width || 1280;
    const sh = STORY.screen_height || 720;
    const stage = $('#vnStage');
    stage.style.setProperty('--vn-aspect', String(sw / sh));
    if (STORY.pixel_art) stage.classList.add('pixel-art');

    const titleUi = resolveTitleUi(STORY.title_ui);
    titleUiResolved = titleUi;
    applyIngameUi(STORY.ingame_ui);
    applyGameOptions(GAME_OPTS);
    const titleScreen = $('#vnTitleScreen');
    setDataAttr(titleScreen, 'layout', titleUi.layout);
    setDataAttr(titleScreen, 'titlePos', titleUi.title_pos);
    setDataAttr(titleScreen, 'titleSize', titleUi.title_size);
    setDataAttr(titleScreen, 'menuPos', titleUi.menu_pos);
    setDataAttr(titleScreen, 'titleMenuGap', titleUi.title_menu_gap);
    setDataAttr(titleScreen, 'bgAnim', titleUi.bg_anim);
    setDataAttr(titleScreen, 'fx', titleUi.fx);
    setDataAttr(titleScreen, 'introAnim', titleUi.intro_anim);
    setDataAttr(titleScreen, 'scrim', titleUi.scrim);
    setDataAttr(titleScreen, 'charaPos', titleUi.chara_pos);
    setDataAttr(titleScreen, 'charaAnim', titleUi.chara_anim);

    document.title = STORY.title || 'Visual Novel';
    renderTitleLogoOrText($('#vnTitleName'), STORY.title, titleUi.logo || '');
    renderTitleLogoOrText($('#vnGateTitle'), STORY.title, titleUi.logo || '');

    const verEl = $('#vnTitleVersion');
    if (verEl) {
      verEl.textContent = STORY.version ? `Version ${STORY.version}` : '';
      verEl.classList.toggle('hidden', titleUi.show_version === false || !STORY.version);
    }
    const aboutText = (STORY.about || '').trim();
    const aboutEl = $('#vnTitleAbout');
    if (aboutText && titleUi.show_about !== false) {
      aboutEl.textContent = aboutText;
      aboutEl.classList.remove('hidden');
    } else {
      aboutEl.classList.add('hidden');
    }

    const bgEl = $('#vnTitleBg');
    const vidEl = $('#vnTitleVideo');
    if (STORY.main_menu_background && bgEl) {
      bgEl.src = assetUrl(STORY.main_menu_background);
    }
    if (titleUi.bg_movie && vidEl) {
      vidEl.muted = true;
      vidEl.loop = true;
      vidEl.playsInline = true;
      vidEl.src = assetUrl(titleUi.bg_movie);
      vidEl.classList?.remove?.('hidden');
      bgEl?.classList?.add?.('hidden');
      vidEl.onerror = () => {
        vidEl.classList?.add?.('hidden');
        if (STORY.main_menu_background && bgEl) bgEl.classList?.remove?.('hidden');
      };
    } else {
      vidEl?.classList?.add?.('hidden');
      if (STORY.main_menu_background && bgEl) bgEl.classList?.remove?.('hidden');
    }

    const charaEl = $('#vnTitleChara');
    if (titleUi.chara_image && charaEl) {
      charaEl.src = assetUrl(titleUi.chara_image);
      charaEl.classList?.remove?.('hidden');
      charaEl.onerror = () => { charaEl.classList?.add?.('hidden'); };
    } else {
      charaEl?.classList?.add?.('hidden');
    }

    const startBtn = $('#vnTitleStart');
    const contBtn = $('#vnTitleContinue');
    const cfgBtn = $('#vnTitleConfig');
    const aboutBtn = $('#vnTitleAboutBtn');
    const quitBtn = $('#vnTitleQuit');
    if (startBtn && titleUi.start_label) startBtn.textContent = titleUi.start_label;
    if (contBtn && titleUi.continue_label) contBtn.textContent = titleUi.continue_label;
    if (cfgBtn && titleUi.config_label) cfgBtn.textContent = titleUi.config_label;
    if (aboutBtn) {
      if (titleUi.about_label) aboutBtn.textContent = titleUi.about_label;
      aboutBtn.classList.toggle('hidden', titleUi.show_about_btn === false);
    }
    if (quitBtn) {
      if (titleUi.quit_label) quitBtn.textContent = titleUi.quit_label;
      quitBtn.classList.toggle('hidden', titleUi.show_quit_btn === false);
    }
    applyLanguageUi(false);

    $('#vnAudioGate')?.addEventListener('click', dismissAudioGate);
    startBtn?.addEventListener('click', startNewGame);
    // 「つづきから」は、ロードの一覧を開く（前は「ロード」と別のボタンで、同じことが2つあった）
    contBtn?.addEventListener('click', () => { unlockAudio(); openSaveLoadModal('load'); });
    cfgBtn?.addEventListener('click', () => { unlockAudio(); openConfigModal(); });
    aboutBtn?.addEventListener('click', () => {
      unlockAudio();
      closeAllModals();
      const curAbout = trMeta('about', aboutText);
      const ctrlHelp = tUi('about_controls',
        '【操作方法】\n'
        + '・クリック / タップ / Space / Enter：次へ進む\n'
        + '・Backspace / ホイール上：ひとつ戻る\n'
        + '・Esc：メニュー／画面を閉じる\n'
        + '・F：フルスクリーン切替\n'
        + '・セーブデータはこのブラウザ内に自動保存されます。');
      $('#vnAboutBody').textContent = (curAbout ? curAbout + '\n\n' : '') + ctrlHelp;
      $('#vnAboutModal').classList.remove('hidden');
    });
    quitBtn?.addEventListener('click', () => requestQuitGame(false));

    $('#vnClickArea')?.addEventListener('click', () => {
      if (skipMode) { setSkipMode(false); return; }
      if (autoMode) setAutoMode(false);
      stepNext();
    });
    $('#vnTextBox')?.addEventListener('click', ev => {
      if (ev.target?.closest?.('#vnQuickMenu')) return;
      if (skipMode) { setSkipMode(false); return; }
      if (autoMode) setAutoMode(false);
      stepNext();
    });
    $('#vnNvlBox')?.addEventListener('click', () => {
      if (skipMode) { setSkipMode(false); return; }
      if (autoMode) setAutoMode(false);
      stepNext();
    });

    const skipMovieHandler = ev => { ev?.stopPropagation?.(); unlockAudio(); stopMovie(); renderSnapshot(engine.next()); };
    $('#vnMovieLayer')?.addEventListener('click', skipMovieHandler);
    $('#vnMovieSkipBtn')?.addEventListener('click', skipMovieHandler);
    const skipCreditsHandler = ev => { ev?.stopPropagation?.(); unlockAudio(); stopCredits(); renderSnapshot(engine.next()); };
    $('#vnCreditsLayer')?.addEventListener('click', skipCreditsHandler);
    $('#vnCreditsSkipBtn')?.addEventListener('click', skipCreditsHandler);

    const submitName = () => {
      const v = ($('#vnInputField').value || '').trim();
      $('#vnInputWrap').classList.add('hidden');
      renderSnapshot(engine.submitInput(v));
    };
    $('#vnInputOk')?.addEventListener('click', submitName);
    $('#vnInputField')?.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); submitName(); }
    });

    $('#vnQmBack')?.addEventListener('click', stepBack);
    $('#vnQmLog')?.addEventListener('click', openBacklogModal);
    $('#vnQmSkip')?.addEventListener('click', () => setSkipMode(!skipMode));
    $('#vnQmAuto')?.addEventListener('click', () => setAutoMode(!autoMode));
    $('#vnQmSave')?.addEventListener('click', () => openSaveLoadModal('save'));
    $('#vnQmLoad')?.addEventListener('click', () => openSaveLoadModal('load'));
    $('#vnQmQSave')?.addEventListener('click', () => saveToSlot('quick'));
    $('#vnQmQLoad')?.addEventListener('click', () => {
      const db = readSaves();
      loadFromRecord(db.quick);
    });
    $('#vnQmConfig')?.addEventListener('click', openConfigModal);
    $('#vnQmTitle')?.addEventListener('click', () => {
      if (window.confirm('タイトル画面に戻りますか？（未保存の進行は失われます）')) showTitleScreen();
    });
    $('#vnQmQuit')?.addEventListener('click', () => requestQuitGame(true));

    $('#vnRotateBtn')?.addEventListener('click', ev => {
      ev.stopPropagation();
      cfg.mobileRotate = !mobileRotateActive;
      saveJson(CFG_KEY, cfg);
      syncViewportOrientation(true);
    });
    $('#vnMuteBtn')?.addEventListener('click', ev => {
      ev.stopPropagation();
      cfg.muted = !cfg.muted;
      saveJson(CFG_KEY, cfg);
      syncAudioVolumes();
    });
    $('#vnFsBtn')?.addEventListener('click', ev => { ev.stopPropagation(); toggleFullscreen(); });
    $('#vnCfgFsBtn')?.addEventListener('click', toggleFullscreen);
    $('#vnCfgResetPersist')?.addEventListener('click', () => {
      if (!window.confirm('周回データ（既読情報・実績）をリセットしますか？')) return;
      ensureEngine();
      engine.resetPersistent();
      seenLines = {};
      saveJson(SEEN_KEY, seenLines);
      persistNow();
      showToast('周回データをリセットしました');
    });

    for (const btn of document.querySelectorAll('[data-close-modal]')) {
      btn.addEventListener('click', closeAllModals);
    }
    $('#vnEndTitleBtn')?.addEventListener('click', showTitleScreen);
    $('#vnEndReplayBtn')?.addEventListener('click', startNewGame);
    $('#vnEndQuitBtn')?.addEventListener('click', () => requestQuitGame(false));
    $('#vnQuitReturnBtn')?.addEventListener('click', showTitleScreen);

    $('#vnStage')?.addEventListener('wheel', ev => {
      if (mode !== 'play') return;
      if (!$('#vnSaveModal').classList.contains('hidden') || !$('#vnConfigModal').classList.contains('hidden') || !$('#vnBacklogModal').classList.contains('hidden')) return;
      if (ev.deltaY < -20) { ev.preventDefault(); stepBack(); }
    }, {passive: false});

    window.addEventListener('keydown', ev => {
      if (audioGateActive) {
        if (ev.key === ' ' || ev.key === 'Enter') { dismissAudioGate(ev); }
        return;
      }
      if (mode === 'quit') return;
      const anyModalOpen = ['#vnSaveModal', '#vnConfigModal', '#vnBacklogModal', '#vnAboutModal', '#vnEndModal']
        .some(id => $(id) && !$(id).classList.contains('hidden'));
      if (ev.key === 'Escape') {
        if (anyModalOpen) { closeAllModals(); return; }
        if (mode === 'play' && (lastSnap?.current?.type === 'movie' || lastSnap?.current?.type === 'credits')) {
          ev.preventDefault(); stepNext(); return;
        }
        if (mode === 'play') { openConfigModal(); return; }
      }
      if (anyModalOpen || mode !== 'play') return;
      if (!$('#vnInputWrap').classList.contains('hidden')) return;
      if (ev.key === ' ' || ev.key === 'Enter') {
        ev.preventDefault();
        if (skipMode) { setSkipMode(false); return; }
        stepNext();
      } else if (ev.key === 'Backspace') {
        ev.preventDefault();
        stepBack();
      } else if (ev.key === 'f' || ev.key === 'F') {
        toggleFullscreen();
      } else if (lastSnap?.current?.type === 'menu' && /^[1-9]$/.test(ev.key)) {
        const idx = Number(ev.key) - 1;
        if (idx < (lastSnap.current.choices || []).length) {
          renderSnapshot(engine.choose(idx));
        }
      }
    });

    const markGesture = () => { userGestured = true; };
    ['pointerdown', 'touchstart', 'keydown'].forEach(type => {
      window.addEventListener(type, markGesture, {capture: true, passive: true});
    });
    const onFirstPointer = () => {
      if (audioGateActive) return;
      unlockAudio();
      window.removeEventListener('pointerdown', onFirstPointer);
    };
    window.addEventListener('pointerdown', onFirstPointer);
    const onViewportResize = () => syncViewportOrientation(false);
    window.addEventListener('resize', onViewportResize);
    window.addEventListener('orientationchange', scheduleOrientationSync);
    window.visualViewport?.addEventListener?.('resize', onViewportResize);
    document.addEventListener('fullscreenchange', scheduleOrientationSync);
    document.addEventListener('webkitfullscreenchange', scheduleOrientationSync);
    syncViewportOrientation(true);
    syncFullscreenButtonVisibility();
    updateSkipHintLabels();
    syncAudioVolumes();
    syncModeBadges();
    showTitleScreen();
    tryAutoplayTitleBgm();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
