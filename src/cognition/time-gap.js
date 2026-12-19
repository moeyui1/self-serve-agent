/**
 * Time-Gap & Topic-Continuity Awareness utilities.
 *
 * A single-session infinite character lives across hours, days, and weeks.
 * When a long silence separates two turns (default: >= 6 hours), treating the
 * stale pre-gap turn as active "recent context" or "hot tail" causes:
 *  - Associative recall to get biased by yesterday's unrelated topic;
 *  - Recent-turn cooldowns to block legitimate re-entry into an older topic;
 *  - Cooled conversations from yesterday to sit unconsolidated inside `hotTailTurns`;
 *  - The main model to awkwardly drag finished threads into a brand-new conversation.
 */

import { localIsoNow } from '../memory/types.js'

const IGNORED_GAP_SOURCE_KINDS = new Set([
  'compact-checkpoint',
  'self-serve-recall',
  'runtime-context',
  'time-context',
  'ptc-mode',
  'repeat-tool-reminder',
  'working-directory',
  'tool-registry',
])

/**
 * Format an elapsed millisecond duration concisely (e.g. "6h 15m", "1d 4h").
 * @param {number} ms
 * @returns {string}
 */
export function formatDurationHuman(ms) {
  const totalMinutes = Math.max(0, Math.floor(Number(ms || 0) / 60_000))
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const mins = totalMinutes % 60
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
  return `${mins}m`
}

/**
 * Find the timestamp (epoch ms) of the most recent real conversation event
 * (human `user/message` or `assistant/message`) currently recorded in `session`.
 * @param {any} session
 * @returns {number | null}
 */
export function getLastConversationEventTime(session) {
  if (!session) return null
  const nodes = session.surface?.nodes
  if (Array.isArray(nodes) && nodes.length > 0) {
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      let ev
      try { ev = session.eventAt(nodes[i]) } catch { continue }
      const ts = extractConversationEventTimestamp(ev)
      if (ts !== null) return ts
    }
  }
  const total = Number(session.seq || 0)
  for (let s = total - 1; s >= Math.max(0, total - 80); s -= 1) {
    let ev
    try { ev = session.eventAt(s) } catch { continue }
    const ts = extractConversationEventTimestamp(ev)
    if (ts !== null) return ts
  }
  return null
}

function extractConversationEventTimestamp(ev) {
  if (!ev || typeof ev !== 'object') return null
  if (ev.type === 'assistant/message') {
    return parseEventTime(ev.time)
  }
  if (ev.type === 'user/message') {
    const kind = ev.data?.source?.kind
    if (kind && IGNORED_GAP_SOURCE_KINDS.has(kind)) return null
    return parseEventTime(ev.time)
  }
  return null
}

/**
 * Parse a DSH SessionEvent `time` field (epoch ms number or ISO string) into epoch ms.
 * @param {any} raw
 * @returns {number | null}
 */
export function parseEventTime(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

/**
 * Compute elapsed wall-clock time since the previous real conversation message.
 * @param {any} session
 * @param {number} [nowMs]
 * @returns {{ elapsedMs: number, lastEventTime: number, formatted: string } | null}
 */
export function computeElapsedSinceLastTurn(session, nowMs = Date.now()) {
  const lastEventTime = getLastConversationEventTime(session)
  if (lastEventTime === null) return null
  const elapsedMs = Math.max(0, nowMs - lastEventTime)
  return {
    elapsedMs,
    lastEventTime,
    formatted: formatDurationHuman(elapsedMs),
  }
}

/**
 * Whether `elapsedMs` meets or exceeds the configured topic-break gap threshold in hours.
 * @param {number | null | undefined} elapsedMs
 * @param {number} gapHours
 * @returns {boolean}
 */
export function isLongTimeGap(elapsedMs, gapHours = 6) {
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return false
  const thresholdMs = Math.max(1, Number(gapHours) || 6) * 3_600_000
  return elapsedMs >= thresholdMs
}

/**
 * Format a concise separator line for consolidator transcripts whenever two adjacent
 * events are separated by a notable pause (default >= 2 hours).
 * @param {number} gapMs
 * @param {number} nextEventTimeMs
 * @returns {string}
 */
export function formatTranscriptTimeGapMarker(gapMs, nextEventTimeMs) {
  const localStamp = localIsoNow(new Date(nextEventTimeMs)).replace('T', ' ').slice(0, 16)
  return `--- [TIME GAP: ${formatDurationHuman(gapMs)} | resumed at ${localStamp}] ---`
}

/**
 * Build a lightweight, non-intrusive context notice injected on the first turn after
 * a notable silence (>= topicBreakGapHours) so the main character uses the elapsed
 * time accurately for BOTH new topics and time-dependent follow-ups (e.g. "observe overnight").
 * @param {number} elapsedMs
 * @returns {string}
 */
export function buildTimeGapNotice(elapsedMs) {
  const dur = formatDurationHuman(elapsedMs)
  return [
    '<time-gap-notice>',
    `It has been ${dur} since the previous conversation turn.`,
    '- If the user is starting a new or unrelated topic, switch cleanly without awkwardly dragging back the previous thread.',
    `- If the user is following up on a prior time-dependent thread (e.g. "observe for a while", "check back later", or an ongoing experiment/open loop), factor in that ${dur} has elapsed when interpreting status, time ranges, or next steps.`,
    '</time-gap-notice>',
  ].join('\n')
}
