// ==UserScript==
// @name         E-Hentai 画廊下载器
// @namespace    https://local/ehdl
// @updateURL    https://raw.githubusercontent.com/GX6zm/ehentai-read/main/ehentai-downloader.user.js
// @downloadURL  https://raw.githubusercontent.com/GX6zm/ehentai-read/main/ehentai-downloader.user.js
// @homepageURL  https://github.com/GX6zm/ehentai-read
// @version      1.6.0
// @description  在 E-Hentai / ExHentai 一键打包下载画廊原图：多画廊队列、断点续传、失败重试、限速保护、逐图存文件夹
// @author       local
// @match        https://e-hentai.org/*
// @match        https://exhentai.org/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* =========================================================================
   * 0. 自定义异常
   * ====================================================================== */
  class StopError extends Error {
    /** kind: 'abort' | 'limit' | 'ban' | 'throttle' | 'fatal' */
    constructor(kind, message) {
      super(message);
      this.name = 'StopError';
      this.kind = kind;
    }
  }

  /* =========================================================================
   * 1. 基础工具
   * ====================================================================== */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ORIGIN = location.origin;
  const STORE_PREFIX = 'ehdl.v1.';
  // 缓存里的原图地址格式变了就作废（1.0.0 存的是只按 URL 命名的老列表，混着登录页地址）
  const STATE_VER = 2;

  const store = {
    get(key, def) {
      try {
        const v = GM_getValue(STORE_PREFIX + key);
        return v === undefined || v === null ? def : v;
      } catch (e) {
        return def;
      }
    },
    set(key, val) {
      try { GM_setValue(STORE_PREFIX + key, val); } catch (e) { /* ignore */ }
    },
    del(key) {
      try { GM_deleteValue(STORE_PREFIX + key); } catch (e) { /* ignore */ }
    },
  };

  const settings = Object.assign(
    {
      mode: 'zip',        // 'zip' | 'folder'
      concurrency: 6,     // 同时进行的请求数（解析图片页 + 下载图片共用这个数）
      gap: 250,           // 相邻请求的最小间隔（毫秒）；越小越快，越小也越容易被限流
      infoFile: true,     // 是否附带 info.txt
      rescan: false,      // 恢复任务时是否重新扫描画廊页
      maxFavPages: 20,    // 抓取收藏夹最多翻多少页
      autoStart: true,    // 加入队列后自动开跑
      webpToJpg: true,    // 只能拿到 webp/avif 时，转成 jpg 存盘（Windows 照片查看器默认不认 webp）
    },
    store.get('settings', {}) || {}
  );

  const saveSettings = () => store.set('settings', settings);

  const isEx = () => /(^|\.)exhentai\.org$/.test(location.hostname);

  function sanitize(name, maxLen = 80) {
    let s = String(name || '')
      .replace(/[\u0000-\u001f]/g, '')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/, '');
    if (!s) s = 'gallery';
    if (s.length > maxLen) s = s.slice(0, maxLen).trim();
    return s;
  }

  const padNum = (n, w) => String(n).padStart(w, '0');

  function extFromUrl(url) {
    try {
      const path = new URL(url, ORIGIN).pathname;
      const m = path.match(/\.([a-z0-9]{2,5})$/i);
      if (m) return m[1].toLowerCase();
    } catch (e) { /* ignore */ }
    return 'jpg';
  }

  function fmtBytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
  }

  function fmtDuration(ms) {
    if (!isFinite(ms) || ms <= 0) return '--:--';
    const s = Math.round(ms / 1000);
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m >= 60) return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
    return `${m}:${String(r).padStart(2, '0')}`;
  }

  /* =========================================================================
   * 2. CRC32 + ZIP 写入器（STORE 方式，JPEG 本身不可再压，省 CPU）
   * ====================================================================== */
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[i] = c >>> 0;
    }
    return t;
  })();

  /**
   * CRC32。接受 Uint8Array / ArrayBuffer / 任何 ArrayBufferView——
   * 早期版本把 ArrayBuffer 直接传进来，`buf.length` 是 undefined，循环一次都不跑，
   * 结果写进 ZIP 的 CRC 恒为 0（数据是好的，但 WinRAR/7-Zip 校验时会报"CRC 错误"甚至拒绝解压）。
   */
  function crc32(buf) {
    const bytes = toBytes(buf);
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function dosDateTime(d) {
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time, date };
  }

  const textEncoder = new TextEncoder();

  class ZipWriter {
    /** @param {(bytes: Uint8Array) => void | Promise<void>} writeChunk */
    constructor(writeChunk) {
      this.writeChunk = writeChunk;
      this.offset = 0;
      this.entries = [];
    }

    async _put(bytes) {
      await this.writeChunk(bytes);
      this.offset += bytes.byteLength;
    }

    async add(name, data) {
      // 统一成 Uint8Array：调用方可能给 ArrayBuffer（webp → jpg 的产物），
      // 直接算 CRC 会得到 0（arraybuffer 没有 length），ZIP 会被解压工具判为损坏。
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      const nameBytes = textEncoder.encode(name);
      const crc = crc32(bytes);
      const { time, date } = dosDateTime(new Date());
      const head = new Uint8Array(30 + nameBytes.length);
      const dv = new DataView(head.buffer);
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true);      // version needed
      dv.setUint16(6, 0x0800, true);  // UTF-8 文件名
      dv.setUint16(8, 0, true);       // method = store
      dv.setUint16(10, time, true);
      dv.setUint16(12, date, true);
      dv.setUint32(14, crc, true);
      dv.setUint32(18, bytes.byteLength, true);
      dv.setUint32(22, bytes.byteLength, true);
      dv.setUint16(26, nameBytes.length, true);
      dv.setUint16(28, 0, true);
      head.set(nameBytes, 30);

      const localOffset = this.offset;
      await this._put(head);
      await this._put(bytes);
      this.entries.push({ nameBytes, crc, size: bytes.byteLength, time, date, localOffset });
    }

    async finish() {
      if (this.entries.length > 0xffff) {
        throw new Error('文件数超过 65535，请改用「逐图存文件夹」模式');
      }
      const cdStart = this.offset;
      for (const e of this.entries) {
        const rec = new Uint8Array(46 + e.nameBytes.length);
        const dv = new DataView(rec.buffer);
        dv.setUint32(0, 0x02014b50, true);
        dv.setUint16(4, 20, true);
        dv.setUint16(6, 20, true);
        dv.setUint16(8, 0x0800, true);
        dv.setUint16(10, 0, true);
        dv.setUint16(12, e.time, true);
        dv.setUint16(14, e.date, true);
        dv.setUint32(16, e.crc, true);
        dv.setUint32(20, e.size, true);
        dv.setUint32(24, e.size, true);
        dv.setUint16(28, e.nameBytes.length, true);
        dv.setUint16(30, 0, true);
        dv.setUint16(32, 0, true);
        dv.setUint16(34, 0, true);
        dv.setUint16(36, 0, true);
        dv.setUint32(38, 0, true);
        dv.setUint32(42, e.localOffset, true);
        rec.set(e.nameBytes, 46);
        await this._put(rec);
      }
      const cdSize = this.offset - cdStart;
      const eocd = new Uint8Array(22);
      const dv = new DataView(eocd.buffer);
      dv.setUint32(0, 0x06054b50, true);
      dv.setUint16(4, 0, true);
      dv.setUint16(6, 0, true);
      dv.setUint16(8, this.entries.length, true);
      dv.setUint16(10, this.entries.length, true);
      dv.setUint32(12, cdSize, true);
      dv.setUint32(16, cdStart, true);
      dv.setUint16(20, 0, true);
      await this._put(eocd);
    }
  }

  /* =========================================================================
   * 3. 输出目标（Sink）
   * ====================================================================== */
  const ZIP_SOFT_LIMIT = 1.6 * 1024 * 1024 * 1024; // 内存打包的软上限

  class MemoryZipSink {
    constructor() {
      this.parts = [];
      this.total = 0;
      this.zip = new ZipWriter((bytes) => {
        this.parts.push(bytes);
        this.total += bytes.byteLength;
        if (this.total > ZIP_SOFT_LIMIT) {
          throw new StopError('fatal', '内容超过 1.6GB，内存打包会失败，请切换到「逐图存文件夹」模式');
        }
      });
      this.names = new Set();
    }
    exists(name) { return this.names.has(name); }
    async add(name, data) {
      await this.zip.add(name, data);
      this.names.add(name);
    }
    async finalize() {
      await this.zip.finish();
      const blob = new Blob(this.parts, { type: 'application/zip' });
      this.parts.length = 0;
      return blob;
    }
    get size() { return this.total; }
  }

  class FolderSink {
    constructor(dir) { this.dir = dir; this.total = 0; }
    async exists(name) {
      try { await this.dir.getFileHandle(name); return true; } catch (e) { return false; }
    }
    async add(name, data) {
      const fh = await this.dir.getFileHandle(name, { create: true });
      const w = await fh.createWritable();
      await w.write(data);
      await w.close();
      this.total += data.byteLength;
    }
    async finalize() { return null; }
    get size() { return this.total; }
  }

  /* =========================================================================
   * 4. 网络层：限速器 + GM_xmlhttpRequest 封装 + 重试
   * ====================================================================== */
  class Limiter {
    constructor(maxConcurrent, minGap) {
      this.max = Math.max(1, maxConcurrent);
      this.gap = Math.max(0, minGap);
      this.active = 0;
      this.last = 0;
      this.queue = [];
      this.timer = null;
    }
    setRate(maxConcurrent, minGap) {
      this.max = Math.max(1, maxConcurrent);
      this.gap = Math.max(0, minGap);
      this._pump();
    }
    run(fn) {
      return new Promise((resolve, reject) => {
        this.queue.push({ fn, resolve, reject });
        this._pump();
      });
    }
    _pump() {
      if (this.timer) return;
      while (this.active < this.max && this.queue.length > 0) {
        const wait = this.last + this.gap - Date.now();
        if (wait > 0) {
          this.timer = setTimeout(() => { this.timer = null; this._pump(); }, wait);
          return;
        }
        const job = this.queue.shift();
        this.active++;
        this.last = Date.now();
        Promise.resolve()
          .then(job.fn)
          .then(job.resolve, job.reject)
          .finally(() => { this.active--; this._pump(); });
      }
    }
  }

  const limiter = new Limiter(settings.concurrency, settings.gap);

  /** 被限流时自动降速：并发减半、间隔至少翻倍（用户可在设置里改回） */
  function softenRate() {
    const conc = Math.max(2, Math.floor(settings.concurrency / 2));
    const gap = Math.min(1500, Math.max(settings.gap * 2, 400));
    if (conc !== settings.concurrency || gap !== settings.gap) {
      settings.concurrency = conc;
      settings.gap = gap;
      limiter.setRate(conc, gap);
      saveSettings();
      ui.log(`已自动降速：并发 ${conc}，间隔 ${gap}ms（可在设置里改回）`, 'warn');
    }
  }

  function sameOrigin(url) {
    try {
      return new URL(url, location.href).origin === location.origin;
    } catch (e) {
      return false;
    }
  }

  function gmXhrRequest(url, { binary = false, timeout = 90000 } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
      try {
        GM_xmlhttpRequest({
          method: 'GET',
          url,
          timeout,
          responseType: binary ? 'arraybuffer' : 'text',
          onload: (r) => done(resolve, r),
          onerror: (e) => done(reject, new Error(`网络错误: ${(e && e.error) || '未知'}`)),
          ontimeout: () => done(reject, new Error('请求超时')),
          onabort: () => done(reject, new Error('请求被中止')),
        });
      } catch (e) {
        done(reject, e);
      }
    });
  }

  /**
   * 发一个 GET。
   * 同源（e-hentai.org 的页面、/fullimg/）走页面 fetch：登录 cookie 一定带上；
   * 若同源 /fullimg/ 经 302 跳转到跨域 hath 节点触发 CORS 失败，立刻回退 GM_xmlhttpRequest。
   * 跨域（*.hath.network 图床）直接走 GM_xmlhttpRequest 绕 CORS。
   */
  function gmRequest(url, { binary = false, timeout = 90000 } = {}) {
    if (sameOrigin(url) && typeof fetch === 'function') {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), timeout) : null;
      return fetch(url, { credentials: 'include', signal: ctrl ? ctrl.signal : undefined })
        .then(async (res) => {
          const buf = await res.arrayBuffer();
          return binary
            ? { status: res.status, response: buf }
            : { status: res.status, responseText: new TextDecoder('utf-8').decode(buf) };
        })
        .catch((err) => {
          if (err && err.name !== 'AbortError' && typeof GM_xmlhttpRequest === 'function') {
            return gmXhrRequest(url, { binary, timeout });
          }
          throw err;
        })
        .finally(() => { if (timer) clearTimeout(timer); });
    }
    return gmXhrRequest(url, { binary, timeout });
  }

  const BAN_PATTERNS = [
    /You have reached the image viewing limit/i,
    /You are currently at your image viewing limit/i,
    /image viewing limit/i,
  ];
  const HARD_BAN_PATTERNS = [
    /temporarily banned/i,
    /temporarily blocked/i,
    /Your IP address has been/i,
  ];
  const THROTTLE_PATTERNS = [
    /request rate is too high/i,
    /hit the server too fast/i,
    /Too many requests/i,
  ];

  function inspectHtml(html, url) {
    if (!html) return;
    for (const re of HARD_BAN_PATTERNS) {
      if (re.test(html)) throw new StopError('ban', `IP 被临时封禁（${url}），请等待一段时间再试`);
    }
    for (const re of BAN_PATTERNS) {
      if (re.test(html)) throw new StopError('limit', '已达 E-Hentai 每日浏览上限，请明天再试或放慢速度');
    }
    for (const re of THROTTLE_PATTERNS) {
      if (re.test(html)) throw new StopError('throttle', '请求过快被限流，正在退避');
    }
  }

  /** 带重试的文本请求 */
  async function fetchText(url, { retries = 3, label = '页面' } = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const r = await limiter.run(() => gmRequest(url, { binary: false }));
        if (r.status >= 200 && r.status < 300) {
          const html = r.responseText || '';
          inspectHtml(html, url);
          return html;
        }
        if (r.status === 502 || r.status === 503 || r.status === 509 || r.status === 429) {
          lastErr = new Error(`HTTP ${r.status}`);
          await sleep(4000 * (attempt + 1));
          continue;
        }
        if (r.status === 404 || r.status === 410) {
          throw new StopError('fatal', `${label}不存在（HTTP ${r.status}）：${url}`);
        }
        lastErr = new Error(`HTTP ${r.status}：${url}`);
      } catch (e) {
        if (e instanceof StopError) throw e;
        lastErr = e;
      }
      await sleep(800 * Math.pow(2, attempt));
    }
    throw lastErr || new Error(`请求失败：${url}`);
  }

  /** 带重试的二进制请求 */
  async function fetchBinary(url, { retries = 3 } = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const r = await limiter.run(() => gmRequest(url, { binary: true }));
        if (r.status >= 200 && r.status < 300) {
          const buf = r.response;
          if (!(buf instanceof ArrayBuffer)) throw new Error('返回的不是二进制数据');
          if (buf.byteLength === 0) throw new Error('返回内容为空');
          return new Uint8Array(buf);
        }
        if (r.status === 502 || r.status === 503 || r.status === 509 || r.status === 429) {
          lastErr = new Error(`HTTP ${r.status}`);
          await sleep(4000 * (attempt + 1));
          continue;
        }
        lastErr = new Error(`HTTP ${r.status}`);
      } catch (e) {
        if (e instanceof StopError) throw e;
        lastErr = e;
      }
      await sleep(700 * Math.pow(2, attempt));
    }
    throw lastErr || new Error('下载失败');
  }

  /* =========================================================================
   * 5. 解析
   * ====================================================================== */
  function parseGalleryUrl(url) {
    const m = String(url).match(/\/g\/(\d+)\/([0-9a-z]+)/i);
    if (!m) return null;
    return { gid: m[1], token: m[2], base: `${ORIGIN}/g/${m[1]}/${m[2]}/` };
  }

  function parseGalleryMeta(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const titleEl = doc.querySelector('#gn');
    const title = (titleEl ? titleEl.textContent : doc.title || '').trim().replace(/\s*-\s*E-?Hentai.*$/i, '');
    const rows = {};
    doc.querySelectorAll('#gdd tr').forEach((tr) => {
      const k = (tr.children[0] ? tr.children[0].textContent : '').trim().replace(/:$/, '');
      const v = (tr.children[1] ? tr.children[1].textContent : '').trim();
      if (k) rows[k] = v;
    });
    const tags = [];
    // 标签的 DOM 是「命名空间链接 + 标签名链接」两个 <a> 拼在一个 <td> 里
    // （如 <a class="gt">female:</a><a class="gtl">chies mother</a>），必须按单元格取全文
    const tagCells = doc.querySelectorAll('#taglist td');
    if (tagCells.length) {
      tagCells.forEach((td) => {
        const t = (td.textContent || '').replace(/\s+/g, ' ').trim();
        if (t && t !== '+' && !/^\+$/.test(t)) tags.push(t);
      });
    } else {
      doc.querySelectorAll('#taglist a').forEach((a) => {
        const t = a.textContent.trim();
        if (t && t !== '+' && !/^\+$/.test(t)) tags.push(t);
      });
    }
    const length = parseInt(rows['Length'] || '0', 10) || 0;
    return { title, rows, tags, length };
  }

  function parseThumbLinks(html, baseUrl) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const out = [];
    const seen = new Set();
    // 正常布局：缩略图都在 #gdt 里；#gdt 缺失时退化为全页扫描（用 gid-页码 形态过滤）
    const scope = doc.querySelector('#gdt') || doc.body || doc;
    scope.querySelectorAll('a[href]').forEach((a) => {
      const href = a.getAttribute('href') || '';
      if (!/\/s\/[0-9a-z]{6,}\/\d+-\d+/i.test(href)) return;
      let abs;
      try { abs = new URL(href, baseUrl).href; } catch (e) { return; }
      if (seen.has(abs)) return;
      seen.add(abs);
      out.push(abs);
    });
    return out;
  }

  function absUrl(u) {
    if (!u) return '';
    if (u.startsWith('//')) return location.protocol + u;
    if (/^https?:/i.test(u)) return u;
    try { return new URL(u, ORIGIN).href; } catch (e) { return ''; }
  }

  /** 日志里用的短地址：主机 + 路径前 28 字 */
  function shortUrl(u) {
    try {
      const x = new URL(u);
      return `${x.hostname}${x.pathname.slice(0, 28) || ''}`;
    } catch (e) {
      return String(u).slice(0, 40);
    }
  }

  /**
   * 从图片详情页取出原图地址。真实页面结构（2026-10 实测）：
   *   <a href="https://e-hentai.org/fullimg/<gid>/<page>/<token>/<name>.jpg">Download original 1968 x 2528 664.7 KiB</a>
   *   <img id="img" src="https://<host>.hath.network/h/<hash>-<size>-<w>-<h>-jpg/keystamp=...;fileindex=...;xres=org/<name>.jpg">
   * 注意：#i6 里的第一个 <a> 是 “Show galleries with this image” 搜索链接，绝对不能当原图用。
   * @returns {{src:string, candidates:string[], pageNo:string}}
   */
  function parseImagePage(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const candidates = [];
    const push = (u) => {
      const abs = absUrl(u);
      if (abs && !candidates.includes(abs)) candidates.push(abs);
    };

    // 1) 原图直链（图片被缩放时才出现，指向 fullimg）
    for (const a of doc.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      if (!/\/fullimg\//i.test(href)) continue;
      if (!/^download original/i.test((a.textContent || '').trim())) continue;
      push(href);
    }
    // 2) 页面正在展示的图片：xres=org 时它本身就是原图
    const img = doc.querySelector('#img');
    if (img) push(img.getAttribute('src') || '');
    // 3) 兜底：仍挂到 #i6 上的图片类链接
    const box = doc.querySelector('#i6');
    if (box) {
      for (const a of box.querySelectorAll('a[href]')) {
        const href = a.getAttribute('href') || '';
        if (/\/(fullimg|img)\//i.test(href) || /\.(jpe?g|png|gif|webp|bmp|avif)$/i.test(href.split('?')[0])) push(href);
      }
    }

    const pageNo = (doc.querySelector('#i2') ? doc.querySelector('#i2').textContent : '').trim();
    return { src: candidates[0] || '', candidates, pageNo };
  }

  /**
   * 读文件头，返回真实图片格式（扩展名）：'jpg'|'png'|'gif'|'webp'|'bmp'|'avif'，不是图片返回 ''。
   * 存盘扩展名以它为准，不信任 URL 后缀——E-Hentai 的 /fullimg/xxx.jpg 在没有登录态时
   * 会重定向到 bounce_login.php 返回 HTML，而 hath.network 给的是 webp；
   * 只按 URL 命名就会把 webp 字节存成 001.jpg（Windows 照片查看器打不开）。
   */
  /** 统一成 Uint8Array 视图：调用方可能传 ArrayBuffer（GM 回调、canvas.toBlob 转出来的），也可能传 Uint8Array */
  function toBytes(ab) {
    if (!ab) return new Uint8Array(0);
    if (ab instanceof Uint8Array) return ab;
    if (ab instanceof ArrayBuffer) return new Uint8Array(ab);
    return new Uint8Array(ab.buffer, ab.byteOffset, ab.byteLength);
  }

  function imageKind(ab) {
    const bytes = toBytes(ab);
    if (bytes.length < 12) return '';
    const u = bytes.subarray(0, Math.min(16, bytes.length));
    const at = (i) => u[i] || 0;
    const ascii = (i, n) => String.fromCharCode.apply(null, Array.from(u.subarray(i, i + n)));
    if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'jpg';  // jpeg
    if (at(0) === 0x89 && ascii(1, 3) === 'PNG') return 'png';
    if (ascii(0, 4) === 'GIF8') return 'gif';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'webp';
    if (at(0) === 0x42 && at(1) === 0x4d) return 'bmp';
    if (ascii(4, 4) === 'ftyp' && /^(avif|avis|heic|heix|mif1)/.test(ascii(8, 4))) return 'avif';
    return '';
  }

  /** 用文件头判断拿到的确实是图片，避免把 HTML 错误页当成图片存盘 */
  function sniffImage(ab) {
    return imageKind(ab) !== '';
  }

  /** 响应看起来像 HTML（登录跳转页 / 错误页）时给一句人话提示 */
  function looksLikeHtml(ab) {
    const bytes = toBytes(ab);
    if (!bytes.length) return false;
    const u = bytes.subarray(0, Math.min(64, bytes.length));
    let s = '';
    for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
    return /^\s*</.test(s) && /<!doctype html|<html|bounce_login/i.test(s);
  }

  /**
   * 把 webp/avif 重新编码成 JPEG（浏览器画布，全程本地）。
   * 未登录 E-Hentai 时 /fullimg/ 会跳到登录页，只能退到 hath.network 的重采样 webp；
   * Windows 照片查看器默认没有 WebP 解码器，存成 .webp 一样打不开，所以默认转码。
   */
  async function convertToJpeg(ab, kind) {
    let bmp = null;
    const canvas = document.createElement('canvas');
    try {
      const mime = kind === 'avif' ? 'image/avif' : 'image/webp';
      const blob = new Blob([ab], { type: mime });
      bmp = await createImageBitmap(blob);
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; // webp/avif 可能有透明底，铺白底避免变黑
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bmp, 0, 0);
      const out = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.92));
      if (!out) return null;
      return new Uint8Array(await out.arrayBuffer());
    } catch (e) {
      return null;
    } finally {
      if (bmp && typeof bmp.close === 'function') {
        try { bmp.close(); } catch (_) { /* ignore */ }
      }
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  /* =========================================================================
   * 6. 画廊任务
   * ====================================================================== */
  let ui = null; // 由 buildUI 注入

  class GalleryJob {
    constructor(url) {
      this.url = url;
      const info = parseGalleryUrl(url);
      if (!info) throw new StopError('fatal', '不是有效的画廊链接：' + url);
      this.gid = info.gid;
      this.token = info.token;
      this.base = info.base;
      this.key = 'state.' + this.gid;
      this.paused = false;
      this.aborted = false;
      this.title = '';
      this.total = 0;
      this.doneCount = 0;
      this.failedIds = [];
      this.bytes = 0;
      this.startTime = 0;
      this._kinds = {}; // 本次实际写入的格式统计（诊断用）
      this.state = this._loadState();
    }

    _loadState() {
      const s = store.get(this.key, null);
      if (s && s.ver === STATE_VER && Array.isArray(s.urls) && Array.isArray(s.pageUrls)) {
        if (!Array.isArray(s.done)) s.done = [];
        if (!Array.isArray(s.alt)) s.alt = [];
        return s;
      }
      return { ver: STATE_VER, title: '', pageUrls: [], urls: [], alt: [], done: [], savedAt: 0 };
    }

    _saveState() {
      this.state.ver = STATE_VER;
      this.state.title = this.title || this.state.title;
      this.state.savedAt = Date.now();
      store.set(this.key, this.state);
      pruneStates(this.key);
    }

    async checkpoint() {
      if (this.aborted) throw new StopError('abort', '已停止');
      while (this.paused) {
        await sleep(200);
        if (this.aborted) throw new StopError('abort', '已停止');
      }
    }

    async run() {
      this.startTime = Date.now();
      await this.checkpoint();

      /* --- 阶段 1：扫描画廊页，拿到所有缩略图（图片页）链接 --- */
      let pageUrls = this.state.pageUrls && this.state.pageUrls.length ? this.state.pageUrls : null;
      if (!pageUrls || settings.rescan) {
        ui.progress({ phase: '扫描画廊页' });
        pageUrls = await this._crawlGalleryPages();
        this.state.pageUrls = pageUrls;
        this.state.urls = new Array(pageUrls.length).fill('');
        this._saveState();
      } else {
        // 续传：复用已缓存的页面列表，标题/元数据也一并恢复
        this.title = this.state.title || this.title;
        this.meta = this.meta || this.state.meta || null;
      }
      this.total = pageUrls.length;
      if (this.total === 0) {
        throw new StopError('fatal', '没有找到任何图片，可能是空画廊、内容警告页或需要登录');
      }
      ui.info(`${this.title} · 共 ${this.total} 页`);
      await this.checkpoint();

      /* --- 阶段 2：准备输出目标 + 地址缓存 --- */
      const urls = this.state.urls.length === this.total
        ? this.state.urls.slice()
        : new Array(this.total).fill('');
      const alts = Array.isArray(this.state.alt) && this.state.alt.length === this.total
        ? this.state.alt.slice()
        : new Array(this.total).fill(null);
      this.state.urls = urls;
      this.state.alt = alts;

      const sink = await this._openSink();
      if (!sink) throw new StopError('abort', '未选择保存位置');

      /* --- 阶段 3：流水线 —— 解析出一页的原图直链，立刻下载并写入 ---
       * 旧版是「先把 849 页全部解析完，再开始下载」，两轮完全串行；
       * 现在每个 worker 解析自己那页、就地下载，整体耗时接近单轮。 */
      this.pad = Math.max(3, String(this.total).length);
      const conc = Math.max(1, Math.min(12, settings.concurrency));

      let lastTick = Date.now();
      let lastDone = 0;
      let lastSavedDone = 0;
      let speed = 0;   // 页/秒（算 ETA）
      let lastBytes = 0;
      let bps = 0;     // 字节/秒（显示速度）

      // ZIP 写入是流式的，并发写会把压缩包写坏，所以用 promise 链串行化
      let writeChain = Promise.resolve();
      const writeSerial = (fn) => {
        writeChain = writeChain.then(fn, fn);
        return writeChain;
      };

      let next = 0;
      let abortErr = null;

      const worker = async () => {
        while (!abortErr) {
          await this.checkpoint();
          if (abortErr) return;
          const i = next++;
          if (i >= this.total) return;
          try {
            await this._processPage(i, pageUrls, urls, alts, sink, writeSerial);
          } catch (e) {
            if (!abortErr) abortErr = e;
            return;
          }
          if (this.doneCount - lastSavedDone >= 20) {
            lastSavedDone = this.doneCount;
            this._saveState();
          }
          const now = Date.now();
          const dt = now - lastTick;
          if (dt > 800) {
            speed = ((this.doneCount - lastDone) * 1000) / dt;
            bps = ((this.bytes - lastBytes) * 1000) / dt;
            lastTick = now;
            lastDone = this.doneCount;
            lastBytes = this.bytes;
            const remain = this.total - this.doneCount;
            ui.progress({
              phase: '解析+下载',
              done: this.doneCount,
              total: this.total,
              bytes: this.bytes,
              eta: speed > 0 ? (remain / speed) * 1000 : Infinity,
              size: sink.size,
              bps,
            });
          }
        }
      };

      const nWorkers = Math.max(1, Math.min(conc, this.total));
      await Promise.all(Array.from({ length: nWorkers }, () => worker()));
      await writeChain.catch(() => {});
      if (abortErr) throw abortErr;

      await this.checkpoint();

      const kindTxt = Object.entries(this._kinds || {}).map(([k, n]) => `${k} ×${n}`).join('，');
      if (kindTxt) ui.log(`本次写入格式：${kindTxt}`);

      /* --- 阶段 5：收尾 --- */
      if (settings.infoFile) {
        const meta = this._buildInfoText();
        const infoName = 'info.txt';
        if (!(await sink.exists(infoName))) {
          await sink.add(infoName, textEncoder.encode(meta));
        }
      }

      if (sink instanceof MemoryZipSink) {
        const blob = await sink.finalize();
        const fname = sanitize(this.title || `gallery_${this.gid}`) + '.zip';
        triggerDownload(blob, fname);
        ui.info(`已生成 ${fname}（${fmtBytes(blob.size)}）`);
      } else {
        ui.info(`已保存 ${this.doneCount} 个文件到文件夹`);
      }

      this._saveState();
      if (this.failedIds.length) {
        ui.log(`有 ${this.failedIds.length} 页失败，可再次运行本任务重试`, 'warn');
      }
      return { failed: this.failedIds.length, skipped: 0 };
    }

    async _crawlGalleryPages() {
      const all = [];
      const seen = new Set();
      for (let p = 0; p < 1000; p++) {
        await this.checkpoint();
        const html = await fetchText(`${this.base}?p=${p}`, { label: '画廊页' });
        if (p === 0) {
          if (/Content Warning|This gallery contains/i.test(html) && !/#gd2|id="gdt"/.test(html)) {
            throw new StopError('fatal', '该画廊有内容警告/年龄确认页，请先在浏览器中打开并确认后再试');
          }
          if (/You must be logged in|Sad Panda/i.test(html)) {
            throw new StopError('fatal', '需要登录：请在浏览器登录 E-Hentai/ExHentai 后重试');
          }
          const meta = parseGalleryMeta(html);
          this.title = meta.title || this.title;
          this.meta = meta;
          this.state.meta = { title: meta.title, rows: meta.rows, tags: meta.tags };
        }
        const links = parseThumbLinks(html, this.base);
        if (links.length === 0) break;
        let added = 0;
        for (const l of links) {
          if (seen.has(l)) continue;
          seen.add(l);
          all.push(l);
          added++;
        }
        if (added === 0) break;
        ui.progress({ phase: '扫描画廊页', done: p + 1, total: 0, pages: all.length });
      }
      return all;
    }

    _markFailed(i) {
      if (!this.failedIds.includes(i)) this.failedIds.push(i);
    }

    /**
     * 处理单页：没有缓存直链就先解析这一页 → 下载 → 串行写入 sink。
     * 单页失败只记进 failedIds 不抛出（StopError 例外：停止/限流要中断整轮）。
     */
    async _processPage(i, pageUrls, urls, alts, sink, writeSerial) {
      /* 1. 解析这一页的原图直链（续传时用缓存，不再请求） */
      if (!urls[i]) {
        try {
          const html = await fetchText(pageUrls[i], { label: '图片页' });
          const { candidates } = parseImagePage(html);
          if (!candidates.length) throw new Error('未找到原图链接');
          urls[i] = candidates[0];
          alts[i] = candidates.slice(1);
          this.state.urls = urls;
          this.state.alt = alts;
        } catch (e) {
          if (e instanceof StopError) throw e;
          this._markFailed(i);
          ui.log(`解析第 ${i + 1} 页失败：${e.message}`, 'err');
          return;
        }
      }

      /* 2. 文件夹模式：已存在同名文件直接跳过（扩展名会随回退变化，六种都探） */
      if (typeof sink.exists === 'function') {
        for (const e of ['jpg', 'webp', 'png', 'gif', 'bmp', 'avif']) {
          if (await sink.exists(this._fileName(i, '', e))) { this.doneCount++; return; }
        }
      }

      /* 3. 逐个候选地址尝试，直到拿到真正的图片字节 */
      const tried = [];
      const grab = async (list) => {
        let err = new Error('没有可用的原图地址');
        for (const u of list) {
          try {
            let data = await fetchBinary(u);
            let kind = imageKind(data);
            if (!kind) {
              tried.push(`${shortUrl(u)} → ${looksLikeHtml(data) ? 'HTML' : '非图片'}(${data.byteLength}B)`);
              err = new Error(looksLikeHtml(data)
                ? '返回的是登录页/错误页（原图链接需要先登录 E-Hentai）'
                : '返回内容不是图片');
              continue;
            }
            if (kind === 'webp' || kind === 'avif') {
              if (settings.webpToJpg !== false) {
                const conv = await convertToJpeg(data, kind);
                if (conv && imageKind(conv) === 'jpg') { data = conv; kind = 'jpg'; }
              }
              if (!this._webpHinted) {
                this._webpHinted = true;
                ui.log('该画廊只取到重采样 webp/avif：已转成 JPG 保存（设置里可关闭）；要真原图请在浏览器登录 E-Hentai', 'warn');
              }
            }
            // 名字跟着「真正拿到的字节」走，避免 webp 存成 .jpg
            return { name: this._fileName(i, u, kind), data };
          } catch (e) {
            if (e instanceof StopError) throw e;
            tried.push(`${shortUrl(u)} → ${e.message}`);
            err = e;
          }
        }
        throw new Error(`${err.message}｜已试 ${tried.join(' / ') || '无候选'}`);
      };

      let got = null;
      let lastErr = null;
      try {
        got = await grab([urls[i], ...((alts[i] || []).filter(Boolean))]);
      } catch (e) {
        if (e instanceof StopError) throw e;
        lastErr = e;
        // 自愈：缓存里的地址可能来自老版本（只有 /fullimg/，没有 hath 备用地址）。
        // 失败一次就回捞图片页重新解析，避免整个任务被历史缓存卡死。
        try {
          const html = await fetchText(pageUrls[i], { label: '图片页' });
          const fresh = parseImagePage(html).candidates;
          if (fresh.length) {
            urls[i] = fresh[0];
            alts[i] = fresh.slice(1);
            this.state.urls = urls;
            this.state.alt = alts;
            got = await grab(fresh);
            lastErr = null;
          }
        } catch (e2) {
          if (e2 instanceof StopError) throw e2;
          lastErr = e2;
        }
      }
      if (!got) {
        this._markFailed(i);
        ui.log(`第 ${i + 1} 页失败：${(lastErr && lastErr.message) || '未知错误'}`, 'err');
        return;
      }

      /* 4. 写入（串行化：ZIP 是流式的，并发写会写坏） */
      await writeSerial(async () => {
        await sink.add(got.name, got.data);
        const ext = String(got.name).split('.').pop().toLowerCase();
        this._kinds[ext] = (this._kinds[ext] || 0) + 1;
        this.bytes += got.data.byteLength;
        this.doneCount++;
        if (!this.state.done.includes(i)) this.state.done.push(i);
      });
    }

    async _openSink() {
      if (settings.mode === 'folder') {
        const root = await ensureDirHandle();
        if (!root) return null;
        const sub = await root.getDirectoryHandle(sanitize(this.title || `gallery_${this.gid}`), { create: true });
        return new FolderSink(sub);
      }
      return new MemoryZipSink();
    }

    _fileName(i, url, kind) {
      const ext = kind || extFromUrl(url || '');
      return `${padNum(i + 1, this.pad || 3)}.${ext}`;
    }

    _buildInfoText() {
      const m = this.meta || {};
      const lines = [];
      lines.push(`标题: ${this.title || ''}`);
      lines.push(`地址: ${this.url}`);
      lines.push(`页数: ${this.total}`);
      if (m.rows) {
        for (const k of ['Category', 'Language', 'File Size', 'Length', 'Favorited', 'Rating']) {
          if (m.rows[k]) lines.push(`${k}: ${m.rows[k]}`);
        }
      }
      if (m.tags && m.tags.length) {
        lines.push('');
        lines.push('标签:');
        lines.push(m.tags.join(', '));
      }
      lines.push('');
      lines.push(`下载时间: ${new Date().toLocaleString()}`);
      return lines.join('\n');
    }
  }

  /* ---------- 状态存储维护（只保留最近 40 个任务） ---------- */
  function pruneStates(exceptKey) {
    try {
      const index = store.get('stateIndex', []) || [];
      const i = index.indexOf(exceptKey);
      if (i >= 0) index.splice(i, 1);
      index.unshift(exceptKey);
      while (index.length > 40) {
        const old = index.pop();
        if (old) store.del(old);
      }
      store.set('stateIndex', index);
    } catch (e) { /* ignore */ }
  }

  /** 目录句柄在会话内复用；刷新页面后需要重新授权 */
  let dirHandleCache = null;
  async function ensureDirHandle() {
    if (dirHandleCache) return dirHandleCache;
    if (typeof window.showDirectoryPicker !== 'function') {
      throw new StopError('fatal', '当前浏览器不支持文件夹保存（需要 Chromium 内核），请改用 ZIP 模式');
    }
    try {
      dirHandleCache = await window.showDirectoryPicker({ mode: 'readwrite', id: 'ehdl' });
      return dirHandleCache;
    } catch (e) {
      return null;
    }
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 30000);
  }

  /* =========================================================================
   * 7. 队列
   * ====================================================================== */
  const queue = [];
  const QUEUE_KEY = 'queue';   // 队列存档：刷新/重开页面后能恢复
  let qid = 0;
  let queueRunning = false;
  let currentJob = null;
  let stopQueue = false;

  function addToQueue(urls) {
    let n = 0;
    const seen = new Set(queue.filter((q) => q.status !== 'done').map((q) => q.url));
    for (const raw of urls) {
      const u = String(raw).trim();
      const info = parseGalleryUrl(u);
      if (!info) continue;
      const norm = info.base;
      if (seen.has(norm)) continue;
      seen.add(norm);
      queue.push({ id: ++qid, url: norm, title: '', status: 'pending' });
      n++;
    }
    renderQueue();
    saveQueue();
    ui.log(`已加入队列 ${n} 个画廊`);
    if (!queueRunning && n > 0 && settings.autoStart) runQueue();
    return n;
  }

  /** 把队列里还没完成的项写进 GM 存储（刷新/关页面后能恢复） */
  function saveQueue() {
    try {
      const list = queue
        .filter((q) => q.status !== 'done')
        .map((q) => ({ url: q.url, title: q.title || '', status: q.status === 'running' ? 'pending' : q.status }));
      store.set(QUEUE_KEY, list);
    } catch (e) {
      // 存储失败不影响下载
    }
  }

  /** 读取上次没跑完的队列，恢复成待下状态（不会自动开始）。返回恢复条数 */
  function restoreQueue() {
    const list = store.get(QUEUE_KEY, []) || [];
    if (!Array.isArray(list) || !list.length) return 0;
    const seen = new Set(queue.map((q) => q.url));
    let n = 0;
    for (const it of list) {
      const info = parseGalleryUrl((it && it.url) || '');
      if (!info || seen.has(info.base)) continue;
      seen.add(info.base);
      queue.push({ id: ++qid, url: info.base, title: (it && it.title) || '', status: 'pending' });
      n++;
    }
    if (n) renderQueue();
    return n;
  }

  async function runQueue() {
    if (queueRunning) return;
    queueRunning = true;
    stopQueue = false;
    renderQueue();
    while (true) {
      const item = queue.find((q) => q.status === 'pending');
      if (!item || stopQueue) break;
      item.status = 'running';
      renderQueue();
      currentJob = new GalleryJob(item.url);
      const pauseBtn = document.getElementById('ehdl-host');
      if (pauseBtn && pauseBtn.shadowRoot) {
        const b = pauseBtn.shadowRoot.getElementById('btn-pause');
        if (b) b.textContent = '暂停';
      }
      try {
        await currentJob.run();
        item.status = 'done';
        if (currentJob.title) item.title = currentJob.title;
      } catch (e) {
        if (e instanceof StopError && e.kind === 'abort') {
          item.status = 'pending';
        } else if (e instanceof StopError && e.kind === 'throttle') {
          // 被限流：先自动降速，再退避重跑同一任务（最多 5 次）
          softenRate();
          item.throttleRetries = (item.throttleRetries || 0) + 1;
          ui.log(`触发限流，20 秒后重试（第 ${item.throttleRetries} 次）`, 'warn');
          if (item.throttleRetries > 5) {
            item.status = 'stopped';
            stopQueue = true;
          } else {
            item.status = 'pending';
            renderQueue();
            await sleep(20000);
          }
        } else if (e instanceof StopError) {
          item.status = 'stopped';
          ui.log(e.message, 'err');
          stopQueue = true;
        } else {
          item.status = 'error';
          ui.log(`${item.url}：${e.message}`, 'err');
        }
      }
      renderQueue();
      saveQueue();
      currentJob = null;
      await sleep(1200);
    }
    queueRunning = false;
    saveQueue();
    ui.progress({ phase: '空闲' });
    renderQueue();
  }

  function stopAll() {
    stopQueue = true;
    if (currentJob) currentJob.aborted = true;
  }

  /* =========================================================================
   * 8. UI
   * ====================================================================== */
  const CSS = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    .panel {
      position: fixed; right: 16px; bottom: 16px; width: 356px; max-width: calc(100vw - 24px);
      font: 12px/1.5 Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      color: #f4f4f5;
      background: rgba(20, 20, 22, 0.94);
      -webkit-backdrop-filter: blur(22px) saturate(160%);
      backdrop-filter: blur(22px) saturate(160%);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 16px;
      box-shadow: 0 24px 64px -12px rgba(0, 0, 0, 0.72), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      z-index: 2147483000; overflow: hidden; user-select: none;
    }
    .head {
      display: flex; align-items: center; gap: 8px; padding: 11px 12px 10px 14px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      cursor: move;
    }
    .brand { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
    .brand-icon {
      width: 22px; height: 22px; border-radius: 7px; flex: none;
      display: inline-flex; align-items: center; justify-content: center;
      background: rgba(255, 255, 255, 0.07);
      border: 1px solid rgba(255, 255, 255, 0.1);
      color: #e4e4e7;
    }
    .head b { font-size: 12.5px; font-weight: 600; letter-spacing: -0.01em; color: #f4f4f5; white-space: nowrap; }
    .dot {
      width: 7px; height: 7px; border-radius: 50%; flex: none;
      background: #34d399; box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.14);
      transition: background 160ms ease, box-shadow 160ms ease;
    }
    .dot.busy {
      background: #60a5fa; box-shadow: 0 0 0 3px rgba(96, 165, 250, 0.18);
      animation: ehdl-pulse 1.3s ease-in-out infinite;
    }
    @keyframes ehdl-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.38; } }
    @media (prefers-reduced-motion: reduce) { .dot.busy { animation: none; } }
    .grow { flex: 1; }
    .icon {
      width: 26px; height: 26px; border-radius: 8px;
      display: inline-flex; align-items: center; justify-content: center;
      background: transparent; border: 1px solid transparent;
      color: #71717a; cursor: pointer; padding: 0;
      transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
    }
    .icon:hover { background: rgba(255, 255, 255, 0.08); border-color: rgba(255, 255, 255, 0.08); color: #f4f4f5; }
    .body { padding: 12px; display: flex; flex-direction: column; gap: 9px; }
    .row { display: flex; gap: 6px; align-items: center; }
    .row.grid-3 { display: grid; grid-template-columns: 1.25fr 1fr 1fr; gap: 6px; }
    .row.grid-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 5px; }
    .row.grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .row.small { font-size: 11px; color: #71717a; font-family: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace; font-variant-numeric: tabular-nums; }
    button.btn {
      display: inline-flex; align-items: center; justify-content: center;
      min-height: 30px; padding: 5px 10px;
      background: rgba(255, 255, 255, 0.055); color: #e4e4e7;
      border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 9px;
      font-size: 12px; font-weight: 500; cursor: pointer; font-family: inherit; white-space: nowrap;
      transition: background 140ms cubic-bezier(.22, 1, .36, 1), border-color 140ms ease, color 140ms ease, transform 100ms ease;
    }
    button.btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.11); border-color: rgba(255, 255, 255, 0.16); color: #ffffff; }
    button.btn:active:not(:disabled) { transform: scale(0.97); }
    button.btn:disabled { opacity: 0.38; cursor: not-allowed; }
    button.btn.primary {
      background: #f4f4f5; border-color: transparent; color: #09090b; font-weight: 600;
    }
    button.btn.primary:hover:not(:disabled) { background: #ffffff; color: #09090b; }
    button.btn.subtle { min-height: 27px; font-size: 11.5px; padding: 4px 6px; background: rgba(255, 255, 255, 0.035); color: #a1a1aa; }
    button.btn.subtle:hover:not(:disabled) { color: #f4f4f5; background: rgba(255, 255, 255, 0.09); }
    button.btn.subtle.is-active { color: #60a5fa; border-color: rgba(96, 165, 250, 0.32); background: rgba(59, 130, 246, 0.12); }
    button.btn:focus-visible, .icon:focus-visible, .mini:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible {
      outline: 2px solid #60a5fa; outline-offset: 1px;
    }
    .status-card {
      padding: 9px 11px;
      border-radius: 11px;
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid rgba(255, 255, 255, 0.06);
      display: flex; flex-direction: column; gap: 6px;
    }
    .stat { font-size: 12px; color: #e4e4e7; word-break: break-word; min-height: 17px; font-variant-numeric: tabular-nums; }
    .bar { height: 4px; background: rgba(255, 255, 255, 0.08); border-radius: 999px; overflow: hidden; }
    .bar > i {
      display: block; height: 100%; width: 0; border-radius: 999px;
      background: linear-gradient(90deg, #3b82f6, #93c5fd);
      transition: width 220ms cubic-bezier(.22, 1, .36, 1);
    }
    #meta:empty { display: none; }
    input[type=text], input[type=number], textarea, select {
      background: rgba(0, 0, 0, 0.32); color: #f4f4f5;
      border: 1px solid rgba(255, 255, 255, 0.09); border-radius: 9px;
      padding: 6px 9px; font-size: 12px; font-family: inherit; width: 100%;
      transition: border-color 140ms ease, background 140ms ease;
    }
    input[type=text]::placeholder, textarea::placeholder { color: #52525b; }
    input[type=text]:hover, input[type=number]:hover, textarea:hover, select:hover { border-color: rgba(255, 255, 255, 0.16); }
    select { cursor: pointer; }
    select option { background: #18181b; color: #f4f4f5; }
    textarea { resize: vertical; min-height: 36px; max-height: 110px; line-height: 1.45; }
    .qlist {
      display: flex; flex-direction: column; gap: 4px;
      max-height: 112px; overflow: auto;
      scrollbar-width: thin; scrollbar-color: rgba(255,255,255,.16) transparent;
    }
    .qlist:empty { display: none; }
    .qitem {
      display: flex; gap: 8px; align-items: center;
      padding: 5px 8px; border-radius: 8px;
      background: rgba(255, 255, 255, 0.025);
      border: 1px solid rgba(255, 255, 255, 0.045);
      font-size: 11px; color: #a1a1aa;
    }
    .qitem .s {
      flex: none; padding: 1px 6px; border-radius: 999px;
      font-size: 10px; font-weight: 500;
      background: rgba(255, 255, 255, 0.06); color: #a1a1aa;
    }
    .qitem .u { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; user-select: text; color: #d4d4d8; }
    .qitem.done .s { background: rgba(52, 211, 153, 0.12); color: #34d399; }
    .qitem.running .s { background: rgba(96, 165, 250, 0.14); color: #60a5fa; }
    .qitem.error .s, .qitem.stopped .s { background: rgba(248, 113, 113, 0.12); color: #f87171; }
    .settings {
      display: flex; flex-direction: column; gap: 7px;
      padding: 10px 11px; border-radius: 11px;
      background: rgba(255, 255, 255, 0.028);
      border: 1px solid rgba(255, 255, 255, 0.065);
    }
    .settings label { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; color: #d4d4d8; }
    .settings label > span:first-child { flex: 1; color: #a1a1aa; }
    .settings input[type=number] { width: 68px; padding: 4px 7px; text-align: right; font-variant-numeric: tabular-nums; }
    .settings select { width: 126px; padding: 4px 7px; }
    .settings input[type=checkbox] {
      position: relative; appearance: none; -webkit-appearance: none;
      width: 30px; height: 17px; margin: 0; flex: none;
      border-radius: 999px; cursor: pointer;
      background: rgba(255, 255, 255, 0.12);
      border: 1px solid rgba(255, 255, 255, 0.08);
      transition: background 160ms ease, border-color 160ms ease;
    }
    .settings input[type=checkbox]::after {
      content: ""; position: absolute; top: 2px; left: 2px;
      width: 11px; height: 11px; border-radius: 50%;
      background: #d4d4d8;
      transition: transform 160ms cubic-bezier(.22, 1, .36, 1), background 160ms ease;
    }
    .settings input[type=checkbox]:checked { background: #3b82f6; border-color: #3b82f6; }
    .settings input[type=checkbox]:checked::after { transform: translateX(13px); background: #ffffff; }
    .presets { display: inline-flex; gap: 4px; }
    .presets a {
      display: inline-flex; align-items: center; height: 22px; padding: 0 8px;
      border-radius: 999px; font-size: 11px; text-decoration: none;
      color: #a1a1aa; background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.07);
      transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
    }
    .presets a:hover { color: #f4f4f5; background: rgba(255, 255, 255, 0.11); border-color: rgba(255, 255, 255, 0.16); }
    .log {
      max-height: 108px; overflow: auto;
      background: rgba(0, 0, 0, 0.34);
      border: 1px solid rgba(255, 255, 255, 0.055);
      border-radius: 10px; padding: 7px 9px;
      font: 11px/1.55 "JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace;
      color: #71717a; user-select: text;
      scrollbar-width: thin; scrollbar-color: rgba(255,255,255,.16) transparent;
    }
    .log div.err { color: #f87171; }
    .log div.warn { color: #fbbf24; }
    .log div.ok { color: #34d399; }
    .hidden { display: none !important; }
    .mini {
      position: fixed; right: 16px; bottom: 16px; z-index: 2147483000;
      display: inline-flex; align-items: center; gap: 7px;
      background: rgba(20, 20, 22, 0.92); color: #f4f4f5;
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 999px; padding: 7px 13px 7px 11px;
      font: 500 12px/1 Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      cursor: pointer;
      backdrop-filter: blur(20px) saturate(160%);
      -webkit-backdrop-filter: blur(20px) saturate(160%);
      box-shadow: 0 12px 32px -6px rgba(0, 0, 0, 0.65), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      transition: transform 140ms cubic-bezier(.22, 1, .36, 1), background 140ms ease, border-color 140ms ease;
    }
    .mini:hover { background: rgba(30, 30, 34, 0.96); border-color: rgba(255, 255, 255, 0.2); transform: translateY(-1px); }
    .mini:active { transform: translateY(0) scale(0.97); }
    .mini-dot { width: 6px; height: 6px; border-radius: 50%; background: #34d399; box-shadow: 0 0 0 2px rgba(52, 211, 153, 0.15); }
    .mini-dot.busy { background: #60a5fa; box-shadow: 0 0 0 2px rgba(96, 165, 250, 0.2); animation: ehdl-pulse 1.3s ease-in-out infinite; }
  `;

  const STATUS_TEXT = {
    pending: '等待中',
    running: '进行中',
    done: '已完成',
    error: '出错',
    stopped: '已中断',
  };

  function buildUI() {
    if (!document.body) return null;
    const host = document.createElement('div');
    host.id = 'ehdl-host';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>${CSS}</style>
      <button class="mini" id="mini" type="button">
        <span class="mini-dot" id="mini-dot" aria-hidden="true"></span>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
        </svg>
        <span>EH 下载器</span>
      </button>
      <div class="panel hidden">
        <div class="head" id="drag">
          <span class="brand">
            <span class="brand-icon" aria-hidden="true">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
              </svg>
            </span>
            <b>EH 画廊下载器</b>
          </span>
          <span class="dot" id="dot"></span>
          <span class="grow"></span>
          <button class="icon" id="btn-collapse" type="button" title="收起面板" aria-label="收起面板">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>
          </button>
        </div>
        <div class="body">
          <div class="row grid-3">
            <button class="btn primary" id="btn-cur" type="button">下载本画廊</button>
            <button class="btn" id="btn-queue" type="button">加入队列</button>
            <button class="btn" id="btn-go" type="button">开始队列</button>
          </div>
          <div class="status-card">
            <div class="stat" id="stat">就绪</div>
            <div class="bar"><i id="bar"></i></div>
            <div class="row small"><span id="meta"></span></div>
          </div>
          <div class="row grid-4">
            <button class="btn subtle" id="btn-pause" type="button">暂停</button>
            <button class="btn subtle" id="btn-stop" type="button">停止</button>
            <button class="btn subtle" id="btn-settings" type="button">设置</button>
            <button class="btn subtle" id="btn-clear" type="button">清空队列</button>
          </div>
          <div class="qlist" id="qlist"></div>
          <div class="row">
            <textarea id="inp-urls" rows="2" placeholder="粘贴画廊链接（每行一个），点「加入队列」或 Ctrl+Enter"></textarea>
          </div>
          <div class="row grid-2">
            <button class="btn" id="btn-page" type="button">抓取本页画廊</button>
            <button class="btn" id="btn-fav" type="button">抓取收藏夹</button>
          </div>
          <div class="settings hidden" id="settings">
            <label><span>保存方式</span>
              <select id="set-mode">
                <option value="zip">打包 ZIP</option>
                <option value="folder">逐图存文件夹</option>
              </select>
            </label>
            <label><span>并发请求数</span><input type="number" id="set-conc" min="1" max="12" step="1"></label>
            <label><span>请求间隔 (ms)</span><input type="number" id="set-gap" min="0" max="5000" step="100"></label>
            <label><span>附带 info.txt</span><input type="checkbox" id="set-info"></label>
            <label><span>重扫画廊页</span><input type="checkbox" id="set-rescan"></label>
            <label><span>webp 转 jpg</span><input type="checkbox" id="set-webp"></label>
            <label><span>速度预设</span><span class="presets">
              <a href="#" id="set-eco">保守</a>
              <a href="#" id="set-default">默认</a>
              <a href="#" id="set-turbo">极速</a>
            </span></label>
          </div>
          <div class="log" id="log"></div>
        </div>
      </div>
    `;
    document.body.appendChild(host);

    const $ = (id) => root.getElementById(id);
    const panel = root.querySelector('.panel');
    const mini = $('mini');
    const miniDot = $('mini-dot');
    const dot = $('dot');
    const stat = $('stat');
    const bar = $('bar');
    const meta = $('meta');
    const logBox = $('log');
    const qlist = $('qlist');
    const settingsBox = $('settings');

    const api = {
      log(msg, level) {
        const d = document.createElement('div');
        if (level) d.className = level;
        const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        d.textContent = `[${t}] ${msg}`;
        logBox.appendChild(d);
        while (logBox.childElementCount > 200) logBox.removeChild(logBox.firstChild);
        logBox.scrollTop = logBox.scrollHeight;
      },
      info(msg) { stat.textContent = msg; },
      progress(evt) {
        const { phase, done = 0, total = 0, bytes = 0, eta = 0, size = 0, pages = 0, bps = 0 } = evt;
        const busy = phase !== '空闲' && phase !== '就绪';
        dot.classList.toggle('busy', busy);
        if (miniDot) miniDot.classList.toggle('busy', busy);
        if (total > 0) {
          const pct = Math.min(100, (done / total) * 100);
          bar.style.width = pct.toFixed(1) + '%';
          stat.textContent = `${phase} ${done}/${total}  ·  ${pct.toFixed(0)}%`;
          const extra = [];
          if (bytes) extra.push(fmtBytes(bytes));
          if (bps > 0) extra.push(`${fmtBytes(bps)}/s`);
          if (size) extra.push(`输出 ${fmtBytes(size)}`);
          if (eta && isFinite(eta)) extra.push(`剩余 ${fmtDuration(eta)}`);
          meta.textContent = extra.join('  ·  ');
        } else {
          bar.style.width = '0%';
          stat.textContent = phase;
          meta.textContent = pages ? `已发现 ${pages} 张` : '';
        }
        if (phase === '空闲') { bar.style.width = '0%'; meta.textContent = ''; }
      },
    };
    ui = api;

    /* ---------- 折叠 / 拖拽 ---------- */
    const showPanel = () => { mini.classList.add('hidden'); panel.classList.remove('hidden'); };
    const hidePanel = () => { panel.classList.add('hidden'); mini.classList.remove('hidden'); };
    $('btn-collapse').addEventListener('click', hidePanel);
    mini.addEventListener('click', showPanel);

    const dragHead = $('drag');
    let dragging = false;
    let dx = 0;
    let dy = 0;
    dragHead.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      dragging = true;
      dx = e.clientX - r.left;
      dy = e.clientY - r.top;
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      panel.style.left = r.left + 'px';
      panel.style.top = r.top + 'px';
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const maxX = Math.max(0, window.innerWidth - (panel.offsetWidth || 356));
      const maxY = Math.max(0, window.innerHeight - 52);
      panel.style.left = Math.max(0, Math.min(maxX, e.clientX - dx)) + 'px';
      panel.style.top = Math.max(0, Math.min(maxY, e.clientY - dy)) + 'px';
    });
    window.addEventListener('mouseup', () => { dragging = false; });

    /* ---------- 设置 ---------- */
    const syncSettings = () => {
      $('set-mode').value = settings.mode;
      $('set-conc').value = settings.concurrency;
      $('set-gap').value = settings.gap;
      $('set-info').checked = !!settings.infoFile;
      $('set-rescan').checked = !!settings.rescan;
      $('set-webp').checked = settings.webpToJpg !== false;
    };
    $('btn-settings').addEventListener('click', () => {
      const hidden = settingsBox.classList.toggle('hidden');
      $('btn-settings').classList.toggle('is-active', !hidden);
      syncSettings();
    });
    $('set-mode').addEventListener('change', (e) => { settings.mode = e.target.value; saveSettings(); });
    $('set-conc').addEventListener('change', (e) => {
      settings.concurrency = Math.max(1, Math.min(12, parseInt(e.target.value, 10) || 6));
      e.target.value = settings.concurrency;
      limiter.setRate(settings.concurrency, settings.gap);
      saveSettings();
    });
    $('set-gap').addEventListener('change', (e) => {
      settings.gap = Math.max(0, Math.min(5000, parseInt(e.target.value, 10) || 0));
      e.target.value = settings.gap;
      limiter.setRate(settings.concurrency, settings.gap);
      saveSettings();
    });
    $('set-info').addEventListener('change', (e) => { settings.infoFile = e.target.checked; saveSettings(); });
    $('set-rescan').addEventListener('change', (e) => { settings.rescan = e.target.checked; saveSettings(); });
    $('set-webp').addEventListener('change', (e) => { settings.webpToJpg = e.target.checked; saveSettings(); });
    // 老版本用户存在 GM 里的还是 3 并发 / 700ms，升级后默认值不会自动生效，给个一键回到新版默认的入口
    const applyRate = (conc, gap, label) => {
      settings.concurrency = conc;
      settings.gap = gap;
      limiter.setRate(conc, gap);
      saveSettings();
      syncSettings();
      api.log(`速度：${label}（${conc} 并发 / ${gap}ms 间隔）`);
    };
    $('set-default').addEventListener('click', (e) => { e.preventDefault(); applyRate(6, 250, '默认'); });
    $('set-eco').addEventListener('click', (e) => { e.preventDefault(); applyRate(4, 500, '保守，防限流'); });
    $('set-turbo').addEventListener('click', (e) => {
      e.preventDefault();
      applyRate(12, 0, '极速；一旦被限流会自动降速，长时间大批量建议用默认');
    });

    /* ---------- 任务控制 ---------- */
    const inp = $('inp-urls');
    const enqueueInput = () => {
      const lines = inp.value.split(/[\s,]+/).filter(Boolean);
      if (!lines.length) return -1;
      const added = addToQueue(lines);
      if (added > 0) inp.value = '';
      else api.log('输入框中没有有效的画廊链接', 'warn');
      return added;
    };

    const enqueueCurrent = () => {
      const info = parseGalleryUrl(location.href);
      if (!info) { api.log('当前页面不是画廊页', 'warn'); return 0; }
      return addToQueue([info.base]);
    };

    $('btn-cur').addEventListener('click', () => {
      const info = parseGalleryUrl(location.href);
      if (!info) { api.log('当前页面不是画廊页，请先打开一个画廊', 'warn'); return; }
      addToQueue([info.base]);
      renderQueue();
      if (!queueRunning) runQueue();
    });

    $('btn-queue').addEventListener('click', () => {
      if (inp.value.trim()) enqueueInput();
      else enqueueCurrent();
    });

    $('btn-go').addEventListener('click', () => {
      if (queueRunning) { api.log('队列已在运行'); return; }
      const pending = queue.filter((q) => q.status === 'pending' || q.status === 'error' || q.status === 'stopped');
      if (!pending.length) { api.log('队列为空', 'warn'); return; }
      pending.forEach((q) => { q.status = 'pending'; });
      stopQueue = false;
      runQueue();
    });

    $('btn-pause').addEventListener('click', (e) => {
      if (!currentJob) { api.log('当前没有运行中的任务', 'warn'); return; }
      currentJob.paused = !currentJob.paused;
      e.target.textContent = currentJob.paused ? '继续' : '暂停';
      api.log(currentJob.paused ? '已暂停' : '继续下载');
    });

    $('btn-stop').addEventListener('click', () => {
      if (!currentJob) { stopQueue = true; api.log('已停止队列'); return; }
      currentJob.aborted = true;
      stopQueue = true;
      api.log('正在停止…', 'warn');
    });

    $('btn-clear').addEventListener('click', () => {
      if (queueRunning) { api.log('请先停止队列', 'warn'); return; }
      queue.length = 0;
      renderQueue();
      saveQueue();
    });

    $('btn-page').addEventListener('click', () => {
      const urls = collectPageGalleries(document);
      if (!urls.length) { api.log('本页没有找到画廊链接', 'warn'); return; }
      addToQueue(urls);
    });

    $('btn-fav').addEventListener('click', async () => {
      try {
        const urls = await crawlFavorites(settings.maxFavPages);
        if (!urls.length) { api.log('收藏夹没有抓到画廊（可能未登录）', 'warn'); return; }
        addToQueue(urls);
      } catch (e) {
        api.log('抓取收藏夹失败：' + e.message, 'err');
      }
    });

    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        enqueueInput();
      }
    });

    if (parseGalleryUrl(location.href)) showPanel();

    return api;
  }

  function renderQueue() {
    const host = document.getElementById('ehdl-host');
    if (!host || !host.shadowRoot) return;
    const qlist = host.shadowRoot.getElementById('qlist');
    if (!qlist) return;
    qlist.textContent = '';
    for (const item of queue.slice(-60)) {
      const row = document.createElement('div');
      row.className = 'qitem ' + item.status;
      const s = document.createElement('span');
      s.className = 's';
      s.textContent = STATUS_TEXT[item.status] || item.status;
      const u = document.createElement('span');
      u.className = 'u';
      u.title = item.url;
      u.textContent = item.title || item.url.replace(/^https?:\/\//, '');
      row.append(s, u);
      qlist.appendChild(row);
    }
  }

  function collectPageGalleries(doc) {
    const out = [];
    const seen = new Set();
    doc.querySelectorAll('a[href*="/g/"]').forEach((a) => {
      const info = parseGalleryUrl(a.getAttribute('href') || '');
      if (!info) return;
      if (seen.has(info.base)) return;
      seen.add(info.base);
      out.push(info.base);
    });
    return out;
  }

  async function crawlFavorites(maxPages) {
    const urls = [];
    const seen = new Set();
    let next = `${ORIGIN}/favorites.php`;
    for (let p = 0; p < maxPages; p++) {
      ui.log(`抓取收藏夹第 ${p + 1} 页…`);
      const html = await fetchText(next, { label: '收藏夹' });
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const found = collectPageGalleries(doc);
      let added = 0;
      for (const u of found) {
        if (seen.has(u)) continue;
        seen.add(u);
        urls.push(u);
        added++;
      }
      if (added === 0) break;
      const link = Array.from(doc.querySelectorAll('a[href]')).find((a) =>
        /favorites\.php\?next=/.test(a.getAttribute('href') || '')
      );
      if (!link) break;
      next = new URL(link.getAttribute('href'), ORIGIN).href;
    }
    return urls;
  }

  /* =========================================================================
   * 9. 启动
   * ====================================================================== */
  function boot() {
    if (typeof GM_xmlhttpRequest !== 'function') {
      console.error('[EH 下载器] 需要 Tampermonkey / Violentmonkey 环境');
      return;
    }
    if (!document.body) {
      setTimeout(boot, 300);
      return;
    }
    buildUI();
    if (ui) {
      ui.log(`已就绪（${isEx() ? 'ExHentai' : 'E-Hentai'}），当前模式：${settings.mode === 'zip' ? '打包 ZIP' : '逐图存文件夹'}`);
      const loggedIn = /(^|;\s*)ipb_member_id=\d+/.test(document.cookie);
      ui.log(loggedIn
        ? '检测到登录状态：优先取 /fullimg/ 的真原图'
        : '未检测到登录 cookie：只能取重采样 webp/avif（会自动转 JPG）；要原图请在当前浏览器登录 E-Hentai',
      loggedIn ? 'ok' : 'warn');
      const info = parseGalleryUrl(location.href);
      if (info) {
        const meta = document.querySelector('#gn');
        if (meta) {
          const t = meta.textContent.trim();
          if (t) ui.info(t);
        }
        // 刷新后如果这个画廊有存档，提示可以复用已缓存链接（文件夹模式会直接跳过已落盘文件）
        const saved = store.get('state.' + info.gid, null);
        if (saved && saved.ver === STATE_VER) {
          const totalPages = (saved.urls || []).length || (saved.pageUrls || []).length;
          const doneN = (saved.done || []).length;
          if (totalPages && doneN < totalPages) {
            const when = saved.savedAt ? new Date(saved.savedAt).toLocaleTimeString() : '';
            const hint = settings.mode === 'folder'
              ? '点「下载本画廊」将跳过已保存文件并继续'
              : 'ZIP 模式将复用已缓存链接重新打包（切至文件夹模式可断点跳过已落盘文件）';
            ui.log(`检测到未完成存档：上次完成 ${doneN}/${totalPages} 张（${when}）。${hint}`, 'warn');
          }
        }
      }
      // 恢复上次没跑完的队列（只填回列表，不自动开跑，避免刷新页面就突然满速）
      const restored = restoreQueue();
      if (restored) {
        const pend = queue.filter((q) => q.status === 'pending').length;
        ui.log(`已恢复上次未完成的队列：${pend} 个画廊。点「开始队列」继续，或「清空队列」丢弃`, 'warn');
      }
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    // node 环境（无头测试）：导出纯函数，不启动 UI
    module.exports = {
      parseGalleryUrl, parseGalleryMeta, parseThumbLinks, parseImagePage,
      sniffImage, imageKind, looksLikeHtml, crc32, ZipWriter, sanitize, extFromUrl,
    };
  } else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
