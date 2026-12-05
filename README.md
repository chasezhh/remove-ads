# remove-ads

Shadowrocket 去广告规则仓库。把主配置里的巨型上游广告规则集和 app 专属规则抽离成独立文件，
主配置从 3.11 MB 降到 57 KB（缩减 98.2%），Shadowrocket 加载速度显著提升。

## 文件结构

```
adblock.list            段4  AdBlock 广告规则集    35,976 条  → RULE-SET 引用   [外部 ①]
johnshall.list          段4b Johnshall 纯广告规则  46,528 条  → RULE-SET 引用   [外部 ②]
module/
  bilibili.module       BiliBili 去广告    13 条 URL Rewrite + 3 个脚本          [外部脚本 ⑥]
  app-ads-cn.module     国内 App 广告拦截  肯德基/顺丰/广点通/知乎/通用追踪         [本仓库自建]
  douyin.module         抖音头条系广告拦截  22 条遥测与素材域名                     [本仓库自建]
  sr_proxy_exempt.module 代理豁免（百度贴吧修复，须置于 GMOogway 模块之上）          [本仓库自建]
script/
  dyxs.js               第一会所(dyxs28.com) 网页去广告                          [本仓库自建]
  Mitaku.js             mitaku.net 网页去广告                                   [本仓库自建]
  zhihu.js              知乎 App 去广告（开屏/推荐流/回答页/悬浮框）               [本仓库自建]
sr_cnip_ad-slim.conf    瘦身后的主配置  53.7 KB / 1,331 行
```

标注 `[外部 N]` 的文件内容引用自其他项目，完整来源地址见下方「外部来源标注」；
`[本仓库自建]` 为抓包实测或本地编写，无外部依赖。

`script/` 下的脚本由主配置 `[Script]` 段通过远程 URL 引用，**无需手动添加**。
原先这 3 个脚本用的是 `script-path=dyxs.js` 这类相对路径，依赖设备本地文件——
换设备、重装 Shadowrocket 或清理缓存后就会失效。现已改为 GitHub 远程地址。

## 在 Shadowrocket 中使用

1. 把 `sr_cnip_ad-slim.conf` 导入 Shadowrocket（配置 → 右上角 → 添加配置 → 从文件导入）
2. 在「模块」页面添加本仓库的四个 `.module`：
   - `https://raw.githubusercontent.com/chasezhh/remove-ads/master/module/bilibili.module`
   - `https://raw.githubusercontent.com/chasezhh/remove-ads/master/module/app-ads-cn.module`
   - `https://raw.githubusercontent.com/chasezhh/remove-ads/master/module/douyin.module`
   - `https://raw.githubusercontent.com/chasezhh/remove-ads/master/module/sr_proxy_exempt.module`（贴吧修复，**顺序见下**）
3. 若你另外订阅了外部的 GMOogway `sr_reject_list.module`，务必把 `sr_proxy_exempt.module`
   拖到它**上方**——模块规则优先于配置规则，顺序反了会导致百度贴吧首页提示「网络异常」。
   详见下方「外部来源标注 ③」。
4. 确认 `[MITM]` 已开启并按提示安装、信任证书

> ⚠️ **关于 MITM 证书**：仓库里的配置**不含** `ca-p12` / `ca-passphrase`。
> 原配置曾内嵌 CA 私钥（PKCS#12，口令 `Shadowrocket`），而本仓库是公开的——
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
| **4** | **RULE-SET × 2** | **adblock.list + johnshall.list** |
| 5 | 手工 Proxy | |

**模块规则优先于配置规则。** 若某域名被模块 REJECT 覆盖而你需要它走代理，
必须在配置段 1「代理豁免」中显式加一条 `PROXY` 规则。

## 推送更新（Windows）

双击运行 **`push.bat`** 即可，无需命令行。它会自动完成：暂存 → 提交 → 推送 → 校验 raw URL。

```
push.bat      Windows 双击运行（推荐）
push.sh       Git Bash / macOS / Linux 用：bash push.sh
```

> 这两个脚本属于**本地工具**，已在 `.gitignore` 中排除，不会上传到本仓库。
> 首次克隆仓库后需自行创建，或从本地副本保留。

首次推送会要求输入 GitHub 凭据：

- 用户名：`chasezhh`
- 密码：**GitHub Personal Access Token**，不是登录密码
  （GitHub → Settings → Developer settings → Personal access tokens →
  Generate new token（classic），勾选 `repo` 权限）
- 本仓库已配置独立的凭据文件 `~/.git-credentials-chasezhh`，与其他账号隔离，
  不会影响本机已有的 GitHub / Gitee 凭据。

## 维护方式

- **改上游广告集** → 编辑 `adblock.list` / `johnshall.list`，push 后 Shadowrocket 自动更新
- **改某个 app 的规则** → 编辑对应 `.module`，不影响其他 app
- **改脚本逻辑** → 编辑 `script/*.js`，push 后在 Shadowrocket 里下拉刷新配置即可生效
- **改个人代理规则** → 编辑 `sr_cnip_ad-slim.conf` 的段 1 / 段 2 / 段 5

## 校验

拆分后已验证规则等价性：

- 原始 `[Rule]` 条目 83,581 = 主配置 1,047 + `.list` 82,504 + 模块 32
- 丢失规则 **0** 条
- 策略反转 **0** 处

校验脚本：`verify_split.py`

## 已知问题

`adblock.list` 源自 2023-07-14 的 AdBlock 规则快照，已过期约 3 年。
其中的域名大多仍有效，但建议后续替换为 Johnshall 的最新规则集。

**知乎脚本 pattern 过宽（已修）** — 主配置第 1281 行原为：

```
pattern=^https:\/\/api|appcloud2|www\.zhihu\.com\/     ← 已废弃
```

正则 `|` 优先级最低，实际被拆成三个独立分支，其中 `^https:\/\/api` 只锚定开头、
不限定域名。因此**任何 `https://api*` 的 URL 都会命中知乎脚本**，实测误匹配：
`api.bilibili.com`、`api.live.bilibili.com`、`api.vc.bilibili.com`、
`api.biliapi.net`、`api.m.jd.com`（均在 MITM 解密列表内），另有 2 个域名欺骗变体
（`api.zhihu.com.evil.com`、`api.zhihu.com.cn`）也会命中。

知乎脚本对非知乎响应会走 `else` 分支，`JSON.parse` 后重新 `JSON.stringify` 回写，
可能改动 B 站/京东接口的响应结构。现已改为：

```
pattern=^https:\/\/(?:api|appcloud2|www)\.zhihu\.com\/
```

验证（`verify_zhihu_pattern.py`）：8 个目标 URL 全部命中（无漏拦），
11 个干扰 URL 全部不命中（无误拦）。

**脚本 `$done({})` 后缺 `return`（已修）** — 三个脚本开头原为：

```js
if (!$response.body) { $done({}); }     ← 已废弃
```

`$done()` 不会终止执行，缺少 `return` 时会继续往下走，导致 `body.replace()` 或
`JSON.parse(undefined)` 抛错。实测修复前三个脚本在空响应下**全部抛 TypeError**。

> ⚠️ 注意：修这个问题时**不能用顶层 `return`**。若 Shadowrocket 按裸脚本而非
> 函数包装执行，顶层 `return` 会触发 `SyntaxError: Illegal return statement`，
> 导致**整个脚本彻底失效**——比原 bug 严重得多。因此改用 `else` 结构包裹主体，
> 两种执行方式下都合法。

现改为：

```js
if (!$response.body) {
    $done({});
} else {
    // ... 原有逻辑 ...
}
```

验证（`script/verify_scripts.js`，本地工具，不上传仓库）：88 项断言全部通过，
覆盖裸脚本与函数包装**两种执行模式**、空响应（null / undefined / 空串）、
正常去广告逻辑、非目标 URL 与非 GET 方法不改动。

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
- 引用位置：主配置第 849–850 行注释；由用户在 Shadowrocket「模块」页单独订阅。
- ⚠️ 该模块会把 `h2tcbox.baidu.com` 等贴吧核心域名 REJECT，导致首页「网络异常」。
  本仓库的 `module/sr_proxy_exempt.module` 就是为覆盖它而建，必须置于其上方。

### ④ 广告 App 规则 → 已移除，仅留注释

- 来源项目：chasezhh / rules（`ssr/app_ad.list`）
- 仓库地址：https://github.com/chasezhh/rules
- 文件地址：https://github.com/chasezhh/rules/blob/master/ssr/app_ad.list
- 引用位置：主配置第 514 行注释。移除原因：该 URL 是 GitHub 网页版而非规则文件，
  Shadowrocket 无法解析，实际从未生效；其覆盖域名已由 ①② 涵盖。
  若需重新启用，应改用 raw 地址：
  `https://raw.githubusercontent.com/chasezhh/rules/master/ssr/app_ad.list`

### ⑤ YouTube 去广告脚本 → 主配置 `[Script]` 远程引用

- 来源项目：Maasea / sgmodule
- 仓库地址：https://github.com/Maasea/sgmodule
- `youtube.request.js`：https://raw.githubusercontent.com/Maasea/sgmodule/master/Script/Youtube/youtube.request.js
- `youtube.response.js`：https://raw.githubusercontent.com/Maasea/sgmodule/master/Script/Youtube/youtube.response.js
- 引用位置：主配置第 1279–1280 行（`youtube1` / `youtube2`）。

### ⑥ BiliBili 去广告脚本 → `module/bilibili.module` 远程引用

- 来源项目：kokoryh / Sparkle（持续维护，2026-12-03 构建）
- 仓库地址：https://github.com/kokoryh/Sparkle
- `bilibili.json.js`：https://raw.githubusercontent.com/kokoryh/Sparkle/refs/heads/master/dist/bilibili.json.js
- `bilibili.protobuf.response.js`：https://raw.githubusercontent.com/kokoryh/Sparkle/refs/heads/master/dist/bilibili.protobuf.response.js
- 引用位置：`module/bilibili.module` 第 23–25 行。
- 背景：原 BiliBili 规则引用的 `ddgksf2013/Scripts/bilibili_json.js` 与
  `BiliUniverse/ADBlock/js/*` 均已失效（404），故改用 Sparkle。

### ⑦ 网页优化脚本 → 主配置 `[Script]` 远程引用

- 来源项目：ddgksf2013 / Scripts
- 仓库地址：https://github.com/ddgksf2013/Scripts
- `freeok.js`：https://github.com/ddgksf2013/Scripts/raw/master/freeok.js
- `cupbox.js`：https://github.com/ddgksf2013/Scripts/raw/master/cupbox.js
- `zhenbuka.js`：https://github.com/ddgksf2013/Scripts/raw/master/zhenbuka.js
- 引用位置：主配置第 1283–1287 行。
- 同仓库已移除的 12 个脚本（netflix/bdys/cokemv/pornhub/lezhu/bimi/18comic/555/
  gimytv/tkys/qianoo/libvio）：依赖的 `ddgksf2013/Html/*.css` 样式仓库被作者删除，
  属死规则，已于 2026-12-04 清理，详见主配置第 1289–1293 行注释。

---

**本仓库自建、非外部引用**：`module/app-ads-cn.module`、`module/douyin.module`、
`module/sr_proxy_exempt.module`、本地脚本 `script/dyxs.js` / `script/Mitaku.js` /
`script/zhihu.js`（已修知乎 pattern 过宽与 `$done({})` 空响应两个 bug），
以及 app 专属规则——均由 Charles / Shadowrocket 抓包实测确认（2026-12-05）。
