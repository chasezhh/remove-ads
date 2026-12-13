/*
 * bilibili_popular_slim.js
 * B 站「热门」页推广卡清理（Shadowrocket / Surge 通用）
 *
 * 目标接口：
 *   /bilibili.app.show.v1.Popular/Index   （gRPC，app.bilibili.com 或 grpc.biliapi.net）
 *
 * 背景（2026-12-13 mitmproxy 实测抓包确认）：
 *   1. 响应外层是 5 字节帧：flag(1) + payload 长度(uint32 BE) + payload；flag=1 表示 payload 是 gzip。
 *      实测 Popular/Index 帧长 30,868 B，解压后 233,142 B（7.6 倍）。
 *   2. PopularReply { 1: repeated app.card.v1.Card }，实测一页 11 条；
 *      Card 的 oneof item 中 10=rcmd_one_item、11=small_cover_v5_ad、12=topic_list 是推广位，
 *      1=small_cover_v5 需再看 SmallCoverV5.base 的 14=from_type / 12=ad_info。
 *
 * 做法（与 tieba_strip_ad.js 同一思路，按字段号做字节级编辑）：
 *   1. 不做全量 protobuf 解码，不构造对象图，不重新序列化保留项；
 *   2. 只扫 tag/length，按字段号判断整条 item 是否推广位，保留项原字节切片拼接；
 *   3. 顶层其它字段（2/3 等）原样透传；
 *   4. gzip 优先用 $utils.ungzip，缺失时退回内置纯 JS inflate，不依赖宿主 API。
 *
 * 为什么不用上游 bilibili.protobuf.response.js（128 KB）：
 *   它把整个 PopularReply 反序列化成 JS 对象（70+ 消息类型），过滤后再全量序列化，
 *   实测 233 KB 的包比字节级实现慢约 3 倍，且脚本体积是 10 倍。
 *
 * 已知代价（上游脚本同样存在，不是本脚本引入）：
 *   输出统一为 flag=0 明文，客户端不再走 gzip —— 一页 30 KB 变成 224 KB。
 *   改写 protobuf 的接口都有这个膨胀，需要压回去必须在 JSC 里实现 deflate。
 *
 * 安全边界：帧头异常 / 解压失败 / 结构不认识 / 无广告可删 / 超过 8 MB
 *          -> $done({}) 原样放行（fail-open），绝不写坏热门页响应。
 */

var SCRIPT_VERSION = 'bili-popular-20261213b';
var DEBUG = false;
var NOTIFY = false;         // 默认关闭系统通知；调试时改 true，并临时加一条 http-request 脚本记录时间戳
var NOTIFY_GAP = 3000;      // 两条通知的最小间隔(ms)，避免连续翻页刷屏
var TS_KEY = 'bili_popular_t0';
var NT_KEY = 'bili_popular_last_notify';
var LAST_KEY = 'bili_popular_last_req';   // 上一个「正式」接口请求的时间
var LAST_P_KEY = 'bili_popular_last_path'; // 上一个「正式」接口请求的路径
var TRACE_KEY = 'bili_recent_paths';       // 最近 30 个正式接口路径（调试用）

function notify(subtitle, body) {
  if (!NOTIFY) return;
  try {
    var now = Date.now();
    var last = parseInt($persistentStore.read(NT_KEY) || '0', 10) || 0;
    if (now - last < NOTIFY_GAP) return;
    $persistentStore.write(String(now), NT_KEY);
    $notification.post('B站热门页', subtitle, body);
  } catch (e) { /* 宿主不支持通知就忽略 */ }
}

function kb(n) { return (n / 1024).toFixed(1) + 'KB'; }

function log() {
  if (!DEBUG) return;
  try { console.log.apply(console, arguments); } catch (e) {}
}

(function () {
  'use strict';

  var MAX_PAYLOAD = 8 * 1024 * 1024;   // 超过就放行，避免在手机上吃爆内存
  var AD_FIELDS = { 10: 1, 11: 1, 12: 1 };

  /* ============================ inflate ============================ */

  var LBASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  var LEXT  = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  var DBASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  var DEXT  = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  var CORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

  function buildHuff(lens) {
    var counts = new Uint16Array(16), offs = new Uint16Array(16), syms = new Uint16Array(lens.length);
    var i;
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
      var nb = new Uint8Array(cap);
      nb.set(out.subarray(0, olen));
      out = nb;
    }
    function bits(n) {
      while (bitcnt < n) {
        if (pos >= src.length) throw new Error('inflate: eof');
        bitbuf |= src[pos++] << bitcnt;
        bitcnt += 8;
      }
      var v = bitbuf & ((1 << n) - 1);
      bitbuf >>>= n;
      bitcnt -= n;
      return v;
    }
    function align() {
      var drop = bitcnt & 7;
      bitbuf >>>= drop;
      bitcnt -= drop;
      pos -= bitcnt >>> 3;
      bitbuf = 0;
      bitcnt = 0;
    }
    function decode(h) {
      var sum = 0, cur = 0, len = 0;
      do {
        cur = cur * 2 + bits(1);
        len++;
        sum += h.counts[len];
        cur -= h.counts[len];
        if (len > 15) throw new Error('inflate: bad code');
      } while (cur >= 0);
      var idx = sum + cur;
      if (idx < 0 || idx >= h.syms.length) throw new Error('inflate: bad symbol');
      return h.syms[idx];
    }

    var last = 0;
    while (!last) {
      last = bits(1);
      var type = bits(2);
      var lit, dist, i;

      if (type === 0) {                       // stored
        align();
        if (pos + 4 > src.length) throw new Error('inflate: stored eof');
        var len = src[pos] | (src[pos + 1] << 8);
        pos += 4;
        if (pos + len > src.length) throw new Error('inflate: stored short');
        ensure(len);
        out.set(src.subarray(pos, pos + len), olen);
        olen += len; pos += len;
        continue;
      }

      if (type === 1) {                       // fixed
        lit = FIXED_LIT; dist = FIXED_DIST;
      } else if (type === 2) {                // dynamic
        var hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
        var clens = new Uint8Array(19);
        for (i = 0; i < hclen; i++) clens[CORDER[i]] = bits(3);
        var ch = buildHuff(clens);
        var lens = new Uint8Array(hlit + hdist), n = 0, s, rep, prev;
        while (n < hlit + hdist) {
          s = decode(ch);
          if (s < 16) { lens[n++] = s; }
          else if (s === 16) {
            if (n === 0) throw new Error('inflate: rep at 0');
            prev = lens[n - 1]; rep = 3 + bits(2);
            while (rep--) lens[n++] = prev;
          } else if (s === 17) {
            rep = 3 + bits(3); while (rep--) lens[n++] = 0;
          } else {
            rep = 11 + bits(7); while (rep--) lens[n++] = 0;
          }
          if (n > hlit + hdist) throw new Error('inflate: len overflow');
        }
        lit = buildHuff(lens.subarray(0, hlit));
        dist = buildHuff(lens.subarray(hlit));
      } else {
        throw new Error('inflate: bad btype');
      }

      for (;;) {
        var sym = decode(lit);
        if (sym < 256) {
          ensure(1);
          out[olen++] = sym;
        } else if (sym === 256) {
          break;
        } else {
          sym -= 257;
          if (sym >= 29) throw new Error('inflate: bad length');
          var L = LBASE[sym] + (LEXT[sym] ? bits(LEXT[sym]) : 0);
          var ds = decode(dist);
          if (ds >= 30) throw new Error('inflate: bad dist');
          var D = DBASE[ds] + (DEXT[ds] ? bits(DEXT[ds]) : 0);
          if (D > olen) throw new Error('inflate: dist too far');
          ensure(L);
          for (var k = 0; k < L; k++) { out[olen] = out[olen - D]; olen++; }
        }
      }
    }
    return out.subarray(0, olen);
  }

  function gunzip(u8) {
    if (!(u8.length > 18 && u8[0] === 0x1f && u8[1] === 0x8b)) return inflateRaw(u8);  // 裸 deflate
    var flg = u8[3], p = 10;
    if (flg & 4) p += 2 + (u8[p] | (u8[p + 1] << 8));
    if (flg & 8) { while (p < u8.length && u8[p]) p++; p++; }
    if (flg & 16) { while (p < u8.length && u8[p]) p++; p++; }
    if (flg & 2) p += 2;
    if (p >= u8.length) throw new Error('gzip: bad header');
    return inflateRaw(u8.subarray(p));
  }

  /* ============================ protobuf ============================ */

  function varint(u8, p, end) {
    var r = 0, s = 1, c, n = 0;
    while (p < end) {
      c = u8[p++];
      r += (c & 0x7f) * s;
      if ((c & 0x80) === 0) return [r, p];
      s *= 128;
      if (++n > 9) return null;
    }
    return null;
  }

  /* 扫一段 message 的全部字段：{no, wt, start(tag), vs, ve, end} */
  function scan(u8, start, end) {
    var out = [], p = start;
    while (p < end) {
      var tagStart = p;
      var t = varint(u8, p, end);
      if (!t) return null;
      var no = Math.floor(t[0] / 8), wt = t[0] % 8;
      p = t[1];
      var vs, ve;
      if (wt === 0) {
        vs = p;
        var v = varint(u8, p, end);
        if (!v) return null;
        ve = v[1]; p = ve;
      } else if (wt === 2) {
        var L = varint(u8, p, end);
        if (!L) return null;
        vs = L[1]; ve = vs + L[0]; p = ve;
        if (p > end) return null;
      } else if (wt === 5) {
        vs = p; ve = p + 4; p = ve;
        if (p > end) return null;
      } else if (wt === 1) {
        vs = p; ve = p + 8; p = ve;
        if (p > end) return null;
      } else {
        return null;                        // group / 未知 wire type：放弃
      }
      out.push({ no: no, wt: wt, start: tagStart, vs: vs, ve: ve, end: p });
    }
    return p === end ? out : null;
  }

  function utf8(u8, s, e) {
    var str = '', c;
    for (var i = s; i < e; i++) {
      c = u8[i];
      if (c < 0x80) str += String.fromCharCode(c);
      else if (c < 0xc0) return null;
      else if (c < 0xe0) { str += String.fromCharCode(((c & 0x1f) << 6) | (u8[++i] & 0x3f)); }
      else if (c < 0xf0) { str += String.fromCharCode(((c & 0x0f) << 12) | ((u8[++i] & 0x3f) << 6) | (u8[++i] & 0x3f)); }
      else { i += 3; str += '\ufffd'; }
    }
    return str;
  }

  function keepCard(u8, start, end) {
    var f = scan(u8, start, end);
    if (!f) return true;                    // 结构不认识 -> 保留

    var sc5 = null;
    for (var i = 0; i < f.length; i++) {
      var x = f[i];
      if (AD_FIELDS[x.no]) return false;
      if (x.no === 1 && x.wt === 2) sc5 = x;
    }
    if (!sc5) return true;

    var inner = scan(u8, sc5.vs, sc5.ve);
    if (!inner) return true;

    var base = null;
    for (var j = 0; j < inner.length; j++) {
      if (inner[j].no === 1 && inner[j].wt === 2) base = inner[j];
    }
    if (!base) return false;                // !o.base

    var bf = scan(u8, base.vs, base.ve);
    if (!bf) return true;

    var fromType = null, adLen = 0;
    for (var k = 0; k < bf.length; k++) {
      var y = bf[k];
      if (y.no === 14 && y.wt === 2) fromType = utf8(u8, y.vs, y.ve);
      else if (y.no === 12 && y.wt === 2) adLen = y.ve - y.vs;
    }
    if (fromType !== 'recommend') return false;
    if (adLen > 0) return false;
    return true;
  }

  /* 返回 {payload, dropped}；不是预期结构返回 null */
  function filterReply(payload) {
    var top = scan(payload, 0, payload.length);
    if (!top) return null;

    var out = new Uint8Array(payload.length), o = 0, dropped = 0, seen = 0;
    for (var i = 0; i < top.length; i++) {
      var f = top[i];
      if (f.no === 1 && f.wt === 2) {
        seen++;
        if (!keepCard(payload, f.vs, f.ve)) { dropped++; continue; }
      }
      out.set(payload.subarray(f.start, f.end), o);
      o += f.end - f.start;
    }
    if (seen === 0) return null;            // 不是 PopularReply，别动
    return { payload: out.subarray(0, o), dropped: dropped };
  }

  /* ============================== main ============================== */

  function toBytes(body) {
    if (body && typeof body === 'object' && typeof body.length === 'number') return body;
    if (typeof body === 'string') {         // 兜底：二进制被当 0-255 字符串给过来
      var a = new Uint8Array(body.length);
      for (var i = 0; i < body.length; i++) a[i] = body.charCodeAt(i) & 0xff;
      return a;
    }
    return null;
  }

  /* 优先用内置 inflate：实测 Shadowrocket 的 $utils.ungzip 可能返回原缓冲区的一段，
   * 长度对得上但内容是未解压的字节。内置实现失败时才退回 $utils。 */
  function decompress(u8) {
    try { return gunzip(u8); } catch (e) { /* 退回宿主实现 */ }
    if (typeof $utils !== 'undefined' && $utils && typeof $utils.ungzip === 'function') {
      try { return new Uint8Array($utils.ungzip(u8)); } catch (e) {}
    }
    throw new Error('decompress failed');
  }

  function fmt(netMs, scriptMs, inLen, outLen, dropped, gapMs, lastPath) {
    var a = (gapMs >= 0 ? ('距上个请求 ' + gapMs + 'ms' + (lastPath ? '(' + lastPath + ')' : '') + ' · ') : '') +
            (netMs >= 0 ? ('网络 ' + netMs + 'ms') : '网络 ?');
    return a + ' · 脚本 ' + scriptMs + 'ms · ' + kb(inLen) + ' → ' + kb(outLen) +
           (dropped ? (' · 删 ' + dropped + ' 条') : '');
  }

  function run() {
    // ---- 请求阶段（type=http-request）：只记时间戳，然后原样放行 ----
    if (typeof $response === 'undefined' || !$response) {
      try {
        var u = ($request && $request.url) ? $request.url : '';
        var now0 = Date.now();
        if (/Popular\/Index/.test(u)) {
          $persistentStore.write(String(now0), TS_KEY);
        } else if (!/\/log\/(mobile|pbmobile)|cm\.bilibili\.com|dataflow\.|open\/monitor/.test(u)) {
          var rel = u.replace(/^https?:\/\/[^/]+/, '').slice(0, 60);
          $persistentStore.write(String(now0), LAST_KEY);   // 只记正式接口，心跳不算
          $persistentStore.write(rel, LAST_P_KEY);
          try {
            var arr = JSON.parse($persistentStore.read(TRACE_KEY) || '[]');
            arr.push([now0, rel]);
            if (arr.length > 30) arr = arr.slice(-30);
            $persistentStore.write(JSON.stringify(arr), TRACE_KEY);
          } catch (e2) {}
        }
      } catch (e) {}
      $done({});
      return;
    }

    var t0 = Date.now();
    var reqAt = 0;
    try { reqAt = parseInt($persistentStore.read(TS_KEY) || '0', 10) || 0; } catch (e) {}
    var netMs = (reqAt && t0 > reqAt && t0 - reqAt < 60000) ? (t0 - reqAt) : -1;
    var gapMs = -1, lastPath = '';
    try {
      var lastAt = parseInt($persistentStore.read(LAST_KEY) || '0', 10) || 0;
      if (reqAt && lastAt && reqAt > lastAt) {
        gapMs = reqAt - lastAt;
        lastPath = ($persistentStore.read(LAST_P_KEY) || '') + '';
      }
    } catch (e) {}

    var inLen = 0;
    try { inLen = $response.body ? $response.body.length : 0; } catch (e) {}

    var u8 = toBytes(typeof $response !== 'undefined' ? $response.body : null);
    if (!u8 || u8.length < 6 || u8.length > MAX_PAYLOAD) {
      notify('跳过：包体异常', fmt(netMs, Date.now() - t0, inLen, 0, 0, gapMs, lastPath));
      $done({}); return;
    }

    var flag = u8[0];
    var len = ((u8[1] << 24) | (u8[2] << 16) | (u8[3] << 8) | u8[4]) >>> 0;
    var bodyEnd = 5 + len;
    if (bodyEnd > u8.length || bodyEnd <= 5) bodyEnd = u8.length;

    var payload;
    try {
      payload = flag === 0 ? u8.subarray(5, bodyEnd) : decompress(u8.subarray(5, bodyEnd));
    } catch (e) {
      notify('跳过：解压失败', fmt(netMs, Date.now() - t0, inLen, 0, 0, gapMs, lastPath));
      $done({}); return;                    // 解压失败 -> 原样放行
    }
    if (!payload || payload.length > MAX_PAYLOAD) { $done({}); return; }

    var res;
    try { res = filterReply(payload); } catch (e) { $done({}); return; }
    if (!res || res.dropped === 0) {
      notify('无广告可删', fmt(netMs, Date.now() - t0, inLen, inLen, 0, gapMs, lastPath));
      $done({}); return;                    // 没广告可删 -> 原样放行
    }

    var out = res.payload;
    var framed = new Uint8Array(5 + out.length);
    framed[0] = 0;                          // 输出一律明文，客户端自己处理
    framed[1] = (out.length >>> 24) & 0xff;
    framed[2] = (out.length >>> 16) & 0xff;
    framed[3] = (out.length >>> 8) & 0xff;
    framed[4] = out.length & 0xff;
    framed.set(out, 5);

    $response.body = framed;
    notify('Popular/Index', fmt(netMs, Date.now() - t0, inLen, framed.length, res.dropped, gapMs, lastPath));
    $done($response);
  }

  try { run(); } catch (e) { $done({}); }
})();
