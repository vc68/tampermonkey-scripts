// ==UserScript==
// @name         B站预取缓存
// @namespace    local.bili.prefetch
// @version      2.0.0
// @downloadURL  https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/bilibili-prefetch-cache.user.js
// @updateURL    https://raw.githubusercontent.com/vc68/tampermonkey-scripts/main/bilibili-prefetch-cache.user.js
// @description  对 B 站 m4s 流做有界、低干扰的 Range 预取缓存，命中本地缓存直接返回
// @author       local
// @match        https://www.bilibili.com/video/*
// @match        https://www.bilibili.com/bangumi/play/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  // ==================== 可调参数 ====================
  // 临时关闭：控制台执行 localStorage.setItem('bili-prefetch','off') 后刷新
  const OFF_KEY = 'bili-prefetch';
  try {
    if (localStorage.getItem(OFF_KEY) === 'off') return;
  } catch (e) { /* 忽略隐私模式下的 localStorage 异常 */ }

  const readNum = (key, def, min, max) => {
    try {
      const v = Number(localStorage.getItem(key));
      if (Number.isFinite(v) && v > 0) return Math.min(max, Math.max(min, v));
    } catch (e) { /* ignore */ }
    return def;
  };

  // 单条流（video / audio 各算一条）最多缓存/预取多少 MB。
  // 1080P 高码率约 1MB/s，24MB ≈ 20~80 秒；不建议超过 64MB，否则内存和 GC 压力会明显变大。
  const AHEAD_MB = readNum('bili-prefetch-ahead', 24, 2, 64);
  // 所有流合计内存上限（MB）。同时活跃的视频+音频两条流约 2*AHEAD_MB。
  const TOTAL_MB = readNum('bili-prefetch-total', 64, 8, 128);
  const AHEAD = AHEAD_MB * 1024 * 1024;
  const TOTAL_CAP = TOTAL_MB * 1024 * 1024;
  // 单次预取块大小（1MB）。块太大容易和播放器抢带宽，太小请求次数多。
  const CHUNK = 1024 * 1024;
  // 最多同时预取几条流（主视频 + 音频通常占 2 条，留余量防止预览小窗抢占）
  const MAX_ACTIVE = 4;
  // 全局同时进行的预取请求数：1 表示串行预取，尽量不和播放器抢带宽
  const MAX_PARALLEL_PREFETCH = 1;
  // 播放器请求结束后至少等这么久再发预取（毫秒）
  const IDLE_MS = 80;
  // 开始播放后先让播放器稳定跑这么久，再启动预取（毫秒），避免拖慢起播/首屏
  const WARMUP_MS = 1200;

  const DEBUG = (() => {
    try { return localStorage.getItem('bili-prefetch-debug') === '1'; } catch (e) { return false; }
  })();

  // ==================== 基础工具 ====================
  const absUrl = (u) => {
    try { return new URL(String(u), location.href).href; } catch (e) { return String(u); }
  };
  const isM4s = (u) => typeof u === 'string' && /\.m4s(\?|#|$)/.test(u);

  // 解析 "bytes=a-b" / "bytes=a-"，返回 {a, b}（b=-1 表示开放式结尾）
  function parseRange(v) {
    const m = /^bytes\s*=\s*(\d+)\s*-\s*(\d*)$/i.exec(String(v == null ? '' : v).trim());
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] === '' ? -1 : Number(m[2]);
    if (!Number.isSafeInteger(a) || a < 0) return null;
    if (b >= 0 && (!Number.isSafeInteger(b) || b < a)) return null;
    return { a, b };
  }

  // 解析 Content-Range: "bytes a-b/total" 或 "bytes a-b/*"
  function parseContentRange(v) {
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(v == null ? '' : v).trim());
    if (!m) return null;
    return { a: Number(m[1]), b: Number(m[2]), total: m[3] === '*' ? 0 : Number(m[3]) };
  }

  const stat = { hit: 0, miss: 0, bytes: 0, prefetchReq: 0, prefetchFail: 0, evicted: 0 };
  const buckets = new Map(); // absUrl -> bucket
  let totalBytes = 0;
  let bucketSeq = 0;
  let activePrefetches = 0;
  let playStartAt = 0;

  function makeBucket(url) {
    return {
      url,
      chunks: [],      // 按 start 升序、互不重叠的块 {start, end, data: Uint8Array}
      bytes: 0,
      total: 0,        // 完整文件大小，来自真实 206 的 Content-Range
      ctype: '',
      gen: 0,          // 缓存代际，清空/跳转时递增，用于丢弃过期响应
      reqId: 0,        // 预取请求编号，防止旧请求回调误清新请求的 busy
      busy: false,
      dead: false,     // 该 URL 预取失败/被拒绝，不再预取
      fails: 0,
      playerInflight: 0,
      lastPlayerAt: 0,
      lastTouch: 0,
      seq: 0,
      preTimer: 0,
      xhrActive: false, // 是否由主播放器的 XHR 激活过（避免对 fetch 探测请求预取）
      preXhr: null,     // 正在进行的预取 XHR
      preFrom: 0,
      preTo: 0,
      preReqId: 0,
      preAborted: 0,
    };
  }

  function getBucket(url) {
    let b = buckets.get(url);
    if (!b) { b = makeBucket(url); buckets.set(url, b); }
    return b;
  }

  function touch(b) {
    b.lastTouch = Date.now();
    b.seq = ++bucketSeq;
  }

  function abortPrefetch(b) {
    if (!b.preXhr) return;
    b.preAborted = b.preReqId;
    const x = b.preXhr;
    b.preXhr = null;
    try { x.abort(); } catch (e) { /* ignore */ }
  }

  function clearBucket(b) {
    b.gen++;
    b.reqId++;
    b.busy = false;
    abortPrefetch(b);
    b.dead = false;
    b.fails = 0;
    b.total = 0;
    b.chunks = [];
    totalBytes -= b.bytes;
    b.bytes = 0;
    if (totalBytes < 0) totalBytes = 0;
    if (b.preTimer) { clearTimeout(b.preTimer); b.preTimer = 0; }
  }

  function clearAll() {
    for (const b of buckets.values()) {
      totalBytes -= b.bytes;
      b.bytes = 0;
      b.chunks = [];
      b.gen++;
      b.reqId++;
      b.busy = false;
      abortPrefetch(b);
      if (b.preTimer) { clearTimeout(b.preTimer); b.preTimer = 0; }
    }
    buckets.clear();
    totalBytes = 0;
    playStartAt = 0;
  }

  // 把一段新数据写入缓存：只保存尚未覆盖的部分，不整块拷贝旧数据
  function put(b, start, buf, gen) {
    if (gen !== b.gen || b.dead) return false;
    const data = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const len = data.byteLength;
    if (!len) return false;
    const end = start + len;

    // 与现有缓存相距太远，说明用户已经跳到别的位置：丢弃旧窗口
    if (b.chunks.length) {
      const minStart = b.chunks[0].start;
      const maxEnd = b.chunks[b.chunks.length - 1].end;
      if (start > maxEnd + AHEAD || end < minStart - AHEAD) clearBucket(b);
    }

    // 计算 [start, end) 中尚未被覆盖的子区间
    const parts = [];
    let pos = start;
    for (let i = 0; i < b.chunks.length; i++) {
      const c = b.chunks[i];
      if (c.end <= pos) continue;
      if (c.start >= end) break;
      if (c.start > pos) parts.push([pos, Math.min(c.start, end)]);
      if (c.end > pos) pos = c.end;
      if (pos >= end) break;
    }
    if (pos < end) parts.push([pos, end]);
    if (!parts.length) return false;

    for (const [p1, p2] of parts) {
      const off = p1 - start;
      const n = p2 - p1;
      // 完整数据直接复用底层 ArrayBuffer，避免一次无谓拷贝；被裁剪过的部分才复制
      const view = (off === 0 && n === len) ? data : data.slice(off, off + n);
      // 找到插入位置（保持按 start 升序）
      let idx = b.chunks.length;
      for (let i = 0; i < b.chunks.length; i++) {
        if (b.chunks[i].start > p1) { idx = i; break; }
      }
      b.chunks.splice(idx, 0, { start: p1, end: p2, data: view });
      b.bytes += n;
      totalBytes += n;
    }
    trimBucket(b);
    trimGlobal();
    return true;
  }

  // 单条流只保留最新的 AHEAD 字节（从最旧的前端丢弃）
  function trimBucket(b) {
    while (b.bytes > AHEAD && b.chunks.length) {
      const c = b.chunks[0];
      const excess = b.bytes - AHEAD;
      const cLen = c.end - c.start;
      if (cLen <= excess) {
        b.chunks.shift();
        b.bytes -= cLen;
        totalBytes -= cLen;
        stat.evicted += cLen;
      } else {
        c.data = c.data.subarray(excess);
        c.start += excess;
        b.bytes -= excess;
        totalBytes -= excess;
        stat.evicted += excess;
      }
    }
  }

  // 全局内存上限：从最久未使用的流的前端丢块
  function trimGlobal() {
    let guard = 0;
    while (totalBytes > TOTAL_CAP && guard++ < 1000) {
      let victim = null;
      for (const b of buckets.values()) {
        if (!b.bytes) continue;
        if (!victim || b.lastTouch < victim.lastTouch) victim = b;
      }
      if (!victim) break;
      const c = victim.chunks[0];
      if (!c) { victim.bytes = 0; continue; }
      const cLen = c.end - c.start;
      victim.chunks.shift();
      victim.bytes -= cLen;
      totalBytes -= cLen;
      stat.evicted += cLen;
    }
  }

  // 读取 [a, b]（闭区间）；有任何缺口返回 null
  function read(b, a, bEnd) {
    const len = bEnd - a + 1;
    if (len <= 0) return null;
    let pos = a;
    const parts = [];
    for (let i = 0; i < b.chunks.length; i++) {
      const c = b.chunks[i];
      if (c.end <= pos) continue;
      if (c.start > pos) return null;
      const from = Math.max(pos, c.start);
      const to = Math.min(bEnd + 1, c.end);
      if (to > from) {
        parts.push([c.data, from - c.start, to - from]);
        pos = to;
      }
      if (pos > bEnd) break;
    }
    if (pos <= bEnd) return null;
    const out = new Uint8Array(len);
    let o = 0;
    for (const [d, s, n] of parts) {
      out.set(d.subarray(s, s + n), o);
      o += n;
    }
    return out;
  }

  // ==================== 预取调度 ====================
  function isPlaying() {
    if (document.visibilityState === 'hidden') return false;
    if (document.readyState === 'loading') return false;
    try {
      const c = navigator.connection;
      if (c && (c.saveData || /(^|-)(2g|slow-2g)$/.test(c.effectiveType || ''))) return false;
    } catch (e) { /* ignore */ }
    const vs = document.querySelectorAll('video');
    for (let i = 0; i < vs.length; i++) {
      const v = vs[i];
      if (!v.paused && !v.ended && v.readyState >= 2 && v.videoWidth > 0) return true;
    }
    return false;
  }

  function isActiveBucket(b) {
    // 只预取最近 15 秒内被主播放器请求过、且最活跃的几条流
    const now = Date.now();
    let count = 0;
    for (const x of buckets.values()) {
      if (x.lastPlayerAt > now - 15000) {
        if (x === b) return count < MAX_ACTIVE;
        count++;
      }
    }
    return false;
  }

  function schedulePump(b, delay) {
    if (b.preTimer) return;
    b.preTimer = setTimeout(function () {
      b.preTimer = 0;
      pump(b);
    }, delay == null ? 250 : delay);
  }

  function pump(b) {
    if (b.dead || b.busy) return;
    if (!b.chunks.length) return;
    if (!isPlaying()) return; // 暂停/切后台时停止，播放事件会再次唤醒
    const now = Date.now();
    if (!playStartAt) playStartAt = now;
    if (now - playStartAt < WARMUP_MS) { schedulePump(b, 400); return; }
    if (b.playerInflight > 0) { schedulePump(b, 120); return; }
    if (now - b.lastPlayerAt < IDLE_MS) { schedulePump(b, 120); return; }
    if (!isActiveBucket(b)) return;

    const maxEnd = b.chunks[b.chunks.length - 1].end;
    if (b.total > 0 && maxEnd >= b.total) return;
    if (b.bytes >= AHEAD) return;
    if (activePrefetches >= MAX_PARALLEL_PREFETCH) { schedulePump(b, 400); return; }

    let to = maxEnd + CHUNK - 1;
    if (b.total > 0) to = Math.min(to, b.total - 1);
    if (to < maxEnd) return;

    const gen = b.gen;
    const reqId = ++b.reqId;
    b.busy = true;
    activePrefetches++;
    stat.prefetchReq++;

    const x = new XMLHttpRequest();
    x.__bpInternal = true; // 内部请求不再进入命中/缓存逻辑
    x.open('GET', b.url, true);
    x.responseType = 'arraybuffer';
    x.setRequestHeader('Range', 'bytes=' + maxEnd + '-' + to);
    b.preXhr = x;
    b.preFrom = maxEnd;
    b.preTo = to;
    b.preReqId = reqId;
    b.preAborted = 0;

    x.onloadend = function () {
      activePrefetches = Math.max(0, activePrefetches - 1);
      if (b.preXhr === x) b.preXhr = null;
      // 播放器抢先请求了同一段，主动取消预取，避免重复下载
      if (b.preAborted === reqId) { b.busy = false; schedulePump(b, 200); return; }
      if (reqId !== b.reqId) return; // 已被清空/重置
      b.busy = false;
      if (gen !== b.gen || b.dead) return;

      if (x.status === 206 && x.response && x.response.byteLength) {
        let cr = null;
        try { cr = parseContentRange(x.getResponseHeader('content-range')); } catch (e) { /* ignore */ }
        try {
          const ct = x.getResponseHeader('content-type');
          if (ct) b.ctype = ct;
        } catch (e) { /* ignore */ }
        if (cr) {
          if (cr.total > 0) b.total = cr.total;
          // 服务器返回的起点必须和请求一致，否则放弃，避免死循环
          if (cr.a !== maxEnd) { b.dead = true; return; }
        }
        stat.bytes += x.response.byteLength;
        if (put(b, maxEnd, x.response, gen)) {
          if (DEBUG) console.log('[预取] +' + Math.round(x.response.byteLength / 1024) + 'KB ' + b.url.split('/').pop());
          schedulePump(b, 120);
        }
      } else if (x.status === 0) {
        // 网络错误/被取消：最多重试一次
        stat.prefetchFail++;
        if (++b.fails >= 2) b.dead = true;
        else schedulePump(b, 2000);
      } else {
        // 200（不支持 Range）/403/404/416 等：不再预取该 URL
        stat.prefetchFail++;
        b.dead = true;
      }
    };
    x.send();
  }

  function wakeAll() {
    if (!playStartAt && isPlaying()) playStartAt = Date.now();
    const now = Date.now();
    for (const b of buckets.values()) {
      if (b.chunks.length && b.lastPlayerAt > now - 30000) schedulePump(b, 200);
    }
  }

  // ==================== XHR 命中伪造 ====================
  function trySpoofXhr(xhr, st, data, b) {
    const total = b.total > 0 ? b.total : st.b + 1;
    const ctype = b.ctype || 'video/mp4';
    const len = data.byteLength;
    const headers = {
      'content-type': ctype,
      'content-length': String(len),
      'content-range': 'bytes ' + st.a + '-' + st.b + '/' + total,
      'accept-ranges': 'bytes',
    };
    const payload = xhr.responseType === 'blob' ? new Blob([data], { type: ctype }) : data.buffer;
    let rs = 2;
    let cancelled = false;
    try {
      Object.defineProperties(xhr, {
        readyState: { get: function () { return rs; }, configurable: true },
        status: { value: 206, configurable: true },
        statusText: { value: 'Partial Content', configurable: true },
        response: { value: payload, configurable: true },
        responseURL: { value: st.url, configurable: true },
      });
    } catch (e) {
      return false;
    }
    xhr.getResponseHeader = function (k) {
      const n = String(k).toLowerCase();
      return Object.prototype.hasOwnProperty.call(headers, n) ? headers[n] : null;
    };
    xhr.getAllResponseHeaders = function () {
      return Object.keys(headers).map(function (k) { return k + ': ' + headers[k]; }).join('\r\n') + '\r\n';
    };
    xhr.abort = function () { cancelled = true; };

    setTimeout(function () {
      if (cancelled) return;
      try {
        // 先给 dash.js 一个 readyState=2（它会在 onreadystatechange 里读响应头做统计）
        xhr.dispatchEvent(new Event('readystatechange'));
        rs = 4;
        xhr.dispatchEvent(new Event('readystatechange'));
        xhr.dispatchEvent(new ProgressEvent('progress', { lengthComputable: true, loaded: len, total: len }));
        xhr.dispatchEvent(new ProgressEvent('load', { lengthComputable: true, loaded: len, total: len }));
        xhr.dispatchEvent(new ProgressEvent('loadend', { lengthComputable: true, loaded: len, total: len }));
      } catch (e) { /* 忽略页面监听器抛出的异常 */ }
    }, 0);
    return true;
  }

  const X = XMLHttpRequest.prototype;
  const oOpen = X.open;
  const oHdr = X.setRequestHeader;
  const oSend = X.send;

  X.open = function (method, url) {
    if (this.__bpInternal) return oOpen.apply(this, arguments);
    let st = null;
    try {
      const isAsync = arguments.length < 3 || arguments[2] !== false;
      const u = typeof url === 'string' ? url : (url && url.href) || '';
      if (isAsync && isM4s(u) && String(method).toUpperCase() === 'GET') st = { url: absUrl(u), a: -1, b: -1 };
    } catch (e) { st = null; }
    this.__bp = st;
    return oOpen.apply(this, arguments);
  };

  X.setRequestHeader = function (k, v) {
    const st = this.__bp;
    if (st && String(k).toLowerCase() === 'range') {
      const r = parseRange(v);
      if (r) { st.a = r.a; st.b = r.b; }
    }
    return oHdr.apply(this, arguments);
  };

  X.send = function () {
    const st = this.__bp;
    if (!st || this.__bpInternal || st.a < 0) return oSend.apply(this, arguments);
    if (this.responseType !== 'arraybuffer') return oSend.apply(this, arguments);

    const b = getBucket(st.url);
    touch(b);
    b.xhrActive = true;

    // 开放式 Range（bytes=a-）：知道文件大小时补齐，否则不处理
    if (st.b < 0) {
      if (b.total > 0) st.b = b.total - 1;
      else return oSend.apply(this, arguments);
    }

    // 播放器要的这段正好在预取中：取消预取，避免同一段下载两次
    if (b.preXhr && b.preFrom <= st.b && b.preTo >= st.a) {
      b.preAborted = b.preReqId;
      const px = b.preXhr;
      b.preXhr = null;
      try { px.abort(); } catch (e) { /* ignore */ }
    }

    const hit = read(b, st.a, st.b);
    if (hit && trySpoofXhr(this, st, hit, b)) {
      stat.hit++;
      b.lastPlayerAt = Date.now();
      if (DEBUG) console.log('[命中] ' + Math.round(hit.byteLength / 1024) + 'KB ' + st.url.split('/').pop());
      schedulePump(b, 300);
      return;
    }

    // 未命中：真实请求，成功后写入缓存
    stat.miss++;
    b.playerInflight++;
    b.lastPlayerAt = Date.now();
    const gen = b.gen;
    const self = this;
    const onEnd = function () {
      b.playerInflight = Math.max(0, b.playerInflight - 1);
      b.lastPlayerAt = Date.now();
      if (gen !== b.gen) return;
      if (self.status === 206 && self.response && self.response.byteLength) {
        let cr = null;
        try { cr = parseContentRange(self.getResponseHeader('content-range')); } catch (e) { /* ignore */ }
        try {
          const ct = self.getResponseHeader('content-type');
          if (ct) b.ctype = ct;
        } catch (e) { /* ignore */ }
        if (cr && cr.total > 0) b.total = cr.total;
        // 只有响应起点与请求一致时才按请求起点缓存
        if (!cr || cr.a === st.a) {
          if (put(b, st.a, self.response, gen)) schedulePump(b, IDLE_MS + 50);
        }
      } else if (self.status === 0) {
        // 被取消/网络错误，不预取
      } else {
        schedulePump(b, IDLE_MS + 50);
      }
    };
    self.addEventListener('loadend', onEnd, { once: true });
    return oSend.apply(this, arguments);
  };

  // ==================== fetch 兼容（当前播放器部分探测/回退路径会用 fetch） ====================
  if (typeof window.fetch === 'function' && typeof Response === 'function') {
    const oFetch = window.fetch;
    window.fetch = function (input, init) {
      try {
        const isReq = typeof Request !== 'undefined' && input instanceof Request;
        const rawUrl = isReq ? input.url : String(input);
        if (!isM4s(rawUrl)) return oFetch.apply(this, arguments);

        let rangeVal = '';
        if (init && init.headers) rangeVal = new Headers(init.headers).get('range') || '';
        if (!rangeVal && isReq) rangeVal = input.headers.get('range') || '';
        if (!rangeVal) return oFetch.apply(this, arguments);
        const r = parseRange(rangeVal);
        if (!r) return oFetch.apply(this, arguments);

        const url = absUrl(rawUrl);
        const b = getBucket(url);
        touch(b);
        if (r.b < 0) {
          if (b.total > 0) r.b = b.total - 1;
          else return oFetch.apply(this, arguments);
        }

        const hit = read(b, r.a, r.b);
        if (hit) {
          stat.hit++;
          b.lastPlayerAt = Date.now();
          if (b.xhrActive) schedulePump(b, 300);
          const total = b.total > 0 ? b.total : r.b + 1;
          const res = new Response(hit, {
            status: 206,
            statusText: 'Partial Content',
            headers: {
              'content-type': b.ctype || 'video/mp4',
              'content-length': String(hit.byteLength),
              'content-range': 'bytes ' + r.a + '-' + r.b + '/' + total,
              'accept-ranges': 'bytes',
            },
          });
          try { Object.defineProperty(res, 'url', { value: url }); } catch (e) { /* ignore */ }
          return Promise.resolve(res);
        }

        stat.miss++;
        const gen = b.gen;
        const self = this;
        const args = arguments;
        return oFetch.apply(self, args).then(function (res) {
          try {
            if (res && res.status === 206 && gen === b.gen) {
              const cr = parseContentRange(res.headers.get('content-range'));
              const ct = res.headers.get('content-type');
              const cl = Number(res.headers.get('content-length') || 0);
              if (ct) b.ctype = ct;
              if (cr && cr.total > 0) b.total = cr.total;
              // 只缓存合理大小、且范围匹配的响应（fetch 探测块很小，不影响）
              if ((!cr || cr.a === r.a) && cl > 0 && cl <= 8 * 1024 * 1024) {
                res.clone().arrayBuffer().then(function (buf) {
                  if (gen !== b.gen || buf.byteLength !== cl) return;
                  if (put(b, r.a, buf, gen) && b.xhrActive) schedulePump(b, IDLE_MS + 50);
                }).catch(function () { /* 页面取消读取时忽略 */ });
              }
            }
          } catch (e) { /* ignore */ }
          return res;
        });
      } catch (e) {
        return oFetch.apply(this, arguments);
      }
    };
  }

  // ==================== 生命周期：播放事件唤醒、SPA 切换清空、页面隐藏停止 ====================
  document.addEventListener('play', wakeAll, true);
  document.addEventListener('playing', wakeAll, true);
  document.addEventListener('seeked', wakeAll, true);
  document.addEventListener('pause', function () { playStartAt = 0; }, true);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) wakeAll(); });
  window.addEventListener('pagehide', clearAll);

  let lastPath = location.pathname;
  function checkNav() {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    // 延迟清空，避开跳转瞬间仍在进行的旧请求
    setTimeout(clearAll, 500);
  }
  try {
    for (const m of ['pushState', 'replaceState']) {
      const orig = history[m];
      if (typeof orig !== 'function') continue;
      history[m] = function () {
        const ret = orig.apply(this, arguments);
        setTimeout(checkNav, 0);
        return ret;
      };
    }
  } catch (e) { /* ignore */ }
  window.addEventListener('popstate', function () { setTimeout(checkNav, 0); });

  if (DEBUG) {
    console.info('[B站预取缓存] v2 已启用 AHEAD=' + AHEAD_MB + 'MB TOTAL=' + TOTAL_MB + 'MB CHUNK=' + (CHUNK / 1048576) + 'MB');
    window.__biliPrefetchStat = stat;
    window.__biliPrefetchBuckets = buckets;
  }
})();
