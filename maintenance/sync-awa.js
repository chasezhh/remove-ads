#!/usr/bin/env node
/**
 * sync-awa.js — 生成/更新 awa.list（AWAvenue Only.Ads 过滤快照）
 *
 * 用法（在仓库任意目录执行）:
 *   node maintenance/sync-awa.js            # 拉取上游并写回 awa.list
 *   node maintenance/sync-awa.js --check    # 只计算并比对，有差异时退出码 1（不写文件）
 *   node maintenance/sync-awa.js --from=FILE # 用本地已下载的上游列表文件代替联网（调试/离线）
 *
 * 过滤规则:
 *   1) 只取上游「Only.Ads」纯广告变体（不含隐私统计/不受欢迎类），
 *      上游文件: Filters/AWAvenue-Ads-Rule-Surge-RULE-SET-Only.Ads.list
 *   2) 去掉已被本仓库现有规则覆盖的条目：
 *      adblock.list / johnshall.list / sr_cnip_ad-slim.conf [Rule] / module/*.module [Rule]
 *   3) 去掉保护名单（我们脚本/模块依赖的核心主机）与明确排除项：
 *      - Spotify 音频广告 CDN: heads-fa.spotify.com / heads-ak.spotify.com.edgesuite.net
 *        （我们配置里 spotify.com 走 PROXY，保持 Spotify 现有行为不变）
 *   4) IP-CIDR 行去掉 no-resolve，与 adblock.list / johnshall.list 格式保持一致
 *
 * 依赖: 仅 Node 内置模块（Node 16+；用 https 拉取，不依赖全局 fetch）。
 *        Windows 上 Node TLS 偶发被 reset 时，会自动退回 PowerShell/.NET 下载（再不行用 --from=本地文件）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT_FILE = path.join(ROOT, 'awa.list');
const UPSTREAM_URL =
  'https://raw.githubusercontent.com/TG-Twilight/AWAvenue-Ads-Rule/main/Filters/AWAvenue-Ads-Rule-Surge-RULE-SET-Only.Ads.list';
// raw.githubusercontent 偶尔 ECONNRESET 时的备用镜像（jsDelivr）
const UPSTREAM_MIRRORS = [
  'https://cdn.jsdelivr.net/gh/TG-Twilight/AWAvenue-Ads-Rule@main/Filters/AWAvenue-Ads-Rule-Surge-RULE-SET-Only.Ads.list'
];

// 明确排除：保持现有行为（Spotify 音频广告 CDN；配置里 spotify.com 走 PROXY）
const EXCLUDE = ['heads-fa.spotify.com', 'heads-ak.spotify.com.edgesuite.net'];

// 保护名单：脚本/模块依赖的核心主机，永不打进 awa.list
const PROTECT = [
  // 肯德基（dynamicad/sares 与首页配置、pcp-pic 图片、zztfly SDK）
  'res.kfc.com.cn', 'sares.kfc.com.cn', 'appcommon.kfc.com.cn', 'dynamicad.kfc.com.cn',
  'apprn.kfc.com.cn', 'apporder.kfc.com.cn', 'appprime.kfc.com.cn', 'appcoupon.kfc.com.cn',
  'aiagent.kfc.com.cn', 'aiservices.kfc.com.cn', 'canres.kfc.com.cn', 'mkt.kfc.com.cn',
  'pcp-pic.hwwt8.com', 'bs2.yumchina.com',
  // zztfly SDK（墨迹/肯德基共用）
  'cfgc.zztfly.com', 'cdn-api-auth.zztfly.com', 'log-auth.zztfly.com',
  // 墨迹天气
  'api.moji.com', 'cdn.moji.com', 'ssfo.api.moji.com', 'mcscnf.api.moji.com',
  'arestapi.amap.com', 'm.amap.com', 'ido.gepush.com', 'dispatcher.is.autonavi.com',
  // B 站
  'app.bilibili.com', 'grpc.biliapi.net', 'api.bilibili.com', 'api.live.bilibili.com',
  'api.vc.bilibili.com', 'manga.bilibili.com', 'api.biliapi.net',
  // 贴吧
  'tiebac.baidu.com',
  // 通用业务/主站
  'www.jd.com', 'api.m.jd.com', 'www.taobao.com', 'www.baidu.com',
  'api.weixin.qq.com', 'mp.weixin.qq.com', 'www.google.com', 'github.com',
  'raw.githubusercontent.com'
];

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function addExisting(store, type, val) {
  const t = type.trim().toUpperCase();
  const v = String(val || '').trim().toLowerCase();
  if (!v) return;
  if (t === 'DOMAIN') store.dom.add(v);
  else if (t === 'DOMAIN-SUFFIX') store.suf.add(v);
  else if (t === 'DOMAIN-KEYWORD') store.kw.add(v);
  else if (t === 'IP-CIDR') store.ip.add(v);
}

/** 解析一份无策略 RULE-SET 列表（TYPE,value[...]） */
function loadListRules(store, rel) {
  for (const line of readText(rel).split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const p = t.split(',');
    addExisting(store, p[0], p[1]);
  }
}

/** 解析含 [Rule] 段的配置或模块文件；只取 [Rule] 段里的域名/IP 规则 */
function loadSectionRules(store, rel) {
  let inRule = false;
  for (const line of readText(rel).split(/\r?\n/)) {
    const t = line.trim();
    if (/^\[.+\]$/.test(t)) { inRule = t === '[Rule]'; continue; }
    if (!inRule || !t || t.startsWith('#') || t.startsWith('//') || t.startsWith(';')) continue;
    const p = t.split(',');
    const type = p[0].trim().toUpperCase();
    if (!/^(DOMAIN|DOMAIN-SUFFIX|DOMAIN-KEYWORD|IP-CIDR)$/.test(type)) continue;
    addExisting(store, type, p[1]);
  }
}

function loadExisting() {
  const store = { dom: new Set(), suf: new Set(), kw: new Set(), ip: new Set() };
  loadListRules(store, 'adblock.list');
  loadListRules(store, 'johnshall.list');
  loadSectionRules(store, 'sr_cnip_ad-slim.conf');
  const modDir = path.join(ROOT, 'module');
  for (const f of fs.readdirSync(modDir).filter(x => x.endsWith('.module') && !/\.debug\.module$/.test(x)).sort()) {
    loadSectionRules(store, 'module/' + f);
  }
  return store;
}

// 返回 {covered:boolean, reason:string}
function checkCovered(store, type, value) {
  const v = value.toLowerCase();
  if (type === 'DOMAIN') {
    if (store.dom.has(v)) return { covered: true, reason: 'existing DOMAIN' };
    for (const s of store.suf) if (v === s || v.endsWith('.' + s)) return { covered: true, reason: 'existing DOMAIN-SUFFIX ' + s };
    for (const k of store.kw) if (v.includes(k)) return { covered: true, reason: 'existing DOMAIN-KEYWORD ' + k };
    return { covered: false };
  }
  if (type === 'DOMAIN-SUFFIX') {
    for (const s of store.suf) if (v === s || v.endsWith('.' + s)) return { covered: true, reason: 'existing DOMAIN-SUFFIX ' + s };
    for (const k of store.kw) if (v.includes(k)) return { covered: true, reason: 'existing DOMAIN-KEYWORD ' + k };
    return { covered: false };
  }
  if (type === 'DOMAIN-KEYWORD') {
    for (const k of store.kw) if (v.includes(k)) return { covered: true, reason: 'existing DOMAIN-KEYWORD ' + k };
    for (const s of store.suf) if (v === s || v.endsWith('.' + s)) return { covered: true, reason: 'existing DOMAIN-SUFFIX ' + s };
    return { covered: false };
  }
  if (type === 'IP-CIDR') {
    if (store.ip.has(v)) return { covered: true, reason: 'existing IP-CIDR' };
    return { covered: false };
  }
  return { covered: false };
}

// 候选规则是否会命中保护名单 / 排除名单（域名类）
function hitsHostList(type, value, hosts) {
  const v = value.toLowerCase();
  for (const p of hosts) {
    if (type === 'DOMAIN') { if (v === p || v.endsWith('.' + p)) return p; }
    else if (type === 'DOMAIN-SUFFIX') { if (p === v || p.endsWith('.' + v)) return p; }
    else if (type === 'DOMAIN-KEYWORD') { if (p.includes(v)) return p; }
  }
  return null;
}

function parseUpstream(text) {
  let version = '', updated = '';
  const rules = [];
  for (const raw of text.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t) continue;
    if (t.startsWith('#')) {
      const mv = /^#Version:\s*(.+)$/i.exec(t);
      if (mv) version = mv[1].trim();
      const mu = /^#Update time:\s*(.+)$/i.exec(t);
      if (mu) updated = mu[1].trim();
      continue;
    }
    const p = t.split(',');
    const type = p[0].trim().toUpperCase();
    const val = (p[1] || '').trim();
    if (!/^(DOMAIN|DOMAIN-SUFFIX|DOMAIN-KEYWORD|IP-CIDR)$/.test(type) || !val) continue;
    rules.push({ type, value: val });
  }
  return { version, updated, rules };
}

function build(upstreamText) {
  const { version, updated, rules } = parseUpstream(upstreamText);
  const store = loadExisting();
  const kept = [];
  const stat = { upstream: rules.length, covered: 0, protected: 0, excluded: 0, kept: 0 };

  for (const r of rules) {
    const v = r.value.toLowerCase();
    if (r.type === 'IP-CIDR') {
      if (checkCovered(store, r.type, r.value).covered) { stat.covered++; continue; }
      // 归一化：去掉 no-resolve，保持与 adblock/johnshall 列表一致
      kept.push('IP-CIDR,' + r.value.replace(/,no-resolve\s*$/i, ''));
      stat.kept++;
      continue;
    }
    const ex = hitsHostList(r.type, v, EXCLUDE);
    if (ex) { stat.excluded++; continue; }
    const pr = hitsHostList(r.type, v, PROTECT);
    if (pr) { stat.protected++; continue; }
    if (checkCovered(store, r.type, v).covered) { stat.covered++; continue; }
    kept.push(r.type + ',' + r.value);
    stat.kept++;
  }

  // 按类型分组输出：DOMAIN → DOMAIN-SUFFIX → DOMAIN-KEYWORD → IP-CIDR（同组内保留上游顺序，便于 diff）
  const order = { DOMAIN: 0, 'DOMAIN-SUFFIX': 1, 'DOMAIN-KEYWORD': 2, 'IP-CIDR': 3 };
  kept.sort((a, b) => {
    const ta = a.split(',')[0], tb = b.split(',')[0];
    if (order[ta] !== order[tb]) return order[ta] - order[tb];
    return 0;
  });

  const header = [
    '# AWAvenue Ads Rule (Only.Ads) — 本仓库过滤快照',
    '# ---------------------------------------------------------------------------',
    '# 来源项目 : TG-Twilight/AWAvenue-Ads-Rule  (GPL-3.0)',
    '# 仓库地址 : https://github.com/TG-Twilight/AWAvenue-Ads-Rule',
    '# 上游文件 : Filters/AWAvenue-Ads-Rule-Surge-RULE-SET-Only.Ads.list',
    '# 上游版本 : ' + (version || '?') + ' / 更新 ' + (updated || '?'),
    '# 生成方式 : node maintenance/sync-awa.js',
    '# 过滤说明 : 仅取上游 Only.Ads 纯广告变体；剔除已被本仓库现有规则（adblock.list /',
    '#            johnshall.list / 主配置 / module 规则）覆盖的条目，以及保护名单内域名；',
    '#            并排除 Spotify 音频广告 CDN（heads-fa / heads-ak，保持 spotify.com PROXY 行为）；',
    '#            IP-CIDR 行去掉 no-resolve，与现有列表格式一致。',
    '# 统计     : 上游 ' + stat.upstream + ' 条 → 已覆盖 ' + stat.covered + ' / 保护名单 ' + stat.protected +
      ' / 明确排除 ' + stat.excluded + ' → 保留 ' + stat.kept + ' 条',
    '# 许可     : 上游规则集为 GPL-3.0；本文件为过滤后的衍生快照，再分发请保留本署名与许可说明。',
    '# format: TYPE,value  (policy set by RULE-SET line in main config)',
    ''
  ];
  const out = header.join('\n') + kept.join('\n') + '\n';
  return { out, stat, version, updated };
}

function fetchUrl(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects'));
    const req = https.get(url, { headers: { 'User-Agent': 'remove-ads-sync-awa/1.0' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, url).toString();
        return resolve(fetchUrl(next, redirects + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode + ' for ' + url)); }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.setTimeout(30000, () => req.destroy(new Error('timeout fetching ' + url)));
    req.on('error', reject);
  });
}

/**
 * Windows 兜底：本机 Node 的 TLS 偶尔被对端 reset（ECONNRESET），而 PowerShell/.NET 栈能通。
 * 用 powershell.exe(5.1) / pwsh 的 .NET WebClient 下载到临时文件再读回（UTF-8 去 BOM）。
 */
function fetchViaPowerShell(url) {
  if (process.platform !== 'win32') throw new Error('powershell fallback only on win32');
  const tmp = path.join(os.tmpdir(), 'awa-upstream-' + process.pid + '.list');
  const esc = s => s.replace(/'/g, "''");
  const cmd = "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; " +
    "(New-Object Net.WebClient).DownloadString('" + esc(url) + "') | Set-Content -Path '" + esc(tmp) + "' -Encoding UTF8";
  let lastErr = null;
  for (const exe of ['powershell', 'pwsh']) {
    try {
      execFileSync(exe, ['-NoProfile', '-NonInteractive', '-Command', cmd], { timeout: 60000, stdio: 'pipe' });
      if (!fs.existsSync(tmp)) throw new Error('temp file not written');
      const txt = fs.readFileSync(tmp, 'utf8').replace(/^\uFEFF/, '');
      try { fs.unlinkSync(tmp); } catch (e) {}
      if (!txt || txt.length < 100) throw new Error('empty download');
      return txt;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('powershell fetch failed');
}

async function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check');
  const fromArg = args.find(a => a.startsWith('--from='));
  let upstreamText;
  if (fromArg) {
    upstreamText = fs.readFileSync(fromArg.slice('--from='.length), 'utf8');
  } else {
    const urls = [UPSTREAM_URL].concat(UPSTREAM_MIRRORS || []);
    let lastErr = null;
    for (const u of urls) {
      try { upstreamText = await fetchUrl(u); lastErr = null; break; }
      catch (e) { lastErr = e; console.error('fetch failed (' + u + '): ' + e.message); }
    }
    if (lastErr || !upstreamText) {
      // Node TLS 被 reset 时，Windows 上退回 PowerShell/.NET 下载
      if (process.platform === 'win32') {
        for (const u of urls) {
          try { upstreamText = fetchViaPowerShell(u); lastErr = null; console.error('node fetch failed; used PowerShell fallback: ' + u); break; }
          catch (e) { lastErr = e; console.error('powershell fetch failed (' + u + '): ' + e.message); }
        }
      }
    }
    if (lastErr || !upstreamText) {
      console.error('fetch upstream failed: ' + (lastErr ? lastErr.message : 'empty response'));
      console.error('可先手动下载上游列表，然后: node maintenance/sync-awa.js --from=<本地文件>');
      process.exit(2);
    }
  }

  const { out, stat, version, updated } = build(upstreamText);
  console.log('upstream ' + (version || '?') + ' @ ' + (updated || '?'));
  console.log('rules: upstream=' + stat.upstream + ' covered=' + stat.covered + ' protected=' + stat.protected +
    ' excluded=' + stat.excluded + ' kept=' + stat.kept);

  const old = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, 'utf8') : null;
  if (old === out) {
    console.log('awa.list is up to date (' + stat.kept + ' rules)');
    return;
  }
  if (checkOnly) {
    console.error('awa.list differs from expected output (run without --check to update)');
    process.exit(1);
  }
  fs.writeFileSync(OUT_FILE, out, 'utf8');
  console.log('wrote ' + path.relative(ROOT, OUT_FILE) + ' (' + stat.kept + ' rules, ' + Buffer.byteLength(out) + ' bytes)');
}

main().catch(e => { console.error(e && e.stack ? e.stack : String(e)); process.exit(1); });
