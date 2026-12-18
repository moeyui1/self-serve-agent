window.__ModuleLoader__.load({
  id: '@local/dsh-self-serve-agent',
  factory(require) {
    const React = require('react')
    const { createElement: h, useCallback, useEffect, useRef, useState } = React

    const TAB_ID = '@local/dsh-self-serve-agent/brain'
    const TAB_KIND = 'self-serve-brain'
    const LOCALE_NS = 'selfServeBrain'
    const API_URL = 'api/self-serve'
    const STYLE_ID = 'ssa-brain-panel-styles'

    const DICT_EN = {
      'tab.label': 'Character Brain',
      'guide.title': 'Character Brain',
      'guide.description': 'Inspect working memory, long-term cards, topic workers, and cognitive activity',
      'nav.aria': 'Character brain sections',
      'nav.overview': 'Overview',
      'nav.memories': 'Memories',
      'nav.workers': 'Workers',
      'nav.activity': 'Activity',
      'btn.refresh': 'Refresh',
      'btn.retry': 'Retry',
      'btn.consolidate': 'Consolidate',
      'btn.consolidating': 'Consolidating...',
      'btn.sleep': 'Deep Sleep',
      'btn.sleeping': 'Running...',
      'btn.reindex': 'Reindex',
      'btn.pin': 'Pin',
      'btn.unpin': 'Unpin',
      'btn.archive': 'Archive',
      'btn.restore': 'Restore',
      'btn.back': 'Back',
      'btn.close': 'Close',
      'btn.done': 'Done',
      'empty.notSelfServe': 'This session is not a Self-Serve Character.',
      'empty.notSelfServeHint': 'Start a new session with the Self-Serve Character preset to create an independent character with its own Markdown + SQLite brain.',
      'empty.blankSelfServe': 'Character brain is ready to initialize.',
      'empty.blankSelfServeHint': 'This session uses the Self-Serve Character preset. Send your first message to initialize its memory directory and working memory board.',
      'empty.memories': 'No matching memory cards.',
      'empty.workers': 'No named topic workers yet.',
      'empty.activity': 'No cognitive activity recorded yet.',
      'empty.loops': 'No open loops right now.',
      'error.loadFailed': 'Could not load Character Brain',
      'search.placeholder': 'Search memories (Chinese / English)...',
      'search.aria': 'Search memories',
      'label.cards': 'Memory Cards',
      'label.workers': 'Topic Workers',
      'label.cursor': 'Consolidated Seq',
      'label.context': 'Context Tokens',
      'label.workingMemory': 'L1 Working Memory Board',
      'label.openLoops': 'Open Loops',
      'label.settings': 'Quick Controls',
      'label.memoryEnabled': 'Layered Memory',
      'label.recallEnabled': 'Associative Recall',
      'label.workersEnabled': 'Topic Workers',
      'label.workerViewBanner': 'Viewing parent character brain (read-only from worker session).',
      'label.allKinds': 'All',
      'label.statusActive': 'Active',
      'label.statusArchived': 'Archived',
      'label.statusSuperseded': 'Superseded',
      'label.statusDormant': 'Dormant',
      'label.sourceRefs': 'Source References',
      'label.tags': 'Tags',
      'label.entities': 'Entities',
      'label.supersededBy': 'Superseded by',
      'label.updatedAt': 'Updated',
      'label.recalls': 'Recalls',
      'label.cwd': 'CWD',
      'label.inherit': 'inherit',
      'label.loading': 'Loading character brain...',
      'label.loadingTab': 'Loading...',
      'imp.low': 'Low',
      'imp.medium': 'Medium',
      'imp.high': 'High',
      'imp.pinned': 'Pinned',
      'kind.episode': 'Episode',
      'kind.project': 'Project',
      'kind.preference': 'Preference',
      'kind.rule': 'Rule',
      'kind.fact': 'Fact',
      'kind.person': 'Person',
      'kind.domain': 'Domain',
      'kind.profile': 'Profile',
      'kind.loop': 'Loop',
      'act.recall': 'Recall',
      'act.consolidate': 'Consolidate',
      'act.compact': 'Compact',
      'act.worker': 'Worker',
      'act.deep-sleep': 'Deep Sleep',
      'act.memory': 'Memory',
      'act.character': 'Character',
      'act.error': 'Error',
      'notice.pinned': 'Memory pinned for protection.',
      'notice.unpinned': 'Memory unpinned.',
      'notice.archived': 'Memory archived.',
      'notice.restored': 'Memory restored to active.',
      'notice.workerArchived': 'Topic worker archived.',
      'notice.workerRestored': 'Topic worker restored.',
      'notice.configUpdated': 'Character settings updated.',
      'notice.reindexed': 'Reindexed {count} memory cards.',
      'notice.consolidated': 'Consolidated & folded {nodes} surface nodes (~{tokens} tokens freed).',
      'notice.consolidatedOnly': 'Consolidated through seq {seq}: {episodes} episode(s), {knowledge} knowledge op(s).',
      'notice.upToDate': 'Memory is already up to date.',
      'notice.deepSleep': 'Deep sleep complete: promoted {promoted}, merged {merged}, archived {archived}.',
    }

    const DICT_ZH = {
      'tab.label': '角色大脑',
      'guide.title': '角色大脑',
      'guide.description': '实时查看当前角色的工作记忆、长期记忆库、话题工位与后台认知日志',
      'nav.aria': '角色大脑分区导航',
      'nav.overview': '概览',
      'nav.memories': '记忆库',
      'nav.workers': '工位池',
      'nav.activity': '脑电日志',
      'btn.refresh': '刷新',
      'btn.retry': '重试',
      'btn.consolidate': '立即巩固',
      'btn.consolidating': '巩固中...',
      'btn.sleep': '深度睡眠',
      'btn.sleeping': '整理中...',
      'btn.reindex': '重建索引',
      'btn.pin': '置顶保护',
      'btn.unpin': '取消置顶',
      'btn.archive': '归档',
      'btn.restore': '恢复',
      'btn.back': '返回',
      'btn.close': '关闭',
      'btn.done': '已完成',
      'empty.notSelfServe': '当前会话不是 Self-Serve 角色。',
      'empty.notSelfServeHint': '使用「Self-Serve Character」预设新建会话，即可创建一个拥有独立 Markdown + SQLite 记忆大脑的无限对话角色。',
      'empty.blankSelfServe': '角色大脑已就绪，等待初始化。',
      'empty.blankSelfServeHint': '当前会话已选中「Self-Serve Character」预设。发送第一条消息后，这里会立刻呈现角色记忆与工作记忆板。',
      'empty.memories': '没有找到匹配的记忆卡片。',
      'empty.workers': '该角色还没有派生命名话题工位。',
      'empty.activity': '还没有记录到认知活动日志。',
      'empty.loops': '当前没有未完待办线索。',
      'error.loadFailed': '无法读取角色大脑数据',
      'search.placeholder': '搜索记忆（支持中英文混合检索）...',
      'search.aria': '搜索记忆',
      'label.cards': '记忆卡片',
      'label.workers': '命名工位',
      'label.cursor': '巩固游标',
      'label.context': '上下文占用',
      'label.workingMemory': 'L1 工作记忆板',
      'label.openLoops': '未完待办（Open Loops）',
      'label.settings': '快捷开关',
      'label.memoryEnabled': '分层记忆',
      'label.recallEnabled': '联想预召回',
      'label.workersEnabled': '话题工位',
      'label.workerViewBanner': '当前处于工位子会话，正在只读查看所属父角色的记忆大脑。',
      'label.allKinds': '全部',
      'label.statusActive': '活跃',
      'label.statusArchived': '已归档',
      'label.statusSuperseded': '已被取代',
      'label.statusDormant': '休眠',
      'label.sourceRefs': '原始对话溯源',
      'label.tags': '标签',
      'label.entities': '实体',
      'label.supersededBy': '被取代为',
      'label.updatedAt': '更新于',
      'label.recalls': '召回次数',
      'label.cwd': '工作目录',
      'label.inherit': '继承主目录',
      'label.loading': '正在读取角色大脑...',
      'label.loadingTab': '加载中...',
      'imp.low': '低',
      'imp.medium': '中',
      'imp.high': '高',
      'imp.pinned': '置顶',
      'kind.episode': '情景',
      'kind.project': '项目',
      'kind.preference': '偏好',
      'kind.rule': '规则',
      'kind.fact': '事实',
      'kind.person': '人物',
      'kind.domain': '领域',
      'kind.profile': '画像',
      'kind.loop': '待办',
      'act.recall': '联想召回',
      'act.consolidate': '记忆巩固',
      'act.compact': '锚点折叠',
      'act.worker': '工位事件',
      'act.deep-sleep': '深度睡眠',
      'act.memory': '记忆操作',
      'act.character': '角色变更',
      'act.error': '异常告警',
      'notice.pinned': '已置顶保护该记忆卡片。',
      'notice.unpinned': '已取消置顶保护。',
      'notice.archived': '已归档该记忆卡片。',
      'notice.restored': '已恢复为活跃记忆。',
      'notice.workerArchived': '已归档该话题工位。',
      'notice.workerRestored': '已恢复该工位为休眠待命状态。',
      'notice.configUpdated': '角色配置已更新并即时生效。',
      'notice.reindexed': '已从 Markdown 重建索引，共 {count} 张卡片。',
      'notice.consolidated': '已完成记忆巩固并折叠 {nodes} 个历史节点（释放约 {tokens} tokens）。',
      'notice.consolidatedOnly': '已巩固至 seq {seq}：新增 {episodes} 条情景，执行 {knowledge} 项知识更新。',
      'notice.upToDate': '记忆已是最新状态，无需重复巩固。',
      'notice.deepSleep': '深度睡眠完成：升华 {promoted} 条，合并 {merged} 条，归档陈旧 {archived} 条。',
    }

    const ACTIVITY_COLORS = {
      recall: 'var(--dsw-alias-state-business-primary)',
      consolidate: 'var(--dsw-alias-state-success-primary)',
      compact: 'var(--dsw-alias-state-done-primary)',
      worker: 'var(--dsw-alias-state-warn-primary)',
      'deep-sleep': 'var(--dsw-alias-state-done-primary)',
      memory: 'var(--dsw-alias-link)',
      character: 'var(--dsw-alias-label-secondary)',
      error: 'var(--dsw-alias-state-error-primary)',
    }

    const TABS_ORDER = ['overview', 'memories', 'workers', 'activity']

    function BrainIcon(props) {
      const size = props?.size || 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        className: props?.className,
        style: { flexShrink: 0, display: 'inline-block', verticalAlign: 'middle' },
      },
        h('path', { d: 'M12 4.5C8.4 4.5 5.5 7.4 5.5 11c0 2.5 1.4 4.7 3.5 5.8' }),
        h('path', { d: 'M12 19.5c3.6 0 6.5-2.9 6.5-6.5 0-2.5-1.4-4.7-3.5-5.8' }),
        h('circle', { cx: 12, cy: 12, r: 2.5 }),
        h('circle', { cx: 12, cy: 4.5, r: 1.2, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 12, cy: 19.5, r: 1.2, fill: 'currentColor', stroke: 'none' }),
      )
    }

    const STYLES = `
.ssa-brain-root {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  min-width: 0;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: 1.5;
}
.ssa-brain-header {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l3);
  flex: none;
}
.ssa-brain-header-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.ssa-brain-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
}
.ssa-brain-name-col {
  min-width: 0;
  flex: 1 1 auto;
}
.ssa-brain-name {
  font-weight: 600;
  font-size: 14px;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ssa-brain-id {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--ds-font-family-code);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ssa-brain-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ssa-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 26px;
  padding: 0 9px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-button-elevated-fill);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease;
}
.ssa-btn:focus-visible,
.ssa-tab:focus-visible,
.ssa-chip:focus-visible,
.ssa-switch:focus-visible,
.ssa-card-title-btn:focus-visible,
.ssa-input:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
@media (hover: hover) {
  .ssa-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
  .ssa-btn-primary:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover);
  }
  .ssa-btn-danger:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover-danger);
  }
  .ssa-tab:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
  .ssa-card-title-btn:hover {
    color: var(--dsw-alias-link);
  }
}
.ssa-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ssa-btn-primary {
  background: var(--dsw-alias-button-primary-fill);
  border-color: transparent;
  color: var(--dsw-alias-label-primary-inverted);
}
.ssa-btn-danger {
  color: var(--dsw-alias-state-error-primary);
}
.ssa-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 14px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  flex: none;
  overflow-x: auto;
}
.ssa-tab {
  height: 28px;
  padding: 0 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.ssa-tab[data-active="true"] {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
}
.ssa-banner {
  padding: 7px 14px;
  font-size: 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ssa-banner-info {
  background: var(--dsw-alias-state-business-tertiary);
  color: var(--dsw-alias-label-primary);
}
.ssa-banner-error {
  background: var(--dsw-alias-interactive-bg-hover-danger);
  color: var(--dsw-alias-state-error-primary);
}
.ssa-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.ssa-stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
  gap: 8px;
}
.ssa-stat-card {
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-card-fill);
  border: 0.5px solid var(--dsw-alias-border-l2);
  min-width: 0;
}
.ssa-stat-label {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
.ssa-stat-value {
  font-size: 15px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  margin-top: 2px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ssa-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ssa-section-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ssa-box {
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-card-fill);
  border: 0.5px solid var(--dsw-alias-border-l2);
}
.ssa-pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: inherit;
  font-size: 12px;
  line-height: 1.55;
  color: var(--dsw-alias-label-primary);
}
.ssa-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1);
}
.ssa-toggle-row:last-child {
  border-bottom: none;
}
.ssa-switch {
  position: relative;
  width: 34px;
  height: 18px;
  border-radius: 999px;
  corner-shape: round;
  border: none;
  background: var(--dsw-alias-state-idle-primary);
  cursor: pointer;
  padding: 0;
  flex: none;
  transition: background 150ms ease;
}
.ssa-switch[aria-checked="true"] {
  background: var(--dsw-alias-state-business-primary);
}
.ssa-switch-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-switch-thumb);
  transition: transform 150ms ease;
}
.ssa-switch[aria-checked="true"] .ssa-switch-thumb {
  transform: translateX(16px);
}
.ssa-search-bar {
  display: flex;
  gap: 6px;
  align-items: center;
}
.ssa-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
}
@media (pointer: coarse) {
  .ssa-input {
    font-size: 16px;
  }
}
.ssa-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.ssa-chip {
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  corner-shape: round;
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  cursor: pointer;
}
.ssa-chip[data-active="true"] {
  background: var(--dsw-alias-state-business-tertiary);
  border-color: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-label-primary);
}
.ssa-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ssa-card {
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-card-fill);
  border: 0.5px solid var(--dsw-alias-border-l2);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ssa-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.ssa-card-title-btn {
  appearance: none;
  border: none;
  background: transparent;
  padding: 0;
  margin: 0;
  text-align: left;
  font-weight: 600;
  font-size: 13px;
  line-height: 1.4;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  border-radius: 4px;
}
.ssa-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: center;
}
.ssa-badge {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 6px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 500;
  background: var(--dsw-alias-markdown-tag);
  color: var(--dsw-alias-label-secondary);
}
.ssa-badge-pinned {
  background: var(--dsw-alias-state-warn-tertiary);
  color: var(--dsw-alias-state-warn-label);
}
.ssa-badge-active {
  background: var(--dsw-alias-state-success-tertiary);
  color: var(--dsw-alias-state-success-primary);
}
.ssa-card-summary {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  word-break: break-word;
}
.ssa-card-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  flex-wrap: wrap;
}
.ssa-activity-row {
  display: flex;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-card-fill);
  border: 0.5px solid var(--dsw-alias-border-l1);
}
.ssa-activity-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  corner-shape: round;
  margin-top: 5px;
  flex: none;
}
.ssa-activity-content {
  min-width: 0;
  flex: 1 1 auto;
}
.ssa-empty {
  padding: 28px 16px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
`

    function getHostFetch() {
      const transportFetch = globalThis.__DSH_TRANSPORT__?.fetch
      if (typeof transportFetch === 'function') return transportFetch.bind(globalThis.__DSH_TRANSPORT__)
      return globalThis.fetch.bind(globalThis)
    }

    async function callBrainApi(payload, signal) {
      const doFetch = getHostFetch()
      const res = await doFetch(API_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {}),
      })
      const rawText = await res.text()
      let data = null
      try {
        data = rawText ? JSON.parse(rawText) : {}
      } catch {
        throw new Error(`HTTP ${res.status}: ${rawText.slice(0, 140) || 'non-JSON response'}`)
      }
      if (!res.ok || data?.ok === false) {
        throw new Error(data?.error || `HTTP ${res.status}`)
      }
      return data
    }

    function formatTimeShort(iso) {
      if (!iso) return ''
      return String(iso).replace('T', ' ').slice(0, 16)
    }

    function formatCompactTokens(n) {
      const num = Number(n) || 0
      if (num >= 1000) return `${(num / 1000).toFixed(1)}k`
      return String(num)
    }

    function BrainTabTitle({ t }) {
      return h(React.Fragment, null,
        h(BrainIcon, { size: 15 }),
        t('tab.label'),
      )
    }

    function BrainPanelBody(props) {
      const { sessionId, useTabInfo, t } = props
      const { tab } = useTabInfo()

      const [activeTab, setActiveTab] = useState('overview')
      const [overview, setOverview] = useState(null)
      const [memories, setMemories] = useState([])
      const [activity, setActivity] = useState([])
      const [searchInput, setSearchInput] = useState('')
      const [debouncedQuery, setDebouncedQuery] = useState('')
      const [kindFilter, setKindFilter] = useState('all')
      const [statusFilter, setStatusFilter] = useState('active')
      const [activityFilter, setActivityFilter] = useState('all')
      const [selectedCard, setSelectedCard] = useState(null)
      const [detailReturnTab, setDetailReturnTab] = useState('memories')
      const [loadingOverview, setLoadingOverview] = useState(true)
      const [loadingMemories, setLoadingMemories] = useState(false)
      const [loadingActivity, setLoadingActivity] = useState(false)
      const [busyAction, setBusyAction] = useState(null)
      const [notice, setNotice] = useState(null)
      const [errorMsg, setErrorMsg] = useState(null)

      const mountedRef = useRef(true)
      const seqRefs = useRef({ overview: 0, memories: 0, activity: 0 })
      const abortRefs = useRef({ overview: null, memories: null, activity: null })
      const refreshRef = useRef(null)

      useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          for (const k of ['overview', 'memories', 'activity']) {
            try { abortRefs.current[k]?.abort() } catch { /* ignore */ }
          }
        }
      }, [])

      // Debounce search input (220ms)
      useEffect(() => {
        const timer = setTimeout(() => setDebouncedQuery(searchInput), 220)
        return () => clearTimeout(timer)
      }, [searchInput])

      // Reset transient UI state when sessionId changes
      useEffect(() => {
        setOverview(null)
        setMemories([])
        setActivity([])
        setSelectedCard(null)
        setNotice(null)
        setErrorMsg(null)
        setLoadingOverview(true)
      }, [sessionId])

      const makeScopedSignal = useCallback((bucket) => {
        try { abortRefs.current[bucket]?.abort() } catch { /* ignore */ }
        const ctrl = new AbortController()
        abortRefs.current[bucket] = ctrl
        if (tab?.signal) {
          if (tab.signal.aborted) ctrl.abort()
          else tab.signal.addEventListener('abort', () => ctrl.abort(), { once: true })
        }
        return ctrl.signal
      }, [tab?.signal])

      const loadOverview = useCallback(async (opts = {}) => {
        if (!sessionId) return
        const silent = Boolean(opts.silent)
        const reqSeq = ++seqRefs.current.overview
        const signal = makeScopedSignal('overview')
        if (!silent) {
          setLoadingOverview(true)
          setErrorMsg(null)
        }
        try {
          const data = await callBrainApi({ action: 'overview', sessionId }, signal)
          if (!mountedRef.current || reqSeq !== seqRefs.current.overview) return
          setOverview(data)
          if (!silent) setErrorMsg(null)
        } catch (err) {
          if (signal.aborted || !mountedRef.current || reqSeq !== seqRefs.current.overview) return
          if (!silent) setErrorMsg(err instanceof Error ? err.message : String(err))
        } finally {
          if (!silent && mountedRef.current && reqSeq === seqRefs.current.overview) {
            setLoadingOverview(false)
          }
        }
      }, [sessionId, makeScopedSignal])

      const loadMemories = useCallback(async (opts = {}) => {
        if (!sessionId) return
        const silent = Boolean(opts.silent)
        const reqSeq = ++seqRefs.current.memories
        const signal = makeScopedSignal('memories')
        if (!silent) setLoadingMemories(true)
        try {
          const data = await callBrainApi({
            action: 'memories',
            sessionId,
            query: debouncedQuery,
            kinds: kindFilter === 'all' ? undefined : [kindFilter],
            statuses: [statusFilter],
            limit: 60,
          }, signal)
          if (!mountedRef.current || reqSeq !== seqRefs.current.memories) return
          setMemories(data.memories || [])
        } catch (err) {
          if (signal.aborted || !mountedRef.current || reqSeq !== seqRefs.current.memories) return
          if (!silent) setErrorMsg(err instanceof Error ? err.message : String(err))
        } finally {
          if (!silent && mountedRef.current && reqSeq === seqRefs.current.memories) {
            setLoadingMemories(false)
          }
        }
      }, [sessionId, debouncedQuery, kindFilter, statusFilter, makeScopedSignal])

      const loadActivity = useCallback(async (opts = {}) => {
        if (!sessionId) return
        const silent = Boolean(opts.silent)
        const reqSeq = ++seqRefs.current.activity
        const signal = makeScopedSignal('activity')
        if (!silent) setLoadingActivity(true)
        try {
          const data = await callBrainApi({
            action: 'activity',
            sessionId,
            type: activityFilter,
            limit: 80,
          }, signal)
          if (!mountedRef.current || reqSeq !== seqRefs.current.activity) return
          setActivity(data.activity || [])
        } catch (err) {
          if (signal.aborted || !mountedRef.current || reqSeq !== seqRefs.current.activity) return
          if (!silent) setErrorMsg(err instanceof Error ? err.message : String(err))
        } finally {
          if (!silent && mountedRef.current && reqSeq === seqRefs.current.activity) {
            setLoadingActivity(false)
          }
        }
      }, [sessionId, activityFilter, makeScopedSignal])

      const refreshAll = useCallback(async (opts = {}) => {
        await loadOverview(opts)
        if (activeTab === 'memories') await loadMemories(opts)
        if (activeTab === 'activity') await loadActivity(opts)
      }, [loadOverview, loadMemories, loadActivity, activeTab])

      refreshRef.current = refreshAll

      useEffect(() => {
        void loadOverview()
      }, [loadOverview])

      useEffect(() => {
        if (activeTab === 'memories') void loadMemories()
        if (activeTab === 'activity') void loadActivity()
      }, [activeTab, loadMemories, loadActivity])

      useEffect(() => {
        if (!tab?.actions?.bindCommands) return undefined
        return tab.actions.bindCommands({ refresh: () => { void refreshRef.current?.() } })
      }, [tab?.actions])

      // Silent background refresh while panel is visible & tab is in foreground
      useEffect(() => {
        if (!tab?.visible) return undefined
        const id = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return
          if (!busyAction) void refreshRef.current?.({ silent: true })
        }, 8000)
        return () => clearInterval(id)
      }, [tab?.visible, busyAction])

      // Escape key closes card detail view
      useEffect(() => {
        if (!selectedCard) return undefined
        const onKeyDown = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            setSelectedCard(null)
            setActiveTab(detailReturnTab)
          }
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [selectedCard, detailReturnTab])

      const formatActionNotice = (actionName, res) => {
        switch (actionName) {
          case 'memory-pin':
            return res.memory?.importance === 'pinned' ? t('notice.pinned') : t('notice.unpinned')
          case 'memory-forget':
            return t('notice.archived')
          case 'memory-restore':
            return t('notice.restored')
          case 'worker-archive':
            return t('notice.workerArchived')
          case 'worker-restore':
            return t('notice.workerRestored')
          case 'update-config':
            return t('notice.configUpdated')
          case 'reindex':
            return t('notice.reindexed', { count: String(res.indexed ?? 0) })
          case 'deep-sleep':
            return t('notice.deepSleep', {
              promoted: String(res.promoted ?? 0),
              merged: String(res.merged ?? 0),
              archived: String(res.archivedStale ?? 0),
            })
          case 'consolidate':
            if (res.folded) {
              return t('notice.consolidated', {
                nodes: String(res.shadowedNodes ?? 0),
                tokens: String(res.shadowedTokens ?? 0),
              })
            }
            if (res.consolidated) {
              return t('notice.consolidatedOnly', {
                seq: String(res.cutSeq ?? ''),
                episodes: String(res.createdEpisodes?.length ?? 0),
                knowledge: String(res.knowledgeActions?.length ?? 0),
              })
            }
            return t('notice.upToDate')
          default:
            return res.message || null
        }
      }

      const runMaintenanceAction = async (actionName, extra = {}) => {
        setBusyAction(actionName)
        setErrorMsg(null)
        setNotice(null)
        try {
          const res = await callBrainApi({ action: actionName, sessionId, ...extra }, tab?.signal)
          if (!mountedRef.current) return
          const msg = formatActionNotice(actionName, res)
          if (msg) setNotice(msg)
          await refreshAll({ silent: true })
          if (selectedCard && (actionName === 'memory-pin' || actionName === 'memory-forget' || actionName === 'memory-restore')) {
            if (res.memory) setSelectedCard(res.memory)
          }
        } catch (err) {
          if (mountedRef.current) setErrorMsg(err instanceof Error ? err.message : String(err))
        } finally {
          if (mountedRef.current) setBusyAction(null)
        }
      }

      const openCardDetail = (card, originTab) => {
        setDetailReturnTab(originTab)
        setActiveTab('memories')
        setSelectedCard(card)
      }

      const closeCardDetail = () => {
        setSelectedCard(null)
        setActiveTab(detailReturnTab)
      }

      const onTabListKeyDown = (e) => {
        const idx = TABS_ORDER.indexOf(activeTab)
        if (idx === -1) return
        if (e.key === 'ArrowRight') {
          e.preventDefault()
          setActiveTab(TABS_ORDER[(idx + 1) % TABS_ORDER.length])
          setSelectedCard(null)
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault()
          setActiveTab(TABS_ORDER[(idx - 1 + TABS_ORDER.length) % TABS_ORDER.length])
          setSelectedCard(null)
        }
      }

      const kindLabel = k => t(`kind.${k}`)
      const importanceLabel = imp => t(`imp.${imp}`)
      const statusLabel = (st) => {
        if (st === 'active') return t('label.statusActive')
        if (st === 'archived') return t('label.statusArchived')
        if (st === 'superseded') return t('label.statusSuperseded')
        if (st === 'dormant') return t('label.statusDormant')
        return st
      }
      const activityTypeLabel = tp => t(`act.${tp}`)

      // 1. Initial loading
      if (loadingOverview && !overview) {
        return h('div', { className: 'ssa-brain-root' },
          h('div', { className: 'ssa-empty' }, h(BrainIcon, { size: 24 }), h('div', null, t('label.loading'))),
        )
      }

      // 2. Initial fetch failed -> dedicated error state with Retry (never render fake zeroed dashboard)
      if (!overview && errorMsg) {
        return h('div', { className: 'ssa-brain-root' },
          h('div', { className: 'ssa-brain-header' },
            h('div', { className: 'ssa-brain-header-top' },
              h('div', { className: 'ssa-brain-title-wrap' },
                h(BrainIcon, { size: 16 }),
                h('span', { className: 'ssa-brain-name' }, t('tab.label')),
              ),
              h('button', { type: 'button', className: 'ssa-btn', onClick: () => void loadOverview() }, t('btn.retry')),
            ),
          ),
          h('div', { className: 'ssa-empty' },
            h(BrainIcon, { size: 28 }),
            h('div', { style: { fontWeight: 600, color: 'var(--dsw-alias-state-error-primary)' } }, t('error.loadFailed')),
            h('div', { style: { maxWidth: '300px', fontSize: '12px' } }, errorMsg),
            h('button', { type: 'button', className: 'ssa-btn', onClick: () => void loadOverview() }, t('btn.retry')),
          ),
        )
      }

      // 3. Session does not yet have a CharacterSpace
      if (overview && !overview.exists) {
        const isBlankSelfServe = overview.presetId === 'self-serve'
        return h('div', { className: 'ssa-brain-root' },
          h('div', { className: 'ssa-brain-header' },
            h('div', { className: 'ssa-brain-header-top' },
              h('div', { className: 'ssa-brain-title-wrap' },
                h(BrainIcon, { size: 16 }),
                h('span', { className: 'ssa-brain-name' }, t('tab.label')),
              ),
              h('button', { type: 'button', className: 'ssa-btn', onClick: () => void loadOverview() }, t('btn.refresh')),
            ),
          ),
          h('div', { className: 'ssa-empty' },
            h(BrainIcon, { size: 28 }),
            h('div', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } },
              t(isBlankSelfServe ? 'empty.blankSelfServe' : 'empty.notSelfServe'),
            ),
            h('div', { style: { maxWidth: '300px', fontSize: '12px' } },
              t(isBlankSelfServe ? 'empty.blankSelfServeHint' : 'empty.notSelfServeHint'),
            ),
          ),
        )
      }

      const cfg = overview?.config
      const stats = overview?.stats || { total: 0, workerCount: 0 }
      const state = overview?.state || {}
      const cp = overview?.contextPressure

      const pressureText = cp
        ? (cp.contextWindow
            ? `${Math.round((cp.totalTokens / cp.contextWindow) * 100)}% (${formatCompactTokens(cp.totalTokens)})`
            : formatCompactTokens(cp.totalTokens))
        : '—'

      return h('div', { className: 'ssa-brain-root' },
        // Header (two clean rows so narrow panes never crush the title)
        h('div', { className: 'ssa-brain-header' },
          h('div', { className: 'ssa-brain-header-top' },
            h('div', { className: 'ssa-brain-title-wrap' },
              h(BrainIcon, { size: 16 }),
              h('div', { className: 'ssa-brain-name-col' },
                h('div', { className: 'ssa-brain-name', title: cfg?.name || t('tab.label') }, cfg?.name || t('tab.label')),
                h('div', { className: 'ssa-brain-id', title: overview?.characterId || sessionId }, overview?.characterId || sessionId),
              ),
            ),
            h('button', {
              type: 'button',
              className: 'ssa-btn',
              disabled: Boolean(busyAction),
              onClick: () => void refreshAll(),
            }, t('btn.refresh')),
          ),
          !overview?.isWorkerView && h('div', { className: 'ssa-brain-actions' },
            h('button', {
              type: 'button',
              className: 'ssa-btn ssa-btn-primary',
              disabled: Boolean(busyAction),
              onClick: () => void runMaintenanceAction('consolidate'),
            }, busyAction === 'consolidate' ? t('btn.consolidating') : t('btn.consolidate')),
            h('button', {
              type: 'button',
              className: 'ssa-btn',
              disabled: Boolean(busyAction),
              onClick: () => void runMaintenanceAction('deep-sleep'),
            }, busyAction === 'deep-sleep' ? t('btn.sleeping') : t('btn.sleep')),
            h('button', {
              type: 'button',
              className: 'ssa-btn',
              disabled: Boolean(busyAction),
              onClick: () => void runMaintenanceAction('reindex'),
            }, t('btn.reindex')),
          ),
        ),

        // Worker banner / Notice / Error
        overview?.isWorkerView && h('div', { className: 'ssa-banner ssa-banner-info' }, t('label.workerViewBanner')),
        notice && h('div', { className: 'ssa-banner ssa-banner-info', role: 'status' },
          h('span', null, notice),
          h('button', {
            type: 'button',
            className: 'ssa-btn',
            'aria-label': t('btn.close'),
            onClick: () => setNotice(null),
          }, '×'),
        ),
        errorMsg && h('div', { className: 'ssa-banner ssa-banner-error', role: 'alert' },
          h('span', null, errorMsg),
          h('button', {
            type: 'button',
            className: 'ssa-btn',
            'aria-label': t('btn.close'),
            onClick: () => setErrorMsg(null),
          }, '×'),
        ),

        // Sub-navigation tabs
        h('div', {
          className: 'ssa-tabs',
          role: 'tablist',
          'aria-label': t('nav.aria'),
          onKeyDown: onTabListKeyDown,
        },
          TABS_ORDER.map(key =>
            h('button', {
              key,
              type: 'button',
              role: 'tab',
              'aria-selected': activeTab === key,
              'data-active': activeTab === key ? 'true' : 'false',
              className: 'ssa-tab',
              onClick: () => { setActiveTab(key); setSelectedCard(null) },
            }, t(`nav.${key}`)),
          ),
        ),

        // Scrollable body
        h('div', { className: 'ssa-body' },
          // ---- TAB 1: OVERVIEW ----
          activeTab === 'overview' && h(React.Fragment, null,
            h('div', { className: 'ssa-stats-grid' },
              h('div', { className: 'ssa-stat-card' },
                h('div', { className: 'ssa-stat-label' }, t('label.cards')),
                h('div', { className: 'ssa-stat-value' }, String(stats.total)),
              ),
              h('div', { className: 'ssa-stat-card' },
                h('div', { className: 'ssa-stat-label' }, t('label.workers')),
                h('div', { className: 'ssa-stat-value' }, String(stats.workerCount)),
              ),
              h('div', { className: 'ssa-stat-card' },
                h('div', { className: 'ssa-stat-label' }, t('label.cursor')),
                h('div', { className: 'ssa-stat-value' }, state.last_consolidated_seq >= 0 ? `#${state.last_consolidated_seq}` : '—'),
              ),
              h('div', { className: 'ssa-stat-card' },
                h('div', { className: 'ssa-stat-label' }, t('label.context')),
                h('div', { className: 'ssa-stat-value', title: pressureText }, pressureText),
              ),
            ),

            !overview?.isWorkerView && cfg && h('div', { className: 'ssa-section' },
              h('div', { className: 'ssa-section-title' }, t('label.settings')),
              h('div', { className: 'ssa-box' },
                h('div', { className: 'ssa-toggle-row' },
                  h('span', { id: `ssa-lbl-mem-${sessionId}` }, t('label.memoryEnabled')),
                  h('button', {
                    type: 'button',
                    role: 'switch',
                    'aria-labelledby': `ssa-lbl-mem-${sessionId}`,
                    'aria-checked': Boolean(cfg.memory?.enabled),
                    className: 'ssa-switch',
                    disabled: Boolean(busyAction),
                    onClick: () => void runMaintenanceAction('update-config', { patch: { memory: { enabled: !cfg.memory?.enabled } } }),
                  }, h('span', { className: 'ssa-switch-thumb' })),
                ),
                h('div', { className: 'ssa-toggle-row' },
                  h('span', { id: `ssa-lbl-rec-${sessionId}` }, t('label.recallEnabled')),
                  h('button', {
                    type: 'button',
                    role: 'switch',
                    'aria-labelledby': `ssa-lbl-rec-${sessionId}`,
                    'aria-checked': Boolean(cfg.memory?.recall?.enabled),
                    className: 'ssa-switch',
                    disabled: Boolean(busyAction),
                    onClick: () => void runMaintenanceAction('update-config', { patch: { memory: { recall: { enabled: !cfg.memory?.recall?.enabled } } } }),
                  }, h('span', { className: 'ssa-switch-thumb' })),
                ),
                h('div', { className: 'ssa-toggle-row' },
                  h('span', { id: `ssa-lbl-wk-${sessionId}` }, t('label.workersEnabled')),
                  h('button', {
                    type: 'button',
                    role: 'switch',
                    'aria-labelledby': `ssa-lbl-wk-${sessionId}`,
                    'aria-checked': Boolean(cfg.capabilities?.workers?.enabled),
                    className: 'ssa-switch',
                    disabled: Boolean(busyAction),
                    onClick: () => void runMaintenanceAction('update-config', { patch: { capabilities: { workers: { enabled: !cfg.capabilities?.workers?.enabled } } } }),
                  }, h('span', { className: 'ssa-switch-thumb' })),
                ),
              ),
            ),

            h('div', { className: 'ssa-section' },
              h('div', { className: 'ssa-section-title' }, `${t('label.openLoops')} (${(overview?.openLoops || []).length})`),
              (overview?.openLoops || []).length === 0
                ? h('div', { className: 'ssa-box', style: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px' } }, t('empty.loops'))
                : h('div', { className: 'ssa-list' },
                    (overview.openLoops || []).map(loop =>
                      h('div', { key: loop.id, className: 'ssa-card' },
                        h('div', { className: 'ssa-card-head' },
                          h('button', {
                            type: 'button',
                            className: 'ssa-card-title-btn',
                            onClick: () => openCardDetail(loop, 'overview'),
                          }, loop.title),
                          !overview.isWorkerView && h('button', {
                            type: 'button',
                            className: 'ssa-btn',
                            disabled: Boolean(busyAction),
                            onClick: () => void runMaintenanceAction('memory-forget', { id: loop.id, reason: 'marked done from Brain panel' }),
                          }, t('btn.done')),
                        ),
                        h('div', { className: 'ssa-card-summary' }, loop.summary),
                      ),
                    ),
                  ),
            ),

            h('div', { className: 'ssa-section' },
              h('div', { className: 'ssa-section-title' }, t('label.workingMemory')),
              h('div', { className: 'ssa-box' },
                h('pre', { className: 'ssa-pre' }, overview?.workingMemory || '—'),
              ),
            ),
          ),

          // ---- TAB 2: MEMORIES ----
          activeTab === 'memories' && h(React.Fragment, null,
            selectedCard
              ? h('div', { className: 'ssa-section' },
                  h('div', { className: 'ssa-card' },
                    h('div', { className: 'ssa-card-head' },
                      h('div', { style: { fontWeight: 600, fontSize: '14px' } }, selectedCard.title),
                      h('button', { type: 'button', className: 'ssa-btn', onClick: closeCardDetail }, t('btn.back')),
                    ),
                    h('div', { className: 'ssa-badges' },
                      h('span', { className: 'ssa-badge' }, kindLabel(selectedCard.kind)),
                      h('span', { className: `ssa-badge ${selectedCard.importance === 'pinned' ? 'ssa-badge-pinned' : ''}` }, importanceLabel(selectedCard.importance)),
                      h('span', { className: 'ssa-badge' }, statusLabel(selectedCard.status)),
                      h('span', { className: 'ssa-badge' }, selectedCard.id),
                      h('span', { className: 'ssa-badge' }, `${t('label.recalls')}: ${selectedCard.recall_count || 0}`),
                    ),
                    h('pre', { className: 'ssa-pre', style: { marginTop: '6px' } }, selectedCard.body || selectedCard.summary),
                    (selectedCard.tags || []).length > 0 && h('div', { className: 'ssa-card-meta' },
                      `${t('label.tags')}: ${selectedCard.tags.join(', ')}`,
                    ),
                    (selectedCard.entities || []).length > 0 && h('div', { className: 'ssa-card-meta' },
                      `${t('label.entities')}: ${selectedCard.entities.join(', ')}`,
                    ),
                    selectedCard.superseded_by && h('div', { className: 'ssa-card-meta' },
                      `${t('label.supersededBy')}: ${selectedCard.superseded_by}`,
                    ),
                    h('div', { className: 'ssa-card-meta' },
                      `${t('label.updatedAt')}: ${formatTimeShort(selectedCard.updated_at)}`,
                    ),
                    (selectedCard.source_refs || []).length > 0 && h('div', { className: 'ssa-card-meta' },
                      `${t('label.sourceRefs')}: ${selectedCard.source_refs.map(r => `${r.session_id}@${r.seq_start}-${r.seq_end}`).join(', ')}`,
                    ),
                    !overview?.isWorkerView && h('div', { className: 'ssa-brain-actions', style: { marginTop: '6px' } },
                      h('button', {
                        type: 'button',
                        className: 'ssa-btn',
                        disabled: Boolean(busyAction),
                        onClick: () => void runMaintenanceAction('memory-pin', { id: selectedCard.id }),
                      }, selectedCard.importance === 'pinned' ? t('btn.unpin') : t('btn.pin')),
                      selectedCard.status === 'active'
                        ? h('button', {
                            type: 'button',
                            className: 'ssa-btn ssa-btn-danger',
                            disabled: Boolean(busyAction),
                            onClick: () => void runMaintenanceAction('memory-forget', { id: selectedCard.id }),
                          }, t('btn.archive'))
                        : h('button', {
                            type: 'button',
                            className: 'ssa-btn',
                            disabled: Boolean(busyAction),
                            onClick: () => void runMaintenanceAction('memory-restore', { id: selectedCard.id }),
                          }, t('btn.restore')),
                    ),
                  ),
                )
              : h(React.Fragment, null,
                  h('div', { className: 'ssa-search-bar' },
                    h('input', {
                      type: 'search',
                      className: 'ssa-input',
                      'aria-label': t('search.aria'),
                      value: searchInput,
                      placeholder: t('search.placeholder'),
                      onChange: e => setSearchInput(e.target.value),
                    }),
                  ),
                  h('div', { className: 'ssa-chips' },
                    ['active', 'superseded', 'archived'].map(st =>
                      h('button', {
                        key: st,
                        type: 'button',
                        className: 'ssa-chip',
                        'aria-pressed': statusFilter === st,
                        'data-active': statusFilter === st ? 'true' : 'false',
                        onClick: () => setStatusFilter(st),
                      }, statusLabel(st)),
                    ),
                  ),
                  h('div', { className: 'ssa-chips' },
                    ['all', 'episode', 'project', 'preference', 'rule', 'fact', 'person', 'domain', 'profile', 'loop'].map(k =>
                      h('button', {
                        key: k,
                        type: 'button',
                        className: 'ssa-chip',
                        'aria-pressed': kindFilter === k,
                        'data-active': kindFilter === k ? 'true' : 'false',
                        onClick: () => setKindFilter(k),
                      }, k === 'all' ? t('label.allKinds') : kindLabel(k)),
                    ),
                  ),
                  loadingMemories
                    ? h('div', { className: 'ssa-empty' }, t('label.loadingTab'))
                    : memories.length === 0
                      ? h('div', { className: 'ssa-empty' }, t('empty.memories'))
                      : h('div', { className: 'ssa-list' },
                          memories.map(m =>
                            h('div', { key: m.id, className: 'ssa-card' },
                              h('div', { className: 'ssa-card-head' },
                                h('button', {
                                  type: 'button',
                                  className: 'ssa-card-title-btn',
                                  onClick: () => openCardDetail(m, 'memories'),
                                }, m.title),
                                h('div', { className: 'ssa-badges' },
                                  h('span', { className: 'ssa-badge' }, kindLabel(m.kind)),
                                  m.importance === 'pinned' && h('span', { className: 'ssa-badge ssa-badge-pinned' }, importanceLabel('pinned')),
                                ),
                              ),
                              h('div', { className: 'ssa-card-summary' }, m.summary),
                              h('div', { className: 'ssa-card-meta' },
                                h('span', null, `${formatTimeShort(m.updated_at)} · ${t('label.recalls')} ${m.recall_count || 0}`),
                                !overview?.isWorkerView && h('div', { className: 'ssa-brain-actions' },
                                  h('button', {
                                    type: 'button',
                                    className: 'ssa-btn',
                                    disabled: Boolean(busyAction),
                                    onClick: () => void runMaintenanceAction('memory-pin', { id: m.id }),
                                  }, m.importance === 'pinned' ? t('btn.unpin') : t('btn.pin')),
                                  m.status === 'active'
                                    ? h('button', {
                                        type: 'button',
                                        className: 'ssa-btn ssa-btn-danger',
                                        disabled: Boolean(busyAction),
                                        onClick: () => void runMaintenanceAction('memory-forget', { id: m.id }),
                                      }, t('btn.archive'))
                                    : h('button', {
                                        type: 'button',
                                        className: 'ssa-btn',
                                        disabled: Boolean(busyAction),
                                        onClick: () => void runMaintenanceAction('memory-restore', { id: m.id }),
                                      }, t('btn.restore')),
                                ),
                              ),
                            ),
                          ),
                        ),
                ),
          ),

          // ---- TAB 3: WORKERS ----
          activeTab === 'workers' && (
            (overview?.workers || []).length === 0
              ? h('div', { className: 'ssa-empty' }, t('empty.workers'))
              : h('div', { className: 'ssa-list' },
                  (overview.workers || []).map(w =>
                    h('div', { key: w.worker_name, className: 'ssa-card' },
                      h('div', { className: 'ssa-card-head' },
                        h('div', null,
                          h('div', { style: { fontWeight: 600 } }, w.worker_name),
                          h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, w.topic),
                        ),
                        h('span', { className: `ssa-badge ${w.status === 'active' ? 'ssa-badge-active' : ''}` }, statusLabel(w.status)),
                      ),
                      w.last_summary && h('div', { className: 'ssa-card-summary' }, w.last_summary),
                      h('div', { className: 'ssa-card-meta' },
                        h('span', null, `${t('label.cwd')}: ${w.cwd || t('label.inherit')} · ${formatTimeShort(w.last_active_at)}`),
                        !overview?.isWorkerView && (
                          w.status !== 'archived'
                            ? h('button', {
                                type: 'button',
                                className: 'ssa-btn ssa-btn-danger',
                                disabled: Boolean(busyAction),
                                onClick: () => void runMaintenanceAction('worker-archive', { workerName: w.worker_name }),
                              }, t('btn.archive'))
                            : h('button', {
                                type: 'button',
                                className: 'ssa-btn',
                                disabled: Boolean(busyAction),
                                onClick: () => void runMaintenanceAction('worker-restore', { workerName: w.worker_name }),
                              }, t('btn.restore'))
                        ),
                      ),
                    ),
                  ),
                )
          ),

          // ---- TAB 4: ACTIVITY LOG ----
          activeTab === 'activity' && h(React.Fragment, null,
            h('div', { className: 'ssa-chips' },
              ['all', 'recall', 'consolidate', 'compact', 'worker', 'deep-sleep', 'memory', 'character', 'error'].map(tp =>
                h('button', {
                  key: tp,
                  type: 'button',
                  className: 'ssa-chip',
                  'aria-pressed': activityFilter === tp,
                  'data-active': activityFilter === tp ? 'true' : 'false',
                  onClick: () => setActivityFilter(tp),
                }, tp === 'all' ? t('label.allKinds') : activityTypeLabel(tp)),
              ),
            ),
            loadingActivity
              ? h('div', { className: 'ssa-empty' }, t('label.loadingTab'))
              : activity.length === 0
                ? h('div', { className: 'ssa-empty' }, t('empty.activity'))
                : h('div', { className: 'ssa-list' },
                    activity.map(ev =>
                      h('div', { key: ev.id, className: 'ssa-activity-row' },
                        h('span', {
                          className: 'ssa-activity-dot',
                          style: { background: ACTIVITY_COLORS[ev.type] || 'var(--dsw-alias-label-tertiary)' },
                        }),
                        h('div', { className: 'ssa-activity-content' },
                          h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center' } },
                            h('span', { className: 'ssa-badge' }, activityTypeLabel(ev.type)),
                            h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' } }, formatTimeShort(ev.time)),
                          ),
                          h('div', { style: { marginTop: '4px', fontSize: '12px', wordBreak: 'break-word' } }, ev.summary),
                        ),
                      ),
                    ),
                  ),
          ),
        ),
      )
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs'],
      apply(ctx) {
        const t = ctx.locale.bind(LOCALE_NS)

        // Inject stylesheet once into <head> and clean up on plugin unload
        ctx.effect(() => {
          if (typeof document === 'undefined') return undefined
          let styleEl = document.getElementById(STYLE_ID)
          if (!styleEl) {
            styleEl = document.createElement('style')
            styleEl.id = STYLE_ID
            styleEl.textContent = STYLES
            document.head.appendChild(styleEl)
          }
          return () => {
            if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl)
          }
        }, 'self-serve-brain: styles')

        ctx.effect(() => ctx.locale.register(LOCALE_NS, { en: DICT_EN, zh: DICT_ZH }), 'self-serve-brain: locale')
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          priority: 'extension',
          title: () => t('tab.label'),
          guide: [{
            id: 'brain',
            order: 15,
            title: () => t('guide.title'),
            description: () => t('guide.description'),
            icon: BrainIcon,
          }],
        }), 'self-serve-brain: tab type')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab', key: TAB_ID, locale: LOCALE_NS },
          BrainPanelBody,
        )), 'self-serve-brain: tab body')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register(
          { name: 'sidebar.right.pane.tab.title', key: TAB_ID, locale: LOCALE_NS },
          BrainTabTitle,
        )), 'self-serve-brain: tab title')
      },
    }
  },
})
