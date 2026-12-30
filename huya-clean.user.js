// ==UserScript==
// @name         虎牙净化 · 免登录最高画质 + 全站去广告 + 拦 PCDN
// @namespace    hyq.self
// @version      1.1.0
// @downloadURL  https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/huya-clean.user.js
// @updateURL    https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/huya-clean.user.js
// @description  虎牙网页版自用增强：①全站去广告（页面/播放器/推广浮层/前贴片）②阻止 WebRTC + P2P 域名（PCDN 上传，省上行带宽）③免登录解锁全部清晰度并自动切最高档 ④进房自动开启剧场模式 ⑤屏蔽未登录强制登录弹窗 ⑥黑屏看门狗。右下角「虎」字按钮可逐项开关。
// @author       self
// @match        *://*.huya.com/*
// @run-at       document-start
// @grant        none
// @noframes
// @license      MIT
// ==/UserScript==

/*
 * 设计说明（参考并整合了 greasyfork 上 5 个脚本的思路，重写为单文件、无 jQuery 依赖的版本）：
 *   604192  虎牙免登录增强 —— 清晰度 data.status 置 0 解锁、roomHeartbeat 计数清零、登录窗"只挡自动弹出"策略
 *   599686  虎牙直播净化   —— 广告选择器清单、前贴片 preadShow 频次、:not(:has(video)) 防黑屏、黑屏看门狗
 *   598105  解锁高分辨率   —— 锁定档位判定 .bitrate-right-btn、点第一个 li 切最高
 *   594872  页面优化       —— 样式自愈注入、深色站点的浮层控件样式
 *   574129  阻止 PCDN      —— Proxy 劫持 RTCPeerConnection / setConfiguration / fetch / XHR / WebSocket
 *
 * 关键安全约束（都是踩过坑的地方）：
 *   - 虎牙前贴片期间会把正片 <video id="hy-video"> 搬进 .pre-ab-new-wrap 里复用，
 *     所以任何"整层 display:none"的规则都必须带 :not(:has(video))，否则就是有声音没画面。
 *   - 移除节点前一律检查是否包含正片 video，包含就只清背景、不摘节点。
 *   - 自动切画质绝不跟用户抢方向盘：用户手动点过任意档位后，本页不再自动切。
 */

(() => {
  'use strict';
  if (window.__HYQ_V1__) return;
  window.__HYQ_V1__ = true;

  const IS_TOP = (() => { try { return window.top === window.self; } catch (e) { return false; } })();
  const LOG = (...a) => { try { console.log('%c[虎牙净化]', 'color:#ff8a00;font-weight:bold', ...a); } catch (e) {} };

  /* ============================================================
   * 0. 配置
   * ============================================================ */
  const CFG_KEY = 'hyq_cfg_v1';
  const DEFAULTS = {
    on: true,            // 总开关
    adBlock: true,       // 去广告
    hidePromo: true,     // 隐藏礼物栏/榜单/推广图标（底栏那排）
    hideSideRail: false, // 隐藏左侧全站导航
    blockLogin: true,    // 屏蔽未登录强制登录弹窗（手动登录不受影响）
    unlockQuality: true, // 解锁"扫码即享"等锁定清晰度
    autoBest: true,      // 进房自动切最高画质
    theater: true,       // 进房自动开启剧场模式
    blockPcdn: true,     // 阻止 WebRTC / P2P 域名（PCDN 上传）
    rescueBlack: true    // 黑屏看门狗
  };

  function loadCfg() {
    try {
      const raw = localStorage.getItem(CFG_KEY);
      if (!raw) return Object.assign({}, DEFAULTS);
      const o = JSON.parse(raw);
      return Object.assign({}, DEFAULTS, (o && typeof o === 'object') ? o : {});
    } catch (e) { return Object.assign({}, DEFAULTS); }
  }
  const cfg = loadCfg();
  function saveCfg() { try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {} }

  const $ = (s, r) => { try { return (r || document).querySelector(s); } catch (e) { return null; } };
  const $$ = (s, r) => { try { return Array.prototype.slice.call((r || document).querySelectorAll(s)); } catch (e) { return []; } };

  const STAT = { hidden: 0, removed: 0, pcdn: 0, switched: '' };

  /* ============================================================
   * 1. 阻止 PCDN（WebRTC 上传通道 + P2P 域名）—— 必须最早装
   * ============================================================ */
  const PCDN_HOST_RE = /^(?:[a-z0-9-]+\.)*(?:p2p|pcdn)[a-z0-9-]*\.(?:huya|huyacdn|msstatic)\.(?:com|cn)$/i;

  function isPcdnHost(host) {
    if (!host) return false;
    host = String(host).toLowerCase().replace(/\.$/, '');
    if (host === 'p2p.huya.com') return true;
    return PCDN_HOST_RE.test(host);
  }

  function urlHost(input) {
    try {
      let value = '';
      if (typeof input === 'string') value = input;
      else if (input && typeof input.url === 'string') value = input.url;
      else return '';
      if (!value) return '';
      return new URL(value, location.href).hostname;
    } catch (e) { return ''; }
  }

  function pcdnDenied(msg) {
    STAT.pcdn++;
    return new DOMException('虎牙净化已阻止 PCDN：' + (msg || ''), 'NotAllowedError');
  }

  function installPcdnGuard() {
    // ---- WebRTC：PCDN 走的就是这条 P2P 上传通道 ----
    ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection'].forEach((key) => {
      const Native = window[key];
      if (typeof Native !== 'function') return;
      try {
        const Guarded = new Proxy(Native, {
          construct(target, args, newTarget) {
            if (cfg.blockPcdn) throw pcdnDenied('创建 WebRTC 连接');
            return Reflect.construct(target, args, newTarget);
          }
        });
        Object.defineProperty(window, key, { configurable: true, writable: true, value: Guarded });
      } catch (e) {
        try { window[key] = Native; } catch (e2) {}
      }
      try {
        const proto = Native.prototype;
        if (proto && typeof proto.setConfiguration === 'function') {
          const orig = proto.setConfiguration;
          Object.defineProperty(proto, 'setConfiguration', {
            configurable: true, writable: true,
            value: new Proxy(orig, {
              apply(target, receiver, args) {
                if (cfg.blockPcdn) throw pcdnDenied('更新 WebRTC 配置');
                return Reflect.apply(target, receiver, args);
              }
            })
          });
        }
      } catch (e) {}
    });

    // ---- fetch ----
    try {
      const origFetch = window.fetch;
      if (typeof origFetch === 'function') {
        window.fetch = new Proxy(origFetch, {
          apply(target, receiver, args) {
            if (cfg.blockPcdn) {
              const h = urlHost(args[0]);
              if (isPcdnHost(h)) return Promise.reject(pcdnDenied('fetch ' + h));
            }
            return Reflect.apply(target, receiver, args);
          }
        });
      }
    } catch (e) {}

    // ---- XHR ----
    try {
      const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
      if (proto && typeof proto.open === 'function') {
        const origOpen = proto.open;
        proto.open = new Proxy(origOpen, {
          apply(target, receiver, args) {
            if (cfg.blockPcdn) {
              const h = urlHost(args[1]);
              if (isPcdnHost(h)) throw pcdnDenied('XHR ' + h);
            }
            return Reflect.apply(target, receiver, args);
          }
        });
      }
    } catch (e) {}

    // ---- WebSocket / EventSource（P2P 信令） ----
    ['WebSocket', 'EventSource'].forEach((key) => {
      try {
        const Native = window[key];
        if (typeof Native !== 'function') return;
        window[key] = new Proxy(Native, {
          construct(target, args, newTarget) {
            if (cfg.blockPcdn) {
              const h = urlHost(args[0]);
              if (isPcdnHost(h)) throw pcdnDenied(key + ' ' + h);
            }
            return Reflect.construct(target, args, newTarget);
          }
        });
      } catch (e) {}
    });

    LOG('PCDN 拦截已就位（WebRTC / fetch / XHR / WS）');
  }

  /* ============================================================
   * 2. 样式注入（自愈：被页面清掉/搬家都会补回来）
   * ============================================================ */
  const STYLE_ID = 'hyq-style';
  let styleText = '';

  const CSS_BASE = [
    /* 房间整体背景常被塞推广大图，只清背景不藏元素 */
    '#J_mainRoom,.main-room,.room-wrap,.match-room,.room-core-l{background-image:none!important}',
    /* 广告位清空后别留白 */
    '.room-sidebar-top:empty,.room-hd-r:empty{height:0!important;padding:0!important;margin:0!important}',
    /* 解锁后的清晰度档位不再显示"扫码即享"角标 */
    '[data-hyq-unlocked] .bitrate-right-btn,[data-hyq-unlocked] .common-enjoy-btn{display:none!important}'
  ].join('\n');

  const CSS_PAGE_ADS = [
    /* 右侧栏公屏广告（广点通素材，338x191） */
    '#public-screen-ab,[id^="public-screen-ab"],#ab-banner',
    '.sidebar-banner,.sidebar-banner-link,.sidebar-banner-x',
    /* 房间头部轮播广告 */
    '#room-hd-banner,.room-hd-banner,[class*="roomBannerInfo"],[class*="bannerItem--"],[class*="bannerList--"]',
    /* 顶部通栏 / 其它 gg(广告) 位 */
    '#J_roomGgTop,.room-mod-ggTop,.room-gg-top,[id^="J_roomGg"],[class*="room-mod-gg"]',
    '#huya-ab,#huya-ab-fixed,#ab-item,.huya-ab,.J_ad,#J_adBnM,#J_roomGg2,#ggcomment',
    '.ab-wrap,.end-ab-banner,.end-ab-wrap,.banner-ab-warp',
    /* 游戏售卖 / 聊天区广告 / 守护续费推广卡 */
    '.room-business-game,.room-gameBuy,.room-gamePromote,.game-sold-comp,.room-gg-chat',
    '#wrap-ext,#wrap-income,[class*="GuardNotice--"]',
    /* 开屏 / 下载 / 打开APP 引导 */
    '#splashAd,#splash-ad,.splash-ad,.splash-ad-wrap',
    '.open-app-layer,.open-app-dialog,.download-layer,.download-ad',
    /* 列表页广告卡片与各类活动弹窗 */
    'a[class^="Ad--"],[class^="Ad--"]',
    '[class*="AdPop"],[class*="BannerPop"],[class*="RedPacket"],[class*="RedBag"]',
    '[class*="WelfarePop"],[class*="TaskPop"],[class*="FloatPop"],[class*="RecommendPop"]',
    '.room-hd a[href*="huya.com/gg/"],.room-hd a[href*="hd.huya.com"]'
  ].join(',') + '{display:none!important}';

  const CSS_PLAYER_ADS = [
    /* 播放器内推广 / 下载引导 / 角标 */
    '.huya-video-ad-fullscreen',
    '#player-download-guide-tip,#pc-watch-download-tips,#player-app-download-tip',
    '#player-game-recommend-pop,#player-subscribe-guide',
    '#player-flac-tips,#player-vr-switch-tips,#player-bitrate-tips',
    '.player-smallhandle-panel,.small-handle-tip,.component-ab,.component-ab-pannel',
    /* 控制条上的「登录免费享蓝光画质」诱导条（画质已经解锁了，留着纯误导） */
    '#player-login-guide-tip,.player-login-guide-text',
    /* 底栏那排推广图标：百宝箱 / 小黄车 / 上热门 / 更多 */
    '.diy-activity-icon,[id^="diy-activity-icon-"],.diy-activity-icon-box,.more-activity-icon-box',
    '[class*="diy-activity-icon"],[class*="more-activity-icon"],[class*="activity-icon-box"]',
    /* 「VIP享回看 / 登录看回放」金色按钮（只藏按钮，外壳里还有"返回直播"） */
    '.match-replay-trial-tip-btn,.match-replay-login-btn,.match-replay-text-gold',
    /* hyext 扩展挂件层：捞个鱼 / 互动小游戏 / 进房倒计时推广都渲染在这层 */
    '[id^="player-ext-wrap"]',
    '[class*="AdPop"],[class*="BannerPop"],[class*="RedPacket"],[class*="RedBag"]',
    '[class*="WelfarePop"],[class*="TaskPop"],[class*="FloatPop"],[class*="RecommendPop"]'
  ].join(',') + '{display:none!important}';

  /* ★ 关键：含正片的容器一律不能整层隐藏，只有"里面没有 video"时才允许 */
  const CSS_SAFE_OVERLAY = [
    '#player-recommend:not(:has(video)),#player-recommend-wrap:not(:has(video))',
    '.player-recommend-wrap:not(:has(video)),#player-end-recommend:not(:has(video))',
    '.recommend-ad-mode:not(:has(video))',
    '#hy-ad:not(:has(video)),#huya-ad:not(:has(video)),#adContainer:not(:has(video))',
    '.pre-ab-wrap:not(:has(video)),.pre-ab-new-wrap:not(:has(video))',
    '.pre-ad-reward-pannel:not(:has(video)),.new-reward-ab-container:not(:has(video))',
    '.end-ab-wrap:not(:has(video)),.end-ab-banner:not(:has(video))'
  ].join(',') + '{display:none!important}';

  const CSS_PROMO_BAR = [
    '#player-gift-wrap,.player-gift-wrap,.player-gift-left,.player-gift-right',
    '.player-gift-left-enter-list,#player-recharge-btn,#player-recharge-click',
    '#player-package-btn,#player-guard-btn,#player-noble-btn',
    '.player-box-icon,.player-chest-btn,.player-gift-tip,.more-activity-icon',
    '#gift-show-btn,.gift-show-btn',
    /* 送礼进场横幅 / 榜单 */
    '[id^="player-banner-enter"],.player-banner-enter',
    '#J_roomWeeklyRankList,#J_roomHourRank,#J_roomFansRank',
    /* 推荐动态 / 猜你喜欢 / 社区（右侧与下方杂物） */
    '#room-moments,#J_roomULike,#classify-recom,#J_communityContainer'
  ].join(',') + '{display:none!important}\n' +
  /* 礼物栏藏了之后控制条贴底。必须排除全屏，否则会锁死自动隐藏动画 */
  '#player-ctrl-wrap:not(.player-ctrl-wrap-fullscreen),.player-ctrl-wrap:not(.player-ctrl-wrap-fullscreen){bottom:0!important}';

  /* 「扫码解锁蓝光20M / 打开PC端」APP 引流弹窗（class 前缀稳定，hash 会变） */
  const CSS_APP_POPUP = [
    '[class*="pcWrap--"],[class*="codeWrap--"]',
    '[class*="ModalH5--"]:has([class*="pcWrap--"])',
    '[class*="ModalH5--"]:has([class*="codeWrap--"])'
  ].join(',') + '{display:none!important}';

  const CSS_SIDE_RAIL = '.mod-sidebar{display:none!important}#J_mainWrap{padding-left:0!important}';

  function rebuildStyle() {
    const parts = [CSS_BASE];
    if (cfg.on && cfg.adBlock) parts.push(CSS_PAGE_ADS, CSS_PLAYER_ADS, CSS_SAFE_OVERLAY, CSS_APP_POPUP);
    if (cfg.on && cfg.hidePromo) parts.push(CSS_PROMO_BAR);
    if (cfg.on && cfg.hideSideRail) parts.push(CSS_SIDE_RAIL);
    styleText = parts.join('\n');
    ensureStyle();
  }

  function ensureStyle() {
    if (!styleText) return;
    const host = document.head || document.documentElement;
    if (!host) return;
    let el = document.getElementById(STYLE_ID);
    if (!el || el.tagName !== 'STYLE') {
      el = document.createElement('style');
      el.id = STYLE_ID;
      el.textContent = styleText;
      host.appendChild(el);
    } else if (el.parentNode !== host) {
      host.appendChild(el);
    } else if (el.textContent !== styleText) {
      el.textContent = styleText;
    }
  }

  /* ============================================================
   * 3. 安全隐藏 / 移除（含正片的节点绝不整层隐藏）
   * ============================================================ */
  const HIDE_ATTR = 'data-hyq-hide';
  const NEVER_HIDE = [
    'video', 'canvas', 'body', 'html',
    '#player-ctrl-wrap', '.player-videotype-list', '.player-videotype',
    '#danmuwrap', '#danmudiv', '#danmudiv2',
    '.chat-room', '.chat-room__list', '.chat-room__wrap',
    '#pub_msg_input', '#J_RoomChatSpeaker',
    '#player-video', '#player-wrap', '#videoContainer', '#J_playerMain',
    '.room-player-wrap', '#J_mainWrap', '.duya-header'
  ].join(',');

  function mainVideo() {
    const v = document.getElementById('hy-video');
    if (v) return v;
    return $('#player-video video') || $('#videoContainer video') || $('#J_playerMain video') || $('video');
  }

  function isCoreEl(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === 'VIDEO' || tag === 'CANVAS' || tag === 'BODY' || tag === 'HTML') return true;
    try { return el.matches(NEVER_HIDE); } catch (e) { return false; }
  }

  function containsMainVideo(el) {
    const v = mainVideo();
    return !!(v && el.contains(v));
  }

  function hideEl(el, why) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (isCoreEl(el)) return false;
    /* 要藏的整层里含正片 → 只清背景 + 藏不含正片的子层 */
    if (el.children && el.children.length && containsMainVideo(el)) return safeOverlay(el, why);
    try {
      if (getComputedStyle(el).display !== 'none') el.style.setProperty('display', 'none', 'important');
      if (!el.hasAttribute(HIDE_ATTR)) {
        el.setAttribute(HIDE_ATTR, why || '1');
        STAT.hidden++;
      }
      return true;
    } catch (e) { return false; }
  }

  function dropEl(el, why) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (isCoreEl(el)) return false;
    if (containsMainVideo(el)) return false;   // 绝不摘掉装着正片的容器
    try {
      el.remove();
      STAT.removed++;
      return true;
    } catch (e) { return false; }
  }

  function hasSolidBg(el) {
    try {
      const cs = getComputedStyle(el);
      const bg = cs.backgroundColor || '';
      if (bg && bg !== 'transparent' && !/rgba?\([^)]*,\s*0\s*\)/.test(bg)) return true;
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return true;
    } catch (e) {}
    return false;
  }

  /* 覆盖层里含正片：清背景 + 放穿透 + 只藏不含正片的子层 */
  function safeOverlay(el, why) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    if (isCoreEl(el)) return false;
    try {
      if (hasSolidBg(el)) {
        el.style.setProperty('background', 'transparent', 'important');
        el.style.setProperty('background-image', 'none', 'important');
      }
      el.style.setProperty('pointer-events', 'none', 'important');
      if (!el.hasAttribute(HIDE_ATTR)) el.setAttribute(HIDE_ATTR, (why || '') + '(覆盖层-留正片)');
      const v = mainVideo();
      Array.prototype.slice.call(el.children).forEach((child) => {
        if (child === v || child.contains(v)) return;
        if (child.tagName === 'VIDEO') return;
        hideEl(child, why + '(子层)');
      });
      return true;
    } catch (e) { return false; }
  }

  /* ============================================================
   * 4. 广告清理
   * ============================================================ */
  const AD_REMOVE_SEL = [
    '#public-screen-ab', '[id^="public-screen-ab"]', '#ab-banner',
    '#J_roomGgTop', '.room-mod-ggTop', '.room-gg-top', '[id^="J_roomGg"]', '[class*="room-mod-gg"]',
    '#huya-ab', '#huya-ab-fixed', '#ab-item', '.huya-ab', '.J_ad', '#J_adBnM', '#J_roomGg2', '#ggcomment',
    '.ab-wrap', '.banner-ab-warp', '.splash-ad-wrap', '#splashAd', '#splash-ad',
    '.open-app-layer', '.open-app-dialog', '.download-layer', '.download-ad'
  ].join(',');

  const AD_IFRAME_SEL = [
    'iframe[src*=".ext.huya.com"]',
    'iframe[src*="ext-web-sub-frame"]',
    'iframe[src*="hyext"]',
    'iframe[src*="zt.huya.com"]',
    'iframe[src*="pgdt"]',
    'iframe[src*="gdt.qq.com"]'
  ].join(',');

  const AD_ASSET_SEL = 'img[src*="pgdt.gtimg.cn"],video[src*="pgdt.gtimg.cn"],[style*="pgdt.gtimg.cn"]';

  function sweepAds() {
    if (!cfg.on || !cfg.adBlock) return;
    if (!document.body) return;

    /* 1) 高置信度广告节点：直接摘掉（顺带停掉里面的广告视频/iframe） */
    $$(AD_REMOVE_SEL).forEach((el) => dropEl(el, '广告位'));

    /* 2) 播放器内 hyext 挂件 / 广告 iframe */
    $$(AD_IFRAME_SEL).forEach((el) => { try { el.remove(); STAT.removed++; } catch (e) {} });

    /* 3) 换皮兜底：广点通素材域名 */
    $$(AD_ASSET_SEL).forEach((el) => dropEl(el, '广点通素材'));

    /* 4) 侧栏顶部广告位摘掉后，空壳折叠，避免留白 */
    const sideTop = document.getElementById('J_roomSideTop') || $('.room-sidebar-top');
    if (sideTop) {
      const hasAd = sideTop.querySelector('#public-screen-ab,[id^="public-screen-ab"],#ab-banner,img,iframe,video');
      if (!hasAd && !(sideTop.textContent || '').trim()) {
        try { sideTop.style.setProperty('display', 'none', 'important'); } catch (e) {}
      }
    }

    /* 5) 房间整体背景图（常被塞主播推广大图） */
    $$('#J_mainRoom,.main-room,.room-wrap,.match-room').forEach((el) => {
      try { el.style.setProperty('background-image', 'none', 'important'); } catch (e) {}
    });
  }

  /* 4.1 播放器角标推广（右上"游戏入口"、左下"预约卡"）：按位置+文案识别，类名怎么改都能命中 */
  const CORNER_TEXT_RE = /立即下载|下载游戏|进入游戏|开始游戏|一键下载|点亮温度|点亮进度|领取福利|立即试玩|立即预约|立即进入/;
  let lastCornerScan = 0;
  function killCornerPromo() {
    if (!cfg.on || !cfg.adBlock) return;
    const now = Date.now();
    if (now - lastCornerScan < 1000) return;
    lastCornerScan = now;
    const wrap = document.getElementById('player-wrap') || document.getElementById('videoContainer') || document.getElementById('J_playerMain');
    if (!wrap) return;
    try {
      const wr = wrap.getBoundingClientRect();
      if (wr.width < 300 || wr.height < 200) return;
      const cands = [];
      (function walk(root, depth) {
        if (!root || depth < 0) return;
        for (const el of root.children) {
          if (el.id === 'danmuwrap' || el.id === 'danmudiv' || el.id === 'danmudiv2') continue;
          cands.push(el);
          if (depth > 0) walk(el, depth - 1);
        }
      })(wrap, 3);
      for (const el of cands) {
        const r = el.getBoundingClientRect();
        if (r.width < 60 || r.height < 28 || r.width > 460 || r.height > 460) continue;
        const dx = r.left - wr.left, dy = r.top - wr.top;
        const inTopRight = dx > wr.width * 0.55 && dy < wr.height * 0.22;
        const inBottomLeft = dx < wr.width * 0.35 && (r.bottom - wr.top) > wr.height * 0.72;
        if (!inTopRight && !inBottomLeft) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) continue;
        if (cs.position !== 'absolute' && cs.position !== 'fixed') continue;
        if (el.closest('#player-ctrl-wrap,#player-menu-panel,.player-menu-panel,#player-mouse-event-wrap,#player-watermark,#hy-watermark,#danmuwrap')) continue;
        if (!CORNER_TEXT_RE.test((el.innerText || '').replace(/\s+/g, ''))) continue;
        if (!el.querySelector('img,video,canvas,iframe')) continue;
        dropEl(el, '播放器角标推广');
      }
    } catch (e) {}
  }

  /* 4.2 房间标题栏右侧"点亮进度/进入"活动角标 */
  let lastHeaderScan = 0;
  function killHeaderPromo() {
    if (!cfg.on || !cfg.adBlock) return;
    const now = Date.now();
    if (now - lastHeaderScan < 1200) return;
    lastHeaderScan = now;
    const hd = document.getElementById('J_roomHeader');
    if (!hd) return;
    try {
      const hdW = hd.getBoundingClientRect().width || 1;
      for (const el of $$('div,span,a', hd)) {
        if (!/点亮温度|点亮进度|进入游戏/.test(el.textContent || '')) continue;
        let root = el, guard = 0;
        while (root.parentElement && root.parentElement !== hd && guard++ < 8) root = root.parentElement;
        if (!root.parentElement) continue;
        if (root.querySelector && root.querySelector('#J_roomTitle,.host-info,.host-pic,.host-detail')) continue;
        const r = root.getBoundingClientRect();
        if (r.width > hdW * 0.6 || r.height > 120) continue;
        dropEl(root, '标题栏活动角标');
      }
    } catch (e) {}
  }

  /* 4.3 进房时左下角"倒计时推广卡"（接口投放 + 混淆类名，只能按行为识别） */
  const POPUP_COUNTDOWN_RE = /后(自动)?关闭|\d+\s*[sS]\s*后|\d+\s*秒\s*后|倒计时|\b\d+\s*[sS]\b/;
  const POPUP_PROMO_RE = /下载|福利|领取|礼包|游戏|新人|客户端|试玩|广告|扫码|预约|点亮|道具|装备/;
  let lastPopupScan = 0;

  function isEntryPopup(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK' || tag === 'HTML' || tag === 'BODY') return false;
    let r;
    try { r = el.getBoundingClientRect(); } catch (e) { return false; }
    if (r.width < 120 || r.height < 80 || r.width > 560 || r.height > 560) return false;
    const vw = window.innerWidth, vh = window.innerHeight;
    if (!vw || !vh) return false;
    if (r.top < vh * 0.35 || r.bottom < vh * 0.5) return false;
    const onLeft = r.left < vw * 0.35;
    const onRight = r.right > vw * 0.65;
    if (!onLeft && !onRight) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) return false;
    if (cs.position !== 'fixed' && cs.position !== 'absolute') return false;
    if (el.closest('#player-ctrl-wrap,#player-menu-panel,.player-menu-panel,#danmuwrap,#danmudiv,#J_sideNav,.sidebar-recom,.duya-header,#J_roomSideHd')) return false;
    const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!txt || txt.length > 120) return false;
    const hasCountdown = POPUP_COUNTDOWN_RE.test(txt);
    const hasClose = /关闭|×|✕/.test(txt);
    const hasImg = !!el.querySelector('img,video,iframe,canvas');
    if (!hasCountdown && !(hasClose && hasImg)) return false;
    if (!hasCountdown && !POPUP_PROMO_RE.test(txt) && !hasImg) return false;
    return true;
  }

  function killEntryPopup(force) {
    if (!cfg.on || !cfg.adBlock) return;
    const now = Date.now();
    if (!force && now - lastPopupScan < 800) return;
    lastPopupScan = now;
    const body = document.body;
    if (!body) return;
    try {
      const cands = [];
      for (const c of body.children) {
        cands.push(c);
        for (const g of c.children) cands.push(g);
      }
      for (const el of cands) if (isEntryPopup(el)) dropEl(el, '进房倒计时推广卡');
    } catch (e) {}
  }

  /* 4.4 全屏后右侧弹出的广告面板 */
  const FS_EXCLUDE = '#player-ctrl-wrap,#player-menu-panel,.player-menu-panel,#danmuwrap,#danmudiv,#player-gift-wrap,[id^="smartMenu"],#player-video,#hy-video';
  const FS_AD_TEXT = /广告|跳过|关闭广告|倒计时/;
  const AD_HOST_RE = /pgdt\.gtimg\.cn|gdt\.qq\.com|doubleclick|googlesyndication|cpro\.baidu|pos\.baidu|\/adx|tanx|miaozhen/i;
  function killFullscreenAd() {
    if (!cfg.on || !cfg.adBlock) return;
    const fsEl = document.fullscreenElement;
    if (!fsEl) return;
    try {
      const vw = window.innerWidth || 1;
      for (const el of $$('div,aside,section,iframe', fsEl)) {
        const r = el.getBoundingClientRect();
        if (r.width < 140 || r.height < 90 || r.width > vw * 0.95) continue;
        if (r.left < vw * 0.45) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) continue;
        if (!(el.tagName === 'IFRAME' || cs.position === 'fixed' || parseInt(cs.zIndex || '0', 10) >= 100)) continue;
        if (el.closest(FS_EXCLUDE)) continue;
        const src = (el.getAttribute && el.getAttribute('src')) || '';
        if (src && AD_HOST_RE.test(src)) { dropEl(el, '全屏广告 iframe'); continue; }
        if (el.tagName === 'IFRAME') continue;
        if (FS_AD_TEXT.test((el.innerText || '').slice(0, 120))) dropEl(el, '全屏广告面板');
      }
    } catch (e) {}
  }

  /* 4.5 前贴片：localStorage.preadShow 是每日频次控制，把成功计数顶满就不再插 */
  function blockPreAd() {
    try {
      const raw = localStorage.getItem('preadShow');
      if (!raw) return;
      const o = JSON.parse(raw);
      if (!o || typeof o !== 'object') return;
      const today = new Date().toLocaleDateString();
      let dirty = false;
      if (o.showDate !== today) { o.showDate = today; dirty = true; }
      if (!(o.success >= 999)) { o.success = 999; dirty = true; }
      if (!(o.replaySuccess >= 999)) { o.replaySuccess = 999; dirty = true; }
      if (dirty) localStorage.setItem('preadShow', JSON.stringify(o));
    } catch (e) {}
  }

  const SKIP_TEXT_RE = /^(\d+\s*[sS秒]?\s*)?(跳过|跳过广告|关闭广告|关闭|Skip|skip)$/;
  let skipClicks = 0;
  function clickPreAdSkip() {
    if (!cfg.on || !cfg.adBlock || skipClicks >= 20) return;
    const roots = $$('.pre-ab-wrap,.pre-ab-new-wrap,#hy-ad,#huya-ad,#adContainer,.pre-ad-reward-pannel,.new-reward-ab-container');
    for (const root of roots) {
      for (const el of $$('a,button,span,div,i', root)) {
        if (el.children.length > 2) continue;
        const t = (el.textContent || '').replace(/\s+/g, '');
        if (!t || t.length > 8 || !SKIP_TEXT_RE.test(t)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 14) continue;
        try {
          el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
          el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
          el.click();
          skipClicks++;
          LOG('已点击前贴片跳过');
        } catch (e) {}
        return;
      }
    }
  }

  /* ============================================================
   * 5. 登录弹窗：只挡"自动弹出"，手动登录完全放行
   * ============================================================ */
  const LOGIN_SEL = '#HUYA-UDBSdkLgn,#UDBSdkLgn,#UDBSdkLgn-mask,#UDBSdkLgn-box';
  const LOGIN_CSS_TEXT = LOGIN_SEL.split(',').map((s) => s + '{display:none!important}').join('');
  let loginStyleEl = null;
  let loginAllowUntil = 0;
  let lastGestureAt = 0;
  let userLoginOpen = false;
  let lastLoginVisible = false;

  const LOGIN_TEXT_RE = /[登录登陆注册扫码]/;
  function isLoginish(target) {
    try {
      if (!target || !target.closest) return false;
      if (target.closest('a[href*="login" i],a[href*="udb" i],a[href*="lgn" i],[class*="login" i],[id*="login" i],[class*="udb" i],[id*="udb" i],[class*="lgn" i],[id*="lgn" i]')) return true;
      const btn = target.closest('a,button,[role="button"]');
      if (btn) {
        const own = Array.prototype.slice.call(btn.childNodes)
          .filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
        if (own && own.length <= 8 && LOGIN_TEXT_RE.test(own)) return true;
      }
    } catch (e) {}
    return false;
  }

  function removeLoginCss() {
    if (loginStyleEl) { try { loginStyleEl.remove(); } catch (e) {} loginStyleEl = null; }
  }

  function applyLoginCss() {
    if (loginStyleEl && loginStyleEl.isConnected) return;
    try {
      loginStyleEl = document.createElement('style');
      loginStyleEl.id = 'hyq-login-style';
      loginStyleEl.textContent = LOGIN_CSS_TEXT;
      (document.head || document.documentElement).appendChild(loginStyleEl);
    } catch (e) {}
  }

  function refreshLoginState() {
    let visible = false;
    try {
      const dlg = document.getElementById('HUYA-UDBSdkLgn');
      visible = !!(dlg && dlg.getClientRects().length > 0);
    } catch (e) {}
    if (lastLoginVisible && !visible) loginAllowUntil = 0;
    lastLoginVisible = visible;
    if (visible && (Date.now() < loginAllowUntil || Date.now() - lastGestureAt < 10000)) userLoginOpen = true;
    if (!visible) userLoginOpen = false;
    if (!cfg.on || !cfg.blockLogin || userLoginOpen || visible || Date.now() < loginAllowUntil) removeLoginCss();
    else applyLoginCss();
  }

  function hideLoginDialog() {
    if (!cfg.on || !cfg.blockLogin || userLoginOpen) return;
    if (Date.now() < loginAllowUntil || Date.now() - lastGestureAt < 1200) return;
    try {
      $$(LOGIN_SEL).forEach((el) => {
        if (el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none') {
          el.style.setProperty('display', 'none', 'important');
        }
      });
      $$('#player-login-tip-wrap,.player-chest-login').forEach((el) => el.remove());
    } catch (e) {}
  }

  document.addEventListener('click', (e) => {
    try {
      if (!e.isTrusted) return;
      lastGestureAt = Date.now();
      if (isLoginish(e.target)) {
        loginAllowUntil = Date.now() + 15000;
        removeLoginCss();
      }
    } catch (err) {}
  }, true);

  /* localStorage.roomHeartbeat：未登录观看时长计数器，满 180 秒强制弹登录窗。钉成极大负值即可废掉 */
  function clearHeartbeat() {
    try {
      const raw = localStorage.getItem('roomHeartbeat');
      if (raw === null) return;
      const n = Number(raw);
      if (Number.isFinite(n) && Math.abs(n) < 1e7) localStorage.setItem('roomHeartbeat', '-999999999');
    } catch (e) {}
  }

  /* ============================================================
   * 6. 清晰度：解锁 + 自动最高
   * ============================================================ */
  let tierList = null;
  let listClicks = 0;
  let userPickedQuality = false;
  let scriptClicking = false;
  const tierTries = new Map();   // 每个档位点了几次没反应，超过 3 次就放弃，往下试

  function jqData(li) {
    const jq = window.jQuery || window.$;
    if (!jq || typeof jq._data !== 'function') return null;
    try {
      const store = jq._data(li, 'data');
      return (store && store.data) || null;
    } catch (e) { return null; }
  }

  function tierName(li) {
    const span = li.querySelector('span');
    return ((span || li).textContent || '').trim();
  }

  function hasLockBadge(li) {
    return !!li.querySelector('.bitrate-right-btn,.common-enjoy-btn');
  }

  /* 把"扫码即享/请先登录"档位的 data.status 置 0 —— 播放器就是靠这个字段门禁的 */
  function unlockTiers() {
    if (!cfg.on || !cfg.unlockQuality || !tierList) return 0;
    let n = 0;
    for (const li of Array.prototype.slice.call(tierList.children)) {
      const d = jqData(li);
      if (!d) continue;                                  // 拿不到播放器数据（jQuery 未就绪）就先不动
      if (typeof d.status === 'number' && d.status !== 0) { d.status = 0; n++; }
      /* 只有确认改到了 status，才把"扫码即享"角标藏掉；改不到就保留角标，让你一眼看出没生效 */
      if (typeof d.status === 'number') li.setAttribute('data-hyq-unlocked', '1');
    }
    if (n) LOG('已解锁 ' + n + ' 个清晰度档位');
    return n;
  }

  function clickEl(el) {
    try {
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      el.click();
      return true;
    } catch (e) { return false; }
  }

  function autoPick() {
    if (!cfg.on || !cfg.autoBest || !tierList || userPickedQuality) return;
    const items = Array.prototype.slice.call(tierList.children);
    if (!items.length) return;
    const onIdx = items.findIndex((li) => li.classList.contains('on'));
    if (onIdx === 0) return;                                  // 已在最高档
    const above = onIdx === -1 ? items : items.slice(0, onIdx); // 只往高切，绝不降级
    const target = above.find((li) => (tierTries.get(tierName(li)) || 0) < 3);
    if (!target) return;                                      // 高档都点不动了，保持现状不干预
    if (listClicks >= 15) return;                             // 点击预算，杜绝死循环
    listClicks++;
    const name = tierName(target);
    tierTries.set(name, (tierTries.get(name) || 0) + 1);
    scriptClicking = true;
    try { clickEl(target); } catch (e) {}
    setTimeout(() => { scriptClicking = false; }, 80);
    STAT.switched = name;
    LOG('尝试切画质 →', name);
    setTimeout(() => {
      if (target.classList.contains('on')) { toast('已切到最高画质：' + name); LOG('已切换到', name); }
    }, 1600);
  }

  function ensureTierList() {
    const list = $('#player-ctrl-wrap .player-videotype-list') || $('.player-videotype-list');
    if (!list) { tierList = null; return; }
    if (list === tierList) return;
    tierList = list;
    listClicks = 0;
    tierTries.clear();
    try {
      new MutationObserver(() => {
        listClicks = Math.min(listClicks, 6);   // 列表重渲染（换房/切线路）后给一点新预算
        unlockTiers();
        setTimeout(autoPick, 250);
      }).observe(list, { childList: true });
    } catch (e) {}
    unlockTiers();
    setTimeout(autoPick, 350);
  }

  /* 用户手动点过任意档位 → 本页不再自动切，绝不抢方向盘 */
  document.addEventListener('click', (e) => {
    try {
      if (scriptClicking) return;
      const li = e.target && e.target.closest ? e.target.closest('.player-videotype-list > li') : null;
      if (!li) return;
      userPickedQuality = true;
      LOG('检测到手动选画质（' + tierName(li) + '），本页不再自动切换');
    } catch (err) {}
  }, true);

  function logTierTable() {
    if (!tierList) return '未找到清晰度列表';
    const rows = Array.prototype.map.call(tierList.children, (li) => {
      const d = jqData(li) || {};
      return tierName(li) + (li.classList.contains('on') ? '[当前]' : '') +
        '(status=' + (d.status === undefined ? '?' : d.status) + ')' +
        (hasLockBadge(li) ? '角标' : '');
    });
    return rows.join(' | ');
  }

  /* ============================================================
   * 6.5 剧场模式：进房自动开
   *   真站实测（2026-11-19，huya.com/gta5bmx520）：
   *     关：控制条右下 #player-fullpage-btn  title="剧场模式"  class="player-fullpage-btn"
   *     开：同一个按钮             title="退出剧场"   class="player-narrowpage"
   *         且 <body> 多出 mode-page-theater，播放器从 1020x634 撑到 1150x900（铺满视口）
   *   按钮原生 el.click() 就生效，不需要 isTrusted。
   * ============================================================ */
  let theaterTries = 0;
  let theaterOptOut = false;   // 用户亲手点过这个按钮 → 本房间不再自动干预

  function theaterBtn() {
    return document.getElementById('player-fullpage-btn') || $('.player-fullpage-btn') || $('.player-narrowpage');
  }

  function theaterOn() {
    try {
      if (document.body && document.body.classList.contains('mode-page-theater')) return true;
      const btn = theaterBtn();
      return !!(btn && /退出剧场/.test(btn.getAttribute('title') || ''));
    } catch (e) { return false; }
  }

  function ensureTheater() {
    if (!cfg.on || !cfg.theater || theaterOptOut) return;
    if (!document.body) return;
    if (theaterOn()) { theaterTries = 0; return; }
    if (theaterTries >= 12) return;          // 预算用完就放手，别把页面点乱
    const btn = theaterBtn();
    if (!btn) return;                        // 播放器还没建出来
    try {
      if (getComputedStyle(btn).display === 'none') return;
      theaterTries++;
      btn.click();
    } catch (e) {}
  }

  /* 用户亲手点过剧场/退出剧场 → 本房间彻底放手，绝不跟用户抢方向盘 */
  document.addEventListener('click', (e) => {
    try {
      if (!e.isTrusted) return;
      if (e.target && e.target.closest && e.target.closest('#player-fullpage-btn,.player-fullpage-btn,.player-narrowpage')) {
        theaterOptOut = true;
        LOG('你手动切换了剧场模式，本房间不再自动干预');
      }
    } catch (err) {}
  }, true);

  /* ============================================================
   * 7. 黑屏看门狗（我们只藏广告，但页面自己也会藏正片）
   * ============================================================ */
  function isVisible(el) {
    try {
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 20) return false;
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && +cs.opacity !== 0;
    } catch (e) { return true; }
  }

  function forceShowVideo() {
    const v = mainVideo();
    if (!v) return;
    let n = v;
    for (let i = 0; i < 30 && n && n.nodeType === 1 && n !== document.documentElement; i++, n = n.parentElement) {
      try {
        if (n.hasAttribute && n.hasAttribute(HIDE_ATTR)) {
          n.removeAttribute(HIDE_ATTR);
          if (n.style.display === 'none') n.style.removeProperty('display');
        }
        if (n.style) {
          if (n.style.display === 'none') n.style.removeProperty('display');
          if (n.style.visibility === 'hidden') n.style.removeProperty('visibility');
          if (n.style.opacity === '0') n.style.removeProperty('opacity');
        }
      } catch (e) {}
    }
    /* 祖先被样式表 class 藏了（inline 查不到）→ 最多强压 3 层 */
    let p = v.parentElement, forced = 0;
    for (let i = 0; i < 12 && p && p !== document.body && forced < 3; i++, p = p.parentElement) {
      try {
        if (getComputedStyle(p).display === 'none') { p.style.setProperty('display', 'block', 'important'); forced++; }
      } catch (e) {}
    }
    if (!isVisible(v)) {
      try {
        /* 注意：hy-video 原生是 inline-block，硬改 block 会高度塌陷成另一种黑屏 */
        v.style.setProperty('display', 'inline-block', 'important');
        v.style.setProperty('visibility', 'visible', 'important');
        v.style.setProperty('opacity', '1', 'important');
      } catch (e) {}
    }
  }

  function blockingOverlay(v) {
    try {
      const r = v.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (x <= 0 || y <= 0) return null;
      const el = document.elementFromPoint(x, y);
      if (!el || el === v || el.contains(v) || v.contains(el)) return null;
      if (el.closest('#player-ctrl-wrap,#danmuwrap,#danmudiv,#player-mouse-event-wrap,#player-watermark')) return null;
      if (el.tagName === 'VIDEO' || el.tagName === 'CANVAS') return null;
      const cs = getComputedStyle(el);
      if (cs.pointerEvents === 'none') return null;
      if (!hasSolidBg(el)) return null;
      const or = el.getBoundingClientRect();
      if (or.width * or.height < r.width * r.height * 0.45) return null;
      return el;
    } catch (e) { return null; }
  }

  let blindTicks = 0, lastRescue = 0, rescueStreak = 0, cooldownUntil = 0;
  function watchdog() {
    if (!cfg.on || !cfg.rescueBlack) return;
    if (document.hidden || !document.body) return;
    const v = mainVideo();
    if (!v) return;
    const invisible = !isVisible(v);
    const blocker = invisible ? null : blockingOverlay(v);
    if (!invisible && !blocker) { blindTicks = 0; rescueStreak = 0; return; }
    blindTicks++;
    if (blindTicks === 1) { if (invisible) forceShowVideo(); return; }  // 先当抖动
    const now = Date.now();
    if (now < cooldownUntil) return;
    if (now - lastRescue < 900) return;
    lastRescue = now;
    if (++rescueStreak > 6) { cooldownUntil = now + 30000; rescueStreak = 0; LOG('连续救援无效，冷却 30 秒'); return; }
    if (blocker) {
      LOG('正片被覆盖层遮挡 →', blocker.id || blocker.className || blocker.tagName);
      safeOverlay(blocker, '遮挡正片的覆盖层');
    }
    forceShowVideo();
  }

  /* ============================================================
   * 8. 轻提示
   * ============================================================ */
  function toast(msg, ms) {
    if (!document.body) return;
    try {
      const el = document.createElement('div');
      el.textContent = msg;
      el.style.cssText = 'position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:2147483647;' +
        'background:rgba(20,20,24,.94);color:#ffd08a;border:1px solid #ff8a00;border-radius:8px;' +
        'padding:7px 14px;font:12px/1.7 "Microsoft YaHei",sans-serif;pointer-events:none;' +
        'box-shadow:0 6px 20px rgba(0,0,0,.45);max-width:70vw;';
      document.body.appendChild(el);
      setTimeout(() => { try { el.remove(); } catch (e) {} }, ms || 4000);
    } catch (e) {}
  }

  /* ============================================================
   * 9. 控制面板（右下角「虎」字，Shadow DOM 隔离样式）
   * ============================================================ */
  const ROWS = [
    ['adBlock', '去广告（页面/播放器/浮层）'],
    ['hidePromo', '隐藏礼物栏 · 榜单 · 推广图标'],
    ['blockLogin', '屏蔽强制登录弹窗'],
    ['unlockQuality', '解锁全部清晰度（免登录）'],
    ['autoBest', '进房自动切最高画质'],
    ['theater', '进房自动剧场模式'],
    ['blockPcdn', '阻止 PCDN（WebRTC/P2P）'],
    ['rescueBlack', '黑屏自动救援'],
    ['hideSideRail', '隐藏左侧全站导航']
  ];
  let uiHost = null, uiShadow = null;

  function buildUI() {
    if (!IS_TOP || uiHost && uiHost.isConnected) return;
    if (!document.body) return;
    if (!uiHost) {
      uiHost = document.createElement('div');
      uiHost.id = 'hyq-host';
      uiShadow = uiHost.attachShadow({ mode: 'open' });
      uiShadow.innerHTML = [
        '<style>',
        ':host{all:initial}',
        '*{box-sizing:border-box;font-family:"Microsoft YaHei",system-ui,sans-serif}',
        '.fab{position:fixed;right:14px;bottom:14px;z-index:2147483647;width:38px;height:38px;border-radius:50%;',
        'background:rgba(24,24,28,.86);color:#ffb03a;border:1px solid rgba(255,176,58,.55);',
        'font-size:15px;font-weight:700;line-height:36px;text-align:center;cursor:pointer;',
        'box-shadow:0 4px 16px rgba(0,0,0,.45);user-select:none;opacity:.55;transition:opacity .15s,bottom .2s}',
        '.fab:hover{opacity:1}',
        /* 剧场模式下右侧是聊天栏，按钮要抬高避开输入框 */
        '.fab.raised{bottom:96px}',
        '.panel{position:fixed;right:14px;bottom:60px;z-index:2147483647;width:252px;background:rgba(22,22,26,.97);',
        'color:#ddd;border:1px solid rgba(255,255,255,.14);border-radius:10px;padding:12px 12px 10px;',
        'box-shadow:0 12px 40px rgba(0,0,0,.6);display:none}',
        '.panel.raised{bottom:142px}',
        '.panel.open{display:block}',
        '.hd{font-size:13px;font-weight:700;color:#ffb03a;margin-bottom:8px;display:flex;justify-content:space-between;align-items:center}',
        '.hd small{color:#777;font-weight:400;font-size:11px}',
        'label{display:flex;align-items:center;gap:7px;padding:4px 0;font-size:12px;cursor:pointer;color:#d8d8d8}',
        'label:hover{color:#fff}',
        'input{accent-color:#ff8a00;margin:0;width:13px;height:13px}',
        '.btns{display:flex;gap:6px;margin-top:9px}',
        'button{flex:1;background:#2b2b31;color:#ddd;border:1px solid #3d3d45;border-radius:6px;',
        'padding:5px 0;font-size:11px;cursor:pointer}',
        'button:hover{background:#3a3a42;color:#fff}',
        '.stat{margin-top:8px;padding-top:7px;border-top:1px solid rgba(255,255,255,.08);',
        'font-size:11px;color:#8a8a92;line-height:1.7;word-break:break-all;white-space:pre-line}',
        '</style>',
        '<div class="fab" id="fab" title="虎牙净化设置">虎</div>',
        '<div class="panel" id="panel">',
        '  <div class="hd"><span>虎牙净化</span><small>v1.0</small></div>',
        '  <div id="rows"></div>',
        '  <div class="btns">',
        '    <button data-act="rescan">重新扫描</button>',
        '    <button data-act="diag">诊断</button>',
        '    <button data-act="restore">恢复隐藏</button>',
        '  </div>',
        '  <div class="stat" id="stat"></div>',
        '</div>'
      ].join('');
    }
    if (!uiHost.isConnected) (document.body || document.documentElement).appendChild(uiHost);

    const rows = uiShadow.getElementById('rows');
    if (!rows.childElementCount) {
      for (const [key, label] of ROWS) {
        const lab = document.createElement('label');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = !!cfg[key];
        cb.addEventListener('change', () => {
          cfg[key] = cb.checked;
          saveCfg();
          rebuildStyle();
          if (cb.checked) { sweepAds(); ensureTierList(); }
          updateStat();
        });
        lab.appendChild(cb);
        lab.appendChild(document.createTextNode(label));
        rows.appendChild(lab);
      }
    }
    if (uiShadow.__bound) return;
    uiShadow.__bound = true;

    uiShadow.getElementById('fab').addEventListener('click', () => {
      const p = uiShadow.getElementById('panel');
      p.classList.toggle('open');
      if (p.classList.contains('open')) updateStat();
    });
    uiShadow.getElementById('panel').addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const act = btn.getAttribute('data-act');
      if (act === 'rescan') { sweepAds(); killCornerPromo(); killHeaderPromo(); killEntryPopup(true); ensureTierList(); ensureTheater(); toast('已重新扫描'); }
      if (act === 'diag') {
        LOG('诊断 → 清晰度:', logTierTable());
        LOG('诊断 → 正片:', mainVideo(), '可见:', mainVideo() && isVisible(mainVideo()));
        LOG('诊断 → 统计:', JSON.stringify(STAT));
        toast('诊断结果已打印到控制台（F12）');
      }
      if (act === 'restore') {
        $$('[' + HIDE_ATTR + ']').forEach((el) => {
          el.removeAttribute(HIDE_ATTR);
          try { el.style.removeProperty('display'); el.style.removeProperty('pointer-events'); } catch (e) {}
        });
        toast('已恢复被隐藏的元素（刷新后恢复清理）');
      }
      updateStat();
    });
    updateStat();
  }

  function updateStat() {
    if (!uiShadow) return;
    const el = uiShadow.getElementById('stat');
    if (!el) return;
    /* 剧场模式下右侧是聊天栏，把按钮和面板抬高，避免压住输入框 */
    try {
      const on = theaterOn();
      const fab = uiShadow.getElementById('fab');
      const panel = uiShadow.getElementById('panel');
      if (fab) fab.classList.toggle('raised', on);
      if (panel) panel.classList.toggle('raised', on);
    } catch (e) {}
    const v = mainVideo();
    el.textContent = '已隐藏 ' + STAT.hidden + ' · 已移除 ' + STAT.removed +
      ' · 拦 PCDN ' + STAT.pcdn + ' 次\n当前画质：' + (STAT.switched || (v ? '播放中' : '未开播')) +
      ' · 剧场：' + (theaterOn() ? '开' : '关');
  }

  /* ============================================================
   * 10. 调度
   * ============================================================ */
  installPcdnGuard();
  rebuildStyle();
  applyLoginCss();
  blockPreAd();
  clearHeartbeat();

  /* MutationObserver：只做轻活，重活交给定时器，避免弹幕把主线程拖垮 */
  let moTimer = null;
  try {
    new MutationObserver(() => {
      if (moTimer) return;
      moTimer = setTimeout(() => {
        moTimer = null;
        ensureStyle();
        refreshLoginState();
        hideLoginDialog();
      }, 200);
    }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
  } catch (e) {}

  /* 换房（SPA 路由变化）后补几刀，赶在倒计时卡片出现的第一时间 */
  let lastHref = location.href;
  function watchRoute() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    listClicks = 0;
    tierTries.clear();
    userPickedQuality = false;
    theaterTries = 0;
    theaterOptOut = false;      // 换房重新武装：新房间仍然默认开剧场
    STAT.switched = '';
    blockPreAd();
    [300, 1200, 3000].forEach((ms) => setTimeout(() => { killEntryPopup(true); sweepAds(); ensureTierList(); }, ms));
  }

  setInterval(() => {
    ensureStyle();
    clearHeartbeat();
    refreshLoginState();
    hideLoginDialog();
    ensureTierList();
    unlockTiers();
    ensureTheater();
  }, 1000);

  setInterval(() => {
    autoPick();
    updateStat();
  }, 1500);

  setInterval(() => {
    sweepAds();
    killCornerPromo();
    killHeaderPromo();
    killEntryPopup();
    clickPreAdSkip();
    blockPreAd();                 // preadShow 是播放器初始化后才写的，必须持续压
    if (document.fullscreenElement) { killFullscreenAd(); blockPreAd(); }
    watchRoute();
  }, 1000);

  setInterval(watchdog, 700);

  /* 面板等 DOM 就绪后挂 */
  function bootUI() {
    if (document.body) { buildUI(); rebuildStyle(); return; }
    document.addEventListener('DOMContentLoaded', () => { buildUI(); rebuildStyle(); }, { once: true });
  }
  bootUI();
  setInterval(() => { if (!uiHost || !uiHost.isConnected) buildUI(); }, 3000);

  /* 调试出口：控制台输入 __HYQ__.stat() / __HYQ__.tiers() / __HYQ__.rescan() 可直接查状态 */
  try {
    window.__HYQ__ = {
      cfg,
      STAT,
      stat: () => ({ ...STAT, video: mainVideo() ? { w: mainVideo().videoWidth, h: mainVideo().videoHeight, paused: mainVideo().paused } : null }),
      tiers: logTierTable,
      rescan: () => { sweepAds(); killCornerPromo(); killHeaderPromo(); killEntryPopup(true); ensureTierList(); ensureTheater(); },
      unlock: () => { unlockTiers(); autoPick(); },
      theater: () => ({ on: theaterOn(), tries: theaterTries, optOut: theaterOptOut, hasBtn: !!theaterBtn() }),
      openTheater: () => { theaterOptOut = false; theaterTries = 0; ensureTheater(); }
    };
  } catch (e) {}

  LOG('已启用：去广告 / 拦 PCDN / 免登录最高画质 / 屏蔽登录弹窗');
})();
