/*
 * bilibili_view_slim.js
 * B 站视频页「相关推荐」里的推广卡清理（Shadowrocket / Surge 通用）
 *
 * 目标接口：
 *   /bilibili.app.viewunite.v1.View/View           视频详情（含推荐列表）
 *   /bilibili.app.viewunite.v1.View/RelatesFeed    推荐列表分页
 *   /bilibili.app.viewunite.v1.View/PlayPause      暂停时弹出的浮层广告
 *
 * 背景（2026-12-14 mitmproxy 实测抓包）：
 *   1. 响应外层 5 字节帧：flag(1) + payload 长度(uint32 BE) + payload；flag=1 表示 gzip。
 *      实测 View/View 帧 37,472 B，解压后 175,523 B。
 *   2. 推荐列表在 ViewReply 的 field 5 里层层嵌套，最终是一个重复字段，
 *      实测 12 张卡片中有 2 张是推广。
 *   3. 关键区分标记：推广卡是 google.protobuf.Any 包装，type_url 为
 *      `type.googleapis.com/bilibili.ad.v1.SourceContentDto`；正常卡连 type_url 都没有。
 *      实测 12 张卡里，只有那 2 张推广卡包含 `bilibili.ad.v1.` 字节。
 *
 * 做法：
 *   1. 不做全量 protobuf 解码；只在「含有广告标记」的分支上递归下钻；
 *   2. 找到「≥3 个重复 field1 且广告/正常卡混排」的那一层，整卡删除推广项；
 *   3. 只重算被改动层级的长度前缀，其余字节原样透传；
 *   4. gzip 优先用 $utils.ungzip，缺失时退回内置纯 JS inflate。
 *
 * 安全边界：帧头异常 / 解压失败 / 找不到列表 / 无广告 / 超过 8 MB
 *          -> $done({}) 原样放行（fail-open），绝不写坏视频页响应。
 */

var SCRIPT_VERSION = 'bili-view-20261214a';
var DEBUG = false;
var NOTIFY = false;
var STRIP_CM = true;        // 额外删除顶层的 AdsControlDto 广告控制字段（实测不清它，删掉卡片后广告仍会被重新渲染）         // 调试时开；正式模块保持关闭
var NOTIFY_GAP = 2000;
var NT_KEY = 'bili_view_last_notify';
var TRACE_KEY = 'bili_recent_paths';
var MAX_MSG = 8 * 1024 * 1024;
var MARK = 'bilibili.ad.v1.';   // Any type_url 里的推广标记

function recent() {
  try {
    var arr = JSON.parse($persistentStore.read(TRACE_KEY) || '[]');
    var now = Date.now();
    return arr.slice(-5).map(function (x) { return x[1].split('?')[0].slice(-28); }).join(' > ');
  } catch (e) { return ''; }
}

function notify(sub, body) {
  if (!NOTIFY) return;
  try {
    var now = Date.now();
    var last = parseInt($persistentStore.read(NT_KEY) || '0', 10) || 0;
    if (now - last < NOTIFY_GAP) return;
    $persistentStore.write(String(now), NT_KEY);
    $notification.post('B站视频页', sub, body);
  } catch (e) {}
}

function log() {
  if (!DEBUG) return;
  try { console.log.apply(console, arguments); } catch (e) {}
}

/* ---------- inflate（与热门页脚本同一实现） ---------- */
var LBASE=[3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
var LEXT=[0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
var DBASE=[1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
var DEXT=[0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
var CORDER=[16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

function buildHuff(lens) {
  var counts = new Uint16Array(16), offs = new Uint16Array(16), syms = new Uint16Array(lens.length), i;
  for (i = 0; i < lens.length; i++) counts[lens[i]]++;
  counts[0] = 0;
  for (i = 1; i < 16; i++) offs[i] = offs[i - 1] + counts[i - 1];
  for (i = 0; i < lens.length; i++) if (lens[i]) syms[offs[lens[i]]++] = i;
  return { counts: counts, syms: syms };
}
var FIXED_LIT = (function () {
  var l = new Uint8Array(288), i;
  for (i = 0; i < 144; i++) l[i] = 8;
  for (; i < 256; i++) l[i] = 9;
  for (; i < 280; i++) l[i] = 7;
  for (; i < 288; i++) l[i] = 8;
  return buildHuff(l);
})();
var FIXED_DIST = (function () {
  var l = new Uint8Array(30);
  for (var i = 0; i < 30; i++) l[i] = 5;
  return buildHuff(l);
})();

function inflateRaw(src) {
  var out = new Uint8Array(Math.max(4096, src.length * 4)), olen = 0;
  var pos = 0, bitbuf = 0, bitcnt = 0;
  function ensure(n) {
    if (olen + n <= out.length) return;
    var cap = out.length;
    while (cap < olen + n) cap *= 2;
    var nb = new Uint8Array(cap); nb.set(out.subarray(0, olen)); out = nb;
  }
  function bits(n) {
    while (bitcnt < n) { if (pos >= src.length) throw new Error('eof'); bitbuf |= src[pos++] << bitcnt; bitcnt += 8; }
    var v = bitbuf & ((1 << n) - 1); bitbuf >>>= n; bitcnt -= n; return v;
  }
  function align() { var d = bitcnt & 7; bitbuf >>>= d; bitcnt -= d; pos -= bitcnt >>> 3; bitbuf = 0; bitcnt = 0; }
  function decode(h) {
    var sum = 0, cur = 0, len = 0;
    do {
      cur = cur * 2 + bits(1); len++; sum += h.counts[len]; cur -= h.counts[len];
      if (len > 15) throw new Error('bad code');
    } while (cur >= 0);
    var i = sum + cur;
    if (i < 0 || i >= h.syms.length) throw new Error('bad symbol');
    return h.syms[i];
  }
  var last = 0;
  while (!last) {
    last = bits(1);
    var type = bits(2), lit, dist, i;
    if (type === 0) {
      align();
      if (pos + 4 > src.length) throw new Error('stored eof');
      var ln = src[pos] | (src[pos + 1] << 8); pos += 4;
      if (pos + ln > src.length) throw new Error('stored short');
      ensure(ln); out.set(src.subarray(pos, pos + ln), olen); olen += ln; pos += ln;
      continue;
    }
    if (type === 1) { lit = FIXED_LIT; dist = FIXED_DIST; }
    else if (type === 2) {
      var hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
      var clens = new Uint8Array(19);
      for (i = 0; i < hclen; i++) clens[CORDER[i]] = bits(3);
      var ch = buildHuff(clens);
      var lens = new Uint8Array(hlit + hdist), n = 0, s, rep, prev;
      while (n < hlit + hdist) {
        s = decode(ch);
        if (s < 16) lens[n++] = s;
        else if (s === 16) { if (n === 0) throw new Error('rep0'); prev = lens[n - 1]; rep = 3 + bits(2); while (rep--) lens[n++] = prev; }
        else if (s === 17) { rep = 3 + bits(3); while (rep--) lens[n++] = 0; }
        else { rep = 11 + bits(7); while (rep--) lens[n++] = 0; }
        if (n > hlit + hdist) throw new Error('len overflow');
      }
      lit = buildHuff(lens.subarray(0, hlit));
      dist = buildHuff(lens.subarray(hlit));
    } else throw new Error('bad btype');

    for (;;) {
      var sym = decode(lit);
      if (sym < 256) { ensure(1); out[olen++] = sym; }
      else if (sym === 256) break;
      else {
        sym -= 257;
        if (sym >= 29) throw new Error('bad length');
        var L = LBASE[sym] + (LEXT[sym] ? bits(LEXT[sym]) : 0);
        var ds = decode(dist);
        if (ds >= 30) throw new Error('bad dist');
        var D = DBASE[ds] + (DEXT[ds] ? bits(DEXT[ds]) : 0);
        if (D > olen) throw new Error('dist too far');
        ensure(L);
        for (var k = 0; k < L; k++) { out[olen] = out[olen - D]; olen++; }
      }
    }
  }
  return out.subarray(0, olen);
}

function gunzip(u8) {
  if (!(u8.length > 18 && u8[0] === 0x1f && u8[1] === 0x8b)) return inflateRaw(u8);
  var flg = u8[3], p = 10;
  if (flg & 4) p += 2 + (u8[p] | (u8[p + 1] << 8));
  if (flg & 8) { while (p < u8.length && u8[p]) p++; p++; }
  if (flg & 16) { while (p < u8.length && u8[p]) p++; p++; }
  if (flg & 2) p += 2;
  if (p >= u8.length) throw new Error('gzip bad header');
  return inflateRaw(u8.subarray(p));
}

/* ---------- protobuf 扫描 ---------- */
function readVarint(b, p, end) {
  var r = 0, s = 1, c, n = 0;
  while (p < end) {
    c = b[p++]; r += (c & 0x7f) * s;
    if (!(c & 0x80)) return [r, p];
    s *= 128; if (++n > 9) return null;
  }
  return null;
}

function writeVarint(n) {
  var out = [], v = n;
  while (v > 127) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
  out.push(v);
  return out;
}

/* 返回 [{no, wt, start, vs, ve, end}]，坐标相对于 b */
function scanFields(b, start, end) {
  var out = [], p = start;
  while (p < end) {
    var tagStart = p;
    var t = readVarint(b, p, end);
    if (!t) return null;
    var no = Math.floor(t[0] / 8), wt = t[0] % 8;
    p = t[1];
    var vs, ve;
    if (wt === 0) { vs = p; var v = readVarint(b, p, end); if (!v) return null; ve = v[1]; p = ve; }
    else if (wt === 2) {
      var L = readVarint(b, p, end); if (!L) return null;
      vs = L[1]; ve = vs + L[0]; p = ve;
      if (p > end) return null;
    }
    else if (wt === 5) { vs = p; ve = p + 4; p = ve; if (p > end) return null; }
    else if (wt === 1) { vs = p; ve = p + 8; p = ve; if (p > end) return null; }
    else return null;
    out.push({ no: no, wt: wt, start: tagStart, vs: vs, ve: ve, end: p });
  }
  return p === end ? out : null;
}

function containsMark(b, start, end) {
  var m = MARK.length, first = MARK.charCodeAt(0), last = end - m;
  for (var i = start; i <= last; i++) {
    if (b[i] !== first) continue;
    var ok = true;
    for (var j = 1; j < m; j++) { if (b[i + j] !== MARK.charCodeAt(j)) { ok = false; break; } }
    if (ok) return true;
  }
  return false;
}

/* 递归过滤：返回 {buf, changed} */
function filterMsg(b, start, end, st) {
  if (!containsMark(b, start, end)) return null;
  var fs = scanFields(b, start, end);
  if (!fs) return null;

  var ones = [], i, f;
  for (i = 0; i < fs.length; i++) if (fs[i].no === 1 && fs[i].wt === 2) ones.push(fs[i]);

  if (ones.length >= 3) {
    var hasAd = false, hasNormal = false;
    for (i = 0; i < ones.length; i++) {
      if (containsMark(b, ones[i].vs, ones[i].ve)) hasAd = true; else hasNormal = true;
    }
    if (hasAd && hasNormal) {
      var out = [], olen = 0, dropped = 0;
      for (i = 0; i < fs.length; i++) {
        f = fs[i];
        if (f.no === 1 && f.wt === 2 && containsMark(b, f.vs, f.ve)) { dropped++; continue; }
        out.push(b.subarray(f.start, f.end)); olen += f.end - f.start;
      }
      var buf = new Uint8Array(olen), o = 0;
      for (i = 0; i < out.length; i++) { buf.set(out[i], o); o += out[i].length; }
      st.dropped += dropped;
      return { buf: buf, changed: true };
    }
  }

  var pieces = [], total = 0, changed = false;
  for (i = 0; i < fs.length; i++) {
    f = fs[i];
    if (f.wt === 2 && containsMark(b, f.vs, f.ve)) {
      var sub = filterMsg(b, f.vs, f.ve, st);
      if (sub && sub.changed) {
        var hdr = writeVarint(f.no * 8 + 2), lenv = writeVarint(sub.buf.length);
        var piece = new Uint8Array(hdr.length + lenv.length + sub.buf.length);
        piece.set(hdr, 0); piece.set(lenv, hdr.length); piece.set(sub.buf, hdr.length + lenv.length);
        pieces.push(piece); total += piece.length; changed = true;
        continue;
      }
    }
    pieces.push(b.subarray(f.start, f.end)); total += f.end - f.start;
  }
  if (!changed) return null;
  var res = new Uint8Array(total), p2 = 0;
  for (i = 0; i < pieces.length; i++) { res.set(pieces[i], p2); p2 += pieces[i].length; }
  return { buf: res, changed: true };
}

/* 暂停浮层广告：PlayPause 响应只有 3 个顶层字段，含广告的整段删除 */
function filterPause(b, start, end, st) {
  var fs = scanFields(b, start, end);
  if (!fs) return null;
  var kept = [], total = 0, i, f;
  for (i = 0; i < fs.length; i++) {
    f = fs[i];
    if (f.wt === 2 && containsMark(b, f.vs, f.ve)) { st.dropped++; continue; }
    kept.push(b.subarray(f.start, f.end));
    total += f.end - f.start;
  }
  if (!st.dropped) return null;
  var res = new Uint8Array(total), o = 0;
  for (i = 0; i < kept.length; i++) { res.set(kept[i], o); o += kept[i].length; }
  return { buf: res, changed: true };
}

function countOcc(b, needle) {
  var m = needle.length, first = needle.charCodeAt(0), last = b.length - m, n = 0;
  for (var i = 0; i <= last; i++) {
    if (b[i] !== first) continue;
    var ok = true;
    for (var j = 1; j < m; j++) { if (b[i + j] !== needle.charCodeAt(j)) { ok = false; break; } }
    if (ok) n++;
  }
  return n;
}

function hexHead(b, n) {
  var s = '';
  for (var i = 0; i < Math.min(n, b.length); i++) {
    var h = b[i].toString(16);
    s += (h.length < 2 ? '0' + h : h) + ' ';
  }
  return s.toUpperCase().trim();
}

function fingerprint(b) {
  var fs = scanFields(b, 0, b.length);
  var ones = 0;
  if (fs) for (var i = 0; i < fs.length; i++) if (fs[i].no === 1 && fs[i].wt === 2) ones++;
  return b.length + 'B / 顶层' + (fs ? fs.length : -1) + ' / field1×' + ones +
         ' / type_url×' + countOcc(b, 'type.googleapis.com/') +
         ' / ad标记×' + countOcc(b, MARK);
}

/* 顶层删除含指定标记的字段（用于干掉 ViewReply 里的 AdsControlDto 广告配置） */
function stripTopWith(b, needle, st) {
  var fs = scanFields(b, 0, b.length);
  if (!fs) return null;
  var kept = [], total = 0, dropped = 0, i, f;
  for (i = 0; i < fs.length; i++) {
    f = fs[i];
    if (f.wt === 2 && countOcc(b.subarray(f.vs, f.ve), needle) > 0) { dropped++; continue; }
    kept.push(b.subarray(f.start, f.end));
    total += f.end - f.start;
  }
  if (!dropped) return null;
  var res = new Uint8Array(total), o = 0;
  for (i = 0; i < kept.length; i++) { res.set(kept[i], o); o += kept[i].length; }
  return { buf: res, changed: true, dropped: dropped };
}

/* ---------- 入口 ---------- */
function toBytes(body) {
  if (body && typeof body === 'object' && typeof body.length === 'number') return body;
  if (typeof body === 'string') {
    var a = new Uint8Array(body.length);
    for (var i = 0; i < body.length; i++) a[i] = body.charCodeAt(i) & 0xff;
    return a;
  }
  return null;
}

/* 优先用内置 inflate：实测 Shadowrocket 的 $utils.ungzip 可能返回原缓冲区的一段，
 * 长度对得上但内容是未解压的字节，靠它会导致结构解析失败。内置实现失败时才退回 $utils。 */
function decompress(u8) {
  try { return gunzip(u8); } catch (e) {}
  if (typeof $utils !== 'undefined' && $utils && typeof $utils.ungzip === 'function') {
    try { return new Uint8Array($utils.ungzip(u8)); } catch (e) {}
  }
  throw new Error('decompress failed');
}

function run() {
  var u8 = toBytes(typeof $response !== 'undefined' ? $response.body : null);
  if (!u8 || u8.length < 6 || u8.length > MAX_MSG) { $done({}); return; }

  var flag = u8[0];
  var len = ((u8[1] << 24) | (u8[2] << 16) | (u8[3] << 8) | u8[4]) >>> 0;
  var bodyEnd = 5 + len;
  if (bodyEnd > u8.length || bodyEnd <= 5) bodyEnd = u8.length;

  var payload;
  try {
    payload = flag === 0 ? u8.subarray(5, bodyEnd) : decompress(u8.subarray(5, bodyEnd));
    // 兜底：若解出的内容仍是「5 字节帧 + gzip」，继续剥（最多 3 层）
    for (var lvl = 0; lvl < 3; lvl++) {
      if (payload.length < 6) break;
      var f0 = payload[0];
      if (f0 !== 0 && f0 !== 1) break;
      var l2 = ((payload[1] << 24) | (payload[2] << 16) | (payload[3] << 8) | payload[4]) >>> 0;
      if (5 + l2 !== payload.length) break;
      if (f0 === 0) { payload = payload.subarray(5); break; }
      payload = decompress(payload.subarray(5));
    }
  } catch (e) { $done({}); return; }
  if (!payload || payload.length > MAX_MSG) { $done({}); return; }

  var url = '';
  try { url = ($request && $request.url) ? $request.url : ''; } catch (e) {}

  var diag = '帧[' + hexHead(u8, 6) + '] 载荷[' + hexHead(payload, 6) + ']' +
             ' flag=' + flag + ' len=' + len + ' total=' + u8.length +
             ' 载荷长=' + payload.length +
             ' 同一对象=' + (payload.length === u8.length ? 'Y' : 'N') +
             ' utils=' + (typeof $utils !== 'undefined' && $utils && $utils.ungzip ? 'Y' : 'N');

  var st = { dropped: 0 };
  var res;
  try {
    res = url.indexOf('PlayPause') >= 0
      ? filterPause(payload, 0, payload.length, st)
      : filterMsg(payload, 0, payload.length, st);
  } catch (e) { $done({}); return; }
  if (!res || st.dropped === 0) {
    notify(url.split('/').pop() || '?', '未命中 · ' + fingerprint(payload) + (recent() ? '\n近: ' + recent() : ''));
    $done({}); return;
  }

  var out = res.buf;
  if (STRIP_CM) {
    try {
      var cm = stripTopWith(out, 'AdsControlDto', {});
      if (cm && cm.changed) { out = cm.buf; st.dropped += cm.dropped; }
    } catch (e) {}
  }
  var framed = new Uint8Array(5 + out.length);
  framed[0] = 0;
  framed[1] = (out.length >>> 24) & 0xff;
  framed[2] = (out.length >>> 16) & 0xff;
  framed[3] = (out.length >>> 8) & 0xff;
  framed[4] = out.length & 0xff;
  framed.set(out, 5);

  log('dropped', st.dropped, 'cards', payload.length, '->', out.length);
  notify(url.split('/').pop(), '删 ' + st.dropped + ' 处 · ' + payload.length + ' → ' + out.length + ' B' + (recent() ? '\n近: ' + recent() : ''));
  $response.body = framed;
  $done($response);
}

try { run(); } catch (e) { $done({}); }
