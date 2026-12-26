# remove-ads

Shadowrocket 去广告规则仓库。把主配置里的巨型上游广告规则集和 app 专属规则抽离成独立文件，
主配置从 3.11 MB 降到约 55 KB（缩减约 98.3%），Shadowrocket 加载速度显著提升。

## 文件结构

```
adblock.list            段4  AdBlock 广告规则集    35,976 条  → RULE-SET 引用   [外部 ①]
johnshall.list          段4b Johnshall 纯广告规则  46,528 条  → RULE-SET 引用   [外部 ②]
awa.list                段4c AWAvenue 纯广告规则（Only.Ads 过滤快照）  525 条  → RULE-SET 引用   [外部 ⑨]
module/
  bilibili.module       BiliBili 去广告    3 条域名拒绝 + 9 条 URL Rewrite + 3 个脚本（热门页/视频页脚本本仓库自建，开屏/推荐流用 Sparkle）  [外部脚本 ⑥]
  app-ads-cn.module     国内 App 广告拦截  肯德基/顺丰/广点通/知乎/贴吧/威锋/墨迹天气/通用追踪    [本仓库自建]
  douyin.module         抖音头条系广告拦截  22 条遥测与素材域名                     [本仓库自建]
  sr_proxy_exempt.module 代理豁免（自定义域名走代理，须置于 GMOogway 模块之上）      [本仓库自建]
script/
  dyxs.js               第一会所(dyxs28.com) 网页去广告                          [本仓库自建]
  Mitaku.js             mitaku.net 网页去广告                                   [本仓库自建]
  zhihu.js              知乎 App 去广告（开屏/推荐流/回答页/悬浮框）               [本仓库自建]
  tieba_strip_ad.js     百度贴吧去广告（推荐页/进吧页/Tab页/吧内列表/帖子详情页，删除 protobuf 响应里的广告字段）  [本仓库自建]
  kfc_strip_ad.js       肯德基去广告（开屏/附近门店/弹窗广告，JSON 响应字段清理，保留首页配置）  [本仓库自建]
  bilibili_popular_slim.js  B站热门页去广告（gRPC protobuf 按字段号删推广 item，不做全量解码）  [本仓库自建]
  bilibili_view_slim.js B站视频页去广告（View / RelatesFeed / PlayPause：删推广卡 + AdsControlDto 广告配置）  [本仓库自建]
maintenance/
  sync-awa.js           重新生成 awa.list 的同步/过滤脚本（拉 AWAvenue Only.Ads → 去重过滤 → 写文件）  [本仓库自建]
sr_cnip_ad-slim.conf    瘦身后的主配置  55.1 KB / 1,352 行
```

标注 `[外部 N]` 的文件内容引用自其他项目，完整来源地址见下方「外部来源标注」；
`[本仓库自建]` 为抓包实测或本地编写，无外部依赖。

`script/` 下的脚本由主配置 `[Script]` 段或 `module/*.module` 通过远程 URL 引用，**无需手动添加**。
早期这 3 个脚本（dyxs / Mitaku / zhihu）用的是 `script-path=dyxs.js` 这类相对路径，依赖设备本地
文件——换设备、重装 Shadowrocket 或清理缓存后就会失效。现已全部改为 GitHub 远程地址。

> `tieba_strip_ad.js`、`kfc_strip_ad.js`、`bilibili_popular_slim.js`、`bilibili_view_slim.js` 是本仓库修改**响应体**的脚本。

> **贴吧**：广告卡片由服务端混在 protobuf 响应里下发，覆盖 `personalized`（推荐页）、`frs/page`（进吧页/详情页）、
> `frs/generalTabList`（Tab 列表页）、`frs/threadlist`（吧内帖子列表页）与
> `pb/page`（帖子详情页，2026-12-07 新增：删楼层里的「气泡广告」fn55）五个接口；
> `[URL Rewrite]` 只能拦请求、删不掉响应里的 item（会留空白占位）。
> 该脚本按 Tieba 的 `.proto` 字段号**精准删除广告字段**：只从重复列表里删除广告条目
> （吧头 banner 广告位、直播/广告贴、feed_list 直播卡片、详情页楼层气泡广告等），
> 其余字段原样透传，并自底向上重算 length 前缀；全路径 fail-open，解析异常即原样放行。
> **绝不删除承载页面主体的单体 message**——旧版盲扫特征曾把 `data.forum`（吧信息）当广告
> 整条删掉，真机表现为「提示过滤成功但整页无内容」，2026-12-06 已重写修复；
> 详情页也只删楼层的 fn55 广告块，楼层内容与用户自己的帖子气泡装扮都保留。
> 回写只 `$done({ body })`，不改 `Content-Type` / `Content-Length`。
> 需要 Shadowrocket **2.1.90+**（`binary-body-mode` 参数）与 MITM 解密 `tiebac.baidu.com`。
>
> **肯德基**：`dynamicad.kfc.com.cn` 是首页动态组件配置 API（开屏广告 + 首页 tab/推荐/feed 配置混在同一 JSON），
> 不能用域名规则整域拦（会首页无法刷新）。`kfc_strip_ad.js` 只清广告字段：
> `bootStrap.body.bootStrapAd`（开屏）、`nearbyStoreAds.body.adList`（附近门店）、`newpop` 的弹窗列表，
> 其余字段原样返回；fail-open。需要 MITM 解密 `dynamicad.kfc.com.cn`（Charles 抓包已验证无证书固定）。

## 在 Shadowrocket 中使用

1. 把 `sr_cnip_ad-slim.conf` 导入 Shadowrocket（配置 → 右上角 → 添加配置 → 从文件导入）
2. 在「模块」页面添加本仓库的四个 `.module`：
   - `https://raw.githubusercontent.com/chasezhh/remove-ads/master/module/bilibili.module`
   - `https://raw.githubusercontent.com/chasezhh/remove-ads/master/module/app-ads-cn.module`
   - `https://raw.githubusercontent.com/chasezhh/remove-ads/master/module/douyin.module`
   - `https://raw.githubusercontent.com/chasezhh/remove-ads/master/module/sr_proxy_exempt.module`（自定义域名走代理，**顺序见下**）
3. 若你另外订阅了外部的 GMOogway `sr_reject_list.module`，务必把 `sr_proxy_exempt.module`
   拖到它**上方**——模块规则优先于配置规则，顺序反了会导致下列自定义域名仍被 REJECT。
   详见下方「外部来源标注 ③」。
4. 确认 `[MITM]` 已开启并按提示安装、信任证书

> ⚠️ **关于 MITM 证书**：仓库里的配置**不含** `ca-p12` / `ca-passphrase`。
> 原配置曾内嵌 CA 私钥（PKCS#12），而本仓库是公开的——
> 私钥一旦推送，任何人都能解密你的 HTTPS 流量。现已移除。
> 首次导入后 Shadowrocket 会自动生成新 CA，请到「HTTPS 解密」重新安装证书，
> 并在 iOS「设置 → 通用 → 关于本机 → 证书信任设置」中信任它。
> **不要再把私钥写回仓库文件**；如需备份含私钥的配置，只存本地并加入 `.gitignore`。

`.list` 文件无需手动添加，主配置里的 `RULE-SET` 行会自动拉取。

## 规则优先级

主配置规则顺序（自上而下，先命中先生效）：

| 段 | 内容 | 说明 |
|---|---|---|
| 0 | 广告优先 | 被宽泛 PROXY 父域遮蔽的广告域名，提至最高优先级 |
| 1 | 代理豁免 | 父域被广告规则 REJECT、必须放行的域名 |
| 2 | 用户自定义 | 原有 PROXY/DIRECT 规则 |
| 3 | 手工 Reject | |
| **4** | **RULE-SET × 3** | **adblock.list + johnshall.list + awa.list** |
| 5 | 手工 Proxy | |

**模块规则优先于配置规则。** 若某域名被模块 REJECT 覆盖而你需要它走代理，
必须在配置段 1「代理豁免」中显式加一条 `PROXY` 规则。

## 维护方式

- **改上游广告集** → 编辑 `adblock.list` / `johnshall.list`，push 后 Shadowrocket 自动更新
- **更新 AWAvenue 快照** → `node maintenance/sync-awa.js`（拉上游 Only.Ads → 去重过滤 → 写 `awa.list`；`--check` 只检查不写入），然后 commit/push
- **改某个 app 的规则** → 编辑对应 `.module`，不影响其他 app
- **改脚本逻辑** → 编辑 `script/*.js`，push 后在 Shadowrocket 里下拉刷新配置即可生效
- **改个人代理规则** → 编辑 `sr_cnip_ad-slim.conf` 的段 1 / 段 2 / 段 5

## 校验

以下为 2026-12-05 首次拆分时的等价性基线（之后模块/规则持续增改，条目数已不再一一对应）：

- 原始 `[Rule]` 条目 83,581 = 主配置 1,047 + `.list` 82,504 + 模块 32
- 丢失规则 **0** 条
- 策略反转 **0** 处

后续新增校验：

- AWAvenue Only.Ads 上游 684 条 → 过滤后保留 **525** 条（已覆盖 157、排除 Spotify heads 2、保护名单 0；明细见外部来源 ⑨）

## 外部来源标注

以下内容**引用自其他仓库 / 第三方项目**，本仓库只做拆分、托管或改写，版权归原作者所有。
标注序号与上方「文件结构」中的 `[外部 N]` 对应。

### ① AdBlock 广告规则集 → `adblock.list`

- 来源项目：Johnshall / Shadowrocket-ADBlock-Rules-Forever
- 来源地址：https://github.com/Johnshall/Shadowrocket-ADBlock-Rules-Forever
- 说明：取自原配置段 4，快照时间 `2023-07-14 23:02:18`，未按上游实时更新，已过期约 3 年。

### ② Johnshall 纯广告规则集 → `johnshall.list`

- 来源项目：Johnshall / Shadowrocket-ADBlock-Rules-Forever（`sr_ad_only.conf`）
- 来源地址：https://github.com/Johnshall/Shadowrocket-ADBlock-Rules-Forever
- 说明：取自原配置段 4b「官方最新纯广告规则集」，快照副本，不自动跟随上游。

### ③ GMOogway REJECT 模块 → 外部订阅，不在本仓库

- 来源项目：GMOogway / shadowrocket-rules（`sr_reject_list.module`，约 20 万行）
- 主地址：https://raw.githubusercontent.com/GMOogway/shadowrocket-rules/master/sr_reject_list.module
- 备用直连：https://cdn.jsdelivr.net/gh/GMOogway/shadowrocket-rules@master/sr_reject_list.module
- 引用位置：主配置第 864–872 行注释；由用户在 Shadowrocket「模块」页单独订阅。
- ⚠️ 该模块 REJECT 范围极广，可能覆盖本仓库 `sr_proxy_exempt.module` 中的自定义域名。
  因此 `module/sr_proxy_exempt.module` 必须置于其上方才能生效。

### ④ 广告 App 规则 → 已移除，仅留注释

- 来源项目：chasezhh / rules（`ssr/app_ad.list`）
- 仓库地址：https://github.com/chasezhh/rules
- 文件地址：https://github.com/chasezhh/rules/blob/master/ssr/app_ad.list
- 引用位置：主配置第 530 行注释。移除原因：该 URL 是 GitHub 网页版而非规则文件，
  Shadowrocket 无法解析，实际从未生效；其覆盖域名已由 ①② 涵盖。
  若需重新启用，应改用 raw 地址：
  `https://raw.githubusercontent.com/chasezhh/rules/master/ssr/app_ad.list`

### ⑤ YouTube 去广告脚本 → 主配置 `[Script]` 远程引用

- 来源项目：Maasea / sgmodule
- 仓库地址：https://github.com/Maasea/sgmodule
- `youtube.request.js`：https://raw.githubusercontent.com/Maasea/sgmodule/master/Script/Youtube/youtube.request.js
- `youtube.response.js`：https://raw.githubusercontent.com/Maasea/sgmodule/master/Script/Youtube/youtube.response.js
- 引用位置：主配置第 1298–1299 行（`youtube1` / `youtube2`）。

### ⑥ BiliBili 去广告脚本（Sparkle）→ `module/bilibili.module` 远程引用

- 来源项目：kokoryh / Sparkle（持续维护，2026-12-03 构建）
- 仓库地址：https://github.com/kokoryh/Sparkle
- `bilibili.json.js`：https://raw.githubusercontent.com/kokoryh/Sparkle/refs/heads/master/dist/bilibili.json.js
- 引用位置：`module/bilibili.module` 第 30 行（`bilibili.json`：开屏 / 推荐流 / 我的页 / 标签页）。
- 背景：原 BiliBili 规则引用的 `ddgksf2013/Scripts/bilibili_json.js` 与
  `BiliUniverse/ADBlock/js/*` 均已失效（404），故改用 Sparkle。
- 说明：上游的 `bilibili.protobuf.response.js` 曾用于 gRPC protobuf 接口；2026-12-13 收窄 MITM 后已从
  模块移除——热门页 / 视频页改由本仓库脚本处理（见 ⑥-1 / ⑥-3），其余 protobuf 接口暂未覆盖。

#### ⑥-1 热门页脚本改由本仓库维护 → `script/bilibili_popular_slim.js`

上游 `bilibili.protobuf.response.js` 会把整个 `PopularReply` 反序列化成 JS 对象
（70+ 消息类型），过滤后再全量序列化。2026-12-13 mitmproxy 实测（Shadowrocket 以 VPN 转发，
否则 App 自研网络栈会绕过系统 HTTP 代理，抓不到 `grpc.biliapi.net`）：

| 项目 | 上游脚本 | 本仓库脚本 |
|---|---|---|
| 脚本体积 | 128 KB | 约 17 KB（当前） |
| 单次耗时（Node/V8，233 KB 包） | 5.94 ms | 2.00 ms（`$utils.ungzip`）/ 9.85 ms（纯 JS 解压） |
| 输出条数 | 11 → 9 | 11 → 9（逐条语义一致） |
| 字节序 | protobuf-js 重排 | 保留原始顺序 |

抓包确认的线上结构：

- 响应外层 5 字节帧：`flag(1) + 长度(uint32 BE) + payload`，`flag=1` 表示 payload 是 gzip；
  实测 `Popular/Index` 帧长 30,868 B，解压后 233,142 B
- `PopularReply { 1: repeated app.card.v1.Card }`，实测一页 11 条
- `Card` 的 oneof item：`10=rcmd_one_item`、`11=small_cover_v5_ad`、`12=topic_list` 为推广位；
  `1=small_cover_v5` 需再看 `SmallCoverV5.base` 的 `14=from_type`（非 `recommend` 丢弃）与 `12=ad_info`（非空丢弃）
- 实测 11 条中有 1 条 `rcmd_one_item` + 1 条 `from_type=operation` 被移除，其余 9 条保留

已知代价（上游脚本同样存在）：改写过 protobuf 的接口输出统一为 `flag=0` 明文，
热门页一页由 30 KB 变 224 KB，`PlayViewUnite` 4.5 倍、`MainList` 4.8 倍。
要压回去必须在 JSC 内实现 deflate，暂未做；这也是后续继续优化的方向。

#### ⑥-2 MITM 解密范围是真正的瓶颈（2026-12-13 实测）

排查过程排除项：脚本执行 2 ms、网络 248 ms、拒绝规则、无脚本对照——都不能解释
「从推荐页切到热门页要 5 秒」。最终定位到 **解密范围**：

| 条件 | 热门页表现 |
|---|---|
| MITM 关闭 | 快 |
| 解密 B 站 7 个域名（app / api / live / vc / manga / grpc / biliapi）+ 任意脚本组合 | 慢（约 5 秒） |
| 只解密 `grpc.biliapi.net` + `app.bilibili.com` | **快**（带不带热门脚本都一样快） |

因此：

- `module/bilibili.module` 的 `[MITM]` 只 `%APPEND% grpc.biliapi.net, app.bilibili.com`
- 主配置 `sr_cnip_ad-slim.conf` 的 `[MITM] hostname` 已移除全部 B 站域名，交由模块追加
- `[URL Rewrite]` 只保留能作用于这两个主机的 9 条（`splash/*`、`resource/ip`、`resource/top/activity`、
  `search/square`、`Search/Default`、`Teenagers/ModeStatus`）；`api.bilibili.com` 等不再解密，
  对应规则（pgc / live / manga 等）已删除

#### ⑥-3 视频页推广：两个容易踩的坑（2026-12-14 实测）→ `script/bilibili_view_slim.js`

- **`$utils.ungzip` 不可靠**：Shadowrocket 上它可能返回「原缓冲区的一段」——长度对得上，
  但字节没被解压，导致 protobuf 解析失败、脚本静默 fail-open。两个脚本已改为
  **优先用内置 inflate**，宿主实现只在自研实现失败时兜底。
- **只删推广卡片不够**：`ViewReply` 顶层还有一块 `AdsControlDto` 广告控制配置，
  仅删除列表里的推广卡时，App 会按这份配置把广告位重新渲染出来。
  `bilibili_view_slim.js` 现在会一并删除顶层含 `AdsControlDto` 的字段。
  实测同一响应：只删卡片 175,523 → 151,146 B（仍有 ad 标记，广告仍在）；
  连 `AdsControlDto` 一起删 175,523 → 122,707 B（无 ad 标记，广告消失）。

代价（收窄 MITM 换速度后不再覆盖的部分）：

- `api.bilibili.com`、`api.live.bilibili.com`、`api.vc.bilibili.com`、`manga.bilibili.com`、
  `api.biliapi.net` 不再解密：直播间推荐位、漫画/追番、直播电商等对应的 URL Rewrite 规则已删除，不再拦截
- Sparkle 的 `bilibili.protobuf.response.js` 一并移除：`PlayURL` / `DmView` / `MainList` 等其余
  protobuf 接口未再挂脚本（可后续按 ⑥-1 / ⑥-3 的字节级方式扩展）
- 保留：热门页（`bilibili_popular_slim.js`）、视频页（`bilibili_view_slim.js`）、开屏/推荐流/我的页
  （Sparkle `bilibili.json.js`）与 9 条 URL Rewrite —— 都只需要 `grpc.biliapi.net` + `app.bilibili.com` 两台主机

### ⑦ 网页优化脚本 → 主配置 `[Script]` 远程引用

- 来源项目：ddgksf2013 / Scripts
- 仓库地址：https://github.com/ddgksf2013/Scripts
- `freeok.js`：https://github.com/ddgksf2013/Scripts/raw/master/freeok.js
- `cupbox.js`：https://github.com/ddgksf2013/Scripts/raw/master/cupbox.js
- `zhenbuka.js`：https://github.com/ddgksf2013/Scripts/raw/master/zhenbuka.js
- 引用位置：主配置第 1302–1306 行（freeok / cupbox / zhenbuka）。
- 同仓库已移除的 12 个脚本（netflix/bdys/cokemv/pornhub/lezhu/bimi/18comic/555/
  gimytv/tkys/qianoo/libvio）：依赖的 `ddgksf2013/Html/*.css` 样式仓库被作者删除，
  属死规则，已于 2026-12-04 清理，详见主配置第 1308–1312 行注释。

### ⑧ 贴吧 protobuf 字段号 / 去广告思路参考 → `script/tieba_strip_ad.js`

- 来源项目：app2smile / rules（贴吧去广告插件 `tieba.plugin` 与 `js/tieba-proto.js`）
- 仓库地址：https://github.com/app2smile/rules
- 参考内容：Tieba 各接口的 `.proto` 字段号（`FrsPageResIdl` / `FrsPageDataRes` /
  `ForumInfo` / `BannerList` / `App` / `PageData` / `ThreadListDataRes` /
  `PersonalizedDataRes` / `GeneralTabListDataRes` 等），以及「只清广告字段、
  不删除页面主体 message」「回写只 `$done({body})`、不改响应头」的做法。
- 说明：本仓库脚本为**独立实现**（自带零依赖的 protobuf wire format 编辑层），
  未拷贝其代码；仅按上述公开协议字段号定位广告字段。抓包验证见 `module/app-ads-cn.module` 注释。

### ⑨ AWAvenue 秋风广告规则（Only.Ads）→ `awa.list`

- 来源项目：TG-Twilight / AWAvenue-Ads-Rule（秋风广告规则）
- 仓库地址：https://github.com/TG-Twilight/AWAvenue-Ads-Rule
- 上游文件：`Filters/AWAvenue-Ads-Rule-Surge-RULE-SET-Only.Ads.list`
- 快照版本：`1.7.9-release` / 更新 `2026-12-26 14:10:00 UTC+8`（上游 684 条纯广告规则）
- 许可：上游为 **GPL-3.0**；`awa.list` 是过滤后的衍生快照，再分发请保留署名与许可说明。
- 取用范围：只取 **Only.Ads** 纯广告变体（不含隐私统计 / 不受欢迎类，避免误伤遥测/统计类业务）。
- 过滤规则（`maintenance/sync-awa.js`）：
  - 去掉已被本仓库现有规则覆盖的条目（`adblock.list` / `johnshall.list` / 主配置 / `module/*.module`，无论策略）→ 157 条
  - 去掉保护名单（本仓库脚本/模块依赖的 KFC、墨迹、B 站、贴吧等核心主机）→ 0 条
  - 明确排除 Spotify 音频广告 CDN `heads-fa.spotify.com`、`heads-ak.spotify.com.edgesuite.net`
    （保持配置里 `spotify.com` 走 PROXY 的现有行为）→ 2 条
  - 保留 **525 条**（498 `DOMAIN` + 11 `DOMAIN-SUFFIX` + 3 `DOMAIN-KEYWORD` + 13 `IP-CIDR`）；
    `IP-CIDR` 行去掉 `no-resolve`，与 `adblock.list` / `johnshall.list` 格式一致
- 维护：`node maintenance/sync-awa.js` 重新拉取并生成；`--check` 只比对不写入。上游更新后可按需刷新快照。
- 备注：不要改成直接订阅上游 Shadowrocket 模块——其 `pre-matching` 优先级会盖过本仓库配置里的 PROXY 规则
  （Spotify `heads-*`、`metrics.icloud.com` 等会被抢拦）；如需连隐私统计一起拦，可把脚本里的上游换成
  `Surge-RULE-SET.list`（完整版）/ `-No.Privacy` 变体后重新生成。

---

**本仓库自建、非外部引用**：`module/app-ads-cn.module`、`module/douyin.module`、
`module/sr_proxy_exempt.module`、`module/bilibili.module`（除其中引用的 Sparkle 脚本）、
脚本 `script/dyxs.js` / `script/Mitaku.js` / `script/zhihu.js`（已修知乎 pattern 过宽与 `$done({})`
空响应两个 bug）/ `script/tieba_strip_ad.js` / `script/kfc_strip_ad.js` / `script/bilibili_popular_slim.js` /
`script/bilibili_view_slim.js`，以及 `maintenance/sync-awa.js` 与 `awa.list` 的过滤流程——均由
Charles / Shadowrocket / mitmproxy 抓包实测或本地验证确认（2026-12-05 起）。
