// ==UserScript==
// @name         E-Hentai 界面汉化
// @namespace    https://local/ehzh
// @updateURL    https://raw.githubusercontent.com/GX6zm/ehentai-read/main/ehentai-i18n.user.js
// @downloadURL  https://raw.githubusercontent.com/GX6zm/ehentai-read/main/ehentai-i18n.user.js
// @homepageURL  https://github.com/GX6zm/ehentai-read
// @version      2.2.0
// @description  把 E-Hentai / ExHentai 的界面文案翻译成中文：内置词库离线可用，可选在线机翻兜底；只翻译界面，不碰标题/标签/评论
// @author       local
// @match        https://e-hentai.org/*
// @match        https://exhentai.org/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      translate.googleapis.com
// @connect      api.mymemory.translated.net
// @run-at       document-end
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* =========================================================================
   * 1. 基础工具
   * ====================================================================== */
  const STORE_PREFIX = 'ehzh.v2.';
  const store = {
    get(key, def) {
      try {
        const v = GM_getValue(STORE_PREFIX + key);
        return v === undefined || v === null ? def : v;
      } catch (e) { return def; }
    },
    set(key, val) { try { GM_setValue(STORE_PREFIX + key, val); } catch (e) { /* ignore */ } },
  };

  const settings = Object.assign({ engine: 'off', auto: false }, store.get('settings', {}) || {});
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

  /**
   * 排除区域：这些地方是用户内容或不应改写的结构。
   * 关键点（2026-10 实测 E-Hentai 结构）：
   *  - #gn 画廊标题、#gj 日文标题、#taglist 标签、#gdn 上传者名、#gdt 缩略图
   *  - .nbw 是「禁止换行」的单词包裹 span，会把 Favorites 拆成 "Fav"+"orite"，
   *    所以这里排除，改由 translateAnchors() 按整条 <a> 处理
   *  - .c1/.c2 评论正文
   */
  const EXCLUDE = [
    'script', 'style', 'noscript', 'code', 'pre', 'kbd', 'samp', 'textarea', '[contenteditable]',
    '#ehzh-host',
    '#gn', '#gj', '#taglist', '#gdn', '#gdt',
    '.gt', '.gtl', '.gtw', '.glink', '.glname',
    '.c1', '.c2', '.nbw',
  ];
  const EXCLUDE_SEL = EXCLUDE.join(',');

  function isExcluded(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      return Boolean(el.closest(EXCLUDE_SEL));
    } catch (e) {
      for (const sel of EXCLUDE) {
        try { if (el.closest(sel)) return true; } catch (err) { /* 老浏览器忽略 */ }
      }
      return false;
    }
  }

  /* =========================================================================
   * 2. 内置词库：全部取自真实页面提取的文案
   * ====================================================================== */
  const DICT = {
    /* --- 站点标题 --- */
    'E-Hentai Galleries - The Free Hentai Doujinshi, Manga and Image Gallery System': 'E-Hentai 画廊 - 免费同人志、漫画与图片画廊系统',
    'E-Hentai Galleries: The Free Hentai Doujinshi, Manga and Image Gallery System': 'E-Hentai 画廊：免费同人志、漫画与图片画廊系统',

    /* --- 顶部导航 / 页脚（#nb） --- */
    'Front Page': '首页',
    'Front': '首页',
    'Watched': '关注',
    'Popular': '热门',
    'Torrents': '种子',
    'Favorites': '收藏夹',
    'My Home': '我的主页',
    'Home': '主页',
    'Uploads': '上传',
    'Toplists': '排行榜',
    'Bounties': '悬赏',
    'News': '新闻',
    'Forums': '论坛',
    'Wiki': 'Wiki',
    'HentaiVerse': 'HentaiVerse',
    'ToS': '服务条款',
    'LoFi': '精简版',
    'Advertise': '广告',

    /* --- 首页检索面板 --- */
    'Show Advanced Options': '显示高级选项',
    'Show File Search': '显示文件搜索',
    'Compact': '紧凑',
    'Extended': '扩展',
    'Minimal': '极简',
    'Minimal+': '极简+',
    'Thumbnail': '缩略图',
    'Title': '标题',
    'Published': '发布日期',
    'Uploader': '上传者',
    'Uploader Comment': '上传者评论',
    'Jump/Seek': '跳转/定位',

    /* --- 分页 --- */
    '<< First': '« 首页',
    'Last >>': '末页 »',
    '< Prev': '‹ 上一页',
    'Next >': '下一页 ›',

    /* --- 画廊页面 --- */
    'Add to Favorites': '加入收藏',
    'Favorited:': '收藏数：',
    'Posted:': '发布时间：',
    'Parent:': '父画廊：',
    'Visible:': '可见性：',
    'Language:': '语言：',
    'File Size:': '文件大小：',
    'Length:': '页数：',
    'Rating:': '评分：',
    'Yes': '是',
    'No': '否',
    'Report Gallery': '举报画廊',
    'Archive Download': '归档下载',
    'Petition to Expunge': '申请删除画廊',
    'Petition to Rename': '申请重命名',
    'Post New Comment': '发表评论',
    'You have to': '你需要先',
    'register': '注册',
    'before you can add comments.': '才能发表评论。',

    /* --- 图片详情页 --- */
    'Show galleries with this image': '查找包含此图的画廊',
    'Get forum image link': '获取论坛图片链接',
    'Reload broken image': '重新加载损坏图片',

    /* --- 分类 --- */
    'Doujinshi': '同人志',
    'Manga': '漫画',
    'Artist CG': '画师CG',
    'Game CG': '游戏CG',
    'Western': '欧美',
    'Non-H': '非H',
    'Cosplay': 'Cosplay',
    'Asian Porn': '亚洲成人',
    'Misc': '杂项',
    'Image Set': '图集',

    /* --- 语言（画廊信息栏里的取值） --- */
    'Japanese': '日语',
    'English': '英语',
    'Chinese': '中文',
    'Korean': '韩语',
    'Spanish': '西班牙语',
    'French': '法语',
    'German': '德语',
    'Russian': '俄语',
    'Thai': '泰语',
    'Vietnamese': '越南语',
    'Italian': '意大利语',
    'Portuguese': '葡萄牙语',
    'Polish': '波兰语',
    'Indonesian': '印尼语',
    'Dutch': '荷兰语',
    'Hungarian': '匈牙利语',
    'Speechless': '无对白',
    'Textless': '无文字',
  };

  const MONTHS = {
    January: '1月', February: '2月', March: '3月', April: '4月', May: '5月', June: '6月',
    July: '7月', August: '8月', September: '9月', October: '10月', November: '11月', December: '12月',
  };

  /** 带变量的文案：只匹配整串，避免误伤标题 */
  const PATTERNS = [
    [/^(\d[\d,]*)\s+pages?$/i, (m) => `${m[1]} 页`],
    [/^(\d[\d,]*)\s+times?$/i, (m) => `${m[1]} 次`],
    [/^Showing (\d+)\s*-\s*(\d+) of (\d+) images$/i, (m) => `显示第 ${m[1]} - ${m[2]} 张，共 ${m[3]} 张图片`],
    [/^Showing (\d+)\s*-\s*(\d+) of (\d+)$/i, (m) => `显示第 ${m[1]} - ${m[2]} 条，共 ${m[3]} 条`],
    [/^Found ([\d,]+) results?\.$/i, (m) => `找到 ${m[1]} 条结果。`],
    [/^Torrent Download \((\d+)\)$/, (m) => `种子下载（${m[1]}）`],
    [/^Average: ([\d.]+)$/i, (m) => `平均：${m[1]}`],
    [/^Score \+(\d+)$/i, (m) => `评分 +${m[1]}`],
    [/^Base \+(\d+)$/i, (m) => `基础 +${m[1]}`],
    [/^Download original (.+)$/i, (m) => `下载原图 ${m[1]}`],
    [/^Posted on (\d{1,2}) ([A-Z][a-z]+) (\d{4}), (\d{2}:\d{2}) by:$/, (m) => {
      const mm = MONTHS[m[2]];
      return mm ? `发表于 ${m[3]}年${mm}${m[1]}日 ${m[4]}，作者：` : null;
    }],
    [/^(\d+) comments?$/i, (m) => `${m[1]} 条评论`],
    [/^(\d+) favorites?$/i, (m) => `${m[1]} 人收藏`],
  ];

  /** 词典优先，其次模式；返回 null 表示不翻译 */
  function lookup(text) {
    if (!text) return null;
    const hit = Object.prototype.hasOwnProperty.call(DICT, text) ? DICT[text] : null;
    if (hit && hit !== text) return hit;
    for (const [re, fn] of PATTERNS) {
      const m = text.match(re);
      if (m) {
        const out = fn(m);
        if (out && out !== text) return out;
      }
    }
    return null;
  }

  /* =========================================================================
   * 3. 只翻界面：挑选可翻译的文本节点
   * ====================================================================== */
  function translatable(text) {
    if (typeof text !== 'string') return false;
    const t = text.trim();
    if (t.length < 2 || t.length > 800) return false;
    if (!/[a-z]/i.test(t)) return false;      // 纯数字/符号/日文汉字不动
    if (CJK.test(t)) return false;
    return true;
  }

  /* =========================================================================
   * 4. 撤销记录
   * ====================================================================== */
  const records = [];
  let translatedNodes = new WeakSet();
  let titleTranslated = false;

  function revertAll() {
    while (records.length) {
      const r = records.pop();
      try {
        if (r.kind === 'text') {
          if (r.node && r.node.parentNode) r.node.nodeValue = r.orig;
        } else if (r.kind === 'anchor') {
          r.el.innerHTML = r.orig;
          delete r.el.dataset.ehzhAnchor;
        } else if (r.kind === 'title') {
          document.title = r.orig;
        }
      } catch (e) { /* ignore */ }
    }
    translatedNodes = new WeakSet();
    titleTranslated = false;
  }

  /* =========================================================================
   * 5. 逐节点翻译（词库部分）
   * ====================================================================== */
  function collectTextNodes(root) {
    const out = [];
    const base = root || document.body || document.documentElement;
    if (!base || (base.nodeType === 1 && isExcluded(base))) return out;
    const walker = document.createTreeWalker(
      base,
      5 /* SHOW_ELEMENT | SHOW_TEXT */,
      {
        acceptNode(node) {
          if (node.nodeType === 1) {
            try {
              if (node.matches && node.matches(EXCLUDE_SEL)) return 2 /* FILTER_REJECT */;
            } catch (e) {
              if (isExcluded(node)) return 2 /* FILTER_REJECT */;
            }
            return 3 /* FILTER_SKIP */;
          }
          return 1 /* FILTER_ACCEPT */;
        },
      }
    );
    let n;
    while ((n = walker.nextNode())) {
      const parent = n.parentElement;
      if (!parent) continue;
      // 被 .nbw 拆开的导航词（Front Page / Favorites / My Home）交给 translateAnchors 整词处理，
      // 否则会先被逐词翻译，拼出「首页 Page」这种碎片
      const anchor = parent.closest('a');
      if (anchor && anchor.querySelector('.nbw')) continue;
      if (!translatable(n.nodeValue)) continue;
      out.push(n);
    }
    return out;
  }

  /** 真实页面里 Favorites 被拆成 "Fav"+"orite"，必须按整条 <a> 统一翻译 */
  function translateAnchors() {
    let count = 0;
    for (const a of document.querySelectorAll('a')) {
      if (a.closest('#ehzh-host')) continue;
      if (!a.querySelector('.nbw')) continue;      // 只处理被 nbw 拆开的导航词
      if (a.querySelector('img')) continue;
      if (a.dataset.ehzhAnchor === '1') continue;
      const whole = (a.textContent || '').replace(/\s+/g, ' ').trim();
      const zh = lookup(whole);
      if (!zh) continue;
      records.push({ kind: 'anchor', el: a, orig: a.innerHTML });
      a.textContent = zh;
      a.dataset.ehzhAnchor = '1';
      count++;
    }
    return count;
  }

  function translateNodes(nodes) {
    let count = 0;
    for (const n of nodes) {
      if (translatedNodes.has(n)) continue;
      const orig = n.nodeValue;
      const zh = lookup(orig.trim());
      if (!zh) continue;
      translatedNodes.add(n);
      records.push({ kind: 'text', node: n, orig });
      n.nodeValue = zh;
      count++;
    }
    return count;
  }

  /* =========================================================================
   * 6. 可选：在线机翻兜底（默认关闭）
   * ====================================================================== */
  const cache = new Map();
  const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;

  function toUtf8Bytes(str) {
    if (utf8Encoder) return utf8Encoder.encode(str);
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
    return out;
  }

  function md5(str) {
    function rl(n, c) { return (n << c) | (n >>> (32 - c)); }
    function add32(a, b) { return (a + b) & 0xffffffff; }
    function cmn(q, a, b, x, s, t) { a = add32(add32(a, q), add32(x, t)); return add32(rl(a, s), b); }
    function ff(a, b, c, d, x, s, t) { return cmn((b & c) | (~b & d), a, b, x, s, t); }
    function gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & ~d), a, b, x, s, t); }
    function hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t); }
    function ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | ~d), a, b, x, s, t); }
    function sb(s) {
      const bytes = toUtf8Bytes(s);
      const n = ((bytes.length + 8) >> 6) + 1;
      const b = new Array(n * 16).fill(0);
      for (let i = 0; i < bytes.length; i++) b[i >> 2] |= bytes[i] << ((i % 4) * 8);
      b[bytes.length >> 2] |= 0x80 << ((bytes.length % 4) * 8);
      b[n * 16 - 2] = bytes.length * 8;
      return b;
    }
    const x = sb(String(str));
    let a = 1732584193, b = -271733879, c = -1732584194, d = 271733878;
    for (let i = 0; i < x.length; i += 16) {
      const oa = a, ob = b, oc = c, od = d;
      a = ff(a, b, c, d, x[i], 7, -680876936); d = ff(d, a, b, c, x[i + 1], 12, -389564586);
      c = ff(c, d, a, b, x[i + 2], 17, 606105819); b = ff(b, c, d, a, x[i + 3], 22, -1044525330);
      a = ff(a, b, c, d, x[i + 4], 7, -176418897); d = ff(d, a, b, c, x[i + 5], 12, 1200080426);
      c = ff(c, d, a, b, x[i + 6], 17, -1473231341); b = ff(b, c, d, a, x[i + 7], 22, -45705983);
      a = ff(a, b, c, d, x[i + 8], 7, 1770035416); d = ff(d, a, b, c, x[i + 9], 12, -1958414417);
      c = ff(c, d, a, b, x[i + 10], 17, -42063); b = ff(b, c, d, a, x[i + 11], 22, -1990404162);
      a = ff(a, b, c, d, x[i + 12], 7, 1804603682); d = ff(d, a, b, c, x[i + 13], 12, -40341101);
      c = ff(c, d, a, b, x[i + 14], 17, -1502002290); b = ff(b, c, d, a, x[i + 15], 22, 1236535329);
      a = gg(a, b, c, d, x[i + 1], 5, -165796510); d = gg(d, a, b, c, x[i + 6], 9, -1069501632);
      c = gg(c, d, a, b, x[i + 11], 14, 643717713); b = gg(b, c, d, a, x[i], 20, -373897302);
      a = gg(a, b, c, d, x[i + 5], 5, -701558691); d = gg(d, a, b, c, x[i + 10], 9, 38016083);
      c = gg(c, d, a, b, x[i + 15], 14, -660478335); b = gg(b, c, d, a, x[i + 4], 20, -405537848);
      a = gg(a, b, c, d, x[i + 9], 5, 568446438); d = gg(d, a, b, c, x[i + 14], 9, -1019803690);
      c = gg(c, d, a, b, x[i + 3], 14, -187363961); b = gg(b, c, d, a, x[i + 8], 20, 1163531501);
      a = gg(a, b, c, d, x[i + 13], 5, -1444681467); d = gg(d, a, b, c, x[i + 2], 9, -51403784);
      c = gg(c, d, a, b, x[i + 7], 14, 1735328473); b = gg(b, c, d, a, x[i + 12], 20, -1926607734);
      a = hh(a, b, c, d, x[i + 5], 4, -378558); d = hh(d, a, b, c, x[i + 8], 11, -2022574463);
      c = hh(c, d, a, b, x[i + 11], 16, 1839030562); b = hh(b, c, d, a, x[i + 14], 23, -35309556);
      a = hh(a, b, c, d, x[i + 1], 4, -1530992060); d = hh(d, a, b, c, x[i + 4], 11, 1272893353);
      c = hh(c, d, a, b, x[i + 7], 16, -155497632); b = hh(b, c, d, a, x[i + 10], 23, -1094730640);
      a = hh(a, b, c, d, x[i + 13], 4, 681279174); d = hh(d, a, b, c, x[i], 11, -358537222);
      c = hh(c, d, a, b, x[i + 3], 16, -722521979); b = hh(b, c, d, a, x[i + 6], 23, 76029189);
      a = hh(a, b, c, d, x[i + 9], 4, -640364487); d = hh(d, a, b, c, x[i + 12], 11, -421815835);
      c = hh(c, d, a, b, x[i + 15], 16, 530742520); b = hh(b, c, d, a, x[i + 2], 23, -995338651);
      a = ii(a, b, c, d, x[i], 6, -198630844); d = ii(d, a, b, c, x[i + 7], 10, 1126891415);
      c = ii(c, d, a, b, x[i + 14], 15, -1416354905); b = ii(b, c, d, a, x[i + 5], 21, -57434055);
      a = ii(a, b, c, d, x[i + 12], 6, 1700485571); d = ii(d, a, b, c, x[i + 3], 10, -1894986606);
      c = ii(c, d, a, b, x[i + 10], 15, -1051523); b = ii(b, c, d, a, x[i + 1], 21, -2054922799);
      a = ii(a, b, c, d, x[i + 8], 6, 1873313359); d = ii(d, a, b, c, x[i + 15], 10, -30611744);
      c = ii(c, d, a, b, x[i + 6], 15, -1560198380); b = ii(b, c, d, a, x[i + 13], 21, 1309151649);
      a = ii(a, b, c, d, x[i + 4], 6, -145523070); d = ii(d, a, b, c, x[i + 11], 10, -1120210379);
      c = ii(c, d, a, b, x[i + 2], 15, 718787259); b = ii(b, c, d, a, x[i + 9], 21, -343485551);
      a = add32(a, oa); b = add32(b, ob); c = add32(c, oc); d = add32(d, od);
    }
    let hex = '';
    for (const v of [a, b, c, d]) {
      for (let i = 0; i < 4; i++) hex += ((v >> (i * 8)) & 0xff).toString(16).padStart(2, '0');
    }
    return hex;
  }

  function httpPost(url, body) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method: 'POST', url,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          data: body, timeout: 15000,
          onload: (r) => resolve({ ok: r.status >= 200 && r.status < 300, status: r.status, text: r.responseText }),
          onerror: () => reject(new Error('网络错误')),
          ontimeout: () => reject(new Error('超时')),
        });
        return;
      }
      fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
        .then((r) => r.text().then((text) => resolve({ ok: r.ok, status: r.status, text })))
        .catch(reject);
    });
  }

  async function translateBatch(texts) {
    const out = [];
    if (settings.engine === 'google') {
      for (const src of texts) {
        const body = `client=gtx&sl=auto&tl=zh-CN&dt=t&q=${encodeURIComponent(src)}`;
        const r = await httpPost('https://translate.googleapis.com/translate_a/single', body);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const data = JSON.parse(r.text);
        out.push(data[0].map((seg) => seg[0]).join(''));
      }
      return out;
    }
    if (settings.engine === 'mymemory') {
      for (const src of texts) {
        const body = `q=${encodeURIComponent(src)}&langpair=${encodeURIComponent('en|zh-CN')}`;
        const r = await httpPost('https://api.mymemory.translated.net/get', body);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        out.push(JSON.parse(r.text).responseData.translatedText);
      }
      return out;
    }
    return texts;
  }

  async function machineTranslate(nodes) {
    const pending = [];
    let count = 0;
    for (const n of nodes) {
      if (translatedNodes.has(n)) continue;
      const t = n.nodeValue.trim();
      if (!translatable(t)) continue;
      pending.push(n);
    }
    for (let i = 0; i < pending.length; i += 8) {
      const chunk = pending.slice(i, i + 8);
      const texts = chunk.map((n) => n.nodeValue.trim());
      const key = (k) => `${settings.engine}:${md5(k)}`;
      const todo = [...new Set(texts.filter((t) => !cache.has(key(t))))];
      if (todo.length) {
        const results = await translateBatch(todo);
        todo.forEach((t, idx) => cache.set(key(t), results[idx]));
      }
      for (const n of chunk) {
        if (translatedNodes.has(n)) continue;
        const t = n.nodeValue.trim();
        const zh = cache.get(key(t));
        if (!zh || zh === t) continue;
        translatedNodes.add(n);
        records.push({ kind: 'text', node: n, orig: n.nodeValue });
        n.nodeValue = zh;
        count++;
      }
      await sleep(120);
    }
    return count;
  }

  /* =========================================================================
   * 7. 入口
   * ====================================================================== */
  let translating = false;

  async function translateDocument() {
    if (translating) return 0;
    translating = true;
    try {
      let count = 0;
      const nodes = collectTextNodes(document.body || document.documentElement);
      count += translateNodes(nodes);
      count += translateAnchors();
      const title = document.title;
      if (!titleTranslated && title) {
        const zh = lookup(title.trim());
        if (zh) {
          records.push({ kind: 'title', orig: title });
          document.title = zh;
          titleTranslated = true;
          count++;
        }
      }
      if (settings.engine !== 'off' && nodes.length) {
        try {
          count += await machineTranslate(nodes);
        } catch (e) {
          if (ui) ui.log('在线翻译失败：' + e.message + '（已跳过，界面词库仍然生效）', 'err');
        }
      }
      if (ui) ui.setStatus(count);
      return count;
    } finally {
      translating = false;
    }
  }

  /* =========================================================================
   * 8. 小面板 + 自动跟随
   * ====================================================================== */
  let ui = null;

  function buildUI() {
    if (document.querySelector('#ehzh-host')) return;
    const host = document.createElement('div');
    host.id = 'ehzh-host';
    host.dataset.tone = 'idle';
    host.innerHTML = `
      <div class="ehzh-bar">
        <span class="ehzh-brand">
          <svg class="ehzh-mark" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/>
            <path d="m22 22-5-10-5 10"/><path d="M14 18h6"/>
          </svg>
          <span class="ehzh-title">汉化</span>
        </span>
        <span class="ehzh-actions">
          <button type="button" class="ehzh-primary" data-act="now" title="手动翻译当前页面">翻译</button>
          <button type="button" data-act="undo" title="撤销本页所有翻译">撤销</button>
          <button type="button" class="ehzh-icon" data-act="cfg" title="翻译设置" aria-label="翻译设置" aria-expanded="false">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </button>
          <button type="button" class="ehzh-icon" data-act="hide" title="隐藏面板（双击页面空白处恢复）" aria-label="隐藏面板">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </span>
      </div>
      <div class="ehzh-cfg" hidden>
        <label class="ehzh-cfg-row">
          <span>自动翻译</span>
          <input type="checkbox" class="ehzh-switch" data-cfg="auto" />
        </label>
        <label class="ehzh-cfg-row">
          <span>机翻兜底</span>
          <select class="ehzh-select" data-cfg="engine">
            <option value="off">关闭（仅词库）</option>
            <option value="google">Google 翻译</option>
            <option value="mymemory">MyMemory</option>
          </select>
        </label>
      </div>
      <div class="ehzh-status-row">
        <span class="ehzh-dot" aria-hidden="true"></span>
        <div class="ehzh-out">就绪</div>
      </div>`;
    Object.assign(host.style, {
      position: 'fixed', left: '14px', bottom: '14px', zIndex: '2147483646',
      background: 'rgba(20, 20, 22, 0.92)', color: '#f4f4f5',
      border: '1px solid rgba(255, 255, 255, 0.08)',
      borderRadius: '14px', padding: '9px 10px 8px',
      fontSize: '12px', lineHeight: '1.45',
      fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
      boxShadow: '0 20px 48px -12px rgba(0, 0, 0, 0.68), inset 0 1px 0 rgba(255, 255, 255, 0.08)',
      backdropFilter: 'blur(20px) saturate(160%)',
      WebkitBackdropFilter: 'blur(20px) saturate(160%)',
      minWidth: '210px', maxWidth: '280px', userSelect: 'none', boxSizing: 'border-box',
    });
    const st = document.createElement('style');
    st.textContent = `
      #ehzh-host,#ehzh-host *{box-sizing:border-box}
      #ehzh-host .ehzh-bar{display:flex;align-items:center;gap:8px;margin-bottom:7px;cursor:move}
      #ehzh-host .ehzh-brand{display:inline-flex;align-items:center;gap:6px;margin-right:auto;color:#f4f4f5;white-space:nowrap}
      #ehzh-host .ehzh-mark{color:#a1a1aa;flex:none}
      #ehzh-host .ehzh-title{font-size:12px;font-weight:600;letter-spacing:-0.01em}
      #ehzh-host .ehzh-actions{display:inline-flex;align-items:center;gap:4px}
      #ehzh-host button{all:unset;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;height:24px;padding:0 9px;border-radius:7px;font-size:11px;font-weight:500;background:rgba(255,255,255,.06);color:#e4e4e7;border:1px solid rgba(255,255,255,.08);transition:background 140ms cubic-bezier(.22,1,.36,1),border-color 140ms ease,color 140ms ease,transform 100ms ease}
      #ehzh-host button:hover{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.16);color:#fff}
      #ehzh-host button:active{transform:scale(.96)}
      #ehzh-host button:focus-visible,#ehzh-host select:focus-visible,#ehzh-host input:focus-visible{outline:2px solid #60a5fa;outline-offset:1px}
      #ehzh-host button.ehzh-primary{background:#f4f4f5;color:#09090b;border-color:transparent;font-weight:600}
      #ehzh-host button.ehzh-primary:hover{background:#fff;color:#09090b}
      #ehzh-host button.ehzh-icon{width:24px;padding:0;background:transparent;border-color:transparent;color:#71717a}
      #ehzh-host button.ehzh-icon:hover{background:rgba(255,255,255,.08);color:#f4f4f5}
      #ehzh-host button.ehzh-icon.is-active{background:rgba(59,130,246,.14);border-color:rgba(96,165,250,.3);color:#60a5fa}
      #ehzh-host .ehzh-cfg{display:flex;flex-direction:column;gap:6px;margin-bottom:7px;padding:7px 8px;border-radius:9px;background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.06)}
      #ehzh-host .ehzh-cfg[hidden]{display:none}
      #ehzh-host .ehzh-cfg-row{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;color:#a1a1aa}
      #ehzh-host .ehzh-switch{position:relative;appearance:none;-webkit-appearance:none;width:28px;height:16px;margin:0;border-radius:999px;background:rgba(255,255,255,.13);border:1px solid rgba(255,255,255,.08);cursor:pointer;transition:background 150ms ease,border-color 150ms ease}
      #ehzh-host .ehzh-switch::after{content:"";position:absolute;top:2px;left:2px;width:10px;height:10px;border-radius:50%;background:#d4d4d8;transition:transform 150ms cubic-bezier(.22,1,.36,1),background 150ms ease}
      #ehzh-host .ehzh-switch:checked{background:#3b82f6;border-color:#3b82f6}
      #ehzh-host .ehzh-switch:checked::after{transform:translateX(12px);background:#fff}
      #ehzh-host .ehzh-select{height:24px;padding:0 6px;border-radius:6px;background:rgba(0,0,0,.35);color:#f4f4f5;border:1px solid rgba(255,255,255,.09);font:inherit;font-size:11px;cursor:pointer}
      #ehzh-host .ehzh-select option{background:#18181b;color:#f4f4f5}
      #ehzh-host .ehzh-status-row{display:flex;align-items:center;gap:6px;padding:4px 8px;border-radius:8px;background:rgba(0,0,0,.26);border:1px solid rgba(255,255,255,.05);min-height:24px}
      #ehzh-host .ehzh-dot{width:6px;height:6px;border-radius:50%;flex:none;background:#71717a;transition:background 160ms ease,box-shadow 160ms ease}
      #ehzh-host[data-tone="ok"] .ehzh-dot{background:#34d399;box-shadow:0 0 0 3px rgba(52,211,153,.14)}
      #ehzh-host[data-tone="err"] .ehzh-dot{background:#f87171;box-shadow:0 0 0 3px rgba(248,113,113,.14)}
      #ehzh-host[data-tone="busy"] .ehzh-dot{background:#60a5fa;box-shadow:0 0 0 3px rgba(96,165,250,.18)}
      #ehzh-host .ehzh-out{color:#a1a1aa;font-size:11px;font-variant-numeric:tabular-nums;word-break:break-word;flex:1;min-width:0}
      #ehzh-host[data-tone="ok"] .ehzh-out{color:#d4d4d8}
      #ehzh-host[data-tone="err"] .ehzh-out{color:#fca5a5}
    `;
    host.appendChild(st);
    (document.body || document.documentElement).appendChild(host);

    const out = host.querySelector('.ehzh-out');
    const cfgBox = host.querySelector('.ehzh-cfg');
    const autoInp = host.querySelector('[data-cfg="auto"]');
    const engineSel = host.querySelector('[data-cfg="engine"]');
    if (autoInp) autoInp.checked = Boolean(settings.auto);
    if (engineSel) engineSel.value = ['off', 'google', 'mymemory'].includes(settings.engine) ? settings.engine : 'off';

    ui = {
      log(msg, kind = 'info') {
        out.textContent = msg;
        host.dataset.tone = kind === 'err' ? 'err' : kind === 'ok' ? 'ok' : kind === 'busy' ? 'busy' : 'idle';
      },
      setStatus(n) {
        out.textContent = n > 0 ? `已翻译 ${n} 处` : '没有可翻译的界面文案';
        host.dataset.tone = n > 0 ? 'ok' : 'idle';
      },
    };
    if (autoInp) {
      autoInp.addEventListener('change', () => {
        settings.auto = autoInp.checked;
        store.set('settings', settings);
        ui.log(settings.auto ? '已开启自动翻译' : '已关闭自动翻译', 'info');
        if (settings.auto) translateDocument().catch(() => {});
      });
    }
    if (engineSel) {
      engineSel.addEventListener('change', () => {
        settings.engine = engineSel.value;
        store.set('settings', settings);
        ui.log(settings.engine === 'off' ? '已切换为仅内置词库' : `机翻兜底：${settings.engine}`, 'info');
      });
    }
    host.addEventListener('click', async (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'now') {
        ui.log('翻译中…', 'busy');
        try {
          const n = await translateDocument();
          ui.log(`本次翻译 ${n} 处`, 'ok');
        } catch (err) {
          ui.log('翻译失败：' + err.message, 'err');
        }
      } else if (act === 'undo') {
        revertAll();
        ui.log('已撤销', 'info');
      } else if (act === 'cfg') {
        const opening = cfgBox.hidden;
        cfgBox.hidden = !opening;
        btn.classList.toggle('is-active', opening);
        btn.setAttribute('aria-expanded', opening ? 'true' : 'false');
      } else if (act === 'hide') {
        host.style.display = 'none';
        document.addEventListener('dblclick', () => { host.style.display = ''; }, { once: true });
      }
    });

    const bar = host.querySelector('.ehzh-bar');
    let drag = null;
    bar.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      drag = { x: e.clientX, y: e.clientY, left: host.offsetLeft, top: host.offsetTop };
      bar.setPointerCapture(e.pointerId);
    });
    bar.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const maxX = Math.max(0, window.innerWidth - host.offsetWidth);
      const maxY = Math.max(0, window.innerHeight - host.offsetHeight);
      host.style.left = Math.max(0, Math.min(maxX, drag.left + e.clientX - drag.x)) + 'px';
      host.style.top = Math.max(0, Math.min(maxY, drag.top + e.clientY - drag.y)) + 'px';
      host.style.bottom = 'auto';
    });
    bar.addEventListener('pointerup', () => { drag = null; });
  }

  let timer = null;
  function scheduleTranslate() {
    if (!settings.auto) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (settings.auto) translateDocument().catch(() => {});
    }, 450);
  }

  function watchMutations() {
    const mo = new MutationObserver((muts) => {
      if (!settings.auto) return;
      for (const m of muts) {
        if (m.type !== 'childList') continue;
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.id === 'ehzh-host' || (node.closest && node.closest('#ehzh-host'))) continue;
          if (node.closest && node.closest('.nbw')) continue;
          scheduleTranslate();
          return;
        }
      }
    });
    mo.observe(document.body || document.documentElement, { childList: true, subtree: true });
  }

  function boot() {
    if (!document.body) {
      setTimeout(boot, 300);
      return;
    }
    buildUI();
    if (settings.auto) {
      translateDocument().catch(() => {});
    }
    watchMutations();
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      DICT, PATTERNS, lookup, translateDocument, revertAll, collectTextNodes,
      translateAnchors, translateNodes, translatable, md5, EXCLUDE, isExcluded,
      __settings: settings,
    };
  } else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
