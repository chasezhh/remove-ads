/*
 * tieba_strip_ad.js
 * 百度贴吧原生广告 item 删除脚本（Shadowrocket / Surge 通用）
 *
 * 目标响应：tiebac.baidu.com 的 /c/f/excellent/personalized（推荐页）
 *           /c/f/frs/page（进吧页/详情页）
 *           /c/f/frs/generalTabList（Tab 列表页）
 *           /c/f/frs/threadlist（吧内帖子列表页，翻页加载），均为 format=protobuf
 * 形态：gzip 包裹的 protobuf 二进制，feed 列表里混排一条 card_type=bear 的
 *       穿山甲(csj)原生广告；广告特征以明文 JSON 字符串嵌在 length-delimited 字段里。
 *
 * 做法：不依赖 .proto，按 wire format 盲解析成字段树；
 *       只沿「包含广告特征」的分支下钻，其余字段 raw 原样透传（最小改写）；
 *       找到最深层、且确实是 message 的广告 item 字段，整段删除；
 *       自底向上重算所有受影响祖先的 length 前缀。
 *
 * 安全边界：任何一步解析失败 / 结构自检不过 / 删除数量异常 -> $done({}) 原样放行。
 *
 */

/* ------------------------------------------------------------------ *
 * 可调参数
 * ------------------------------------------------------------------ */
var AD_MARKS = [
  // strong：广告专属字段名/来源，命中任意一个才算广告
  { key: 'src_csj',      strong: true,  s: '"source":"csj"' },
  { key: 'ad_src_type',  strong: true,  s: '"ad_source_type"' },
  { key: 'ad_show',      strong: true,  s: 'ad_show_type' },
  { key: 'ad_click',     strong: true,  s: 'ad_click_type' },
  { key: 'ad_feedback',  strong: true,  s: 'ad_feedback_type' },
  { key: 'ad_bear',      strong: true,  s: 'ad_bear_source' },
  // 广点通（GDT）投放的广告：点击跳转与广告落地 scheme，正常帖子不会出现
  // 2026-12-06 新增：小红书等 GDT 广告的 source 字段为空，只靠上面 6 个特征会漏判
  { key: 'gdt_click',    strong: true,  s: 'c.gdt.qq.com/gdt_click.fcg' },
  { key: 'vendor_ad',    strong: true,  s: 'tieba://vendor/ad/max' },
  // 卡片类型键值对（protobuf KV：\x0a<len>"card_type"\x12<len>"bear"）
  // 2026-12-06 新增：两份抓包的广告 item 均命中，正常帖子 0 命中（帖子只有 normal / video），
  // 比 scheme 类特征更稳——广告平台换跳转字段时卡片类型通常不变。
  { key: 'card_bear',    strong: true,  s: 'card_type\x12\x04bear' },
  { key: 'biz_bear',     strong: true,  s: 'business_type\x12\x04bear' },
  { key: 'card_afd',     strong: true,  s: 'card_type\x12\x03afd' },
  // 2026-12-06 新增：穿山甲 API 广告的卡片类型（实测淘宝双12 那条广告）
  { key: 'card_apiad',   strong: true,  s: 'card_type\x12\x05apiAd' },
  { key: 'biz_csjapi',   strong: true,  s: 'business_type\x12\x06csjAPI' },
  { key: 'biz_afd',      strong: true,  s: 'business_type\x12\x03afd' },
  // weak：辅助交叉验证，单独出现不作为删除依据
  { key: 'bear',         strong: false, s: 'bear' },
  { key: 'ad_title',     strong: false, s: 'ad_title' },
  { key: 'ad_id',        strong: false, s: '"ad_id"' },
  { key: 'p3sign',       strong: false, s: 'p3-sign.douyinpic.com' },
  { key: 'extra_param',  strong: false, s: 'extra_param' },
  { key: 'brand_name',   strong: false, s: '"brand_name"' },
  { key: 'play_cmd',     strong: false, s: 'play_cmd_scheme' }
];

var MIN_ITEM_BYTES = 100;      // 广告 item 至少这么大
/* 2026-12-06 调整：原 20000 会漏掉广点通大卡片（实测小红书广告 item 达 54078B，
 * 卡在阈值上删不掉，反而递归进去只删了内部 1218B 的日志子字段，外壳留下 → 广告照常显示）。
 * 现放宽到 500000，真正的「防误删整个列表」改由下面的 looksLikeContainer() 结构判定负责。 */
var MAX_ITEM_BYTES = 500000;   // 绝对上限兜底，防止异常巨型字段
var MAX_REMOVE     = 10;       // 单次最多删几条，异常即整体放弃
var MIN_DISTINCT   = 2;        // 至少命中 2 个不同特征
var MAX_DEPTH      = 12;       // 递归深度上限（放宽：广告 item 可能嵌得较深）
/* 容器判定：子字段数达到该值且存在重复字段号，视为「列表容器」，绝不整段删除。
 * 实测：列表容器 52 个子字段（含 12×fn2 / 13×fn7 / 10×fn40），广告 item 只有 2 个子字段。
 * 【不要放宽】2026-12-06 实测：放宽到 8 后「只有 3~7 条 item 的列表容器」会被整段删除，
 * 导致整页 feed 被删空（输出 0 字节）。4 是经过两份真实抓包验证的安全值。 */
var CONTAINER_MIN_CHILDREN = 4;

/* 【已撤回的改动，勿重新启用】
 * 曾尝试「命中广告专属特征时无视 hasPostIdentity 保护」，用于处理「伪装成帖子的广告」。
 * 实测证明这是错的：列表容器同时含 tid（装着帖子）和专属特征（装着广告），
 * 覆盖后整页 feed 会被删空。且两份抓包 24 条帖子对专属特征 0 命中、
 * 2 条广告均不带 tid/fid——该场景在真实数据中并不存在。 */

/* 诊断记录：本次实际删除了哪些字段（供本地测试 / 手机端日志排查） */
var LAST_REMOVED   = [];

/* 诊断记录：本次「有特征但被判定拦住」的候选字段及拦截原因。
 * 用于定位「特征命中 N 处却一条都没删」——没有它就只能猜。 */
var LAST_REJECTED  = [];

/* body 回写类型：'auto' = 跟随 $response.body 原始类型（默认，最稳）
 * 真机「请求命中+删除成功但页面空白」即回写类型不匹配所致：读进来 string 就必须写回 string。
 * 若 auto 仍异常，可强制 true(binary string) 或 false(Uint8Array) 手动试。 */
var BODY_AS_STRING = 'auto';

/* 验证期建议保持 true：每次命中 personalized 会弹一条通知，直接告诉你结果或失败原因。
 * 已验证可用（2026-12-06 真机确认可过滤广告），改成 false 关闭通知。
 * 若后续广告又出现/规则失效，临时改回 true 即可重新诊断。 */
var DEBUG = false;  // 正式版：定位真机"没数据"问题已完成（header 三件套修复），关闭通知

/* 诊断版本号：真机抓包时从 X-Tieba-Diag 响应头即可确认跑的是哪一版脚本，
 * 不再依赖手工抄写弹窗通知。 */
var SCRIPT_VERSION = '20261206diag1';

/* 响应阶段统一出口：任何情况下都写入 X-Tieba-Diag 响应头，
 * 用户只需抓一次 .chls 发回，即可读出脚本真实执行情况。 */
function doneResp(opts, diag) {
  var o = copyObj(opts || {});
  var h = copyObj(o.headers || ($response && $response.headers) || {});
  h['X-Tieba-Diag'] = SCRIPT_VERSION + '|' + diag;
  o.headers = h;
  $done(o);
}

/* ------------------------------------------------------------------ *
 * 基础字节工具（ES5 / JavaScriptCore 兼容，不用 BigInt / TextEncoder）
 * ------------------------------------------------------------------ */
function asciiBytes(s) {
  var a = new Uint8Array(s.length);
  for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0xff;
  return a;
}

function toUint8Array(v) {
  if (v == null) return null;
  if (typeof Uint8Array !== 'undefined' && v instanceof Uint8Array) return v;
  if (typeof ArrayBuffer !== 'undefined' && v instanceof ArrayBuffer) return new Uint8Array(v);
  if (typeof v === 'string') {
    var a = new Uint8Array(v.length);
    for (var i = 0; i < v.length; i++) a[i] = v.charCodeAt(i) & 0xff;
    return a;
  }
  if (typeof v === 'object' && typeof v.length === 'number') {
    var b = new Uint8Array(v.length);
    for (var j = 0; j < v.length; j++) b[j] = v[j] & 0xff;
    return b;
  }
  return null;
}

function toBinaryString(bytes) {
  var parts = [], CHUNK = 0x8000;
  for (var i = 0; i < bytes.length; i += CHUNK) {
    var sub = bytes.subarray(i, i + CHUNK);
    parts.push(String.fromCharCode.apply(null, Array.prototype.slice.call(sub)));
  }
  return parts.join('');
}

function concatParts(parts) {
  var n = 0, i;
  for (i = 0; i < parts.length; i++) n += parts[i].length;
  var out = new Uint8Array(n), p = 0;
  for (i = 0; i < parts.length; i++) { out.set(parts[i], p); p += parts[i].length; }
  return out;
}

function readVarint(b, p, end) {
  var v = 0, mul = 1, i = p, guard = 0;
  while (i < end) {
    var c = b[i++];
    v += (c & 0x7f) * mul;
    if ((c & 0x80) === 0) return { ok: true, value: v, next: i };
    mul *= 128;
    if (++guard > 6) return { ok: false };
  }
  return { ok: false };
}

function writeVarint(v) {
  var out = [];
  if (v === 0) return new Uint8Array([0]);
  while (v > 0) {
    var c = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) c |= 0x80;
    out.push(c);
  }
  return new Uint8Array(out);
}

/* 严格解析一个 message 区间；任何异常返回 null（调用方据此 fail-open） */
function parseFields(b, p, end) {
  var fields = [], i = p;
  while (i < end) {
    var start = i;
    var t = readVarint(b, i, end);
    if (!t.ok) return null;
    var fn = Math.floor(t.value / 8), wt = t.value % 8;
    if (fn < 1 || fn > 1048576) return null;
    if (wt !== 0 && wt !== 1 && wt !== 2 && wt !== 5) return null;

    var payloadStart = -1, payloadEnd = -1, j = t.next;
    if (wt === 0) {
      var v = readVarint(b, j, end);
      if (!v.ok) return null;
      i = v.next;
    } else if (wt === 1) {
      i = j + 8;
    } else if (wt === 5) {
      i = j + 4;
    } else {
      var l = readVarint(b, j, end);
      if (!l.ok || l.value > end - l.next) return null;
      payloadStart = l.next;
      payloadEnd = l.next + l.value;
      i = payloadEnd;
    }
    if (i > end) return null;
    fields.push({
      start: start, end: i,
      tagEnd: t.next, payloadStart: payloadStart, payloadEnd: payloadEnd,
      fn: fn, wt: wt,
      raw: b.subarray(start, i)
    });
  }
  return fields;
}

function indexOfAll(b, nd) {
  var res = [], n = nd.length, lim = b.length - n, i, j;
  if (n === 0) return res;
  for (i = 0; i <= lim; i++) {
    if (b[i] !== nd[0]) continue;
    for (j = 1; j < n; j++) if (b[i + j] !== nd[j]) break;
    if (j === n) res.push(i);
  }
  return res;
}

function collectMarks(b) {
  var out = [], i, q;
  for (i = 0; i < AD_MARKS.length; i++) {
    var spec = AD_MARKS[i], pos = indexOfAll(b, asciiBytes(spec.s));
    for (q = 0; q < pos.length; q++) {
      out.push({ pos: pos[q], key: spec.key, strong: spec.strong });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 核心：递归改写
 * ------------------------------------------------------------------ */
/* 列表容器判定：payload 能解析成 message、子字段数 >= CONTAINER_MIN_CHILDREN
 * 且存在重复字段号（repeated item 的典型特征）→ 视为容器，绝不整段删除。
 * 这是替代原「靠 size 上限防误删」的结构化保护：广告 item 通常只有 1~3 个子字段，
 * 而 feed 列表容器有几十个且字段号重复。 */
function looksLikeContainer(childFields) {
  if (!childFields || childFields.length < CONTAINER_MIN_CHILDREN) return false;
  var seen = {}, i;
  for (i = 0; i < childFields.length; i++) {
    var fn = childFields[i].fn;
    if (seen[fn]) return true;
    seen[fn] = 1;
  }
  return false;
}

/* 广告 item 例外：部分广告 item 的子字段数很多（18~30 个、字段号重复），
 * 会误触发 looksLikeContainer（防整页删空）。
 * 实测 13 份响应、31 个「含 strong + 无帖子 card_type + 无吧名」的容器候选中：
 *   - 所有 29 个真广告 item 的顶层都同时含 fn29 与 fn30（广告素材容器）
 *   - 2 个真列表容器（fn9 聚合壳 / fn2 feed 列表）都不含此组合
 * fn29+fn30 是广告 item 内部结构特征，列表容器没有 → 用它做精确区分。
 * 双保险：整体无帖子 card_type / 吧名，且顶层字段数不超过 AD_ITEM_MAX_FIELDS
 * （真 feed 列表有 49~65 个不同字段号，远超此值）。 */
var AD_ITEM_MAX_DISTINCT_FIELDS = 12;
function isAdAggregate(payload, childFields) {
  if (!childFields || childFields.length < CONTAINER_MIN_CHILDREN) return false;
  if (hasPostCardType(payload) || hasBarName(payload)) return false;
  var seen = {}, distinct = 0, i;
  for (i = 0; i < childFields.length; i++) {
    if (!seen[childFields[i].fn]) {
      seen[childFields[i].fn] = 1;
      distinct++;
    }
  }
  /* 形态 A：fn29+fn30 的 fn10 类广告 —— strong 分散在多个子字段，distinct 较小。
   * 真广告 item 顶层带 fn30（广告位标识），列表容器没有它。
   * 至少 4 个子字段含 strong（实测 6~7 个，留 2 个余量），
   * 防止「fn29/fn30 壳 + 少量广告 + 大量普通内容」的混合容器被误删。 */
  if (seen[29] && seen[30] && distinct <= AD_ITEM_MAX_DISTINCT_FIELDS) {
    var strongChildren = 0;
    for (i = 0; i < childFields.length; i++) {
      var subA = payload.subarray(childFields[i].payloadStart, childFields[i].payloadEnd);
      if (collectMarks(subA).some(function (m) { return m.strong; })) strongChildren++;
    }
    if (strongChildren >= 4) return true;
  }

  /* 【2026-12-06 新增】形态 B：fn33 类聚合广告。
   * 实测 frs/page、personalized 的聚合广告 item（fn33 高达 146~168KB）：
   *   顶层有 56~57 个不同字段号 → 会误触发 looksLikeContainer；
   *   但强特征全部集中在唯一一个巨型 fn33 里（14~23 个 strong，占体积 98~99%），
   *   且整体无帖子 card_type、无吧名。正常帖子 item 绝无此结构。
   * 不删它就会只删内部 fn33、留下 3KB 的广告 item 空壳，客户端照样渲染广告位。
   * 全量扫描 1340 个 item，此判据仅命中 3 条，全部是真广告。 */
  if (seen[30]) {
    for (i = 0; i < childFields.length; i++) {
      var subB = payload.subarray(childFields[i].payloadStart, childFields[i].payloadEnd);
      var marksB = collectMarks(subB), strongB = 0;
      for (var q = 0; q < marksB.length; q++) if (marksB[q].strong) strongB++;
      var ratio = (childFields[i].end - childFields[i].start) / payload.length;
      /* 【2026-12-06 调整】ratio 阈值 0.8 → 0.6 → 0.5。
       * 实测 frs/page 最新页样本：广告 item 4409B，fn33 素材块 3076B 占 69.8%；
       * 精华 Tab 页样本（jh_*）：同样淘宝双12广告，但多了一个 872B 的 fn15 字段
       * （精华页特有），fn33 3291B 仅占 59.6%，卡在 0.6 阈值外 → 只删 fn33
       * 留下空壳 item（items 128→128 不变），广告位照常渲染。
       * 全量 19 份样本扫描：ratio 在 0.45~0.6 且满足三重保护的候选仅这 2 条
       * 精华页真广告（18 strong、无帖子 card_type、无吧名），降到 0.5 不误伤。
       * 仍保留 strong>=4 + fn30 + 无帖子/吧名三重保护。 */
      if (strongB >= 4 && ratio > 0.5) return true;
    }
  }

  /* 【2026-12-06 新增】形态 C：多条广告打包的聚合 item（fn1 重复壳）。
   * 实测吧内页 frsCollections 的 #60：345KB，顶层 5 个 fn1、每个 53~79KB 各自是一条
   * 完整广告（内部 fn29+fn30 + fn36 素材），彼此字段号完全相同 → 触发 looksLikeContainer。
   * 判据：顶层 2~20 个子字段、每个都含 strong、整体无帖子 card_type / 吧名。
   * 与形态 B 互补：B 是「一个巨型子字段」，C 是「多个广告子字段」。
   * 不整段删就只会删掉 5 个 fn1、留下 4B 的空壳 item，广告位照样占位。
   * 全量扫描 1467 个 item，此判据仅命中 6 条，逐条核实全部是真广告。 */
  if (childFields.length >= 2 && childFields.length <= 20) {
    var allAd = true;
    for (i = 0; i < childFields.length; i++) {
      var subC = payload.subarray(childFields[i].payloadStart, childFields[i].payloadEnd);
      /* 【安全收紧 2026-12-06】不能只靠 strong 字符串：ad_show_type / ad_click_type
       * 这类埋点字段也会出现在正常帖子的统计信息里。真机曾出现「最新 Tab 页」整页
       * 每条帖子都被判成广告、列表被删空（页面无数据）。因此额外要求每个子字段
       * 都带 fn29+fn30 广告素材容器结构——正常帖子的埋点绝无此结构。
       * 已核实：被本判据命中的 6 条真广告全部满足。 */
      var has29 = false, has30 = false;
      var subFields = parseFields(subC, 0, subC.length);
      if (!subFields) { allAd = false; break; }
      for (var t = 0; t < subFields.length; t++) {
        if (subFields[t].fn === 29) has29 = true;
        if (subFields[t].fn === 30) has30 = true;
      }
      if (!has29 || !has30 ||
          !collectMarks(subC).some(function (m) { return m.strong; })) {
        allAd = false;
        break;
      }
    }
    if (allAd) return true;
  }
  return false;
}

/* 【反向保护 v2】以 card_type 区分帖子与广告，不再用 tid/fid。
 *
 * 2026-12-06 修正：原实现「含 tid/fid 即视为帖子、绝不删除」是错的——
 * 新抓包实测广告 item 也会带 tid/fid（5 条广告里 3 条带），导致整条广告被误拦、
 * 表现为「特征命中 N 处但没定位到可删 item」。
 *
 * 改用 card_type 判定（5 份响应全量统计，共 257 个 item）：
 *   广告 card_type：bear(2) / afd(2) / apiAd(1)  —— strong 特征数 6~10
 *   帖子 card_type：normal(49) / video(8) / question(1) / commentForwardCard(3)
 *                                                    —— strong 特征数全部为 0
 * 两者完全分离，无重叠。
 *
 * 判定规则：
 *   1) payload 内出现「帖子专属 card_type 值」→ 视为帖子，绝不整段删除；
 *   2) 列表容器本身不含 card_type KV（它是 item 的父级），因此不受影响、仍可下钻。
 * 注意：仍只阻止「删除本字段」，不阻止递归。 */
var POST_CARD_TYPES = [
  'card_type\x12\x06normal',
  'card_type\x12\x05video',
  'card_type\x12\x08question',
  'card_type\x12\x13commentForwardCard'
];

/* 兼容保留：tid/fid 仅用于诊断展示，不再参与删除判定 */
var POST_IDENTITY = ['\x0a\x03tid\x12', '\x0a\x03fid\x12'];

function hasPostCardType(payload) {
  var i;
  for (i = 0; i < POST_CARD_TYPES.length; i++) {
    if (indexOfAll(payload, asciiBytes(POST_CARD_TYPES[i])).length > 0) return true;
  }
  return false;
}

function hasPostIdentity(payload) {
  var i;
  for (i = 0; i < POST_IDENTITY.length; i++) {
    if (indexOfAll(payload, asciiBytes(POST_IDENTITY[i])).length > 0) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * 【反向保护 v3】吧名（bar name）判定 —— 独立于 card_type 的第二道保险
 * ------------------------------------------------------------------ *
 * 为什么需要：card_type 是「卡片类型」，若广告平台新增一种卡片类型且恰好与帖子
 * 同名，单靠 card_type 会失去保护。吧名是「这条内容属于哪个吧」，广告没有归属吧，
 * 因此是语义上更硬的判据。
 *
 * 实测（5 份 personalized 响应，共 58 条帖子 + 5 条广告）：
 *   帖子 58/58 命中（覆盖率 100%）—— .155.2 命中 56，fname/forum_name 命中 2
 *   广告  0/5  命中 —— 两种载体均为零
 *
 * 吧名有两种载体，必须都检测才能做到 100%：
 *   A) .155.2（主要载体）：item 顶层 fn=155 的子字段 2，值为纯吧名。
 *      实测与 fid 严格一一对应：fid=230263→"北京公交"、254697→"kimi"、
 *      2464803→"国产手办"、15965047→"守望先锋"。fn=155 整体是「吧信息块」。
 *   B) fname / forum_name KV（仅完整结构帖子）：这类 item 没有 .234 精简 KV，
 *      走 .1.2.x 渲染树，吧名放在 KV 对里（\x0a<len>"fname"\x12<len>值）。
 *
 * 【重要】广告的 fid/tid 是「键存在、值为空」（tid\x12\x00 / fid\x12\x00，
 * 长度前缀为 0）。因此这里对 KV 载体**强制要求值长度 >= 1**，
 * 否则广告的空占位符会被误判成有吧名，导致广告漏删。
 *
 * 【不要改成「广告专属特征可覆盖本保护」】2026-12-06 实测：列表容器同时含吧名
 * （装帖子）和广告特征（装广告），一旦覆盖就会整页 feed 删空。
 * 本保护只阻止「删除本字段」，不阻止递归下钻，因此不影响容器内部的广告定位。
 *
 * 已知取舍：若未来广告为了伪装原生而带上假吧名，本保护会漏删该广告
 * （宁可漏删广告，不可误删帖子）。 */
var BAR_KV_PATTERNS = [
  /* \x0a\x05 "fname" \x12 */
  [0x0a, 0x05, 0x66, 0x6e, 0x61, 0x6d, 0x65, 0x12],
  /* \x0a\x0a "forum_name" \x12 */
  [0x0a, 0x0a, 0x66, 0x6f, 0x72, 0x75, 0x6d, 0x5f, 0x6e, 0x61, 0x6d, 0x65, 0x12]
];

/* 吧名文本判定：长度 1~64 且不含控制字符（UTF-8 中文占多字节，>=0x80 合法） */
function isBarText(raw) {
  if (!raw || raw.length < 1 || raw.length > 64) return false;
  for (var i = 0; i < raw.length; i++) if (raw[i] < 0x20) return false;
  return true;
}

/* 载体 A：结构化判定 item 顶层是否存在 fn=155 且其子字段 2 为非空文本 */
function hasBarName155(payload) {
  var top = parseFields(payload, 0, payload.length);
  if (!top) return false;
  var i, j, inner;
  for (i = 0; i < top.length; i++) {
    if (top[i].fn !== 155 || top[i].wt !== 2) continue;
    inner = parseFields(payload, top[i].payloadStart, top[i].payloadEnd);
    if (!inner) continue;
    for (j = 0; j < inner.length; j++) {
      if (inner[j].fn !== 2 || inner[j].wt !== 2) continue;
      if (isBarText(payload.subarray(inner[j].payloadStart, inner[j].payloadEnd))) return true;
    }
  }
  return false;
}

/* 载体 B：fname / forum_name KV 字节序列，且值长度必须 >= 1 */
function hasBarNameKV(payload) {
  var p, i, j, nd, lenByte;
  for (p = 0; p < BAR_KV_PATTERNS.length; p++) {
    nd = BAR_KV_PATTERNS[p];
    for (i = 0; i + nd.length < payload.length; i++) {
      if (payload[i] !== nd[0]) continue;
      for (j = 1; j < nd.length; j++) if (payload[i + j] !== nd[j]) break;
      if (j !== nd.length) continue;
      lenByte = payload[i + nd.length];
      if (lenByte >= 1 && lenByte <= 64) return true;  // 值非空才算有吧名
    }
  }
  return false;
}

function hasBarName(payload) {
  return hasBarName155(payload) || hasBarNameKV(payload);
}

function rewriteMessage(b, base, marks, depth) {
  var fields = parseFields(b, 0, b.length);
  if (!fields) return { changed: false, removed: 0, bytes: b };

  var out = [], changed = false, removed = 0, k;

  for (k = 0; k < fields.length; k++) {
    var f = fields[k];
    var fStart = base + f.start, fEnd = base + f.end;

    // 收集落在本字段内的特征
    var local = [], seen = {}, hasStrong = false, m;
    for (m = 0; m < marks.length; m++) {
      var mk = marks[m];
      if (mk.pos >= fStart && mk.pos < fEnd) {
        local.push(mk);
        seen[mk.key] = 1;
        if (mk.strong) hasStrong = true;
      }
    }
    var distinct = 0;
    for (var key in seen) if (Object.prototype.hasOwnProperty.call(seen, key)) distinct++;

    if (local.length === 0) { out.push(f.raw); continue; }  // 无关字段原样透传

    if (f.wt !== 2) { out.push(f.raw); continue; }

    var payload = b.subarray(f.payloadStart, f.payloadEnd);
    var childFields = (depth < MAX_DEPTH) ? parseFields(payload, 0, payload.length) : null;

    // 【顺序很重要】先判断本字段自身是否就是那条广告 item。
    // 若先递归删内部子字段，item 外壳会留下，客户端仍可能渲染空白广告位。
    // 防误删整个 feed 列表由 looksLikeContainer() 结构判定负责，size 仅作绝对兜底；
    // hasPostIdentity() 则是反向保护：带 tid/fid 的一律不删。
    var reject = null;
    if (!childFields) {
      reject = 'not-a-message';
    } else if (!hasStrong) {
      reject = 'no-strong-mark';
    } else if (distinct < MIN_DISTINCT) {
      reject = 'distinct<' + MIN_DISTINCT;
    } else if (payload.length < MIN_ITEM_BYTES) {
      reject = 'too-small';
    } else if (payload.length > MAX_ITEM_BYTES) {
      reject = 'too-large';
    } else if (looksLikeContainer(childFields) &&
               !isAdAggregate(payload, childFields)) {
      reject = 'looks-like-container';
    } else if (hasPostCardType(payload)) {
      // 反向保护①：card_type 为 normal/video/question/commentForwardCard 的是真实帖子，
      // 绝不整段删除（实测这 4 种 card_type 的 strong 特征数全部为 0）。
      reject = 'has-post-card-type';
    } else if (hasBarName(payload)) {
      // 反向保护②：带吧名的必是真实帖子（广告没有归属吧，实测 0/5 命中）。
      // 与 card_type 互为独立保险：任一命中即保护，防止广告平台新增卡片类型时失去屏障。
      reject = 'has-bar-name';
    } else if (removed >= MAX_REMOVE) {
      reject = 'max-remove-reached';
    }

    if (!reject) {
      LAST_REMOVED.push({
        offset: base + f.start, size: f.end - f.start,
        depth: depth, fn: f.fn, childCount: childFields.length,
        distinct: distinct, hasStrong: hasStrong
      });
      removed++;
      changed = true;
      continue;  // 整段丢弃：tag + length + payload
    }

    // 记录被拦下的候选（只记最深的那些，避免刷屏）
    if (LAST_REJECTED.length < 12) {
      LAST_REJECTED.push({
        offset: base + f.start, size: f.end - f.start,
        depth: depth, fn: f.fn,
        childCount: childFields ? childFields.length : 0,
        distinct: distinct, hasStrong: hasStrong, reason: reject
      });
    }

    // 否则尝试在子层删除，命中后重算本字段的 length 前缀
    if (childFields) {
      var childResult = rewriteMessage(payload, base + f.payloadStart, marks, depth + 1);
      if (childResult && childResult.changed) {
        var tagBytes = b.subarray(f.start, f.tagEnd);
        var newPayload = childResult.bytes;
        out.push(concatParts([tagBytes, writeVarint(newPayload.length), newPayload]));
        changed = true;
        removed += childResult.removed;
        continue;
      }
    }

    out.push(f.raw);
  }

  return {
    changed: changed,
    removed: removed,
    bytes: changed ? concatParts(out) : b
  };
}

function stripAdItems(bytes) {
  LAST_REMOVED = [];
  LAST_REJECTED = [];
  var marks = collectMarks(bytes);
  if (marks.length === 0) {
    return { changed: false, removed: 0, bytes: bytes, marks: 0, reason: 'no-marks' };
  }
  var r = rewriteMessage(bytes, 0, marks, 0);
  if (!r.changed || r.removed < 1) {
    return { changed: false, removed: 0, bytes: bytes, marks: marks.length, reason: 'nothing-removed' };
  }
  if (r.removed > MAX_REMOVE) {
    return { changed: false, removed: 0, bytes: bytes, marks: marks.length, reason: 'too-many' };
  }
  // 结构自检：改写后的根 message 必须能被完整解析
  if (!parseFields(r.bytes, 0, r.bytes.length)) {
    return { changed: false, removed: 0, bytes: bytes, marks: marks.length, reason: 'selfcheck-failed' };
  }
  /* 【安全兜底 2026-12-06】删掉超过原响应一半 = 极可能误删了整个列表（页面无数据）。
   * 实测正常广告占响应 30~44%，50% 阈值不会误伤任何已知样本。
   * 宁可漏删广告，绝不能让页面空白。 */
  if ((bytes.length - r.bytes.length) * 2 > bytes.length) {
    return { changed: false, removed: 0, bytes: bytes, marks: marks.length, reason: 'too-much-deleted' };
  }
  return {
    changed: true, removed: r.bytes.length < bytes.length ? r.removed : 0, bytes: r.bytes,
    marks: marks.length, reason: 'ok'
  };
}

/* 把拒绝记录压成一行可读文本，用于手机通知（定位「命中 N 处却没删」到底卡在哪） */
function describeRejected() {
  if (!LAST_REJECTED || LAST_REJECTED.length === 0) return '（无候选字段被拒）';
  var groups = {}, order = [], i;
  for (i = 0; i < LAST_REJECTED.length; i++) {
    var r = LAST_REJECTED[i].reason;
    if (!groups[r]) { groups[r] = []; order.push(r); }
    groups[r].push('fn' + LAST_REJECTED[i].fn + '/' + LAST_REJECTED[i].size + 'B');
  }
  var parts = [];
  for (i = 0; i < order.length; i++) {
    parts.push(order[i] + '×' + groups[order[i]].length + '(' + groups[order[i]].slice(0, 3).join(',') + ')');
  }
  return parts.join('；');
}

/* ------------------------------------------------------------------ *
 * 平台适配层
 * ------------------------------------------------------------------ */
function copyObj(o) {
  var r = {}, k;
  for (k in o) if (Object.prototype.hasOwnProperty.call(o, k)) r[k] = o[k];
  return r;
}

function stripAcceptEncoding(h) {
  var r = copyObj(h || {}), k;
  for (k in r) {
    if (Object.prototype.hasOwnProperty.call(r, k) && k.toLowerCase() === 'accept-encoding') delete r[k];
  }
  r['Accept-Encoding'] = 'identity';
  return r;
}

function responseBodySlot() {
  if (!$response) return null;
  if ($response.body != null) return $response.body;
  if ($response.bodyBytes != null) return $response.bodyBytes;
  if ($response.rawBody != null) return $response.rawBody;
  if ($response.binaryBody != null) return $response.binaryBody;
  return null;
}

function notify(title, sub, msg) {
  if (!DEBUG) return;
  try {
    if (typeof $notification !== 'undefined' && $notification &&
        typeof $notification.post === 'function') {
      $notification.post(title, sub, msg);
    }
  } catch (e) { /* 通知失败不影响主流程 */ }
}

var REASON_TEXT = {
  'no-marks': '响应里没找到广告特征（body 可能不是二进制，或广告字段已变化）',
  'nothing-removed': '找到特征但没定位到可删的 item',
  'too-many': '可删 item 数量异常，已整体放弃',
  'too-much-deleted': '删除量超过响应一半（疑似整页被当广告），已放行原响应',
  'selfcheck-failed': '改写后 protobuf 结构自检未通过，已放行原响应'
};

function run() {
  try {
    // ---- 请求阶段：强制 identity，避免服务端压缩（gzip 兜底仍保留在响应阶段） ----
    if (typeof $request !== 'undefined' && $request && (typeof $response === 'undefined' || !$response)) {
      // 【诊断】请求阶段也弹通知：否则「脚本已加载但响应阶段没触发」与
      // 「脚本压根没加载 / pattern 没匹配」这两种情况都表现为「完全没通知」，无法区分。
      notify('贴吧去广告', '请求阶段已命中', '已去掉 Accept-Encoding，等待响应');
      var reqHeaders = stripAcceptEncoding($request.headers);
      reqHeaders['X-Tieba-Req-Diag'] = SCRIPT_VERSION + '|request-hit';
      $done({ headers: reqHeaders });
      return;
    }

    // ---- 响应阶段 ----
    if (typeof $response === 'undefined' || !$response) { doneResp({}, 'no-response'); return; }

    var rawSlot = responseBodySlot();
    /* 【2026-12-06 诊断】记录 $response.body 的原始类型，回写时写回同类型。
     * 真机出现「请求命中 + 已删除1条 + 页面空白」：删除量仅 2%，不是删空，
     * 而是回写 body 的类型客户端不认。不同 Shadowrocket 版本 binary-body-mode
     * 下 $response.body 有的是 Uint8Array、有的是 binary string。
     * 读进来是 string 就写回 string，是 Uint8Array 就写回 Uint8Array。 */
    var incomingIsString = (typeof rawSlot === 'string');
    var bytes = toUint8Array(rawSlot);
    if (!bytes || bytes.length < 2) {
      notify('贴吧去广告', '未拿到响应体', '$response 里没有可用的 body 槽，或 body 过短');
      doneResp({}, 'no-body');
      return;
    }

    // gzip 兜底（正常情况下已被 identity 去掉）
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      var ok = false;
      if (typeof $utils !== 'undefined' && $utils) {
        var fn = null;
        if (typeof $utils.ungzip === 'function') fn = $utils.ungzip;
        else if (typeof $utils.inflate === 'function') fn = $utils.inflate;
        if (fn) {
          var dec = toUint8Array(fn(bytes));
          if (dec && dec.length > 2) { bytes = dec; ok = true; }
        }
      }
      if (!ok) {  // 解不开就放行，绝不写坏响应
        notify('贴吧去广告', 'gzip 解压失败',
          '响应仍是 gzip 但本版本没有 $utils.ungzip/inflate；请确认 http-request 预处理脚本已生效');
        doneResp({}, 'ungzip-failed');
        return;
      }
    }

    var r = stripAdItems(bytes);
    if (!r.changed) {
      notify('贴吧去广告', '未删除（已放行）',
        (REASON_TEXT[r.reason] || r.reason) + '｜特征命中 ' + r.marks + ' 处' +
        (r.reason === 'nothing-removed' ? '｜拦截原因: ' + describeRejected() : ''));
      doneResp({}, 'not-changed|' + r.reason + '|marks=' + r.marks +
        (r.reason === 'nothing-removed' ? '|' + describeRejected() : ''));
      return;
    }

    var headers = copyObj($response.headers || {}), k;
    var origCE = '(none)', origCL = '(none)';
    for (k in headers) {
      if (!Object.prototype.hasOwnProperty.call(headers, k)) continue;
      var lk = k.toLowerCase();
      if (lk === 'content-encoding') { origCE = String(headers[k]); delete headers[k]; }
      else if (lk === 'content-length') { origCL = String(headers[k]); delete headers[k]; }
      else if (lk === 'transfer-encoding') delete headers[k];
    }

    /* 【2026-12-06 关键修复】参照成熟二进制改写方案（ios-location-spoofer）：
     * 1) 剥离 Content-Length / Content-Encoding / Transfer-Encoding（上面已做），
     *    避免客户端按旧的压缩长度分帧、或对已是明文 protobuf 的字节重复解压；
     * 2) 重新标记 Content-Type: application/octet-stream —— 若沿用贴吧原响应头
     *    （可能是 application/json 等），客户端会按错误类型解析 → 整页空白；
     * 3) 重新写入与改写后 body 精确匹配的 Content-Length（引擎不一定自动重算）。
     * 这三点缺一不可，是真机「删 1 条(2%) 却整页空白」的最可能根因。 */
    headers['Content-Type'] = 'application/octet-stream';
    headers['Content-Length'] = String(r.bytes.length);

    /* 回写同类型：BODY_AS_STRING 作为强制开关保留（'auto'=跟随输入类型） */
    var writeAsString = (BODY_AS_STRING === 'auto') ? incomingIsString : (BODY_AS_STRING === true);
    var out = writeAsString ? toBinaryString(r.bytes) : r.bytes;
    headers['X-Tieba-Diag'] = SCRIPT_VERSION + '|removed|n=' + r.removed +
      '|bytes=' + bytes.length + '>' + r.bytes.length +
      '|in=' + (incomingIsString ? 'string' : 'uint8') +
      '|out=' + (writeAsString ? 'string' : 'uint8') +
      '|CE=' + origCE + '|CL=' + origCL;
    notify('贴吧去广告', '已删除 ' + r.removed + ' 条广告 item',
      '响应 ' + bytes.length + 'B → ' + r.bytes.length + 'B，减少 ' +
      (bytes.length - r.bytes.length) + 'B｜body ' +
      (incomingIsString ? 'string' : 'uint8') + '→' + (writeAsString ? 'string' : 'uint8') +
      '｜原编码 ' + origCE);
    $done({ headers: headers, body: out });
  } catch (e) {
    notify('贴吧去广告', '脚本异常（已放行）', String(e && e.message ? e.message : e));
    doneResp({}, 'exception|' + String(e && e.message ? e.message : e));  // fail-open
  }
}

/* Node 测试入口 / Shadowrocket 执行入口 */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    stripAdItems: stripAdItems,
    parseFields: parseFields,
    collectMarks: collectMarks,
    asciiBytes: asciiBytes,
    AD_MARKS: AD_MARKS,
    hasPostCardType: hasPostCardType,
    hasBarName: hasBarName,
    hasBarName155: hasBarName155,
    hasBarNameKV: hasBarNameKV,
    getLastRemoved: function () { return LAST_REMOVED; },
    getLastRejected: function () { return LAST_REJECTED; },
    describeRejected: describeRejected
  };
} else {
  run();
}
