// ==UserScript==
// @name         X 隐藏已点赞的推文
// @namespace    x-hide-liked-tweets
// @version      1.0.0
// @downloadURL  https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/x-hide-liked-tweets.user.js
// @updateURL    https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/x-hide-liked-tweets.user.js
// @description  自动隐藏 X (Twitter) 网页版里你已经点过赞的推文：时间线、列表、搜索、通知都生效。支持"隐藏/折叠"两种模式，Alt+Shift+L 打开控制面板。
// @author       you
// @match        https://x.com/*
// @match        https://twitter.com/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ================= 可调参数 ================= */
  const CFG_KEY = 'xhlk:cfg:v1';
  const DEBOUNCE_MS = 150;      // DOM 变化后的去抖间隔
  const SWEEP_MS = 1500;        // 兜底全量扫描间隔
  /* =========================================== */

  const SEL_TWEET = 'article[data-testid="tweet"]';
  const SEL_UNLIKE = '[data-testid="unlike"]';  // 已点赞时按钮的 testid 会从 like 变成 unlike
  const CLS = 'xhlk-liked';

  const DEFAULTS = {
    enabled: true,
    mode: 'hide',         // hide = 直接隐藏；dim = 压扁成一条、悬停展开
    skipDetail: true,     // 推文详情页的主贴不隐藏（否则点进去一片空白）
    skipLikesPage: true,  // 点赞/喜欢列表页不隐藏（那页全是已点赞的）
  };

  let cfg = loadCfg();
  let hiddenCount = 0;
  let panel = null;

  /* ---------------- 配置读写 ---------------- */

  function loadCfg() {
    try {
      return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(CFG_KEY) || '{}'));
    } catch (e) {
      return Object.assign({}, DEFAULTS);
    }
  }

  function saveCfg() {
    try {
      localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
    } catch (e) { /* 隐私模式等情况忽略 */ }
  }

  /* ---------------- 样式 ---------------- */

  function injectStyle() {
    if (document.getElementById('xhlk-style')) return;
    const st = document.createElement('style');
    st.id = 'xhlk-style';
    st.textContent = `
      /* 模式一：直接隐藏 */
      html.xhlk-hide article.${CLS} { display: none !important; }

      /* 模式二：压扁成一条，鼠标悬停恢复 */
      html.xhlk-dim article.${CLS} {
        max-height: 92px !important;
        overflow: hidden !important;
        opacity: .45;
        filter: blur(1.2px);
        transition: opacity .15s ease, filter .15s ease;
      }
      html.xhlk-dim article.${CLS}:hover {
        max-height: none !important;
        overflow: visible !important;
        opacity: 1;
        filter: none;
      }

      /* 控制面板 */
      #xhlk-panel {
        position: fixed; left: 16px; bottom: 16px; z-index: 2147483647;
        width: 232px; padding: 10px 12px 12px;
        max-height: calc(100vh - 32px); overflow-y: auto;
        background: #15202b; color: #e7e9ea;
        border: 1px solid rgba(255,255,255,.15); border-radius: 12px;
        box-shadow: 0 8px 28px rgba(0,0,0,.45);
        font: 12px/1.6 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        display: none; user-select: none;
      }
      #xhlk-panel.on { display: block; }
      #xhlk-panel .hd {
        display: flex; align-items: center; gap: 6px;
        font-weight: 700; font-size: 13px; margin-bottom: 8px;
      }
      #xhlk-panel .cnt {
        font-weight: 400; color: #1d9bf0; margin-left: auto;
      }
      #xhlk-panel .x {
        background: none; border: 0; color: #8b98a5; font-size: 16px;
        cursor: pointer; padding: 0 2px; line-height: 1;
      }
      #xhlk-panel .x:hover { color: #e7e9ea; }
      #xhlk-panel label {
        display: flex; align-items: center; gap: 6px;
        padding: 3px 0; cursor: pointer; color: #c7ccd1;
      }
      #xhlk-panel input { accent-color: #1d9bf0; margin: 0; cursor: pointer; }
      #xhlk-panel .row { display: flex; align-items: center; gap: 12px; padding: 3px 0; color: #c7ccd1; }
      #xhlk-panel .sep { height: 1px; background: rgba(255,255,255,.1); margin: 7px 0; }
      #xhlk-panel .tip { color: #6b7785; font-size: 11px; margin-top: 6px; }
    `;
    document.head.appendChild(st);
  }

  /* ---------------- 判定逻辑 ---------------- */

  // 这条推文是否已被当前账号点赞
  function isLiked(article) {
    const btn = article.querySelector(SEL_UNLIKE);
    if (!btn) return false;
    // 排除嵌套推文（引用推文）里的按钮
    return btn.closest(SEL_TWEET) === article;
  }

  // 取推文 id
  function statusId(article) {
    const t = article.querySelector('time');
    const link = t ? t.closest('a[href*="/status/"]') : article.querySelector('a[href*="/status/"]');
    if (!link) return '';
    const m = (link.getAttribute('href') || '').match(/\/status\/(\d+)/);
    return m ? m[1] : '';
  }

  // 当前页面的主贴 id（详情页时存在）
  function focalId() {
    const m = location.pathname.match(/\/status\/(\d+)/);
    return m ? m[1] : '';
  }

  // 点赞页 / 喜欢页：这一页本来就全是点过赞的，隐藏了就没东西可看
  function isLikesPage() {
    return /^\/(i\/history\/likes|i\/likes|[^/]+\/likes)(\/|$)/.test(location.pathname);
  }

  /* ---------------- 核心扫描 ---------------- */

  function scan() {
    const root = document.documentElement;
    root.classList.toggle('xhlk-hide', cfg.enabled && cfg.mode === 'hide');
    root.classList.toggle('xhlk-dim', cfg.enabled && cfg.mode === 'dim');

    const articles = document.querySelectorAll(SEL_TWEET);
    let n = 0;

    const blocked = !cfg.enabled || (cfg.skipLikesPage && isLikesPage());
    const fid = cfg.skipDetail ? focalId() : '';

    for (const a of articles) {
      let hide = false;
      if (!blocked && isLiked(a)) {
        hide = !(fid && statusId(a) === fid);
      }
      if (hide) {
        a.classList.add(CLS);
        n++;
      } else {
        a.classList.remove(CLS);
      }
    }

    hiddenCount = n;
    if (panel) {
      const c = panel.querySelector('.cnt');
      if (c) c.textContent = cfg.enabled ? `已隐藏 ${n}` : '已关闭';
    }
  }

  /* ---------------- 触发机制 ---------------- */

  let timer = null;
  function schedule() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      scan();
    }, DEBOUNCE_MS);
  }

  /* ---------------- 控制面板 ---------------- */

  function buildPanel() {
    panel = document.createElement('div');
    panel.id = 'xhlk-panel';
    panel.innerHTML = `
      <div class="hd">隐藏已点赞的推文 <span class="cnt">0</span><button class="x" title="关闭">×</button></div>
      <label><input type="checkbox" id="xhlk-en"> 启用</label>
      <div class="sep"></div>
      <div class="row">模式
        <label><input type="radio" name="xhlk-mode" value="hide"> 隐藏</label>
        <label><input type="radio" name="xhlk-mode" value="dim"> 折叠</label>
      </div>
      <div class="sep"></div>
      <label><input type="checkbox" id="xhlk-detail"> 详情页主贴不隐藏</label>
      <label><input type="checkbox" id="xhlk-likes"> 点赞列表页不隐藏</label>
      <div class="tip">Alt+Shift+L 打开/关闭面板</div>
    `;
    document.body.appendChild(panel);

    const $ = (s) => panel.querySelector(s);
    const en = $('#xhlk-en');
    const detail = $('#xhlk-detail');
    const likes = $('#xhlk-likes');

    const sync = () => {
      en.checked = cfg.enabled;
      detail.checked = cfg.skipDetail;
      likes.checked = cfg.skipLikesPage;
      panel.querySelectorAll('input[name="xhlk-mode"]').forEach((r) => {
        r.checked = r.value === cfg.mode;
      });
    };

    en.addEventListener('change', () => { cfg.enabled = en.checked; saveCfg(); scan(); });
    detail.addEventListener('change', () => { cfg.skipDetail = detail.checked; saveCfg(); scan(); });
    likes.addEventListener('change', () => { cfg.skipLikesPage = likes.checked; saveCfg(); scan(); });
    panel.querySelectorAll('input[name="xhlk-mode"]').forEach((r) => {
      r.addEventListener('change', () => {
        if (r.checked) { cfg.mode = r.value; saveCfg(); scan(); }
      });
    });
    panel.querySelector('.x').addEventListener('click', () => panel.classList.remove('on'));

    // 面板本身引起的 DOM 变化不用触发扫描
    panel.addEventListener('click', (e) => e.stopPropagation());

    sync();
  }

  function togglePanel() {
    if (!panel) buildPanel();
    panel.classList.toggle('on');
    if (panel.classList.contains('on')) scan();
  }

  /* ---------------- 启动 ---------------- */

  function start() {
    injectStyle();
    scan();

    new MutationObserver(schedule).observe(document.body, {
      childList: true,
      subtree: true,
    });

    setInterval(scan, SWEEP_MS);          // 兜底轮询：覆盖 SPA 路由切换、虚拟列表复用
    window.addEventListener('popstate', schedule);
    document.addEventListener('visibilitychange', schedule);
  }

  window.addEventListener(
    'keydown',
    (e) => {
      if (e.altKey && e.shiftKey && (e.key === 'l' || e.key === 'L')) {
        e.preventDefault();
        togglePanel();
      }
    },
    true
  );

  if (document.body) start();
  else window.addEventListener('DOMContentLoaded', start, { once: true });

  console.log('[X 隐藏已点赞] 已加载，Alt+Shift+L 打开面板');
})();
