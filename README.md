# @zaofan/dsh-qqbot

[![CI](https://github.com/zaofan-make/dsh-qqbot/actions/workflows/ci.yml/badge.svg)](https://github.com/zaofan-make/dsh-qqbot/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/%40zaofan%2Fdsh-qqbot?color=brightgreen)](https://www.npmjs.com/package/@zaofan/dsh-qqbot)
[![npm downloads](https://img.shields.io/npm/dw/%40zaofan%2Fdsh-qqbot?label=npm%20downloads)](https://www.npmjs.com/package/@zaofan/dsh-qqbot)
[![GitHub stars](https://img.shields.io/github/stars/zaofan-make/dsh-qqbot?style=flat)](https://github.com/zaofan-make/dsh-qqbot/stargazers)
[![License: AFL-3.0](https://img.shields.io/badge/License-AFL--3.0-blue.svg)](./LICENSE)

**[English](./README_EN.md)** | **简体中文** | 📖 **[User Guide / 用户手册](./docs/USER-GUIDE.md)** | 🔒 **[Security](./SECURITY.md)** | 🤝 **[Contributing](./CONTRIBUTING.md)**

> **In brief (English):** An actively maintained, multi-platform IM gateway & agent runtime plugin for [DeepSeek Harness (dsh)](https://github.com/deepseek-ai/deepseek-harness), connecting bots via **official Bot APIs** (Tencent QQ Official Bot API + DSH Official IM Connector for Feishu/Lark & Telegram). It provides per-chat isolated agent sessions, rate-limit & quota fallbacks, a two-phase delivery journal, interactive cards, a Web control panel, and a hot-reloadable extension SDK. → [Read full English README](./README_EN.md).

基于 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (dsh) 的多平台 IM 机器人**增强插件**（QQ 官方 Bot API 直连 + **v2.0.0 起一等接管 DSH 官方 IM 渠道：飞书/Lark、Telegram 等**）：为每个群聊/私聊分配独立 dsh 会话，并提供限流与配额降级、两阶段投递日志、富媒体与按钮交互卡片、智能价值评分、表情包图库、小传记忆、好感度、定时任务、多实例人格、可视化设置面板与完整扩展生态。

📦 独立维护仓库与 npm 包：[zaofan-make/dsh-qqbot](https://github.com/zaofan-make/dsh-qqbot) · [`@zaofan/dsh-qqbot`](https://www.npmjs.com/package/@zaofan/dsh-qqbot)（早期 fork 自 [tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot)，现已独立演进至 `v2.1.13`，请直接安装 `@zaofan/dsh-qqbot`）
## 🐋 她能帮你……

**一句话**：把 dsh 的 **QQ & 飞书/Lark** 机器人养成"活鱼"——每个群/私聊独立会话、会存表情包、会挑图回你、会发交互按钮卡片、到点自己开口、记得住谁跟它亲疏远近，一台电脑还能同时养好几条性格不同的鲸鱼。

**🚀 不止 QQ！一键接管 DSH 官方 IM（飞书 / Lark 首发，为 Telegram / Discord 等预留接口）**（v2.0.0 重磅升级）
DSH 0.3.0 官方实验 IM 插件虽然能扫码连飞书，但所有群和私聊默认全挤在**同一个会话**里，也没有表情包、小传记忆、好感度、防抖与扩展。v2.0.0 把官方 IM 连接器直接升格为**一等账号**：
- **一键 UI 认领**：在设置页「账号与预设 → 点加号 → **认领官方 IM 机器人**」选中你在官方插件里建好的飞书号，自动隔离数据目录（`dshqqbot-im/<platform>-<selfId>`）并防 QQ 同号互踢，无需改一行配置文件
- **每群 / 每私聊独立会话 + 全管线满血上线**：自动按群与私聊拆出独立 DSH 会话；**防抖聚合、群冷却、`bge-small-zh` 价值评分、小传记忆、好感度/熟识度、表情包自动收藏与检索发送、图片聚合拼图、定时任务、悬浮球 Dock 聊天与全套扩展**原样全跑通
- **紧凑媒体按需下载（不刷盘、不拖慢上下文）**：飞书收到的图/文件/音频不再盲目全量落盘占满硬盘，而是生成紧凑引用 `im-media:#seq.index`，AI 需要时再调 `download_im_media` 按需落盘（跨群隔离、50 MiB / 30s 超时守卫）
- **真实姓名与中文群名解析**：统一的跨平台 `OfficialNameResolver` 转换口（支持飞书 `i18n_names.zh_cn` 中文群名、群成员/私聊真名与 `[当前会话]` 坐标注入，按账号隔离缓存、不污染发言台账）
- **交互按钮卡片零改造直出 + 运行时渠道能力探测 + 卡片原地更新与飞书原生表单（v2.1.0）**：现有 QQ `ctx.setKeyboard(...)` 扩展（如情绪按钮、模型切换卡）**无需改代码**即可自动翻译为飞书原生按钮卡片并接管回调（0ms 原生 Toast + 权限/防抖/二次确认弹窗）；`/preset`、`/model`、远程审批与提问卡支持在飞书等平台**同一张卡原地刷新与终态定格**，多选提问自动渲染**飞书原生复选框 + 自定义输入框 `<form>` 表单卡**；同时支持话题线程（Thread-as-Chat，首次开话题自动从父会话 fork 上下文并去重楼中楼冗余根引用）、`im/reaction` 表情回应扩展透传、两阶段持久化投递日志（2 分钟防诈尸恢复）与 `gain_qq_tools` 跨重启持久化！（注：**`v2.1.0+` 要求 DSH `>= 0.4.0-alpha.1`**；旧版 DSH `0.2.2`/`0.3.x` 请锁定安装 `@zaofan/dsh-qqbot@2.0.2`）
- 👉 **如何安装官方隐藏实验 IM 插件并认领飞书机器人**：见下方 **[🔌 进阶：安装 DSH 官方隐藏实验 IM 插件（接入飞书 / Lark）](#official-im-install)**。

<table>
  <tr>
    <td align="center" width="33%">
      <img src="./docs/assets/telegram-poll-card.jpg" alt="Telegram 交互式按钮投票卡片" width="220" /><br />
      <sub><b>Telegram 交互按钮投票卡</b></sub>
    </td>
    <td align="center" width="33%">
      <img src="./docs/assets/telegram-poll-result.jpg" alt="Telegram 投票实时结算" width="220" /><br />
      <sub><b>实时回调计票与 AI 结算</b></sub>
    </td>
    <td align="center" width="33%">
      <img src="./docs/assets/telegram-media-reply.jpg" alt="Telegram 引用回复与表情包发图" width="220" /><br />
      <sub><b>本地表情包直传与引用回复</b></sub>
    </td>
  </tr>
</table>

**🧠 记得住每一个群友**
聊几句她就会给你建一份**小传**（身份 / 本事 / 经历 / 成就 / 喜好与雷区 / 价值观 / 和她的关系 / 对你的期望），
存在 `.qqbot/people/<openid>.md` 里，是**人也能直接读写**的纯文本。
之后每次跟你说话，她会按**话题契合度**自动挑 1~2 行带回上下文——已经在上下文里的条目不重复注，
聊得越多翻出来的旧事越多；上下文被压缩/清空后还会自己重新想起来。
（在 DSH 界面里直接打字也算主人本人，同样注入。）

**🤳 群里发的图，她偷偷全存进小图库**
自动去重、分「待整理/收藏/回收站」；你说一句"发个开心点的图"，她自己搜库、自己挑、自己发，还会挑场合出手（冷场不发、刷屏限量、同图不连发）。

**⏰ 到点她自己会开口**
"每天早 9 点去群里说早安""30 秒后提醒我喝水"——她说到做到，准点冒泡。

**🧑‍🤝‍🧑 一个电脑，N 条鲸鱼同时在线**
每条号独立 AppID、独立人格、独立图库/定时/闸门，互不串号；Web 页「扫码绑定」手机一扫就上岗。

**💗 她记得住谁亲谁疏**（v1.5.1）
两个维度分开算：**熟识度**（她把你记得多牢——来过几天、说过多少、被点名、接话，慢变量）与**好感度**（她对你什么态度——随每次互动可升可降）。面板里一行一个人，还能**一键导出 Excel** 拿去分享。
- 判定用一个跑在本机的小模型读她的「思考（内心）」与「正文（说出口的话）」：**心里不肯但话仍照顾 = 让步**、**心里亲近而嘴上冷淡 = 不算数**（扣不扣看内心，不看表面）
- 好感度只影响"她愿不愿意自己开口"的松紧：**负好感也只是少主动，绝不冷落、阴阳、攻击**
- 群消息聚合时按「价值 × 好感」**加权平均**综合判断，不会被一句话钓走

**💬 悬浮球 dock：她的随身控制台**（v1.15.10 全面升级）
设置面板右下角的小球，点开就是一整个操作台：**💬 聊天**（像 QQ 一样回放群/私聊记录，气泡+头像，图能放大、本地视频能播、SILK 语音转 mp3 直接听、文件出下载卡，还能在聊天框里直接发文字/插图/发文件——长文本自动拆条连发不被吞；**宽屏 ≥600px 自动双栏**，左侧一键搜群/切私聊、**按会话隔离未发草稿**；切页签局部更新不闪屏、不丢草稿与滚动位置）；**📥 入群审批**、**🔨 锤子**（**🔇 禁言**千人群窗口化流畅搜索+按成员保存禁言时长，**👢 踢人**双通道）；**⚙️ 出站**（适配主动：刚收到真人消息时前几条带引用回你、连发自动转独立消息，定时/后台推送不打扰）。

**🎛️ QQ 指令面板 + 私聊底部菜单 + 一句话让 AI 帮配**（v1.15.6–1.15.8）
不用再死记斜杠命令了！设置页新增「**指令面板**」专页，可视化编辑群聊/私聊指令面板与私聊底部自定义菜单；主人发 `/panel`（或在单会话点「让 AI 帮配」）可直接唤醒 AI 帮你配好菜单与指令。
- **开箱自动铺设私聊开关菜单**（v1.15.8）：机器人连上后若私聊菜单未满，自动铺好两个实用开关（同 AppID 防重复配置）：
  1. **不唤醒AI**：想连续发一堆图和说明时先打开，消息只静默记入上下文不烧 Token；说完了关掉开关再一并唤醒她
  2. **联网搜索**：点开即可触发内置开关扩展示例，按下开关她就知道本轮要联网搜

**🎭 千群千面 + 工具提示词 6 档瘦身**（v1.15.0–1.15.1）
- **每个群独立守则**：单会话设置支持给单个群或私聊覆写专属群守则，不同群不同人设与规矩互不干扰
- **工具提示词精简**：6 档性格风格（极简 / 可爱 / 管家 / 女王 / 傲娇 / 懒散），大幅压缩每轮工具描述开销，省 Token 还不跑偏人设

**🛡️ 电脑自动操作授权 & 方案评审直通 QQ 卡片**（v1.15.3–1.15.7）
全面适配 **DSH 0.3.0**（含 0.3.0-rc.4）：CUA 自动电脑操作授权、Plan Review 方案评审直接以 5×5 / 5×10 按钮卡片发到 QQ（也支持 `/答` 文本回复）；在 DSH Web 界面里直接打字同样自动识别为主人回合。

**🎨 暗色模式 + 移动端与触控适配**（v1.14.0–1.15.10）
设置页全面卡片化改版：支持暗色主题、触控端 ≥44px 大点击区、手机软键盘避让（`visualViewport`）与窄屏底部抽屉；表情包图库支持触控长按进入多选与吸顶操作栏，全局触控长按 `[title]` 弹出可读提示气泡；同时保留 `localStorage['qqs-ui-v2']='0'` 与 `localStorage['qqs-dock-pane']='0'` 一键回退开关。

**🛡️ 群主/群管好帮手**
入群审批 + 禁言 + 查成员，全走官方接口，出错给"人话"（不是管理员/不能禁群主……都告诉你为什么）。

**👢 踢人：两条通道，各有各的用处**

官方 2026-11-16 把「群成员批量移除」从内邀改成**正式开放**，所以现在有两个入口，**不是替代关系**：

| 通道 | 走什么 | 要扫码吗 | 能看到 | 适合 |
|---|---|---|---|---|
| **📋 群成员信息**（老网页版） | 你自己的 QQ 号 + 群官网 | **要**（一次，长期免扫） | **QQ 号、群名片、加头衔、加群时间** | 按 **QQ 号**踢人、想看清这人到底是谁 |
| **🥾 官方踢人**（v1.13.15 新增） | 机器人自己的官方接口 | **不用** | 只有 openid | 手里已有 openid，想免扫码批量踢 |

两个都在面板 **🔨 锤子** 下。也可以直接在 QQ 里跟她说“把群里那个 X 踢了”。

**为什么老网页版必须留着**：官方 API 只给 openid，而 **“这个 openid 到底是哪个 QQ”只有老网页版查得到**。这不是历史包袱，是唯一能力。

**官方踢人的限制**（老实说）：官方「拉群成员列表」还在内邀中，所以它**拿不到名单** —— 能踢的名单来自本地台账（在群里发过言 / 入过群的人），一次最多 20 个。面板里支持搜索、点「➕ 加入」攒成一批再踢。

**🗂️ 归档了也会自己回家**
不小心把她的会话点了「归档」藏进侧边栏深处？不用满世界找——那个会话**下次在 QQ 里被消息触发时**，会自己从归档里摘出来回到侧边栏（你主动归档的其它会话不受影响）。

**🔝 QQ 一有动静，她的会话自己爬到最上面**（v1.6.8）
侧边栏里正在跟你聊的那个会话，不该被别的压着 —— QQ 里一有消息、她**真的回了话**，对应会话就会自动插到「**还热着**」的那批之后（10 分钟内聊过的算热，**置顶的永不动**），冷掉的会话自然被它越过。全程事件驱动、不轮询；宿主没起来、或聊天页没开着时天然不排序。

![侧边栏会话自动重排：刚聊过的那个会话跃到工作区最前，越过了 12 小时 / 1 天前的那批](docs/screenshots/session-reorder.png)

**🖼️ 图能"直接看见"，多图还会自动拼成一张**（v1.12.3，2026-11-06）
群友发的图会作为图片块**直接进上下文**，她不用调工具去读盘 —— "这张是什么"一轮就能答。
连着发好几张也不怕：插件按到达顺序攒进环形缓冲，**竖向拼成一张长图**随那条唤醒消息一起送进去（最新在最下），
**已经拼过的图不会重复进上下文**；当前模型不支持读图时自动跳过，不浪费 token。

**🗜️ 分段压缩：只压尾巴，缓存不破**（v1.12.4）
「无上下文模式」的第三种玩法：消息照常入站，只把「上回合结束 → 本回合开始」这段里多余的消息压成一行占位，
**更早的历史一个字不动** —— 前缀稳定，服务商的 prefix cache 照样命中（命中价常常只有原价 1/10）。
实测连发 10 条、N=3，她上下文里就只剩 8、9、10；@ 她的消息永远不被压；还能设「**价值分 ≥ X 的也保留**」，把分值高、可能真在跟她说话的那几条单独保下来。

**🖥️ 不碰配置文件，设置面板点点点**
怎么回、能发什么图、什么时候开口、什么人格——面板上改完保存即生效（只有增删账号才要重启）。还有 ✏️ 预设人格编辑器，直接在网页里改她的"性格文件"。

**📦 干净又利落**
发图/撤消息用纯文本就能驱动（回复里写 `[MEDIA:image|路径]` / `[RECALL]`）；仓库不含任何机器人凭据与隐私。

**📱 不用开电脑 —— 手机也能 7×24 挂着**
配合社区的 [dsh-mobile-apk](https://github.com/kelai141/dsh-mobile-apk)（**dsh 安卓壳 APK**：WebView UI + 内嵌 Termux 运行时快照，解压即跑），把 dsh 和这只鲸鱼一起装进手机，就是一台**随身在线**的 QQ 机器人 —— 不用为了挂机常开一台电脑。（安卓上通常没有 ONNX 运行时，记得在设置里勾上「**程序兜底（不依赖小模型）**」，见下方说明。）

### 📸 效果展示

图①：dsh 运行后台——思考过程、工具调用、Token 用量一目了然（配合「回复闸门 reply_gate」可让机器人自主判断该开口还是静默吃瓜）；
图②：QQ 群里的抓鬼游戏互动——该回就回、该藏就藏，角色扮演全自动；
图③：斗图实战——机器人用自己收藏的表情包接招回击，图、文分开两条连发。

![后台运行日志（思考过程与工具调用可见）](docs/showcase-1-log.png)

![QQ 群聊互动效果（角色扮演/自主静默）](docs/showcase-2-chat.png)

![斗图实战（发表情包接招回击）](docs/showcase-3-doutu.png)

图④：群管理·入群审批全流程——【群管·入群申请】事件注入 + 【审批轮询】双链路触发，AI 核对 openid 台账后自动放行；
图⑤：QQ 群内放行成功效果——小号申请入群被自动审批通过。

![群管理·入群审批全流程（事件注入+轮询+自动放行）](docs/screenshots/group-admin-approval-log.png)

![群管理·审批放行成功效果](docs/screenshots/group-admin-approval-chat.png)

图⑥：**设置中心**——50 个内置扩展一览，每个都能单独开关、点齿轮改配置；
图⑦：**扩展自注册设置面板**——扩展用 `qqbotSettingsPage` 声明 schema，面板自动渲染出表单，值存成 JSON 供扩展读取。

![设置中心（内置扩展一览与单条开关）](docs/images/settings-center.png)

![扩展自注册设置面板（声明式 schema 自动渲染）](docs/images/ext-settings.png)

---


---

## 正文图组：markdown 图片直接发

DSH 前端会把**回复正文里的 markdown 图片**渲染成图；本插件把同一段文本**原样转发到 QQ** ——
本地路径会自动上传成 `qqbot-media` 引用（读文件头补真实宽高，配额满 100 张自动删最早），不需要调用任何工具。

```markdown
![干饭女王 #400px](D:/pics/a.jpg)

第一幕：本鲸宣布今晚不睡了

![何意味 #400px](D:/pics/b.jpg)
```

**一行一张、连续几行就是图组**（小剧场 / 分镜 / 图文并排），QQ 侧按顺序渲染成一屏。

| DSH 前端 | QQ 群 |
| :---: | :---: |
| ![DSH 前端显示](docs/images/dsh-md-images.png) | ![QQ 群显示](docs/images/qq-md-images.jpg) |

配合表情包库最顺手：`list_stickers` 搜到图 → 把本地路径写进正文 → 图组直接出来，比连发 `send_media` 更像翻漫画。

失败策略：图传不上去时会**原样留在文字里**（不阻断本条，不会吞掉正文）。

---

## 交付文件直发：`present` → QQ 收到文件（v1.11.7+）

宿主自带 `present` 工具时，模型只要**声明**交付物（`present(文件)`），插件在轮末自动把文件发到当前会话 ——
**正文里不用再写任何 `[MEDIA:file|…]` 标记**。

- 订阅宿主的 `deliverables/presented` 事件（先于 `turn/end` 到达），逐个投递
- 单轮上限读 `sendFile.maxFiles`（默认 4），超出的只提示不发
- 某个文件发失败 → 聚合成一条「📎 已生成文件（未能直接发送）」文字提示，不阻断其余文件
- **自动去重**：同一回合里被 `present` 直发的文件，正文里同路径的 `[MEDIA:file|…]` 标记会被剔除，不会一份文件发两遍
- 走的是与 `send_media` / `[MEDIA:]` **同一条**发送嗓子（表情包闸门、已发送台账、失败降级都在那一层）

> 注意 QQ 侧限制：文件消息受**主动消息频次**约束（`40093002`），被动回复窗口过期时可能发不出去 —— 所以「失败降级成文字」是必须保留的兜底。

---

## 📦 扩展包与插件市场：把你的扩展分享给别人

单个 `.mjs` 是「扩展文件」，**一个目录就是一个「扩展包」** —— 可以带工具、斜杠命令、封面、版本号，装进别人的面板里就是一张卡片。

市场索引在独立仓库：[**zaofan-make/dsh-qqbot-plugins**](https://github.com/zaofan-make/dsh-qqbot-plugins)。

### 目录结构

```
packs/你的插件id/              ← id 只能用字母数字-_（它就是安装后的目录名）
  qqbot-pack.json              ← 元信息，必填
  cover.png                    ← 可选，卡片封面（自动探测 cover.png/jpg/webp/gif）
  tools/xxx.mjs                ← 可选，给 AI 调用的工具
  commands/yyy.mjs             ← 可选，/斜杠命令
```

`qqbot-pack.json`：

```json
{
  "name": "实用小工具",
  "author": "你的名字",
  "version": "1.0.0",
  "description": "一句话说明，会显示在卡片上",
  "homepage": "https://github.com/你/你的仓库",
  "tags": ["工具", "日常"]
}
```

`name` / `author` / `version` 必填，其余可选。

### 上传流程（不需要 token，也不会冲突）

```bash
# 1. fork + clone
git clone https://github.com/<你>/dsh-qqbot-plugins.git

# 2. 只加你自己的目录
mkdir -p packs/my-pack/tools packs/my-pack/commands
#   写 qqbot-pack.json、tools/*.mjs、commands/*.mjs

# 3. 提 PR
```

**不要改 `index.json`** —— 它由 GitHub Action 自动生成：

- 提 PR → 自动跑检查（manifest 字段、`node --check` 语法、禁二进制、`inputSchema` 格式）
- 合并到 main → Action 扫描 `packs/*/qqbot-pack.json`，重建索引（**顺便把文件清单和封面也扫出来**，你不用手写）
- 两个人同时提 PR **也不会冲突**，因为各自只加自己的目录

### ⚠️ 最容易踩的坑：`inputSchema` 不是标准 JSON Schema

```js
// ✅ 对：dsh 的扁平写法，属性名 → 类型描述
export default {
  name: 'pick_one',
  description: '从列表里随机挑一个',
  inputSchema: {
    options: { type: 'array', items: { type: 'string' }, description: '候选选项' },
  },
  run: async (args) => ({ ok: true, msg: '选中：' + args.options[0] }),
}

// ✅ 也认 parameters 这个别名
//    （源码 src/features/extension-store.ts:225 是 inputSchema ?? parameters ?? {}）
//    ⚠️ 但值同样必须是扁平字段表，不能包 type/properties

// ❌ 错：包成标准 JSON Schema
// inputSchema: { type: 'object', properties: { options: {...} } }
//   → dsh 会拿这个对象的顶层键当参数名，于是模型看到的参数是 type / properties，
//     真正的 options 藏在 properties 里 → 看不见、调不动
```

命令的契约也不一样：工具用 **`run`**，命令用 **`handler`**（返回字符串）。

---

## 🔌 用户扩展：想自己加功能，不用改插件源码

> **这是给"想自己加东西"的用户准备的接口** —— 往 `{数据根}/.qqbot-extensions/` 里丢一个 `.mjs` 就是一个扩展。
> 插件自带的能力、示例、文档**全都白送**，你只管写业务逻辑。
>
> **先把边界说清楚**：她现有的功能 —— **表情包图库、到点开口、好感度系统、群管理（禁言/踢人）、
> 悬浮球面板、智能回复闸门……这些是插件内置的**（写在插件源码里，随插件升级一起更新）。
> **扩展**是另一回事：你的 `.mjs` 放在自己的数据目录里，**不改插件源码、升级插件也不会被覆盖**。
>
> 两者的关系是：**能力一样，位置不同** —— 扩展拿到的那套能力包（发消息 / 发图 / 进她上下文 /
> 调官方 API / 持久化 / 身份…）就是插件内部模块在用的同一套封装，所以你写的东西不是"外挂"，
> 只是**长在同一条链上的另一个模块**。

**🧩 七套扩展点，挑一个放进去就行**

| 你想做的事 | 放哪个目录 | 什么时候跑 |
|---|---|---|
| 让 AI 主动调用某个工具 | `tools/` | LLM 调它的时候 |
| 加一条 `/我的命令` | `commands/` | 用户敲这条命令 |
| 卡片按钮点了要做事 | `botplay/` | 有人点按钮 |
| 启动时恢复任务 / 起定时器 / 预取 | `hooks/` | 插件启动时跑一次 |
| **管每一条消息的命运** | `inbound/` | **每条消息都过一遍** |
| **管每一条出站消息 / 补发媒体** | `outbound/` | **每条要发出去的消息都过一遍** |
| **给面板/悬浮球加自己的界面** | `ui/` | 页面加载时（静态资源，不进 import 流程） |

**🧰 一套能力包，七套通用**（不用为每套各记一套 API）

```js
await env.text('hi') / env.markdown('# 标题') / env.markdownCard(md, keyboard)
await env.image(src) / voice / video / file            // src 可传 URL 或本地路径
env.at(openid)                                        // 群里 @ 人
await env.api('/v2/users/@me')                        // ★ 官方 API：自带 token 与缓存，不用管 appId/secret
env.store.load() / env.store.save(obj)                // ★ 持久化：升级插件不丢
await env.appendSilent('...')        // ★ 进她上下文、不唤醒
await env.appendWake('...')          // ★ 进上下文并唤醒一轮
await env.appendInterject('...')     // ★ v1.15.8: 忙碌回合即时插话（跨会话可用 env.interjectTo）
env.setBusySendMode('queue' | 'interject', opts) // ★ v1.15.7: 扩展按任务动态切排队/插话模式
env.user / env.owners / env.peer · env.log() · env.kernel（全权限遥控器）· await env.restart()
```

**🚦 入站扩展独有：一条消息的"处置权"**

```
消灭 annihilate（不进群历史/不进上下文/不占冷却）
改写 rewrite（早挂点连群历史一起改） · 强制静默 silentOnly（v1.15.8，只进上下文不唤醒）
强制入站 forceWake（跳过 @门控/价值评分/群冷却）
覆盖 @判定 decide · 静默进上下文 silentInto · 用户维禁言 muteUser 系列
只读视图 message.{text,sender,scope,groupId,isOwner,mentions,quoted,platform,sceneExt}
```

**📤 出站扩展 v2 底座（v1.15.9+）**

- **一等装饰槽位**：`ctx.setKeyboard(...)` / `ctx.setSuggestPrompt(...)` 挂在同一条最终消息上，按钮与建议气泡多扩展同框不再互相覆盖
- **生命周期与安全**：支持 `order` 排序、`dispose()` 热重载清理、`signal` 超时中止、`ctx.getConfig()` 直读面板配置、`ctx.sessionModel` / `ctx.silenced` 只读视图，以及设置面板 `secret: true` 密钥自动掩码脱敏
- **示例开箱即用**：内置 `switch-watch`（接管私聊菜单开关）与「自动建议气泡」示例包，全部 100% 向下兼容老扩展

**🛡️ 四条保命件 —— 你的脚本出问题，也搞不坏群**

主人白名单最高优先（不可被静默/封） · 强唤醒优先于静默 · 熔断（扩展失控自动停手） ·
审计 + 可撤销（每次动作一行，带轮转） · **单个扩展抛错只告警并放行，永远不会吞掉消息**

**🎬 还有**

- **示例自动铺**：插件启动时把自带示例**只补不覆盖**地铺进你的扩展目录 —— 装上就有一份能跑的样板
- **改完即生效**：`/tools-reload` 一下就行（扩展命令需重启）
- 📘 **写扩展前先读**：[`docs/extension-contract.md`](./docs/extension-contract.md) —— 五套扩展点、能力包全表、
  入站操控、安全红线、常见坑，一份写全

### 🖼 自定义界面：给面板和悬浮球加自己的卡片

不想只加功能、还想**加个界面**？`ui/` 就是干这个的 —— 丢三个文件进去，
设置页顶栏或悬浮球里就多一个页签，里面是你自己写的 HTML。

```
{PROFILE_ROOT}/.qqbot-extensions/ui/<目录>/   ← slot: settings（全局，所有机器人共用）
{dataRoot}/.qqbot-extensions/ui/<目录>/       ← slot: dock（每个机器人一份，能读当前会话数据）
```

元信息写在 `card.html` 顶部注释里：

```html
<!-- qqbot-ui: { "id": "demo", "slot": "dock", "title": "🔌 扩展示例", "order": 5 } -->
```

卡片跑在 **Shadow DOM** 里 —— 你的样式不会污染面板，崩了也只白自己那张卡。
能拿到 `qqbotExt` 这个 API 对象：读写两级配置、往当前会话静默注入消息、
读写本机文本文件、调宿主服务（`kernel.get`）、访问你自己的后端路由。

![dock 扩展卡片](docs/images/ext-ui-dock.png)

下面这张是**设置页**的卡片 —— 注意它能「改全局」也能「改当前选中账号」，
一个界面同时管两种作用域：

![设置页扩展卡片](docs/images/ext-ui-settings.png)

> 完整 API、两条硬边界（样式隔离、拿不到面板 DOM）、示例代码：见
> [`docs/extension-contract.md`](docs/extension-contract.md) §1 末尾「第六套：`ui/`」。

### 🎁 白送的扩展示例：装上就有能跑、能抄的样板

插件启动时会把这些示例**只补不覆盖**地铺进你的扩展目录 —— 不用自己从零写。

**让她多会几样本事（AI 能自己调用的工具）**

- **会自己联网搜**：一句话就能搜索并把结果整理回来，不用你接搜索接口
- **会替你给别人发消息**：指个群名或人名她就发；**认不准只回候选、绝不瞎发**
- **会在群里发起投票**：选项、票数、到点结束结算，一张卡搞定
- **会跨会话遥控**：列出你所有工作区与会话、给某个会话递话、临时开一个新会话（能指定工作区与人设、派初始任务）、
  盯住子会话**把结果回灌过来并转进 QQ**

**让她在卡片上"有状态"**

- **签到统计**：谁签过、签了几次、只有主人能看、结束自动公布名单 —— 按钮点下去真的记账

**让她开机就干活（不用任何人触发）**

- **启动就跑一次**：打日志、计数落盘（跨重启累加）；
- **注册监听并自己收尾**：演示怎么挂监听、怎么在卸载时清理干净

**给她加一个自己的界面**

- **`ui/demo/`**：设置页一张（改全局 / 改当前账号）+ 悬浮球一张（五个子标签：改本实例文本、
  读会话数据、自有存储、静默注入、读写文件）—— 抄它就能做出自己的面板
- **`ext-commands/扩展示例.mjs`**：配套的 `/扩展示例` 命令，演示「两级配置 + 命令读」的完整链路

**让她管"每条消息的命运"**

- **引用子会话不叫醒她**：群里引用一条"子会话转发"的消息，不会被当成在叫她；
- **一个"辅导员"全套样板**：删广告、刷屏禁言、把手机号之类的敏感内容改掉、有人喊救命时**优先叫醒她**
  —— **默认只观察不动手**，先看日志确认规则合不合意，再放开

> 示例是给人**看和抄**的：会真动手的那个（辅导员）**不会自动铺**，要自己拷过去 ——
> 示例不该在你没读过它之前就自己跑起来。

---

## 🛒 插件市场与扩展包面板

**插件市场**——两列卡片、封面图、版本号、安装/更新/卸载一键搞定（数据来自扩展索引仓库，支持填代理解决墙内访问）；
**扩展包面板**——每个包下面直接列出它带的工具和 `/斜杠命令`，点「设置」还能配自定义参数。

![插件市场（卡片网格 / 封面 / 一键安装更新）](docs/images/market.png)

![扩展包面板（工具与斜杠命令按包分组展示）](docs/images/packs.png)

## ⌨️ 斜杠命令：改行为的只认主人

群里直接发（不用 @，走 SDK 直通，不占 AI 回合）。**会改变她行为/开销的命令只对主人白名单生效**：

| 命令 | 谁能用 | 说明 |
|---|---|---|
| `/bot-model`、`/model` | 仅主人 | 切换模型。**不带参**或**模型不存在**时发一张**选择卡片**（按服务商分组、翻页、点按钮切换） |
| `/panel`、`/指令面板` | 仅主人 | 唤醒 AI 帮当前会话配置 QQ 指令面板与私聊底部菜单（v1.15.6+，按会话临时挂载 `qq_panel_manage` 工具） |
| `/preset` | 仅主人 | 热切当前会话人格（保留对话历史） |
| `/new <preset>` | 仅主人 | 用指定人格另开新档 |
| `/bot-new`、`/new` | 所有人 | 只是开新会话 |
| `/presets` | 所有人 | 看看有哪些人格 |
| `/bot-me` | 所有人 | 查自己的 OpenID（配白名单用） |
| `/outmode`、`/bot-status`、`/bot-ping`、`/bot-version`、`/perm`、`/answer`、`/botplay` … | 所有人 | 见 [USER-GUIDE](docs/USER-GUIDE.md#内置命令) 完整表 |

### 白名单怎么配

1. 让对方发 **`/bot-me`**，它会回（OpenID 单独一行，长按就能复制）：

   ```
   你的 OpenID（长按这行复制）：
   E9020753E73AD84C10A79B6006E96C63
   机器人 AppID：
   1905515836
   ```

2. 把 OpenID 填进 **设置 → QQ 机器人 → 设置 → 群管理基础设置 →「允许操作的主人 openid」**（逗号分隔，可多个）

> ⚠️ **openid 按机器人实例隔离**：同一个 QQ 号，对不同 AppID 的机器人 openid 不同 —— 多实例要分别配。
> `/bot-me` 会把当前 AppID 一并显示，方便对照。

**没配白名单时**：管理类命令不会默默放行，而是回一段引导（告诉你先 `/bot-me`、再去哪填）。

**卡片按钮同样校验**：模型卡/人格卡上的按钮只认白名单点击者 —— 否则卡片被转发出去，
谁点都能改模型、切人格。

## ⚠️ 群消息接收范围：默认只收「@ 机器人」的消息

很多人会遇到这两个「像 bug 但其实是平台策略」的现象，先看这一节，别浪费时间排查配置。

### 现象一：群里正常聊天，机器人完全不理

**平台只把「@ 了机器人」的群消息推给你**（事件 `GROUP_AT_MESSAGE_CREATE`）。
不 @ 她的普通消息，在到达插件之前就被平台拦掉了，所以：

- `.qqbot/msg-history/` 里没有记录
- 入站扩展日志里也没有
- **`requireMention: false` 也没用**（那是插件的" @ 了要不要回"的开关，管不到平台推不推）

要收到全量消息，**在手机 QQ 里改机器人的消息范围**（不是开放平台网页，是群里的机器人设置）：

1. 手机 QQ → 打开那个群 → 点**机器人头像**进「设置」
2. 找到 **「机器人可获取的群聊消息范围」**（副标题会显示当前档位）
3. 选 **「获取群内全部消息」**

三档的含义：

| 选项 | 效果 |
|---|---|
| **获取群内全部消息** | 所有群消息都推给机器人（要全量就用这个） |
| 获取@机器人的最近10条消息 | 被 @ 时，附带该群最近 10 条作为上下文 |
| 仅获取@机器人的消息（默认） | 只有 @ 了才推 |

改完**重启一次**机器人（让它重新 Identify）即可，插件侧不用改任何配置。

> 技术细节：本插件的 intents 用的是 SDK 的 `FULL_INTENTS`，**已经包含** `GROUP_AND_C2C (1<<25)`，
> 也就是"全量消息"这个订阅一直开着。所以能不能收到，完全取决于群里的这个档位设置，不在插件侧。

### 现象二：同时 @ 了别人和机器人，被 @ 的人「消失」了

`GROUP_AT_MESSAGE_CREATE` 这个事件**只保证「@ 了机器人」**，不保证把 @ 列表完整给你。
实测原始 payload 里：

```json
{
  "content": " 测试 ",
  "mentions": []
}
```

即：正文里既没有 `<@openid>`，`mentions` 也是空的 —— 被 @ 的第三人**在平台侧就被裁掉了**，
插件无法从这类数据里恢复（原始数据里就没有）。

对比官方文档《群消息（全量模式）》：`GROUP_MESSAGE_CREATE` 的 `content` 会把 @ 替换成
`<@该成员的 openid>`，`mentions` 里是这条消息 @ 的全部人。所以：

| 事件 | 什么时候推 | mentions 里有什么 |
|---|---|---|
| `GROUP_AT_MESSAGE_CREATE`（默认） | **只有 @ 了机器人**的消息 | 可能为空（机器人自身不在其中；他人的 @ 也可能被裁） |
| `GROUP_MESSAGE_CREATE`（需平台权限） | 所有群消息 | 这条消息 @ 的全部人 |

插件对这两种事件是分开处理的（见 `src/shared/mention-clean.ts`）：
被 @ 时先看 `wasMentioned`，没被 @ 时才用 `mentions` 还原 `(@某人)` 标记。
所以**开通全量权限后**，"同时 @ 了谁"就能正常出现在上下文里了。

### 小结（排查顺序）

1. 群里不 @ 机器人 → **默认行为**；要全量就去手机 QQ 里把机器人消息范围设成「获取群内全部消息」
2. @ 了机器人才有响应 → 同上
3. @ 了别人 + 机器人，别人的名字丢了 → 平台裁剪，等全量权限
4. 以上都确认过还不对 → 再看插件侧：`requireMention`、冷却/间隔、debounce 窗口、`/status`

## 🆚 官方 Bot 方案 vs onbot / NapCat 等第三方协议端

本插件走的是**腾讯官方 QQ 机器人开放平台**（AppID + AppSecret + 官方 SDK），
**不是**"模拟 QQ 客户端协议"那条路。两者差别不小，先把话说清楚：

| | **本插件（官方 Bot API）** | 第三方协议端（onbot / NapCat / Lagrange…） |
|---|---|---|
| **登录方式** | 填 **AppID / AppSecret** 即可，**不扫码、不登录你的真人 QQ 号** | 扫码登录**你的个人 QQ 号**，常掉线、要保活 |
| **账号安全** | ✅ **完全不碰你的个人号**，无封号风险 | ⚠️ **有封号风险**：协议模拟违反 QQ 用户协议，腾讯明确禁止 |
| **稳定性** | ✅ 官方接口，腾讯自己在维护；变更会提前公告 | ⚠️ 协议一变就挂，得等签名服务（qsign 之类）跟进 |
| **资源占用** | ✅ **极低**：纯 HTTP + WebSocket，无浏览器、无协议端常驻 | ⚠️ 高：要挂 QQ 客户端 / 协议端，内存几百 MB 起 |
| **低配 / 手机部署** | ✅ **能跑**：安卓 Termux、树莓派、1 核 1G 的小机器都行（见下方「📱 装到手机上」） | ⚠️ 难：协议端对架构/内存有要求，安卓上尤其折腾 |
| **隐私** | ✅ 只与腾讯官方通信，没有中间人 | ⚠️ 要经过第三方协议实现 |
| **功能范围** | ⚠️ **受官方开放范围限制**（例：**踢人接口官方没开放**） | ✅ 全功能 |

**关于"功能受限"，本插件的态度**：官方没开放的，能补就补、不能补就明说 ——
例如**踢人**：官方接口至今未开放，插件用 **🔨 锤子** 面板让你**用自己的号**走群官网接口把这块补上
（扫码一次、之后长期免扫，登录态还会和 AI 共享，详见下文）。

> **一句话**：想要**安全、省心、还能塞进手机或小机器**，就选官方 Bot 方案；
> 只有当你非要第三方协议端的"全家桶"、并且愿意承担封号风险时，才另说。

---

## 安装

> ## ⚠️ 必须装到 `web` profile
>
> 本插件的**前端设置面板**（dock 球 + 「设置 → QQ 机器人」整页）只在 **`web` profile** 里生效。
> 装到别的 profile 会得到一个 **没有设置面板的裸环境** —— dock 球和设置页都不会出现，
> 表现为"插件装了但看不到任何界面"。
>
> **正常使用 `dsh web` 的用户不用关心**（`dsh web` 默认就是 `web` profile，插件页/插件市场装机也落在它上面）。
> 只有手动指定过 `--profile <其它名字>` 的场景才需要注意。
> 也不要 `add @tencent-connect/dsh-qqbot`——那会装上游官方版（无本 fork 增强功能）。
>
> ✅ **单包自含，装一个就全有**：QQ 机器人 + Web 可视化设置面板（host 桥 + 设置页 UI）都打包在
> 这一个包内——装完它，dsh Web「设置」里就会出现「QQ 机器人 (im-qqbot)」面板（多账号时每个实例各一页），
> **无需再单独安装 dsh-qqbot-settings**。

### 方式一（推荐）：一条命令从 npm 安装

```powershell
npx @deepseek-ai/dsh plugin --profile web add @zaofan/dsh-qqbot
```

> 若系统已将 `dsh` 加入 PATH，可直接运行：`dsh plugin --profile web add @zaofan/dsh-qqbot`（升级到最新版同上，或指定 `@zaofan/dsh-qqbot@2.0.0`）。

> ⚠️ **从 GitHub 直装（`github:zaofan-make/dsh-qqbot`）需要编译产物 `dist/`，而仓库不提交 `dist`。**
> 包已声明 `prepare` 脚本，pnpm 安装时会自动编译；
> 若你的包管理器没自动跑（或报 `failed to import` / 找不到 `dist/index.js`），
> 手动在插件目录执行一次 `npm run build` 即可。**最省事的做法是用 npm 上的发布版**（`@zaofan/dsh-qqbot`）。

<a id="official-im-install"></a>
### 🔌 进阶：安装 DSH 官方隐藏实验 IM 插件（接入飞书 / Lark）

> 想把**飞书 / Lark**（以及未来 DSH 官方支持的 Telegram / Discord 等渠道）接入本插件，享受每群独立会话、表情包、小传、好感度、交互卡片和扩展生态？只需 **4 步**！

**第 1 步：安装与当前 DSH 同版本的官方 IM 套件**

DSH 官方的 `IM 机器人` 套件（`@deepseek-ai/dsh-im-bundle`）默认不显示在侧栏中。推荐直接在 **QQBot 设置页 → 账号与预设 → 认领官方 IM 连接器机器人 → 「📦 一键安装官方 IM 组件」** 自动匹配当前 DSH 宿主精确版本安装；也可在终端手动指定与当前 DSH 同版本号安装（避免跨频道装错版本）：

```powershell
# 装到 web profile（将 <当前DSH版本> 替换为本机版本，例如 0.4.1-alpha.1 或 0.4.0-rc.2）
dsh plugin --profile web add @deepseek-ai/dsh-im-bundle@<当前DSH版本>

# 若提示找不到 dsh 命令，改用 npx：
npx @deepseek-ai/dsh plugin --profile web add @deepseek-ai/dsh-im-bundle@<当前DSH版本>
```

> 💡 可选：如果你想顺便让 AI 拥有飞书云文档 / 多维表格 / `lark-cli` 等官方工具能力，也可以装同版本的官方配套包：`dsh plugin --profile web add @deepseek-ai/dsh-feishu@<当前DSH版本>`。

**第 2 步：在 DSH Web 启用「IM 机器人」插件**

1. 重启 `dsh web`；
2. 点击左侧导航栏 **「插件」** → 找到 **「IM 机器人 (`@deepseek-ai/dsh-im-bundle`)」**（版本应与当前 DSH 宿主一致），或在 QQBot 认领弹窗直接点击 **「⚙️ 前往官方 IM 设置页」**；
3. 确认右上角启用开关为**打开**状态。

**第 3 步：在官方「机器人」页扫码创建飞书机器人**

1. 点击左侧导航栏新出现的 **「机器人」** → **添加机器人**；
2. 用**飞书 / Lark** 扫码一键建号（或直接填已有飞书自建应用的 App ID / App Secret）；
3. 点「**编辑**」配置好工作目录与权限范围，并点「**检查配置**」补齐飞书开放平台应用所需权限（例如：接收群消息、读取群信息/成员名、收发图片文件等；如果希望群里不 @ 也能看到上下文，请在飞书开放平台勾选对应群消息事件权限）。

**第 4 步：在本插件设置页一键认领**

1. 打开 **设置 → QQ 机器人 → 账号与预设**；
2. 点击 **加号（＋）** → 选择 **「🔗 认领官方 IM 机器人」**；
3. 在弹出的列表中选中你刚建好的飞书机器人 → 确认工作区与预设 → **保存并重启 `dsh web`**。

完成！重启后，在账号列表里看到 **`官方 飞书`** 亮起绿点，即表示接管成功：
- 本插件会在 `im/message` 与 `im/button` 层自动拦截该账号的收发，**按群/私聊拆出独立会话**（不再挤在官方单会话里）；
- 数据默认隔离在 `<工作区>/dshqqbot-im/<platform>-<selfId>`，即使和 QQ 机器人共用同一个工作区目录也不会串台；
- 若同时在官方插件和本插件配了同一个 QQ AppID，系统会自动拦截防双连互踢。

> 💡 **飞书发图 / 群昵称 / 卡片小贴士**：
> - 认领后若飞书里发图提示失败，请确认飞书开放平台已开启 `im:resource` 图片/文件上传权限，且版本已发布生效；
> - 扩展想要发挥飞书专属的 **Card JSON 2.0** 完整能力（表格、VChart 图表、原生表单、点击原地刷新卡片），可以在 `ctx.channel.platform === 'lark'` 分支里通过飞书 API 或自定义工具扩展自由构建；普通按钮卡片直接用 `ctx.setKeyboard(...)` 即可自动跨平台翻译！

### 方式二：源码分发（当前推荐）

**Windows（一键脚本）**：

```powershell
git clone https://github.com/zaofan-make/dsh-qqbot.git
cd dsh-qqbot
.\install.ps1          # 自动 install/build → pack → add tarball → 输出重启指引
```

> 若系统禁止运行脚本，改用：`powershell -ExecutionPolicy Bypass -File .\install.ps1`

**macOS / Linux（手动）**：

```bash
git clone https://github.com/zaofan-make/dsh-qqbot.git
cd dsh-qqbot
npm install && npm run build
pnpm pack --pack-destination /tmp
npx @deepseek-ai/dsh plugin --profile web add /tmp/zaofan-dsh-qqbot-0.4.0.tgz
```

> 💡 为什么打 tarball、而不是 `add` 源码目录？实测教训：
> ① 目录路径含空格时 Windows 会把参数在空格处拆碎（pnpm 报 `- isn't supported`）；
> ② `add` 目录 = pnpm link(junction)，插件无法按"代码位置"反推 profile → 扫码凭据落不了盘，只能走环境变量。

### 构建与部署（源码）

```bash
npm install                 # 安装依赖（peer 依赖由 dsh 宿主解析）
npm run build               # 或: node node_modules/typescript/lib/tsc.js -p tsconfig.json
npm run check:package       # 发布前自检(单包四项家当齐全)
pnpm pack                   # 打 tarball(供 dsh plugin add 安装)
```

仓库根的 `install.ps1` 提供 Windows 一键安装（自动 pack 到无空格目录 → add → 重启提示）。

### 排障: npm 安装报 ERESOLVE(2026-09-06 移植上游 PR #42)

首次 `npm install` 可能报 `ERESOLVE could not resolve`——原因: `@deepseek-ai/dsh-tools`/`dsh-agent` 等 peer 依赖仍在 prerelease(-rc) 版本线,npm 7+ 严格解析拒绝不相交组合。**这是上游版本线问题,不是插件 bug**,两条绕过路:

```bash
npm install --legacy-peer-deps     # 仅安装期解析策略, 不改运行行为
# 或: 装完依赖后手动 build + pack(peer 由 dsh 宿主解析, 不受影响)
```

> 跟踪中: 上游 #37 根治后此段可删(版本线收敛后 npm 不再报错)。

### 📱 装到手机上（安卓）—— 随身挂机方案

[dsh-mobile-apk](https://github.com/kelai141/dsh-mobile-apk) 是社区做的 **dsh 安卓壳 APK**
（WebView UI + 内嵌 Termux 运行时快照，解压即跑，为 dsh 本地运行设计）。
把 dsh 装进去之后，再按本文档把本插件装进那个 dsh —— 你就得到一台**不用电脑托管的、7×24 在线的 QQ 机器人**。

```
下载 APK:  https://github.com/kelai141/dsh-mobile-apk/releases
（按手机 CPU 选 arm64 / x86_64）
```

装好之后，插件安装方式与电脑上一致（插件页填包名或 GitHub 地址，见上）。

> ⚠️ **安卓上务必打开这两个开关**（否则机器人半天不理人）：
>
> 1. **设置 → 智能回复 → 勾选「程序兜底（不依赖小模型）」**
>    手机环境通常拿不到 ONNX 运行时，真实小模型会加载失败；勾上程序兜底后改用
>    **字符 n-gram 字面相似**（零依赖、零 token），智能回复照常工作。
> 2. **系统设置 → 电池 → 允许后台运行 / 加入省电白名单**
>    否则系统会在息屏后杀掉 Termux 进程，机器人就离线了。

### 首次启动与绑定

启动 `dsh web` 后，若未配置凭据会自动进入**扫码引导**：终端输出二维码 → 手机 QQ 扫码绑定 → 凭据自动保存，重启不丢（设置面板里也可随时「扫码绑定」/改账号）。

![二维码扫码示意图](./docs/assets/qrcode.png)

> **提示**：建议使用 `0.4.0` 以上版本扫码，支持点击链接在浏览器打开，避免部分终端二维码渲染错位的问题。

### 还没有 QQ 机器人？先注册一个（拿 AppID / AppSecret）

1. 打开 [QQ 开放平台](https://q.qq.com)，用 QQ 号登录；
2. 进入「机器人」→「创建机器人」，填好名称、头像、简介；
3. 创建完成后在机器人详情页拿到 **AppID** 与 **AppSecret**；
4. 在 dsh Web → 设置 →「QQ 机器人」→「账号与预设」里填入并保存
   （或设为环境变量 `QQBOT_APPID` / `QQBOT_SECRET`）；
5. 按需在平台开通**单聊/群聊**消息权限（群聊一般需要提交用途审核）。

> 💡 更省事：机器人建好即可，首次启动直接**扫码绑定**，不用手抄凭据。

## 常见问题

### 升级 dsh 0.1.6 后，恢复会话报 `workflow-worker-thread ... cannot be resolved`？

dsh **0.1.6** 把工作流执行器插件**改了名，且不保留别名**：

```
@deepseek-ai/dsh-workflow-worker-thread   →   @deepseek-ai/dsh-workflow-ptc
```

- **用官方预设的人不受影响** —— 官方预设文件随 dsh 升级一起更新（0.1.6 里已是 `workflow-ptc`）。
- **从旧版官方预设「复制」出来的自定义预设会挂** —— 副本不会跟着升级走，仍写着旧名，于是报：

```
preset "xxx" failed to mount: row "workflow-worker-thread"
names a plugin that cannot be resolved: @deepseek-ai/dsh-workflow-worker-thread
```

**修复**：把预设目录 `~/.dsh/.agent-presets/<预设名>/agent.cordis.yml` 里的旧名改成新名（`id` 与 `name` 各一处），或直接跑仓库里的一键脚本：

```powershell
# 先检查（不改任何文件）
pwsh -File scripts/fix-dsh-016-presets.ps1

# 确认后修复（自动备份为 *.bak-dsh016-<时间戳>）
pwsh -File scripts/fix-dsh-016-presets.ps1 -Apply
```

改完重启 dsh 让预设重新挂载。

> 同一批变更里还有几个已改名/移除的包，脚本会一并检测：
>
> | 旧名 | 处理 |
> |---|---|
> | `@deepseek-ai/dsh-code-runtime` | 改名为 `@deepseek-ai/dsh-ptc-runtime` |
> | `dsh-code-runtime-worker-thread` | 已移除，需删行 |
> | `dsh-tool-subagent-report` | 已移除，需删行 |
> | `dsh-agent-spine-demo` | 已移除，需删行 |
>
> ⚠️ 注意：**注释里**提到旧名字不会导致挂载失败（脚本也只检查非注释行）。

### 默认模型是哪个？

dsh 0.1.6 起默认模型为 `deepseek-official/deepseek-flash`（旧的 `deepseek-v4-flash` 已移出默认模型列表）。插件在「什么都没配」时的兜底也已同步为该值；你在设置里显式指定的 provider/model 优先级更高。

### 升级 dsh 0.1.7 后，恢复会话报「预设缺失」/ 机器人不理人？

dsh **0.1.7** 把 Agent 预设从「目录里的 yml 文件」换成了「**profile 配置里的声明行**」：
由 `@deepseek-ai/dsh-agent-preset-registry` + 每个预设一行 `@deepseek-ai/dsh-agent-preset` 组成。
官方明确：**注册表不扫描目录、不接受 preset 路径、没有任何接口接受 YAML 写回** —— 所以旧目录预设**必须迁移**，否则会话日志里记着的 preset ID 找不到定义，**恢复会话会被拒绝**。

**一键迁移**（仓库里 `scripts/migrate-presets-017.ps1`）：

```powershell
# ① 先看看会迁移哪些预设（不写任何文件）
pwsh -File scripts/migrate-presets-017.ps1

# ② 生成「原 patch + 迁移片段」的合并版，核对一眼
pwsh -File scripts/migrate-presets-017.ps1 -Merge -Out "$env:TEMP\cordis.patch.yml.0.1.7-ready"

# ③ 升级 dsh 到 ≥0.1.7 之后启用（⚠️ 顺序不可反！0.1.6 读不了新声明会加载失败）
cd ~/.dsh/profiles/web
Copy-Item cordis.patch.yml cordis.patch.yml.bak-0.1.6
Move-Item "$env:TEMP\cordis.patch.yml.0.1.7-ready" cordis.patch.yml -Force
# 然后重启 dsh
```

> ⚠️ 两个坑（脚本已自动处理）：patch 顶层若是空数组 `[]` 要**先删掉**再粘；新增条目必须用 `- insert:`（写成 `- id:` 会报 `entry not found`）。
> ⚠️ 0.1.7 会把**会话日志升级为 V4（不可回退）**、`settings.yaml` 也只导入一次 —— 升级前记得备份整个 `~/.dsh`。

### 升级 dsh 0.1.7 后，某些插件被「禁用 / 跳过」？

0.1.7 新增了**插件版本兼容检查**（比对各插件的 `peerDependencies`）。钉死在旧次版本的包会被跳过，或整行被禁用：

```
dsh: disabling profile plugin row "mcp-chrome": Plugin ... is incompatible with dsh 0.1.7-rc.1
```

常见两例：

- `@deepseek-ai/dsh-mcp-client@0.0.1-rc.1` → 让所有 `mcp-*` 行失效。**注意官方这个包的 `latest` 标签还停在旧版，`next` 才是新版** → 要显式装 `@deepseek-ai/dsh-mcp-client@0.1.7-rc.1`
- `@dhicoc/dsh-reverse-skill@1.0.5` → 跳过（作者尚未适配 0.1.7）

想强行运行，可用官方提供的**确切版本例外**（`dsh plugin allow-version`，或插件管理页里授予），但官方警告"可能崩溃或数据丢失"，自行权衡。

### 升级 dsh 0.2.1-rc.2 后，发消息直接「本轮运行失败」/ `unknown prompt variable "{{cwd}}"`？

dsh **0.2.1-rc.2** 起系统提示词的变量插值改为**严格模式**：组装阶段只注册 `provider`、`model` 两个变量，
`{{cwd}}` **不再注册**（当前工作目录改由「工作目录服务」作为运行时上下文注入）。于是组装阶段直接抛错，
**模型请求根本发不出去** —— 表现是「本轮运行失败」，不是模型回话失败：

```
unknown prompt variable "{{cwd}}" ... registered variables: provider, model
```

- 官方内置的预设模板新版已删掉这两句，**用官方预设不受影响**；
- 会挂的是**从旧模板复制出来的自定义预设** —— 副本里的 `prefix` / `suffix` 明文还留着：
  - `由 {{model}} 驱动……当前工作目录 {{cwd}}`
  - `Your working directory is {{cwd}}.`

**修复**：把 `{{cwd}}` 那半句删掉（保留 `{{model}}`）。工作目录不会丢，框架会以运行时上下文照常提供给模型。
预设现在只存在 profile 的 `cordis.patch.yml` 里，可以直接跑仓库自带脚本批量清（只动**用户复制出来的预设明文**，
不碰内置模板；默认只处理挂了 QQ 工具的预设）：

```powershell
# ① 先看会改什么（不写盘）
node scripts/fix-preset-cwd.mjs --dry-run

# ② 真修（自动备份为 cordis.patch.yml.bak-cwdfix-<时间戳>）
node scripts/fix-preset-cwd.mjs

# 其它 profile / 指定文件
node scripts/fix-preset-cwd.mjs --scan
node scripts/fix-preset-cwd.mjs --file ~/.dsh/profiles/web/cordis.patch.yml
```

脚本幂等：`suffix:` 删空后会补成 `''`（避免 YAML 解析成 null），重复跑不会二次破坏。
改完保存即热重载，宿主会重新合并出 `cordis.yml`（可 `grep -c '{{cwd}}'` 确认归零）。

## 🤖 自定义事件 + 「让 AI 写」（v1.6.7）

普通的互动卡片只能「点按钮 → 回一句固定文本」，能力被编辑器框死。
这一版让卡片**变成一个真的 JS 模块**（可以叫 AI 帮你写），于是它能做到编辑器做不到的事：

- **自己维护状态**：谁点过、点了几次、本轮名单 —— 落盘、升级不丢
- **自己判权限**：QQ 的按钮权限是"整张卡片一个"，但模块里能用 `ctx.user.isOwner` 做到"这个按钮只有主人能点"
- **自己发消息**：文本 / markdown / 图片，还能 @ 某人
- **调 AI**：`ctx.appendSilent()` 静默记进上下文；或 `ctx.appendWake()` **把 AI 叫起来**
- **调官方 API**：模块拿到 `ctx.appId` / `ctx.appSecret`，自己换 token 就能 fetch 任意官方接口

### 📸 长什么样

**① 面板：事件列表 + 「让 AI 写」+ 自定义事件信息区**

![自定义事件面板](docs/screenshots/botplay-custom-event-panel.png)

**② 效果：签到统计 + 结束后唤醒 AI（AI 自己开口总结）**

![唤醒 AI 演示](docs/screenshots/botplay-wake-ai-demo.png)

**③ 那 AI 到底收到了什么？（这就是 `ctx.appendWake` 的内容）**

![AI 收到的唤醒内容](docs/screenshots/botplay-wake-payload.png)

> 事件模块自己决定"什么时候叫醒 AI、告诉它什么"，并顺手把"你只要补一句人话、别复述名单"
> 这种约束一起发过去 —— 所以 AI 的回复才既贴群气氛、又不啰嗦。
> **这一段不是插件写死的，是卡片模块（AI 写的那个 .mjs）自己组织的。**

> 上面第二张就是"第三方框架做不到的事"：**卡片点完后 AI 也知道了结果**，
> 而且它会顺着群里的气氛自己说人话 —— 那段「带头营业（尾巴摇摇）」不是模板文案，是 AI 现场说的。

### 怎么用

1. 面板 → 📤 群发 → **互动事件** → 底部「🤖 让 AI 写自定义事件」输入框
2. 用大白话写你要什么，例如：
   > 我想写一个签到人数统计，有两个按钮，按钮1是签到，所有人都能点且每个人只能点一次；
   > 按钮2是结束，只能我点。我点结束后，bot 发送消息到 QQ 上，统计签到人数和所有签到者的名称
3. 点 **🤖 让 AI 写** —— 面板会把「你的需求 + 官方文档链接 + 契约 + 环境信息」发进当前会话；
   AI 按契约写一个 `.mjs` 放进 `{dataRoot}/.qqbot-extensions/botplay/`，并登记到 `botplay-events.json`
4. 改完模块后，面板点 **🔄 重载模块** 即生效（**不用重启**）
5. 想让它回到普通编辑器：把事件 JSON 里的 `file` 字段删掉即可

### 契约在哪

`docs/botplay-contract.md` —— **纯文本、可直接改**（改完重启宿主生效）。
它定义了模块导出哪些钩子、`ctx` 有哪些能力（含上面那几条），也是「让 AI 写」时发给 AI 的那份说明。

---

## 🧩 扩展工具：自己写 QQ 工具，还能"跨通道"（v1.8.0+）

把 `.mjs` 放进 `{dataRoot}/.qqbot-extensions/tools/`，AI 就能调用它（写完发 `/tools-reload` 即生效，无需重启）。
**默认**：扩展工具**只在 QQ 会话里存在**——别处的会话完全看不到它，所以也不占一点 token。

**加一行 `expose: 'all'`**，它就对**所有会话可见**（web 对话、终端…），并在那边**直接操作 QQ**：

```js
export default {
  name: 'qq_send',
  expose: 'all',
  description: '查 QQ 聊天对象 / 向群或私聊发消息',
  inputSchema: { action: { type: 'string' }, target: { type: 'string' }, text: { type: 'string' } },
  run: async (args, env) => {
    const qq = env.qq;   // 账号包：appId / 群与私聊清单 / sender / sendText / apiCall…
    return { ok: true, msg: (await qq.sendText('group', args.target, args.text)) ? '已发送 ✓' : '发送失败' };
  },
};
```

- 注册名会带上**人设 id**（如 `qq_send__whale-girl`），归属一眼可见；
  ⚠️ **工具名只能用 `[a-zA-Z0-9_-]`** —— 用 `@` 之类的字符会被 LLM API **整轮拒绝**（会让机器人全面瘫痪）。插件现在会**直接拒绝注册**这类名字，不会再把整条链路带崩。
- 发送**被动优先、失败转主动**：先拿目标会话最近的 `msgId` 走被动回复（不吃主动配额、也不被 QQ 吞），失败再去掉 `msgId` 重发。冷群没有被动窗口，会直接走主动。
- **新用户不用自己搬示例**：插件启动时会把自带的 `examples/ext-tools`、`examples/botplay`、`examples/ext-hooks` **只补不覆盖**地铺进你的扩展目录 —— 装上就有能跑的工具（如 `qq_send`）、卡片示例和启动钩子示例。

细节见 **[用户手册](./docs/USER-GUIDE.md)** 的「自定义 QQ 工具」一节。

## 🪝 启动钩子：没人调用也自己跑（v1.8.9+）

前面的扩展都要「有人触发」才动：`commands/` 等用户敲命令、`tools/` 等 LLM 调用、`botplay/` 等人点卡片。
但有些事**没人触发也得跑** —— 恢复上次没跑完的长期任务、注册监听、起定时器、预取数据。
把 `.mjs` 放进 `{dataRoot}/.qqbot-extensions/hooks/`，它就会在**插件启动（apply）时自动执行一次**：

```js
// {dataRoot}/.qqbot-extensions/hooks/my-hook.mjs
export async function run(env) {
  env.logger.info(`插件 v${env.pluginVersion} 起来了；数据根 = ${env.dataRoot}`);
  const timer = setInterval(() => { /* 周期任务 */ }, 60_000);
  timer.unref?.();
  env.registerDispose(() => clearInterval(timer));   // 卸载时收尾
}

export async function dispose(env) {                 // 可选：卸载 / 宿主退出时调用
  env.logger.info('收尾完成');
}
```

三种写法都认：`export function run(env)`、`export default { name, run, dispose }`、`export default async (env) => {}`。

| `env` 字段 | 说明 |
|---|---|
| `ctx` | 插件 cordis Context（`ctx.on()` / `ctx.get()` / `ctx.webServer.register()`…） |
| `logger` / `dataRoot` / `config` | 日志 / 数据根 / 当前实例配置（只读用途） |
| `registerDispose(fn)` | 注册清理函数（与导出的 `dispose()` 一样在卸载时调用，**逆序**执行） |
| `pluginVersion` | 插件版本号（如 `1.8.9`），可按版本分支 |
| `caps` / `store` | 与 tools / commands **同一套能力包**；`store.load()/save()` 落 `hooks/data/<文件名>.json` |

**和 tools / commands 的区别**：钩子**不需要任何人调用**，也不出现在工具列表里（不占 AI 的 token）。
`hooks/` 根下的 `*.mjs` 逐个执行；**子目录不扫描**（与 `tools/` 的既有约定一致，可安全放私有模块）。

**插件侧的硬保证**：

- 单个钩子抛错**绝不影响插件启动、也不影响其它钩子**（逐个独立 try/catch，失败只记警告）；
- 单钩子超时 **30s**，超时只告警并放行 —— 异步钩子拖不死启动（注意：超时不会真的杀掉代码，
  长任务请用定时器/后台异步跑，别直接写在 `run()` 里）；
- `hooks/` 目录**不存在或为空完全安静**（不报错、不刷日志）；每个钩子的名字与结果
  （成功 / 失败 / 超时）都会写进日志。

示例见 [`examples/ext-hooks/`](./examples/ext-hooks/README.md)（`hello-hook.mjs` 最小可跑；
`session-watch-hook.mjs` 演示"注册监听 + dispose 清理"）；插件启动时会自动铺一份到你的扩展目录。
⚠️ 钩子**只在启动时跑一次**（没有热重载），改完要重启插件/宿主才生效。

## 🚦 入站中间件：让扩展管"每条消息的命运"（v1.9.0）

前面四套扩展都要**有人触发**才跑（敲命令 / LLM 调用 / 点卡片 / 启动）。但有些规则得管**每一条**消息：
这条广告别进群、这句敏感话换掉、这条必须叫醒她、这条引用的是子会话转发**不算 @ 她**。

把 `.mjs` 放进 `{dataRoot}/.qqbot-extensions/inbound/` 就生效：

```js
// {dataRoot}/.qqbot-extensions/inbound/my-rule.mjs
export async function onInbound(ctx, next) {   // 早：记群历史之前
  if (isAd(ctx.text)) {
    ctx.silentInto();                          // 内容仍静默进她上下文
    ctx.annihilate({ reason: '广告' });        // 消灭：不进历史/不进上下文/不占冷却
    return;                                    // ★ 不调 next()
  }
  return next();
}
export default async function (ctx, next) {    // 晚：@门控之后
  if (isChildForwardQuote(ctx.state?.quote?.text)) {
    ctx.decide({ mention: 'ignore', reason: '引用子会话转发' });
  }
  return next();
}
```

- **两个挂点**：早（引用解析后、**记群历史之前**）／晚（@门控之后，语义与旧契约一致）；
- **四个动作**：`annihilate` 消灭 · `rewrite` 改写（早挂点连历史一起改）· `forceWake` 跳过 @门控/评分/冷却 ·
  `decide` 覆盖 @ 判定；另有 `silentInto` 静默进上下文、`muteUser` 系列用户维禁言、`kv` 自己的持久化；
- **能力面对面齐平**：入站扩展和另外四套**共用同一套能力包**（`store` / `api()` / `markdown` /
  `appendSilent` / `user` / `kernel` …），入站专属的那组走 `ctx.caps.inbound`；
- **四条保命件**：主人白名单最高优先（不可被消灭/禁言）、强唤醒优先于静默、熔断（扩展失控自动停手）、
  审计 + 可撤销（每次动作一行，带轮转）；
- 目录**不存在或为空完全安静**；单个扩展抛错只告警并放行 —— 你的脚本坏了**永远不会吞掉消息**。

示例见 [`examples/ext-inbound/`](./examples/ext-inbound/README.md)。⚠️ 自动铺到你目录的**只有**
`no-wake-on-child-quote.mjs`（它只改 @ 判定，不动手）和 `wake-permission.mjs`（唤醒前切权限档，
**面板第一项默认关着**）；`class-advisor.mjs`（辅导员：删广告/封人/改写/求助优先）**不会自动铺**，
要自己拷 —— 示例是给人**看和抄**的，不该在你没读过它之前就自己跑起来。
另注意：自动铺设**只补不存在的文件**，你装过的旧版不会被新版覆盖（想更新请手动拷，先备份）。

> 📘 **写扩展前先读**：[`docs/extension-contract.md`](./docs/extension-contract.md) —— 五套扩展点、
> 统一能力包、入站操控、安全红线和常见坑，一份写全。

## 🔨 锤子面板：禁言 / 踢人（v1.6.3）

dock 面板里的 **🔨 锤子**（原来叫「🔇 禁言」），下面分两页：

| 子页 | 走哪条路 | 说明 |
|---|---|---|
| **🔇 禁言** | 官方 Bot 接口 | 机器人为群管理员即可用，无需任何登录 |
| **👢 踢人** | **你自己的 QQ 号**（群官网接口） | 官方没开放踢人接口，所以这里要登一次 |

### 怎么用（踢人）

1. 面板 → **🔨 锤子** → **👢 踢人** → 点 **📱 刷新二维码**
2. 页面里**直接显示二维码** —— 拿手机 QQ「扫一扫」，**摄像头对着电脑屏幕**扫
   > 腾讯只认摄像头：用相册选图 / 长按识别会提示「本次请求不支持图片识别或长按扫描二维码授权」
3. 扫完自动切到已登录界面：**选群 + 搜成员（uin 精确 / 昵称模糊）+ 点一下 👢 踢**

![🔨 锤子 · 踢人面板：搜「鱼」的结果，每人一个 👢 踢按钮](docs/screenshots/hammer-kick-panel.png)

### 免扫码是怎么做到的

登录成功后凭据存在 `{dataRoot}/qun-cookie.json`。之后每次需要登录时：

```
静默起一个「无头」浏览器 → 把已存的凭据注入进去（CDP Network.setCookie）
→ 页面直接就是已登录状态 → 读出凭据 → 关掉浏览器
```

**全程不弹窗口、不用扫码**。只有第一次（或凭据彻底过期）才要扫一次；`skey` 约 1 天后过期，重登走的也是上面这套静默流程。

> 💡 实测彩蛋：**本机开着 QQ 客户端**时，登录页会直接显示你的头像，点一下就登 —— 连第一次都不用扫。

### 登录态与 AI 共享

面板和 AI 读写的是**同一个** `qun-cookie.json`，所以两边天然同步：

- 你在面板扫码登录 → 直接跟 AI 说「把群里那个 X 踢了」就能用
- AI 先登过 → 你打开面板就是已登录

AI 侧的工具叫 **`qq_group_admin`**：

| action | 作用 |
|---|---|
| `status` | 看登录状态 / 继续等扫码 |
| `login` | 登录（静默优先，需要才给二维码路径） |
| `groups` | 列出你创建/管理的群 |
| `members` | 查成员（uin 精确 / 昵称模糊 / 全量） |
| `kick` | 踢人 —— **必须带 `confirmed=true`**，否则只回一句「请先跟主人核对群和人」 |

### 隐私与进程

- 浏览器用**独立 profile**（在插件数据目录里），**看不到你日常浏览器的任何东西**
- **不常驻**：拿到凭据立刻关；等扫码最多留 5 分钟；宿主退出时会一起带走（不留孤儿进程）
- 凭据只存在你自己的机器上，仓库里不含任何凭据

## ♻️ 撤回消息与自动撤回（v1.10.11+）

机器人**是群管理员**时，可以撤回**普通成员**的消息（官方窗口 2 分钟，超时就撤不了，这是平台限制）。

### 三个工具

| 工具 | 作用 |
| --- | --- |
| `group_recall` | 撤某人最近一条 / 群里最近一条 / 指定 message_id |
| `group_msg_search` | 按关键词或类型搜台账（**含机器人自己发的**），返回 message_id |
| `group_recall_batch` | 批量撤（给 msg_ids，或给关键词/类型让它自己挑）+ 可选批量禁言发送者 |

`gid` 是**可选**的：不传 = 当前会话所在的群；要撤别的群（机器人也是那个群的管理员）才传。

### 自动撤回（设置面板 → 🔨 锤子 → ♻️ 自动撤回）

命中关键词或附件类型 → 消息**一进来就撤**，不等 AI。配置项 `groupAdmin.autoRecall`：

```yaml
autoRecall:
  enabled: true
  mode: keep          # keep=仍进 AI（只撤消息）；drop=连 AI 都收不到
  keywords: ["加我微信"]
  kinds: []           # text / image / voice / video / file，按附件类型命中
  muteSeconds: 0      # >0 时顺带禁言发送者
  dryRun: false       # true = 只记日志、不真撤
```

> **实现位置很关键**：挂在 **debounce 之前**的中间件里。
> 写在 `bot.on('message')` 里会被 debounce 吃掉（它 consume 后自己调 `handleInbound`）；
> 写在 `handleInbound` 里又要等派发，等到了往往已过 2 分钟窗口 —— 两种都实测踩过。

## 📒 消息历史台账（v1.10.11+）

```
{dataRoot}/.qqbot/msg-history/
├── _索引.txt                 # 目录 ↔ 群名 对照，方便人工辨认
├── group_<群openid>/
│   ├── 群名.txt              # 文件名就是群名
│   └── 2026-10-20.jsonl      # 一天一个文件
└── c2c_<对方openid>/
    └── 2026-10-20.jsonl
```

- 一行一条：`message_id` / 发送者 / 昵称 / 类型 / 正文摘要 / 时间 / 是否机器人
- 默认保留 **7 天**（启动时 + 每 200 次写清理过期文件；目录空了自动删）
- 入站与出站都记；`group_msg_search` / `group_recall*` 就是读它
- 与引用补全用的 `.qqbot/msg-content.jsonl` **互不干扰**（后者只存被引用消息的正文与图片路径）

## 🚫 无上下文模式（按会话省 token）

让某个 QQ 会话**每轮只记得最近几条对话**，更早的历史自动折叠 —— 群聊省 token 利器。

**怎么开**：dock 面板（右下角 🛡）→「⚙ 单会话设置」→ 子标签「🚫 无上下文」→ 勾选 + 填「带 @ 前 N 条」→ 保存。

**几点先说清**（细节见手册）：
- **web 记录不删** —— 只多一行「上下文已压缩」折叠标记
- **N 计的是 dsh 侧的消息条数**，1 条可能含多条 QQ 消息（入站时会聚合）
- **零额外模型调用**（替身文本写死）
- **从下一轮起生效**（压缩发生在回合开始）

📖 完整说明（含易误解点、全局开关、存储位置）→ **[用户手册](docs/USER-GUIDE.md#无上下文模式按会话省-token)**

## ✅ QQ 审批卡片：谁可以点

发起审批的卡片**发到发起者所在的会话**（群里就发到群里），但**只有下列人能点按钮**：
**① 发起者本人　② 主人白名单**（`groupAdmin.owners`）。

> ⚠️ **群聊场景一定要填白名单**：设置 → QQ 机器人 →「允许操作的主人 openid（逗号分隔，可留空=不校验）」。
> 否则别人发起的审批，主人点了没反应。

📖 细节 → **[用户手册](docs/USER-GUIDE.md#qq-审批卡片谁可以点)**

---

## 支持这个项目

如果这个插件帮你省了 token、或者让你家的鲸鱼更活蹦乱跳 —— **给个 ⭐ Star** 就是最实在的支持；有 bug / 想要的功能，欢迎开 [Issue](https://github.com/zaofan-make/dsh-qqbot/issues)。

---

## 📄 许可证

本项目自 **v1.12.13** 起采用 **[Academic Free License 3.0](./LICENSE)（AFL-3.0）** —— 宽松、允许闭源商用，
但**与 GPL 不兼容**（GPL 项目无法把它整体并入并换证分发）。

**几句话看懂能干什么：**

- ✅ **插件不算衍生作品**：通过 `.qqbot-extensions/` 等公开扩展接口接入、没有改动本体的插件，
  可以**自选任何许可证**，包括 GPL / AGPL。→ 详见 [`LICENSE-ADDENDUM.md`](./LICENSE-ADDENDUM.md)
- ✅ **随便抄、随便改、可闭源商用**，条件只有：保留版权声明、注明“已修改”
- ✅ **启动前修改本体的工具（M）**：修改行为本身额外许可，不违反 AFL-3.0
- ❌ **不能把（修改后的）本体换成 GPL/AGPL 分发** —— AFL 与它们条款冲突；但**可以换成 MIT/Apache/闭源**（AFL §1(c) 明确允许，只要新许可不与 AFL 冲突）
- ⚠️ 你自己的 GPL 插件与本插件**结合运行时**的兼容性，仍需你自行处理（例如加链接例外）
- 📌 v1.12.12 及更早的 **MIT 版本永久有效**，已拿到的人仍可按 MIT 使用、包括并入 GPL

上游第三方代码的许可证见 [`NOTICE`](./NOTICE)。
