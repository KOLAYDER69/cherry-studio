import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { allocateDurableBackendTx } from '@main/ai/runtime/piDurable/durableContext'
import { PiDurableRuntimeDriver } from '@main/ai/runtime/piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'

import { getForkAvailability } from '../availability'

describe('fork availability', () => {
  const dbh = setupTestDatabase()
  let sessionId: string
  beforeEach(() => {
    const agentId = randomUUID(),
      workspaceId = randomUUID()
    sessionId = randomUUID()
    runtimeDriverRegistry.register(new PiDurableRuntimeDriver())
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, type: 'pi-durable', name: 'Agent', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Workspace', path: '/workspace', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId, workspaceId, name: 'Source', orderKey: 'a0' })
      .run()
  })
  afterEach(() => runtimeDriverRegistry.clearForTest())
  it('reports legacy, non-boundary and missing messages independently and deduplicates', async () => {
    const assistant = randomUUID(),
      user = randomUUID(),
      missing = randomUUID()
    for (const [id, role] of [
      [assistant, 'assistant'],
      [user, 'user']
    ] as const) {
      agentSessionMessageService.saveMessage({
        sessionId,
        message: { id, role, status: 'success', data: { parts: [] } }
      })
    }
    expect(await getForkAvailability(sessionId, [assistant, user, missing, assistant])).toEqual({
      items: [
        { messageId: assistant, availability: { enabled: false, reason: 'legacy_history' } },
        { messageId: user, availability: { enabled: false, reason: 'not_turn_boundary' } },
        { messageId: missing, availability: { enabled: false, reason: 'source_missing' } }
      ]
    })
  })
  function savePrefix() {
    const backendId = allocateDurableBackendTx(dbh.db).id
    const context = contexts.reserveBranchTx(dbh.db, {
      sessionId,
      runtimeKind: 'pi-durable',
      nativeThreadId: '1',
      durableStoreId: backendId,
      status: 'active'
    })
    return ['2', '3'].map(
      (entryId) =>
        agentSessionMessageService.saveMessage({
          sessionId,
          contextId: context.id,
          runtimeAnchor: { checkpoint: { runtime: 'pi-durable', backendId, conversationId: '1', entryId } },
          message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: entryId }] } }
        }).id
    )
  }

  it('keeps unresolved probes clickable alongside confirmed results', async () => {
    const [first, second] = savePrefix()
    const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
    driver.probeFork = async () => new Map([[first, { enabled: true }]])
    expect((await getForkAvailability(sessionId, [first, second])).items).toEqual([
      { messageId: first, availability: { enabled: true } },
      { messageId: second, availability: { enabled: null, reason: 'operation_failed' } }
    ])
    delete driver.probeFork
    expect((await getForkAvailability(sessionId, [first])).items[0].availability).toEqual({
      enabled: null,
      reason: 'operation_failed'
    })
  })

  it('disables a reply when an earlier native group is missing even if the last is unknown', async () => {
    const [, earlier] = savePrefix()
    const [, last] = savePrefix()
    const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
    driver.probeFork = async (candidates) =>
      new Map(
        candidates
          .filter((c) => c.messageId === earlier)
          .map((c) => [c.messageId, { enabled: false as const, reason: 'history_missing' as const }])
      )
    expect((await getForkAvailability(sessionId, [last])).items).toEqual([
      { messageId: last, availability: { enabled: false, reason: 'history_missing' } }
    ])
  })

  it('uses the complete product prefix and detects workspace changes during probing', async () => {
    const [, second] = savePrefix()
    const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
    let entries: unknown[] = []
    driver.probeFork = async (candidates) => {
      entries = candidates[0].checkpoints.map((checkpoint) => checkpoint.entryId)
      const session = dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, sessionId)).get()!
      dbh.db
        .update(agentWorkspaceTable)
        .set({ path: '/changed' })
        .where(eq(agentWorkspaceTable.id, session.workspaceId))
        .run()
      return new Map([[second, { enabled: true }]])
    }
    expect(await getForkAvailability(sessionId, [second])).toEqual({
      items: [{ messageId: second, availability: { enabled: false, reason: 'source_changed' } }]
    })
    expect(entries).toEqual(['2', '3'])
  })
})
