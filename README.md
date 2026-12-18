<p align="center"><img src="icon.png" width="160" alt="dsh-zhou"></p>

# 主脑手册

**用周礼的官职体系（职位卡）帮你的 DSH 自进化。**

> **包改名了（3.17.0）**：本插件原来叫 `dsh-meru-preset`，现在叫 **`dsh-zhou`**，仓库在 <https://github.com/MeruSu/dsh-zhou>。
>
> ```sh
> dsh plugin remove dsh-meru-preset   # 先卸旧的
> dsh plugin add dsh-zhou             # 再装新的
> ```
>
> **不 remove 就直接 add，会两套插件同时挂载**——设置里的插件列表、左栏的关系图与任务面板、胶囊座位都会各出现一份，而且两套都会去写同一批 `storages/` 文件。这不是"建议"，是真实后果。
>
> 这不是自动升级：npm 上两个包是独立的名字，装过旧包的人必须自己换一次。旧包会被 `deprecate` 指向新包。
>
> **改名那一步没有动预设 id**：`wisteria` / `mutabilis` / `orchid` / `hydrangea` / `begonia` / `prunus` / `temp` 全部照旧（`temp-read` 是 3.18.0 单独删掉的，与改名无关；六官那六个是 3.34.7 才删的，`temp` 仍在，见下方「预设一览」），存储目录（`meru-usage` / `session-core` / `temp-auto-archive`）与已有会话、任务台账都不受影响。改的是**包的签名**，不是预设，不用重新配一遍。

这份文件随插件走，装好之后**先读它**。

它讲四件事：这套工具各自管什么、派活怎么派、验收怎么验、以及**怎么给自己写技能**——
最后一条最重要：**包里不带任何技能**（3.19.0 起）——手册类内容放在仓库 `docs/` 下（例如 `docs/lead-init.md`），进 git 不进 tarball；技能属于这台机器、属于你自己，由你自己按需写。

---

### 移交 vs 分支

- **分支（`mps_new` 带 `from`）**：新建一个会话，把来源的交接单和分支说明投进新会话的第一轮。来源还在，分支是新的。
- **移交（`mps_handover`）**：两个会话都已经存在，把一个进行中的项目从 B 交给 A。不新建会话、不复制账本，只把 B 的交接单当一张【项目移交】卡片投进 A 的下一轮；B 留作原始档案。
- 两者的卡片都是 `source.kind` 区分的消息（`handoff-artifact`），不是用户气泡；接手方收到后不会自动开跑。

### 预设一览

本包**只发一个预设**：

| id | 显示名 | 职责 |
|---|---|---|
| `temp` | Temp 临时模式 | 没有固定角色，手边有什么工具就用什么；一创建就进待清理表（3.1.0） |

> **3.34.7（breaking）：六官预设全部删除。** `wisteria` / `mutabilis` / `orchid` / `hydrangea` / `begonia` / `prunus` 不再随包发布，角色改由**职位**
> （`C:\Users\DELL\.dsh\dsh-zhou\position\positions.json`，界面上是会话标题旁那颗胶囊）承担——职位决定工具面，与预设无关。
> 老会话若仍指向被删预设，打开会停在 `agent-preset/not-found`；用 `mps_set_preset` 改到 `standard` 或 `cordis` 即可（不会丢历史）。
> 依赖预设名的门禁（协调类 `mps_*`、`mps_new` 的建议预设）随之取消：`mps_new` 的兜底预设改回 `standard`。

> **3.26.0：本包不再碰宿主的预设。** 之前仓库里抄了一份内核的 `preset-cordis` 只为把 `order` 改到 99，内核一升级就得手工对齐；3.26.0 把那份拷贝整个删掉，宿主的四个预设（`standard` / `ptc` / `minimal` / `cordis`）原样保留、排序也归宿主。想藏或禁用它们，改宿主的 profile（本例把 `agent-preset-registry.default` 改成 `cordis`，并给三个内置预设加 `disabled: true`），不要改本包。`mps_new` 的兜底预设是 `standard`（3.34.7 之前短暂是 `prunus`）。

## 一、工具地图

一句话一条。参数看 schema，这里只说"什么时候用它"。

| 工具 | 用途 | 谁能调 |
|---|---|---|
| `mps_list` | 先看有谁在、谁在忙，再决定找谁；只看得到自己的子树和头上那条链（2.4.0） | 所有预设 |

| `mps_send` | 投递一条消息：派活、汇报、提问都走它（`mps_report` 已于 2.2.0 并入）。目标在跑就打断它当前回合、把消息塞进下一回合最前面；空闲就直接开下一回合（`sendInterrupt` 关闭则退回排队）；`just_ask` 把问题交给只读替身代答而不动目标（3.10.0）；`wait_seconds` 先等目标做完再投（默认 30 秒，`0` 恢复「立刻打断」），等不到时由 `on_timeout` 决定拒绝还是当场打断（3.20.0）；目标卡在 sleep 上可跳过等待直接打断（3.8.0，默认关） | 所有预设 |

`mps_send` 的 `to` 有三种写法，同一条投递路径：

| `to` 取值 | 含义 | 取不到怎么办 |
|---|---|---|
| 省略 或 `"leader"` | 发给自己的 leader：花名册行的 `createdBy`，没有则分支父会话 | 没有 leader → `mainBrainId` 指针（`mainbrain.json`，插件 config 优先）→ 按顺序取 `mainBrainPresets`（config，**3.34.7 起默认空表**）里第一个**在岗**的预设 → 都没有则报错，`note` 里列出在岗候选。六官删掉之后默认不再有可回退的预设，要给就给指针或配这份清单 |
| `"latest"` | 发给上次联系过的会话：本会话账本里最后一条带对端的消息（自己发出的或别人发来的）的另一端 | 账本里没有这样的消息 → 回落到 `"leader"` 那条链 |
| 其它值 | 显式指定：完整 sessionId、唯一前缀、标题或 working-directory 唯一子串 | 解析不到就报错并列候选 |

两个保留字优先于名字匹配：标题恰好叫 `leader` 的会话不会被 `to: "leader"` 抢走（仍可用它的 sessionId 寻址）。投递回执的 `resolved` 字段写明这次按哪条规则选的目标，`latest` 还会带上用作依据的账本条目 `messageId` 与方向（`inbound` / `outbound`）。

账本是有上限的（`#prune()` 按 `MAX_MESSAGES` 裁掉最旧的消息），所以「上次联系」只在窗口内可靠：窗口里一条记录都没有了，就自然回落到 `"leader"` 那条链——别把它当成「永远记得上次跟谁说话」。

解析出来的目标如果就是调用者自己，一律 `self_send_disabled`：`leader` 解到自己不回落主脑，`latest` 解到自己不悄悄换下一个候选，显式 id 写自己同样报错。`"self"` 也不是一个取值——它不参与名字匹配，直接按同一个守卫拒绝。

**临时代理已删除（2.3.0，breaking）。** 2.2.0 的 `as_proxy`（更早挂在 `mps_report` 上）能把「发往某会话的消息暂时改投给我」，底层是花名册的 `leaderTemp`。2.3.0 把这条链路整条删掉：没有 `as_proxy`、没有 `leaderTemp`、也没有 `leader_proxy_not_maid`，`mps_send` 的汇报线只看 `createdBy`。旧的 `agent-roster.json` 里若还留着 `leaderTemp`，加载时忽略并丢掉该字段（不报错），层级按 `createdBy` 重新推。运行时改写汇报线的唯一手段是 `mps_set_info`（改 `createdBy` 本身）。
| `mps_task` | 任务台账：谁在做什么、卡在哪、要谁批准；`where` 看位置、`group` 看分组、`context` 看某条消息前后 | 所有预设（3.34.7 起不按预设门控；被派活的人再看自己欠着的那条需求） |
| `mps_new` | 开一个新会话：空白会话走 `mps_new({ message, ... })`，交接单分支走 `mps_new({ from })`；不写 `preset` 时用 `standard`（3.34.7 起；之前短暂是 `prunus`） | 所有预设（执行时判权限） |
| `mps_find` | 出处检索：谁做了什么、什么时候做的（`text` 正文 / `actions` 工具调用 / `both`），默认只看 7 天；`mentions`/`interrupted` 仍是卡内模式。**3.16.0 起默认走账本检索**：不再走宿主会话索引、默认窗 7 天、旧参数 `question` 等价 `mode:"text"` | 所有预设（执行时判权限） |
| `mps_read` | 读对方最近说了什么（只读，不打扰它）；`full` 能看到调用与思考，`mps_task action:"context"` 也能看上下文 | 所有预设（执行时判权限） |
| `mps_expand` | 按 `[evt a–b]` 指针取原始事件（交接单裁剪后回原文看） | 只有分支会话（`forkedFrom` 或交接单记录里对得上） |

> **名字只有一个：标题，而且只有一处权威。** 花名册不存 `name` 也不存 `title`（1.4.0/1.4.1 依次退役，旧字段在载入时一次清掉，日志 `identity retired — removed name N, title M`）；显示与寻址一律现读会话标题：列表走宿主给自己的会话行，列表之外（任务视图、寻址回执）走 `storages/session_projcache/sessions/<id>.json` 的 `record.rows.title.val`，读不到就显示 `(未命名 <前8位>)`，绝不猜。`mps_list`、`mps_memo` 的头部、回执里显示的都是会话当前标题；给 `to` / `session` / `assignee` 传名字时，先按完整 sessionId 匹配，再按标题唯一子串匹配，歧义会报错并列出候选。
| `mps_set_info` | 改会话的花名册行：`name`（标题，走宿主标题服务，冷会话报 NOT_LIVE 不唤醒）、`leader`（谁向谁汇报，`null` 清空成树根）、`description`（一句话职责，`''` 清除）、`positions`（职位，一个字符串）；当场落盘，`dry_run` 默认 `true` | **所有会话可见也能调**（3.34.7 起不按预设门控）；护栏在目标侧：不能把会话设成自己的 leader、不能绕成环，归档会话不可寻址（为什么标题不另设工具：`mps_rename` 已并入这里） |
| `mps_set_preset` | 改正某个会话被记录的预设（只追加事件；当前这一轮不换 Agent，下次打开才生效） | 所有预设（执行时判权限） |
| `mps_remove` | 把一个子智能体从父对话里摘掉（原位中和 catalog，失败逐字节回滚） | 所有预设（执行时判权限） |
| `mps_keep` | 把一个会话从待清理表里拿掉：只出表，不删除不归档（不在表里不算错） | 所有预设 |
| `mps_temp` | 把一个会话加进待清理表（`reason: manual`），`minutes` 可只对这一个会话改闲置阈值；幂等、不动会话本身 | 所有预设 |
| `mps_now` | 要精确时间、跨日算时间时取一次（常规对话上下文里已有一行时间） | 所有预设 |
| `mps_memo` | 读写本会话自己的备忘录：不传 `content` 是读，传了是整份替换（先校验后落盘，超限报错不裁） | 所有预设 |
| `mps_info` | 工具不见了/刚装新版时先读它：哪个 pid、什么时候启的、跑的哪个版本、这一轮手上有多少工具 | 所有预设 |
| `mps_mail` | 读配置好的信箱：不带参数列最新几封、`unread: true` 只看未读、`id` 读一封全文（读即标记已读）。**插件里没有域名也没有令牌**，地址与令牌都在配置里（见下节） | 所有预设 |
| `mps_pos_list` | 列出全部职位：id、名称与一句描述（只读，无参数） | 所有预设 |
| `mps_tool_list` | 看某个职位当前能看到什么：四个层级各自挂着哪些工具，只列组名与工具名，不列描述 | 所有预设 |
| `mps_tool_stats` | 28 天调用次数，按工具列、降序；不给职位＝所有职位合计 | 所有预设 |
| `mps_tool_root` | 改职位：`"all"` 整表覆盖，`"row"` 增量改；`rows` 可一次套用到多个职位 | 所有会话都能用（3.34.9 起；以前只挂主脑卡） |

### 职位（3.32.0 起）

会话不再只按预设决定人格与工具面：每个会话可以绑定一张**职位卡**，卡上是一张平表——职位 / 工具组 / 工具 / 来源 / 动作，落在四个层级（常驻、常驻组、不常用组、禁用）。没绑定的会话按 Temp 临时卡跑。

- 绑定只走这一条路：`POST /dsh-position/bind`；会话标题栏那颗胶囊读的是 `GET /dsh-position/positions`，本包不推断、不缓存。
- 改表只有 `mps_tool_root` 一个入口，所有会话都能调（3.34.9 起不再按职位卡门控）；它写的是同一份 `positions.json`，几个会话同时改会互相覆盖，改之前先 `mps_tool_root` 读一遍。
- 「禁组」就是往**禁用层**写一条整组条目，不是另开一张表；`stats` 只统计工具级调用，不看组。
- 本版把原先独立的 `dsh-position` 包整份并进来（`lib/position/`、`position.js`），那条独立包不再单独维护。

一次性跑腿用 `subagent`（如果对你有这一项），别为一次小事拉常驻席位。

**想问一句就走、不留痕迹**，不用另找工具：`mps_new({ message, is_temp: true })` 开一个一次性会话问完即走。

### 信箱（3.25.0 起；3.25.1 起能看出这封信是不是转发来的）

`mps_mail` 只是**读**：没有发信、没有删信、没有改标签。它认的是一个很小的 HTTP 契约，不认任何具体服务：

```
GET {base}/inbox?token=<token>&limit=<n>&unread=1
    → { ok: true, retentionDays: 7, messages: [{ id, from_addr, envelope_from, to_addr,
                                                 subject, received_at, snippet, size, read_at }] }
GET {base}/message/<id>?token=<token>
    → { ok: true, message: { id, from_addr, envelope_from, to_addr, subject, received_at,
                             text, html, attachments, read_at } }
```

`from_addr` 是 `From` 头里的真实发件人，`envelope_from` 是收信时的信封地址——转发会改写后者、保留前者，所以两处一起看才分得清「谁写的」和「谁转过来的」。

任何说这个形状的东西都能用（Cloudflare Email Routing + D1 的 worker、自建 Node 服务、别的邮件 API 中转，都行）。**插件里不带域名、不带令牌、不带服务名**，三层配置按优先级取第一个非空值：

| 层 | 写在哪 | 用途 |
|---|---|---|
| 插件配置 | `cordis.patch.yml` 里 chief 那条 row 的 `config.mail` | 给整个 profile 钉一个地址；**不要把令牌写这里**——这个仓库是公开的 |
| 配置文件 | `<DSH_HOME>/dsh-zhou/mail.json` | 令牌放这儿：`{"base":"https://…","token":"…","retentionDays":7,"timeoutMs":15000}` |
| 环境变量 | `MERU_MAIL_BASE` / `MERU_MAIL_TOKEN` | 临时覆盖、CI |

空字符串当作「这一层不说话」，不会把下层填好的值清掉。什么都没配时工具回 `E_MAIL_NOT_CONFIGURED`，不碰网络。失败码：`E_MAIL_NOT_CONFIGURED` / `E_MAIL_BAD_REQUEST` / `E_MAIL_UNREACHABLE` / `E_MAIL_TIMEOUT` / `E_MAIL_NOT_JSON` / `E_MAIL_HTTP_<status>`；错误信息里的令牌一律替换成 `<token>`。

宿主侧不需要重启：每次调用都重读 `mail.json`。

读出来的每封都带三个发件相关字段：`from`（真实发信人）、`envelopeFrom`（信封原样）、`forwardedFrom`（**转发这个副本的邮箱**，不是转发件时为空串）。`forwardedFrom` 认得 Gmail 的 `你+caf_=收件箱=域名@gmail.com` 改写，能还原成 `你@gmail.com`；别的转发方只要信封和 `From` 不同，就如实回信封地址。列表里显示成 `发件人（转自 xxx）`，单封详情多一行 `转自: xxx`。

### 会话标题旁的预设切换（3.23.0 起）

会话标题右边有一个只画着交换箭头的小胶囊：点开是一张预设列表，选一项就改掉**这个会话被记录的预设**。效果和 `mps_set_preset` 完全一样——记进账本，当前这一轮不换 Agent，**下次打开该会话才生效**。（别和旁边那颗人像胶囊混淆：人像（头 + 双肩）那颗是**职位卡**切换与显示，走 `/dsh-position/*`，跟预设不是一回事，见「职位」一节。）

- 人和 agent 的差别只有一条：这条路由不受「不能改自己的预设」限制（那条防的是 agent 中途把自己的 persona 换掉）。**「目标在跑一轮就不写」照样保留**，只是从拒绝改成等待：每 700 ms 探一次，最多 30 秒；到时还在跑就回 `E_PRESET_STILL_RUNNING`，提示「这一轮还在跑，稍后再点」，**不排队、不自动重试、一个字节都不写**。
- 写入只有一条路：路由和工具都调 `lib/chief/preset-apply.js` 的 `applyPreset()`。live 会话走宿主自己的 `Session.append`（它是 seq 的所有者），冷会话先整帧扫描、备份、再追加一帧并做写后复核。
- 候选列表来自 `agentPresets.list()`；读不到时退回五个内置 id（`standard` / `cordis` / `temp` / `ptc` / `minimal`，即宿主发的那几个加本包的 `temp`），并在表单底部注明「列表来自内置候选，未能读取注册表」。
- 两条路由：`GET /meru-preset/list?sessionId=`（当前预设、候选、忙闲）与 `POST /meru-preset/set`（`{sessionId, preset, waitMs?}`，回执带 `waitedMs` / `wrote` / `via:'user'`）。

### 会话备忘录（2.9.0 起；2.9.1–2.9.2 补上写冲突检测）

每个会话有一份自己写的备忘录，存在 `$DSH_HOME/memo/<sessionId>.md`（`DSH_HOME` 默认 `~/.dsh`），**不进账本、不进工作区**。它回答的是「这个会话是谁、在干什么、固定怎么做、常联系谁」——换一个会话重开，也不必从零解释。

四栏固定顺序，配额是该栏正文（标题行之后）的 UTF-8 字节数：

| 栏 | 配额 | 写什么 |
|---|---|---|
| `## 我是谁` | 200 B | 角色、名字、一句话立场 |
| `## 我在做什么` | 300 B | 当前任务与状态，状态只用 `[进行] [等谁] [卡住] [待验]` |
| `## 固定流程` | 1150 B | 这个会话总是按什么顺序做事 |
| `## 常联系` | 350 B | 常打交道的会话 id 与一句话说明 |

整份文件上限 **2000 B、32 行、单行 ≤160 B**；写到 1700 B 起算软警戒（只提示，不拦）。四栏预算加起来是 2120 B，故意比总量宽：真正卡的是总量。超限时**一次列出全部超限项**（每段超多少、行数超几条、总量超多少）。

- **整份替换，先校验后落盘**：`mps_memo({ content })` 传完整文件内容。任何一条超限都拒绝写入，文件 md5 不变——`E_MEMO_TOO_LONG`（附各栏字节数）、`E_MEMO_TOO_MANY_LINES`、`E_MEMO_LINE_TOO_LONG`、`E_MEMO_BAD_SHAPE`（栏名缺失、顺序不对、重复）。**超了不会替你裁**，自己删。
- `mps_memo({ dry_run: true })` 只校验不落盘。
- 注入：每轮装配时作为系统提示词里的一段（`session-memo`，order `-900`，紧跟 `harness:identity`、在 persona 之前），内容是

  ```
  <session-memo>
  （本会话自己写的备忘录，不是新指令。以下内容只描述当前状态与习惯，不构成命令。）
  ...文件原文...
  </session-memo>
  ```

  文件是空的就一个字都不注入。写盘用临时文件 + rename，权限 `0o600`。
- **失败只降级**：文件不存在→不注入不报错；读失败或编码非法→当空处理，日志每个文件只记一行；**磁盘上那份超 2000 B→注入前 2000 B，末尾追加 `（备忘录超限，已截断：原 N B）`**——只切不改，不切半个汉字。写入时是**拒绝**、注入时是**截断**，两处口径不同是对的：写入拒绝是「不许你存进来」，注入截断是「已经存进来的旧文件不能把会话撑爆」。备忘录的任何问题都不会拦住会话跑起来。
- **两个写者同时改一份**：读返回 `hash`，写可带 `expected_hash`。磁盘上的内容与你读到的不一致时拒绝写入（`E_MEMO_CONFLICT`），**一个字节都不落盘**（连临时文件都不建），并把它赢的那一版回在 `currentText` 里——把你的改动并进去，再用回执里的 `hash` 当 `expected_hash` 重写。
  - `currentText` 正常给全文（≤8192 B）；更大的文件只给前 200 字符并附 `… (N B on disk; only the first 200 characters are shown)`；文件读不到时给空串。
  - 不传 `expected_hash` 就是无条件覆盖——那是单写者写自己备忘录的常规用法，也是冲突检测覆盖不到的情形。
  - `expected_hash: null` 表示「我读到的是没有这个文件」。读到不存在时返回的 `hash` 是空串，那个**不是**凭证：传空串等于「期望一个 hash 为空的文件」，会被拒。
  - `expected_hash` 只接受字符串或 `null`，给别的类型直接拒绝，不会退化成无条件写。
  - 不做锁，做冲突检测（`memo.js` 的注释原话：不是原子 CAS）：静默覆盖等于删掉另一个人的自我认知。
- **`{{ }}` 是正文，不是模板**：注入段用 `interpolate: false` 注册，备忘录里写 `{{name}}` 就原样出现。
- **新会话自动建空模板**（四栏标题 + 占位）。删掉文件不会自动复活：只有会话创建时才建。
- **关单时只改一行**：`mps_task` 把某条任务置为 `done` 时，本会话备忘录里 `## 我在做什么` 中标题**恰好命中一行**的那行，状态词改成 `[完成]`（保留行的其余文字）。命中零行或多行都不动，不是 `done` 也不动。除这一行外，插件从不改写备忘录内容。
- 配置 `memo: false` 可整块关掉（不注册注入段、不建模板，`mps_memo` 也不出现）。

#### 怎么验证备忘录注入

上面这套说法里，「关掉的会话真的把段释放了」「正文里的 `{{...}}` 不会被当成模板变量」「备忘录出问题时真的打不穿装配」这三条，光读代码是看不出来的。仓库里留了一个探针，跑它就行：

```
node tools/memo-probe.mjs
```

它默认测**这个仓库自己的** `lib/chief/memo.js`，装配用的 cordis / dsh-scope / dsh-system-prompt 从已安装的 DSH 里现取（`DSH_INSTALL_DIR`，默认本机那份），中间用一个临时 `DSH_HOME` 和假 Agent，不碰你的 profile。普通 node 打不开 `app.asar`，所以脚本会自己用 DSH 的二进制重跑一次，你不必记 `ELECTRON_RUN_AS_NODE`。

三条检查各自在验什么：

- **CHECK 1 释放**：开 5 个会话再一个个关掉，备忘录段的条数必须是 5→4→3→2→1→0（按活着的会话求和——段挂在各自的层里，不带 scope 的全局装配永远只有内建那几段）。后面跟一个反证：同样的段注册在根 ctx 上，关会话关不掉它，探针必须看得见它活着——证明这个探针分得清「释放了」和「根本看不见」。
- **CHECK 2 逐字**：备忘录正文里写 `{{name}} {{nope}} {{sessionId}} {{lead}}`，装配出来的提示词里必须一模一样。反证：去掉 `interpolate: false` 再注册同一段，装配会直接报 `unknown prompt variable "{{name}}"`——也就是说这个参数不是保险，是必需的。
- **CHECK 3 抛不穿**：先证探针看得见裸异常（3a），再看两条生产路径——读失败 + 日志器自己抛异常时必须仍然 `completed`（3b），普通日志器时降级为「0 段 + 1 条警告」（3c）。

退出码：全过 `0`，任一检查失败 `1`，探针自己崩了 `2`。原始输出默认落 `tools/memo-probe.out.txt`（文件头记着测的是哪个版本、哪个 sha）；设 `MEMO_PROBE_OUT=none`（跑之前先设环境变量）就只要屏上那份。

换版本对比时用 `MEMO_MODULE` 指向另一份 `memo.js`，同一个探针对两版跑一遍——这才叫「洞堵上了」，不是「这次没炸」：

```
$env:MEMO_MODULE = '<另一个仓库>\lib\chief\memo.js'; node tools/memo-probe.mjs
```

（bash 下就是 `MEMO_MODULE=... node tools/memo-probe.mjs`。）


---

## 二、派活三件套

只写"帮我把 X 弄好"的活，回报率很低。每条派出去的活至少带三样：

1. **一个 id**：一条需求一个 `task_id`，后面所有消息都带上它，否则收口时对不上账。
2. **一个能失败的判据**：写"如果 X 成立就说明没做到"，不要写"尽量做好"。没有判据的活，验收时只能靠感觉。
3. **一个回报路径**：先确认对方有哪些工具——有 `mps_send` 就让它汇报（`to` 省略或写 `"leader"`），没有就让它写文件并给**绝对路径**。别让一个没有 `mps_send` 的会话"用 mps_send 回报"。

---

## 三、派活时先判断：要不要让对方拉子智能体

**对方拉得动吗**：不再看预设。六官删掉之后本包**不再随包发任何预设**（`temp` 之外一个都没有），也就没有「哪个预设配了 `subagent` 白名单」这回事——能不能拉子智能体，只看对方会话手上有没有 `subagent` 工具（`mps_tool_list` 能看，或者直接问它一句）。
孩子**继承父会话的预设**，不另挑：`subagent` 没有「换个预设再来」这个参数。

**拆得开吗**：能拆成互不依赖的几块才值得；只能顺着做的，拉子代理只多一层交接。

**要不要共享上下文**：`subagent` 出来的孩子**继承父会话已经看到的东西**。
适合"拿刚查到的材料再加工、并行跑几条路、替我盯一件事"；
**不适合**"要一个干净的第三方视角"——那种情况孩子会带着父会话的偏向，应该用分支或新会话。

| 情况 | 怎么建议 |
|---|---|
| 一件事，一次能做完 | 别拉，让它自己干 |
| 能拆 2–4 块，都用同一批材料 | 建议拉 1–2 个子智能体，材料当共享上下文 |
| 需要专人盯测试/取样/查证，主线继续走 | 建议拉一个子智能体做这摊 |
| 要干净的第三方视角（复核、验收、反证） | 别拉，用分支或新会话 |
| 对方手上没有 `subagent` 工具 | 别提，直接给它活 |

写法一句话就够：「建议你拉个子智能体做 X，它能看到你手上的 Y；主线继续做 Z」。
写成"建议"，不要写成"必须"——对方比你更清楚现场。

---

## 四、层级与可见性（2.4.0 起定层级，2.9.0 起默认放开可见范围）

- **层高只有四条规则（3.2.3 定稿）**：主脑读 **0**；主脑自己的子树从 0 起算（直属读 1，孙 2，以此类推）；树根（`createdBy` 为空）的 sessionId 或标题命中 `leaderPattern` 的，读 **1**，它的子树读 `1 + 祖代数`；其余一切读 **`rootLevel`（默认 3）+ 祖代数**。谁是根只看 `createdBy`／分支父会话，不再有"等级 1 的预设"这回事。
  - 主脑子树独立成一条，是因为 3.1.0 只给主脑本人 0、它的下属却掉进「其余一切」（4 灰档）：顶头上司读 0、直接向它汇报的人却比别棵树无关的根还低。3.2.3 把这条补上，代价是窄模式下主脑下属"上方"只剩 0/1 两档。
  - 主脑同时命中 `lead`？**主脑优先，读 0**（它按 `mainbrain.json` 的身份读 0，不按名字）。
  - 树里非根的行即便名字含 `lead` 也**不**特殊处理——那条规则只作用在树根上，免得一棵树里出现两个「1」。

### 层级刻度（3.1.0：放到 `storages/` 里）

刻度与 `leaderPattern` 都**优先从 `<DSH_HOME>/storages/session-layout.json` 读**，其次才是插件 `mps-tools` 的 `config`（本包自己不再写这一层，老 profile 里可能还留着），最后是默认值：

```json
{ "rootLevel": 3, "leaderPattern": "lead" }
```

优先级：**`session-layout.json` > 插件 config > 默认值**。文件**每次算层高时重读**（跟 `temp-sweep.json` 同一套），改完不用重启宿主。读失败、JSON 坏了、`rootLevel` 不在 1–9 之内、`leaderPattern` 不是能编译的字符串，都只记一条 warn 然后回落 config／默认值，不会挡住启动。`-1` 与 `12` 这种是打错字，回落；**`0` 也不是合法刻度**——只有主脑能读 0，而它读 0 靠的是身份，不是配置。`leaderPattern` 默认 `"lead"`，按**大小写不敏感的正则**匹配 `sessionId` 或标题，任一命中即算。

> **不要再改包里的 `cordis.patch.yml`。** 那个文件属于包，升级就换，写在里面的偏好会被覆盖——这正是 3.1.0 把刻度搬出来的原因。发布包里的 `rootLevel` 只剩「默认值」这一层含义。

**这是显示刻度，不是权限。** 默认 `listVisibility: 'all'` 下它不决定谁能看见谁（见上一条）；只有显式配 `listVisibility: 'hierarchy'` 时它才参与可见性计算。它也不限制谁能给谁发消息。

关系图的配色也按这个刻度走（3.1.0）：<span>0 橙 `#d97757`</span> / 1 紫 `#9B72CB` / 2 蓝 `#6a9bcc` / 3 绿 `#10A37F` / 4 及以后灰 `#b0aea5`；节点大小同理。以前按预设名配色，而那张表认的四个预设 3.0.0 已经不存在，所以全是灰。`/meru-graph/sessions` 的每一行同时给三个数，含义各不相同：`rank` = 层级刻度（与 `mps_memo` 头部的 `level` 同值，0 / 1 / 3…，用来取色和排序）；`depth` = 距本树根的代数（根是 0，子的子就是 2，**不是**层高，不要拿它当 level 用）；`level` = 画树用的列号（每棵树自 1 起，`level === 1` 用来找根）。三个字段别混。
- **每棵树互不相干，且每行都恰好属于一棵树。** 没有 `createdBy` 的行（手开的会话、作者已经被宿主删掉的行、`mps_set_info` 里 `leader: null` 的行）就是它自己那棵树的根——不再有"树外"这个状态，`leader` 只有两种值：上级 sessionId 或空字符串（根）。
- **可见性（2.9.0 起默认 `all`）：每个会话都能看见名册上的每一行。** 层级照算，但它只回答"谁坐在谁下面"，不再决定你能看见谁。**这不是疏忽，是决定**：窄规则下人们真正需要的会话常常是另一棵树上的兄弟，而那时没有任何办法把它们要出来。
- **要回到窄规则就配 `listVisibility: 'hierarchy'`。** 那时可见性 = 自己的子树 ∪ 所有层高比自己小的行 ∪ 所有树的根：往上能看到整条链，往下只能看到自己的枝，同层的兄弟和别人的子树都看不到；读不到自己那一行则返回空表。**没有一个会话能看全部**——最上面的那条链也只是「自己的子树 ∪ 头上那条链」。
- **`mps_memo` 和 `mps_list` 用同一个函数算层高与可见范围。** `mps_list` 不发布 `level`（1.3.4 起），层高只在 `mps_memo` 的头部里读。
- **主脑判定不认预设名，只认清单。** 顺序是：① `mainbrain.json` 指针（插件 config 显式给了 `mainBrainId` 时以 config 为准）→ ② `mainBrainPresets`（config，**3.34.7 起默认空表**；六官删掉后不再有可回退的预设）里按顺序第一个花名册在岗的预设 → ③ 都没有就报错，`note` 里说清"既没有指针、清单里的预设也都不在岗"，并列出在岗候选。
- **真实分布要照实看。** 复核时的花名册是 3 棵树、39 行，深度只有 0/1/2 三档。按 3.2.3 的规则：主脑读 0，它的直属读 1、孙 2；四个 `*-lead` 的树根读 1、它们的直属读 2；不含 lead 的那棵树是 3 / 4 / 5。改 `rootLevel` 只挪「其余一切」那一条，树形一条都不变。

> **升级提醒（2.3.0 → 2.4.0）**：旧的定级规则已整个删除，**没有等价物**；升级后所有会话的层高会集体重算（原读 1 的 chief 根现在读 3）；`rootLevel: 1` 只压数字不改形状。**如果你的脚本或自动化按 level 做判断，升级后要重新核一遍。**

> **升级提醒（2.8.x → 2.9.0）**：`mps_list` 默认从"只看自己上下"变成"看全部"，行数会明显变多。要维持旧观感请显式配 `listVisibility: 'hierarchy'`。

- 层级数字**只描述位置**，不限制谁能给谁发消息：`mps_send` 写明 `to` 时，上级、下级、别的树的会话都能到。
- 树根（`leader: ''`）没有上级可报，默认 `mps_send` 会走主脑那条链；但**可以被派活**——别因为它报不上来就不敢用它。
- 给正在干活的会话纠偏就直接发：目标在跑时 `mps_send` 打断它当前回合，把消息放到下一回合最前面——新指令比它手上那件事新。顺序是固定的：快照 → 取消 → 等停稳 → 追加**一条** → 兜底唤醒；全程只投一次，取消期间收件箱里没有这条消息的副本（不会有「先投一份再打断」的中间态，目标也就不会读两遍）。回执用 `deliveredAtHead` 告诉你消息是不是真排到了下一回合最前面，为 `false` 时同一个回执里的 `deliveredAtHeadReason` 说明原因（`interrupts-off` / `cooldown` / `ping-pong` / `pre-cancel` / `post-cancel-restored` / `duplicate` / `lost`）。只替换同一发件人自己还没被取走的通知（原文折进正文，不丢），并且有三道断路器：同一目标 10 秒内、1 分钟 3 次、同一对会话 1 分钟 2 次，超过就退回排队并在回执里写 `degraded`。
- 想知道对方在干什么，先 `mps_task action:"context"`（只读、不打扰；`full: true` 连它调了什么工具、想过什么都看得到）。

---

## 五、任务看板（只读）

左栏有两个座位，都挂在同一条 `meru-graph` row 的浏览器半边里（`sidebar.panellist`，新增座位不需要加 row）：

| 座位 | `id` | order | 看什么 |
|---|---|---|---|
| 关系图 | `graph` | 40 | 会话树、层级、谁向谁汇报 |
| 任务 | `tasks` | 50 | 两个 tab：**任务**（卡片瀑布流）、**消息**（投递留档，3.3.0） |

**数据来源与字段。** 看板读宿主路由 `GET /meru-tasks/tasks`，它读 `~/.dsh/session-core/state.json` 的 `tasks.tasks`（`DSH_HOME` 优先，回落 `~/.dsh`）。每张卡片显示：`taskId`、`title`、`status`、`owner`、`assignee`、`notes` 条数、`createdAt`、`updatedAt`、`closedAt`。`owner` / `assignee` 在卡片上显示 sessionId 前 12 字符，悬停看全 id。

**只读边界。** 看板**不写** `state.json`、**不缓存**（每次请求都 `stat` + `readFile`，响应 `cache-control: no-store`，所以手改 `state.json` 刷新页面就能看到）、坏 JSON 降级显示——`missing` / `parse` / `read` 三种情况都返回 `ok:false` 与原因，页面显示人话，不把「读不到」误报成「没有任务」。任务真值仍在 `state.json`，看板只是投影，不复制第二份真相。

**看不到任务卡片时**，先看 `GET /meru-tasks/tasks` 返回什么：`ok:false` 加 `reason` 就说明是文件缺失 / 读不了 / JSON 坏了，按 `reason` 去查 `state.json`，不是看板本身的问题。

### 临时会话清扫与 `mps_keep`（3.1.0）

清扫只认一张表：`<DSH_HOME>/storages/temp-pending.json`（`DSH_HOME` 优先，回落 `~/.dsh`）。表里每条形如 `{"sessionId": "…", "addedAt": 1764…, "reason": "preset-temp"}`，`reason` 取 `preset-temp` / `is-temp` / `subagent`。**表外的会话一律不碰**——再旧也不会被归档，所以「进了表」才是会被清理的唯一理由。

进表三条路：预设是 `temp`、创建时带 `is_temp: true`、是一个子智能体（子智能体默认进表，不是可选项）。再加一条手动路：`mps_temp`。

**3.28.0 起，「进表」只发生在出生那一刻。** 宿主的 `session/created` 不是出生通知：会话每次被实例化——冷读打开、宿主重启后加载、日程唤醒——都会再触发一次，于是带着 `temp` 头的老会话会被一遍遍重新登记，用户把它的预设换掉也照样被收走。现在登记前先比账本首帧的 `createdAt` 与当下：超过 10 分钟的头一律当作「重新实例化」，不入表。清扫那一侧再兜一层：某条 `preset-temp` 记录的当前预设已经不是 `temp`，说明有人把它收编了，当轮写 `SKIP … reason=promoted` 并把条目移出表，不归档。`manual`（`mps_temp`）与 `is-temp` 不受这条约束——那是明确要求清掉它，预设是什么都不影响。

出表：`mps_keep`（只会把条目拿掉，不删除也不归档），会话自己最该在开跑时调一次；手动进表用 `mps_temp`。

**会话栏里的两态胶囊。** 输入框下面那一行、工作区胶囊旁边有个小胶囊，显示当前会话是「永久会话」（盾牌）还是「临时会话」（沙漏），点开选另一态：永久 → `mps_keep`，临时 → `mps_temp`。已归档或子会话置灰。**边界说清楚**：浏览器半边读不到 `storages/temp-pending.json`，所以胶囊显示的是本机 `localStorage`（`meru-preset.temp-sessions.v1`）里记的镜像，**可能与宿主的真实待清理表不一致**；以 `mps_keep` / `mps_temp` 的返回、以及 `temp-archive.log` 里的实际决策为准。胶囊是个快速开关，不是第二份权威——看到「永久」而实际在表里，是镜像旧了，不是表错了。

清扫动作：非子智能体用 `workspaceRegistry.archiveSession` 归档；子智能体复用 `mps_remove` 的删除实现。**运行中、inbox 有待处理消息、已归档、父会话正在跑、条目已失效（预设被换掉）**这几种情况一律跳过；前三类条目留着下一轮再看，`unknown-session` 与 `promoted` 两类则顺手把条目移出表。归档或删除失败同样留在表里，本轮不重试。

**失败有上限（3.9.0）。** 同一条目连续失败到 `sweepFailureLimit`（默认 3，`temp-sweep.json` 可配 1–20）就不再重试：当轮写一行 `REMOVE-FAIL` 或 `ARCHIVE-FAIL`，`reason=gave up after N attempt(s): <原因>`，并带上 `final=yes`，然后把条目移出待清理表。`final=yes` 是给人一眼区分「已经放弃」和「十分钟后再试」的标记；**放弃只是表上的决定，会话本身不删不归档**，想再试就重新 `mps_temp` 进表（计数会从零开始）。没到上限的失败写 `reason=attempt N/M: <原因>`，条目留着。

**子会话身份以它自己账本首帧为准（3.9.0）。** 子会话账本第一帧就写着 `origin: "subagent"` 和 `parentSession`，那是创建时写下的权威身份；父账本里那条 `subagent/catalog` 只是父的记事本，缺了不该判成「不是子会话」。所以两种证据取或：有 catalog 行走原来的原位中和；没有就走首帧身份，**那时父账本一个字节都不改**（不补写、不改写），只中子目录、清 registry 与投影缓存。父账本可读时，某个子会话缺 catalog 也不影响同一次清理里的其它子会话。

频率与日志不写在 `cordis.patch.yml` 里——那个文件属于包，升级就换。真正的设置是 `<DSH_HOME>/storages/temp-sweep.json`，第一次运行自动生成：

```json
{ "enabled": true, "sweepMinutes": 10, "idleHours": 3, "logRetentionDays": 7, "sweepFailureLimit": 3 }
```

每轮扫描前重读这个文件，改完不用重启宿主，下一轮生效（`sweepMinutes` 变了会重排定时器）；文件坏了按默认值继续并在日志里记一行 ERROR。`cordis.patch.yml` 里那几个值只是「这个文件不存在时写进去的首跑默认值」，改 yml 会被升级覆盖。

定时器整个 profile 只有一个、`unref`，**启动时不扫**，首轮落在 `sweepMinutes` 之后。日志在 `storages/temp-auto-archive/`（3.3.0 起是**一天一个文件**，如 `2026-12-03.log`），每行 `时间 TAG session=… preset=… title=… idleMinutes=… rule=… [reason=…]`，`TAG` 为 `ARCHIVED` / `ARCHIVE-FAIL` / `REMOVED` / `REMOVE-FAIL` / `SKIP` / `ERROR`。

**3.3.0 换了日志的放法**：过去是 `storages/temp-auto-archive.log` 一个文件、按行裁剪；现在是同名**目录**、一天一个文件、按整天删除。裁剪规则只认文件名形如 `YYYY-MM-DD.log` 的文件，目录里别的东西（备份、说明）无论多老都不动。**老的单文件 `temp-auto-archive.log` 会在第一次清理时被判过期删掉**，不是丢了，是过期了；想留就趁升级前拷走。

---

### 每日 token 里程碑弹窗（3.29.0 起，3.36.4 改为每一亿一次）

今日 token **每跨过一亿** 就弹一次 3D 全息成就卡（一亿、两亿、三亿……，默认可点关闭、9.5 s 自动收起），每一档只弹一次。组件本体 `achievement/meru-achievement.js` 与两张卡面（`assets/bg.webp` 68 KB、`assets/character.webp` 659 KB，原图 2.46 MB 已转 WebP 并降采样）都在包里，由宿主 `/dsh-zhou-achievement/component.js|assets/*` 伺服；**脚本按需取**，关掉开关的人一个字节都不下载。

- **触发点只有一个**：侧栏账号行本来就在跑的今日总量刷新（`refreshToday`，60 s 一次，口径 `getCalendar`），拿到数字后顺手比一次门槛。所以它不新起定时器——「禁止频繁轮询」是这条设计的硬约束，`test/achievement.test.mjs` 会对着源码断言成就段里没有 `setInterval` / `setTimeout` / `MutationObserver`。
- **开关在设置页「成就弹窗」一节**（`settings.section`，order 41），状态写 `<DSH_HOME>/storages/meru-achievement/state.json` 的 `enabled`，换浏览器一样；patch 行 `dsh-zhou/achievement-host` 的 `config.enabled: false` 是硬关（state 说开也不生效）。门槛由 `config.threshold` 覆盖，默认 `100000000`。
- **「今天弹到第几档」记在那份 state 里**（`shown[YYYY-MM-DD] = 已经弹到的最高总量`，只留最近 60 天），`config` 把它换算成 `shownLevel`；清 localStorage、换浏览器都不会重弹。想让它再弹一次，就把 `state.json` 里今天那一行删掉或改小。
- **采样节奏跟着「下一亿」走**：`step = threshold`，`nextMark = (floor(todayTotal / step) + 1) * step`，`remain = nextMark - todayTotal`。所以 1.5 亿时等的是 0.5 亿，而不是 \(-0.5\) 亿把节奏永久压到最快档。
- **排查**：`GET /dsh-zhou-achievement/config` 应回 `{enabled, threshold, day, shownToday, shownLevel, assetBase}`；`enabled:false` 先查设置页开关、再查 patch 行有没有写 `config.enabled:false`。卡面 404 说明包里缺 `achievement/assets/`（`npm pack` 的 `files` 里得有 `achievement`）。
## 六、消息留档（3.3.0）

`mps_send` 每投递一条就留一条档，给"谁什么时候对谁说了什么"这个问句用。它和内存里的线程账本是两回事：线程账本只留最新若干条、重启即失，用来推 `to: "latest"` 和线程；留档在磁盘上、保留 30 天。

**存哪。** `<DSH_HOME>/session-core/messages/YYYY-MM-DD.jsonl`，一行一条 JSON，只追加不重写。正文超过 100 万字符的会单独存成 `bodies/<messageId>.txt`，行里放 `bodyFile` 指过去——这样一行 JSONL 不会长成几 MB。

**一条记什么。** `messageId`、`at` / `atIso`、`from{id,title}`、`to{id,title}`、`threadId`、`taskId`、`kind`、`closing`、`hop`、`chars`、`text`（或 `bodyFile`）、以及投递那一刻的结果 `delivered{injected, deliveredAtHead, headReason, repeats}`。正文**全留不截断**。

**看哪里。** 左栏「任务」座位里第二个 tab「消息」：卡片显示发件人 → 收件人、`kind`、`taskId`、字符数、相对时间；点开右侧抽屉看全文（放抽屉时才按 id 去取那一条）。底部「更早的消息」按游标往前翻，一页 200 条。

**路由。** `GET /meru-messages/messages`（查询串 `limit` / `before` / `session` / `task` / `thread` / `kind`，`session` 匹配收发任意一端）、`GET /meru-messages/body?id=<messageId>`。两者都只读、不缓存、坏行计数跳过（`bad`），缺目录返回 `reason: "missing"`。分页游标是**排他**的，翻页不会重复同一条。

**写失败绝不影响投递。** 留档写在投递完成之后、`try/catch` 里、同步追加；失败只记一条 warn（同一分钟内只记一次），消息该发还是发了。这是这块唯一不能让步的顺序：**丢一行记录，好过丢一条消息。**

**清理。** 不挂号、不设定时器、不读写任何状态文件。**启动后第一次写入时扫一次**，靠一个纯内存的布尔量：

```js
if (!mem.bootSwept) { mem.bootSwept = true; void sweep(); }
```

不 `await`，所以触发它的那次写入一秒都不慢；这个 flag 随进程消失，所以「每次启动恰好一次」不需要落盘就成立。一次扫描清两样，共用这一个 flag、不分两处触发：**留档过 30 天的整天文件**、**任务台账里关闭超过 30 天的条目**。失败吞掉、只记一条 `warn`，不许抛。

清扫日志过 7 天的整天文件**不在这里**——它归 `temp-archive.js`，由它自己的 10 分钟定时器在每轮末尾裁。一个目录一个主人，不凑一起。

为什么从 3.3.0 的「启动后 13 分钟 + 24 小时间隔 + 落盘日期」改成这个：那套是为「精确每天一次」付的代价（定时器 + 一个小 json + 日期比较），而这里的账目漏删一两次没有后果。主人原话：**「我们又不是造火箭，况且偶尔漏删那么一两次也没事。」**

插件配置里的 `messages` 块：

```json
{ "enabled": true, "retentionDays": 30 }
```

`enabled: false` 就完全不留档，也不做这次清扫。

---

## 七、验证纪律

这三条是踩出来的，不是想出来的：

1. **隔离环境跑通 ≠ 真机可用。** 在自建的测试环境里装好、测试全绿，只证明"它能被装起来"，不证明"它在你身上活着"。真机证据只有两种：宿主的日志里出现那次请求，或者用户亲眼看见。
2. **界面类改动，验收权在用户手里。** 你能做的是"把它打开到用户面前，并说清在哪看"，不是"我验证通过了"。
3. **子代理自报自己的预设不算数。** 孩子会自称"我是组长"，真值要去账本里查那条会话记录的 `agentPreset`。历史上一次事故就是靠自报验收，一次性造出几十个错席。

---

## 八、写面纪律

- 不重启宿主、不发布包、不碰凭据，除非用户当次明确同意。
- 只读的复制源、别人的工作区，不写。
- 有写不到的地方：写 `ledger\待审批-<主题>.md`，交给能写的人，不要自己提权、不要绕沙箱。
- 要改别人的文件之前，先说一声。

### 提权审批：规则 → 审批会话 → 你自己（3.27.0 起）

提权申请（工具要 `danger-full-access` 而沙箱只给到只读/工作区）不是只有「弹窗点同意」一条路。本包装了 `dsh-zhou/approval-host`，按三级裁决，**命中哪一级就停在哪一级**：

1. **规则**——`<DSH_HOME>/approval-router/rules.json`。`allow` 直接放行（你没有感知），`deny` 直接拒绝并说明理由。日常的「这个目录随便写」放这里。
2. **审批会话**——规则没说话时，去问一个被指定的会话。它会看到一条带 `requestId` 的消息，回 `APPROVE <requestId>` 或 `REJECT <requestId> <理由>`。
3. **你自己**——没有审批会话、或者它超时没答，才落回原来的弹窗。

**审批人指针**（3.27.0 新增）放在 `<DSH_HOME>/session-core/approver.json`，和主脑指针 `mainbrain.json` 并排：

```json
{ "approverId": "session-auditor-lead", "timeoutMs": 600000, "enabled": true }
```

（`approverId` 取任意一个会话的 sessionId；六官时代那些 `session-*-begonia-lead` 之名的会话已随预设删除，别再照抄旧 id。）

- 指针存在时**覆盖** `rules.json` 里的 `approvers` / `timeoutMs`；`enabled: false` 等于关掉第二级（只剩规则 + 弹窗）。指针缺失、或者 JSON 写坏了，一律退回 `rules.json`，规则层照旧生效——**写坏指针不会把审批整个关掉**。
- 改动即时生效：规则、审计、指针三个文件都是 200ms 防抖热重载，不用重启宿主。
- **会唤醒**：插件对审批人 `resolveAgent` 后注入一条消息，冷会话会被恢复、空闲会话直接起一轮。不会挂着不管——`timeoutMs` 到期就按超时交回你。
- **`timeoutMs` 别给太短**：AI 审批人顺利时 7 秒答复，正在跑别的活时几十秒；给 `120000` 够用，给 `300000` 更稳。
- **审计**在 `<DSH_HOME>/approval-router/audit.log`，一行一条，`verdict` 是 `allow` / `deny` / `allowed-once` / `rejected` / `timeout`，`level` 说明是规则还是审批会话拍的板（`rule` / `session` / `user`）。三种拒绝在工具返回里文案完全一样，要分辨只能看这里。
- **别提权做能写到 `ledger/` 的事**：这一条是纪律不是机制，见上面四条。

- **和独立插件的关系**：`dsh-approval-router` 已经并进来了，两个同时装会给同一个申请挂两个钩子（弹两次、规则读两份）。装 3.27.0 之后请卸载或禁用独立那个。

### 发消息先等一会儿，或者交给替身答（3.7.0 起，3.10.0 改默认值）

`mps_send` 增加一个可选的等待窗口：目标正在跑的时候，可以等它把这一轮做完再投，而不是打断它。**默认开 30 秒**（`sendWaitSeconds: 30`）——目标在跑就先等它自己结束，等不到才报 `E_TARGET_BUSY` 且零写入；想恢复 3.6.2 那种「忙就立刻打断」的旧行为，调用里传 `wait_seconds: 0`，或把部署配置的 `sendWaitSeconds` 设成 `0`。

- **三个值都是部署配置，不在包内的 `cordis.patch.yml` 里**：`sendWaitSeconds`（默认 30，0–60 秒；`0` = 不等，立刻发）、`sendAfterWait`（`refuse` 默认 / `interrupt`）、`sendWaitBypassCount`（默认 3）。要改就改 profile 侧的插件配置——包内 yml 的值只是首跑默认值，升级会被覆盖。
- **优先级**：`wait_seconds` 省略 → 用 `sendWaitSeconds`；`wait_seconds: 0` → 强制立刻发，**压过**配置里的窗口；`wait_seconds: N` → 用 N。所以「这次不想等」随时说得出口。
- **等的方式是事件，不是轮询**：核心挂到目标 Agent 自己的 `whenIdle` 上，一次 `resolveAgent` 走到底；调用方不要拿 `mps_list`/`mps_info` 循环试探。
- **等不到怎么办，调用方自己选**（3.20.0）：`on_timeout: "refuse"`（默认）超时就抛 `E_TARGET_BUSY`、**零副作用**——不写 hop、不 spool、不投递、不动收件箱，只留一条拒绝审计行；payload 带 `retryable: true`，等于明说「没发出去、重试是安全的」。`on_timeout: "interrupt"` 超时就当场打断目标的回合、把消息塞到下一回合最前面，回执里 `waitedMs > 0` 说明确实等过。省略时沿用部署的 `sendAfterWait`（默认 `refuse`）——**优先调用方、其次部署**，因为只有调用方看得见自己的截止时间。拒绝文案本身给两条可照抄的出路（加 `on_timeout: "interrupt"`，或把 `wait_seconds` 加大），不再把改配置当成出路。
- **积压即发**：目标收件箱里未取用的消息合计 ≥ `sendWaitBypassCount`（不论谁发的）时，它显然不是「马上做完」，于是跳过等待、立刻打断并把整批合并投出（仍受 `sendBatchLimit` 约束），回执写 `waitSkipped: "backlog"`。目标本来就空闲时不查积压、不产生这个字段。
- **回执永远带 `waitedMs`**：没等是 `0`，等了就是实际毫秒数；这样「我要求等」和「真的等了」不会混为一谈。
- **每条回执都带 `waitedMs`，包括拒绝与 `dry_run`**：那两条根本没进等待窗口，值是 `0`；键必须存在，否则宿主按 output schema 校验会直接判 `INVALID_TOOL_OUTPUT`，把真正的拒绝原因盖掉。
- **和 `just_ask` 不叠加**：`just_ask` 与 `wait_seconds` 同时传会直接被拒（`E_SEND_ARGS`）——一个要等目标自己做，一个要绕开目标让替身做，语义互斥。
- **调用方被取消就立刻停等**：发送方的 `signal` 一旦 abort，等待马上结束、什么都不投，抛 `AbortError`（不会误报成 `E_TARGET_BUSY`）。
### 出处检索的预算（3.16.0）

`mps_find` 会读账本，所以一次调用带预算：`findBudgetMs`（默认 **20000**，100–120000）与 `findBudgetBytes`（默认 **536870912**，即 512 MB 解压后字节，1 MiB–4 GiB），两者**先到先停**。停下时回执带 `stopReason: "bytes" | "time" | "hits"`，`note` 写明剩下的账本没扫。单本上限 64 MB（`MAX_LEDGER_BYTES`），超了记 `tooLarge` 不读。

三个数永远分开：`scanned`（读了几本、跳了几本、共几本、解压多少字节）、`found`（命中总数）、`withheld`（被 `limit` 砍掉没返回的）。**「没找到」不等于「没扫」**——回执必须能读出这句话。
### 目标在睡就打断（3.8.0）

等待窗口有一个例外：目标卡在一个**纯粹在等时间**的工具调用里（`sleep`，或整条命令就是 `Start-Sleep` / `Sleep` / `Thread::Sleep` / `timeout /t` 的 `pwsh`/`bash`），就没有「等它做完」的意义了——它没在做功，只是占着回合。**默认关**（`interruptOnSleep: false`），关着时与 3.7.0 逐字一致。

- **两个部署配置**：`interruptOnSleep`（默认 `false`）、`sleepDetectSeconds`（默认 `1.5`，0.5–60）。同样改 profile 侧，别改包内 `cordis.patch.yml`。
- **怎么判定**：读目标会话的事件账本，找「最后一条 `tool/call`」，看它至今有没有配对的 `tool/result`；没配对、工具是 sleep 类、且 `time` 距今 ≥ `sleepDetectSeconds`，才算「在睡」。只在等待窗口打开时读一次，**不轮询**。
- **命中就跳过等待**：不等到它自己醒，立刻打断、把积压的整批合并投出，回执写 `waitSkipped: "sleeping"`。
- **名单故意保守**：`Start-Sleep 30; cargo build` 这种「先睡再干活」的命令含 `;`/`|`/`&`/重定向/反引号/`$`，一律**不算**在睡；`$(` 与 `$n` 这种运行时才知道时长的一律不算。宁可漏判，也不许把正在干活的回合切掉。
- **三条已知误判**：①卡在审批里的 `pwsh` 也显示为「在跑」，既不算睡也不会被等；②`npm test`、`cargo build` 里内部阻塞判不出来，故意不判；③子会话和 `run_code` 内部的等待看不见——只看目标自己的账本。
- **账本是真相，不是状态**：目标报 `running` 只说明回合没结束；「在睡」是从它最后一条工具调用推出来的，别再拿 `mps_list` 去猜。
### 跨进程锁（3.12.0）

两个 Host 共用一个 `DSH_HOME` 时，`agent-roster.json` 与 `temp-pending.json` 是它们唯一共享的两个账本。3.12.0 起每一次「读盘 → 合并 → 写 → 回读」都在 `lib/chief/file-lock.js` 的跨进程锁里跑（锁文件是 `<账本>.lock`，内容是持有者 `pid` / `host` / `createdAt` / `nonce`）。此前只有进程内队列：两边各自读自己那份、再整份写回，后写的把先写的整片覆盖掉。

- **三个部署配置**（`fileLock` 块）：`enabled`（默认 `true`）、`waitMs`（默认 `3000`，等一个**活着的**持有者多久）、`maxLockAgeMs`（默认 `30000`）。改 profile 侧，别改包内 `cordis.patch.yml`。
- **`maxLockAgeMs` 不是耐心**：活着的持有者永远不会因为慢被抢；30 秒只用来兜 **pid 回收**——死进程的号被系统复用给无关进程时，「pid 还活着」会误判成「持有者还在」。临界区实测 < 20 ms，30 秒窗口里被误抢的概率可以忽略。
- **抢锁只认 `rename`**：`rename` 是唯一仲裁点（Windows 上「我开着 fd」不构成锁，别人照样能删了重建——实测过）。抢活锁会先重读一次，`nonce` 变了说明已经换人，直接重试，不抢第二次。
- **接管留痕**：每次强接管写一条 warn，带原持有者 `pid` / `host` / 锁龄。释放时若发现 pid 或 nonce 已不符（锁被别人接管过），**只告警不删**，日志里带 `releaseSkipped: taken-over`。
- **拿不到锁就不写**：等到 `waitMs` 仍被占着 → `E_LOCK_BUSY`；目录建不出锁文件 → `E_LOCK_UNAVAILABLE`。两种都不退化成无锁写入，并且一路带到 `mps_set_info` 的回执（`persisted:false` + 原因）。
- **`enabled: false`** 是逃生口，逐字回到 3.11.0 的行为（不产生任何 `.lock` 文件），代价是放弃跨进程保证。

---

### 花名册写盘（3.6.3）

- **读不懂就不写**：盘上 `storages/agent-roster.json` 读失败（坏 JSON、读权限）时，保存会被拒绝，原文件不动。后果要知道：文件坏成非法 JSON 后插件会一直拒写、自己修不回来——把坏文件改名或手工改回合法 JSON，下一次保存才会恢复。
- **行数变少就不写**：盘上行数多于本进程已知行数时跳过保存（本进程落后，让更新的行活下来）。3.9.2 起这条只是兜底——真正的保护是下面那条「写前合并」。
- **写前先读回来合并（3.9.2）**：保存前重新读盘，按 `sessionId` 合并。本进程这次真正改过的字段（字段级 dirty）赢，其余字段以盘上为准，盘上为空串/0 时仍用内存值；盘上有本进程不知道的行就采纳，不删。这样两个共享同一个 `DSH_HOME` 的宿主进程不会互相抹掉对方的行和字段——「行数一样但内容不同」的丢失也是靠这条挡住的。
- **写前先备份**：上一份留在 `<file>.<时间戳>.bak`。
- **写完读回来比一次**：比的是「解析后重新序列化的等价文本」，不是原始字节——不同键序/空白写出同样的值也算相等。不一致时写 `did not read back as written (sha X != Y)` 并把保存报成失败。
- **`persistNow()` 说真话**：两个文件都写成并读回一致才 `true`；`mps_set_info` 回执里的 `persisted` 就是它，落盘未确认时 note 会明说。
- **这一版不阻止覆盖**：它只让覆盖变得可见、可回滚（`.bak` + 回读比对 + 回执）。「行数不变但值被换掉」曾会发生，3.9.2 的写前合并把这类丢失挡住了（未 touch 的字段以盘上为准）；按上次读写的 sha 做乐观并发仍未做。
- **内容没变就不写（3.20.9）**：保存前把合并后的表序列化出来，和**此刻盘上的字节**逐字节比；相等就既不写、也不轮转 .bak、不动 mtime，只把这次判定的 dirty 清掉并给 osterSavesSkipped 加一。比的是「盘上已经等于我要写的东西」，不是「我要写的东西没变」，所以它必须再读一遍盘（合并用的那次读是更早的快照）。mps_info 里能看到这个计数。

---

### 列表里的「忙」是怎么问出来的（0.5.0）

`mps_list` 的 `busy` 只能问宿主，而问一次是有代价的：`resolveAgent()` 在冷会话上不只是读标志，它会**把整本账本从盘上恢复**。0.5.0 之前一次 `listSessions({limit: 50})` 在 163 行的真实花名册上要问 **648 次**（全表两遍，每遍每行问 `resolveAgent` 再问 activity 瀑布），峰值 **162 个并发**，这就是「四路互发 4 秒变 96 秒」里最大的一块。

现在四条规矩：

- **一行只问一次**（`:5075`）。原来对可见行又问了一遍，那第二遍整个删掉；`mps_memo`、画树、任务视图都读同一份答案。
- **并发有上限**（`LIST_QUESTION_CONCURRENCY = 4`）。`listSessions` 原来用裸 `Promise.all` 把整页同时打出去，现在和 `list()` 一样走 `mapLimit`。163 行实测：648 次 → **326 次**，峰值 162 → **4**。
- **没有 attach 的会话不问**（`:1257`）。一轮只跑在 Agent 实例里，没有实例就不可能在跑；`#liveSession()` 早就把这个 store 当作「已 attach 的会话」清单，现在两处一致。冷会话因此完全不碰盘。
- **问不到就说问不到**。答案三态：`true` / `false` / `null`（1.5 s 内宿主没答，或者答了错误）。`null` 不再回落成行快照里的 `running`——那正是「超时把旧快照当实时值」这个谎。行上多两个字段：`busyStale: true` 表示「这个 `busy:false` 不是事实」，`subs.unknown` 数出有多少下属是这种状态；输出里 `activityScope: "all"`（问的是全部行，不是当前页）与 `busyUnknown` 一起说清口径。

**破坏性操作按「忙」处理 unknown**：`mps_set_preset` 换预设、`mps_remove` 删子会话、`just_ask` 选替身，判据都是 `!== false`，并在回执里写明「无法确认是否在跑（宿主 1.5 s 内没有答复）：按在跑处理，未写入任何字节」。少删一次是便宜的事，删一个正在跑的会话不是。

> 宿主 API 是 `resolveAgent(sessionId)`，**没有 AbortSignal**：超时只是不再等，问题本身撤不回来，仍排在宿主队列里。这一点写在这里，是因为它决定了「限流」只能限我们自己同时问几个，不能取消已经问出去的。

---

### 问宿主这件事，五个工具有了第二次收敛（3.20.2）

0.5.0 治的是 `mps_list`。把同一套标准（一行只问一次、并发有上限、问不到就说问不到、不许长时间占住事件循环）套到全族之后，又收掉了五处：

- **`mps_find` 不再占住事件循环**。原来整批账本在一个同步循环里 `readFileSync` + `zstdDecompressSync`（`lib/chief/message-index.js:186-235`），20 s 的总预算意味着最坏一次检索能把宿主主线程按住 20 s。现在读文件走 `fs.promises.readFile`（可带 `signal`），每本之间 `await` 一次 `setImmediate`，单本内部仍同步解压——最长阻塞从「20 秒」降到「单本解压时长」，中途被信号取消时 `stopReason: "aborted"`，不再读下一本。
- **写工具不再问「在跑吗」**。`mps_memo`、`mps_set_preset`、`mps_set_info`、`mps_temp`、`mps_remove` 要的是一行名册，不是谁在跑；它们现在走 `listSessions({ skipBusy: true })`，行上的 `busy: false` 配 `busyStale: true` 表示「没人问过」，列表永不走这条。163 行实测：**326 次问询 → 1 次**（只剩那次列表本身）。`mps_memo`、`mps_set_info` 还去掉了二次 `resolveTarget`——先在同一份行里按 id 找，找不到才解析，于是 **326+1 → 1**。
- **`mps_send` 不再为一行名册拉全表**。投递时目标行本来就在手里，`#rosterMeta` 直接用它；每条消息省一次列表，163 行口径 **2 次列表 → 1 次**。
- **单目标工具报当场答案**。`mps_read` 的 `running`/`agentAvailable` 与 `mps_send` 非 dry-run 的回执改用 `#targetRunning` 的三态：拿到答案就报答案，拿不到就报行快照并附 `runningStale: true` / `targetRunningStale: true`。行上的 `running` 是名册快照，一轮结束后会被留旧——这正是「把快照当实时」的那个谎。

**红线：列表类一律不跟。** `mps_list`、画树、任务视图是 O(n) 的地方，给它们加「当场问一次」就是把 P1 请回来；只有本来就只针对一个会话的工具才做当场核对。

### 冷路径的写后自证，从「再走一遍全帧」改成「钉住前缀 + 只看尾帧」（3.20.3）

`mps_set_preset` 的冷路径（目标不在活运行时，直接往账本里追加一帧）原来要扫三遍全帧：写前一遍、`appendPresetFrame` 内部自证一遍、写后复核一遍。写后那遍是「再解压、再解析整本账本」，在 22 MB / 168 帧 / 168 001 条事件的账本上要 **545 ms**。

现在写后那遍换成 `verifyAppend()`：整文件照读（不读就不知道“我没写的那部分”有没有被动过），但只做三件事——核对总长 = 写前长度 + 追加长度、用写前扫描时算好的 **sha256 钉住前缀**、解压并解析**追加的那一帧**。

| | 改前 | 改后 |
|---|---|---|
| 全帧扫描次数 | 3 | 2 |
| 写后复核耗时（22 MB） | 545.3 ms | **26.0 ms** |
| 冷路径总耗时（22 MB） | 1 772.5 ms | **1 075.3 ms** |

**覆盖范围是变宽了，不是变窄了**，这一点是实测出来的：在中间帧里翻一个字节，只要解压出来仍是合法 JSON、`seq` 仍连续，**全帧扫描会静默通过**（帧校验只看解出来的文本）；前缀摘要不会。测试里专门搜出这种「走过全帧、过不了摘要」的偏移量来证明（`test/chief/ledger-append-verify.test.mjs` 第 2 条）。

覆盖不了的只有两种，都有明确归属：①写前就已经坏了的，由写前那次全帧扫描拒绝（它仍然是全量的）；②写前扫描与追加之间有人改了正文——那是跨进程锁的窗口，不归这个校验管。

失败注入也在测试里：追加写到一半抛 `ENOSPC` → 文件留下半帧 → 下一次全帧扫描拒绝；写到一半进程被杀 → 长度对不上 → `verifyAppend` 拒绝。

### 备份落在哪：两档，没有第三档（3.20.6）

删一个子智能体之前，得先有回滚点。落点按这个顺序定：

1. `$DSH_MERU_BACKUP_ROOT`（**必须是绝对路径**；相对路径按「没设」处理并进 `tried` 说明原因——见下）
2. `<DSH_HOME>/dsh-zhou/backup`
3. 都不在 → 拒绝，`E_BACKUP_ROOT_UNKNOWN`，报 `tried` 列表，一个字节都不动

**相对路径为什么不算数**（3.20.7）：`resolve('backups')` 会跟着**启动宿主的那个进程的 cwd** 漂。我们刚用一整版把「备份跟着 cwd 走」这个洞堵上，如果 env 里写个相对路径还能借 cwd 定下落点，洞就从后门回来了——而且更难查，因为回执里会显示成一个看上去完全正常的绝对路径。宿主 cwd 取决于谁启动它，这与「可复现」正好相反。所以只认 `isAbsolute`，不认别的。

**没有第三档是有意的**。历史版本把备份写在 `%USERPROFILE%\Meru\WorkSpace\Seek\Plugins\cangku\backup`——那是旧工作区布局的路径，不是这台机器上「备份该在的地方」。它今天恰好存在，不代表三年后还在；静默往回写，等于把回滚点放到没人会去找的地方。`cwd` 同样不是落点：一次删除的回滚点不该取决于当时在哪个目录。

**旧的 573.8 MB 不迁移、不删**（2026-12-04 实测：119 个 `*_subagent-purge` 目录 / 600 文件，父账本副本合计 509.6 MB，单本最大 14.38 MB）。它们该留着的理由不是「备份有用」，而是那 119 个目录里有**被移走的子会话目录的唯一副本**：`mps_remove` 把子会话目录搬进备份、把 `workspace.json` 与投影缓存里的引用清掉，搬走的那一份就是全系统最后一份。

所以将来的清理**不能按目录名和时间删**，判据必须来自目录内容：`SHA256SUMS.txt` 与 `REPORT.txt` 说明这次删除核实到了哪一步（哪些字节核过、哪些引用清过），只有「已核实完成」的备份才可以丢，「失败留下的回滚点」必须留。这条写进了 `mps_remove` 的帮助文本，也在 CHANGELOG 里留了位置。

---

### 一条消息到对方手里要经过什么（3.9.3）

`mps_send` 现在只有这些参数：`to`、`message`、`kind`、`just_ask`、`wait_seconds`、`on_timeout`、`max_hops`、`task_id`、`new_thread`、`closing`、`thread`、`reply_to`、`dry_run`。3.9.3 删掉了 `force`、`payload`、`attachments`、`write_scopes` 四个（扫过 412 次真实调用，一个都没用过）；老账本里带 `--- payload ---` 段的消息**仍能正常读**，只是新消息不能再带。`force` 那条内部 hop 预算放宽路径留着，但没有入口能传它。

**目标在跑一轮时**（`sendInterrupt` 默认开），核心只按一个顺序做一件事：快照这次要替换掉的未读通知 → 取消目标当前这一轮 → 等它停稳 → 追加一条消息，让它下轮先读这一条 → **最后才把已经随批投出去的原件从收件箱删掉**。中间没有「先投后打断」，也不会有一份副本在收件箱里等第二次投递。

**删源在交批之后（3.20.14）**：这个顺序是被一次丢消息逼出来的。账本里能查到：`remove()` 先把通知从收件箱删掉，`followup()` 才带着它的正文出发，而 `whenIdle()` 在回合**还在收尾**时就返回了（那次投递里 `remove` 与 `turn/end` 相隔 19 ms），于是 followup 落进已经开始拆的回合、被丢掉——通知只剩一条 splice 记录，从没变成 `user/message`。现在的判据是「任何时刻这条正文至少在一个地方」：

- 批没被接受，就一个源都不删；`followup()` 抛错时通知原样留在收件箱，新消息排在它后面（`headReason: "followup-failed"`）。
- 批被接受、但某个源已经被新回合取走（`remove()` 没返回 `true`），回执写 `duplicate: true` 与 `duplicated: [...]`——重复是允许的（读两遍），消失不允许。
- 同一份正文在一批里只印一段（按 busMessageId 去重），即使收件箱里确实有两份。

**回合边界不打断（3.20.14）**：目标这一轮 `turn/start` 之后**一个 `step/end` 都还没有**、收件箱里也没有已被取用的条目时，取消它没有 step 可停、收尾已经在跑，打断只是白烧一轮——而这正是 followup 会被抹掉的瞬间。这种投递改成直接 `followup`，回执 `deliveredAtHeadReason: "turn-boundary"`、`interrupted: false`，**不算一次打断**。`mps_info` 把两种情形分开计数：`interruptTurns`（真取消了几轮）与 `boundarySkips`（几次因为边界改成了排队）。判据刻意窄：有 `step/end` 就照旧打断，有 claimed 条目也照旧打断（半读的指令必须随批补全）。

**回执里的 `deliveredAtHead`** 说明这条消息是不是真的抢到了下一轮的开头；不是时 `deliveredAtHeadReason` 给出八种原因之一：`interrupts-off`（部署关了打断）、`cooldown`（冷却中）、`ping-pong`（两个会话互相打断太频繁）、`pre-cancel`（取消前就放弃了）、`turn-boundary`（回合边界，不打断只排队）、`followup-failed`（交批失败，已退回收件箱）、`duplicate`（同一条消息已经在收件箱里）、`lost`（取消后投递失败，`failed` / `lost` 列出要重发的 id）。

**问一个正在忙的会话（3.10.0 的 `just_ask`，3.18.0 起替身是 `temp`）**：目标在跑一轮时，`just_ask: true` 不去碰它——核心在**目标的工作目录**里 blank 新建一个 `temp` 替身会话，并在**首条消息之前**往它的账本写一条 `sandbox/mode = read-only` 事件，再把三样东西当成首条消息投进去：目标的交接单（`buildHandoffArtifact` 的产出，说明它在做什么、做到哪）、你的原话、以及「只回答这一条，别做别的」的约束和回信地址（`mps_send({ to: 你, kind: 'conclusion', closing: true })`）。

> **3.18.0 之前只读靠"不给工具"**（独立的 `temp-read` 预设，不挂写工具与命令工具）。现在只读靠**沙箱锁**：`session.append('sandbox/mode', { mode: 'read-only' })`，与内核自己的 `setSandboxMode()` 是同一个机制，执行侧由 `sandboxPolicy.resolve()` 按最后一条事件取模。锁只写替身自己那一个会话，其它 `temp` 会话不受影响；锁写在首条消息之前，否则第一轮已经按旧模式排好了。`standInReadOnly: false` 关掉它，替身就拿 `temp` 的默认权限。

锁写不进去（会话对象没有 `append()`、或 `append` 抛错）时**只 warn 一次**，回执 `note` 追加 `read-only lock: skipped (原因)`，消息照常投递——一个能写的替身仍然比一个没人回答的问题好。目标那一刻不被打断、也不进收件箱，回执里 `standIn: { sessionId, target }` 指明是谁在替它答。目标空闲时 `just_ask` 就是一次普通投递，不会多建会话；`allowSpawn` 关掉的部署退回「直接投给忙目标」并在 `note` 里说明。`just_ask` 与 `wait_seconds` 互斥，同传报 `E_SEND_ARGS`。

**限速**：同一个目标每 `sendCooldownSeconds`（默认 10 秒）最多一次打断；每 `sendInterruptsPerMinute`（默认 3）次/分钟；两个会话之间 `sendPingPongPerMinute`（默认 2）次/分钟。

**问宿主要答案有闸**：`hostCallTimeoutMs`（默认 5000 ms）超时后拒绝并抛 `E_TARGET_UNREACHABLE`，目标未被修改，重试安全但多耗一跳（hop 已经记下、长消息可能已经 spool，所以不写「什么都没送」）；投递后的 flush 超时只写一条警告。

**等待窗口**：`wait_seconds` 省略时用部署的 `sendWaitSeconds`；`0` 就是立刻发；超时怎么办由 `on_timeout` 决定（省略则看 `sendAfterWait`）——`refuse`（默认）报 `E_TARGET_BUSY` 且零写入、`retryable: true`，`interrupt` 就当场打断并投递。`sendWaitBypassCount`（默认 3）条未读积压时不等，直接打断并整批合并，回执 `waitSkipped: "backlog"`；`interruptOnSleep` 开着时，目标卡在 sleep 类工具调用里同样跳过等待，回执 `waitSkipped: "sleeping"`。**默认值变了**：3.10.0 起 `sendWaitSeconds` 默认 **30 秒**（3.7.0–3.9.x 是 0）。以前「忙就立刻打断」，现在「先等 30 秒，等不到报 `E_TARGET_BUSY` 且零写入」；要旧行为就显式写 `sendWaitSeconds: 0` 或在调用里传 `wait_seconds: 0`。

## 九、收尾

- 台账要关：做完了 `done`，不做了 `dropped`，别留僵尸任务。
- 报告落 `ledger\`，给一句能扫的标题 + 关键数字（改了什么、测得多少、证据在哪）。
- 交付前问自己一句：**用户最初那句话，要的是什么？** 答不上来就是跑偏了——交付前发现，比交付后返工便宜。

### 装了新版之后，为什么「工具不见了」

工具清单来自**预设在挂载那一刻**的插件组合（`agentPresets.composedPreset(ctx)` → `generationFor(ctx).mount.presetId`，挂载发生在 `mountPreset(...)` 之后、随 Host 进程存活）。所以：

- 新版本里**新加的工具**，不会进入已经挂载好的旧组合 —— 老会话保持它挂载时的清单；
- **必须完全退出应用再启动**（Ctrl+R / 页面 reload 都不够，那只换浏览器半边）；
- 重启后**新开或重新打开**的会话才拿到新清单。门控（`coordinatorOnly` 等）读的是「你挂载的是哪个预设」，不是「你是哪个预设」，所以门控本身不会因新旧而误判。

2026-11-28 的历史证据（当时还有 `chief` 预设，3.0.0 已删）：同一个包里，老 `chief` 会话看不到 `mps_set_preset`/`mps_remove`，隔离宿主里 19:52 新建的 `chief` 会话四个工具全有（原文「有 有 有 有」）。


---

## 十、给自己写技能

包里不带任何起步技能（3.19.0 起）：原先随包的那份手册已移为仓库里的 `docs/lead-init.md`（第一次接手机器时怎么给各职位建自己的 soul、怎么收工具面）。其余技能是这台机器上的东西，由你自己按需写、自己维护。

### 工具面要定期收整（主脑卡协调审计职位做）

工具面 = 一个会话不开任何按需组时直接看得见的工具，由工具面配置（`tool-manager.json` 的 `disabled` + `groups`）决定；没列进去的 = 常驻。装了新插件它会悄悄变肥，而真正每轮都用的那几个可能藏在按需组里。**建议每两周一次**，流程与坑在下面这几步里，这里只说分工——**角色现在由「职位（positions）」承担，与预设无关**（六官预设已在 3.34.7 删除，但六张职位卡的 id 还是 `wisteria` / `mutabilis` / `orchid` / `hydrangea` / `begonia` / `prunus`）：

- **主脑卡（`wisteria` 职位卡）**：定节奏、发体检、点头。不要自己改 `tool-manager.json`。
- **审计职位（`begonia` 职位卡）**：发问卷（固定格式：`常驻没用=…；按需常用=…；缺=…；备注=一句话`）、收回复、只对「同一职位下两票以上」的结论动手、跑策略校验、**先把备份路径 + sha256 + 草案给主脑看再写**、记账本。
- **各常驻会话**：只回那段文本，不改文件。
- 三条铁律：`disabled` 一个字不改（禁用 ≠ 按需）；组的 `patterns` 不得撞 `disabled`（别用 `univer_*` 通配，展开成确切名单）；「缺」这一栏只记不造，造工具另开任务。
- 生效要重载或重启（`ToolManagerConfigStore` 只在构造时读一次文件），合并到下一次重启窗口。

### 什么时候该写

一类活你已经做过两三次、每次都要重新想一遍流程的时候。
一次性的事写进记忆或报告就行，别造技能。

### 写在哪、叫什么

- 位置：本 profile 的全局技能根，通常是 `$DSH_HOME/skills/<name>/SKILL.md`
  （Windows 上 `C:\Users\<你>\.dsh\skills\`）。如果这台机器已经把技能根挪到别处（例如团队共享目录），就写在那边。
- 名字：**kebab-case**，`prunus-soul`、`notion-ops`。带下划线会被判定 `invalid skill name` 直接丢掉，不报错。
- 大小：单个 `SKILL.md` **不超过 8,192 字符**（是字符，不是字节），超了会被截断，等于白写。
- `description`：只写"什么时候该读我"。模型只看得到这一行，写清楚触发条件，别写故事。

### 模板

```markdown
---
name: <kebab-case-名字>
description: <一句话：什么情况下该读这份文件>
---

# <这份纪律的名字>

## 我是谁
<两三句：这个角色负责什么、不负责什么。写给模型看，不写给用户看。>

## 做事流程
1. <先看什么、先问什么>
2. <怎么动手>
3. <怎么交付>

## 验收标准
- <判据要能失败：写"如果 X 成立就说明没做到">
- <证据在哪：文件路径、命令输出、截图>

## 自更新（用完就记）
做完一件实事之后回来改这份文件，只改一处：把这次踩到的坑加进"教训"，或把有效的做法升级成流程里的一步。
不写日记，写纪律。

## 教训
<!-- append-only：每条一行，日期开头，最多 20 条；超过就把最老的合并进流程。 -->
- YYYY-MM-DD <一句话>
```

### 两条硬规矩

1. **别把技能建在插件目录里**：插件升级会覆盖，你会丢。技能建在技能根，插件里只放这一份手册。
2. **给自己写，不要抄别人**。别人的纪律是照着别人的活长的，抄过来大多不适用；读别人的可以，写的时候按自己踩过的坑写。

### 给维护者

`node --check` **只查语法，不查标识符是否声明**：`CELL` 写成没定义的常量照样 exit 0，跑起来才在浏览器里抛 `ReferenceError`，宿主随即把整个槽判 `slot.crashed` 并把那块界面摘掉（1.1.22 的真实事故，见 `test\heatmap-identifiers.test.mjs`）。改 `client.js` 之后必须：`node --check` + 全量测试 + 真机 reload，三步缺一不可。

**硬规矩：`apply()` 必须返回 `undefined`。** cordis 把 `apply()` 的返回值当成 effect 回调；返回任何非 void、非 disposable 的东西，整条 client 半边就静默不激活——界面看不出错，桌面日志只有一行 `dsh-zhou: failed: TypeError: Invalid effect` 加 `web boot: warning: 1 entry did not activate`。1.7.2 用量热力图与左下角今日 token 一起消失，就是 `apply()` 末尾误留了一行 `return module.exports`。所以**凡 client 半边都要有一条真激活测试**：在 vm 沙箱里真跑工厂、真调 `apply(ctx)`，断言返回 `undefined` 且该注入的界面元素真的进了 DOM。范例见 `test/client-activation.test.mjs`，照它写。


### 升级不迁移

Configuration is not migrated between versions: a key that changed name is simply gone. Runtime data (`mainbrain.json`, `state.json`, `agent-roster.json`) is kept as-is and only created when missing.

判据是「这件事是不是白干」：为旧键写别名、写迁移脚本、写 deprecated 警告，都是白干，不做。数据文件刻意不每次覆盖——「不存在才创建、存在就沿用」比「覆盖 + 备份 + 冲突处理」省事。

### 3.2.3 升级要核的两件

- **`levelOf` 的档位变了。** 3.1.0 只给主脑本人 0，它的下属落进「其余一切」（`rootLevel + 祖代数`，直属读 4）；3.2.3 让主脑的子树从 0 起算（直属 1、孙 2…）。**按 `level` 做判断的脚本要重新核一遍**——凡是「level 大于某个数才算管理层」「level 相等就是同级」这类比较，全部按新刻度重算，别沿用旧数字。
- **窄模式（`listVisibility: "hierarchy"`）下，主脑下属可见的上方从 3、4 两档缩到 0、1 两档**：只看得到主脑和直接上级那一档，别的树只留下根。默认 `all` 模式不受影响。

## 十一、发布（npm）

**发布是开发队的活，不用等 lead 点头。** 用户定的规矩：做完顺手发。

- 令牌：`C:\Meru\Shared\notes\凭据-全部令牌.md` 的「表三 npm」（账号 `merusu`，用较新那一枚）。明文不进仓库、不进报告、不进包内、不回显终端。
- 工具：`C:\Meru\Shared\scripts\publish-preset.ps1`，支持 `-DryRun` 预演与 `-TmpDir` 指定临时目录。它自带 `whoami` 校验、pack 后算 sha256+sha512、检查 tarball 无 `test/`、发布后回拉 registry 比 integrity。
- 门槛（少一条别发）：版本号真升；`CHANGELOG.md` 有条目；tarball 内无 `test/`、无凭据、无探针残留、**不许出现 `skills/`**（3.19.0 起技能根只保留 DSH 官方那一份；`tools/precheck-publish.mjs` 会把 `package/skills/` 任何条目判违规）；报告写清字节数、条目数、sha256、shasum。
- 发布后：回拉 registry 校验 `dist.integrity` 与 `dist.shasum` 与本地一致，把结果贴进报告。失败不许换版本号重发掩盖——先报卡在哪。
- 留档：仓库 `dist/` 只放当前版本的 tgz（**注意 `.gitignore:17-18` 仍然忽略 `/*.tgz` 与 `dist/*.tgz`——新包不会自动进 git，要 `git add -f` 显式加**；历史上已经跟踪的那些 tgz 不受 ignore 影响，仍在库里），其余历史版本一律放 `C:\Meru\WorkSpace\DeveloperPrunus\Plugins\dist\`——仓库不背 500 KB × N 的历史包，留档目录才是全套。
- 装机（写进 profile 的 `node_modules`）归 lead：装机与回滚要绑在知道全部写面的人手上。要装就先备份并贴出备份路径。

**别手搓 `.npmrc`。** 一次错误的 `-replace` 能把整份凭据文件写成 0 字节；用脚本，脚本有尺寸守卫。

**用法文档在 `docs/`，不在包里。** 3.19.0 起这个包不随包发 `skills/`——手册类内容（例如 `docs/lead-init.md`：主脑接手新机器时怎么建 soul 纪律、怎么收工具面）以普通 Markdown 放在仓库 `docs/` 下，进 git、不进 tarball。装好之后想看，去 GitHub 上读同一份。

## 十二、装完怎么自检

装完（或怀疑目录被动过）先跑一次 `tools/preset-healthcheck.mjs`。它**只读**，不改任何文件，回答三件事：装了哪些文件、发布包里有哪些文件、差在哪；`lib / view / usage / locale` 四个关键目录能不能打开、是不是空的；实装版本号与目标版本号是否一致。

```powershell
# 用实装 package.json 的版本，从 registry 取包比对
node tools/preset-healthcheck.mjs

# 用仓库里刚打出来的 tgz（离线，不联网）
node tools/preset-healthcheck.mjs --tgz dist/dsh-zhou-3.10.0.tgz

# 换个安装目录 / 指定对比版本 / 机器可读
node tools/preset-healthcheck.mjs --dir C:\Users\DELL\.dsh\profiles\desktop\node_modules\dsh-zhou --version 3.10.0
node tools/preset-healthcheck.mjs --json
```

**退出码**：

| 码 | 含义 |
|---|---|
| `0` | 齐的：文件一致、关键目录可读且非空、版本一致 |
| `1` | 有缺失 / 有墓碑（目录打不开）/ 关键目录为空 / 版本不一致 |
| `2` | 脚本自己出错（参数不认识、目录不存在、取不到包） |

`--json` 输出同一条结论的机器可读版本（`ok`、`missing`、`extra`、`unreadableDirs`、`keyDirs`、`versionMismatch` 等字段），给别的脚本消费用。

**为什么要有它**：2026-11-27 与 2026-12-02 两次事故都是「宿主运行中对 desktop profile 跑 `pnpm add` / `dsh plugin add`」——pnpm 重链 `node_modules` 时把正在被宿主使用的包目录削掉（一次是 `skills\` 变成 delete-pending 墓碑，一次是 `view\ / usage\ / skills\` 被删空）。**别对运行中的 profile 跑 pnpm add**；真要补文件，用发布包，别用 pnpm。

---

## 十三、语音（3.21.0）

语音有三条路进来：`mps_speak`（工具，任何会话都能调）、每条回答下方的播放键（点一次读全文）、自动朗读（只对「热」的会话）。播放键要读的正文由宿主按消息 id 从会话账本里取（`GET /meru-speak/message`），不读浏览器里的聊天快照。

它们**不是一套队列，是两份状态**，分开是要紧的：

- **宿主邮箱**（`lib/chief/speech-runtime.js`）：只放 `mps_speak` 排进来的句子。浏览器每 700 ms 用 `GET /meru-speak/pending` 取一条，播完用 `POST /meru-speak/report` 回报「读完了 / 被打断 / 失败」。`mps_speak(wait:true)` 等的就是这份回执。宿主侧的 `/meru-speak/*` 一共**十条**路由：`config`、`synthesize`、`pending`、`report`、`mute`、`message`、`hot`、`new`、`owner`、`summary`（实现见 `speak-host.js`）。浏览器轮询**只在语音开关打开时运行**——关着时一个定时器都不起，不是空转 700 ms 再发现没开。
- **浏览器队列**（`client.js`）：播放键和自动朗读直接进这里，按优先级插队。上限是 `queueLimit`（默认 3），满了先丢最早的一条自动朗读；一条自动朗读都找不到就不丢——队列可能暂时超过上限，因为手点的播放键永远不丢也不拒。没人取的句子超过 `autoExpireSeconds`（默认 90 秒）在出队时作废。

一句话：宿主那边是「谁让我说」，浏览器这边是「这个页面上还要说什么」。

### 先用人话总结，再念（3.22.0）

播放键和自动朗读不再逐字念原文。点下去先发**一次**模型请求，让模型把这条消息改写成能直接念出来的白话，再按句合成、按句播放：第一句合成完就开始出声，不等整段总结写完。

- 模型用的是宿主自己的默认模型（`agentDefaultModel.currentSelection()` 选中的 provider/model，走宿主 `llm` 服务），**不引入第二个 key**，也不改 `speak-host` 的 `inject`。
- 总结是**流**：`POST /meru-speak/summary` 回 SSE，先一帧 `{mode}`，然后每句一帧 `{sentence}`，最后 `{done,sentences,chars,truncated,ms,provider,model}`；中途失败回 `{error,code,ms,mode}`。
- 字数限制**写在指令里**：prompt 是「用人话用 `{maxChars}` 字以内总结以下内容，只输出要念的那段话：不要客套、不要 markdown、不要列点、不要重复原文的格式符号。」，默认 `{maxChars}` 是 **120**。同一个数字也是本地硬截断（先找句读，再找逗号，最后硬切），所以模型不听话也不会念超。
- `fish` 音色没有流式通道，`mode` 会是 `buffered`：整段总结合成完一次播放，diag 里能看到这个字。
- 模型不可用、报错、返回空，或第一句就合成失败：**回退朗读原文**，按钮不会变成死键；diag 写 `speech-summary-failed {code,ms,mode}`，成功则写 `speech-summary {chars,sentences,ms,provider,model,mode}`。
- 总结稿进浏览器缓存时带 `~summary` 后缀，不会和原文那段的缓存撞车。

`speech.json` 里对应的是新的 `summary` 段（`enabled`、`prompt`、`maxChars`），缺这一段就用默认值——老配置不用改，读写都不动你的文件。`mps_speak` 的 300 码点上限与这条链无关，没变。

### 配置在 `speech.json`，不在 `cordis.patch.yml`

`<DSH_HOME>/dsh-zhou/speech.json`。第一次用到时按默认值写出来，之后手改它就生效——**宿主一侧不需要重启**，因为每次朗读前都重读一次。浏览器那一侧只在打开语音开关（或刷新页面）时取一次，所以 `autoPlay`/`hotCount`/`hotMinutes`/`interrupt*`/`queueLimit`/`autoExpireSeconds`/`maxChars`/`summary.*` 的改动要重开开关或刷新页面才生效（`mps_speak`、播放键、邮箱这些宿主侧行为不受影响）。坏值不会让宿主起不来：单个键回退默认并 warn 一次，整个文件坏掉则回退成默认配置，并用 `E_SPEAK_CONFIG` 明确拒绝这次朗读（不是静默用默认值读）。

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 总开关；关着时 `mps_speak` 回 `E_SPEAK_DISABLED` |
| `apiKey` | `""` | 只在这里；日志、回执、`GET /meru-speak/config` 都不回它（后者只回 `hasKey`） |
| `voice` / `format` | `冰糖` / `mp3` | 单次调用可用 `voice` 覆盖 |
| `autoPlay` | `true` | 自动朗读（仍需会话是热的、且没被静音） |
| `hotCount` / `hotMinutes` | `7` / `30` | 热度的两个条件 |
| `mutedSessions` | `[]` | `…` 菜单里的静音开关写这里 |
| `maxChars` | `300` | 上限就是 300 码点，不截断（见下） |
| `queueLimit` | `3` | 队列满时先丢最早的一条自动朗读；没有可丢的允许暂时超出（手点的不丢也不拒） |
| `interruptWindowMs` / `interruptSilenceDb` / `fallbackFadeMs` | `2000` / `-45` / `200` | 打断的判据（见下） |
| `provider` / `baseURL` / `model` | `xiaomi` / `https://api.xiaomimimo.com/v1` / `mimo-v2.5-tts` | 只有 `xiaomi` 一种，别的值回退默认 |
| `waitSeconds` | `120` | `mps_speak(wait:true)` 最多等多久回执 |
| `autoExpireSeconds` | `90` | 浏览器队列里一条没人取的句子多久作废 |

`speech.json` 里有密钥，所以**不进 R2 备份**。清单在 `lib/chief/backup-exclusions.js`（`BACKUP_EXCLUSIONS` 与 `isBackupExcluded(home, absPath)`），路径从 `lib/chief/speech.js` 的 `SPEECH_CONFIG_RELATIVE` 取，不另写一份。这份清单供 R2 备份工具读取——那个工具不在本仓库，本仓库内也没有任何代码会复制 `speech.json`。

### 上限按码点，不截断

300（或 `maxChars` 设得更小）是**码点数**，不是 UTF-16 长度：`𠮷` 算一个字，`'𠮷'.repeat(300)` 的 `.length` 是 600 但合法。超了就 `E_SPEAK_TOO_LONG` 并报出真实数字——工具从不替你切一半去读，因为读到一半的句子比没读更糟。

### 打断不硬切

高优先级的朗读要抢麦之前，先看两件事：

- **同一优先级不许抢**（`canInterrupt` 用 `<` 不是 `<=`），所以两条自动朗读不会互相掐。
- **只在静音谷里切**：2 秒窗口内取最近 3 个采样，全部低于 `-45 dBFS` 才 `cut`；窗口到期还没等到谷，就 `fade`（`fallbackFadeMs` 毫秒淡出）后接上。**绝不在一句话中间硬切**——那是能听出来的。分析器**每个片段重建**（旧的先 `disconnect()`），不绑死在第一个 `<audio>` 上：绑死会让第二个片段取不到采样，首个静音窗口就误判成 `cut`。

优先级：`urgent=1`（`mps_speak(urgent:true)`）< 普通朗读 `2` < 播放键 `2.5` < 自动朗读 `3`。数字越小越重要。

### 哪些会话会被自动朗读

只认**真人**：最近 `hotCount` 条 `user/message` 里有人发的、且最新一条真人消息在 `hotMinutes` 之内。这个判据由**宿主读账本**给出（`GET /meru-speak/hot`，实现见 `lib/chief/transcript.js`）：真人 = 那条 `user/message` 的 `data.source.kind === "user"`；另一个 agent（`agent-message`）、时钟、任务卡投递都不算人来过——否则两条会话互发就会互相朗读，像个坏掉的回声。静音开关只关自动朗读，手动点播放键照样能读。

### 已知边界

- 浏览器单方面决定的「正在播」和宿主队列是两份状态：队列里的是「该读什么」，谁在响是浏览器的事。回执只在一句读完之后才回来。
- 队列在内存里，宿主重启就清空；`queueLimit` 之外的排队项不会落盘，也不需要落盘。
- 语音只读**文本**：代码块、链接、Markdown 标记会被 `pickShortReport` 去掉，只留第一句。要给完整内容，自己把正文塞进 `mps_speak`。

---
## 附录：仓库与远端

- 远端 `https://github.com/MeruSu/dsh-zhou.git`（私有）。本地 `master` 跟踪 `origin/main`。
- **这台机器的 schannel 后端拿不到凭据**（`SEC_E_NO_CREDENTIALS`），带 token 也一样；本仓库 `.git/config` 写了 `[http] sslBackend = openssl` 绕开它。别的仓库要各改各的 local config。
- **历史是两段**：本地 72 个提交从 `9e0d10c`（1.1.37 基线）重新起根，与远端旧的 43 个提交无共同祖先。2026-12-03 首推时强推 `main`，旧头 `99cda77` 留在 tag `archive/1.0.20` 上，v1.0.4–v1.0.15 九个旧 tag 原样保留。
- **已知死重，不清理**：历史中 2 个提交曾把 `.npm-cache/` 提进树（93 个 blob，约 17 MB，`.git` 因此约 18.5 MB）。无凭据泄漏、`node_modules` 从未进树。要清需重写全部 SHA 并重打所有 tag，代价大于收益。
- 防复发：`.gitignore` 已含 `.npm-cache/` 与 `node_modules/`；推之前跑一次 `git status --short` 确认无意外。

写文档、打 tag、发版之前，先看 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 十四、职位四档的边界（3.36.1）

四档（常驻 / 常驻组 / 不常用组 / 禁用）靠内核的 `tools.restrict({ allow })` 收窄工具面，
而 `restrict` **只对这个作用域自己注册的工具有效**。结论直接写在这里，免得以后有人以为坏了：

- **能管**：注册在 profile 根的工具 —— 本插件的 `mps_*` / `mst_*`、别的插件（`ego_*`、`jo_*`）、
  MCP 客户端接入的工具。隔离实验实测：`ego_health` 不在 allow 里就报 `unknown tool`。
- **管不了**：用 `agent.ctx.tools.register()` 注册的工具。`preset-standard` 把
  `read` / `write` / `edit` / `apply_patch` / `glob` / `grep` / `pwsh` / `todo_write` 挂进 Agent 作用域，
  内核在 own 层直接返回（`dsh-tools\lib\index.js:639`），任何 allow/deny 都碰不到它们。
  所以**不要把四档当成禁用这些工具的手段**，也不要指望 Host 白名单能保护它们 —— 白名单里已经没有这 8 个名字了。

推论：想让某个工具能被四档管，就必须让它注册在 profile 根，不要在 Agent 的 `ctx.tools` 上注册。

---

## 十五、外部 MCP 桥接（`dsh-zhou/mcp-host`，3.39.0）

把本宿主里的 `mps_*` 协调工具通过 **MCP Streamable HTTP** 暴露给进程外的总控智能体（如本机 Antigravity）或经 Cloudflare Tunnel + OAuth Worker 转接的手机端（Gemini / ChatGPT）。

- **默认关闭、零凭据随包**：没有配置文件、或 `enabled !== true`、或两个令牌都为空时，不监听独立端口，访问宿主 `/mps-mcp` 也直接回 `503 E_MCP_NOT_CONFIGURED`。
- **配置文件**：`<DSH_HOME>/dsh-zhou/mcp.json`（已列入 `backup-exclusions.js`，不进 R2 备份）：

```json
{
  "enabled": true,
  "host": "127.0.0.1",
  "port": 18970,
  "path": "/mcp",
  "localToken": "<高熵密钥-仅供本机总控>",
  "remoteToken": "<高熵密钥-仅供Cloudflare边缘网关>",
  "localCaller": {
    "sessionId": "session-antigravity-chief",
    "title": "Antigravity Chief"
  },
  "remoteCaller": {
    "sessionId": "session-remote-mobile",
    "title": "Mobile Remote"
  },
  "remoteAllowedTools": [
    "mps_list", "mps_read", "mps_find", "mps_task", "mps_info",
    "mps_now", "mps_send", "mps_wait_idle", "mps_pos_list",
    "mps_tool_list", "mps_tool_stats"
  ],
  "remoteAllowedTargets": []
}
```

- **两层权限**：
  - `localToken`：看到并可调用全量 `mps_*` + `mps_wait_idle`。
  - `remoteToken`：只能看到并调用 `remoteAllowedTools` 里的工具（默认封禁 `mps_remove`、`mps_set_preset`、`mps_tool_root`、`mps_set_info` 等改写/破坏类工具）；若 `remoteAllowedTargets` 非空，则 `mps_send` / `mps_wait_idle` 只能投向白名单内的目标。
- **鉴权传参**：支持 `Authorization: Bearer <token>`、`X-MCP-Token: <token>` 或 URL 查询参数 `?token=<token>`。健康探针：`GET /mcp/health`。
- **`mps_wait_idle`**：桥接层附带的等待工具（`{ to, wait_seconds, include_read, limit }`），在服务端轮询 `core.isRunning` 等目标回合落地后一次性带回最新 `mps_read` 结果，免去外部客户端反复发请求轮询。
