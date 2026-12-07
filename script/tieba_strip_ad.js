/*
 * tieba_strip_ad.js
 * 百度贴吧原生广告 item 删除脚本（Shadowrocket / Surge 通用）
 *
 * 目标接口（format=protobuf）：
 *   /c/f/frs/page              进吧页/详情页（含吧头 banner 广告、直播贴、直播卡片）
 *   /c/f/frs/threadlist        吧内帖子列表
 *   /c/f/frs/generalTabList    Tab 列表页
 *   /c/f/excellent/personalized 推荐页
 *   /c/f/pb/page               帖子详情页（楼层气泡广告）
 *
 * 做法（2026-12-06 重写，改为「按 .proto 字段号精准改」）：
 *   1. 只按已知的 Tieba protobuf 结构定位「广告字段」；
 *   2. 广告只从「重复列表」里整条删除（banner 的 app 条目、thread_list 条目、
 *      feed_list 卡片），或把广告子字段整段删除；
 *   3. 绝不删除承载页面主体的单体 message（如 data.forum、page_data）；
 *   4. 其余字段 raw 原样透传，只自底向上重算受影响祖先的 length 前缀；
 *   5. 任何解析失败 / 结构自检不过 / 未变化 -> $done({}) 原样放行。
 *
 * 【为什么重写：真机「提示删除成功但整页空白」的根因】
 *   旧版对着整棵字段树盲扫「广告特征」，把 frs/page 响应里 data 的第 2 个字段
 *   （data.forum，吧信息：吧名/头像/导航 Tab/签到…，4412B）误判成「广告 item 整条删除」，
 *   原因只是它内部 fn33 = forum.banner_list 装着 3 条吧头 banner 广告
 *   （bannerList 3076B / forum 4409B = 69.8% > 旧版 0.6 阈值）。
 *   真机实测：删掉 data.forum 后页面只剩空壳（吧名/吧头全无，客户端渲染中断 => 整页无内容），
 *   而脚本仍弹「已删除 1 条广告 item」。
 *   现在只删 forum.banner_list 里带广告特征的 app 条目，forum 本身原样保留。
 *
 * 真机抓包（2026-12-06 17:34，frs/page cmd=301001）结构备忘：
 *   root.fn2(data).fn2(forum).fn33(banner_list).fn1 ×3 = 穿山甲/广点通 banner 广告
 *     app{ fn29: 素材 JSON(ad_source_type/image_urls), fn30: goods_info(标题/描述),
 *          fn36: ad_show_type/ad_click_type/…, card_type bear }
 *   root.fn2(data).fn7 ×13 = thread_list（正常帖子）
 *   root.fn2(data).fn126 = page_data.feed_list ×12（正常卡片）
 *
 * 真机抓包（2026-12-06 18:50，推荐页 personalized cmd=309264）结构备忘 + 修复：
 *   root.fn2(data).fn2 ×12 = 推荐流帖子；data.fn9 = banner/广告位（fn1 ×1~3 条 App）
 *   【为什么推荐页还有广告】旧版 readVarint 只允许 7 字节，而帖子条目里有 8/10 字节
 *   的 int64（大 tid / 负数时间戳）-> data.fn2 解析直接抛错 -> 整份响应 fail-open
 *   -> 推荐页广告一条都没删（12 份抓包里 7 份触发，表现为「时好时坏、没删干净」）。
 *   现已支持 10 字节 varint，并把「单条解析失败」局部降级为「保留该条目」，
 *   不再因为一条异常数据放弃整份响应。抓包验证：12/12 份推荐页响应广告清零，
 *   fn9 清空、12 条推荐帖子与其余字段逐字节保留。
 *
 * 真机抓包（2026-12-07 19:31，帖子详情页 pb/page cmd=309751）结构备忘 + 修复：
 *   root.fn2(data)：fn1 = 帖子信息、fn3 = 举报选项、fn5 ×56 = 楼中楼、
 *     fn7 ×15 = 楼层（正常回复，带 fid/tid/pid/card_type=floor 的 fn81 KV）、
 *     fn55 = 吧装扮/主题、fn56/59/60 = 图标资源。
 *   楼层间广告 = 挂在正常回复楼层上的「气泡广告」：楼层里的 fn55（约 290B）=
 *     { 2 张广告图(tieba-ares CDN)、广告落地 URL(实测 xindai.duxiaoman.com/度小满)、
 *       "advertisement_test12" 物料名、点击埋点 }。
 *   5 份抓包里 12 个广告楼层全是它（每份 1~4 个），正常楼层 0 命中；
 *   fn63/fn64/fn86/fn87 等是用户自己的「帖子气泡装扮」，广告楼层与正常楼层都可能带，
 *   所以【只删楼层里的 fn55 广告块，不删楼层本身、也不动装扮字段】。
 *
 * 依赖：Shadowrocket 2.1.90+ 的 binary-body-mode（二进制响应体）与 MITM。
 * 回写方式：与社区成熟方案（app2smile/rules 的 tieba-proto.js）一致 ——
 *   只 $done({ body: Uint8Array })，不手动改 Content-Type / Content-Length，
 *   由客户端自行重新分帧；只有「本地解压过 gzip」时才剥离 Content-Encoding。
 */

/* ------------------------------------------------------------------ *
 * 可调参数
 * ------------------------------------------------------------------ */
/* 诊断通知：已验证通过，关闭后完全静音（不再弹窗打扰） */
var DEBUG = false;
var SCRIPT_VERSION = '20261207detail1';

/* 广告强特征：只用于判断「某个列表条目是不是广告」，不参与结构定位。
 * 这些字段名/取值只会出现在广告数据里（正常帖子/吧信息 0 命中，已用真机抓包核对）。 */
var AD_STRONG_MARKS = [
  '"ad_source_type"',        // 广告素材 JSON
  'ad_show_type',            // 广告曝光埋点
  'ad_click_type',           // 广告点击埋点
  'ad_feedback_type',        // 广告负反馈埋点
  'ad_bear_source',          // 穿山甲来源
  '"source":"csj"',          // 穿山甲
  'c.gdt.qq.com/gdt_click.fcg', // 广点通点击
  'tieba://vendor/ad/max',   // 厂商广告落地
  'card_type\x12\x04bear',   // card_type = bear
  'business_type\x12\x04bear',
  'card_type\x12\x03afd',
  'card_type\x12\x05apiAd',
  'business_type\x12\x06csjAPI',
  'business_type\x12\x03afd'
];

/* 各接口 .proto 字段号（来自 Tieba 客户端协议，见 app2smile/rules 的 tieba-proto.js） */
var PROTO = {
  /* 根响应统一： fn2 = data */
  ROOT_DATA: 2,
  /* FrsPageDataRes */
  FRSPAGE_FORUM: 2,
  FRSPAGE_THREAD_LIST: 7,
  FRSPAGE_ACTIVITY_HEAD: 23,
  FRSPAGE_LIVE_FUSE: 116,
  FRSPAGE_PAGE_DATA: 126,
  /* ForumInfo / BannerList / App */
  FORUM_BANNER_LIST: 33,
  BANNER_APP: 1,
  BANNER_PB_AD: 5,
  APP_GOODS_INFO: 30,
  /* ThreadInfo */
  THREAD_ALA_INFO: 113,
  /* ActivityHead */
  ACTIVITY_IS_AD: 13,
  /* PageData / LayoutFactory / FeedLayout / FeedKV */
  PAGE_DATA_FEED_LIST: 2,
  LAYOUT_FEED: 2,
  FEED_BUSINESS_INFO: 5,
  KV_KEY: 1,
  KV_VALUE: 2,
  /* PersonalizedDataRes */
  PERSONALIZED_THREAD_LIST: 2,
  PERSONALIZED_BANNER_LIST: 9,
  PERSONALIZED_LIVE_ANSWER: 17,
  /* ThreadListDataRes */
  THREADLIST_BANNER_LIST: 3,
  /* GeneralTabListDataRes */
  GENERALTAB_APP_LIST: 10,
  /* PbPageDataRes（帖子详情页 cmd=302001/309751） */
  PBPAGE_FLOOR_LIST: 7,
  PBPAGE_AD_BUBBLE: 55
};

var MARK_REMOVE = { remove: true };

/* ------------------------------------------------------------------ *
 * 字节工具（ES5 / JavaScriptCore 兼容）
 * ------------------------------------------------------------------ */
function asciiBytes(s) {
  var a = new Uint8Array(s.length), i;
  for (i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0xff;
  return a;
}

function toUint8Array(v) {
  if (v == null) return null;
  if (typeof Uint8Array !== 'undefined' && v instanceof Uint8Array) return v;
  if (typeof ArrayBuffer !== 'undefined' && v instanceof ArrayBuffer) return new Uint8Array(v);
  if (typeof v === 'string') {
    var a = new Uint8Array(v.length), i;
    for (i = 0; i < v.length; i++) a[i] = v.charCodeAt(i) & 0xff;
    return a;
  }
  if (typeof v === 'object' && typeof v.length === 'number') {
    var b = new Uint8Array(v.length), j;
    for (j = 0; j < v.length; j++) b[j] = v[j] & 0xff;
    return b;
  }
  return null;
}

function toBinaryString(bytes) {
  var parts = [], CHUNK = 0x8000, i;
  for (i = 0; i < bytes.length; i += CHUNK) {
    var sub = bytes.subarray(i, i + CHUNK);
    parts.push(String.fromCharCode.apply(null, Array.prototype.slice.call(sub)));
  }
  return parts.join('');
}

function concatParts(parts) {
  var n = 0, i, p = 0;
  for (i = 0; i < parts.length; i++) n += parts[i].length;
  var out = new Uint8Array(n);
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
    /* protobuf varint 最长 10 字节：负 int32/int64 会被符号扩展成 10 字节，
     * 大 int64（贴吧的 tid / 时间戳 / 用户 id）也常见 8~10 字节。
     * 【2026-12-06 修复】旧实现只允许 7 字节，导致推荐页响应里带大整数的
     * 帖子条目解析直接抛错 -> 整份响应 fail-open -> 推荐页广告一条都没删。
     * 这里只用于「定位下一个字段」，value 精度对长 varint 不影响（长度/标志位都是小值）。 */
    if (++guard >= 10) return { ok: false };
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

/* 严格解析一个 message 区间；任何异常抛出（由最外层 fail-open 兜住） */
function parseFields(b, p, end) {
  var fields = [], i = p;
  if (!b || end > b.length) throw new Error('bad-range');
  while (i < end) {
    var start = i;
    var t = readVarint(b, i, end);
    if (!t.ok) throw new Error('varint');
    var fn = Math.floor(t.value / 8), wt = t.value % 8;
    if (fn < 1 || fn > 1048576) throw new Error('fn');
    if (wt !== 0 && wt !== 1 && wt !== 2 && wt !== 5) throw new Error('wt');
    var payloadStart = -1, payloadEnd = -1, j = t.next;
    if (wt === 0) {
      var v = readVarint(b, j, end);
      if (!v.ok) throw new Error('varint-value');
      i = v.next;
    } else if (wt === 1) {
      i = j + 8;
    } else if (wt === 5) {
      i = j + 4;
    } else {
      var l = readVarint(b, j, end);
      if (!l.ok || l.value > end - l.next) throw new Error('len');
      payloadStart = l.next;
      payloadEnd = l.next + l.value;
      i = payloadEnd;
    }
    if (i > end) throw new Error('overflow');
    fields.push({
      fn: fn, wt: wt, start: start, end: i, tagEnd: t.next,
      payloadStart: payloadStart, payloadEnd: payloadEnd
    });
  }
  return fields;
}

function payloadOf(b, f) {
  return b.subarray(f.payloadStart, f.payloadEnd);
}

function firstField(fields, fn, wt) {
  var i;
  for (i = 0; i < fields.length; i++) {
    if (fields[i].fn === fn && (wt == null || fields[i].wt === wt)) return fields[i];
  }
  return null;
}

function hasMessageField(b, fn) {
  var fields = parseFields(b, 0, b.length);
  var i;
  for (i = 0; i < fields.length; i++) if (fields[i].fn === fn && fields[i].wt === 2) return true;
  return false;
}

function bytesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  var i;
  for (i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function bytesEqualAscii(bytes, s) {
  var nd = asciiBytes(s);
  return bytesEqual(bytes, nd);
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

/* 该字节串里是否出现了广告强特征（用于判定「列表条目是广告」） */
function hasStrongMark(bytes) {
  var i, pos;
  for (i = 0; i < AD_STRONG_MARKS.length; i++) {
    pos = indexOfAll(bytes, asciiBytes(AD_STRONG_MARKS[i]));
    if (pos.length > 0) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * 结构编辑原语
 *   mapMessage(buf, cb)：逐个子字段回调；cb(f, buf) 返回
 *     - null             -> 原样保留
 *     - MARK_REMOVE      -> 整段删除该字段
 *     - { bytes: Uint8Array } -> 以新 payload 替换（重算 length 前缀）
 * ------------------------------------------------------------------ */
function mapMessage(buf, cb) {
  var fields = parseFields(buf, 0, buf.length);
  var out = [], changed = false, i;
  for (i = 0; i < fields.length; i++) {
    var f = fields[i];
    var r = cb(f, buf);
    if (r === MARK_REMOVE) { changed = true; continue; }
    if (r && r.bytes) {
      if (!bytesEqual(payloadOf(buf, f), r.bytes)) {
        var tag = buf.subarray(f.start, f.tagEnd);
        out.push(tag, writeVarint(r.bytes.length), r.bytes);
        changed = true;
        continue;
      }
    }
    out.push(buf.subarray(f.start, f.end));
  }
  if (!changed) return { changed: false, bytes: buf };
  return { changed: true, bytes: concatParts(out) };
}

/* 对匹配 fn 的子 message 逐个执行 edit(payload)（返回新 payload 或 null=不变） */
function editChildren(buf, fn, edit) {
  return mapMessage(buf, function (f, b) {
    if (f.fn !== fn || f.wt !== 2) return null;
    var r = edit(payloadOf(b, f));
    return r ? { bytes: r } : null;
  });
}

/* 删除 matching fn 的子 message（仅 message 类型） */
function dropChildren(buf, fn) {
  return mapMessage(buf, function (f) {
    return (f.fn === fn && f.wt === 2) ? MARK_REMOVE : null;
  });
}

/* 只保留 keep(payload) 为 true 的 matching fn 子 message */
function keepChildren(buf, fn, keep) {
  return mapMessage(buf, function (f, b) {
    if (f.fn === fn && f.wt === 2 && !keep(payloadOf(b, f))) return MARK_REMOVE;
    return null;
  });
}

/* 删除指定 fn 集合的直接子 message */
function clearChildren(buf, fns) {
  return mapMessage(buf, function (f) {
    if (f.wt !== 2) return null;
    var i;
    for (i = 0; i < fns.length; i++) if (fns[i] === f.fn) return MARK_REMOVE;
    return null;
  });
}

/* 累积器：把若干次编辑应用到 state 上 */
function applyEdit(state, editResult) {
  if (editResult.changed && !bytesEqual(state.bytes, editResult.bytes)) {
    state.bytes = editResult.bytes;
    state.changed = true;
  }
  return state;
}

/* ------------------------------------------------------------------ *
 * 广告判定 / 各接口的精准删除
 * ------------------------------------------------------------------ */
/* App 条目里 goods_info（fn30）是广告商品信息；清掉它保留条目骨架，
 * 与社区方案一致，避免误删列表里可能存在的非广告 app 条目。 */
function clearAppGoodsInfo(appPayload) {
  var r = dropChildren(appPayload, 30);
  return r.changed ? r.bytes : null;
}

/* BannerList： fn1 = app(repeated, 吧头 banner 广告位), fn5 = pb_banner_ad */
function pruneBannerList(blPayload) {
  var state = { bytes: blPayload, changed: false };
  /* 带广告强特征的 app 条目整条删除（真机抓包 3/3 命中广告特征） */
  applyEdit(state, keepChildren(state.bytes, PROTO.BANNER_APP, function (app) {
    return !hasStrongMark(app);
  }));
  /* 保留下来的条目清掉 goods_info，防止残留广告商品信息；
   * 单条解析失败时保持原样，绝不因为一条异常数据让整份响应 fail-open。 */
  applyEdit(state, editChildren(state.bytes, PROTO.BANNER_APP, function (app) {
    try { return clearAppGoodsInfo(app); } catch (e) { return null; }
  }));
  /* pb_banner_ad 单条广告同样处理 */
  applyEdit(state, keepChildren(state.bytes, PROTO.BANNER_PB_AD, function (app) {
    return !hasStrongMark(app);
  }));
  applyEdit(state, editChildren(state.bytes, PROTO.BANNER_PB_AD, function (app) {
    try { return clearAppGoodsInfo(app); } catch (e) { return null; }
  }));
  return state;
}

/* ActivityHead： fn13 = is_ad(bool) -> 吧内 header 图片广告 */
function isAdActivityHead(actPayload) {
  try {
    var fields = parseFields(actPayload, 0, actPayload.length);
    var f = firstField(fields, PROTO.ACTIVITY_IS_AD, 0);
    if (!f) return false;
    var v = readVarint(actPayload, f.tagEnd, f.end);  /* varint 值紧跟在 tag 之后 */
    return v.ok && v.value === 1;
  } catch (e) { return false; }  /* 解析不了就别动它 */
}

/* LayoutFactory{fn2 feed} -> FeedLayout{fn5 business_info} -> FeedKV{fn1 key, fn2 value}
 * business_info 里有 key=is_live_card / value=1 的是直播卡片（广告位）。 */
function isLiveFeedCard(itemPayload) {
  try {
    var layoutFields = parseFields(itemPayload, 0, itemPayload.length);
    var feed = firstField(layoutFields, PROTO.LAYOUT_FEED, 2);
    if (!feed) return false;
    var feedPayload = payloadOf(itemPayload, feed);
    var feedFields = parseFields(feedPayload, 0, feedPayload.length);
    var i;
    for (i = 0; i < feedFields.length; i++) {
      if (feedFields[i].fn !== PROTO.FEED_BUSINESS_INFO || feedFields[i].wt !== 2) continue;
      var kvPayload = payloadOf(feedPayload, feedFields[i]);
      var kvFields = parseFields(kvPayload, 0, kvPayload.length);
      var keyField = firstField(kvFields, PROTO.KV_KEY, 2);
      var valueField = firstField(kvFields, PROTO.KV_VALUE, 2);
      if (!keyField || !valueField) continue;
      if (bytesEqualAscii(payloadOf(kvPayload, keyField), 'is_live_card') &&
          bytesEqualAscii(payloadOf(kvPayload, valueField), '1')) return true;
    }
    return false;
  } catch (e) { return false; }  /* 解析不了就别动它 */
}

/* 帖子条目是不是广告：广告强特征，或带 fn113 = ala_info（直播广告贴）
 * 【防御】条目解析失败时按「不是广告」处理（保留原条目），
 * 避免一条异常数据导致整份响应 fail-open、广告一条都删不掉。 */
function isAdThread(threadPayload) {
  if (hasStrongMark(threadPayload)) return true;
  try { return hasMessageField(threadPayload, PROTO.THREAD_ALA_INFO); }
  catch (e) { return false; }
}

/* 帖子详情页「楼层气泡广告」判定（pb/page 楼层里的 fn55）：
 *   - 物料名里带 advertise（实测 "advertisement_test12"）；
 *   - 或者带非百度系落地 URL（实测 xindai.duxiaoman.com 度小满）。
 * 正常楼层的帖子气泡装扮（fn63/fn64/fn86/fn87）不带这两类特征，不会被误删。 */
function isAdBubblePayload(payload) {
  var s = toBinaryString(payload).toLowerCase();
  if (s.indexOf('advertise') >= 0) return true;
  var re = /https?:\/\/([^\/\s"'?#]+)/g, m, host;
  while ((m = re.exec(s)) !== null) {
    host = m[1];
    if (/(^|\.)(baidu\.com|bcebos\.com|bdstatic\.com|bdimg\.com|tieba\.com)$/.test(host)) continue;
    return true;
  }
  return false;
}

/* ---- /c/f/frs/page ---- */
function editFrsPageData(dataPayload) {
  var state = { bytes: dataPayload, changed: false };

  /* 吧信息里的 banner 广告：data.fn2(forum) -> fn33(banner_list) */
  applyEdit(state, editChildren(state.bytes, PROTO.FRSPAGE_FORUM, function (forum) {
    var r = editChildren(forum, PROTO.FORUM_BANNER_LIST, function (bl) {
      var p = pruneBannerList(bl);
      return p.changed ? p.bytes : null;
    });
    return r.changed ? r.bytes : null;
  }));

  /* thread_list：删广告贴 / 直播贴 */
  applyEdit(state, keepChildren(state.bytes, PROTO.FRSPAGE_THREAD_LIST, function (thread) {
    return !isAdThread(thread);
  }));

  /* live_fuse_forum（吧头直播）：整段去掉 */
  applyEdit(state, dropChildren(state.bytes, PROTO.FRSPAGE_LIVE_FUSE));

  /* activityhead：is_ad=true 时删整段 */
  applyEdit(state, keepChildren(state.bytes, PROTO.FRSPAGE_ACTIVITY_HEAD, function (act) {
    return !isAdActivityHead(act);
  }));

  /* page_data.feed_list：删广告卡片 / 直播卡片 */
  applyEdit(state, editChildren(state.bytes, PROTO.FRSPAGE_PAGE_DATA, function (pageData) {
    var r = keepChildren(pageData, PROTO.PAGE_DATA_FEED_LIST, function (item) {
      return !hasStrongMark(item) && !isLiveFeedCard(item);
    });
    return r.changed ? r.bytes : null;
  }));

  return state;
}

/* ---- /c/f/frs/threadlist ---- */
function editThreadListData(dataPayload) {
  var state = { bytes: dataPayload, changed: false };
  applyEdit(state, editChildren(state.bytes, PROTO.THREADLIST_BANNER_LIST, function (bl) {
    var p = pruneBannerList(bl);
    return p.changed ? p.bytes : null;
  }));
  return state;
}

/* ---- /c/f/excellent/personalized ---- */
function editPersonalizedData(dataPayload) {
  var state = { bytes: dataPayload, changed: false };

  /* banner 广告：data.fn9 = banner_list */
  applyEdit(state, editChildren(state.bytes, PROTO.PERSONALIZED_BANNER_LIST, function (bl) {
    var p = pruneBannerList(bl);
    return p.changed ? p.bytes : null;
  }));

  /* 推荐流：删广告贴 / 直播贴 */
  applyEdit(state, keepChildren(state.bytes, PROTO.PERSONALIZED_THREAD_LIST, function (thread) {
    return !isAdThread(thread);
  }));

  /* 推荐页上方 banner 广告：data.fn17 = live_answer */
  applyEdit(state, dropChildren(state.bytes, PROTO.PERSONALIZED_LIVE_ANSWER));

  return state;
}

/* ---- /c/f/frs/generalTabList ---- */
function editGeneralTabListData(dataPayload) {
  var state = { bytes: dataPayload, changed: false };
  /* data.fn10 = app_list(repeated App) */
  applyEdit(state, keepChildren(state.bytes, PROTO.GENERALTAB_APP_LIST, function (app) {
    return !hasStrongMark(app);
  }));
  applyEdit(state, editChildren(state.bytes, PROTO.GENERALTAB_APP_LIST, clearAppGoodsInfo));
  return state;
}

/* ---- /c/f/pb/page（帖子详情页）：只删楼层里的「气泡广告块」fn55，楼层本身保留 ---- */
function editPbPageData(dataPayload) {
  var state = { bytes: dataPayload, changed: false };
  applyEdit(state, editChildren(state.bytes, PROTO.PBPAGE_FLOOR_LIST, function (floor) {
    var r = mapMessage(floor, function (f, b) {
      if (f.fn === PROTO.PBPAGE_AD_BUBBLE && f.wt === 2 &&
          isAdBubblePayload(payloadOf(b, f))) return MARK_REMOVE;
      return null;
    });
    return r.changed ? r.bytes : null;
  }));
  return state;
}

/* ------------------------------------------------------------------ *
 * 顶层：定位 data 字段 + 按接口分发
 * ------------------------------------------------------------------ */
function pickHandler(url) {
  if (url.indexOf('/c/f/frs/page') >= 0) return editFrsPageData;
  if (url.indexOf('/c/f/frs/threadlist') >= 0) return editThreadListData;
  if (url.indexOf('/c/f/excellent/personalized') >= 0) return editPersonalizedData;
  if (url.indexOf('/c/f/frs/generalTabList') >= 0) return editGeneralTabListData;
  if (url.indexOf('/c/f/pb/page') >= 0) return editPbPageData;
  return null;
}

/* 把根响应里 fn2(data) 替换成编辑后的 payload；其余字段原样保留 */
function replaceDataField(rootBytes, dataField, newPayload) {
  var tag = rootBytes.subarray(dataField.start, dataField.tagEnd);
  return concatParts([
    rootBytes.subarray(0, dataField.start),
    tag,
    writeVarint(newPayload.length),
    newPayload,
    rootBytes.subarray(dataField.end)
  ]);
}

/* 返回编辑后的 Uint8Array；无变化/不适用返回 null（调用方 fail-open） */
function stripBody(bytes, url) {
  if (!bytes || bytes.length < 8) return null;
  var handler = pickHandler(url || '');
  if (!handler) return null;

  var root = parseFields(bytes, 0, bytes.length);   // 解析失败 -> 抛出，由调用方 fail-open
  var dataField = firstField(root, PROTO.ROOT_DATA, 2);
  if (!dataField) return null;

  var state = handler(payloadOf(bytes, dataField));
  if (!state.changed || bytesEqual(state.bytes, payloadOf(bytes, dataField))) return null;

  var out = replaceDataField(bytes, dataField, state.bytes);
  /* 自检：改写后根 message 必须仍能被完整解析；且只允许变小 */
  parseFields(out, 0, out.length);
  if (out.length >= bytes.length) return null;
  return out;
}

/* ------------------------------------------------------------------ *
 * 平台适配层
 * ------------------------------------------------------------------ */
function copyObj(o) {
  var r = {}, k;
  for (k in o) if (Object.prototype.hasOwnProperty.call(o, k)) r[k] = o[k];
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

/* 全部提示已按用户要求移除：保留函数签名兼容调用点，函数体恒为空。
 * 即使手机端仍缓存着 DEBUG=true 的旧脚本，新版本下载后也不会再弹任何通知。 */
function notify(title, sub, msg) {
  return;  // 静音：不发送任何通知
}

/* gzip 兜底：正常情况下客户端已解压，只有拿到裸 gzip 时才需要 */
function tryGunzip(bytes) {
  try {
    if (typeof $utils === 'undefined' || !$utils) return null;
    var fn = null;
    if (typeof $utils.ungzip === 'function') fn = $utils.ungzip;
    else if (typeof $utils.inflate === 'function') fn = $utils.inflate;
    else if (typeof $utils.decompress === 'function') fn = $utils.decompress;
    if (!fn) return null;
    var dec = toUint8Array(fn(bytes));
    return (dec && dec.length > 2) ? dec : null;
  } catch (e) { return null; }
}

/* 本地解压过 gzip 时，回写前必须剥掉压缩相关的响应头 */
function stripEncodingHeaders(headers) {
  var r = copyObj(headers || {}), k;
  for (k in r) {
    if (!Object.prototype.hasOwnProperty.call(r, k)) continue;
    var lk = k.toLowerCase();
    if (lk === 'content-encoding' || lk === 'content-length' || lk === 'transfer-encoding') delete r[k];
  }
  return r;
}

function pathName(url) {
  var i = (url || '').indexOf('/c/');
  if (i < 0) return '(unknown)';
  var s = url.substring(i);
  var q = s.indexOf('?');
  return q >= 0 ? s.substring(0, q) : s;
}

function run() {
  try {
    /* ---- 请求阶段（模块已不再挂请求脚本；万一被挂到请求阶段，直接放行） ---- */
    if (typeof $request !== 'undefined' && $request &&
        (typeof $response === 'undefined' || !$response)) {
      $done({});
      return;
    }

    /* ---- 响应阶段 ---- */
    if (typeof $response === 'undefined' || !$response) { $done({}); return; }

    var url = (typeof $request !== 'undefined' && $request && $request.url) ? $request.url : '';
    if (!pickHandler(url)) { $done({}); return; }

    var rawSlot = responseBodySlot();
    if (rawSlot == null) { $done({}); return; }
    var incomingIsString = (typeof rawSlot === 'string');
    var bytes = toUint8Array(rawSlot);
    if (!bytes || bytes.length < 8) { $done({}); return; }

    var decompressed = false;
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      var plain = tryGunzip(bytes);
      if (!plain) {
        notify('贴吧去广告', '响应仍是 gzip，已原样放行', '本版本无 $utils 解压能力');
        $done({});
        return;
      }
      bytes = plain;
      decompressed = true;
    }

    var out = stripBody(bytes, url);
    if (!out) {
      notify('贴吧去广告', '本次无广告可删（已原样放行）',
        pathName(url) + '｜' + bytes.length + 'B');
      $done({});
      return;
    }

    var removed = bytes.length - out.length;
    var payload = incomingIsString ? toBinaryString(out) : out;

    if (decompressed) {
      /* 只有本地解压过才需要动响应头：告诉客户端后续内容是未压缩明文 */
      var headers = stripEncodingHeaders($response.headers);
      headers['Content-Length'] = String(out.length);
      $done({ headers: headers, body: payload });
    } else {
      /* 与成熟方案一致：只回写 body，响应头一律不动 */
      $done({ body: payload });
    }

    notify('贴吧去广告', '已删除广告',
      pathName(url) + '｜' + bytes.length + 'B → ' + out.length + 'B（-' + removed + 'B）' +
      '｜' + (incomingIsString ? 'string' : 'uint8') +
      (decompressed ? '｜本地解压' : ''));
  } catch (e) {
    notify('贴吧去广告', '脚本异常（已原样放行）', String(e && e.message ? e.message : e));
    $done({});  // fail-open：绝不写坏响应
  }
}

/* Node 本地测试入口 / Shadowrocket 执行入口 */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    stripBody: stripBody,
    pickHandler: pickHandler,
    parseFields: parseFields,
    asciiBytes: asciiBytes,
    hasStrongMark: hasStrongMark,
    pruneBannerList: pruneBannerList,
    isLiveFeedCard: isLiveFeedCard,
    isAdThread: isAdThread,
    isAdActivityHead: isAdActivityHead,
    isAdBubblePayload: isAdBubblePayload,
    editPbPageData: editPbPageData,
    AD_STRONG_MARKS: AD_STRONG_MARKS,
    PROTO: PROTO
  };
} else {
  run();
}
