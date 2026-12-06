/*
 * tieba_strip_ad.js
 * 百度贴吧「推荐页」原生广告 item 删除脚本（Shadowrocket / Surge 通用）
 *
 * 目标响应：tiebac.baidu.com /c/f/excellent/personalized?cmd=309264&format=protobuf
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
 * 本文件仅本地使用，不推送到 remove-ads 仓库。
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
var MAX_DEPTH      = 8;        // 递归深度上限
/* 容器判定：子字段数达到该值且存在重复字段号，视为「列表容器」，绝不整段删除。
 * 实测：列表容器 52 个子字段（含 12×fn2 / 13×fn7 / 10×fn40），广告 item 只有 2 个子字段。 */
var CONTAINER_MIN_CHILDREN = 4;

/* 诊断记录：本次实际删除了哪些字段（供本地测试 / 手机端日志排查） */
var LAST_REMOVED   = [];

/* 若手机端回写后页面空白/解析失败，把下面改成 true 再试一次（部分版本只认 binary string） */
var BODY_AS_STRING = false;

/* 验证期建议保持 true：每次命中 personalized 会弹一条通知，直接告诉你结果或失败原因。
 * 已验证可用（2026-12-06 真机确认可过滤广告），改成 false 关闭通知。
 * 若后续广告又出现/规则失效，临时改回 true 即可重新诊断。 */
var DEBUG = false;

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

/* 【反向保护】正常帖子必带 tid / fid 键值对（protobuf KV：\x0a\x03"tid"\x12<len>...），
 * 广告 item 不带（实测 12/12 帖子有 tid+fid，两份抓包的广告均无）。
 * 命中即视为「具备帖子身份」：绝不整段删除，把误删正常帖子的风险降到零。
 * 注意：只阻止「删除本字段」，不阻止递归——列表容器本身含 tid（因为装着帖子），
 *       必须允许继续下钻才能找到里面的广告 item。 */
var POST_IDENTITY = ['\x0a\x03tid\x12', '\x0a\x03fid\x12'];

function hasPostIdentity(payload) {
  var i;
  for (i = 0; i < POST_IDENTITY.length; i++) {
    if (indexOfAll(payload, asciiBytes(POST_IDENTITY[i])).length > 0) return true;
  }
  return false;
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
    if (childFields && hasStrong && distinct >= MIN_DISTINCT &&
        payload.length >= MIN_ITEM_BYTES && payload.length <= MAX_ITEM_BYTES &&
        !looksLikeContainer(childFields) &&
        !hasPostIdentity(payload) &&
        removed < MAX_REMOVE) {
      LAST_REMOVED.push({
        offset: base + f.start, size: f.end - f.start,
        depth: depth, fn: f.fn, childCount: childFields.length,
        distinct: distinct, hasStrong: hasStrong
      });
      removed++;
      changed = true;
      continue;  // 整段丢弃：tag + length + payload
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
  return {
    changed: true, removed: r.removed, bytes: r.bytes,
    marks: marks.length, reason: 'ok'
  };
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
  'selfcheck-failed': '改写后 protobuf 结构自检未通过，已放行原响应'
};

function run() {
  try {
    // ---- 请求阶段：强制 identity，避免服务端压缩（gzip 兜底仍保留在响应阶段） ----
    if (typeof $request !== 'undefined' && $request && (typeof $response === 'undefined' || !$response)) {
      // 【诊断】请求阶段也弹通知：否则「脚本已加载但响应阶段没触发」与
      // 「脚本压根没加载 / pattern 没匹配」这两种情况都表现为「完全没通知」，无法区分。
      notify('贴吧去广告', '请求阶段已命中', '已去掉 Accept-Encoding，等待响应');
      $done({ headers: stripAcceptEncoding($request.headers) });
      return;
    }

    // ---- 响应阶段 ----
    if (typeof $response === 'undefined' || !$response) { $done({}); return; }

    var bytes = toUint8Array(responseBodySlot());
    if (!bytes || bytes.length < 2) {
      notify('贴吧去广告', '未拿到响应体', '$response 里没有可用的 body 槽，或 body 过短');
      $done({});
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
        $done({});
        return;
      }
    }

    var r = stripAdItems(bytes);
    if (!r.changed) {
      notify('贴吧去广告', '未删除（已放行）',
        (REASON_TEXT[r.reason] || r.reason) + '｜特征命中 ' + r.marks + ' 处');
      $done({});
      return;
    }

    var headers = copyObj($response.headers || {}), k;
    for (k in headers) {
      if (!Object.prototype.hasOwnProperty.call(headers, k)) continue;
      var lk = k.toLowerCase();
      if (lk === 'content-encoding' || lk === 'content-length' || lk === 'transfer-encoding') delete headers[k];
    }
    headers['Content-Length'] = String(r.bytes.length);

    var out = BODY_AS_STRING ? toBinaryString(r.bytes) : r.bytes;
    notify('贴吧去广告', '已删除 ' + r.removed + ' 条广告 item',
      '响应 ' + bytes.length + 'B → ' + r.bytes.length + 'B，减少 ' +
      (bytes.length - r.bytes.length) + 'B');
    $done({ headers: headers, body: out });
  } catch (e) {
    notify('贴吧去广告', '脚本异常（已放行）', String(e && e.message ? e.message : e));
    $done({});  // fail-open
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
    getLastRemoved: function () { return LAST_REMOVED; }
  };
} else {
  run();
}
