import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { GcsExtensionWriteAuthorization } from '@gcs-ssc/extensions/server'
import { sql } from 'kysely'
import { AdminResponseError, adminClient, statusBadge } from './admin-client.ts'
import { intakeSourceSystem } from './application.ts'
import type { Connection } from './config.ts'
import { DELIVERY_TABLE, EXPORT_TABLE, nativeId } from './config.ts'
import { owner } from './database.ts'
import { exportEntry } from './exchange.ts'
import type { PortalAgreementSubmissionsV1 } from './host-capabilities.ts'
import { processingOutcomeSchema, projectedFollowUps } from './host-capabilities.ts'
import { readStatusVisibility } from './status-visibility.ts'
import type { SyncTransaction } from './sync.ts'

/**
 * Reconcile one batch of current statuses for acknowledged native receipts.
 * @param options Current connection and scoped operations.
 * @param options.connection Server-provisioned Agency connection.
 * @param options.transaction Authorized connection transaction wrapper.
 * @param options.projectStatus Resolves the exact native receipt and its current status.
 * @param options.projectFollowUps Reads external financial follow-ups for the exact receipt.
 */
export const reconcileStatusBadges = async (options: {
  connection: Connection
  transaction: SyncTransaction
  projectStatus?: GcsExtensionWriteAuthorization['projectPortalSubmissionStatusV1']
  projectFollowUps?: PortalAgreementSubmissionsV1['projectFollowUps']
}) => {
  const { connection, transaction, projectStatus, projectFollowUps } = options
  const identity = owner(connection)
  const client = adminClient(connection)
  const candidates = await transaction(trx => {
    const latest = trx.selectFrom(`${DELIVERY_TABLE} as delivery`)
      .innerJoin(`${EXPORT_TABLE} as entry`, join => join
        .onRef('entry.agency_id', '=', 'delivery.agency_id')
        .onRef('entry.connection_id', '=', 'delivery.connection_id')
        .onRef('entry.sequence', '=', 'delivery.sequence'))
      .where('delivery.agency_id', '=', connection.hostAgencyId)
      .where('delivery.connection_id', '=', connection.connectionId)
      .where('delivery.acknowledged_at', 'is not', null)
      .where(sql<string>`delivery.outcome->>'status'`, '=', 'imported')
      .distinctOn('entry.submission_id')
      .select(['delivery.sequence', 'delivery.item_id', 'delivery.status_checked_at'])
      .orderBy('entry.submission_id').orderBy('delivery.sequence', 'desc').as('latest')
    return trx.selectFrom(latest).select(['sequence', 'item_id'])
      .orderBy(sql`status_checked_at ASC NULLS FIRST`).orderBy('sequence').limit(25).execute()
  })
  for (const row of candidates) {
    const key = { ...identity, sequence: row.sequence, item_id: row.item_id }
    await transaction(async trx => {
      const delivery = await trx.selectFrom(DELIVERY_TABLE).select('outcome')
        .where(eb => eb.and(key)).executeTakeFirstOrThrow()
      const stored = await trx.selectFrom(EXPORT_TABLE).select('evidence')
        .where(eb => eb.and({ ...identity, sequence: row.sequence })).executeTakeFirstOrThrow()
      const receipt = processingOutcomeSchema.parse(delivery.outcome)
      const entry = exportEntry.parse(stored.evidence)
      if (entry.kind !== 'submission' || receipt.status !== 'imported') return

      let error: string | null = null
      if (projectFollowUps && receipt.kind !== 'intake') {
        try {
          const { commandIds, ...fence } = await client.followUpFence(entry.submissionId)
          if (entry.revision === fence.revision && entry.linkId === fence.linkId && entry.linkRevision === fence.linkRevision
            && fence.nativeId === receipt.nativeId && fence.nativeSubmissionId === receipt.nativeSubmissionId) {
            const events = projectedFollowUps.parse(await projectFollowUps(trx, {
              source: { connectionId: connection.connectionId, submissionId: entry.submissionId, itemId: row.item_id,
                sequence: entry.sequence, revision: entry.revision },
              nativeId: fence.nativeId, nativeSubmissionId: fence.nativeSubmissionId
            }))
            const known = new Set(commandIds)
            for (const { eventId, ...followUp } of events) {
              const hash = createHash('sha256').update(JSON.stringify([entry.submissionId, entry.revision, eventId])).digest('hex')
              const commandId = `gcs-project-${hash}`
              if (known.has(commandId)) continue
              await client.projectFollowUp(entry.submissionId, { ...fence, ...followUp, commandId })
              known.add(commandId)
              fence.sequence++
            }
          }
        } catch (failure) {
          if (!(failure instanceof AdminResponseError) || (failure.status !== 404 && failure.status !== 409)) {
            error = 'follow-up-projection-retry-required'
          }
        }
      }
      if (projectStatus) {
        try {
          const contextId = nativeId.parse(entry.payload.link.contextId)
          const proponentId = nativeId.parse(entry.payload.link.proponentId)
          const current = await client.readStatusBadge(entry.submissionId)
          if (current.revision === entry.revision && current.linkId === entry.linkId && current.linkRevision === entry.linkRevision
            && current.nativeId === receipt.nativeId && current.nativeSubmissionId === receipt.nativeSubmissionId) {
            const category = entry.payload.subject === 'agreement' ? 'other' : entry.payload.subject
            const visibleIds = (await readStatusVisibility(trx, connection.hostAgencyId)).selections[category]
            const projected = visibleIds.length
              ? await projectStatus(trx, {
                  kind: receipt.kind, nativeId: receipt.nativeId, nativeSubmissionId: receipt.nativeSubmissionId,
                  opportunityOrAgreementId: contextId, proponentId, connectionId: connection.connectionId,
                  submissionId: entry.submissionId, itemId: row.item_id,
                  ...(receipt.kind === 'intake' ? { sourceSystem: intakeSourceSystem(connection) } : {})
                })
              : null
            const status = projected && visibleIds.includes(projected.statusId)
              ? statusBadge.parse({ label: projected.label, colour: projected.colour, terminal: projected.terminal })
              : null
            if (!isDeepStrictEqual(current.status, status)) await client.writeStatusBadge(entry.submissionId, current, status)
          }
        } catch (failure) {
          if (!(failure instanceof AdminResponseError) || failure.status !== 404) error ??= 'status-badge-retry-required'
        }
      }
      await trx.updateTable(DELIVERY_TABLE).set({ status_checked_at: sql<Date>`now()`, status_error: error })
        .where(eb => eb.and(key)).execute()
      await trx.updateTable(DELIVERY_TABLE).set({ status_error: null })
        .where(eb => eb.and(identity)).where('status_error', 'is not', null)
        .where('sequence', 'in', trx.selectFrom(EXPORT_TABLE).select('sequence')
          .where(eb => eb.and({ ...identity, submission_id: entry.submissionId })).where('sequence', '<', row.sequence))
        .execute()
    })
  }
}
