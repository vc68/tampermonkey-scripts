// ==UserScript==
// @name         腾讯元宝：下载最新图片组（逐个下载）
// @namespace    https://greasyfork.org/
// @version      1.0.0
// @downloadURL  https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/yuanbao-download-latest-images.user.js
// @updateURL    https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/yuanbao-download-latest-images.user.js
// @description  一键把腾讯元宝最新一组生成图片逐张下载到本地（走官方下载直链，稳定不依赖 hover）。
// @license      MIT
// @match        https://yuanbao.tencent.com/*
// @grant        GM_download
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==

/*
 * ================== 设计说明（基于真实页面实测）==================
 *
 * 实测环境：yuanbao.tencent.com/chat/...，视口 712x1179。
 *
 * ── 元宝 vs 豆包的模型差异 ────────────────────────────────────────
 * 豆包是「更多菜单 → 批量下载面板」，一次交互下一整组。
 * 元宝是「鼠标悬停到某张图上，图的右下角浮出一个下载按钮，一次一张」。
 * 所以脚本逻辑是【逐张下载】，不是一次拉一组。
 *
 * ── 关键发现 1：每张卡片自带官方下载直链，不需要点 UI ─────────────
 * 实测卡片的 DOM（真实属性，逐一确认）：
 *   <div class="dic-card-item dic-card-item--light"
 *        data-card-url="...userassets.../xxx"           预览图
 *        data-download-url="...cos.ap-guangzhou.../xxx" ★ 下载直链(带签名)
 *        data-origin-url="...cos.ap-guangzhou.../xxx"   原图
 *        data-image-index="0"                           ★ 组内序号 0..3
 *        style="width:112.5px; ...">
 *     <img class="dic-card-item__img dic-card-item__img--loaded" ...>
 *     <div class="dic-card-item__download">   ← 下载按钮(默认 display:none,
 *       <svg .../>                                CSS :hover 才变 flex)
 *     </div>
 *   </div>
 *
 * data-download-url 实测有效：带 Range 请求拿到 HTTP 206 + `image/png`
 * + 完整大小（单张 3.7~4.7MB 的 PNG 原图，不是 113x200 的缩略图）。
 *
 * 交叉验证：用原生鼠标点击「页面自带的下载按钮」，钩住 URL.createObjectURL
 * 捕获到 blob = image/png / 3,704,120 字节，与 idx=0 那张直链的
 * Content-Length【完全一致】→ 走直链 = 走官方按钮，拿到的是同一份数据。
 *
 * 结论：直接读 data-download-url 下载，比模拟 hover+点击可靠得多
 *      （不用管 hover 时序、不用管按钮是否被遮挡、不受 UI 改版影响）。
 *
 * ── 关键发现 2：一组图 = 一条助手消息 ─────────────────────────────
 * 容器层级（实测）：
 *   .agent-chat__list__item.agent-chat__list__item--ai   ★ 一条助手消息 = 一组图
 *     └ .agent-chat__list__item__content
 *         └ ...hyc-content-md... / .hyc-card-box-card-list__list
 *             └ .swiper-wrapper
 *                 └ .dic-card-item  × 4      ← 该组的 4 张卡
 * 实测该页面共 6 个 .agent-chat__list__item--ai，每个恰好 4 张卡。
 * 选「最新一组」的判据与豆包一致：取 rectTop 最大的那个 item
 * （DOM 顺序 = 视觉顺序 = 时间顺序），实测 top = 409/-312/-1005/... 单调递减。
 *
 * ── 关键发现 3：官方文件名是随机哈希 ──────────────────────────────
 * 实测点真实下载按钮，文件名 = `5d00f3a92cce28.png`（随机十六进制）。
 * 无序号、无时间、换一组就全变。所以本脚本【自己命名】更有用：
 *     yuanbao_20261004_223015_1.png ... _4.png
 * 既标了时间又标了组内序号，下载多组也不会互相覆盖。
 *
 * ── 为什么用 GM_download 而不是 fetch+blob ────────────────────────
 *   1) GM_download 是油猴的原生下载能力，不占页面内存、支持大文件、
 *      能给文件名，且不受页面 CSP 限制。
 *   2) 直链是 COS 签名地址，跨域带 Range 也行；但一次性把 4 张 4MB
 *      的 PNG 读进 blob 再触发下载，会白白吃 16MB+ 内存且可能被浏览器
 *      的"多个下载"拦截。GM_download 没这些问题。
 *   3) 兜底：若 GM_download 不可用（未授权/失败），降级为
 *      fetch → blob → <a download> 逐个触发，并在 toast 里提示。
 *
 * ── 使用方式 ──────────────────────────────────────────────────────
 *   · 页面右下角会有蓝色按钮「下载最新一组」。
 *   · 或油猴菜单命令「下载最新图片组」。
 *   点一下 → 逐张下载最新一组（4 张），期间按钮显示进度。
 */

(function () {
  "use strict";

  // ================= 选择器 / 常量 =================
  const SEL = {
    // 一条助手消息 = 一组图。实测该 class 稳定。
    groupItem: ".agent-chat__list__item--ai",
    card: ".dic-card-item",
    cardImg: "img.dic-card-item__img",
    downloadBtn: ".dic-card-item__download",
  };

  // 单组最多下载多少张（防止页面异常时无限下）
  const MAX_PER_GROUP = 12;
  // 每张之间的间隔（太密会被浏览器判定为"多个文件"弹窗拦截）
  const GAP_MS = 900;

  let isRunning = false;
  let launchButton = null;
  let toastTimer = null;

  const sleep = ms => new Promise(r => setTimeout(r, ms));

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

  /** 把 Date 格式化成 yyyymmdd_hhmmss */
  function stamp(d = new Date()) {
    const p = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  /** 从 URL 里猜扩展名（去掉 query） */
  function guessExt(url, fallback = "png") {
    try {
      const path = url.split("?")[0].split("#")[0];
      const m = path.match(/\.([a-z0-9]{2,5})$/i);
      if (m) return m[1].toLowerCase();
    } catch (_) { /* ignore */ }
    return fallback;
  }

  // ================= 定位"最新一组" =================
  /**
   * 找出最新一组图片。
   *
   * 判据：所有「含 .dic-card-item 的 .agent-chat__list__item--ai」中，
   *       rectTop 最大的那个 = 视觉最靠下 = 最新。
   * 实测 6 个组的 top：409 / -312 / -1005 / -1698 / -2391 / -3098，
   * 单调递减，所以取最大值即可。
   *
   * 为什么不用 DOM 顺序 / .at(-1)：聊天区是虚拟列表，DOM 顺序与
   * 视觉顺序不一定一致；rectTop 是视口坐标，滚动后依然正确。
   */
  function getLatestGroup() {
    const items = [...document.querySelectorAll(SEL.groupItem)]
      .filter(el => el.querySelector(SEL.card));

    if (items.length === 0) return null;

    // 过滤掉高度异常的行（虚拟列表里可能有隐藏的壳）
    const valid = items
      .map(el => ({ el, rect: el.getBoundingClientRect() }))
      .filter(x => x.rect.height > 5);
    if (valid.length === 0) return null;

    valid.sort((a, b) => b.rect.top - a.rect.top);
    const newest = valid[0];

    // 组内按 data-image-index 排序，保证 1,2,3,4 顺序
    const cards = [...newest.el.querySelectorAll(SEL.card)]
      .map(c => ({
        card: c,
        index: Number(c.getAttribute("data-image-index") ?? 0),
        downloadUrl: c.getAttribute("data-download-url") || c.querySelector(SEL.cardImg)?.getAttribute("data-download-url") || "",
        img: c.querySelector(SEL.cardImg),
      }))
      .sort((a, b) => a.index - b.index)
      .slice(0, MAX_PER_GROUP);

    return {
      el: newest.el,
      top: newest.rect.top,
      groupCount: valid.length,
      cards,
    };
  }

  // ================= 下载 =================
  /**
   * 用 GM_download 下载单个 URL。
   * GM_download 在不同油猴版本里支持回调式或 Promise 式，这里统一包成 Promise。
   */
  function gmDownload(url, name) {
    return new Promise((resolve, reject) => {
      if (typeof GM_download !== "function") {
        reject(new Error("GM_download 不可用"));
        return;
      }
      try {
        const ret = GM_download({
          url,
          name,
          saveAs: false,
          onload: () => resolve({ ok: true }),
          onerror: (e) => reject(new Error(e?.error || e?.details || "GM_download 失败")),
          ontimeout: () => reject(new Error("GM_download 超时")),
        });
        // 某些实现返回 Promise
        if (ret && typeof ret.then === "function") {
          ret.then(() => resolve({ ok: true }), reject);
        }
      } catch (e) {
        // 老实现可能只支持 (url, name, options) 形式
        try {
          GM_download(url, name, {
            onload: () => resolve({ ok: true }),
            onerror: (e) => reject(new Error(e?.error || "GM_download 失败")),
          });
        } catch (e2) {
          reject(e2);
        }
      }
    });
  }

  /** 兜底：fetch → blob → <a download> */
  async function fetchDownload(url, name) {
    const resp = await fetch(url, { credentials: "omit" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const blob = await resp.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = name;
    a.style.display = "none";
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    // 延迟释放，给浏览器时间取用
    setTimeout(() => URL.revokeObjectURL(objUrl), 60_000);
  }

  // ================= Toast =================
  function toast(message, duration = 3500) {
    let el = document.getElementById("yb-latest-group-toast");
    if (!el || !el.isConnected) {
      el = document.createElement("div");
      el.id = "yb-latest-group-toast";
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

  // ================= UI =================
  function updateButton(text, disabled) {
    if (!launchButton) return;
    if (text != null) launchButton.textContent = text;
    launchButton.disabled = !!disabled;
    launchButton.style.opacity = disabled ? "0.65" : "1";
    launchButton.style.cursor = disabled ? "wait" : "pointer";
  }

  // ================= 主流程 =================
  async function downloadLatestGroup() {
    if (isRunning) return;
    isRunning = true;
    updateButton("准备中…", true);

    try {
      // 先把最新一组滚进视口 —— 虚拟列表要渲染出卡片才有 data-download-url
      const found0 = getLatestGroup();
      if (!found0) {
        toast("没找到图片。请确认当前会话里有已生成完成的图片组。", 4500);
        return;
      }
      found0.el.scrollIntoView({ block: "center" });
      await sleep(400);

      // 滚动后重新取一次（虚拟列表可能回收/重建了节点）
      const found = getLatestGroup() || found0;
      const usable = found.cards.filter(c => c.downloadUrl);
      if (usable.length === 0) {
        toast("这一组图片还没拿到下载地址，可能仍在生成中，稍后重试。", 4500);
        return;
      }

      const missing = found.cards.length - usable.length;
      const batch = stamp();
      console.info(
        `[元宝最新图片组] 共 ${found.groupCount} 组，选中最下方一组(top=${Math.round(found.top)})，` +
        `本组 ${found.cards.length} 张，可下载 ${usable.length} 张`
      );

      let ok = 0, fail = 0;
      for (let i = 0; i < usable.length; i++) {
        const c = usable[i];
        const seq = i + 1;                       // 组内序号从 1 开始，给人看的
        const ext = guessExt(c.downloadUrl, "png");
        const name = `yuanbao_${batch}_${seq}.${ext}`;
        updateButton(`下载中 ${seq}/${usable.length}…`, true);
        try {
          await gmDownload(c.downloadUrl, name);
          ok++;
        } catch (e1) {
          console.warn(`[元宝最新图片组] GM_download 失败，改用 fetch 兜底：${c.downloadUrl.slice(0, 80)}`, e1);
          try {
            await fetchDownload(c.downloadUrl, name);
            ok++;
          } catch (e2) {
            fail++;
            console.warn("[元宝最新图片组] 兜底下载也失败", e2);
          }
        }
        // 间隔一下，避免浏览器把连续下载判定为"多个文件"而拦截
        if (i < usable.length - 1) await sleep(GAP_MS);
      }

      if (fail === 0) {
        toast(`已下载 ${ok} 张到浏览器默认下载目录。` + (missing ? `（${missing} 张无下载地址已跳过）` : ""), 5000);
      } else {
        toast(`完成：成功 ${ok} 张，失败 ${fail} 张。失败的可在控制台看原因。`, 6500);
      }
    } catch (error) {
      console.warn("[元宝最新图片组] 失败", error);
      toast(`操作未完成：${error.message || error}`, 6000);
    } finally {
      isRunning = false;
      updateButton("下载最新一组", false);
    }
  }

  // ================= 挂载 =================
  function mountButton() {
    if (document.getElementById("yb-latest-group-button")) return;
    launchButton = document.createElement("button");
    launchButton.id = "yb-latest-group-button";
    launchButton.type = "button";
    launchButton.title = "下载元宝最新生成的一组图片（逐张）";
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

  // 油猴菜单命令（若支持）
  try {
    if (typeof GM_registerMenuCommand === "function") {
      GM_registerMenuCommand("下载最新图片组", downloadLatestGroup);
    }
  } catch (_) { /* ignore */ }

  mountButton();
})();
