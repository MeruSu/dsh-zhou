/**
 * MeruAchievement — 零依赖 3D 全息流沙成就弹窗组件
 * 适用于 Electron (Dashboard) / React / Vue / 原生网页
 *
 * 一行调用：
 *   MeruAchievement.show({
 *     value: '100,000,000',
 *     unit: 'Tokens',
 *     bg: 'assets/bg.jpg',
 *     character: 'assets/character.png',
 *     frame: 'modern', // 支持内置框或 registerFrame 注册的 18 套自定义卡框
 *     mode: 'center',  // 'center' | 'toast'
 *     duration: 9500,
 *     sound: true
 *   });
 */
(function (global) {
  'use strict';

  const BUILTIN_FRAMES = {
    modern: {
      html: `<svg class="ma-frame-svg" viewBox="0 0 300 450" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M18 32 L18 18 L32 18" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
        <path d="M282 32 L282 18 L268 18" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
        <path d="M18 418 L18 432 L32 432" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
        <path d="M282 418 L282 432 L268 432" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/>
        <circle cx="150" cy="18" r="3" fill="#7dd3fc"/>
      </svg>`,
      css: `
        .ma-frame-slot {
          border: 2px solid rgba(56, 189, 248, 0.85);
          box-shadow: inset 0 0 18px rgba(56, 189, 248, 0.45), 0 0 22px rgba(56, 189, 248, 0.35);
        }
      `
    },
    tcg: {
      html: `<svg class="ma-frame-svg" viewBox="0 0 300 450" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M18 32 L18 18 L32 18" stroke="#fde047" stroke-width="2.5" stroke-linecap="round"/>
        <path d="M282 32 L282 18 L268 18" stroke="#fde047" stroke-width="2.5" stroke-linecap="round"/>
        <circle cx="150" cy="18" r="3" fill="#fde047"/>
      </svg>`,
      css: `
        .ma-frame-slot {
          border: 6px solid transparent;
          background: linear-gradient(135deg, #fde047, #f59e0b, #fef08a, #38bdf8, #fde047) border-box;
          -webkit-mask: linear-gradient(#fff 0 0) padding-box, linear-gradient(#fff 0 0);
          -webkit-mask-composite: xor;
          mask-composite: exclude;
          box-shadow: inset 0 0 0 2px rgba(255, 255, 255, 0.65);
        }
      `
    },
    tarot: {
      html: `<svg class="ma-frame-svg" viewBox="0 0 300 450" fill="none" xmlns="http://www.w3.org/2000/svg">
        <rect x="12" y="12" width="276" height="426" rx="10" stroke="#fde047" stroke-width="1.2" stroke-opacity="0.8"/>
        <circle cx="150" cy="16" r="3.5" fill="#fde047"/>
      </svg>`,
      css: `
        .ma-frame-slot {
          border: 3px solid #eab308;
          box-shadow: inset 0 0 0 6px rgba(10, 18, 36, 0.72), inset 0 0 0 8px rgba(253, 224, 71, 0.8);
        }
      `
    }
  };

  const customFrames = Object.assign({}, BUILTIN_FRAMES);
  const queue = [];
  let isPlaying = false;
  let hostEl = null;
  let shadow = null;
  let audioCtx = null;

  function playSound() {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const now = audioCtx.currentTime;
      const notes = [1046.5, 1318.5, 1568.0, 2093.0];
      notes.forEach((freq, i) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = i === notes.length - 1 ? 'sine' : 'triangle';
        osc.frequency.setValueAtTime(freq, now + i * 0.065);
        gain.gain.setValueAtTime(0.0001, now + i * 0.065);
        gain.gain.exponentialRampToValueAtTime(i === notes.length - 1 ? 0.14 : 0.09, now + i * 0.065 + 0.018);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.065 + (i === notes.length - 1 ? 0.75 : 0.35));
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + i * 0.065);
        osc.stop(now + i * 0.065 + 0.8);
      });
    } catch (_) {}
  }

  function ensureHost() {
    if (hostEl) return;
    hostEl = document.createElement('div');
    hostEl.id = 'meru-achievement-root';
    hostEl.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    document.body.appendChild(hostEl);
    shadow = hostEl.attachShadow({ mode: 'open' });
  }

  function buildStyles(frameCss) {
    return `
      :host {
        --card-w: 300px;
        --card-h: 450px;
        --card-radius: 18px;
        --card-thickness: 6px;
        --rx: 0deg;
        --ry: 0deg;
        --mx: 50%;
        --my: 50%;
        --gleam-opacity: 0.5;
        --gleam-scale: 0.7;
        --gleam-rot: 0deg;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      }
      * { box-sizing: border-box; margin: 0; padding: 0; }
      .ma-burst { position: fixed; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 2; }
      .ma-stage {
        position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
        perspective: 1200px; pointer-events: none; z-index: 1;
      }
      .ma-stage.toast {
        align-items: flex-end; justify-content: flex-end; padding: 0 36px 36px 0;
        --card-w: 220px; --card-h: 330px;
      }
      .ma-aura {
        position: absolute; width: calc(var(--card-w) * 1.7); height: calc(var(--card-h) * 1.4);
        border-radius: 50%;
        background: radial-gradient(circle, rgba(56,189,248,0.35) 0%, rgba(250,204,21,0.18) 38%, transparent 70%);
        filter: blur(28px); opacity: 0; transform: scale(0.5);
        transition: opacity 0.6s ease, transform 0.8s cubic-bezier(0.22, 1, 0.36, 1);
      }
      .ma-stage.show .ma-aura { opacity: 1; transform: scale(1); }
      .ma-entrance {
        transform-style: preserve-3d; opacity: 0; pointer-events: auto;
        transform: translateY(80px) scale(0.45) rotateY(-220deg) rotateX(18deg);
      }
      .ma-stage.show .ma-entrance { animation: maPopIn 0.95s cubic-bezier(0.16, 1, 0.3, 1) forwards; }
      .ma-stage.hide .ma-entrance { animation: maPopOut 0.65s cubic-bezier(0.4, 0, 0.2, 1) forwards; }
      @keyframes maPopIn {
        0%   { opacity: 0; transform: translateY(90px) scale(0.4) rotateY(-240deg) rotateX(20deg); }
        55%  { opacity: 1; transform: translateY(-10px) scale(1.05) rotateY(14deg) rotateX(-4deg); }
        78%  { transform: translateY(3px) scale(0.98) rotateY(-4deg) rotateX(2deg); }
        100% { opacity: 1; transform: translateY(0) scale(1) rotateY(0deg) rotateX(0deg); }
      }
      @keyframes maPopOut {
        0%   { opacity: 1; transform: translateY(0) scale(1) rotateY(0deg) rotateX(0deg); }
        100% { opacity: 0; transform: translateY(45px) scale(0.65) rotateY(120deg) rotateX(-12deg); }
      }
      .ma-card {
        position: relative; width: var(--card-w); height: var(--card-h);
        transform-style: preserve-3d;
        transform: rotateX(var(--rx)) rotateY(var(--ry));
        transition: transform 0.12s ease-out; cursor: pointer;
      }
      .ma-shadow {
        position: absolute; inset: 0; border-radius: var(--card-radius);
        background: rgba(0,0,0,0.6); filter: blur(22px);
        transform: translateZ(-28px) translateY(22px) scale(0.95); pointer-events: none;
      }
      .ma-slice {
        position: absolute; inset: 0; border-radius: var(--card-radius);
        background: linear-gradient(135deg, #92400e 0%, #fde047 22%, #38bdf8 45%, #fef08a 68%, #b45309 100%);
        box-shadow: inset 0 0 0 1px rgba(255,255,255,0.35); pointer-events: none;
      }
      .ma-back {
        position: absolute; inset: 0; border-radius: var(--card-radius);
        transform: rotateY(180deg) translateZ(3px); backface-visibility: hidden;
        background: radial-gradient(circle at 50% 50%, rgba(250,204,21,0.22) 0%, transparent 55%),
          linear-gradient(145deg, #0b1933 0%, #162e5c 50%, #091326 100%);
        border: 4px solid #eab308; display: flex; align-items: center; justify-content: center;
        color: #fde047; font-size: 28px;
      }
      .ma-front {
        position: absolute; inset: 0; border-radius: var(--card-radius);
        transform: translateZ(3px); transform-style: preserve-3d; backface-visibility: hidden;
        box-shadow: 0 0 0 1px rgba(253,224,71,0.5), 0 20px 50px rgba(0,0,0,0.55);
      }
      .ma-clip { position: absolute; inset: 0; border-radius: var(--card-radius); overflow: hidden; background: #0a1b36; }
      .ma-bg {
        position: absolute; inset: -12%; width: 124%; height: 124%; object-fit: cover;
        transform: translate3d(calc((var(--mx) - 50%) * -0.22), calc((var(--my) - 50%) * -0.18), -12px);
        transition: transform 0.12s ease-out;
      }
      /* 2026-12-15 用户要求：卡片不能被拖出去「拖成一张图」。图片默认 draggable，
         这里一律禁掉拖动与选择，并让图片不吃指针事件（点击落到卡片上收起）。 */
      .ma-card img {
        -webkit-user-drag: none; user-drag: none;
        -webkit-user-select: none; user-select: none;
        pointer-events: none;
      }
      .ma-quicksand { position: absolute; inset: 0; width: 100%; height: 100%; mix-blend-mode: screen; opacity: 0.9; pointer-events: none; }
      .ma-glare {
        position: absolute; inset: 0; pointer-events: none; mix-blend-mode: overlay;
        background: radial-gradient(circle at var(--mx) var(--my), rgba(255,255,255,0.6) 0%, rgba(180,230,255,0.2) 25%, transparent 60%);
      }
      .ma-sweep {
        position: absolute; inset: -50%; pointer-events: none; mix-blend-mode: screen;
        background: linear-gradient(115deg, transparent 38%, rgba(255,255,255,0.08) 44%, rgba(255,255,255,0.75) 50%, rgba(253,224,71,0.45) 54%, transparent 62%);
        transform: translateX(-120%);
      }
      .ma-stage.show .ma-sweep { animation: maSweep 1.1s 0.45s cubic-bezier(0.22, 1, 0.36, 1) forwards; }
      @keyframes maSweep { from { transform: translateX(-120%); } to { transform: translateX(120%); } }
      .ma-frame-slot {
        position: absolute; inset: 0; transform: translateZ(16px); pointer-events: none; border-radius: var(--card-radius);
      }
      .ma-frame-svg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
      .ma-character {
        position: absolute; inset: 0; pointer-events: none;
        transform: translate3d(calc((var(--mx) - 50%) * 0.12), calc((var(--my) - 50%) * 0.09), 48px) scale(1.04);
        transition: transform 0.12s ease-out;
        filter: drop-shadow(0 18px 22px rgba(4, 12, 30, 0.65));
      }
      .ma-character img { width: 100%; height: 100%; object-fit: cover; object-position: center bottom; display: block; }
      .ma-char-holo { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; mix-blend-mode: overlay; opacity: 0.42; }
      .ma-sparkle {
        position: absolute; inset: 0; border-radius: var(--card-radius); transform: translateZ(51px);
        background-image:
          radial-gradient(circle at 20% 30%, rgba(255,255,255,0.9) 0 1.1px, transparent 1.7px),
          radial-gradient(circle at 75% 22%, rgba(253,224,71,0.9) 0 1.2px, transparent 1.9px),
          radial-gradient(circle at 42% 68%, rgba(125,211,252,0.95) 0 1.1px, transparent 1.7px);
        background-size: 68px 68px, 88px 88px, 76px 76px;
        background-position: calc(var(--mx)*0.45) calc(var(--my)*0.45), calc(var(--mx)*-0.35) calc(var(--my)*0.4), calc(var(--mx)*0.3) calc(var(--my)*-0.35);
        mix-blend-mode: color-dodge; opacity: 0.42; pointer-events: none;
      }
      .ma-gleam {
        position: absolute; width: 26px; height: 26px; pointer-events: none;
        transform: translateZ(54px) scale(var(--gleam-scale)) rotate(var(--gleam-rot));
        opacity: var(--gleam-opacity); filter: drop-shadow(0 0 8px rgba(255,248,196,0.9));
      }
      .ma-gleam.g1 { top: 47%; left: 57%; }
      .ma-gleam.g2 { top: 19%; left: 74%; width: 20px; height: 20px; }
      .ma-plate {
        position: absolute; left: 0; right: 0; bottom: 18px; padding: 0 14px; text-align: center; pointer-events: none;
        transform: translate3d(calc((var(--mx) - 50%) * 0.15), calc((var(--my) - 50%) * 0.1), 62px);
        transition: transform 0.12s ease-out;
      }
      .ma-num {
        font-size: 24px; font-weight: 900; letter-spacing: 1.5px; line-height: 1.1; font-variant-numeric: tabular-nums;
        background: linear-gradient(180deg, #ffffff 0%, #bae6fd 65%, #38bdf8 100%);
        -webkit-background-clip: text; -webkit-text-fill-color: transparent;
        filter: drop-shadow(0 3px 10px rgba(4,12,30,0.95)) drop-shadow(0 0 14px rgba(56,189,248,0.55));
      }
      .ma-unit {
        font-size: 11px; font-weight: 800; letter-spacing: 3.5px; text-transform: uppercase; margin-top: 3px;
        color: #e0f2fe; text-shadow: 0 2px 8px rgba(4,12,30,0.95);
      }
      ${frameCss || ''}
    `;
  }

  function playOne(opts) {
    ensureHost();
    const cfg = Object.assign({
      value: '100,000,000',
      unit: 'Tokens',
      bg: 'assets/bg.jpg',
      character: 'assets/character.png',
      frame: 'modern',
      frameHtml: null,
      frameCss: null,
      mode: 'center',
      duration: 9500,
      sound: true
    }, opts);

    const frameDef = customFrames[cfg.frame] || BUILTIN_FRAMES.modern;
    const fHtml = cfg.frameHtml !== null ? cfg.frameHtml : frameDef.html;
    const fCss = cfg.frameCss !== null ? cfg.frameCss : frameDef.css;

    shadow.innerHTML = `
      <style>${buildStyles(fCss)}</style>
      <canvas class="ma-burst"></canvas>
      <div class="ma-stage ${cfg.mode === 'toast' ? 'toast' : ''}">
        <div class="ma-aura"></div>
        <div class="ma-entrance">
          <div class="ma-card">
            <div class="ma-shadow"></div>
            <div class="ma-slice" style="transform:translateZ(-2.5px)"></div>
            <div class="ma-slice" style="transform:translateZ(-1.5px)"></div>
            <div class="ma-slice" style="transform:translateZ(-0.5px)"></div>
            <div class="ma-slice" style="transform:translateZ(0.5px)"></div>
            <div class="ma-slice" style="transform:translateZ(1.5px)"></div>
            <div class="ma-slice" style="transform:translateZ(2.5px)"></div>
            <div class="ma-back">✦</div>
            <div class="ma-front">
              <div class="ma-clip">
                <img class="ma-bg" src="${cfg.bg}" alt="" draggable="false" />
                <canvas class="ma-quicksand" width="300" height="450"></canvas>
                <div class="ma-glare"></div>
                <div class="ma-sweep"></div>
              </div>
              <div class="ma-frame-slot">${fHtml}</div>
              <div class="ma-character">
                <img class="ma-char-img" src="${cfg.character}" alt="" draggable="false" />
                <canvas class="ma-char-holo" width="300" height="450"></canvas>
              </div>
              <div class="ma-sparkle"></div>
              <svg class="ma-gleam g1" viewBox="0 0 24 24"><path d="M12 0L14.5 9.5L24 12L14.5 14.5L12 24L9.5 14.5L0 12L9.5 9.5Z" fill="#fff8c4"/></svg>
              <svg class="ma-gleam g2" viewBox="0 0 24 24"><path d="M12 0L14.5 9.5L24 12L14.5 14.5L12 24L9.5 14.5L0 12L9.5 9.5Z" fill="#bae6fd"/></svg>
              <div class="ma-plate">
                <div class="ma-num">${cfg.value}</div>
                <div class="ma-unit">${cfg.unit}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    const stage = shadow.querySelector('.ma-stage');
    const card = shadow.querySelector('.ma-card');
    const qCanvas = shadow.querySelector('.ma-quicksand');
    const qCtx = qCanvas.getContext('2d');
    const hCanvas = shadow.querySelector('.ma-char-holo');
    const hCtx = hCanvas.getContext('2d');
    const charImg = shadow.querySelector('.ma-char-img');
    const bCanvas = shadow.querySelector('.ma-burst');
    const bCtx = bCanvas.getContext('2d');
    bCanvas.width = window.innerWidth;
    bCanvas.height = window.innerHeight;

    let alive = true;
    let isHovering = false;
    let tiltX = 0, tiltY = 0, t = 0;
    let dismissTimer = null;

    const foilPatCanvas = document.createElement('canvas');
    foilPatCanvas.width = 4; foilPatCanvas.height = 4;
    const fCtx = foilPatCanvas.getContext('2d');
    fCtx.strokeStyle = 'rgba(255,255,255,0.22)'; fCtx.lineWidth = 0.6;
    fCtx.beginPath(); fCtx.moveTo(0, 4); fCtx.lineTo(4, 0); fCtx.stroke();
    const foilPattern = hCtx.createPattern(foilPatCanvas, 'repeat');

    const grains = Array.from({ length: 110 }, () => ({
      x: Math.random() * 300, y: Math.random() * 450,
      r: 0.8 + Math.random() * 2.0, vy: 0.28 + Math.random() * 0.7,
      vx: (Math.random() - 0.5) * 0.35, phase: Math.random() * Math.PI * 2,
      color: Math.random() > 0.35 ? '#fde047' : '#7dd3fc'
    }));

    let particles = [];
    function spawnBurst(count, speedScale) {
      const rect = card.getBoundingClientRect();
      const cx = rect.width ? rect.left + rect.width / 2 : window.innerWidth / 2;
      const cy = rect.height ? rect.top + rect.height / 2 : window.innerHeight / 2;
      const colors = ['#fde047', '#f59e0b', '#38bdf8', '#7dd3fc', '#bae6fd', '#ffffff', '#f472b6'];
      for (let i = 0; i < count; i++) {
        const angle = Math.random() * Math.PI * 2;
        const speed = (2.5 + Math.random() * 11.5) * speedScale;
        const roll = Math.random();
        particles.push({
          x: cx + (Math.random() - 0.5) * 60, y: cy + (Math.random() - 0.5) * 80,
          vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed - 2.0,
          size: 2 + Math.random() * 5.2, life: 1, decay: 0.007 + Math.random() * 0.013,
          color: colors[Math.floor(Math.random() * colors.length)],
          kind: roll > 0.72 ? 'star' : (roll > 0.45 ? 'bubble' : 'spark'),
          rot: Math.random() * Math.PI
        });
      }
    }

    function setVars(rx, ry, mx, my) {
      hostEl.style.setProperty('--rx', `${rx.toFixed(2)}deg`);
      hostEl.style.setProperty('--ry', `${ry.toFixed(2)}deg`);
      hostEl.style.setProperty('--mx', `${mx.toFixed(1)}%`);
      hostEl.style.setProperty('--my', `${my.toFixed(1)}%`);
      const intensity = Math.min(1, (Math.abs(ry) / 14 + Math.abs(rx) / 12) * 0.75);
      hostEl.style.setProperty('--gleam-opacity', (0.25 + intensity * 0.75).toFixed(2));
      hostEl.style.setProperty('--gleam-scale', (0.6 + intensity * 0.75).toFixed(2));
      hostEl.style.setProperty('--gleam-rot', `${(ry * 3.5).toFixed(1)}deg`);
    }

    card.addEventListener('pointerenter', () => { isHovering = true; clearTimeout(dismissTimer); });
    card.addEventListener('pointerleave', () => { isHovering = false; scheduleHide(3000); });
    /* 2026-12-15 用户要求：点一下卡片就收起，复用上面那条收起路径。 */
    card.addEventListener('click', hideNow);
    card.addEventListener('pointermove', (e) => {
      const rect = card.getBoundingClientRect();
      const px = (e.clientX - rect.left) / rect.width;
      const py = (e.clientY - rect.top) / rect.height;
      tiltY = (px - 0.5) * 34;
      tiltX = (0.5 - py) * 28;
      setVars(tiltX, tiltY, px * 100, py * 100);
    });

    /* 收起只走这一条路径：`hide` 类触发原有的 maPopOut 动画，700ms 后清空 DOM。
       悬停离开的定时收起与「点一下卡片」都调它，没有新动画、没有新元素。 */
    function hideNow() {
      clearTimeout(dismissTimer);
      if (!alive) return;
      stage.classList.remove('show');
      stage.classList.add('hide');
      setTimeout(() => {
        alive = false;
        shadow.innerHTML = '';
        isPlaying = false;
        nextInQueue();
      }, 700);
    }

    function scheduleHide(ms) {
      clearTimeout(dismissTimer);
      dismissTimer = setTimeout(hideNow, ms);
    }

    function loop() {
      if (!alive) return;
      t += 0.015;
      if (!isHovering) {
        tiltY = Math.sin(t) * 11.5;
        tiltX = Math.sin(t * 0.65) * 6.5;
        setVars(tiltX, tiltY, 50 + Math.sin(t) * 34, 50 + Math.sin(t * 0.65) * 26);
      }

      // Quicksand
      qCtx.clearRect(0, 0, 300, 450);
      for (const g of grains) {
        g.x += g.vx + tiltY * 0.04; g.y += g.vy + Math.abs(tiltX) * 0.02; g.phase += 0.08;
        if (g.y > 455) { g.y = -5; g.x = Math.random() * 300; }
        if (g.x < -5) g.x = 305; if (g.x > 305) g.x = -5;
        qCtx.fillStyle = g.color; qCtx.globalAlpha = 0.25 + 0.75 * Math.abs(Math.sin(g.phase));
        qCtx.beginPath(); qCtx.arc(g.x, g.y, g.r, 0, Math.PI * 2); qCtx.fill();
      }
      qCtx.globalAlpha = 1;

      // Character-only laser foil + glossy white reflection
      if (charImg.complete && charImg.naturalWidth > 0) {
        hCtx.clearRect(0, 0, 300, 450);
        hCtx.globalCompositeOperation = 'source-over';
        hCtx.drawImage(charImg, 0, 0, 300, 450);
        hCtx.globalCompositeOperation = 'source-atop';

        const shiftX = tiltY * 14, shiftY = tiltX * 10;
        const grad = hCtx.createLinearGradient(-160 + shiftX, -100 + shiftY, 460 + shiftX, 550 + shiftY);
        grad.addColorStop(0.28, 'rgba(0,0,0,0)');
        grad.addColorStop(0.38, 'rgba(255,110,180,0.55)');
        grad.addColorStop(0.46, 'rgba(255,235,120,0.65)');
        grad.addColorStop(0.54, 'rgba(110,255,220,0.65)');
        grad.addColorStop(0.62, 'rgba(110,190,255,0.65)');
        grad.addColorStop(0.70, 'rgba(195,130,255,0.55)');
        grad.addColorStop(0.80, 'rgba(0,0,0,0)');
        hCtx.fillStyle = grad; hCtx.fillRect(0, 0, 300, 450);
        hCtx.fillStyle = foilPattern; hCtx.fillRect(0, 0, 300, 450);

        const specOffset = tiltY * 18 - tiltX * 10;
        const spec = hCtx.createLinearGradient(-80 + specOffset, -60, 260 + specOffset, 420);
        spec.addColorStop(0.41, 'rgba(255,255,255,0)');
        spec.addColorStop(0.47, 'rgba(255,255,255,0.25)');
        spec.addColorStop(0.50, 'rgba(255,255,255,0.82)');
        spec.addColorStop(0.53, 'rgba(255,255,255,0.22)');
        spec.addColorStop(0.56, 'rgba(255,255,255,0)');
        spec.addColorStop(0.59, 'rgba(255,255,255,0.35)');
        spec.addColorStop(0.61, 'rgba(255,255,255,0)');
        hCtx.fillStyle = spec; hCtx.fillRect(0, 0, 300, 450);
      }

      // Burst + ambient particles
      bCtx.clearRect(0, 0, bCanvas.width, bCanvas.height);
      if (stage.classList.contains('show') && Math.random() < 0.5) {
        const rect = card.getBoundingClientRect();
        if (rect.width) {
          particles.push({
            x: rect.left + Math.random() * rect.width, y: rect.top + Math.random() * rect.height,
            vx: (Math.random() - 0.5) * 1.2, vy: -0.8 - Math.random() * 1.6,
            size: 1.8 + Math.random() * 3.5, life: 1, decay: 0.014 + Math.random() * 0.01,
            color: Math.random() > 0.45 ? '#fde047' : '#7dd3fc',
            kind: Math.random() > 0.5 ? 'star' : 'bubble', rot: Math.random() * Math.PI
          });
        }
      }
      particles = particles.filter(p => p.life > 0);
      for (const p of particles) {
        p.x += p.vx; p.y += p.vy; p.vy += p.kind === 'bubble' ? 0.04 : 0.11;
        p.vx *= 0.985; p.rot += 0.06; p.life -= p.decay;
        bCtx.globalAlpha = Math.max(0, p.life);
        if (p.kind === 'bubble') {
          bCtx.strokeStyle = p.color; bCtx.lineWidth = 1.5;
          bCtx.beginPath(); bCtx.arc(p.x, p.y, p.size * 1.25, 0, Math.PI * 2); bCtx.stroke();
        } else if (p.kind === 'star') {
          bCtx.fillStyle = p.color;
          bCtx.save(); bCtx.translate(p.x, p.y); bCtx.rotate(p.rot);
          bCtx.beginPath();
          bCtx.moveTo(0, -p.size * 1.6); bCtx.quadraticCurveTo(0, 0, p.size * 1.6, 0);
          bCtx.quadraticCurveTo(0, 0, 0, p.size * 1.6); bCtx.quadraticCurveTo(0, 0, -p.size * 1.6, 0);
          bCtx.quadraticCurveTo(0, 0, 0, -p.size * 1.6); bCtx.fill(); bCtx.restore();
        } else {
          bCtx.fillStyle = p.color;
          bCtx.beginPath(); bCtx.arc(p.x, p.y, p.size, 0, Math.PI * 2); bCtx.fill();
        }
      }
      bCtx.globalAlpha = 1;
      requestAnimationFrame(loop);
    }

    // Trigger entrance
    requestAnimationFrame(() => {
      stage.classList.add('show');
      spawnBurst(200, 1.0);
      setTimeout(() => spawnBurst(140, 1.35), 220);
      if (cfg.sound) playSound();
      scheduleHide(cfg.duration);
      loop();
    });
  }

  function nextInQueue() {
    if (isPlaying || queue.length === 0) return;
    isPlaying = true;
    playOne(queue.shift());
  }

  const MeruAchievement = {
    show(options) {
      queue.push(options || {});
      nextInQueue();
    },
    registerFrame(name, frameDef) {
      customFrames[name] = frameDef;
    }
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = MeruAchievement;
  } else {
    global.MeruAchievement = MeruAchievement;
  }
})(typeof window !== 'undefined' ? window : this);
