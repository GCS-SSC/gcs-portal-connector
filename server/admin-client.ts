import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Connection } from './config.ts'
import { nativeId, revision, sourceId, sequence } from './config.ts'
import { exportEntry, scopedEntry, scopedPage } from './exchange.ts'
import type { Outcome, ProjectedFollowUp } from './host-capabilities.ts'

/** Carries the status code without retaining the remote response body. */
export class AdminResponseError extends Error {
  /**
   * Use the HTTP status to classify a failed exchange.
   * @param status HTTP status returned by Admin.
   */
  constructor(readonly status: number) {
    super(`Admin integration API returned HTTP ${status}.`)
  }
}

/** Signals that the feed can retry with a smaller page. */
class AdminResponseTooLargeError extends Error {}

/**
 * Read only bounded UTF-8 JSON from Admin.
 * @param response HTTP response from Admin.
 * @returns Decoded response as unvalidated JSON.
 */
const readJson = async (response: Response): Promise<unknown> => {
  const limit = 64 * 1024 * 1024
  if (!response.body) throw new Error('Admin integration API returned an empty response.')
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > limit) throw new AdminResponseTooLargeError('Admin integration response exceeded the size limit.')
      text += decoder.decode(value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  } finally {
    await reader.cancel()
  }
}

interface Receipt {
  sequence: string
  revision: number
  linkId: string
  linkRevision: number
  itemId: string
  outcome: Outcome
}

interface NativeLinkFence {
  revision: number
  sequence: number
  linkId: string
  linkRevision: number
  nativeId: string
  nativeSubmissionId: string
  commandId: string
}
type NativeFollowUp = NativeLinkFence & (
  { action: 'record-linked' }
  | { action: 'status-changed', status: {
    label: { en: string; fr: string }
    colour: 'neutral' | 'blue' | 'green' | 'amber' | 'red'
    terminal: boolean
  } }
  | { action: 'return-confirmed', returnId: string, nativeRevision: number }
  | Omit<ProjectedFollowUp, 'eventId'>
)
const statusBadgeLabel = z.string().trim().min(1).refine(value => Array.from(value).length <= 255)
export const statusBadge = z.strictObject({
  label: z.strictObject({ en: statusBadgeLabel, fr: statusBadgeLabel }),
  colour: z.enum(['neutral', 'blue', 'green', 'amber', 'red']),
  terminal: z.boolean()
})
const statusBadgeRecord = z.strictObject({
  revision, linkId: sourceId, linkRevision: revision, nativeId, nativeSubmissionId: nativeId,
  badgeRevision: z.number().int().min(0).max(2147483647), status: statusBadge.nullable()
})
type StatusBadgeRecord = z.infer<typeof statusBadgeRecord>
type StatusBadge = z.infer<typeof statusBadge>

const adminRequest = (connection: Pick<Connection, 'origin' | 'token'>) => async (path: string, body?: unknown, method: 'POST' | 'PUT' = 'POST'): Promise<unknown> => {
  const url = new URL(`/v1/integration/${path}`, connection.origin)
  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${connection.token}`
  }
  const response = await fetch(url, {
    ...(body === undefined
      ? { method: 'GET', headers }
      : { method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000)
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new AdminResponseError(response.status)
  }
  return readJson(response)
}

export const readAdminConnectionIdentity = async (credentials: Pick<Connection, 'origin' | 'token'>) => z.object({
  agencyId: sourceId,
  connectionId: sourceId,
  agencyName: z.object({ en: z.string(), fr: z.string() })
}).parse(await adminRequest(credentials)('connection'))

export const adminClient = (connection: Connection) => {
  const request = adminRequest(connection)
  return {
    /**
     * Read the scoped feed after the last durable decimal cursor.
     * @param after Last staged export cursor.
     * @returns Validated exports after the checkpoint.
     */
    submissions: async (after: string) => {
      const query = new URLSearchParams({ after: sequence.parse(after), limit: '10' })
      try {
        return scopedPage(await request(`submissions?${query}`), connection, after)
      } catch (error) {
        if (!(error instanceof AdminResponseTooLargeError)) throw error
        query.set('limit', '1')
        return scopedPage(await request(`submissions?${query}`), connection, after)
      }
    },
    /**
     * Re-read immutable evidence and current link eligibility before importing.
     * @param id Portal submission identifier.
     * @param exportSequence Decimal sequence of the exact export.
     * @returns The requested export and its current link state.
     */
    submission: async (id: string, exportSequence: string) => {
      const query = new URLSearchParams({ sequence: sequence.parse(exportSequence) })
      const path = `submissions/${sourceId.parse(id)}?${query}`
      const entry = scopedEntry(exportEntry.parse(await request(path)), connection)
      if (entry.sequence !== exportSequence || entry.submissionId !== id) {
        throw new Error('Admin returned a different export.')
      }
      return entry
    },
    acknowledge: async (id: string, receipt: Receipt) => {
      const response = await request(`submissions/${sourceId.parse(id)}/receipts`, receipt)
      if (!isDeepStrictEqual(response, receipt)) throw new Error('Admin returned a different acknowledgment.')
    },
    followUpFence: async (id: string) => z.strictObject({
      revision, sequence: z.number().int().nonnegative().max(2147483647), linkId: sourceId, linkRevision: revision,
      nativeId, nativeSubmissionId: nativeId, commandIds: z.array(sourceId)
    }).parse(await request(`submissions/${sourceId.parse(id)}/follow-ups`)),
    projectFollowUp: async (id: string, command: NativeFollowUp) => {
      const response = await request(`submissions/${sourceId.parse(id)}/follow-ups`, command)
      z.object({ revision: z.literal(command.revision), sequence: z.literal(command.sequence + 1) }).parse(response)
    },
    /**
     * @param id Portal submission identifier.
     * @returns The current display badge and its write fence.
     */
    readStatusBadge: async (id: string) =>
      statusBadgeRecord.parse(await request(`submissions/${sourceId.parse(id)}/status-badge`)),
    /**
     * @param id Portal submission identifier.
     * @param current The most recent verified display badge and write fence.
     * @param status The desired badge, or null to clear it.
     */
    writeStatusBadge: async (id: string, current: StatusBadgeRecord, status: StatusBadge | null) => {
      const { revision, linkId, linkRevision, nativeId, nativeSubmissionId, badgeRevision } = current
      const result = statusBadgeRecord.parse(await request(`submissions/${sourceId.parse(id)}/status-badge`, {
        revision, linkId, linkRevision, nativeId, nativeSubmissionId, expectedBadgeRevision: badgeRevision, status
      }, 'PUT'))
      if (result.revision !== revision || result.linkId !== linkId || result.linkRevision !== linkRevision
        || result.nativeId !== nativeId || result.nativeSubmissionId !== nativeSubmissionId
        || result.badgeRevision <= badgeRevision || !isDeepStrictEqual(result.status, status)) {
        throw new Error('Admin returned a different status badge acknowledgment.')
      }
    },
    /**
     * Require the response to identify the exact pending snapshot.
     * @param batch Durable complete context batch.
     * @param batch.batchId Stable ID for an exact replay.
     * @param batch.sourceRevision Host snapshot revision.
     * @param batch.contexts All projected contexts in the complete snapshot.
     */
    pushContext: async (batch: { batchId: string; sourceRevision: number; contexts: unknown[] }) => {
      const reply = await request('context-batches', batch)
      z.strictObject({
        batchId: z.literal(batch.batchId),
        sourceRevision: z.literal(batch.sourceRevision)
      }).parse(reply)
    },
    pushContextPages: async (batch: { batchId: string; sourceRevision: number }, pages: unknown[][]) => {
      const identity = { batchId: z.literal(batch.batchId), sourceRevision: z.literal(batch.sourceRevision) }
      for (const [pageIndex, contexts] of pages.entries()) {
        z.strictObject({ ...identity, pageIndex: z.literal(pageIndex) }).parse(await request('context-snapshots', {
          ...batch, kind: 'page', pageIndex, pageCount: pages.length, contexts
        }))
      }
      z.strictObject(identity).parse(await request('context-snapshots', {
        ...batch, kind: 'finalize', pageCount: pages.length
      }))
    }
  }
}
