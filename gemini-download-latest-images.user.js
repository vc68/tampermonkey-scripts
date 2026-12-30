// ==UserScript==
// @name         Gemini：一键下载最新生成的图片
// @namespace    https://greasyfork.org/
// @version      1.0.0
// @downloadURL  https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/gemini-download-latest-images.user.js
// @updateURL    https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/gemini-download-latest-images.user.js
// @description  一键下载 Gemini 最新一条回复里生成的全部图片。走官方「下载完整尺寸的图片」按钮，拿到 768×1376 全尺寸原图（不是页面上 572×1024 的预览图）。
// @author       -
// @license      MIT
// @match        https://gemini.google.com/*
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==

/*
 * ================== 设计说明（全部基于真实页面实测，2026-10-14）==================
 *
 * 实测环境：Chrome 155 / gemini.google.com/app/<id>，视口 1272×619。
 *
 * ── 关键发现 1：页面上的图是【缩略预览】，不是原图 ──────────────────
 * 页面里生成图的 <img> 长这样：
 *   <img class="image animate loaded"
 *        src="blob:https://gemini.google.com/27db654c-..."     ← blob，不是 URL
 *        alt="A series of four 9:16 vertical ...">
 * 实测 naturalWidth × naturalHeight = **572 × 1024**。
 * 而「点官方下载按钮」真正落地的文件是 **768 × 1376**（768/572 ≈ 1.343，
 * 1376/1024 = 1.34375，比例一致 → 页面上的确实是被等比缩小的预览）。
 * → 所以【绝对不能】直接扒 <img> 的 blob，那样只能拿到缩略图。
 *   必须走官方下载按钮，才能拿到 768×1376 的全尺寸原图。
 *
 * ── 关键发现 2：官方下载按钮，普通 click() 就能触发 ────────────────
 * 结构（实测逐层确认）：
 *   single-image.generated-image.large
 *     └ div.image-container
 *         └ div.overlay-container
 *             ├ button.image-button                     ← 大图本体（点击开灯箱）
 *             └ div.generated-image-controls.hide-from-message-actions
 *                 └ download-generated-image-button      ← 自定义元素，display:contents
 *                     └ gem-icon-button[data-test-id="download-generated-image-button"]
 *                         └ button[aria-label="下载完整尺寸的图片"]   ★ 点这个
 *
 * 重要实测结论：
 *   · ⚠️ **必须点【内层 button】，不能点外层 gem-icon-button**。
 *     `document.querySelector('[data-test-id="download-generated-image-button"]')`
 *     按文档顺序命中的是外层自定义元素（display:contents 的宿主），
 *     而 Angular 的 (click) 处理器挂在它内部那个 <button> 上。
 *     点宿主 → 什么都不发生（事件不会向下传播）。这一点踩过坑，务必注意。
 *   · 该按钮**不需要 hover**。它外层 gem-icon-button 的 opacity 是 0（靠 hover 显形），
 *     但节点一直在 DOM 里，直接 `btn.click()` 就能触发 Angular 的处理器。
 *     实测：click() 之后约 5 秒，Downloads 里出现新文件。
 *   · 也**不需要**把按钮滚进视口。用 CDP 原生鼠标事件点在视口外的坐标（y=-329）
 *     是点不到的，但 JS 的 .click() 不受视口限制 —— 这也是本脚本用 .click() 的原因。
 *
 * ── 关键发现 3：下载走的是跨域沙箱 iframe，主框架钩不到 ─────────────
 * Gemini 自带 window.SafeDownloader.download(url, filename)，
 * 其实现里会 `new Sandbox(...).load()` —— 真正的下载发生在一个跨域 iframe 里。
 * 实测在主框架钩住 URL.createObjectURL / HTMLAnchorElement.prototype.click /
 * fetch / showSaveFilePicker / SafeDownloader.download 之后再点按钮，
 * 五个钩子**全部捕获为空**（下载却真的发生了）。
 * → 想「拦截出下载直链再自己下载」这条路走不通，老老实实点官方按钮。
 *
 * ── 关键发现 4：lh3 直链拿不到原图（试过了，别走弯路）───────────────
 * 页面确实从 `https://lh3.googleusercontent.com/gg/<hash>=s1024-rj?alr=yes`
 * 拉过图，但实测：
 *   · 原样请求（=s1024-rj）→ 200 image/jpeg，**572×1024**，124.5 KB ← 还是预览
 *   · 改成 =s0 / =d / =w768-h1376 / 去掉尺寸参数
 *     → 200 **text/plain**，body 是一段 `https://lh3.google.com/rd-gg/<新hash>`
 *   · 拿那个 rd-gg 地址再请求 → **400 Bad Request**
 * 这是一条一次性的跳转链，脚本里没法稳定复现。结论同上：点按钮最稳。
 *
 * ── 关键发现 5：一组图 = 一条 model-response ──────────────────────
 *   model-response
 *     └ response-container → ... → model-response-content
 *         └ structured-content-container.model-response-text
 *             └ message-content
 *                 └ div.markdown.markdown-main-panel
 *                     └ div.attachment-container.generated-images
 *                         └ response-element.no-md
 *                             └ generated-image
 *                                 └ single-image[data-image-attachment-index="0"]
 * 一组里可能有多个 single-image，用 data-image-attachment-index 排序（0,1,2,3…）。
 *
 * ⚠️ 注意实测到的一个反直觉现象：**一个 single-image 里可能是一张「2×2 拼图」**。
 *    本机实测那一组：single-image 只有 1 个、<img> 也只有 1 个，
 *    但 naturalWidth×Height = 572×1024，截图看是 4 张 9:16 竖图拼成的 2×2 宫格
 *    （2×286 = 572，2×512 = 1024，每个格子正好 9:16）。
 *    也就是说「Gemini 一次给你 4 张图」和「一张 2×2 拼图」在 DOM 层面长得不一样，
 *    本脚本对两种情况都适用 —— 有几个 single-image 就点几个下载按钮。
 *
 * ── 怎么判断「最新」 ───────────────────────────────────────────────
 * 取所有「含 single-image 的 model-response」中 getBoundingClientRect().top
 * **最大**的那个 = 视觉最靠下 = 最新。
 * （和豆包/元宝脚本同一套判据：DOM 顺序在虚拟列表下不一定等于时间顺序，
 *   rect.top 是视口坐标，滚动后依然正确。）
 *
 * ── 使用方式 ──────────────────────────────────────────────────────
 *   · 页面右下角有蓝色按钮「下载最新图片」，点一下即可。
 *   · 或油猴菜单命令「下载最新一组图片」/「只下载最新一张」。
 *   · 快捷键 Alt+Shift+D（同「下载最新一组」）。
 *
 * ── 已知限制 ──────────────────────────────────────────────────────
 *   1) 本脚本无法得知下载是否真的成功 —— 下载发生在跨域沙箱 iframe 里，
 *      页面侧没有任何回调或事件。点了按钮之后请到下载目录确认。
 *   2) 一组有多张时是「连点多个按钮」，Chrome 可能弹一次
 *      「此网站尝试下载多个文件」，允许一次即可。
 *   3) 文件名由 Gemini 决定（Gemini_Generated_Image_<随机哈希>.jpg），
 *      本脚本不重命名。
 */

(function () {
  "use strict";

  // ================= 选择器 =================
  const SEL = {
    response: "model-response",                 // 一条回复
    image: "single-image",                      // 一张生成图（实测最稳定）
    // ⚠️ 坑：data-test-id 挂在外层自定义元素 <gem-icon-button> 上，
    //    而 Angular 的点击处理器挂在它【内部】的 <button> 上。
    //    直接 querySelector('[data-test-id="..."]') 会命中外层宿主（document order 在前），
    //    点它【不会】触发下载。必须先拿到宿主，再显式取里面的 button。
    dlBtnHost: '[data-test-id="download-generated-image-button"]',
    // 兜底：万一 Google 改了 data-test-id，用 aria-label 找（中英文都试）
    // 注意 aria-label 是挂在内层 <button> 上的，所以这条直接就能命中对的元素
    dlBtnFallback: '[aria-label*="下载完整尺寸"], [aria-label*="Download full size"], [aria-label*="Download original"]',
  };

  const GAP_MS = 1200;        // 多张之间的间隔，太密会被浏览器判为「多个文件」拦截
  const MAX_PER_GROUP = 12;   // 单组上限，防止页面异常时无限点

  let running = false;
  let launchButton = null;
  let toastTimer = null;

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // ================= 基础工具 =================
  /**
   * 找某个 single-image 里【真正能点】的下载按钮。
   * 关键：必须返回内层 <button>，不能返回外层 <gem-icon-button> 宿主元素
   *       （实测：点宿主不会触发下载；点内层 button 才会）。
   */
  function findDownloadButton(imgEl) {
    const host = imgEl.querySelector(SEL.dlBtnHost);
    if (host) {
      const inner = host.querySelector("button");
      if (inner) return inner;
      return host;   // 极端情况：宿主本身就是可点的
    }
    // 兜底 1：aria-label（这条命中的就是内层 button）
    let btn = imgEl.querySelector(SEL.dlBtnFallback);
    if (btn) return btn;
    // 兜底 2：从整条回复里按 aria-label 找（极少用到）
    const resp = imgEl.closest(SEL.response);
    if (resp) btn = resp.querySelector(SEL.dlBtnFallback);
    return btn || null;
  }

  // ================= 定位「最新一组」 =================
  /**
   * 返回最新一条「含生成图」的回复。
   * 判据：rect.top 最大 = 视觉最靠下 = 最新。
   */
  function findLatestGroup() {
    const responses = [...document.querySelectorAll(SEL.response)]
      .filter(el => el.querySelector(SEL.image));

    if (responses.length === 0) return null;

    const scored = responses
      .map(el => { const r = el.getBoundingClientRect(); return { el, top: r.top, height: r.height }; })
      .filter(x => x.height > 5);   // 过滤掉高度异常的壳
    if (scored.length === 0) return null;

    scored.sort((a, b) => b.top - a.top);
    const newest = scored[0];

    // 组内按 data-image-attachment-index 排序，保证 0,1,2,3 顺序
    const imgs = [...newest.el.querySelectorAll(SEL.image)]
      .map((el, i) => {
        const raw = el.getAttribute("data-image-attachment-index");
        const r = el.getBoundingClientRect();
        return {
          el,
          idx: raw == null ? i : Number(raw),
          top: r.top,
          btn: findDownloadButton(el),
        };
      })
      .sort((a, b) => a.idx - b.idx)
      .slice(0, MAX_PER_GROUP);

    return {
      el: newest.el,
      top: newest.top,
      groupCount: scored.length,
      imgs,
    };
  }

  // ================= Toast =================
  function toast(message, duration = 3500) {
    let el = document.getElementById("gm-latest-img-toast");
    if (!el || !el.isConnected) {
      el = document.createElement("div");
      el.id = "gm-latest-img-toast";
      el.style.cssText = [
        "position:fixed", "left:50%", "bottom:86px", "transform:translateX(-50%)",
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

  // ================= UI =================
  function updateButton(text, disabled) {
    if (!launchButton) return;
    if (text != null) launchButton.textContent = text;
    launchButton.disabled = !!disabled;
    launchButton.style.opacity = disabled ? "0.65" : "1";
    launchButton.style.cursor = disabled ? "wait" : "pointer";
  }

  // ================= 主流程 =================
  /**
   * @param {boolean} onlyLatest  true = 只下载最新一张；false = 下载最新一组全部
   */
  async function downloadLatest(onlyLatest) {
    if (running) return;
    running = true;
    updateButton("准备中…", true);

    try {
      const found = findLatestGroup();
      if (!found) {
        toast("没找到生成好的图片。请确认当前对话里有已生成完成的图片。", 4500);
        return;
      }

      const all = found.imgs;
      const withBtn = all.filter(x => x.btn);
      const items = onlyLatest ? withBtn.slice(-1) : withBtn;

      console.info(
        `[Gemini 最新图片] 共 ${found.groupCount} 条含图回复，选中最下方一条(top=${Math.round(found.top)})，` +
        `本组 ${all.length} 张，其中有下载按钮的 ${withBtn.length} 张，本次下载 ${items.length} 张`
      );

      if (items.length === 0) {
        toast("这一组还没出现下载按钮，可能仍在生成中，稍后再试。", 4500);
        return;
      }

      let fired = 0;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const label = it.btn.getAttribute("aria-label") || "";
        updateButton(`下载中 ${i + 1}/${items.length}…`, true);
        try {
          it.btn.click();
          fired++;
          console.info(`[Gemini 最新图片] 已点击第 ${i + 1} 张的下载按钮（aria-label="${label}"）`);
        } catch (e) {
          console.warn(`[Gemini 最新图片] 第 ${i + 1} 张点击失败`, e);
        }
        if (i < items.length - 1) await sleep(GAP_MS);
      }

      if (fired === 0) {
        toast("下载按钮点击失败，请看控制台。", 5000);
      } else if (fired === 1) {
        toast("已触发下载，请到下载目录查看。", 4000);
      } else {
        toast(`已触发 ${fired} 张下载，请到下载目录查看。（若弹出「下载多个文件」请允许）`, 6000);
      }
    } catch (error) {
      console.warn("[Gemini 最新图片] 失败", error);
      toast(`操作未完成：${error.message || error}`, 6000);
    } finally {
      running = false;
      updateButton("下载最新图片", false);
    }
  }

  // ================= 挂载 =================
  function mountButton() {
    if (document.getElementById("gm-latest-img-button")) return;
    launchButton = document.createElement("button");
    launchButton.id = "gm-latest-img-button";
    launchButton.type = "button";
    launchButton.title = "下载 Gemini 最新生成的一组图片（Alt+Shift+D）";
    launchButton.textContent = "下载最新图片";
    launchButton.style.cssText = [
      "all:initial", "position:fixed", "right:16px", "bottom:22px", "z-index:2147483646",
      "box-sizing:border-box", "padding:10px 14px", "border:0", "border-radius:9px",
      "background:#1a73e8", "color:#fff",
      "font:600 13px/1 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif",
      "cursor:pointer", "box-shadow:0 4px 14px rgba(0,0,0,.22)", "user-select:none",
    ].join(";");
    launchButton.addEventListener("click", e => {
      e.preventDefault();
      e.stopPropagation();
      downloadLatest(false);
    });
    document.documentElement.appendChild(launchButton);
  }

  // 快捷键 Alt+Shift+D
  window.addEventListener("keydown", e => {
    if (e.altKey && e.shiftKey && (e.key === "D" || e.key === "d" || e.code === "KeyD")) {
      e.preventDefault();
      downloadLatest(false);
    }
  }, true);

  // 油猴菜单命令
  try {
    if (typeof GM_registerMenuCommand === "function") {
      GM_registerMenuCommand("下载最新一组图片", () => downloadLatest(false));
      GM_registerMenuCommand("只下载最新一张", () => downloadLatest(true));
    }
  } catch (_) { /* ignore */ }

  // Gemini 是 SPA，按钮可能被框架清掉 → 定时兜底补挂
  function ensureMounted() {
    if (!document.getElementById("gm-latest-img-button")) {
      launchButton = null;
      mountButton();
    }
  }
  mountButton();
  setInterval(ensureMounted, 3000);
})();
