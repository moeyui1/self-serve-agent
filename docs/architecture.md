# Self-Serve Agent — 单会话无限持续对话、按会话即角色的自主记忆全能助手架构设计

> **项目定位**：复用 DeepSeek Harness（DSH）作为底层 Agent 能力提供者，以 **DSH 专属 Preset + 插件 Bundle** 的形态，构建一套支持“无限持续对话、自维护长短期记忆与命名工位调度”的全能个人助手系统。
>
> **核心世界观（Session 即角色）**：
> 在我们的系统里，**不存在“话题 session”的概念**。用户在 `self-serve` Preset 下创建的**每一个顶层 Session，就是一个独立且无限存续的“角色”（Character / Companion）**。
> - 用户点一次「新建会话」并选择 `self-serve` Preset，就等于**诞生了一个全新的角色**（例如：你的个人全能助理“小助手”、你的技术导师、你的旅行/生活顾问、甚至任意自定义人设的伙伴）；
> - 之后你与这个角色的所有沟通、跨天跨月跨年的不同话题，都在**这同一个无限 Session 里持续进行**；
> - **每个角色（Session）拥有完全独立的记忆大脑、人格设定、记忆策略与能力配置**，彼此严格隔离，同时全部复用同一套底层记忆引擎、联想召回、后台巩固与工位调度系统。
>
> **目标运行时**：DeepSeek Harness `0.2.2-rc.5+`（Cordis 插件架构，Node 内置 `node:sqlite`）。

---

## 1. 设计目标与核心原则

### 1.1 问题背景
传统 LLM Agent 以 **Session** 为边界切分话题，依赖人工新建会话或在上下文接近溢出时被动执行有损 `/compact`。这种模式与人类自然交流存在三个根本错位：
1. **没有持续的“统一意识流”**：换个话题就得重开会话，历史背景、用户偏好、跨话题关联天然断裂。
2. **过程噪音污染主上下文**：查几十个文件、跑命令、抓长网页的中间工具输出堆积在主对话里，稀释注意力并快速撑爆窗口。
3. **被动压缩导致复利失真**：传统 compaction 反复把旧摘要压成新摘要，几轮之后早期事实、决策依据和精确细节逐渐漂移丢失。

反观人类日常交流：我们不是按“话题”新建聊天窗口，而是**按“人（角色）”维持长期、无限的单一对话流**——你可以找同事聊完项目 A 再聊周末聚餐，也可以找另一个朋友聊完全不同的事；每个人脑子里都有**属于他自己的长短期记忆、性格与分工边界**。

### 1.2 核心设计决策（已对齐）
1. **效果优先，暂不计成本**：不受 KV Cache 前缀命中率与辅助 LLM 调用次数的约束。允许每轮用户输入前进行多阶段联想召回与精排，允许动态装配精准的工作记忆视图，追求最高认知连贯性与记忆准确度。
2. **交付形态 — 一套共享 Preset，Session 即角色**：
   - 项目打包为标准 DSH Bundle（`@local/dsh-self-serve-agent`），向当前 DSH Profile 注册一对固定 Preset：
     - **`self-serve`**（角色主意识流 Preset —— 用户选择它新建的**每一个顶层 Session 就是一个独立角色**）；
     - **`self-serve-worker`**（角色专属工位 Preset —— 由某个角色按需派生的持久化子会话，自动继承并只读绑定所属父角色的记忆空间与配置）。
   - **主会话保留轻量级能力**（读小文件/图片、联网搜索抓取、设提醒、提问），重型/多步/跨目录执行交给命名工位。
3. **角色隔离与能力复用**：
   - 每个角色以 DSH 顶层 `sessionId` 作为稳定不可变的主键（`characterId = rootSessionId`）；
   - 每个角色在本地磁盘 `./memory/<characterId>/` 拥有完全独立的 `character.yaml`（人设、记忆策略、工具开关、模型偏好）与独立记忆库（Markdown + SQLite）；
   - 不同角色之间记忆、配置、工位池完全隔离，全部共享同一套底层系统引擎。
4. **存储方案**：**Markdown（带 YAML Frontmatter）为人类可读/可编辑的唯一真源（Source of Truth）+ SQLite（FTS5 + 元数据 + 轻量关系图）为可随时重建的派生索引**，统一存放在本项目工作区下的专用目录 `./memory/`。
5. **默认场景定位**：新诞生的角色默认开箱即用为**全能个人助手**，用户既可以通过对话自然塑造它、也可以随时通过 `/character` 命令或直接编辑 `character.yaml` / `persona.md` 定制每个角色的性格、记忆规则与能力开关。

### 1.3 DSH 原生能力复用与硬约束
严格遵循 DSH 插件架构规范（`dsh-doc/references/practices.md`）：
- **绝不向 Session 写入未知自定义 Event**：所有角色配置、长期记忆、游标状态、工位台账均存于外部 `./memory/<characterId>/`，主 Session 日志仅通过 DSH 标准 API（`agent.inject()`、标准 `CompactionEngine` 事务、`ctx.sessionTitle.rename()`）变更，确保 100% 兼容 DSH 回放、重启与 Web GUI。
- **按 Session（角色）动态裁剪工具与 Prompt**：
  - DSH 原生 `ctx.tools.restrict()` 支持按 `agent.ctx` 为每个角色独立关闭或放行具体工具；
  - `ctx.systemPrompt.section()` 与 `ctx.systemPrompt.context()` 在 `agent.ctx` 上作用域隔离，每个角色注入自己专属的人设与工作记忆板；
  - `ctx.subagents.rootOf(agent)` 让任意子会话工位天然定位到自己的所属角色（顶层 `rootSessionId`），自动绑定该角色的只读记忆空间。
- **记忆持久化与主会话窗口折叠彻底解耦**：后台随时可以把已闭合话题提炼入库；主会话 surface 折叠只在安全窗口（空闲或高水位）执行，避免竞态与数据丢失。

---

## 2. 系统总体架构：共享认知底座 × 按 Session 隔离的角色空间

```text
┌──────────────────────────────────────────────────────────────────────────────────┐
│                 DSH Desktop / Web GUI（选择 Preset: `self-serve`）                 │
│                                                                                  │
│   左侧列表里的每一个 `self-serve` Session = 一个无限存续的独立「角色」               │
│   ┌───────────────────────────┐        ┌───────────────────────────┐             │
│   │ 角色 1：小助手 (sid_aaa)   │        │ 角色 2：技术顾问 (sid_bbb) │   ...       │
│   │ • 无限单一对话流           │        │ • 无限单一对话流           │             │
│   │ • 独立人设/记忆配置/工具   │        │ • 独立人设/记忆配置/工具   │             │
│   │ • 独立工位池 (workers)     │        │ • 独立工位池 (workers)     │             │
│   └─────────────┬─────────────┘        └─────────────┬─────────────┘             │
└─────────────────┼────────────────────────────────────┼───────────────────────────┘
                  │ 绑定 characterId = sid_aaa          │ 绑定 characterId = sid_bbb
                  ▼                                    ▼
┌──────────────────────────────────────────────────────────────────────────────────┐
│            共享核心引擎 (@local/dsh-self-serve-agent Host Services)               │
│                                                                                  │
│  • CharacterRegistry   — 按 sessionId 懒初始化/加载角色空间，管理 character.yaml   │
│  • MemoryEngine        — Markdown 真源 + SQLite FTS5 + 关联图（按角色物理隔离）     │
│  • CognitionEngine     — 两阶段联想召回 / 后台巩固 / 深度睡眠（按角色配置驱动）      │
│  • WorkerOrchestrator  — 命名话题工位调度、冷唤醒与结算沉淀（按角色树隔离）          │
│  • SelfServeCompaction — 自定义 CompactionEngine（先归档本角色记忆，再锚点折叠）    │
└─────────────────┬────────────────────────────────────┬───────────────────────────┘
                  ▼                                    ▼
┌──────────────────────────────────┐   ┌──────────────────────────────────┐
│ ./memory/sid_aaa/                │   │ ./memory/sid_bbb/                │
│ ├── character.yaml (独立配置)     │   │ ├── character.yaml (独立配置)     │
│ ├── persona.md     (独立人设)     │   │ ├── persona.md     (独立人设)     │
│ ├── working-memory.md  [L1]      │   │ ├── working-memory.md  [L1]      │
│ ├── profile/ & knowledge/ [L3]   │   │ ├── profile/ & knowledge/ [L3]   │
│ ├── episodes/ [L2]               │   │ ├── episodes/ [L2]               │
│ ├── loops/ & workers/            │   │ ├── loops/ & workers/            │
│ └── .index/memory.sqlite         │   │ └── .index/memory.sqlite         │
└──────────────────────────────────┘   └──────────────────────────────────┘
```

---

## 3. “Session 即角色”生命周期与独立配置模型

### 3.1 角色的诞生、命名与持久化绑定
1. **自动诞生（零配置上手）**：
   - 用户在 DSH 中选择 `self-serve` Preset 新建一个 Session（获得唯一的 `sessionId`）；
   - `agent/created` 触发时，`CharacterRegistry` 检查 `./memory/<sessionId>/` 是否存在：
     - **首次创建**：自动按默认「全能个人助手」模板初始化 `./memory/<sessionId>/character.yaml`、`persona.md`、`worker-persona.md` 与空记忆目录，并在 `./memory/characters.json` 索引中登记；
     - **恢复历史会话（Resume / 重启 DSH）**：直接加载已有的 `./memory/<sessionId>/` 角色配置、人设与 SQLite 派生索引，无缝接续之前的意识流。
2. **角色命名与 DSH 标题联动**：
   - 用户在对话中给角色起名（或执行 `/character rename <名字>`）时，更新 `character.yaml` 的 `name`，同时调用 DSH 原生 `ctx.sessionTitle.rename(session, name)`，让 DSH 左侧列表直接显示该角色的名字（而不再是第一句话截断的随机标题）！
   - 当用户通过 DSH 左侧栏直接重命名 Session 标题时，监听 `session/title` 事件同步更新 `character.yaml` 中的展示名，保持两边一致。
3. **工位自动归属（无需手动传参）**：
   - 任何角色派生的 `self-serve-worker` 子会话，启动时通过 `ctx.subagents.rootOf(agent).id` 自动识别其所属的顶层角色 `characterId`；
   - 因此工位天然只读访问**所属角色**的记忆库，读取所属角色的 `worker-persona.md` 与工位工具白名单，绝不会串到其他角色身上。

### 3.2 每个角色的独立配置文件（`./memory/<characterId>/character.yaml`）

每个角色均可独立定制人设、记忆行为、工具边界、工位能力与认知模型（未显式填写的字段自动继承系统默认全能助手配置）：

```yaml
id: "<session-id>"                     # 与顶层 DSH sessionId 1:1 绑定
name: "全能助手"                        # 角色名（与 DSH 会话标题双向同步）
bio: "我的长期全能个人助理"              # 简短角色说明
created_at: "2026-12-01T23:25:00+08:00"

# 1. 独立人设（也可直接在同目录 persona.md / worker-persona.md 编辑长文本）
persona:
  mainPromptFile: ./persona.md
  workerPromptFile: ./worker-persona.md

# 2. 独立模型偏好（留空则跟随当前会话所选模型）
models:
  cognitive:                           # 本角色的召回 / 巩固 / 深度睡眠模型覆盖
    provider: ""
    model: ""
    reasoningEffort: ""
  workerDefault:                       # 本角色派生工位的默认模型覆盖
    provider: ""
    model: ""
    reasoningEffort: ""

# 3. 独立能力与工具开关（通过 agent.ctx 的 ctx.tools.restrict() 按角色动态生效）
capabilities:
  main:
    readFile: true                     # read / read_image（轻量查看）
    webSearch: true                    # web_search / web_fetch（轻量查资料）
    schedule: true                     # schedule_*（提醒与日程）
    askUser: true                      # ask_user_question
    memoryTools: true                  # memory_search / read / upsert / forget
    sourceTrace: true                  # memory_trace_source 回查原文
  workers:
    enabled: true                      # false 则该角色为纯对话角色，不挂载工位工具
    defaultCwd: ""                     # 该角色工位的默认工作目录（留空继承当前 cwd）
    tools:                             # 该角色工位可使用的工具集（同样按角色动态裁剪）
      fs: true                         # read / write / edit
      fsSearch: true                   # glob / grep
      shell: true                      # pwsh / bash
      web: true                        # web_search / web_fetch
      office: true                     # office 文档工具
      skills: true                     # skill 加载
      jobs: true                       # 后台任务
      todo: true
      present: true
      workingDirectory: true
      readOnlyMemory: true             # 工位是否可只读查询本角色记忆库

# 4. 独立的记忆能力配置（每个角色完全独立调参）
memory:
  enabled: true                        # 可对某个角色单独关闭记忆系统
  # 本角色重点沉淀的记忆维度（动态指导 Consolidator 的抽取提示词）
  categories: [profile, preferences, rules, projects, people, domains, facts, episodes, loops]
  # 仅当用户显式授权时，允许本角色“只读”检索指定其他角色的记忆（默认空，彻底隔离）
  readableCharacterIds: []
  # 联想预召回策略
  recall:
    enabled: true
    useLlmQueryExpansion: true
    useLlmRerank: true
    candidateLimit: 20
    maxInjectedItems: 6
    allowRawSessionFallback: true
  # 后台巩固与主会话无感折叠策略
  consolidation:
    enabled: true
    idleDelayMs: 180000                # 空闲 3 分钟自动静默巩固
    minTurns: 4                        # 至少新增 4 轮
    minTokens: 3000                    # 或至少新增 3000 tokens
    hotTailTurns: 6                    # 始终原样保护的最近完整对话轮数
    softThresholdRatio: 0.55           # 上下文软水位触发归档折叠
    retainRatio: 0.20                  # 折叠后保留的热尾比例
    autoConsolidateOnWorkerFinish: true # 工位结束自动沉淀成果到记忆
  # 深度睡眠反思与遗忘曲线策略
  deepSleep:
    enabled: true
    hourLocal: 3                       # 每日凌晨 3 点
    forgetAfterDays: 30                # 低重要度未召回记忆归档天数（0 = 永不自动归档）
    reflectionLookbackDays: 7          # 跨情景反思回看窗口
```

### 3.3 每个角色独立塑造的两种自然方式
1. **自然语言直接聊出来**：
   - 用户新开一个 `self-serve` 会话，第一句就可以说：“以后你是我的严厉架构师，只聊技术，平时别开启生活人物记忆，回答直接给结论。”
   - 主 Agent 可以调用专属工具 `character_configure`（或把长期规则写入本角色的 `profile/rules.md` 与 `persona.md`），即时更新本角色的 `name`、`persona.md` 与 `character.yaml` 并重应用工具限制！
2. **命令或直接改文件**：
   - 用户随时执行 `/character` 系列命令查看/修改本角色配置，或者直接打开 `./memory/<characterId>/character.yaml` 和 `persona.md` 手工编辑，下次步骤自动感知生效（外部 `mtime` 检测）。

---

## 4. 双 Preset 架构与按角色动态裁剪机制

系统只在 DSH 中注册 **2 个简洁的固定 Preset**（不污染 DSH Preset 列表，无论用户建 5 个还是 50 个角色，Preset 列表永远干干净净）：

### 4.1 `self-serve`（角色主意识流 Preset）
挂载完整的**主角色能力超集**，并在每个 Agent 创建（`agent/created`）及角色配置更新时，在 `agent.ctx` 上做**按角色实时裁剪与绑定**：

| 能力域 | Preset 层挂载的超集组件 | 按角色独立定制方式（`agent.ctx`） |
|---|---|---|
| **人设与系统提示** | 极简通用系统基座（说明“你是一个长期持续存在的独立角色，拥有自己的记忆与可选工位”） | `agent.ctx` 注册专属 `systemPrompt.section`（加载该角色的 `./memory/<id>/persona.md`）与 `systemPrompt.context`（实时渲染该角色的 L1 工作记忆板 + 偏好/规则 + 活跃工位表） |
| **轻量级直接工具** | `tool-fs`（仅 `read: true, readImage: true`，禁用 `write/edit/applyPatch`）、`tool-web`、`tool-schedule`、`tool-ask-user`、`time-context` | 根据 `character.yaml` 的 `capabilities.main` 在 `agent.ctx` 上通过 `ctx.tools.restrict()` 精确屏蔽该角色关闭的工具 |
| **角色自省与记忆工具** | `memory_search` / `memory_read` / `memory_upsert` / `memory_forget` / `memory_trace_source` / `character_configure` | 所有工具通过 `exec.agent.id` 自动定位到当前角色的 `CharacterSpace`，天然隔离，零串味 |
| **命名工位工具** | `worker_dispatch` / `worker_list` / `worker_archive` + `tool-subagent-control`（`send_message` / `list_agents` / `wait_agent`） | 若该角色 `capabilities.workers.enabled === false`，通过 `ctx.tools.restrict()` 隐藏所有工位工具 |
| **自维护压缩引擎** | `isolate: { compaction: true, toolResultPruner: true }` 内挂载 `SelfServeCompactionEngine` + `tool-result-pruner` | 压缩时通过 `agent.session.id` 查找对应角色的 `CharacterSpace` 与 `consolidation` 配置执行归档与锚点折叠 |
| **人类控制命令** | `/memory` 系列命令 + `/character` 系列命令 | 命令处理器通过 `invocation.agent.id` 自动作用于当前对话所属的角色 |

### 4.2 `self-serve-worker`（角色专属执行工位 Preset）
当某个角色调用 `worker_dispatch` 时，底层通过 `ctx.subagents.startActivation({ provider: 'spawn', agentPreset: 'self-serve-worker', ... })` 创建持久化可冷唤醒子会话：

- **自动归属父角色**：子 Agent 启动时通过 `ctx.subagents.rootOf(agent).id` 拿到父角色 `characterId`，绑定其 `CharacterSpace`（**只读模式**）；
- **按父角色配置裁剪工位工具**：Preset 挂载全套执行工具（`fs`、`fsSearch`、`shell`、`web`、`office`、`skills`、`jobs`、`todo`、`present`、`workingDirectory` + 只读 `memory_search`/`memory_read`），在子 `agent.ctx` 上按父角色 `capabilities.workers.tools` 做 `ctx.tools.restrict()` 精准裁剪；
- **独立上下文治理**：工位内部使用标准 `dsh-compaction-basic` + `dsh-compaction-tool-result-pruner` 自行消化重型工具噪音，不跑主角色的记忆巩固流程；
- **交付约定**：加载父角色的 `worker-persona.md`，完成后只向父角色回传精炼结论、产出路径与建议沉淀的知识点。

### 4.3 主/子默认路由准则（全能助手默认人设）
- **主角色直出**：日常闲聊、情感/观点交流、方案讨论、记忆存取、设定提醒、读 1~2 个小文件或图片、单次轻量联网查询。
- **派发/唤醒命名工位**：
  1. 任何文件创建/修改、代码编写/调试、运行 Shell 命令或测试；
  2. 多文件阅读或探索完整代码仓库（为工位指定对应仓库为 `cwd`）；
  3. 多网页深度调研、长文档/Word/Excel/PPT 生成；
  4. 并行推进多个互不相关的任务；
  5. 延续某个已有话题工位的历史工作（优先通过 `send_message` 冷唤醒原工位）。

---

## 5. 三层记忆模型与 `./memory/` 存储规范

### 5.1 `./memory/` 目录总布局（按角色 ID 物理隔离）

```text
./memory/
├── README.md                          # 记忆库总览与人类手工编辑指引
├── characters.json                    # 角色目录索引（characterId -> name, bio, created_at, last_active_at）
│
├── <characterId-1>/                   # 角色 1（对应 DSH Session 1）的完整独立大脑
│   ├── character.yaml                 # 角色独立配置（名称、记忆策略、能力开关、模型覆盖）
│   ├── persona.md                     # 角色独立主提示词/人设
│   ├── worker-persona.md              # 角色专属工位交付规范
│   ├── working-memory.md              # [L1] 自动维护的当前工作记忆板（~1.5k–2.5k tokens）
│   ├── profile/
│   │   ├── identity.md                # [L3] 在该角色眼中的用户身份、背景与长期目标
│   │   ├── preferences.md             # [L3] 沟通风格、工作习惯、格式偏好
│   │   └── rules.md                   # [L3] 用户显式纠正过的行为准则（高权重）
│   ├── knowledge/
│   │   ├── projects/                  # [L3] 长期项目档案
│   │   ├── people/                    # [L3] 人物与关系备忘
│   │   ├── domains/                   # [L3] 兴趣领域、学习笔记、生活/工具环境
│   │   └── facts/                     # [L3] 其他原子长期事实
│   ├── episodes/
│   │   └── YYYY-MM/
│   │       └── YYYY-MM-DD-<id>-<slug>.md   # [L2] 结构化情景事件卡片（带原始 seq 指针）
│   ├── loops/
│   │   └── open-loops.md              # [未完线索] 承诺、待确认事项、待跟进
│   ├── workers/
│   │   └── registry.md                # [工位台账] 本角色的命名话题工位索引与摘要
│   └── .index/                        # [派生数据，可删可重建]
│       ├── memory.sqlite              # 本角色独立 SQLite FTS5 + 元数据 + 关联图 + 工位表
│       └── state.json                 # 本角色巩固游标（last_consolidated_seq 等）与统计
│
└── <characterId-2>/                   # 角色 2（对应 DSH Session 2），结构完全同构且彻底隔离
    ├── character.yaml
    ├── ...
    └── .index/
```

### 5.2 认知四层分工（每个角色独立维护）

| 层级 | 名称 | 存放位置 | 生命周期与容量目标 | 作用 |
|---|---|---|---|---|
| **L0** | 热尾滑动窗口（Hot Tail） | DSH 对应 Session Surface | 最近 `hotTailTurns` 轮完整对话 + 当前未闭合话题 | 保持真人般的连贯对话手感 |
| **L1** | 工作记忆板（Working Memory） | `./memory/<id>/working-memory.md` | 严格控制在 ~1,500–2,500 tokens | 每轮常驻视角：活跃话题、未完线索、近期动态、活跃工位 |
| **L2** | 情景记忆（Episodic Memory） | `./memory/<id>/episodes/YYYY-MM/*.md` | 长期累积，按月分目录 | 记录“何时聊了什么、做了什么决定、产出了什么”，带 DSH 原始 `seq` 溯源指针 |
| **L3** | 语义与程序记忆（Semantic & Procedural） | `./memory/<id>/profile/*.md`<br>`./memory/<id>/knowledge/**/*.md` | 长期演化，支持 `superseded` 版本链 | 该角色沉淀的用户画像、偏好、显式纠正规则、人物、项目、领域知识与长期事实 |

### 5.3 Markdown + YAML Frontmatter Schema

单条卡片（`episodes/`、`knowledge/`）采用独立文件；集合文件（`profile/*.md`、`loops/open-loops.md`）采用带稳定 ID 锚点的二级标题块 `## [rule_001] ...` 以便精确更新与索引：

```yaml
---
id: ep_20261201_001
character_id: "<session-id>"   # 归属角色 ID
kind: episode                  # episode | project | person | domain | fact | preference | rule | loop
title: 确定单会话自维护 Agent 架构
status: active                 # active | superseded | archived
confidence: 0.95               # 0.0~1.0（用户显式陈述=1.0，工位验证=0.9，模型推断<=0.75）
importance: high               # low | medium | high | pinned
tags: [dsh, agent, memory]
entities: [DeepSeek Harness, self-serve-agent]
created_at: 2026-12-01T23:25:00+08:00
updated_at: 2026-12-01T23:25:00+08:00
last_recalled_at: 2026-12-01T23:25:00+08:00
recall_count: 1
supersedes: []                 # 取代的旧记忆 ID 列表
superseded_by: null            # 若 status=superseded，指向取代者 ID
related_ids: []                # 显式关联的其他记忆 ID
related_workers: []            # 关联的命名工位名
source_refs:                   # 精确溯源到本角色 DSH 原始会话事件日志
  - session_id: "<session-id>"
    seq_start: 1
    seq_end: 24
---
```

**人类编辑优先原则**：
- 用户随时可以用 VS Code / Obsidian 等工具直接编辑任意角色的 `character.yaml`、`persona.md` 或记忆 Markdown；
- 检索/组装前做轻量 `mtime + size` 扫描，外部改动自动增量同步到该角色的 `.index/memory.sqlite`；
- 标记 `importance: pinned` 的记忆永不自动衰减归档，且后台自动巩固不得覆盖其正文。

### 5.4 SQLite 派生索引设计（每个角色独立的 `.index/memory.sqlite`）

基于 Node.js 内置 `node:sqlite`（`DatabaseSync`，零外部原生编译依赖），由各角色的 `CharacterSpace` 懒打开、持独立串行写锁并在会话长期不活跃或插件卸载时干净关闭：

```sql
-- 1. 记忆主表
CREATE TABLE memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  file_path TEXT NOT NULL,
  section_key TEXT,              -- 集合文件子块定位；单卡片文件为 NULL
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,          -- active | superseded | archived
  importance TEXT NOT NULL,      -- low | medium | high | pinned
  confidence REAL NOT NULL,
  tags_json TEXT NOT NULL,
  entities_json TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_recalled_at TEXT,
  recall_count INTEGER NOT NULL DEFAULT 0,
  file_mtime_ms INTEGER NOT NULL,
  content_hash TEXT NOT NULL
);

-- 2. 中英混合检索 FTS5 虚表
-- 写入与查询共用 tokenizer：保留英文/数字原词元，对中文执行 bi-gram 切分，解决 unicode61 中文漏召回问题
CREATE VIRTUAL TABLE memories_fts USING fts5(
  id UNINDEXED,
  title_tokenized,
  tags_entities_tokenized,
  body_tokenized,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- 3. 轻量知识关联图（支持 1-hop / 2-hop 联想扩展）
CREATE TABLE memory_edges (
  src_id TEXT NOT NULL,
  dst_id TEXT NOT NULL,
  relation TEXT NOT NULL,        -- relates_to | supersedes | belongs_to | handled_by_worker
  weight REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (src_id, dst_id, relation)
);

-- 4. 命名话题工位表（归属当前角色）
CREATE TABLE workers (
  worker_name TEXT PRIMARY KEY,
  child_session_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  cwd TEXT NOT NULL,
  status TEXT NOT NULL,          -- active | dormant | archived
  last_summary TEXT NOT NULL DEFAULT '',
  related_memory_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL
);
```

---

## 6. 四大核心认知闭环详细设计（共享引擎，按角色配置驱动）

### 6.1 闭环一：每轮动态上下文装配与两阶段联想召回（Associative Recall）

挂接点：`agent.ctx` 上的 `systemPrompt.context()` + `agent/pre-step`（waterfall 拦截）。

#### A. 常驻动态视角（`systemPrompt.context`）
若本角色 `memory.enabled === true`，每次步骤装配时渲染本角色最新的核心认知板：
1. 本角色 `working-memory.md`（当前活跃话题、近期时间线、未完线索）；
2. 本角色 `profile/rules.md` + `profile/preferences.md`（按角色 `categories` 开关）；
3. 若本角色开启了工位池，附带本角色活跃/近期工位速览表（`worker_name | topic | status | cwd | last_summary`）。

#### B. 联想预召回流水线（`agent/pre-step`）
受本角色 `memory.recall` 配置控制；仅当本 step 入口批次包含**新的人类消息**或**工位完成回报**时触发（跳过工具调用内部循环步）：

1. **Stage 1 — LLM Query Expansion**（当 `useLlmQueryExpansion: true`）
   - 结合本角色 `memory.categories`、用户最新消息与最近 2 轮对话，调用独立 `ctx.llm.stream()` 输出结构化检索计划（`need_recall`, `queries`, `entities`, `kinds`, `time_hint`, `check_raw_session_logs`）；
   - 纯寒暄/简单确认（`need_recall: false`）直接跳过后续检索。
2. **Stage 2 — 多路并行召回（本地 SQLite，毫秒级）**
   - 在本角色 `CharacterSpace`（及配置了 `readableCharacterIds` 的只读授权角色空间）并行执行：
     - FTS5 混合检索（中英 bi-gram 归一化）；
     - `memory_edges` 1-hop 关系图扩展；
     - 本角色 `workers` 休眠工位匹配；
     - 若 `allowRawSessionFallback && check_raw_session_logs`，顺查 `ctx.sessionQuery.searchEvents()`（限定本角色及其子工位日志）；
   - 综合打分（BM25 + 重要度 + 时间新鲜度 + 召回频率）去重取 `candidateLimit`（默认 20）条候选。
3. **Stage 3 — LLM 精排与去噪**（当 `useLlmRerank: true`）
   - 用独立 `ctx.llm.stream()` 从候选中挑出对当前这一句话**真正有实质帮助的 `0 ~ maxInjectedItems` 条记忆**和 **`0 ~ 2` 个相关历史工位**；
   - 仅回写归属本角色命中条目的 `last_recalled_at` 与 `recall_count`。
4. **Stage 4 — 注入本轮上下文**
   - 渲染为 `<recalled-memories>` 参考块（若含跨角色只读参考，显式标注来源角色名），随 `PreStepDecision` 送入主 Agent（遵守 `{ ...decision, messages }` 规范，不改写原始用户消息本体）。

---

### 6.2 闭环二：命名工位调度与自动沉淀（Topic Worker Pool）

基于 DSH 原生 `ctx.subagents`，按角色树天然隔离：

1. **`worker_dispatch` 执行逻辑**：
   - 读取当前角色 `CharacterSpace` 的 `capabilities.workers`；
   - 查本角色 `workers` 表：
     - 若 `name` 已存在且状态为 `active` 或 `dormant`，调用 `ctx.subagents.sendMessage()` 向其派发新任务（DSH 自动处理在线 steer 或跨天 cold-resume）；
     - 若不存在，调用 `ctx.subagents.startActivation({ provider: 'spawn', agentPreset: 'self-serve-worker', name, cwd: args.cwd || char.capabilities.workers.defaultCwd, prompt, delivery: 'parent', agentOptions: char.models.workerDefault })` 创建新工位，写入本角色 `workers` 表与 `workers/registry.md`。
2. **工位结算自动沉淀**：
   - 若本角色 `memory.consolidation.autoConsolidateOnWorkerFinish === true`，监听该角色子工位结算完成后自动更新 `workers/registry.md`，并触发一次轻量 Event Consolidation，把工位结论、产出路径与新发现事实沉淀进本角色记忆库。
3. **容量与容错**：
   - 遇到 DSH 子树上限 `ACTIVATION_LIMIT_REACHED` 时，返回本角色当前活跃工位列表，引导复用或等待。

---

### 6.3 闭环三：后台记忆巩固与主会话无感折叠（Consolidation & Surface Folding）

#### A. 巩固流水线（`Consolidator`）
读取该角色的 `memory.categories`、`hotTailTurns` 与可选 `models.cognitive`，对主会话 `[last_consolidated_seq + 1 .. safe_tail_seq]` 执行四步流水线：
1. **Pass 1：Topic Segmentation & Boundary Selection** — 识别已闭合话题与正在进行中的热话题，确定安全截断点 `actual_cut_seq`（且经 `toolPairingBalancedBefore` 校验不拆散任何工具调用对）。
2. **Pass 2：Multi-Dimensional Extraction** — 按本角色启用的 `categories` 抽取情景卡片、知识候选、待办变更与工位备注。
3. **Pass 3：Conflict Resolution & Reconciliation** — 在本角色 `memory.sqlite` 检索近似条目，逐条判定 `ADD` / `MERGE` / `SUPERSEDE` / `NOOP`；严格保护 `pinned` 条目与用户显式高置信度陈述。
4. **Pass 4：Atomic Commit & Working Memory Rebuild** — 原子写入 `./memory/<characterId>/**/*.md`、增量更新本角色 SQLite、推进 `state.json` 游标并重算本角色 `working-memory.md`。

#### B. 主会话安全折叠（`SelfServeCompactionEngine`）
继承 `@deepseek-ai/dsh-compaction` 的 `CompactionEngine`，挂载于 `self-serve` Preset 的 `isolate: { compaction: true, toolResultPruner: true }` 域中：
- 根据 `agent.session.id` 路由到对应角色的 `CharacterSpace` 与策略；
- 折叠前确保目标区间已完成向本角色记忆库的巩固入库；
- 复用 DSH 标准事务锁协议（`compaction/start` → `compaction/summary` → `user/message` replacement + `compactCheckpointSource(id)` → `compaction/end`）；
- 用极简的**「已归档对话索引锚点」**替换旧对话，后续多次折叠仅合并压缩时间线索引，**零复利失真**。

#### C. 触发策略（每个角色按各自配置独立运行）
1. **静默空闲巩固**：本角色 `agent/status` 变为 `idle` 后防抖 `idleDelayMs`，满足 `minTurns` 或 `minTokens` 即后台无锁分析并入库；入库后若仍空闲且达到折叠条件，调用 `agent.runMaintenance()` 执行锚点折叠（若用户中途发消息则保留入库成果、顺延折叠）。
2. **软水位触发**：`agent/pre-step` 中 `ctx.tokenMeter.measure(session)` 超过本角色 `softThresholdRatio` 时，先修剪超大工具输出，再巩固并折叠旧区段（保留 `retainRatio` 热尾）。
3. **硬溢出兜底**：`agent/request-error` 捕获 `CONTEXT_WINDOW_EXCEEDED` 时强制归档折叠并重试。
4. **手动触发**：用户随时可执行 `/memory consolidate` 或 `/compact`。

---

### 6.4 闭环四：深度睡眠整理与反思（Deep Sleep / GC）

由共享宿主调度器统一驱动，遍历所有已启用 `memory.deepSleep.enabled === true` 的角色，按各自配置的 `hourLocal`、`forgetAfterDays`、`reflectionLookbackDays` 独立运行：
1. **跨情景反思升华**：扫描本角色最近 `reflectionLookbackDays` 天的 `episodes/`，把跨天反复出现的规律升华为该角色的 `rules.md` / `preferences.md` / `knowledge/`；
2. **全局去重与冲突审计**：在单角色库内合并重复知识、理顺 `supersedes` 版本链；
3. **遗忘衰减归档**：若 `forgetAfterDays > 0`，将非 `pinned`、低重要度、超期未召回且无活跃 `open-loop` 引用的条目迁为 `status: archived`；
4. **工位健康清理与索引全量核验**：将长期未活跃的 `active` 工位转为 `dormant`，核验 Markdown 与 SQLite 一致性并重算本角色 `working-memory.md`。

---

## 7. 模型工具与人类命令接口定义

### 7.1 模型工具 Schema 摘要（自动绑定当前会话对应的角色）

| 工具名 | 可用范围 | 核心能力 |
|---|---|---|
| `memory_search` | 主角色 + 所属工位只读 | 检索当前角色记忆（若传 `character_id`，仅在 `readableCharacterIds` 白名单内只读放行） |
| `memory_read` | 主角色 + 所属工位只读 | 读取指定记忆卡片完整 Markdown 与 `source_refs` |
| `memory_upsert` | 仅主角色 | 立即写入或更新本角色长期记忆（用户说“记住这个”时即时落盘） |
| `memory_forget` | 仅主角色 | 将本角色指定记忆软归档并记录原因 |
| `memory_trace_source` | 仅主角色 | 包装 `ctx.sessionQuery`，按 `source_refs` 精确回查本角色及其工位的原始对话事件 |
| `character_configure` | 仅主角色 | 当用户通过对话要求改变角色名字、人设、记忆偏好或能力开关时，安全更新本角色 `character.yaml` / `persona.md`（同步更新 DSH 会话标题与工具限制） |
| `worker_dispatch` | 仅开启工位的主角色 | 创建或冷唤醒本角色的命名话题工位（支持指定 `cwd` 与附带背景记忆 ID） |
| `worker_list` | 仅开启工位的主角色 | 查看本角色所有活跃/休眠/归档工位及摘要 |
| `worker_archive` | 仅开启工位的主角色 | 触发该工位最终记忆沉淀并标为 `archived` |

### 7.2 人类 Slash Commands（`dsh-commands`）

挂在 `self-serve` Preset 作用域内，直接作用于当前对话代表的角色（执行结果不污染模型历史）：

#### 角色管理命令 `/character`
- `/character`（或 `/character info`）：展示当前角色名、ID、人设摘要、记忆开关与策略、启用的主/工位能力、数据目录路径；
- `/character rename <新名称>`：修改当前角色名并同步更新 DSH 左侧会话标题；
- `/character list`：列出本工作区 `./memory/` 下所有已存在的角色（名称、Session ID、记忆条数、最近活跃时间）；
- `/character config <key> <value>`：快捷修改当前角色配置项（例如 `/character config memory.recall.enabled false`、`/character config capabilities.workers.enabled false`）并即时重新应用；
- `/character reload`：手工编辑过本角色 `character.yaml` 或 `persona.md` 后立即热重载生效。

#### 记忆控制命令 `/memory`
- `/memory`（或 `/memory status`）：查看当前角色记忆库健康概览（各层条数、L1 工作记忆预览、活跃工位、巩固游标与当前上下文水位）；
- `/memory consolidate`：立即对当前角色执行记忆巩固与主会话安全折叠；
- `/memory sleep`：立即对当前角色执行深度睡眠反思与整理；
- `/memory reindex`：从 `./memory/<characterId>/**/*.md` 全量重建本角色 SQLite 索引；
- `/memory workers`：查看当前角色所有命名工位及其最新摘要。

---

## 8. Bundle 配置与工程目录规划

### 8.1 宿主全局配置（`cordis.patch.yml`）

```ts
export interface SelfServeHostConfig {
  /** 所有角色记忆与配置的根目录，默认指向本项目下的 ./memory */
  memoryRootDir: string
  /** 新建角色时的默认配置（会被各角色的 character.yaml 覆盖） */
  defaultCharacter: Partial<CharacterConfig>
}
```

### 8.2 项目工程结构规划

```text
self-serve-agent/
├── package.json                 # DSH bundle 清单（dsh.bundle.patch、exports、files）
├── cordis.patch.yml             # 注册宿主核心服务 + `self-serve` & `self-serve-worker` 两个 Preset
├── tsconfig.json                # TypeScript 编译配置（ESM）
├── icon.svg                     # Bundle 图标
├── locale/
│   ├── en.json
│   └── zh.json
├── docs/
│   ├── architecture.md          # 本文档
│   └── DETAIL.md                # DSH Plugin Manager 展示页
├── memory/                      # 专用持久化目录（每个 Session/角色拥有独立子目录 <characterId>/）
│   └── README.md
├── src/
│   ├── index.ts                 # Host 服务入口 SelfServeRuntime（CharacterRegistry + 共享认知引擎）
│   ├── preset-main.ts           # `self-serve` Preset 插件（按 agent.id 绑定 CharacterSpace、工具裁剪、钩子与命令）
│   ├── preset-worker.ts         # `self-serve-worker` Preset 插件（按 rootOf(agent).id 绑定父角色只读记忆与工具裁剪）
│   ├── config.ts                # Schemastery 配置校验（HostConfig & CharacterConfig 默认值与深度合并）
│   ├── character/
│   │   ├── types.ts             # CharacterConfig、CharacterIndexEntry 类型定义
│   │   ├── defaults.ts          # 默认全能个人助手的 character.yaml / persona.md / worker-persona.md 模板
│   │   ├── character-space.ts   # 单角色封装（配置 + Persona + MemoryStore + SqliteIndex + WorkerRegistry + 串行锁）
│   │   └── registry.ts          # CharacterRegistry（按 sessionId 懒初始化、缓存、外部改动检测、characters.json 维护）
│   ├── memory/
│   │   ├── types.ts             # 记忆与工位数据结构定义
│   │   ├── frontmatter.ts       # 无依赖 YAML Frontmatter 严谨解析与序列化
│   │   ├── tokenizer.ts         # 中英混合 bi-gram + 词元切分器（服务 FTS5）
│   │   ├── markdown-store.ts    # 单角色 Markdown 原子读写与外部编辑 mtime 同步
│   │   ├── sqlite-index.ts      # 单角色 node:sqlite FTS5 + 关联图 + 工位索引
│   │   └── working-memory.ts    # L1 working-memory.md 生成与渲染
│   ├── cognition/
│   │   ├── llm-json.ts          # 封装 ctx.llm.stream() 的结构化 JSON 调用与鲁棒解析
│   │   ├── recall.ts            # 两阶段联想召回（读取当前角色 recall 配置）
│   │   ├── consolidator.ts      # 话题切分、多维抽取、冲突消解与入库（读取当前角色 categories）
│   │   ├── deep-sleep.ts        # 深度睡眠反思、升华、去重与遗忘衰减（按各角色策略独立执行）
│   │   └── compaction-engine.ts # SelfServeCompactionEngine（按 session.id 路由到对应角色空间）
│   ├── workers/
│   │   ├── registry.ts          # 单角色命名工位台账（registry.md + SQLite workers 表）
│   │   └── tools.ts             # worker_dispatch / worker_list / worker_archive
│   ├── tools/
│   │   ├── memory-tools.ts      # memory_search / read / upsert / forget / trace_source
│   │   └── character-tools.ts   # character_configure（支持对话中自然塑造角色）
│   ├── commands/
│   │   ├── memory-command.ts    # /memory 系列（作用于当前角色）
│   │   └── character-command.ts # /character 系列（查看/重命名/配置/列举角色）
│   └── hooks/
│       └── lifecycle.ts         # agent/created（绑定裁剪）, agent/pre-step（预召回/软水位）, agent/status（idle 巩固）, session/title 同步, 工位结算沉淀
└── tests/
    ├── character-registry.test.ts # Session 即角色自动初始化、独立配置隔离、工具裁剪与标题同步测试
    ├── memory-store.test.ts       # Markdown 读写、人工编辑同步、中文 FTS5、跨角色隔离与只读白名单测试
    ├── consolidator.test.ts       # 话题切分、ADD/MERGE/SUPERSEDE 冲突消解（Mock LLM）
    ├── recall.test.ts             # 两阶段召回、精排与角色独立策略开关测试
    ├── compaction.test.ts         # 归档锚点折叠、工具配对边界与崩溃锁兼容测试
    └── workers.test.ts            # 工位创建、同名复用、父角色只读绑定与归档沉淀测试
```

---

## 9. 边界情况与风险控制清单

| 风险场景 | 防护设计 |
|---|---|
| **多个角色（Session）同时对话或同时触发后台巩固** | 每个 `CharacterSpace` 独立持有自己的 SQLite 连接、文件目录与串行写锁（Mutex），角色之间完全并行无阻塞、物理零串味 |
| **用户从其他 Preset 切入或从 `self-serve` 切走** | 仅当 Session 在 `self-serve` Preset 下首次初始化或活动时才激活对应 `CharacterSpace`；若用户删除/归档了某个 DSH Session，其 `./memory/<id>/` 文件默认安全保留，绝不误删珍贵记忆 |
| **角色在对话中途通过 `/character config` 修改能力开关** | 立即重新计算该 `agent.ctx` 上的 `ctx.tools.restrict()`（释放旧 restriction disposer 并注册新 mask），下一轮推理即生效，无需重开会话 |
| **子工位冷唤醒（跨天/重启 DSH 后 `send_message`）** | 通过 `ctx.subagents.rootOf(agent).id` 稳定定位顶层父角色 `characterId`，恢复后仍精确绑定父角色只读记忆与工具限制 |
| **后台巩固 LLM 输出畸形 JSON 或中途超时/取消** | 严格传递 `AbortSignal`；JSON 解析带容错重试（最多 1 次）；失败不推进 `last_consolidated_seq`，原始对话零损失 |
| **巩固期间用户发来新消息造成表面变动** | 分析阶段只读不可变快照；Markdown/SQLite 写入照常生效，surface 折叠前校验范围稳定性，会话忙碌时仅顺延折叠不报错 |
| **用户手工改坏某个角色的 `character.yaml` 或记忆 Frontmatter** | 解析器容错降级：YAML 字段缺失/非法时回退默认值并记录告警，Frontmatter 损坏的记忆文件跳过索引而不覆盖用户原文件 |

---

## 10. 分阶段实现路线图（Milestones）

### Milestone 1：工程脚手架 + “Session 即角色”底座 + 记忆存储与双 Preset 骨架
- 搭建 TypeScript + DSH Bundle 工程结构（`package.json`, `cordis.patch.yml`, `locale/`, `icon.svg`, `docs/DETAIL.md`）；
- 实现 `CharacterRegistry` 与 `CharacterSpace`（新建 `self-serve` Session 即自动诞生独立角色目录 `./memory/<sessionId>/`，支持 `character.yaml` / `persona.md` 独立配置与按 `agent.ctx` 动态裁剪工具）；
- 实现 `markdown-store`, `frontmatter`, `tokenizer`, `sqlite-index`, `working-memory`；
- 实现 `memory_*`、`character_configure` 工具，以及 `/character`、`/memory` 命令与 DSH 会话标题双向同步；
- 完成 `self-serve` 与 `self-serve-worker` 两个 Preset 声明，编写单元测试并安装到本机 DSH 验证：新建两个 `self-serve` 会话即成为两个记忆与配置完全独立的角色。

### Milestone 2：后台巩固引擎 + 角色专属无感折叠（SelfServeCompactionEngine）
- 实现 `llm-json.ts` 与 `consolidator.ts`（按当前角色的 `categories` 与 `consolidation` 配置执行话题切分、多维抽取、冲突消解与 L1 重算）；
- 实现 `SelfServeCompactionEngine`（按 `session.id` 路由对应角色空间，先归档后锚点替换，对接 `toolPairingBalancedBefore` 与 `dsh-compaction-tool-result-pruner`）；
- 接入空闲计时器、软水位自动触发、硬溢出兜底与 `/memory consolidate`；
- 完成多角色独立巩固与长对话模拟回放测试。

### Milestone 3：两阶段联想预召回 + 命名话题工位池
- 实现 `recall.ts`（Query Expansion → SQLite FTS5/图谱/工位多路召回 → LLM 精排过滤 → `agent/pre-step` 轻量注入，遵循各角色独立开关）；
- 实现按角色隔离的 `WorkerRegistry` 与 `worker_dispatch` / `worker_list` / `worker_archive` 工具，打通同名工位跨天冷唤醒、独立 `cwd` 与父角色只读记忆绑定；
- 实现工位结算完成后的自动 Event Consolidation 沉淀。

### Milestone 4：深度睡眠整理（Deep Sleep）与可视化大脑面板（已完成，v0.2.0）
- 实现 `deep-sleep.js`（遍历各角色按各自 `deepSleep` 策略独立执行跨情景升华、全局去重、遗忘衰减归档与索引校验）；
- 实现角色认知活动日志（`.index/activity.jsonl`），完整记录召回、巩固、折叠、工位与深度睡眠事件；
- 实现 DSH Web/Desktop 右侧边栏「角色大脑（Character Brain）」可视化面板与 `/api/self-serve` 认证接口，支持实时查看工作记忆、检索/置顶/归档记忆、管理话题工位、切换快捷开关与手动触发维护；
- 完成端到端全场景验收测试（真 DSH 运行时 E2E + 多角色隔离 + UX 审查）。

### Milestone 5：长周期认知精修与离线自维护加固（已完成，v0.3.0 – v0.4.0）
- **生产级稳定性修复（v0.3.0）**：修复 `assistant/message` 内容读取（`data.message.content`）、二次压缩非单调 `surface.nodes` 反转、`undefined-` 文件名生成与历史迁移、认知 LLM 自动最低推理档位与分批巩固、`activity.jsonl` 错误告警；
- **热尾保护与按角色参数贯通压缩引擎（v0.4.0）**：`SelfServeCompactionEngine` 动态读取每个角色 `character.yaml` 的 `softThresholdRatio`、`retainRatio` 与 `hotTailTurns`，无论自动压力折叠还是手动 `/memory consolidate` 均严格保护最近热尾原样对话（仅硬溢出兜底时才全量压）；
- **离线模型路由持久化与兜底（v0.3.0）**：每次对话在 `state.json` 持久化最近一次使用的模型路由 `last_model_route`，并接入 `ctx.agentDefaultModel.currentSelection()` 作为最终兜底，确保离线角色在后台定时深度睡眠时也能完整执行 LLM 跨情景反思升华；
- **错时补跑深度睡眠（v0.3.0）**：深度睡眠调度器由严格整点匹配升级为 `currentHour >= hourLocal` 且当日未跑则自动补跑，兼容非 24 小时开机的桌面设备；
- **联想召回防重复（v0.3.0）**：拦截短寒暄、自动跳过已在 L1 `working-memory.md` 常驻的规则/画像/待办条目与 3 轮冷却窗口内已注入卡片，降级模式禁用跨角色噪声；
- **知识图谱自动生长（v0.4.0）**：基于共享 `entities` 与关联工位自动维护有界加权共现边（`shares_entity` / `shares_worker`），强化 1-hop 联想召回；
- **工位台账自愈同步（v0.4.0）**：角色挂载与调工具时自动与 DSH 原生 `subagentCatalog` 对齐已有子会话，修复漂移 ID 并降级僵尸 `active` 状态；
- **角色名 ↔ 会话标题智能双向同步（v0.4.0）**：默认名状态下自动采纳 DSH 生成的 `provider` 标题；用户任意次手动修改会话标题均立即同步并锁定为 `user` 命名，永不被自动标题覆写。

### Milestone 6：进阶自主能力与长周期评估（远期规划）
- 50~100 轮跨天、跨多话题自动化压测与回忆准确率/上下文体积量化评估；
- Open-Loop 时间锚点识别与 DSH `schedule` 主动提醒联动；
- 跨角色只读授权关系在「角色大脑」面板中的可视化管理。
