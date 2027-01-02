// ==UserScript==
// @name         ChatGPT 自动关闭「文件仅添加到聊天」弹窗
// @namespace    https://github.com/vc68
// @version      1.0.1
// @description  上传文件触发「文件仅添加到聊天 / 剩余存储空间不足，无法保存此文件」弹窗时自动点掉关闭按钮
// @author       vc68
// @match        https://chatgpt.com/*
// @icon         https://chatgpt.com/cdn/assets/startup-v2/optimized/assets/favicon-light.2e21f504de.svg
// @downloadURL  https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/chatgpt-dismiss-storage-dialog.user.js
// @updateURL    https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/chatgpt-dismiss-storage-dialog.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const KEY = 'chatgpt_dismiss_storage_dialog_enabled';
  const MENU_ENABLED = '已启用：自动关闭存储不足弹窗（点击停用）';
  const MENU_DISABLED = '已停用：自动关闭存储不足弹窗（点击启用）';

  let enabled = true;
  try {
    enabled = GM_getValue(KEY, true) !== false;
  } catch (e) {
    enabled = true;
  }

  // 注意：Tampermonkey 的 GM_registerMenuCommand 只接受字符串标题，
  // 传函数会抛 "invalid name"，并导致整个脚本在启动阶段中断（弹窗监听根本挂不上）。
  // 因此菜单标题必须用固定字符串，切换状态时先注销旧项再重新注册。
  let menuCaption = null;
  function registerMenu() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    const caption = enabled ? MENU_ENABLED : MENU_DISABLED;
    try {
      if (menuCaption && typeof GM_unregisterMenuCommand === 'function') {
        GM_unregisterMenuCommand(menuCaption);
      }
    } catch (e) {
      // ignore
    }
    try {
      GM_registerMenuCommand(caption, () => {
        enabled = !enabled;
        try {
          GM_setValue(KEY, enabled);
        } catch (e) {
          // ignore
        }
        registerMenu();
        if (enabled) dismiss();
      });
      menuCaption = caption;
    } catch (e) {
      menuCaption = null;
    }
  }

  // 只匹配这个特定提示弹窗，避免误关「管理存储空间」或其他对话框
  const DIALOG_TEXT =
    /文件仅添加到聊天|文件仅添加到此聊天|剩余存储空间不足|无法保存此文件|不保存此文件|only added to this chat|not enough storage space|insufficient storage|couldn't save this file/i;

  function findCloseButton(dialog) {
    // 当前 ChatGPT 的 Radix 弹窗：关闭按钮是 dialog 的直接子 button，内含 sr-only「关闭对话框」
    const direct = Array.from(dialog.children).find(
      (el) => el.tagName === 'BUTTON' && /关闭|close|dismiss/i.test(el.textContent || '')
    );
    if (direct) return direct;

    const labeled = Array.from(dialog.querySelectorAll('button')).find(
      (b) =>
        /关闭对话框|关闭|close dialog|close/i.test(b.textContent || '') ||
        /close|dismiss/i.test(b.getAttribute('aria-label') || '') ||
        b.hasAttribute('data-radix-dialog-close')
    );
    if (labeled) return labeled;

    return Array.from(dialog.children).find((el) => el.tagName === 'BUTTON') || null;
  }

  function dismiss() {
    if (!enabled) return;
    const dialogs = document.querySelectorAll('[role="dialog"]');
    for (const dialog of dialogs) {
      const text = (dialog.innerText || dialog.textContent || '').trim();
      if (!DIALOG_TEXT.test(text)) continue;
      const btn = findCloseButton(dialog);
      if (btn) {
        // 走真实点击，让 Radix 正确关闭弹窗并清理遮罩/状态
        btn.click();
      } else {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }
    }
  }

  function start() {
    if (!document.documentElement) {
      requestAnimationFrame(start);
      return;
    }

    let pending = false;
    const schedule = () => {
      if (pending) return;
      pending = true;
      queueMicrotask(() => {
        pending = false;
        dismiss();
      });
    };

    new MutationObserver(schedule).observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    // 兜底：偶尔弹窗内容异步填充，轮询确保不漏
    setInterval(dismiss, 400);
    dismiss();

    // 菜单注册放在最后：即使菜单 API 出问题，也不影响自动关闭的核心逻辑
    registerMenu();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
