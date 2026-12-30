// ==UserScript==
// @name         豆包 / Dola：下载最新图片组（原生菜单）
// @namespace    https://greasyfork.org/
// @version      4.1.0
// @downloadURL  https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/doubao-dola-download-latest-images.user.js
// @updateURL    https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/doubao-dola-download-latest-images.user.js
// @description  对最新已完成图片组执行下载：旧版走 更多 → 下载 → 右下角下载 → 取消；新版走每张图片悬停后的下载按钮。
// @license      MIT
// @match        https://*.doubao.com/*
// @match        https://*.dola.com/*
// @match        https://*.cici.com/*
// @run-at       document-idle
// ==/UserScript==

/*
 * ================== v4.1.0（适配新版页面：更多菜单里没有“下载”）==================
 *
 * 现象：豆包网页出现了新版页面，「更多(⋯)」菜单里不再有「下载」项
 *       （实测菜单项只剩：转为文档编辑 / 在新对话中继续 / 收藏 / 追问 / 反馈与举报 / 删除），
 *       原流程在“等待更多菜单中的下载”这一步超时失败。
 *
 * 新版下载入口（实测）：鼠标悬停到每一张图片上，图片底部出现 3 个悬浮按钮
 *   [data-testid="edit_image_hover_tag_reference_btn"] / [..._download_btn] / [..._open_canvas_btn]
 *   点 [..._download_btn] 直接下载该张原图（blob，实测与旧版批量下载是同一张原图）。
 *   没有批量下载面板，也没有“取消”按钮。
 *
 * 适配策略（新旧两版共存，旧版流程原样保留）：
 *   1) 仍按 v4.0.0 的逻辑选「最新已完成图片组」，仍先点开「更多」菜单；
 *   2) 菜单里出现「下载」→ 走原旧版流程（下载 → 批量面板右下角下载 → 取消），逻辑未改；
 *   3) 菜单里没有「下载」且当前消息行里存在悬停下载按钮 → 按 Esc 关掉菜单，
 *      依次悬停每张图片并点它的下载按钮，每张之间留间隔等下载发起；
 *   4) 菜单里没有「下载」且也没有悬停按钮 → 回到原来的等待 + 重试逻辑
 *      （防止旧版菜单只是渲染慢而被误判）。
 *
 * 其它小修：nextFrame 增加超时兜底（后台标签页 rAF 不触发时不会永久卡住）。
 *
 */

/*
 * ================== v4.0.0（修复"下载到倒数第四组"）==================
 *
 * 症状：v3 能完整走完「更多 → 下载 → 右下角下载 → 取消」，但下载到的是
 *       从上往下数的【倒数第四组】，而不是最新那一组。
 *
 * 根因（在真实登录页面上用 CDP 反复实测确认）：
 *   v3 的选组过滤条件是
 *       m.querySelector(finishedGrid)?.querySelector(gridItem)
 *   即「该消息里必须能查到一个 image-box-grid-item 子元素」。
 *   但豆包的图片网格是【懒渲染 + 循环复用】的：实测同一页面连续采样，
 *   同一个网格的 item 数量在 0 / 1 / 3 / 4 之间跳动——滚动或视口变化时，
 *   item 会被从 DOM 里摘掉。
 *   实测数据（同一次采样，共 6 行，3 个含图 assistant 行）：
 *       旧判据（要求有 gridItem 子元素）命中的候选数 = 【0】
 *       新判据（只看网格自身 style + 高度）命中的候选数 = 【3】
 *   → 旧判据把【所有】候选都过滤掉了，于是 v3 落入它的兜底分支，
 *     兜底分支的行序和"视觉最新"不一致，最终选到了偏上的那一组
 *     （正好偏 3 组 → 用户看到的"倒数第四组"）。
 *
 * 修正：
 *   选组完全【不依赖懒渲染的 item】，改用网格自身的稳定特征：
 *     1) grid 元素必须匹配 [class*="image-box-grid"][data-finished="true"]
 *        [data-testid="message_image_content"]
 *        —— 加上 data-testid 是因为 [class*="image-box-grid"] 会误伤
 *           image-box-grid-item-xxx（"image-box-grid" 是它的子串）；
 *           data-finished / data-testid 只出现在真正的网格上（实测）。
 *     2) 该网格 style 里必须含 grid-template-columns（真正的网格才有）
 *     3) 该网格 getBoundingClientRect().height > 20（空壳占位网格 h=0）
 *   然后在所有命中行里取 rectTop 最大者（= 视觉最靠下 = 最新）。
 *
 * 实测每行固定 4 个 grid 节点（结构稳定，可据此判断）：
 *   k0  image-box-grid-EYaIcP  fin=true   h=0    child=[]      img=0  空壳
 *   k1  image-box-grid-EYaIcP  fin=true   h=301  child=[item]  img=3  ★主网格
 *   k2  image-box-grid-item-…  (无fin)    h=301  child=[……]    img=3  k1里面的item
 *   k3  image-box-grid-EYaIcP  fin=true   h=0    child=[]      img=0  空壳
 *
 * 其它修复沿用 v3（均已在真实页面实测）：
 *   · data-message-id 与时间顺序【无关】，不能按 id 大小排序。
 *   · "更多"触发器是嵌在另一个 <button> 里的 <button>，必须点内层。
 *   · "批量下载"是全屏覆盖层，实测 [role=dialog] 数量为 0，只能按类名前缀找。
 *   · "取消"是 <div>，不是 button。
 *   · isRunning 进函数立即上锁，finally 解锁。
 *
 * 注意：本脚本【刻意不声明任何 @grant】，运行在页面上下文（@grant none），
 * 因此可以直接用页面的事件构造器。
 */

(function () {
  "use strict";

  // ================= 选择器 =================
  const SEL = {
    // 【关键】必须带 data-testid，否则会误伤 image-box-grid-item
    finishedGrid: '[class*="image-box-grid"][data-finished="true"][data-testid="message_image_content"]',
    gridItem: '[class*="image-box-grid-item"]',
    messageContent: '[data-testid="message_content"][data-message-id]',
    messageRole: '[data-message-role]',
    listRow: ".v_list_row",
    actionBar: '[data-foundation-type="receive-message-action-bar"]',
    moreTrigger: '[data-slot="dropdown-menu-trigger"][aria-haspopup="menu"]',
    menuRoot: '[role="menu"],[data-radix-menu-content],[data-radix-popper-content-wrapper]',
    // 新版页面：图片悬停工具条里的下载按钮（每张图片一个）
    hoverDownloadBtn: '[data-testid="edit_image_hover_tag_download_btn"]',
  };

  // "批量下载"全屏覆盖层：只能用类名前缀定位（实测无 role/dialog 语义）
  const PANEL = {
    headerPrefix: '[class*="header-container-"]',
    containerPrefix: '[class*="container-"]',
  };

  const RE_DOWNLOAD = /^(下载|Download)$/i;
  const RE_CANCEL = /^(取消|Cancel)$/i;

  const TIMEOUT = { menu: 4000, menuProbe: 2000, downloadPanel: 6000, closePanel: 4000 };
  const RETRY_DELAY = 500;

  // 新版逐张下载时，两张之间的间隔（实测点击后约 0.2~0.5s 内下载即开始）
  const HOVER_DOWNLOAD_GAP = 1200;

  // 主网格的最小高度（空壳占位网格高度为 0）
  const MIN_GRID_HEIGHT = 20;

  let isRunning = false;
  let launchButton = null;
  let toastTimer = null;

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const nextFrame = () => new Promise(r => {
    let done = false;
    const finish = () => { if (!done) { done = true; r(); } };
    requestAnimationFrame(() => requestAnimationFrame(finish));
    // 后台标签页里 rAF 不触发，加个兜底避免永久卡住
    setTimeout(finish, 200);
  });

  // ================= 基础工具 =================
  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (typeof el.checkVisibility === "function") {
      try {
        if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      } catch (_) { /* 回退 */ }
    }
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && Number(style.opacity || 1) > 0
      && rect.width > 1
      && rect.height > 1;
  }

  function ownText(el) {
    let s = "";
    for (const n of el.childNodes) {
      if (n.nodeType === 3) s += n.textContent;
    }
    return s.trim();
  }

  function textOf(el) {
    return [
      el?.innerText || el?.textContent || "",
      el?.getAttribute?.("aria-label") || "",
      el?.getAttribute?.("title") || "",
    ].join(" ").replace(/\s+/g, " ").trim();
  }

  function zIndexOf(el) {
    let z = 0, node = el;
    while (node && node.nodeType === 1) {
      const v = parseInt(getComputedStyle(node).zIndex, 10);
      if (!Number.isNaN(v)) z = Math.max(z, v);
      node = node.parentElement;
      if (node === document.body) break;
    }
    return z;
  }

  /**
   * 真实鼠标点击。
   * 实测：Radix 的 dropdown-menu-trigger 对单纯 el.click() 不响应，
   * 必须派发完整的指针/鼠标事件序列。
   */
  async function realClick(el) {
    if (!el) throw new Error("待点击元素不存在");
    el.scrollIntoView?.({ block: "center", inline: "center" });
    await nextFrame();

    const W = el.ownerDocument?.defaultView || window;
    const rect = el.getBoundingClientRect();
    const opts = {
      bubbles: true, cancelable: true, composed: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: 0, buttons: 1, pointerId: 1, isPrimary: true, pointerType: "mouse",
    };

    try {
      if (W.PointerEvent) {
        el.dispatchEvent(new W.PointerEvent("pointerdown", opts));
        el.dispatchEvent(new W.PointerEvent("pointerup", { ...opts, buttons: 0 }));
      }
      if (W.MouseEvent) {
        el.dispatchEvent(new W.MouseEvent("mousedown", { ...opts, view: W }));
        el.dispatchEvent(new W.MouseEvent("mouseup", { ...opts, buttons: 0, view: W }));
      }
    } catch (_) { /* 继续 click 兜底 */ }
    el.click();
  }

  async function waitFor(getter, timeout, description) {
    const endAt = Date.now() + timeout;
    while (Date.now() < endAt) {
      const r = getter();
      if (r) return r;
      await sleep(80);
    }
    throw new Error(`等待超时：${description}`);
  }

  async function waitForWithRetry(getter, timeout, description) {
    try {
      return await waitFor(getter, timeout, description);
    } catch (e) {
      console.debug(`[最新图片组] ${description} 首次失败，重试`, e);
      await sleep(RETRY_DELAY);
      return await waitFor(getter, timeout, description);
    }
  }

  // ================= 定位"最新的已完成图片组" =================
  /**
   * 判断一个网格是不是"真正有内容的主网格"。
   * 【关键】不依赖懒渲染的 item —— item 会被 DOM 摘掉，
   * 只能用网格自身的 style / 高度这类稳定特征。
   */
  function isMainGrid(g) {
    if (!g || g.nodeType !== 1) return false;
    const style = g.getAttribute("style") || "";
    if (!/grid-template-columns/.test(style)) return false;
    return g.getBoundingClientRect().height > MIN_GRID_HEIGHT;
  }

  /**
   * 在一行里挑出"主网格"：满足 isMainGrid 且高度最大的那个。
   * 实测一行内固定有 4 个 image-box-grid* 节点，其中只有 1 个是主网格
   * （另两个 h=0 空壳、1 个是 item 本身）。
   */
  function pickMainGrid(row) {
    const grids = [...row.querySelectorAll(SEL.finishedGrid)]
      .filter(isMainGrid)
      .map(g => ({ g, h: g.getBoundingClientRect().height }))
      .sort((a, b) => b.h - a.h);
    return grids[0] || null;
  }

  /**
   * 取「所有含已完成图片主网格的 assistant 行」中，视觉位置最靠下的那个。
   *
   * 为什么不按 data-message-id 排序：实测该 id 数值与时间顺序无关
   * （最小的 id 反而是最新消息）。而 DOM 顺序 = 视觉顺序 = 时间顺序，
   * rectTop 严格递增，是最可靠的判据。
   * 实测每行 rectTop 单调递增：-1754 → -1366 → -829 → -441 → 96 → 484。
   */
  function getLatestFinishedGroup() {
    const rows = [...document.querySelectorAll(SEL.listRow)]
      .filter(row => {
        if (!row.querySelector(SEL.messageContent)) return false;
        if (row.getBoundingClientRect().height < 5) return false;
        return true;
      });

    const candidates = [];
    for (const row of rows) {
      const msg = row.querySelector(SEL.messageContent);
      const main = pickMainGrid(row);
      if (!main) continue;
      candidates.push({
        row,
        msg,
        grid: main.g,
        gridH: main.h,
        top: row.getBoundingClientRect().top,
        msgId: msg.getAttribute("data-message-id"),
      });
    }

    if (candidates.length === 0) return null;

    // 按 rectTop 从大到小 = 视觉越靠下越"新"
    candidates.sort((a, b) => b.top - a.top);
    const newest = candidates[0];

    // 记录一下选中的是什么，便于在控制台核对
    console.debug(
      `[最新图片组] 候选 ${candidates.length} 个：` +
      candidates.map(c => `top=${Math.round(c.top)}/h=${Math.round(c.gridH)}`).join(" | ")
    );

    return {
      msg: newest.msg,
      row: newest.row,
      grid: newest.grid,
      msgId: newest.msgId,
      top: newest.top,
      gridHeight: newest.gridH,
      candidateCount: candidates.length,
      // 交给下游的 item 数仅供参考（懒渲染，可能为 0）
      itemCount: newest.grid.querySelectorAll(SEL.gridItem).length,
    };
  }

  function getMessageScopes(grid) {
    const scopes = [];
    const row = grid.closest(SEL.listRow);
    let node = grid;
    while (node && node !== document.body) {
      scopes.push(node);
      if (node === row) break;
      node = node.parentElement;
    }
    const owner = grid.closest(SEL.messageContent);
    if (owner && !scopes.includes(owner)) scopes.push(owner);
    if (row && !scopes.includes(row)) scopes.push(row);
    return scopes;
  }

  /** 找到"更多"触发器，并返回它内部真正可点的按钮 */
  function findMoreTrigger(grid) {
    for (const scope of getMessageScopes(grid)) {
      const bar = scope.querySelector?.(SEL.actionBar);
      const trigger = bar?.querySelector(SEL.moreTrigger);
      if (!trigger) continue;
      // 【关键】实测：外层 trigger 内还嵌着一个 <button>，必须点内层
      const inner = trigger.querySelector("button");
      return { trigger, clickTarget: inner || trigger, scope, bar };
    }
    // 兜底：整行范围找（实测每行只有一个 aria-haspopup=menu）
    const row = grid.closest(SEL.listRow);
    const trigger = row?.querySelector(SEL.moreTrigger);
    if (trigger) {
      const inner = trigger.querySelector("button");
      return { trigger, clickTarget: inner || trigger, scope: row, bar: null };
    }
    return null;
  }

  function pointerOver(el) {
    if (!el) return;
    const W = el.ownerDocument?.defaultView || window;
    try {
      if (W.PointerEvent) {
        el.dispatchEvent(new W.PointerEvent("pointerenter", { bubbles: false }));
        el.dispatchEvent(new W.PointerEvent("pointerover", { bubbles: true }));
      }
      if (W.MouseEvent) {
        el.dispatchEvent(new W.MouseEvent("mouseenter", { bubbles: false }));
        el.dispatchEvent(new W.MouseEvent("mouseover", { bubbles: true }));
      }
    } catch (_) { /* ignore */ }
  }

  // ================= 新版页面：图片悬停下载按钮 =================
  /** 当前消息行里的悬停下载按钮（每张图片一个） */
  function getHoverDownloadButtons(row) {
    if (!row) return [];
    return [...row.querySelectorAll(SEL.hoverDownloadBtn)];
  }

  /** 关掉已打开的「更多」菜单（Radix 监听 document 的 Escape） */
  async function closeOpenMenu() {
    const opts = { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true };
    document.dispatchEvent(new KeyboardEvent("keydown", opts));
    document.dispatchEvent(new KeyboardEvent("keyup", opts));
    await sleep(350);
  }

  /**
   * 新版流程：依次悬停每张图片并点它的下载按钮（一张一次下载，没有批量面板）。
   * 每次都重新查询按钮：点击后 React 可能重渲染，不能缓存节点。
   */
  async function downloadViaHoverButtons(row) {
    await waitFor(() => getHoverDownloadButtons(row).length > 0, TIMEOUT.menu, "图片上的下载按钮");
    const total = getHoverDownloadButtons(row).length;
    let clicked = 0;
    for (let i = 0; i < total; i++) {
      const btn = getHoverDownloadButtons(row)[i];
      if (!btn) continue;
      // 悬停图片容器（按钮和图片在同一个 container 里）
      const slot = btn.closest('[class*="hover-actions-slot"]');
      const host = slot?.parentElement || btn.parentElement;
      pointerOver(host);
      const img = host?.querySelector?.('[data-testid="mdbox_image"]');
      if (img) pointerOver(img);
      await sleep(120);
      await realClick(btn);
      clicked++;
      await sleep(HOVER_DOWNLOAD_GAP);
    }
    return { total, clicked };
  }

  // ================= 菜单 / 面板 =================
  function visibleMenus() {
    return [...document.querySelectorAll(SEL.menuRoot)]
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 20 && r.height > 10;
      })
      .sort((a, b) => zIndexOf(a) - zIndexOf(b));
  }

  function findMenuDownloadItem() {
    for (const menu of visibleMenus()) {
      const items = [...menu.querySelectorAll("*")].filter(el =>
        el.children.length === 0 && RE_DOWNLOAD.test(ownText(el) || textOf(el))
      );
      if (items.length) return items[0];
      const loose = [...menu.querySelectorAll("button,[role='menuitem'],[role='option']")]
        .find(el => RE_DOWNLOAD.test(textOf(el)));
      if (loose) return loose;
    }
    return null;
  }

  /** "批量下载"全屏覆盖层（实测无 dialog 语义，只能按类名前缀找） */
  function findBatchPanel() {
    const header = document.querySelector(PANEL.headerPrefix);
    if (header && isVisible(header)) {
      const container = header.closest(PANEL.containerPrefix) || header;
      return container;
    }
    return null;
  }

  /** 面板右下角的"下载"确认按钮 */
  function findConfirmDownloadButton() {
    const panel = findBatchPanel();
    const scopes = panel ? [panel] : [];
    const search = (root) => [...root.querySelectorAll("button,[role='button'],div")]
      .filter(el => {
        if (!isVisible(el)) return false;
        if (el.closest('[role="menu"]')) return false;
        const t = ownText(el) || textOf(el);
        return RE_DOWNLOAD.test(t);
      });

    for (const root of scopes) {
      const cands = search(root).filter(el => !el.querySelector("button"));
      if (cands.length) return pickBottomRight(cands, root);
    }
    const cands = search(document).filter(el => !el.querySelector("button"));
    return pickBottomRight(cands, null);
  }

  /** 面板右上角的"取消"（实测是 <div>，不是 button） */
  function findCancelButton() {
    const panel = findBatchPanel();
    if (panel) {
      const cands = [...panel.querySelectorAll("*")].filter(el => {
        if (el.children.length !== 0) return false;
        if (!isVisible(el)) return false;
        return RE_CANCEL.test(ownText(el) || textOf(el));
      });
      if (cands.length) return pickTopRight(cands, panel);
    }
    const cands = [...document.querySelectorAll("*")].filter(el => {
      if (el.children.length !== 0 || !isVisible(el)) return false;
      if (el.closest('[role="menu"]')) return false;
      return RE_CANCEL.test(ownText(el) || textOf(el));
    });
    return pickTopRight(cands, null);
  }

  function distTo(el, x, y) {
    const r = el.getBoundingClientRect();
    return Math.hypot(r.left + r.width / 2 - x, r.top + r.height / 2 - y);
  }

  function pickBottomRight(els, scope) {
    if (!els.length) return null;
    const b = scope?.getBoundingClientRect?.();
    const rx = (b && b.width > 0) ? b.right : innerWidth;
    const ry = (b && b.height > 0) ? b.bottom : innerHeight;
    return els.slice().sort((a, c) => distTo(a, rx, ry) - distTo(c, rx, ry))[0];
  }

  function pickTopRight(els, scope) {
    if (!els.length) return null;
    const b = scope?.getBoundingClientRect?.();
    const rx = (b && b.width > 0) ? b.right : innerWidth;
    const ry = (b && b.height > 0) ? b.top : 0;
    return els.slice().sort((a, c) => distTo(a, rx, ry) - distTo(c, rx, ry))[0];
  }

  // ================= Toast =================
  function toast(message, duration = 3500) {
    let el = document.getElementById("latest-group-native-menu-toast");
    if (!el || !el.isConnected) {
      el = document.createElement("div");
      el.id = "latest-group-native-menu-toast";
      el.style.cssText = [
        "position:fixed", "left:50%", "bottom:76px", "transform:translateX(-50%)",
        "z-index:2147483647", "max-width:80vw", "padding:10px 14px", "border-radius:8px",
        "background:rgba(0,0,0,.84)", "color:#fff",
        "font:13px/1.45 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif",
        "text-align:center", "pointer-events:none", "transition:opacity .2s",
      ].join(";");
      document.documentElement.appendChild(el);
    }
    el.textContent = message;
    el.style.opacity = "1";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.opacity = "0"; }, duration);
  }

  function updateLaunchButton() {
    if (!launchButton) return;
    launchButton.disabled = isRunning;
    launchButton.textContent = isRunning ? "处理中…" : "下载最新一组";
    launchButton.style.opacity = isRunning ? "0.65" : "1";
    launchButton.style.cursor = isRunning ? "wait" : "pointer";
  }

  // ================= 主流程 =================
  async function downloadLatestGroup() {
    if (isRunning) return;
    isRunning = true;
    updateLaunchButton();

    try {
      const found = getLatestFinishedGroup();
      if (!found) {
        toast("未找到已完成的最新图片组。请等待图片生成结束后重试。", 4500);
        return;
      }

      console.info(
        `[最新图片组] 目标 msgId=${found.msgId}，视觉位置 top=${Math.round(found.top)}，` +
        `主网格高=${Math.round(found.gridHeight)}，共 ${found.candidateCount} 个候选`
      );

      for (const scope of getMessageScopes(found.grid)) pointerOver(scope);

      const more = await waitForWithRetry(
        () => {
          const m = findMoreTrigger(found.grid);
          if (m) pointerOver(m.scope);
          if (m && m.bar) pointerOver(m.bar);
          return m;
        },
        TIMEOUT.menu,
        "最新图片所在消息的“更多”按钮"
      ).catch(e => {
        toast("未找到最新图片消息的“更多”按钮。", 4500);
        throw e;
      });

      // 步骤 1：点开「更多」菜单（点内层 button）
      await realClick(more.clickTarget);
      await sleep(250);

      // 步骤 2：点菜单里的「下载」
      //   新版页面（实测）的「更多」菜单里已经没有「下载」项，改为图片悬停下载按钮
      let menuDownload = null;
      const menuReady = await waitFor(
        () => visibleMenus().some(m => (m.innerText || "").trim().length > 0),
        TIMEOUT.menuProbe, "更多菜单"
      ).catch(() => false);

      if (menuReady) menuDownload = findMenuDownloadItem();

      if (!menuDownload) {
        if (menuReady && getHoverDownloadButtons(found.row).length > 0) {
          // ===== 新版页面流程：逐张点图片悬停下载按钮 =====
          await closeOpenMenu();
          const r = await downloadViaHoverButtons(found.row);
          toast(`已发起下载 ${r.clicked}/${r.total} 张图片。若浏览器提示“允许多个下载”，请点“允许”。`, 5500);
          return;
        }
        // 旧版菜单可能只是渲染慢：沿用原来的等待 + 重试
        menuDownload = await waitForWithRetry(
          findMenuDownloadItem, TIMEOUT.menu, "更多菜单中的“下载”"
        );
      }
      await realClick(menuDownload);
      await sleep(350);

      // 步骤 3：点"批量下载"面板右下角的「下载」
      const confirmDownload = await waitFor(
        findConfirmDownloadButton, TIMEOUT.downloadPanel, "右下角“下载”按钮"
      );
      await realClick(confirmDownload);
      toast("已发起下载。若浏览器提示“允许多个下载”，请点“允许”。", 5500);
      await sleep(400);

      // 步骤 4：关掉"批量下载"面板（右上角"取消"，实测是 div）
      const cancel = await waitFor(
        findCancelButton, TIMEOUT.closePanel, "右上角“取消”"
      );
      await realClick(cancel);
    } catch (error) {
      console.warn("[最新图片组] 失败", error);
      toast(`操作未完成：${error.message || error}`, 6500);
    } finally {
      isRunning = false;
      updateLaunchButton();
    }
  }

  function mountButton() {
    if (document.getElementById("latest-group-native-menu-button")) return;
    launchButton = document.createElement("button");
    launchButton.id = "latest-group-native-menu-button";
    launchButton.type = "button";
    launchButton.title = "下载最新的一组图片";
    launchButton.textContent = "下载最新一组";
    launchButton.style.cssText = [
      "all:initial", "position:fixed", "right:16px", "bottom:22px", "z-index:2147483646",
      "box-sizing:border-box", "padding:10px 14px", "border:0", "border-radius:9px",
      "background:#1677ff", "color:#fff",
      "font:600 13px/1 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif",
      "cursor:pointer", "box-shadow:0 4px 14px rgba(0,0,0,.22)", "user-select:none",
    ].join(";");
    launchButton.addEventListener("click", e => {
      e.preventDefault();
      e.stopPropagation();
      downloadLatestGroup();
    });
    document.documentElement.appendChild(launchButton);
  }

  mountButton();
})();
