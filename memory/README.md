# Self-Serve Agent 记忆与角色目录

在 `self-serve` Preset 下，**每一个顶层 Session 就是一个独立且无限存续的「角色」（Character）**。本目录保存所有角色的独立配置与长短期记忆。

- **一角色一目录（按顶层 `sessionId` 物理隔离）**：每个角色在 `./memory/<characterId>/` 下拥有自己独立的 `character.yaml`、人设文件、Markdown 记忆库、SQLite 检索索引与工位台账，彼此互不干扰。
- **真源（Source of Truth）**：所有 `.md` / `.yaml` 文件均为人类可直接阅读和编辑的纯文本。你随时可以打开任意角色目录修改配置或记忆条目；标记 `importance: pinned` 的记忆将受到保护，不会被自动遗忘或覆写。
- **派生索引**：每个角色目录下的 `.index/memory.sqlite` 为 SQLite FTS5 派生索引，删除后可由系统从该角色的 Markdown 文件自动全量重建。

## 目录规划

- `characters.json` — 全部角色的轻量索引表（`characterId`、名称、简介、活跃时间）
- `<characterId>/` — 单个角色的完整独立空间：
  - `character.yaml` — 该角色独立的名称、记忆策略、工具能力开关与模型覆盖
  - `persona.md` / `worker-persona.md` — 该角色独立的主人设与工位交付规范
  - `working-memory.md` — L1 当前工作记忆板（活跃话题、未完线索、近期动态）
  - `profile/` — L3 用户画像（`identity.md`）、偏好（`preferences.md`）、显式行为规则（`rules.md`）
  - `knowledge/` — L3 语义知识卡片（`projects/`、`people/`、`domains/`、`facts/`）
  - `episodes/` — L2 按年月归档的对话情景卡片（带 DSH 原始会话日志溯源指针）
  - `loops/` — 未完事项与待跟进承诺（`open-loops.md`）
  - `workers/` — 该角色的命名话题工位（持久化子会话）台账（`registry.md`）
  - `.index/` — 该角色独立的 SQLite 派生索引与巩固游标状态（无需手动编辑）
