/**
 * sessions.delete delegation through session persistence. The agent factory is
 * the structural stub shared with the other session unaries; a provided mock
 * sessionPersistence records deletions. Live sessions are refused before
 * persistence is touched, and unknown cold ids answer session-not-found
 * without writing.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'

const sid = (id: string): SessionId => id as SessionId

let nextRpc = 1
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`del-${String(nextRpc++)}`), payload }
}

async function composed(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  // Store-backed structural factory: create builds the session with the
  // forwarded seed/meta and registers an idle agent stub over it.
  ctx.agents.setFactory({
    createAgent: (ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> => {
      const session = ctx.sessions.create(options.sessionId, {
        ...options.seed === undefined ? {} : { seed: [...options.seed] },
        ...options.meta === undefined ? {} : { meta: options.meta },
      })
      const agent = { id: session.id, session, status: 'idle', ctx: ownerCtx } as Agent
      ctx.agents.register(agent)
      return Promise.resolve({ agent, dispose: () => Promise.resolve() })
    },
    resume: () => Promise.reject(new Error('resume must not run: every source is attached')),
  })
  return ctx
}

/** Register one live agent (its session is attached, so deletion must refuse it). */
function liveAgent(ctx: Context, id: string): Session {
  const session = ctx.sessions.create(sid(id), { meta: { cwd: '/proj' } })
  ctx.agents.register({ id: session.id, session, status: 'idle', ctx } as Agent)
  return session
}

/** Provide a mock persistence whose list names `persisted` and whose delete records `deleted`. */
function mockPersistence(ctx: Context, persisted: readonly SessionId[], deleted: SessionId[]): void {
  ctx.provide('sessionPersistence', {
    listSnapshots: async () => persisted.map(id => ({
      header: { version: 0, id, createdAt: 100, cwd: '/proj' },
      revision: SessionPersistenceRevision(`mock:${String(id)}:1`),
    })),
    delete: async (id: SessionId) => {
      deleted.push(id)
      return true
    },
  } as unknown as SessionPersistence)
}

const api = (ctx: Context) =>
  createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

describe('sessions.delete', () => {
  it('deletes a cold persisted session through the persistence service', async () => {
    const ctx = await composed()
    const deleted: SessionId[] = []
    mockPersistence(ctx, [sid('cold')], deleted)

    const response = await api(ctx).sessions.delete(request({ sessionId: sid('cold') }))
    expect(response.result).toMatchObject({ ok: true, value: { deleted: true } })
    expect(deleted).toEqual([sid('cold')])
  })

  it('deletes a live session by disposing its agent first (hot deletion)', async () => {
    const ctx = await composed()
    const deleted: SessionId[] = []
    const disposed: SessionId[] = []
    mockPersistence(ctx, [sid('live-one')], deleted)
    const live = { id: sid('live-one') } as Agent
    const getAgent = vi.spyOn(ctx.agents, 'get').mockReturnValue(live)
    const getSession = vi.spyOn(ctx.sessions, 'get').mockReturnValue({ id: sid('live-one') } as Session)
    // An agent-loop whose disposeAgent stops the agent (removing it and its
    // session from the registries) makes deletion hot: no restart required.
    ctx.provide('agentLoop', {
      disposeAgent: async (id: SessionId) => {
        disposed.push(id)
        getAgent.mockReturnValue(undefined)
        getSession.mockReturnValue(undefined)
        return true
      },
    } as never)

    const response = await api(ctx).sessions.delete(request({ sessionId: sid('live-one') }))
    expect(response.result).toMatchObject({ ok: true, value: { deleted: true } })
    expect(disposed).toEqual([sid('live-one')])
    expect(deleted).toEqual([sid('live-one')])
  })

  it('refuses a live session with session-live when the deployment mounts no agent-loop service', async () => {
    const ctx = await composed()
    const deleted: SessionId[] = []
    mockPersistence(ctx, [sid('live-one')], deleted)
    liveAgent(ctx, 'live-one')

    const response = await api(ctx).sessions.delete(request({ sessionId: sid('live-one') }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) {
      expect(response.result.error).toMatchObject({
        code: 'session-live',
        details: { sessionId: sid('live-one') },
      })
    }
    expect(deleted).toEqual([])
  })

  it('answers session-not-found for an unknown cold id without writing', async () => {
    const ctx = await composed()
    const deleted: SessionId[] = []
    mockPersistence(ctx, [], deleted)

    const response = await api(ctx).sessions.delete(request({ sessionId: sid('ghost') }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) expect(response.result.error.code).toBe('session-not-found')
    expect(deleted).toEqual([])
  })

  it('answers internal when the deployment mounts no session persistence service', async () => {
    const ctx = await composed()
    const response = await api(ctx).sessions.delete(request({ sessionId: sid('no-persistence') }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) expect(response.result.error.code).toBe('internal')
  })
})
