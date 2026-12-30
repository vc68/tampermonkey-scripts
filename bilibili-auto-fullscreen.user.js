// ==UserScript==
// @name         B站自动网页全屏（每个视频仅首次）
// @namespace    https://github.com/workbuddy/bilibili-auto-web-fullscreen
// @version      1.1.0
// @downloadURL  https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/bilibili-auto-fullscreen.user.js
// @updateURL    https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/bilibili-auto-fullscreen.user.js
// @description  在哔哩哔哩播放视频时自动进入「网页全屏」（非系统全屏，不受浏览器交互限制）。每个视频只自动进入一次；手动退出后不会被再次强行拉回；切换到下一个视频时重新生效。
// @author       WorkBuddy AI
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/list/*
// @match        https://www.bilibili.com/bangumi/play/*
// @match        https://www.bilibili.com/cheese/play/*
// @match        https://player.bilibili.com/*
// @icon         https://www.bilibili.com/favicon.ico
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  /* ===================== 配置区（可按需修改） ===================== */

  // 总开关：设为 false 可临时停用本脚本
  const ENABLED = true;

  // 触发方式（可同时开启）：
  const TRIGGER_ON_PLAY = true;   // 视频开始播放时自动进入网页全屏（默认）
  const TRIGGER_ON_LOAD = false;  // 播放器控件一出现就自动进入（不等播放）

  // 每个视频只自动触发一次：手动退出后不会被再次强行拉回（强烈建议保持 true）
  const ONLY_ONCE_PER_VIDEO = true;

  // 打开新视频（换 P / 换集 / 点推荐）时是否重新武装自动全屏
  const REARM_ON_NEW_VIDEO = true;

  // 在控制台打印调试日志
  const DEBUG = false;

  // 点击网页全屏按钮前的等待/重试参数（控件是动态加载的，可能还没出现）
  const RETRY_INTERVAL_MS = 200;  // 重试间隔
  const MAX_RETRIES = 40;         // 最多重试约 8 秒

  /* ================================================================== */

  const LOG_PREFIX = '[B站自动网页全屏]';
  const log = (...a) => { if (DEBUG) console.log(LOG_PREFIX, ...a); };

  /* ---------------- 状态 ---------------- */

  // 当前视频的唯一标识（换了视频就重置状态）
  let currentKey = null;
  // 当前视频是否已经自动进入过网页全屏
  let autoEntered = false;
  // 用户是否主动退出过网页全屏（当前视频内不再自动进入）
  let userExited = false;
  // 上一次观测到的全屏状态，用于识别「从全屏 -> 非全屏」的退出动作
  let lastKnownFullscreen = false;

  let retryTimer = null;      // 进入全屏的重试定时器
  let exitProbeTimer = null;  // 退出确认的防抖定时器

  /* ---------------- 工具函数 ---------------- */

  /**
   * 当前视频的唯一标识。
   * 关键点：不能再用 <video> 元素本身做去重 —— B 站退出网页全屏时会重建播放器 DOM，
   * <video> 会变成新对象，导致「每个视频只触发一次」的判断失效。
   * 这里改用 URL 维度：路径 + bvid/ep + 分P 参数。
   */
  function getVideoKey() {
    try {
      const q = new URLSearchParams(location.search);
      const part = q.get('p') || '';                                   // 分P
      const ep = q.get('ep') || q.get('season_id') || '';              // 番剧 / 课程
      const bvid = q.get('bvid') || '';                                // 列表页用 bvid
      return [location.origin, location.pathname, bvid, ep, part].join('|');
    } catch (e) {
      return location.href;
    }
  }

  function getPlayerContainer() {
    return document.querySelector('.bpx-player-container') ||
           document.querySelector('#bilibili-player');
  }

  /**
   * 是否处于网页全屏状态。
   * B 站网页全屏是「CSS class 模式」，不是浏览器原生 Fullscreen API，
   * 因此可以通过 JS 直接触发，没有「需用户交互」的限制。
   * 原生网页全屏的标记（来自 B 站自身代码）：
   *   body.webscreen-fix  +  播放器容器 mode-webscreen  +  容器 data-screen="web"
   */
  function isWebFullscreen() {
    if (document.body && document.body.classList.contains('webscreen-fix')) return true;
    const container = getPlayerContainer();
    if (container && container.classList.contains('mode-webscreen')) return true;
    if (document.querySelector('[data-screen="web"]')) return true;
    return false;
  }

  function clearRetry() {
    if (retryTimer) {
      clearInterval(retryTimer);
      retryTimer = null;
    }
  }

  /**
   * 点击「网页全屏」进入按钮（.bpx-player-ctrl-web-enter）。
   * 已处于网页全屏时该按钮会变成「退出」图标（class 不同），
   * 所以这里只找「进入」图标 —— 已进入时自然找不到，不会误退出。
   */
  function clickWebEnterButton() {
    // 安全闸：万一此刻已经在全屏了，绝不点击（防止点到「退出」）
    if (isWebFullscreen()) return false;

    // 首选：进入态的图标
    const icon = document.querySelector('.bpx-player-ctrl-btn-icon.bpx-player-ctrl-web-enter');
    if (icon) {
      icon.click();
      return true;
    }
    // 兜底：整个网页全屏按钮
    const btn = document.querySelector('.bpx-player-ctrl-web');
    if (btn) {
      btn.click();
      return true;
    }
    return false;
  }

  /** 尝试进入网页全屏，带重试（等待控件渲染出来） */
  function enterWebFullscreen() {
    if (!ENABLED) return;
    if (isWebFullscreen()) {
      log('已在网页全屏，跳过');
      return;
    }
    clearRetry();

    let tries = 0;
    retryTimer = setInterval(() => {
      tries++;

      // 已进入（可能被 B 站自己或我们的点击带入）
      if (isWebFullscreen()) {
        clearRetry();
        log('已处于网页全屏');
        return;
      }
      // 用户在等待期间主动退出了，放弃
      if (userExited) {
        clearRetry();
        log('用户已退出，放弃进入');
        return;
      }
      if (clickWebEnterButton()) {
        clearRetry();
        log('已触发网页全屏');
        return;
      }
      if (tries >= MAX_RETRIES) {
        clearRetry();
        log('未找到网页全屏按钮，停止重试');
      }
    }, RETRY_INTERVAL_MS);
  }

  /* ---------------- 核心逻辑 ---------------- */

  /** 切换到新视频时重置状态（重新武装自动全屏） */
  function resetForNewVideo(key) {
    currentKey = key;
    autoEntered = false;
    userExited = false;
    clearRetry();
    lastKnownFullscreen = isWebFullscreen();
    log('切换到新视频，状态已重置：' + key);
  }

  /** 处理一次自动触发 */
  function handleAuto(video) {
    if (!ENABLED || !video) return;

    const key = getVideoKey();
    if (key !== currentKey) {
      if (REARM_ON_NEW_VIDEO || currentKey === null) {
        resetForNewVideo(key);
      } else {
        currentKey = key;
      }
    }

    if (ONLY_ONCE_PER_VIDEO && autoEntered) return;  // 本视频已自动进入过
    if (userExited) return;                          // 用户已手动退出，尊重用户

    autoEntered = true;
    enterWebFullscreen();
  }

  /**
   * 退出检测：只要观测到「全屏 -> 非全屏」，就认为是你主动退出了，
   * 于是把当前视频标记为「已退出」，不再自动进入。
   * 带防抖：短暂抖动（DOM 重渲染）不算退出，400ms 后仍未全屏才判定。
   */
  function probeExit() {
    if (exitProbeTimer) clearTimeout(exitProbeTimer);
    exitProbeTimer = setTimeout(() => {
      exitProbeTimer = null;
      if (!isWebFullscreen()) {
        userExited = true;
        log('检测到已退出网页全屏，本视频不再自动进入');
      }
    }, 400);
  }

  function watchFullscreenChange() {
    lastKnownFullscreen = isWebFullscreen();
    const observer = new MutationObserver(() => {
      const now = isWebFullscreen();
      if (now === lastKnownFullscreen) return;
      lastKnownFullscreen = now;
      if (!now) probeExit();  // 从全屏变为非全屏
    });
    // 监听整棵树的 class 变化，覆盖 body.webscreen-fix 与播放器容器 mode-webscreen
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
      subtree: true,
    });
  }

  /* ---------- 触发方式 1：视频开始播放时 ---------- */
  if (TRIGGER_ON_PLAY) {
    // 'play' 事件不冒泡，但用捕获阶段监听 document 可以稳定捕获到 <video> 上的该事件。
    document.addEventListener('play', (e) => {
      const v = e.target;
      if (v && v.tagName === 'VIDEO' &&
          (v.closest('.bpx-player-container') || v.closest('#bilibili-player'))) {
        handleAuto(v);
      }
    }, true);
  }

  /* ---------- 触发方式 2：控件一出现就进入（不依赖播放） ---------- */
  if (TRIGGER_ON_LOAD) {
    const observer = new MutationObserver(() => {
      const player = getPlayerContainer();
      if (player) {
        observer.disconnect();
        handleAuto(player.querySelector('video') || document.createElement('video'));
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  /* ---------- 始终开启：退出检测 ---------- */
  if (ENABLED && ONLY_ONCE_PER_VIDEO) {
    watchFullscreenChange();
  }

  if (ENABLED) {
    console.log(LOG_PREFIX, '脚本已加载（v1.1.0）。每个视频仅在首次播放时自动进入网页全屏；手动退出后不会再次进入。');
  }
})();
