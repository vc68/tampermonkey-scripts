// ==UserScript==
// @name         X 自动展开：Show probable spam / 可能包含垃圾信息的回复
// @namespace    x-auto-expand-replies
// @version      1.0.0
// @downloadURL  https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/x-auto-expand-replies.user.js
// @updateURL    https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/x-auto-expand-replies.user.js
// @description  自动点击 X (Twitter) 网页版回复列表底部的 "Show probable spam"（显示可能包含垃圾信息的回复）等折叠入口，让回复默认全部展开。Alt+Shift+X 临时开关。
// @match        https://x.com/*
// @match        https://twitter.com/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ================= 可调参数 ================= */
  const MAX_CLICKS_PER_PAGE = 8;    // 同一个帖子最多自动点几次，防止无限加载
  const MIN_GAP_MS = 800;           // 两次点击的最小间隔（毫秒）
  const SCAN_INTERVAL_MS = 1200;    // 兜底轮询间隔（毫秒）
  const MAX_LABEL_LEN = 90;         // 按钮文字长度上限，避免误点到整条推文
  /* =========================================== */

  // 匹配的按钮文案（多语言）。要加别的语言，往这里补正则即可。
  const PATTERNS = [
    /show probable spam/i,
    /show more replies/i,
    /show additional replies/i,
    /show \d+ more repl/i,
    /显示.{0,10}垃圾/,       // 显示可能包含垃圾信息的回复
    /显示更多回复/,
    /显示其他回复/,
    /显示附加回复/,
    /显示\s*\d+\s*条回复/,
  ];

  const SELECTOR = 'div[role="button"], button, [role="link"]';

  let enabled = true;
  let clickCount = 0;
  let lastClickAt = 0;
  let pageKey = location.pathname;

  const clicked = new WeakSet();   // 已经点过的节点，避免重复
  const retried = new WeakSet();   // 已经补过指针事件的节点

  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();

  function isLabel(el) {
    const t = norm(el.innerText || el.textContent);
    if (!t || t.length > MAX_LABEL_LEN) return false;
    return PATTERNS.some((re) => re.test(t));
  }

  // 只取"最内层"的可点击节点：否则外层容器（推文 + 折叠入口）的文字里也含关键词，会点错
  function isInnermost(el) {
    for (const d of el.querySelectorAll(SELECTOR)) {
      if (isLabel(d)) return false;
    }
    return true;
  }

  // React 有时不响应 el.click()，补一套完整指针事件
  function firePointer(el) {
    const r = el.getBoundingClientRect();
    const base = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
    };
    try {
      el.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerId: 1, isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mousedown', base));
      el.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerId: 1, isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mouseup', base));
      el.dispatchEvent(new MouseEvent('click', base));
    } catch (e) {
      el.click();
    }
  }

  function tryClick() {
    if (!enabled) return;

    // 切换帖子 -> 重置计数
    if (location.pathname !== pageKey) {
      pageKey = location.pathname;
      clickCount = 0;
    }
    if (clickCount >= MAX_CLICKS_PER_PAGE) return;

    const now = Date.now();
    if (now - lastClickAt < MIN_GAP_MS) return;

    let target = null;
    for (const el of document.querySelectorAll(SELECTOR)) {
      if (clicked.has(el)) continue;
      if (el.getAttribute('aria-disabled') === 'true') continue;
      if (!isLabel(el) || !isInnermost(el)) continue;
      target = el; // 取最后一个 = 页面最靠下的那个入口
    }
    if (!target) return;

    clicked.add(target);
    clickCount++;
    lastClickAt = now;

    target.click();

    // 600ms 后按钮还在，说明没生效，补一次指针事件
    setTimeout(() => {
      if (!target.isConnected) return;
      if (!isLabel(target)) return;
      if (retried.has(target)) return;
      retried.add(target);
      firePointer(target);
    }, 600);
  }

  /* ---------------- 触发机制 ---------------- */

  // 1) DOM 变化时去抖触发
  let timer = null;
  function schedule() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      tryClick();
    }, 250);
  }

  const start = () => {
    new MutationObserver(schedule).observe(document.body, {
      childList: true,
      subtree: true,
    });
    setInterval(tryClick, SCAN_INTERVAL_MS); // 2) 兜底轮询
    setTimeout(tryClick, 800);
  };

  if (document.body) start();
  else window.addEventListener('DOMContentLoaded', start, { once: true });

  // 3) Alt+Shift+X 临时开关（控制台也会打日志）
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.altKey && e.shiftKey && (e.key === 'x' || e.key === 'X')) {
        enabled = !enabled;
        console.log('[X 自动展开]', enabled ? '已开启' : '已暂停');
      }
    },
    true
  );

  console.log('[X 自动展开] 已加载，Alt+Shift+X 可临时开关');
})();
