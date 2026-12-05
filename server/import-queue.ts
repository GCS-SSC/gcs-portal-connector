import { readAgencyConnection } from './connection-settings.ts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  defineGcsExtensionNitroPlugin, registerGcsExtensionDisableGuard, registerGcsExtensionQueueHandler
} from '@gcs-ssc/extensions/server'
import type { GcsExtensionWriteAuthorization, GcsQueueContext } from '@gcs-ssc/extensions/server'
import { sql } from 'kysely'
import { AdminResponseError, adminClient } from './admin-client.ts'
import type { Connection } from './config.ts'
import { DELIVERY_TABLE, EXPORT_TABLE, EXTENSION_KEY, SYNC_TABLE, readConnections } from './config.ts'
import { dueDeliveries, extensionDb, json, owner } from './database.ts'
import { publishCurrent } from './publication.ts'
import { syncError, syncTransaction } from './sync.ts'
import type { SyncTransaction } from './sync.ts'
import { APPLICATION_ITEM_ID, exportEntry, immutableEvidence, isApplicationExport } from './exchange.ts'
import type { ExportEntry } from './exchange.ts'
import { receiveApplication } from './application.ts'
import type { ProcessingOutcome } from './host-capabilities.ts'
import { detectPortalAgreementSubmissions, outcomeSchema, processingOutcomeSchema, receiveFinancial, receiveFollowUp } from './host-capabilities.ts'
import { reconcileStatusBadges } from './status-badges.ts'

const retryAt = sql<Date>`now() + interval '5 minutes'`

/**
 * Commit evidence and all delivery rows together before advancing the feed position.
 * @param transaction Runs work inside an authorized connection transaction.
 * @param connection Server-provisioned Agency and connection binding.
 * @param entry Validated Admin export.
 */
const stage = async (
  transaction: SyncTransaction, connection: Connection, entry: ExportEntry
) => {
  const key = { ...owner(connection), sequence: entry.sequence }
  await transaction(async trx => {
    if (entry.kind !== 'submission') {
      const prior = await trx.selectFrom(EXPORT_TABLE).select('sequence')
        .where(eb => eb.and({ ...owner(connection), submission_id: entry.submissionId }))
        .where('sequence', '<', entry.sequence).where(sql<string>`evidence->>'kind'`, '=', 'submission')
        .where(sql<string>`evidence->>'revision'`, '=', String(entry.revision))
        .where(sql<string>`evidence->>'linkId'`, '=', entry.linkId)
        .where(sql<string>`evidence->>'linkRevision'`, '=', String(entry.linkRevision))
        .executeTakeFirst()
      if (!prior) throw new Error('Follow-up export has no staged submission in this connection.')
    }
    const inserted = await trx.insertInto(EXPORT_TABLE)
      .values({ ...key, submission_id: entry.submissionId, evidence: json(entry) })
      .onConflict(conflict => conflict.columns(['agency_id', 'connection_id', 'sequence']).doNothing())
      .returning('sequence').executeTakeFirst()

    if (!inserted) {
      const same = await trx.selectFrom(EXPORT_TABLE).select('sequence').where(eb => eb.and(key))
        .where(sql<unknown>`evidence - 'linkCurrent'`, '=', json(immutableEvidence(entry))).executeTakeFirst()
      if (!same) throw new Error('The staged export differs from the replay.')
      return
    }
    let itemIds = ['event']
    if (entry.kind === 'submission') {
      itemIds = isApplicationExport(entry) ? [APPLICATION_ITEM_ID] : entry.payload.items.map(item => item.itemId)
    }
    await trx.insertInto(DELIVERY_TABLE).values(itemIds.map(item_id => ({ ...key, item_id }))).execute()
  })
}

const retryable = (outcome: ProcessingOutcome): boolean => {
  return (outcome.status === 'staged' || outcome.status === 'blocked') && outcome.retryable === true
}

/**
 * Resolve the host operation for one item of the immutable export.
 * @param input Admin data or scoped operation input.
 * @param input.authorization Host-bound write authorization.
 * @param input.trx Active authorized transaction.
 * @param input.connection Server-provisioned connection binding.
 * @param input.client Admin client for the connection.
 * @param input.entry Immutable export evidence.
 * @param input.itemId Item in the export to process.
 * @returns Candidate delivery outcome to persist.
 */
const importItem = async (input: {
  authorization: GcsExtensionWriteAuthorization
  trx: unknown
  connection: Connection
  client: ReturnType<typeof adminClient>
  entry: ExportEntry
  itemId: string
}): Promise<ProcessingOutcome> => {
  const { authorization, trx, connection, client, entry, itemId } = input
  const source = {
    connectionId: connection.connectionId,
    submissionId: entry.submissionId,
    itemId,
    sequence: entry.sequence,
    revision: entry.revision
  }
  /**
   * Check fresh link eligibility without allowing the evidence to change.
   * @returns Whether the verified link is still current.
   */
  const requireCurrentLink = async () => {
    const live = await client.submission(entry.submissionId, entry.sequence)
    if (!isDeepStrictEqual(immutableEvidence(live), immutableEvidence(entry))) {
      throw new Error('Admin changed the immutable export.')
    }
    return live.linkCurrent
  }

  if (entry.kind !== 'submission') {
    const native = await extensionDb(trx).selectFrom(DELIVERY_TABLE)
      .innerJoin(EXPORT_TABLE, join => join
        .onRef(`${EXPORT_TABLE}.agency_id`, '=', `${DELIVERY_TABLE}.agency_id`)
        .onRef(`${EXPORT_TABLE}.connection_id`, '=', `${DELIVERY_TABLE}.connection_id`)
        .onRef(`${EXPORT_TABLE}.sequence`, '=', `${DELIVERY_TABLE}.sequence`))
      .select(`${DELIVERY_TABLE}.item_id`)
      .where(`${EXPORT_TABLE}.agency_id`, '=', connection.hostAgencyId)
      .where(`${EXPORT_TABLE}.connection_id`, '=', connection.connectionId)
      .where('submission_id', '=', entry.submissionId)
      .where(`${EXPORT_TABLE}.sequence`, '<', entry.sequence)
      .where(sql<string>`evidence->>'kind'`, '=', 'submission')
      .where(sql<string>`evidence->>'revision'`, '=', String(entry.revision))
      .where(sql<string>`evidence->>'linkId'`, '=', entry.linkId)
      .where(sql<string>`evidence->>'linkRevision'`, '=', String(entry.linkRevision))
      .where(sql<string>`outcome->>'status'`, '=', 'imported')
      .where(sql<string>`outcome->>'nativeId'`, '=', entry.payload.nativeId)
      .where(sql<string>`outcome->>'nativeSubmissionId'`, '=', entry.payload.nativeSubmissionId)
      .executeTakeFirst()
    if (!native) return { status: 'blocked', reason: 'native-follow-up-receipt-unavailable', retryable: true }
    return receiveFollowUp(authorization, trx, { source: { ...source, itemId: native.item_id }, evidence: entry.payload }, requireCurrentLink)
  }

  if (isApplicationExport(entry)) {
    return receiveApplication({ authorization, trx, connection, client, entry })
  }

  const { context, link, subject, items } = entry.payload
  const item = items.find(candidate => candidate.itemId === itemId)
  if (!item) throw new Error('Export has no matching submission item.')
  if (item.delivery.kind === 'evidence') return { status: 'staged', reason: 'agreement-evidence-only' }
  if (item.delivery.kind === 'blocked') return { status: 'blocked', reason: item.delivery.reason }
  if (items.filter(candidate => candidate.delivery.kind === 'claim' || candidate.delivery.kind === 'forecast').length > 1) {
    return { status: 'blocked', reason: 'multiple-native-items-per-submission-unsupported' }
  }
  return receiveFinancial(authorization, trx, {
    source, delivery: item.delivery, agreementId: link.contextId, streamId: context.streamId,
    proponentId: link.proponentId, subject, evidence: item, requireCurrentLink
  })
}

/**
 * Replay a committed outcome and any matching Admin follow-up command.
 * @param client Admin client for the current connection.
 * @param entry Validated Admin export.
 * @param itemId Item in the export to process.
 * @param outcome Previously committed host processing result.
 */
const acknowledge = async (
  client: ReturnType<typeof adminClient>, entry: ExportEntry, itemId: string, outcome: ProcessingOutcome
) => {
  const { submissionId, sequence, revision, linkId, linkRevision } = entry
  const receiptOutcome = outcome.status === 'applied'
    ? { status: 'staged', reason: 'follow-up-applied-in-host' }
    : retryable(outcome)
      ? { status: 'staged', reason: 'intake-import-pending' }
      : outcome
  await client.acknowledge(submissionId, {
    sequence, revision, linkId, linkRevision, itemId,
    outcome: outcomeSchema.parse(receiptOutcome)
  })
  const key = createHash('sha256').update(JSON.stringify([submissionId, sequence, itemId])).digest('hex')
  const fence = { revision, linkId, linkRevision, commandId: `gcs-${key}` }
  if (outcome.status === 'imported' && outcome.kind !== 'intake' && revision === 1) {
    await client.projectFollowUp(submissionId, {
      ...fence, action: 'record-linked', sequence: 0, nativeId: outcome.nativeId,
      nativeSubmissionId: outcome.nativeSubmissionId
    })
  }
  if (outcome.status === 'applied' && entry.kind === 'return-pickup') {
    const current = await client.followUpFence(submissionId)
    if (current.commandIds.includes(fence.commandId)) return
    if (current.revision !== revision || current.linkId !== linkId || current.linkRevision !== linkRevision
      || current.nativeId !== entry.payload.nativeId || current.nativeSubmissionId !== entry.payload.nativeSubmissionId) {
      throw new Error('The return confirmation belongs to a superseded financial receipt.')
    }
    await client.projectFollowUp(submissionId, {
      ...fence, action: 'return-confirmed', sequence: current.sequence, nativeId: entry.payload.nativeId,
      nativeSubmissionId: entry.payload.nativeSubmissionId, returnId: entry.payload.returnId,
      nativeRevision: outcome.nativeRevision
    })
  }
}

/**
 * Commit the host outcome before attempting network acknowledgment.
 * @param transaction Runs work inside an authorized connection transaction.
 * @param authorization Host-bound write authorization.
 * @param connection Server-provisioned Agency and connection binding.
 */
const importAndAcknowledge = async (
  transaction: SyncTransaction, authorization: GcsExtensionWriteAuthorization, connection: Connection
) => {
  const client = adminClient(connection)
  const due = await transaction(trx => dueDeliveries(trx, connection).limit(5).execute())
  for (const row of due) {
    const exportKey = { ...owner(connection), sequence: row.sequence }
    const deliveryKey = { ...exportKey, item_id: row.item_id }
    let phase = 'import'
    try {
      const persisted = await transaction(async trx => {
        const current = await trx.selectFrom(DELIVERY_TABLE).select('outcome').where(eb => eb.and(deliveryKey))
          .where('acknowledged_at', 'is', null).where('next_attempt_at', '<=', sql<Date>`now()`)
          .forUpdate().executeTakeFirst()
        if (!current) return

        const stored = await trx.selectFrom(EXPORT_TABLE).select('evidence')
          .where(eb => eb.and(exportKey)).executeTakeFirstOrThrow()
        const entry = exportEntry.parse(stored.evidence)
        const previous = current.outcome === null ? null : processingOutcomeSchema.parse(current.outcome)
        if (previous && !retryable(previous)) return { entry, outcome: previous }

        const outcome = await importItem({ authorization, trx, connection, client, entry, itemId: row.item_id })
        await trx.updateTable(DELIVERY_TABLE)
          .set({
            outcome: json(outcome), last_error: null,
            next_attempt_at: retryable(outcome) ? retryAt : sql<Date>`now()`
          })
          .where(eb => eb.and(deliveryKey)).execute()
        if (retryable(outcome) && !(entry.kind === 'submission' && isApplicationExport(entry)
          && 'reason' in outcome && outcome.reason !== 'link-inactive-or-revised')) return
        return { entry, outcome }
      })

      if (!persisted) continue
      phase = 'acknowledgment'
      await transaction(async trx => {
        const current = await trx.selectFrom(DELIVERY_TABLE).select(['acknowledged_at', 'outcome'])
          .where(eb => eb.and(deliveryKey)).forUpdate().executeTakeFirstOrThrow()
        if (current.acknowledged_at || !isDeepStrictEqual(current.outcome, persisted.outcome)) return
        await acknowledge(client, persisted.entry, row.item_id, persisted.outcome)
        if (retryable(persisted.outcome)) {
          await trx.updateTable(DELIVERY_TABLE).set({ last_error: null })
            .where(eb => eb.and(deliveryKey)).execute()
          return
        }
        await trx.updateTable(DELIVERY_TABLE).set({ acknowledged_at: sql<Date>`now()`, last_error: null })
          .where(eb => eb.and(deliveryKey)).execute()
      })
    } catch (error) {
      const failure = error instanceof AdminResponseError ? `http-${error.status}` : 'failed'
      await transaction(async trx => {
        await trx.updateTable(DELIVERY_TABLE).set({
          last_error: `${phase}-${failure}`, next_attempt_at: retryAt
        }).where(eb => eb.and(deliveryKey)).where('acknowledged_at', 'is', null).execute()
      })
    }
  }
}

/**
 * Run one bounded cycle under the host-provided Agency authority.
 * @param context Host-provided route or queue scope.
 * @param connection Server-provisioned Agency and connection binding.
 * @returns Whether publication or feed retrieval completed.
 */
export const syncConnection = async (context: GcsQueueContext, connection: Connection) => {
  const db = extensionDb(context.db)
  return context.runForAgency(connection.hostAgencyId, async () => {
    const authorization = context.createWriteAuthorization(EXTENSION_KEY, connection.hostAgencyId)
    const transaction = syncTransaction(db, authorization, connection, true)
    const startedAt = new Date()
    await transaction(async trx => {
      await trx.updateTable(SYNC_TABLE).set({ cycle_started_at: startedAt, requested: false })
        .where('agency_id', '=', connection.hostAgencyId).execute()
    })
    try {
      await publishCurrent(authorization, connection, transaction)
    } catch (error) {
      await transaction(async trx => {
        await trx.updateTable(SYNC_TABLE).set({ projection_error: syncError(error), requested: true })
          .where('agency_id', '=', connection.hostAgencyId).execute()
      })
    }
    try {
      const entries = await transaction(async trx => {
        const last = await trx.selectFrom(EXPORT_TABLE).select(sql<string>`sequence::text`.as('cursor'))
          .where(eb => eb.and(owner(connection))).orderBy('sequence', 'desc').limit(1).executeTakeFirst()
        return adminClient(connection).submissions(last?.cursor ?? '0')
      })
      for (const entry of entries) await stage(transaction, connection, entry)
      await transaction(async trx => {
        await trx.updateTable(SYNC_TABLE).set({ feed_error: null })
          .where('agency_id', '=', connection.hostAgencyId).execute()
      })
    } catch (error) {
      await transaction(async trx => {
        await trx.updateTable(SYNC_TABLE).set({ feed_error: syncError(error) })
          .where('agency_id', '=', connection.hostAgencyId).execute()
      })
    }
    await importAndAcknowledge(transaction, authorization, connection)
    const projectFollowUps = detectPortalAgreementSubmissions(authorization)?.projectFollowUps
    const projectStatus = authorization.projectPortalSubmissionStatusV1
    if (projectStatus || projectFollowUps) {
      await reconcileStatusBadges({ connection, transaction, projectStatus, projectFollowUps })
    }
    return transaction(async (trx, current) => {
      const outstanding = await trx.selectFrom(DELIVERY_TABLE).select('sequence')
        .where(eb => eb.and(owner(connection)))
        .where(eb => eb.or([
          eb('status_error', 'is not', null),
          eb.and([eb('acknowledged_at', 'is', null), eb.or([
            eb('last_error', 'is not', null),
            eb('outcome', 'is', null),
            sql<boolean>`outcome->>'status' in ('imported', 'applied')`
          ])])
        ])).executeTakeFirst()
      const succeeded = current.projection_error === null && current.feed_error === null && !outstanding
      await trx.updateTable(SYNC_TABLE).set({
        cycle_started_at: null,
        ...(succeeded ? { last_success_at: new Date() } : {})
      }).where('agency_id', '=', connection.hostAgencyId).where('cycle_started_at', '=', startedAt).execute()
      return current.projection_error === null || current.feed_error === null
    })
  })
}

export default defineGcsExtensionNitroPlugin(app => {
  registerGcsExtensionDisableGuard(EXTENSION_KEY, async payload => {
    if (payload.scope !== 'agency') return
    await extensionDb(payload.db).updateTable(SYNC_TABLE).set({ requested: true, cycle_started_at: null })
      .where('agency_id', '=', payload.agencyId).execute()
  }, app)
  registerGcsExtensionQueueHandler({
    extensionKey: EXTENSION_KEY,
    id: 'exchange',
    queueLevel: 1,
    /**
     * Keep each configured Agency cycle isolated.
     * @param context Host-provided route or queue scope.
     */
    run: async (context) => {
      let exchanged = false
      let exchangeUnavailable = false
      const legacy = readConnections()
      const db = extensionDb(context.db)
      const saved = await db.selectFrom(SYNC_TABLE).select('agency_id').execute()
      const agencyIds = new Set([...legacy.map(connection => connection.hostAgencyId), ...saved.map(row => String(row.agency_id))])
      for (const agencyId of agencyIds) {
        try {
          const connection = await readAgencyConnection(db, agencyId, legacy)
          if (!connection) continue
          if (await syncConnection(context, connection)) exchanged = true
          else exchangeUnavailable = true
        } catch {
          // This Agency may be disabled or unavailable. Other Agency cycles remain independent.
        }
      }
      if (exchangeUnavailable && !exchanged) throw new Error('Portal exchange is unavailable for all active connections.')
    }
  }, app)
})
