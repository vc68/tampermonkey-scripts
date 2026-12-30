// ==UserScript==
// @name         哲风壁纸 · 无缝翻页 + 大图过滤
// @namespace    https://haowallpaper.com/
// @version      3.1.1
// @downloadURL  https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/haowallpaper-auto.user.js
// @updateURL    https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/haowallpaper-auto.user.js
// @description  滚动到底自动续接下一页（无缝翻页），只保留体积 ≥ 指定大小（默认 1MB）的图片，并强制点击壁纸在新标签页打开。桌面 homeView 与移动 mobileView 双端适配
// @author       you
// @match        https://haowallpaper.com/homeView*
// @match        https://haowallpaper.com/mobileView*
// @run-at       document-idle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const IS_MOBILE = /^\/mobileView$/.test(location.pathname);
  const IS_DESKTOP = /^\/homeView$/.test(location.pathname);
  if (!IS_MOBILE && !IS_DESKTOP) return;

  /* ======================= 配置 ======================= */

  const LS_KEY = 'hwf_cfg_v2';
  const SIZE_KEY = 'hwf_sizes_v1';

  const DEFAULT_CFG = {
    minMB: 1,          // 体积阈值（MB）
    hideSmall: true,   // 隐藏小于阈值的卡片
    hideUnknown: false,// 体积读不到的卡片是否也隐藏
    seamless: true,    // 无缝翻页开关
    newTab: true,      // 点击壁纸在新标签页打开
    prefetch: 1200,    // 提前多少像素开始预加载（桌面）
  };

  const cfg = Object.assign({}, DEFAULT_CFG, loadCfg());

  function loadCfg() {
    try {
      const raw = (typeof GM_getValue === 'function' && GM_getValue(LS_KEY)) || localStorage.getItem(LS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  }
  function saveCfg() {
    const raw = JSON.stringify(cfg);
    try {
      if (typeof GM_setValue === 'function') GM_setValue(LS_KEY, raw);
      else localStorage.setItem(LS_KEY, raw);
    } catch (e) { try { localStorage.setItem(LS_KEY, raw); } catch (_) {} }
  }

  /* 体积缓存：key -> MB，避免重复请求详情页 */
  let sizeCache = (function () {
    try {
      const raw = (typeof GM_getValue === 'function' && GM_getValue(SIZE_KEY)) || localStorage.getItem(SIZE_KEY);
      const o = raw ? JSON.parse(raw) : {};
      return o && typeof o === 'object' ? o : {};
    } catch (e) { return {}; }
  })();
  let sizeSaveTimer = 0;
  function saveSizeCache() {
    clearTimeout(sizeSaveTimer);
    sizeSaveTimer = setTimeout(function () {
      const raw = JSON.stringify(sizeCache);
      try {
        if (typeof GM_setValue === 'function') GM_setValue(SIZE_KEY, raw);
        else localStorage.setItem(SIZE_KEY, raw);
      } catch (e) { try { localStorage.setItem(SIZE_KEY, raw); } catch (_) {} }
    }, 900);
  }
  function cachedSize(key) {
    return Object.prototype.hasOwnProperty.call(sizeCache, key) ? sizeCache[key] : undefined;
  }

  const state = {
    // 桌面
    grid: null,
    sentinel: null,
    io: null,
    // 共用
    page: 1,
    pages: 0,
    filtered: 0,
    seen: new Set(),
    loading: false,
    done: false,
    emptyStreak: 0,
    msg: '',
  };

  const $ = (sel, root) => (root || document).querySelector(sel);
  const log = (m) => { state.msg = m; renderStats(); };

  function currentPage() {
    const n = parseInt(new URL(location.href).searchParams.get('page'), 10);
    return isFinite(n) && n > 0 ? n : 1;
  }

  function pageUrl(n) {
    const u = new URL(location.href);
    u.searchParams.set('page', String(n));
    return u.pathname + u.search;
  }

  /* ==================================================================
   *                        桌面端（宽屏 homeView）
   * ================================================================== */

  const SEL = {
    grid: '.home-container',
    card: '.card',
    sizeBox: '.card-bottom',
    link: 'a[href*="/homeViewLook/"]',
  };

  /** 读卡片体积（MB），读不到返回 null */
  function readSizeMB(card) {
    const box = card.querySelector(SEL.sizeBox);
    if (!box) return null;
    const cells = box.children;
    for (let i = cells.length - 1; i >= 0; i--) {
      const text = (cells[i].textContent || '').replace(/\u00a0/g, ' ');
      const m = text.match(/([\d.]+)\s*(KB|MB|GB)/i);
      if (m) {
        let v = parseFloat(m[1]);
        const unit = m[2].toUpperCase();
        if (unit === 'KB') v /= 1024;
        else if (unit === 'GB') v *= 1024;
        return isFinite(v) ? v : null;
      }
    }
    return null;
  }

  function cardKey(card) {
    const a = card.querySelector(SEL.link);
    if (a) return a.getAttribute('href');
    const img = card.querySelector('img');
    return img ? (img.getAttribute('src') || '') : '';
  }

  function shouldKeep(card) {
    if (!cfg.hideSmall) return true;
    const mb = readSizeMB(card);
    card.dataset.hwfMb = mb == null ? '' : String(mb);
    if (mb == null) return !cfg.hideUnknown;
    return mb >= cfg.minMB;
  }

  function applyFilter() {
    const grid = $(SEL.grid);
    if (!grid) return;
    grid.querySelectorAll(':scope > ' + SEL.card).forEach(function (card) {
      card.classList.toggle('hwf-hide', !shouldKeep(card));
    });
  }

  /**
   * 站点 SSR 把列表包在 <template> 里，
   * querySelector 不会进入 template.content，必须递归收集。
   */
  function collectCards(root, out) {
    root.querySelectorAll(SEL.card).forEach(function (card) {
      const p = card.parentElement;
      if (p && p.classList && p.classList.contains('home-container')) out.push(card);
    });
    root.querySelectorAll('template').forEach(function (tpl) {
      if (tpl.content) collectCards(tpl.content, out);
    });
    return out;
  }

  /** 抓下一页，把合格的卡片无缝追加到当前列表 */
  async function fetchNextPage() {
    const grid = state.grid;
    if (!grid || !grid.isConnected) return { total: 0, kept: 0 };

    const next = state.page + 1;
    const res = await fetch(pageUrl(next), { credentials: 'include', headers: { Accept: 'text/html' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);

    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    const cards = collectCards(doc, []);
    if (!cards.length) return { total: 0, kept: 0 };

    let kept = 0;
    cards.forEach(function (card) {
      const key = cardKey(card);
      if (key && state.seen.has(key)) return;
      if (key) state.seen.add(key);

      if (!shouldKeep(card)) { state.filtered++; return; }

      const node = document.importNode(card, true);
      node.classList.remove('hwf-hide');
      node.classList.add('hwf-added');
      node.style.animationDuration = '0.2s';
      // 动态壁纸：去掉自动播放，否则一次挂几十个视频在解码
      node.querySelectorAll('video').forEach(function (v) {
        v.removeAttribute('autoplay');
        try { v.pause(); } catch (e) {}
      });
      markLinks(node);
      grid.appendChild(node);
      kept++;
    });

    state.page = next;
    state.pages++;
    return { total: cards.length, kept: kept };
  }

  async function loadMore() {
    if (!cfg.seamless || state.loading || state.done) return;
    if (!state.grid || !state.grid.isConnected) return;

    state.loading = true;
    log('正在接第 ' + (state.page + 1) + ' 页…');
    try {
      const r = await fetchNextPage();
      if (r.total === 0) {
        state.done = true;
        log('已到最后一页');
        return;
      }
      state.emptyStreak = r.kept === 0 ? state.emptyStreak + 1 : 0;
      if (state.emptyStreak >= 12) {
        state.done = true;
        log('连续 12 页都没有 ≥' + cfg.minMB + 'MB 的图，已停止');
        return;
      }
      log('已接 ' + r.kept + ' 张（第 ' + state.page + ' 页）');
    } catch (err) {
      log('出错：' + (err && err.message ? err.message : err) + '（滚到底再试）');
    } finally {
      state.loading = false;
      renderStats();
      setTimeout(fillIfShort, 120);
    }
  }

  /** 底部哨兵仍在预加载范围内就继续接 */
  function fillIfShort() {
    if (!cfg.seamless || state.done || state.loading) return;
    if (!state.sentinel || !state.sentinel.isConnected) return;
    const rect = state.sentinel.getBoundingClientRect();
    if (rect.top <= window.innerHeight + cfg.prefetch) loadMore();
  }

  /** 把哨兵挂在列表后面，滚到附近就触发 */
  function mountSentinel() {
    const grid = state.grid;
    if (!grid || !grid.parentNode) return;

    if (!state.sentinel) {
      const s = document.createElement('div');
      s.id = 'hwf-sentinel';
      s.style.cssText = 'height:1px;width:100%;pointer-events:none;';
      state.sentinel = s;
    }
    grid.parentNode.insertBefore(state.sentinel, grid.nextSibling);

    if (state.io) state.io.disconnect();
    state.io = new IntersectionObserver(function (entries) {
      if (entries.some((e) => e.isIntersecting)) loadMore();
    }, { rootMargin: cfg.prefetch + 'px 0px' });
    state.io.observe(state.sentinel);
  }

  function collectExistingKeys() {
    const grid = state.grid || $(SEL.grid);
    if (!grid) return;
    grid.querySelectorAll(':scope > ' + SEL.card).forEach(function (c) {
      const k = cardKey(c);
      if (k) state.seen.add(k);
    });
  }

  function ensureGrid() {
    const grid = $(SEL.grid);
    if (!grid) return false;
    if (grid !== state.grid || !state.sentinel || !state.sentinel.isConnected) {
      state.grid = grid;
      state.page = currentPage();
      state.pages = 0;
      state.filtered = 0;
      state.done = false;
      state.emptyStreak = 0;
      state.seen.clear();
      collectExistingKeys();
      applyFilter();
      mountSentinel();
      log('已接管当前列表');
      setTimeout(fillIfShort, 200);
    }
    return true;
  }

  /* ==================================================================
   *                  移动端（竖屏 mobileView 虚拟瀑布流）
   *
   *  站点用绝对定位的虚拟瀑布流渲染卡片，DOM 里只保留十几张，
   *  卡片上也没有体积信息。所以这里改为「自建列表」：
   *   1. 把站点原生瀑布流隐藏，位置让给 #hwf-masonry
   *   2. 自己抓 SSR HTML 解析卡片，按列高最短算法排布
   *   3. 体积靠详情页的 contentSize 字段，带并发 + 本地缓存
   * ================================================================== */

  const MOB = {
    stage: null,      // 站点原生瀑布流（隐藏）
    root: null,       // 自建容器
    sentinel: null,
    io: null,
    items: [],        // { key, el, ar, mb, hide }
    page: 1,
    loading: false,
    done: false,
    emptyStreak: 0,
  };

  const MSEL = {
    stage: '.hao-virtual-masonry',
    item: '.hao-virtual-masonry__item',
    body: '.TheBody',
  };

  /** 递归收集（站点把列表放在 <template> 里） */
  function mCollectRaws(root, out) {
    root.querySelectorAll(MSEL.item).forEach(function (n) { out.push(n); });
    root.querySelectorAll('template').forEach(function (t) {
      if (t.content) mCollectRaws(t.content, out);
    });
    return out;
  }

  /** 从内联样式里读宽高比（宽/高） */
  function mReadRatio(el) {
    const m = (el.getAttribute('style') || '').match(/--hao-aspect-ratio:\s*([\d.]+)/);
    const v = m ? parseFloat(m[1]) : 0;
    return isFinite(v) && v > 0.05 && v < 20 ? v : 0.5;
  }

  /** 取原图地址：srcset 里 4096w 那条，取不到就用 src */
  function mFullSrc(img) {
    const srcset = img.getAttribute('srcset') || '';
    const list = srcset.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    for (let i = list.length - 1; i >= 0; i--) {
      if (/\s4096w$/.test(list[i])) return list[i].split(/\s+/)[0];
    }
    return img.getAttribute('src') || '';
  }

  /** 把 SSR 里的节点变成我们自己的卡片 */
  function mMakeItem(raw) {
    const key = raw.dataset.itemKey || (raw.querySelector('a') ? raw.querySelector('a').getAttribute('href') : '') || '';
    const ar = mReadRatio(raw);
    const el = document.importNode(raw, true);

    el.classList.remove('is-visible', 'is-overscan', 'is-bootstrap');
    el.classList.add('hwf-m-item');
    el.removeAttribute('data-activity-level');
    el.removeAttribute('data-entrance-active');
    el.style.cssText = '';          // 位置由我们自己算

    // 动态壁纸：视频直接摘掉（克隆体没有站点 JS，播不了，只留封面）
    el.querySelectorAll('video').forEach(function (v) { v.remove(); });

    // 站点的全局媒体控制器会把已有 img 降级成几十像素的缩略图，且不会给克隆体升回来。
    // 所以这里不沿用原节点，而是新建一个 img 指向原图。
    el.querySelectorAll('img').forEach(function (old) {
      const src = mFullSrc(old);
      if (!src) return;
      const img = document.createElement('img');
      img.className = old.className;
      if (old.getAttribute('alt')) img.setAttribute('alt', old.getAttribute('alt'));
      if (old.getAttribute('title')) img.setAttribute('title', old.getAttribute('title'));
      img.setAttribute('loading', 'lazy');
      img.setAttribute('decoding', 'async');
      img.src = src;
      old.replaceWith(img);
    });

    return { key: key, ar: ar, el: el, mb: cachedSize(key), hide: false };
  }

  /** 抓一页，返回卡片数组 */
  async function mFetchPage(n) {
    const res = await fetch(pageUrl(n), { credentials: 'include', headers: { Accept: 'text/html' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    const raws = mCollectRaws(doc, []);
    const seen = new Set();
    const out = [];
    raws.forEach(function (raw) {
      const it = mMakeItem(raw);
      if (!it.key || seen.has(it.key)) return;
      seen.add(it.key);
      out.push(it);
    });
    return out;
  }

  /** 详情页里解析体积 */
  function mParseSize(text) {
    let s = '';
    const m = text.match(/"contentSize"\s*:\s*"([^"]+)"/);
    if (m) s = m[1];
    if (!s) {
      const a = text.match(/大小[:：]\s*([\d.]+)\s*(KB|MB|GB)/i);
      if (a) s = a[1] + ' ' + a[2];
    }
    const u = s.match(/([\d.]+)\s*(KB|MB|GB)/i);
    if (!u) return null;
    let v = parseFloat(u[1]);
    const unit = u[2].toUpperCase();
    if (unit === 'KB') v /= 1024;
    else if (unit === 'GB') v *= 1024;
    return isFinite(v) ? v : null;
  }

  async function mFetchSize(key) {
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ac ? setTimeout(function () { ac.abort(); }, 15000) : 0;
    try {
      const res = await fetch('/mobileViewLook/' + encodeURIComponent(key), {
        credentials: 'include',
        signal: ac ? ac.signal : undefined,
      });
      if (!res.ok) return null;
      return mParseSize(await res.text());
    } catch (e) {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 并发补体积，每完成一批就重排一次 */
  let mFilterTimer = 0;
  function mScheduleFilter() {
    clearTimeout(mFilterTimer);
    mFilterTimer = setTimeout(function () { mApplyFilter(); }, 350);
  }

  async function mResolveSizes(list) {
    const todo = list.filter(function (it) { return it.mb === undefined; });
    if (!todo.length) return;
    let i = 0;
    const n = Math.min(8, todo.length);
    const workers = [];
    for (let w = 0; w < n; w++) {
      workers.push((async function () {
        while (i < todo.length) {
          const it = todo[i++];
          const v = await mFetchSize(it.key);
          it.mb = v;
          if (v != null) sizeCache[it.key] = Math.round(v * 100) / 100;
          mScheduleFilter();
        }
      })());
    }
    await Promise.all(workers);
    saveSizeCache();
  }

  function mShouldHide(it) {
    if (!cfg.hideSmall) return false;
    if (it.mb === undefined) return false;   // 还在检测，先展示
    if (it.mb === null) return !!cfg.hideUnknown;
    return it.mb < cfg.minMB;
  }

  /** 从 .TheBody 的内联变量取断点参数 */
  function mMetrics() {
    const bodyEl = $(MSEL.body) || (MOB.root && MOB.root.parentElement);
    const st = (bodyEl && bodyEl.getAttribute('style')) || '';
    const v = function (name, def) {
      const m = st.match(new RegExp(name + '\\s*:\\s*([^;]+)'));
      return m ? m[1].trim() : def;
    };
    const num = function (s, d) {
      const n = parseFloat(s);
      return isFinite(n) ? n : d;
    };
    const vw = window.innerWidth;
    const bp = vw >= 1100 ? 'wide' : (vw >= 800 ? 'medium' : 'narrow');
    const cols = Math.max(1, Math.round(num(v('--mobile-' + bp + '-columns'), bp === 'narrow' ? 2 : 5)));
    const gapX = num(v('--mobile-' + bp + '-gap-x'), bp === 'narrow' ? 12 : 50);
    const gapY = num(v('--mobile-' + bp + '-gap-y'), bp === 'narrow' ? 10 : 20);
    const padX = num(v('--mobile-' + bp + '-padding-x'), bp === 'narrow' ? 12 : 45);
    const padY = num(v('--mobile-' + bp + '-padding-y'), bp === 'narrow' ? 20 : 20);
    const width = (MOB.root && MOB.root.clientWidth) || vw;
    const colW = Math.max(40, (width - padX * 2 - gapX * (cols - 1)) / cols);
    return { cols: cols, gapX: gapX, gapY: gapY, padX: padX, padY: padY, colW: colW, width: width };
  }

  /** 最短列优先，排布所有未隐藏的卡片 */
  function mLayout() {
    const root = MOB.root;
    if (!root) return;
    const m = mMetrics();
    const next = new Array(m.cols).fill(m.padY);
    let count = 0;

    for (let i = 0; i < MOB.items.length; i++) {
      const it = MOB.items[i];
      const el = it.el;
      if (it.hide) {
        if (el.style.display !== 'none') el.style.display = 'none';
        continue;
      }
      if (el.style.display === 'none') el.style.display = '';

      const h = Math.round((m.colW / it.ar) * 100) / 100;
      let col = 0;
      for (let c = 1; c < next.length; c++) {
        if (next[c] < next[col] - 0.5) col = c;
      }
      const x = Math.round((m.padX + col * (m.colW + m.gapX)) * 100) / 100;
      const y = Math.round(next[col] * 100) / 100;

      el.style.width = m.colW + 'px';
      el.style.height = h + 'px';
      el.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0)';
      next[col] = y + h + m.gapY;
      count++;
    }

    let maxH = 0;
    for (let c = 0; c < next.length; c++) if (next[c] > maxH) maxH = next[c];
    const total = count ? Math.max(0, maxH - m.gapY) : 0;
    root.style.height = Math.round(total) + 'px';
  }

  function mAdd(list) {
    const frag = document.createDocumentFragment();
    const firstBatch = MOB.items.length === 0;
    list.forEach(function (it) {
      markLinks(it.el);
      frag.appendChild(it.el);
      MOB.items.push(it);
    });
    MOB.root.appendChild(frag);
    // 首屏几张先别懒加载，免得打开就一片空
    if (firstBatch) {
      const imgs = MOB.root.querySelectorAll('img');
      for (let i = 0; i < Math.min(6, imgs.length); i++) imgs[i].setAttribute('loading', 'eager');
    }
  }

  function mApplyFilter() {
    let changed = false;
    MOB.items.forEach(function (it) {
      const hide = mShouldHide(it);
      if (hide !== it.hide) { it.hide = hide; changed = true; }
    });
    if (changed) mLayout();
    renderStats();
  }

  async function mLoadMore() {
    if (!cfg.seamless || MOB.loading || MOB.done || !MOB.root) return;
    MOB.loading = true;
    const next = MOB.page + 1;
    log('正在接第 ' + next + ' 页…');
    try {
      const items = await mFetchPage(next);
      if (!items.length) {
        MOB.done = true;
        log('已到最后一页');
        return;
      }
      MOB.page = next;

      const fresh = items.filter(function (it) { return !state.seen.has(it.key); });
      fresh.forEach(function (it) { state.seen.add(it.key); });
      if (!fresh.length) {
        log('第 ' + next + ' 页都是重复内容，继续往后翻…');
        state.emptyStreak++;
        if (state.emptyStreak >= 3) { MOB.done = true; log('连续 3 页重复，已停止'); }
        return;
      }

      // 先拿到体积再插入，避免插进来又缩回去
      log('第 ' + next + ' 页：正在检测 ' + fresh.length + ' 张的体积…');
      await mResolveSizes(fresh);

      const kept = fresh.filter(function (it) { return !mShouldHide(it); });
      mAdd(fresh);
      mApplyFilter();

      state.pages++;
      state.emptyStreak = kept.length ? 0 : state.emptyStreak + 1;
      log('已接 ' + kept.length + ' 张（第 ' + next + ' 页）');
      if (state.emptyStreak >= 12) {
        MOB.done = true;
        log('连续 12 页都没有 ≥' + cfg.minMB + 'MB 的图，已停止');
      }
    } catch (err) {
      log('出错：' + (err && err.message ? err.message : err) + '（滚到底再试）');
    } finally {
      MOB.loading = false;
      renderStats();
      setTimeout(mFillIfShort, 200);
    }
  }

  function mFillIfShort() {
    if (!cfg.seamless || MOB.done || MOB.loading) return;
    if (!MOB.sentinel || !MOB.sentinel.isConnected) return;
    const rect = MOB.sentinel.getBoundingClientRect();
    if (rect.top <= window.innerHeight + 4000) mLoadMore();
  }

  function mMountSentinel() {
    const root = MOB.root;
    if (!root) return;
    // 注意：.TheBody 是 flex 横向容器，哨兵必须挂在 root 内部（绝对定位到底部），
    // 挂成兄弟节点会被当成第二个 flex 项，永远停在视口里 → 无限加载。
    if (!MOB.sentinel) {
      const s = document.createElement('div');
      s.id = 'hwf-sentinel';
      s.style.cssText = 'position:absolute;left:0;bottom:0;height:1px;width:1px;pointer-events:none;';
      MOB.sentinel = s;
    }
    root.appendChild(MOB.sentinel);

    if (MOB.io) MOB.io.disconnect();
    MOB.io = new IntersectionObserver(function (entries) {
      if (entries.some((e) => e.isIntersecting)) mLoadMore();
    }, { rootMargin: '4000px 0px' });
    MOB.io.observe(MOB.sentinel);
  }

  /** 建立/重建移动端列表 */
  async function mBuild() {
    const stage = $(MSEL.stage);
    if (!stage) return false;

    MOB.stage = stage;
    MOB.items = [];
    MOB.done = false;
    MOB.emptyStreak = 0;
    MOB.page = currentPage();
    state.pages = 0;
    state.filtered = 0;
    state.seen.clear();

    if (!MOB.root) {
      const d = document.createElement('div');
      d.id = 'hwf-masonry';
      MOB.root = d;
    }
    MOB.root.innerHTML = '';
    MOB.root.style.display = '';
    stage.parentNode.insertBefore(MOB.root, stage.nextSibling);
    stage.style.display = 'none';   // 让位给自建列表

    let items = [];
    try {
      items = await mFetchPage(MOB.page);
    } catch (e) {
      items = [];
    }

    // 抓不到就用页面上现成的（虚拟列表里可能只有一部分）
    if (!items.length) {
      const raws = mCollectRaws(stage, []);
      const seen = new Set();
      raws.forEach(function (raw) {
        const it = mMakeItem(raw);
        if (!it.key || seen.has(it.key)) return;
        seen.add(it.key);
        items.push(it);
      });
    }
    if (!items.length) {
      // 彻底失败：把站点列表还回去
      stage.style.display = '';
      MOB.root.style.display = 'none';
      log('接管失败，已恢复原列表');
      return false;
    }

    items.forEach(function (it) { state.seen.add(it.key); });
    mAdd(items);
    mLayout();
    renderStats();
    mMountSentinel();
    log('已接管当前列表（' + items.length + ' 张）');

    mResolveSizes(items).then(function () {
      mApplyFilter();
      setTimeout(mFillIfShort, 300);
    });

    return true;
  }

  /* ======================= 面板 ======================= */

  const CSS = `
  #hwf-panel{position:fixed;right:16px;bottom:16px;z-index:2147483000;width:250px;
    font:12px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#f2f3f5;
    background:rgba(24,25,28,.95);border:1px solid rgba(255,255,255,.12);border-radius:12px;
    box-shadow:0 8px 28px rgba(0,0,0,.45);backdrop-filter:blur(10px);overflow:hidden;
    user-select:none;-webkit-user-select:none;}
  #hwf-panel *{box-sizing:border-box;}
  #hwf-head{display:flex;align-items:center;justify-content:space-between;padding:9px 11px;
    background:rgba(255,255,255,.06);cursor:move;}
  #hwf-head b{font-size:12.5px;font-weight:600;letter-spacing:.2px;}
  #hwf-min{cursor:pointer;padding:0 4px;opacity:.75;font-size:14px;line-height:1;}
  #hwf-min:hover{opacity:1;}
  #hwf-body{padding:10px 11px 11px;}
  #hwf-panel.hwf-collapsed #hwf-body{display:none;}
  .hwf-row{display:flex;align-items:center;gap:6px;margin-bottom:8px;}
  .hwf-row:last-child{margin-bottom:0;}
  .hwf-row label{flex:0 0 auto;opacity:.7;}
  #hwf-panel input[type=number]{
    background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.14);border-radius:6px;
    color:#fff;font:inherit;padding:2px 6px;outline:none;height:24px;width:54px;}
  #hwf-panel input[type=checkbox]{width:13px;height:13px;accent-color:#3b82f6;margin:0;}
  .hwf-check{display:flex;align-items:center;gap:5px;opacity:.85;cursor:pointer;}
  #hwf-stats{margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,.1);
    font-variant-numeric:tabular-nums;}
  #hwf-stats .hwf-k{opacity:.6;}
  #hwf-stats b{font-weight:600;}
  #hwf-msg{margin-top:4px;opacity:.62;font-size:11.5px;white-space:nowrap;overflow:hidden;
    text-overflow:ellipsis;}
  #hwf-sentinel{height:1px;width:100%;}
  .card.hwf-hide{display:none!important;}
  #hwf-masonry{position:relative;width:100%;flex:0 0 auto;align-self:flex-start;}
  #hwf-masonry .hwf-m-item{position:absolute;top:0;left:0;will-change:transform;}
  #hwf-masonry .hwf-m-item.hwf-hide{display:none!important;}
  /* 手机窄屏：面板收窄，避开底部搜索栏和下载按钮 */
  @media (max-width: 820px){
    #hwf-panel{width:186px;right:8px;bottom:104px;font-size:11px;border-radius:10px;}
    #hwf-head{padding:7px 9px;}
    #hwf-head b{font-size:11.5px;}
    #hwf-body{padding:8px 9px 9px;}
    #hwf-panel input[type=number]{width:44px;height:22px;padding:1px 4px;}
    #hwf-stats{margin-top:6px;padding-top:6px;}
    #hwf-msg{font-size:10.5px;}
  }
  `;

  function addStyle(css) {
    if (typeof GM_addStyle === 'function') { GM_addStyle(css); return; }
    const s = document.createElement('style');
    s.textContent = css;
    (document.head || document.documentElement).appendChild(s);
  }

  function buildPanel() {
    const el = document.createElement('div');
    el.id = 'hwf-panel';
    el.innerHTML = `
      <div id="hwf-head"><b>壁纸过滤 · 无缝翻页</b><span id="hwf-min" title="收起 / 展开">—</span></div>
      <div id="hwf-body">
        <div class="hwf-row">
          <label>≥</label>
          <input id="hwf-minmb" type="number" min="0.05" step="0.1">
          <label>MB</label>
          <label class="hwf-check" style="margin-left:auto" title="隐藏小于阈值的图">
            <input id="hwf-hide" type="checkbox"> 过滤
          </label>
        </div>
        <div class="hwf-row">
          <label class="hwf-check" title="滚到底自动续接下一页">
            <input id="hwf-seamless" type="checkbox"> 无缝翻页
          </label>
          <span id="hwf-reset" style="margin-left:auto;opacity:.55;cursor:pointer">重置</span>
        </div>
        <div class="hwf-row">
          <label class="hwf-check" title="点击壁纸时在新标签页打开">
            <input id="hwf-newtab" type="checkbox"> 新标签页打开
          </label>
        </div>
        <div id="hwf-stats">
          <div><span class="hwf-k">已接</span> <b id="hwf-s-pages">0</b> 页 ·
               <span class="hwf-k">保留</span> <b id="hwf-s-keep">0</b> 张 ·
               <span class="hwf-k">过滤</span> <b id="hwf-s-drop">0</b> 张</div>
          <div id="hwf-msg">准备就绪</div>
        </div>
      </div>`;
    document.body.appendChild(el);

    const q = (i) => el.querySelector('#' + i);
    const minmb = q('hwf-minmb'), hide = q('hwf-hide'), seam = q('hwf-seamless'), newtab = q('hwf-newtab');

    minmb.value = cfg.minMB;
    hide.checked = cfg.hideSmall;
    seam.checked = cfg.seamless;
    newtab.checked = cfg.newTab;

    minmb.addEventListener('change', function () {
      const v = parseFloat(minmb.value);
      cfg.minMB = isFinite(v) && v > 0 ? v : DEFAULT_CFG.minMB;
      minmb.value = cfg.minMB; saveCfg(); applyFilter(); renderStats();
    });
    hide.addEventListener('change', function () {
      cfg.hideSmall = hide.checked; saveCfg(); applyFilter(); renderStats();
    });
    seam.addEventListener('change', function () {
      cfg.seamless = seam.checked; saveCfg();
      log(cfg.seamless ? '无缝翻页已开启' : '无缝翻页已关闭');
      if (cfg.seamless) { if (IS_MOBILE) mFillIfShort(); else fillIfShort(); }
    });
    newtab.addEventListener('change', function () {
      cfg.newTab = newtab.checked; saveCfg();
      log(cfg.newTab ? '壁纸将在新标签页打开' : '已关闭新标签页打开');
    });
    q('hwf-reset').addEventListener('click', function () {
      if (IS_MOBILE) {
        mBuild();
        log('已重置');
        return;
      }
      state.page = currentPage();
      state.pages = 0;
      state.filtered = 0;
      state.done = false;
      state.emptyStreak = 0;
      state.seen.clear();
      document.querySelectorAll('.home-container > .card.hwf-added').forEach((n) => n.remove());
      collectExistingKeys();
      applyFilter();
      log('已重置');
      fillIfShort();
    });

    q('hwf-min').addEventListener('click', function () { el.classList.toggle('hwf-collapsed'); });

    // 拖动（鼠标 + 触摸）
    const head = q('hwf-head');
    let drag = null;
    function startDrag(clientX, clientY) {
      const r = el.getBoundingClientRect();
      drag = { x: clientX - r.left, y: clientY - r.top };
      el.style.right = 'auto'; el.style.bottom = 'auto';
      el.style.left = r.left + 'px'; el.style.top = r.top + 'px';
    }
    function moveDrag(clientX, clientY) {
      if (!drag) return;
      const w = el.offsetWidth, h = el.offsetHeight;
      el.style.left = Math.max(4, Math.min(window.innerWidth - w - 4, clientX - drag.x)) + 'px';
      el.style.top = Math.max(4, Math.min(window.innerHeight - h - 4, clientY - drag.y)) + 'px';
    }
    head.addEventListener('mousedown', function (e) {
      if (e.target.id === 'hwf-min') return;
      startDrag(e.clientX, e.clientY);
      e.preventDefault();
    });
    window.addEventListener('mousemove', function (e) { if (drag) moveDrag(e.clientX, e.clientY); });
    window.addEventListener('mouseup', function () { drag = null; });
    head.addEventListener('touchstart', function (e) {
      if (e.target.id === 'hwf-min') return;
      const t = e.touches[0];
      startDrag(t.clientX, t.clientY);
    }, { passive: true });
    window.addEventListener('touchmove', function (e) {
      if (!drag) return;
      const t = e.touches[0];
      moveDrag(t.clientX, t.clientY);
    }, { passive: true });
    window.addEventListener('touchend', function () { drag = null; });
  }

  function renderStats() {
    let kept = 0, hiddenNow = 0;

    if (IS_MOBILE) {
      MOB.items.forEach(function (it) {
        if (it.hide) hiddenNow++; else kept++;
      });
    } else {
      const grid = $(SEL.grid);
      if (grid) {
        grid.querySelectorAll(':scope > ' + SEL.card).forEach(function (c) {
          if (c.classList.contains('hwf-hide')) hiddenNow++; else kept++;
        });
      }
    }

    const set = function (id, v) { const n = document.getElementById(id); if (n) n.textContent = v; };
    set('hwf-s-pages', state.pages);
    set('hwf-s-keep', kept);
    set('hwf-s-drop', state.filtered + hiddenNow);
    set('hwf-msg', state.msg || '准备就绪');
  }

  /* ======================= 新标签页打开 ======================= */

  const LOOK_RE = /\/(?:homeViewLook|mobileViewLook)\//;
  let hwfOpening = false;

  function markLink(a) {
    if (!a || a.tagName !== 'A') return;
    if (a.target !== '_blank') a.target = '_blank';
    const rel = a.getAttribute('rel') || '';
    if (!/\bnoopener\b/.test(rel)) {
      a.setAttribute('rel', (rel ? rel + ' ' : '') + 'noopener noreferrer');
    }
  }

  /** 给 root 下所有壁纸详情链接加上 target=_blank */
  function markLinks(root) {
    if (!root) return;
    if (root.nodeType === 1 && root.matches && root.matches('a[href]')) {
      if (LOOK_RE.test(root.getAttribute('href') || '')) markLink(root);
    }
    if (!root.querySelectorAll) return;
    root.querySelectorAll('a[href]').forEach(function (a) {
      if (LOOK_RE.test(a.getAttribute('href') || '')) markLink(a);
    });
  }

  let linkObserver = null;
  function startLinkObserver() {
    markLinks(document);
    if (linkObserver || typeof MutationObserver !== 'function') return;
    linkObserver = new MutationObserver(function (muts) {
      for (let i = 0; i < muts.length; i++) {
        const added = muts[i].addedNodes;
        for (let j = 0; j < added.length; j++) {
          if (added[j].nodeType === 1) markLinks(added[j]);
        }
      }
    });
    linkObserver.observe(document.body || document.documentElement, { childList: true, subtree: true });
  }

  /** 找到这次点击对应的壁纸详情链接 */
  function findLookLink(target) {
    if (!(target instanceof Element)) return null;
    const a = target.closest('a[href]');
    if (a) return LOOK_RE.test(a.getAttribute('href') || '') ? a : null;

    // 兜底：点在卡片图片/视频上，但外层没有 <a>
    if (target.closest('button, input, select, textarea, [role="button"]')) return null;
    if (!target.closest('img, video, picture, canvas, .resource-container')) return null;
    const card = target.closest(SEL.card + ', ' + MSEL.item + ', .hwf-m-item');
    if (!card) return null;
    const links = card.querySelectorAll('a[href]');
    for (let i = 0; i < links.length; i++) {
      if (LOOK_RE.test(links[i].getAttribute('href') || '')) return links[i];
    }
    return null;
  }

  function openInNewTab(href) {
    const url = new URL(href, location.href).href;
    let w = null;
    try { w = window.open(url, '_blank'); } catch (e) {}
    if (w) {
      try { w.opener = null; } catch (e) {}
      return;
    }
    // window.open 被拦截时，退回临时 <a target=_blank>
    hwfOpening = true;
    try {
      const a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.style.display = 'none';
      (document.body || document.documentElement).appendChild(a);
      a.click();
      a.remove();
    } finally {
      hwfOpening = false;
    }
  }

  function installNewTabHandler() {
    function handle(e) {
      if (!cfg.newTab || hwfOpening) return;
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (t.closest('#hwf-panel')) return;
      const a = findLookLink(t);
      if (!a) return;
      const href = a.getAttribute('href');
      if (!href) return;

      // 拦在站点路由/点击逻辑之前，统一新标签页打开
      e.preventDefault();
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
      openInNewTab(href);
    }
    // 挂在 window 捕获阶段，保证比站点自己的 click 处理更早执行
    window.addEventListener('click', handle, true);
    window.addEventListener('auxclick', function (e) {
      if (e.button !== 1) return;
      handle(e);
    }, true);
  }

  /* ======================= 启动 ======================= */

  function waitForGrid(timeout) {
    return new Promise(function (resolve) {
      const t0 = Date.now();
      (function poll() {
        if ($(IS_MOBILE ? MSEL.stage : SEL.grid)) return resolve(true);
        if (Date.now() - t0 > timeout) return resolve(false);
        setTimeout(poll, 200);
      })();
    });
  }

  async function mainMobile() {
    if (!(await waitForGrid(15000))) return;

    addStyle(CSS);
    buildPanel();
    installNewTabHandler();
    startLinkObserver();
    await mBuild();

    // 站点换页 / 换筛选会改 URL，重建我们的列表
    let lastHref = location.href;
    setInterval(function () {
      if (location.href !== lastHref) {
        lastHref = location.href;
        mBuild();
      }
    }, 800);

    let rt = 0;
    window.addEventListener('resize', function () {
      clearTimeout(rt);
      rt = setTimeout(mLayout, 150);
    });
    window.addEventListener('scroll', function () { mFillIfShort(); }, { passive: true });
  }

  async function mainDesktop() {
    if (!(await waitForGrid(15000))) return;

    addStyle(CSS);
    buildPanel();
    installNewTabHandler();
    startLinkObserver();
    ensureGrid();
    renderStats();

    // 列表被重建（切 tab / 换筛选）时重新接管
    setInterval(function () { if (ensureGrid()) applyFilter(); }, 1000);

    window.addEventListener('scroll', function () { fillIfShort(); }, { passive: true });
  }

  if (IS_MOBILE) mainMobile(); else mainDesktop();

  // 调试出口
  window.__hwf = { state, cfg, MOB, loadMore, fetchNextPage, applyFilter, ensureGrid, mBuild, mLayout, mLoadMore, sizeCache };
})();
