import { AgentSessionForkSourceError, agentSessionForkService } from '@data/services/AgentSessionForkService'
import { AgentSessionForkError, type RuntimeForkProbeCandidate } from '@main/ai/runtime/fork'
import { isAgentSessionForkFailureReason, type AgentSessionForkAvailabilityDecision } from '@shared/ai/agentSessionFork'

import type { AgentSessionRuntimeDriver } from '../../runtime/types'
import { prepareForkGroup, prepareForkSource } from './AgentSessionForkOperations'

const unknown: AgentSessionForkAvailabilityDecision = { enabled: null, reason: 'operation_failed' }

function decision(error: unknown): AgentSessionForkAvailabilityDecision {
  if (
    (error instanceof AgentSessionForkError || error instanceof AgentSessionForkSourceError) &&
    isAgentSessionForkFailureReason(error.reason) &&
    error.reason !== 'operation_failed'
  )
    return { enabled: false, reason: error.reason }
  return unknown
}

type Request = {
  messageId: string
  prepared: ReturnType<typeof prepareForkSource>
  candidates: RuntimeForkProbeCandidate[]
}

export async function getForkAvailability(sourceSessionId: string, messageIds: readonly string[]) {
  const ids = [...new Set(messageIds)]
  const results = new Map<string, AgentSessionForkAvailabilityDecision>()
  const batches = new Map<AgentSessionRuntimeDriver, Request[]>()
  for (const messageId of ids) {
    try {
      const prepared = prepareForkSource(sourceSessionId, messageId)
      const { driver, source, groups } = prepared
      if (!driver?.probeFork || !groups.length) continue
      const candidates = groups.map((group) => {
        const { selected, checkpoints } = prepareForkGroup(driver, group)
        return {
          messageId: group.rows.at(-1)!.id,
          checkpoint: selected.anchor.checkpoint,
          checkpoints,
          cwd: source.environment?.path ?? source.workspace.path
        }
      })
      const batch = batches.get(driver) ?? []
      batch.push({ messageId, prepared, candidates })
      batches.set(driver, batch)
    } catch (error) {
      results.set(messageId, decision(error))
    }
  }
  for (const [driver, batch] of batches) {
    let probed: ReadonlyMap<string, AgentSessionForkAvailabilityDecision>
    try {
      const unique = new Map(batch.flatMap(({ candidates }) => candidates.map((c) => [c.messageId, c] as const)))
      probed = await driver.probeFork!([...unique.values()])
    } catch {
      probed = new Map()
    }
    for (const { messageId, candidates, prepared } of batch) {
      try {
        const current = agentSessionForkService.read(sourceSessionId, messageId, prepared.excludedIds)
        const source = prepared.source
        if (
          current.agent.type !== source.agent.type ||
          current.agent.id !== source.agent.id ||
          current.workspace.id !== source.workspace.id ||
          current.workspace.path !== source.workspace.path ||
          current.environment?.id !== source.environment?.id ||
          current.environment?.path !== source.environment?.path ||
          current.environment?.releasedAt !== source.environment?.releasedAt ||
          current.session.model !== source.session.model ||
          JSON.stringify(current.session.localModel) !== JSON.stringify(source.session.localModel) ||
          JSON.stringify(current.contexts) !== JSON.stringify(source.contexts) ||
          JSON.stringify(current.messages) !== JSON.stringify(source.messages)
        )
          throw new AgentSessionForkSourceError('source_changed')
        const decisions = candidates.map((c) => probed.get(c.messageId) ?? unknown)
        results.set(
          messageId,
          decisions.find((d) => d.enabled === false) ??
            (decisions.every((d) => d.enabled) ? { enabled: true } : unknown)
        )
      } catch (error) {
        results.set(messageId, decision(error))
      }
    }
  }
  return { items: ids.map((messageId) => ({ messageId, availability: results.get(messageId) ?? unknown })) }
}
