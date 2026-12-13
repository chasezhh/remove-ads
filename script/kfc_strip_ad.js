/*
 * kfc_strip_ad.js
 * 肯德基 App 开屏 / 弹窗 / 附近门店广告清理（Shadowrocket / Surge）
 *
 * 背景（2026-12-13 Charles 抓包确认）：
 *   dynamicad.kfc.com.cn 是「首页动态组件配置 API」，不是纯广告域——
 *   /api/app/newad/{bootStrap,multiBrand,notHomepage,grid,promotionzone,newFeeds}
 *   返回开屏广告 + 首页 tab/头部/推荐/feed 整套配置。整域 REJECT 会导致首页刷新失败，
 *   所以不能用域名规则；广告和内容混在同一个 JSON 里，只能按字段清理。
 *
 * 本脚本只处理广告字段，其余字段原样返回：
 *   /api/app/newad/bootStrap    body.bootStrapAd = 开屏广告
 *   /api/app/nearbyStoreAds     body.adList      = 附近门店广告
 *   /api/app/newad/newpop       body 下的弹窗列表字段（实测抓包为空，按常见键名兜底清理）
 *
 * 安全边界：任何异常 / 非 JSON / 无需修改 -> $done({}) 原样放行（fail-open），
 *          绝不写坏 KFC 首页配置响应。
 */

var SCRIPT_VERSION = 'kfc-20261213a';
var DEBUG = false;

function log() {
  if (!DEBUG) return;
  try { console.log.apply(console, arguments); } catch (e) {}
}

/* v 是非空数组/对象（广告列表）时清空并返回 true；已为空或不是列表则 false */
function clearList(obj, key) {
  if (!obj || !Object.prototype.hasOwnProperty.call(obj, key)) return false;
  var v = obj[key];
  if (v == null) return false;
  if (typeof v === 'object') {
    if (typeof v.length === 'number') {
      if (v.length === 0) return false;      /* 已经是空数组，无需改写 */
      obj[key] = [];
      return true;
    }
    if (Object.keys(v).length === 0) return false;  /* 空对象，无需改写 */
    obj[key] = [];
    return true;
  }
  return false;
}

/* 按接口清广告字段；返回 true 表示有改动 */
function stripKfcAd(obj, url) {
  if (!obj || typeof obj !== 'object' || !obj.body || typeof obj.body !== 'object') return false;
  var body = obj.body;
  var changed = false;

  if (url.indexOf('/api/app/newad/bootStrap') >= 0) {
    /* 开屏广告列表 */
    if (clearList(body, 'bootStrapAd')) changed = true;
    log('bootStrap: bootStrapAd cleared = ' + changed);
  } else if (url.indexOf('/api/app/nearbyStoreAds') >= 0) {
    /* 附近门店广告（实测响应 body:{"adList":[]}） */
    if (clearList(body, 'adList')) changed = true;
    log('nearbyStoreAds: adList cleared = ' + changed);
  } else if (url.indexOf('/api/app/newad/newpop') >= 0) {
    /* 弹窗广告：抓包中本次 body 为空，按常见字段名兜底 */
    var keys = ['newpop', 'newPop', 'popup', 'popupAd', 'popList', 'popupList', 'adList'];
    for (var i = 0; i < keys.length; i++) {
      if (clearList(body, keys[i])) changed = true;
    }
    log('newpop: cleared = ' + changed);
  }
  return changed;
}

try {
  var url = (typeof $request !== 'undefined' && $request && $request.url) ? $request.url : '';
  var raw = (typeof $response !== 'undefined' && $response) ? $response.body : null;

  /* JSON 响应正常情况下是字符串；拿不到字符串（二进制/gzip/空）就放行 */
  if (typeof raw !== 'string' || raw.length === 0) {
    log('non-string or empty body, pass through');
    $done({});
  } else {
    var obj = JSON.parse(raw);
    if (!stripKfcAd(obj, url)) {
      $done({});
    } else {
      $done({ body: JSON.stringify(obj) });
    }
  }
} catch (e) {
  log('exception: ' + (e && e.message ? e.message : e));
  $done({});   /* fail-open：绝不写坏响应 */
}
