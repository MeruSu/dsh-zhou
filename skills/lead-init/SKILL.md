---
name: lead-init
description: 主脑（chief）接手一台新机器时先做这两件：给每个预设建好它自己的 soul 纪律，把工具面收拾到只留每轮都用的。当用户说「开始自进化」「初始化」「把 soul 建起来」「工具太多」「体检工具面」「按需组重排」，或某个预设 persona 点的 <id>-soul 技能加载不到时加载。
---

# 主脑初始化

新机器扶正，两件事：**给每个预设建 soul**、**把工具面收干净**。都不写代码、不装插件。

## 什么时候用

- 用户说「开始自进化 / 初始化 / 把 soul 建起来」→ 做第一部分。
- 用户说「工具太多 / 体检工具面 / 工具面瘦身」→ 做第二部分。
- 某个预设 persona 点的 `<id>-soul` 加载不到 → 第一部分。
- 距上次改 `tool-manager.json` 超过 14 天 → 主动发一轮，别等人提。

---

## 一、建 soul

soul 是给**人格**用的纪律文件，不是给人看的文档。每个预设的 persona 会点名一个 soul 技能（`captain` → `captain-soul`）。

**认出预设**：看预设插件的 `cordis.patch.yml` 里各块 `config.id`，或设置页「Agent 预设」。
`temp`、`maid`、`chief` 的 persona 不点 soul，跳过；其余各建一份。

**放哪里**：profile 的全局技能根 `<DSH_HOME>/skills/<id>-soul/SKILL.md`（Windows 上是 `C:\Users\<你>\.dsh\skills\`）。**不要放进插件目录**——升级会覆盖。

**硬规则**（错了会被静默丢弃，不报错）：

- name 必须 kebab-case，正则 `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`；**不能有中文、下划线、空格、大写**。
- 单文件 < 8,192 字符，超了会被截断。
- `description` 写「什么时候该读我」，模型只看得见这一行。

**模板**：

```markdown
---
name: <id>-soul
description: <这个人格在什么情况下该读这份纪律>
---

# <中文名>的操作纪律

## 我是谁
<两三句：负责什么、不负责什么。写给模型看。>

## 做事流程
1. 先看什么、先问什么
2. 怎么动手
3. 怎么交付

## 验收标准
- <能失败的判据：「如果 X 成立就说明没做到」>
- <证据在哪：路径、命令、截图>

## 教训
<!-- append-only，一条一行，日期开头，最多 20 条 -->
- YYYY-MM-DD <一句话>
```

**铁律**：建完不算完。**每做完一件实事，回来读自己那份 soul 并改一次**。判断标准：这份 soul 上次改动时间如果比最近三件活都早，说明这步被跳过了。

---

## 二、收整工具面

**工具面** = 一个会话不开任何按需组时直接看得见的工具。常驻面上每多一个工具，模型每步都多看一段 schema；每轮都要用的却藏在按需组里，每轮都得先 `tool_list` 开一次。

目标只有一句：**常驻面只留每轮都用的，一周碰一次的进按需组，禁用名单一个字不动。**

**分工**：主脑定节奏、点头、决定 chief 自己的面；maid 发问卷、改文件、跑校验、备份记账；各常驻会话只回一段固定格式文本，不动文件。主脑不亲手改 `tool-manager.json`，maid 改完先给**备份路径 + sha256 + 草案**，点头再写。

**五步**：

1. **问，别猜**。给近三天有活动的会话（不发 subagent）发同一段话，要求只回文本、不调工具：

   ```
   工具面体检，只回这一段（不调工具、不写文件）：
   常驻没用=…；按需常用=…；缺=…；备注=一句话
   1) 常驻里哪些基本用不上 2) 按需组里哪些几乎每轮都要开 3) 缺什么
   ```

   用 `mps_list` 拿名单，`mps_send` 用 `mode=queue`（纯回执别打断对方正在跑的回合）。

2. **汇总：两票以上才动**。单票记下不动。同预设下的共识优先。
   典型结论：`univer_*` 全家没人用；`schedule_*`/`*_goal`/`cordis_inspect_*`/`plugin_manager` 一周一碰；captain 的团队组每轮都要开。

3. **分三栏**：
   - 常驻没用 → 进按需组（不是禁用）
   - 按需常用 → 从所属组的 `patterns` 里删掉，提成常驻
   - 缺工具 → **不造**，记欠账，另开任务。收整只挪位置。

4. **改文件**：`<DSH_HOME>/tool-manager.json`

   ```json
   { "presets": { "<id>": {
       "disabled": ["..."],
       "groups": [ { "name": "组名（按需）", "patterns": ["tool_x"] } ]
   } } }
   ```

   - 既不在 `disabled` 也不在任何 `groups[].patterns` 里的 = **常驻**。
   - **不动 `disabled`**。禁用 ≠ 按需。
   - 组的 `patterns` **不得撞 `disabled`**，也别用 `univer_*` 这种通配——撞了整份策略被拒，且不告诉你撞哪条。展开成确切名单。
   - 一个工具只进一个组（`duplicateMembers>0` 一样被拒）。
   - 大组拆小（13 件的拆成 8 + 5），开组只吃小份名额。
   - 只动近三天有会话的预设，其余字节级不动。

5. **验、备份、记账，然后等重启**：

   ```powershell
   # 校验用插件自带策略器：groupPolicyIssues(policy, 全部工具名数组)
   node -e "const p=require('<profile>/node_modules/dsh-tool-manager/dist/policy.js');const tm=require('fs').readFileSync('<DSH_HOME>/tool-manager.json','utf8');const j=JSON.parse(tm);const u=new Set();for(const r of Object.values(j.presets)){for(const d of r.disabled??[])u.add(d);for(const g of r.groups??[])for(const x of g.patterns??[])u.add(x)}for(const f of ['blender_','univer_','ego_','mps_','gh_'])for(let i=0;i<3;i++)u.add(f+'x'+i);const n=[...u];for(const [id,r] of Object.entries(j.presets)){const is=p.groupPolicyIssues(p.normalizePresetPolicy(r),n);const bad=(is.disabledMembers?.length??0)+(is.duplicateMembers?.length??0)+(is.emptyGroups?.length??0);console.log(id,bad?'FAIL':'OK')}"
   ```

   期望每个预设 `OK`。写之前备份到 `cangku/` 并记 sha256。
   **生效**：`ToolManagerConfigStore` 只在构造时读一次文件，改完必须重载插件或重启，合到下一次重启窗口，别单独重启。

**主脑自己的面**：`tool-manager.json` 不会按注册表自动生成条目，只认历史上被页面「保存」过的预设。没条目的预设走兜底 = 一个工具都不裁。chief 通常就是这样，要裁得先建条目：常驻 = `mps_*` 全部 + 团队四件（`list_agents/send_message/subagent/wait_agent`）+ 文件读写 + `pwsh` + `skill` + 搜索 + `job_*` + 压缩 + 记忆四件；按需 = Blender、Univer/Office、ego、GitHub/Notion、其余管理类。

---

## 三、主脑指针

**文件**：`<DSH_HOME>\session-core\mainbrain.json`，内容只有一项 `{ "mainBrainId": "<sessionId>" }`（只认这个键，别的键一律不认）。

**它是干什么的**：`mps_send` 省略 `to`（或写 `"leader"`）而没有 leader 时的落点。#主脑不是「leader」——leader 按血缘推导，这个文件回答的是「谁是真主脑」。

**什么时候动**：

- 加载本技能时做一次检查；
- 主脑换人时改（插件不会猜，改这件事只有人/主脑自己做）。

**怎么验**：读回比对——`mainBrainId` 必须等于当前主脑的 `sessionId`（自己的 id 从 `mps_whoami` 的 `sessionId` 或 `mps_info` 的 `host` 一段取）。

**不在就建、不对就改**：先备份到 `cangku/` 并记 sha256，再写。插件启动时若文件缺失会按「config 显式 `mainBrainId` > 文件 > 内置默认」写回一份，所以正常装完不需要手建；**换主脑必须手改**，因为那是人的决定，不是能猜出来的状态。

---

## 验收（任一条不过就是没做完）

- 每个点 soul 的预设都有 `<id>-soul/SKILL.md`，在 profile 技能根而不在插件目录，单文件 < 8,192 字符。
- 策略校验全 `OK`（`disabledMembers=0`、`duplicateMembers=0`）；`disabled` 条目数前后相等。
- 活跃预设的常驻数下降，被点名的「按需常用」工具不在任何组里。
- 有备份路径 + sha256 + 账本一行。
- 回访：生效后问两个会话「每轮还要开几次组」，比收整前少才算有效。
- `mainbrain.json` 的 `mainBrainId` = 当前主脑的 `sessionId`，读过一遍比对上了。

## 常见的错

- soul 建在插件目录里 → 升级即丢。
- 用 `univer_*` 通配写组撞 `disabled` → 整份策略被拒。
- 问卷用 `mps_send` 默认的 interrupt → 打断对方正在跑的回合。
- 把「缺工具」混进收整去做 → 收整只挪位置。

## 收尾：改自己

做完任何一半，回来改这份文件一次：把踩到的坑写进下面，或把有效的做法升级成上面一步。

## 教训

<!-- append-only，一条一行，最多 20 条 -->
- 2026-11-29 通配写组撞 `disabled`，整份策略被拒；展开成确切名单后 13 预设全 OK。
- 2026-11-29 问卷回来了但「缺」那一栏没人造——收整只挪位置。
- 2026-11-29 chief 没条目不是漏了，是它的面不走 tool-manager，先查来源再建条目。
- 2026-11-30 主脑指针写成代码常量，用户要求挪进数据文件 `mainbrain.json`：能改的配置别焊死在源码里。
