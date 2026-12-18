/**
 * Helper for auxiliary cognitive LLM calls (`ctx.llm.stream`) that expect
 * structured JSON outputs (query expansion, reranking, consolidation, deep sleep).
 *
 * Route resolution priority:
 *   1. character.models.cognitive (explicit override)
 *   2. explicitSelection (current step's modelSelection)
 *   3. live agent route (agent.model.current() -> session.requestHeader().config -> agent.options)
 *   4. persisted state.last_model_route (survives restarts & offline Deep Sleep)
 *   5. DSH profile default model (`ctx.agentDefaultModel.currentSelection()`)
 *
 * Automatically selects the lowest supported reasoning effort (when not explicitly
 * configured) and generous output token headroom so thinking models do not starve JSON output.
 */

/** Cache of lowest supported reasoningEffort per `provider/model`. */
const lowestEffortCache = new Map()

/**
 * Resolve the LLM `{ provider, model, reasoningEffort?, explicitEffort? }` route for a cognitive call.
 * @param {any} space - CharacterSpace
 * @param {any} [agent] - Optional live DSH Agent
 * @param {any} [explicitSelection] - Optional step modelSelection
 * @param {any} [ctx] - Optional Cordis Context for `agentDefaultModel` fallback
 * @returns {{ provider: string, model: string, reasoningEffort?: string, explicitEffort?: boolean } | null}
 */
export function resolveCognitiveRoute(space, agent, explicitSelection, ctx) {
  const cog = space?.config?.models?.cognitive
  if (cog && typeof cog.provider === 'string' && cog.provider.trim() && typeof cog.model === 'string' && cog.model.trim()) {
    const effort = typeof cog.reasoningEffort === 'string' && cog.reasoningEffort.trim() ? cog.reasoningEffort.trim() : undefined
    return {
      provider: cog.provider.trim(),
      model: cog.model.trim(),
      ...(effort ? { reasoningEffort: effort, explicitEffort: true } : {}),
    }
  }
  if (explicitSelection && explicitSelection.provider && explicitSelection.model) {
    return {
      provider: explicitSelection.provider,
      model: explicitSelection.model,
    }
  }
  const current = agent?.model?.current?.()
  if (current && current.provider && current.model) {
    return {
      provider: current.provider,
      model: current.model,
    }
  }
  const headerCfg = agent?.session?.requestHeader?.()?.config
  if (headerCfg && headerCfg.provider && headerCfg.model) {
    return { provider: headerCfg.provider, model: headerCfg.model }
  }
  if (agent?.options?.provider && agent?.options?.model) {
    return { provider: agent.options.provider, model: agent.options.model }
  }
  const persisted = space?.state?.last_model_route
  if (persisted && persisted.provider && persisted.model) {
    return { provider: persisted.provider, model: persisted.model }
  }
  try {
    const defSel = ctx?.get?.('agentDefaultModel')?.currentSelection?.()
    if (defSel && defSel.provider && defSel.model) {
      return { provider: defSel.provider, model: defSel.model }
    }
  } catch { /* ignore */ }
  return null
}

/**
 * Look up the lowest selectable reasoning effort for a route (cached), so
 * lightweight auxiliary JSON calls don't waste thousands of thinking tokens.
 * @param {any} llm
 * @param {{ provider: string, model: string, reasoningEffort?: string, explicitEffort?: boolean }} route
 * @param {AbortSignal} [signal]
 * @returns {Promise<string | undefined>}
 */
async function resolveLowestReasoningEffort(llm, route, signal) {
  if (route.explicitEffort && route.reasoningEffort) return route.reasoningEffort
  const key = `${route.provider}/${route.model}`
  if (lowestEffortCache.has(key)) return lowestEffortCache.get(key)
  if (typeof llm?.resolveModelInfo !== 'function') return undefined
  try {
    const info = await llm.resolveModelInfo(route.provider, route.model, signal)
    const efforts = info?.reasoning?.efforts
    const lowest = Array.isArray(efforts) && efforts.length > 0 && typeof efforts[0]?.id === 'string'
      ? efforts[0].id
      : undefined
    lowestEffortCache.set(key, lowest)
    return lowest
  } catch {
    return undefined
  }
}

/**
 * Collect plain text from a `ctx.llm.stream()` async iterable.
 * Supports DSH's canonical `StreamChunk` vocabulary (`text-delta`, `block-end`, `finish`).
 * @param {AsyncIterable<any>} stream
 * @returns {Promise<{ text: string, usage?: any, finish?: any }>}
 */
async function collectStreamText(stream) {
  let text = ''
  let blockEndText = ''
  let usage
  let finish
  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta') {
      if (typeof chunk.text === 'string') text += chunk.text
      else if (typeof chunk.delta === 'string') text += chunk.delta
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
      blockEndText += chunk.block.text
    } else if (chunk.type === 'text' && typeof chunk.text === 'string') {
      text += chunk.text
    } else if (chunk.type === 'usage' && chunk.usage) {
      usage = chunk.usage
    } else if (chunk.type === 'finish') {
      finish = chunk.reason || chunk.finish || chunk
      if (chunk.usage) usage = chunk.usage
    }
  }
  if (finish && (finish.kind === 'error' || finish.kind === 'aborted')) {
    const msg = finish.failure?.message || `LLM cognitive call finished with ${finish.kind}`
    throw new Error(msg)
  }
  const combined = text || blockEndText
  if (finish?.kind === 'max-tokens' && !combined.trim()) {
    throw new Error('LLM cognitive call hit max-tokens before producing text output (reasoning token exhaustion)')
  }
  return { text: combined, usage, finish }
}

/**
 * Extract and parse a JSON object/array from raw LLM output (handles fenced ```json blocks and stray prose).
 * @param {string} raw
 * @returns {any}
 */
export function extractJsonFromText(raw) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) throw new Error('empty LLM JSON output')

  // 1. Direct parse
  try { return JSON.parse(trimmed) } catch { /* continue */ }

  // 2. Markdown code fence ```json ... ```
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenceMatch && fenceMatch[1]) {
    try { return JSON.parse(fenceMatch[1].trim()) } catch { /* continue */ }
  }

  // 3. First balanced `{ ... }` or `[ ... ]`
  const startObj = trimmed.indexOf('{')
  const startArr = trimmed.indexOf('[')
  const start = startObj === -1 ? startArr : (startArr === -1 ? startObj : Math.min(startObj, startArr))
  if (start !== -1) {
    const open = trimmed[start]
    const close = open === '{' ? '}' : ']'
    let depth = 0
    let inStr = false
    let escape = false
    for (let i = start; i < trimmed.length; i += 1) {
      const ch = trimmed[i]
      if (inStr) {
        if (escape) escape = false
        else if (ch === '\\') escape = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === open) depth += 1
      else if (ch === close) {
        depth -= 1
        if (depth === 0) {
          const candidate = trimmed.slice(start, i + 1)
          return JSON.parse(candidate)
        }
      }
    }
  }

  throw new Error(`unable to parse JSON from LLM output: ${trimmed.slice(0, 180)}`)
}

/**
 * Run a structured-JSON cognitive LLM request via `ctx.llm.stream()`.
 * Retries once with an explicit repair prompt if the first response fails JSON parsing.
 *
 * @param {any} llm - DSH `ctx.llm` service (must provide `.stream(options)`)
 * @param {{
 *   route: { provider: string, model: string, reasoningEffort?: string, explicitEffort?: boolean },
 *   system: string,
 *   user: string,
 *   maxTokens?: number,
 *   sessionId?: string,
 *   signal?: AbortSignal,
 * }} params
 * @returns {Promise<{ data: any, rawText: string, usage?: any }>}
 */
export async function callCognitiveJson(llm, params) {
  if (!llm || typeof llm.stream !== 'function') {
    throw new Error('ctx.llm.stream is unavailable')
  }
  const { route, system, user, maxTokens = 8192, sessionId, signal } = params
  const reasoningEffort = await resolveLowestReasoningEffort(llm, route, signal)
  const baseMessages = [
    { role: 'user', content: [{ type: 'text', text: user }] },
  ]

  const runOnce = async (messages) => {
    signal?.throwIfAborted()
    const options = {
      provider: route.provider,
      model: route.model,
      system,
      messages,
      maxTokens,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(signal ? { signal } : {}),
    }
    return collectStreamText(llm.stream(options))
  }

  const first = await runOnce(baseMessages)
  try {
    return { data: extractJsonFromText(first.text), rawText: first.text, usage: first.usage }
  } catch (parseErr) {
    signal?.throwIfAborted()
    const repairMessages = [
      ...baseMessages,
      { role: 'assistant', content: [{ type: 'text', text: first.text || '(empty)' }] },
      {
        role: 'user',
        content: [{
          type: 'text',
          text: `Your previous response was not valid JSON (${parseErr instanceof Error ? parseErr.message : String(parseErr)}). Return ONLY a valid JSON object matching the requested schema, with no extra prose or markdown.`,
        }],
      },
    ]
    const second = await runOnce(repairMessages)
    return { data: extractJsonFromText(second.text), rawText: second.text, usage: second.usage }
  }
}

/**
 * Extract the content blocks array from ANY DSH SessionEvent.
 * Crucial: in DSH logs, `assistant/message` stores `{ turn, step, message: { content } }`,
 * whereas `user/message` and `tool/result` store `{ content }`.
 * @param {any} ev
 * @returns {any}
 */
export function extractEventContent(ev) {
  if (!ev || typeof ev !== 'object') return undefined
  if (ev.type === 'assistant/message') {
    return ev.data?.message?.content ?? ev.data?.content
  }
  return ev.data?.content ?? ev.data?.message?.content
}

/**
 * Extract plain readable text from a DSH `Message` or `ContentBlock[]`.
 * @param {any} content
 * @returns {string}
 */
export function extractPlainTextFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block.type === 'image') {
      parts.push('[image]')
    } else if (block.type === 'file') {
      parts.push(`[file: ${block.attachment?.name || 'attachment'}]`)
    } else if (block.type === 'tool-call') {
      parts.push(`[tool_call ${block.name || ''}]`)
    }
  }
  return parts.join('\n').trim()
}
