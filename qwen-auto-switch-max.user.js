// ==UserScript==
// @name         通义千问自动切换Qwen4-Max【v6】
// @namespace    http://tampermonkey.net/
// @version      6.0
// @downloadURL  https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/qwen-auto-switch-max.user.js
// @updateURL    https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/qwen-auto-switch-max.user.js
// @description  仅当不是 Qwen4-Max 才自动切换；定向监听触发按钮文字 + 去抖动；切换有重试上限与成功校验；找不到目标就放弃，绝不无限开下拉。新建/切换对话生效。
// @author       You
// @match        https://chat.qwen.ai/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ===== 可配置项 =====
  const TARGET = 'Qwen4-Max';     // 想默认切到的模型名（务必与菜单里显示的完全一致）
  const MAX_ATTEMPTS = 3;         // 单次切换最多重试次数（防止找不到时死循环）
  const POLL_ITEMS_MS = 120;      // 下拉展开后，轮询选项出现的间隔
  const ITEMS_TIMEOUT_MS = 2000;  // 下拉选项最长等待时间
  const COOLDOWN_MS = 1500;       // 一次切换流程结束后冷却，避免抖动
  const DEBOUNCE_MS = 300;        // 监听器触发后的去抖延迟
  const NAV_DELAY_MS = 800;       // 会话切换后延迟检查（等 SPA 渲染触发按钮）

  let busy = false;
  let lastUrl = location.href;

  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 名称匹配：精确相等优先；允许尾部挂中文/符号修饰（如 "Qwen4-Max升级"），
  // 但不接受 "-Thinking" 这类同系列变体，避免误判成"已经是目标模型"。
  function isTargetName(name) {
    const n = norm(name).toLowerCase();
    const t = norm(TARGET).toLowerCase();
    if (!n || !t) return false;
    if (n === t) return true;
    if (!n.startsWith(t)) return false;
    const rest = n.slice(t.length);
    return !/[a-z0-9]/i.test(rest);
  }

  function getTrigger() {
    return document.querySelector('[role="button"][aria-label="Select Model"].wms-trigger');
  }
  function getCurrentModelName() {
    const t = getTrigger();
    if (!t) return null;
    // 只取文字节点，避开图标/角标的干扰
    const txt = t.querySelector('.wms-trigger__text');
    return norm(txt ? txt.textContent : t.textContent);
  }

  // 等待下拉选项出现（轮询，而不是写死 700ms）
  function waitForItems() {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        const items = document.querySelectorAll('div.wms-list__item[role="option"]');
        if (items.length) return resolve(items);
        if (Date.now() - t0 > ITEMS_TIMEOUT_MS) return resolve(null);
        setTimeout(tick, POLL_ITEMS_MS);
      };
      tick();
    });
  }

  // 在菜单里找目标项：先精确匹配，再放宽（尾部修饰）
  function findTargetItem(items) {
    const exact = [];
    const loose = [];
    for (const el of items) {
      const nameEl = el.querySelector('.wms-list__name-text');
      const name = norm(nameEl ? nameEl.textContent : el.textContent);
      if (norm(name).toLowerCase() === norm(TARGET).toLowerCase()) exact.push(el);
      else if (isTargetName(name)) loose.push(el);
    }
    return exact[0] || loose[0] || null;
  }

  async function doSwitch() {
    if (busy) return;
    busy = true;
    let attempts = 0;
    try {
      while (attempts < MAX_ATTEMPTS) {
        attempts++;

        const cur = getCurrentModelName();
        if (isTargetName(cur)) {
          console.log('ℹ️ 当前已是', TARGET, '，无需切换');
          return;
        }

        const trig = getTrigger();
        if (!trig) {
          console.log('⏳ 下拉按钮尚未渲染，稍后重试');
          await sleep(500);
          continue;
        }

        // 用户已手动展开下拉 → 不抢操作，直接退出（避免覆盖用户的选择）
        const expandedNow = trig.getAttribute('aria-expanded') === 'true';
        if (expandedNow) {
          console.log('ℹ️ 下拉已展开（疑似手动），跳过本次自动切换');
          return;
        }

        trig.click();
        console.log('✅ 已点击模型下拉框 (第', attempts, '次)');

        const items = await waitForItems();
        if (!items) {
          console.log('⚠️ 下拉未出现选项，重试', attempts, '/', MAX_ATTEMPTS);
          await sleep(500);
          continue;
        }

        const target = findTargetItem(items);
        if (!target) {
          // 关键：菜单里根本没有目标模型 → 直接放弃，关掉下拉，绝不无限重开
          console.log('❌ 菜单中找不到', TARGET, '，停止重试');
          return;
        }

        target.click();
        console.log('✅ 已点击', TARGET);

        // 成功校验：触发按钮文字是否真的变成了目标
        await sleep(300);
        if (isTargetName(getCurrentModelName())) {
          console.log('✅ 切换成功');
          return;
        }
        console.log('⚠️ 点击后未生效，重试', attempts, '/', MAX_ATTEMPTS);
        await sleep(400);
      }
      console.log('❌ 达到最大重试次数', MAX_ATTEMPTS, '，放弃本次切换');
    } finally {
      // 兜底：若仍没切成功且下拉还开着，关掉它，避免遮挡页面
      const t = getTrigger();
      if (t && !isTargetName(getCurrentModelName()) &&
          t.getAttribute('aria-expanded') === 'true') {
        t.click();
      }
      setTimeout(() => { busy = false; }, COOLDOWN_MS);
    }
  }

  // ===== 去抖动调度 =====
  let debounceTimer = null;
  function scheduleCheck(delay) {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(doSwitch, delay);
  }

  // ===== 定向监听：只盯“模型名文字”变化，而不是整个 body =====
  function watchTriggerText() {
    const trig = getTrigger();
    if (!trig) {
      // 按钮还没渲染出来，稍后再试
      setTimeout(watchTriggerText, 500);
      return;
    }
    const obs = new MutationObserver(() => scheduleCheck(DEBOUNCE_MS));
    // 只观察触发按钮内部（文字/子节点变化），开销极小
    obs.observe(trig, { childList: true, characterData: true, subtree: true });
    // 首次加载检查一次
    scheduleCheck(NAV_DELAY_MS);
  }
  watchTriggerText();

  // ===== SPA 路由：pushState / replaceState / popstate 全覆盖 =====
  function wrapHistory(fn) {
    return function (...args) {
      fn.apply(history, args);
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        console.log('🔄 检测到会话切换，检查模型');
        scheduleCheck(NAV_DELAY_MS);
      }
    };
  }
  history.pushState = wrapHistory(history.pushState);
  history.replaceState = wrapHistory(history.replaceState);
  window.addEventListener('popstate', () => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      scheduleCheck(NAV_DELAY_MS);
    }
  });

})();
