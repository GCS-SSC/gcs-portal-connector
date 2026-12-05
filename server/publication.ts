import { createHash, randomUUID } from 'node:crypto'
import type { GcsExtensionWriteAuthorization } from '@gcs-ssc/extensions/server'
import { z } from 'zod'
import { adminClient, statusBadge } from './admin-client.ts'
import type { Connection } from './config.ts'
import { nativeId, revision, sourceId, SYNC_TABLE } from './config.ts'
import { json } from './database.ts'
import type { Database } from './database.ts'
import type { Transaction } from 'kysely'
import { readStatusVisibility } from './status-visibility.ts'
import { SyncBlock } from './sync.ts'
import type { SyncTransaction } from './sync.ts'

const bilingual = z.strictObject({
  en: z.string().trim().min(1).max(255),
  fr: z.string().trim().min(1).max(255)
})
const common = {
  title: bilingual, streamId: sourceId, opensAt: z.iso.datetime(), closesAt: z.iso.datetime(),
  program: z.strictObject({ id: sourceId, title: bilingual }).optional(), streamTitle: bilingual.optional()
}
const financialId = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
  .refine(value => !['constructor', 'prototype'].includes(value))
const decimal = z.string().regex(/^(?:0|[1-9][0-9]{0,16})(?:\.[0-9]{1,2})?$/)
const uniqueIds = (values: { id: string }[]) => new Set(values.map(value => value.id)).size === values.length
const balanceLine = z.strictObject({ id: financialId, label: bilingual })
const subsection = balanceLine.extend({
  allocatedAmount: decimal, alreadyClaimed: decimal, lineItems: z.array(balanceLine).max(200).refine(uniqueIds).optional()
})
const category = balanceLine.extend({ subsections: z.array(subsection).max(200).refine(uniqueIds) })
const balance = z.strictObject({
  allowNegative: z.boolean().optional(),
  balanceEnforcement: z.enum(['mandatory', 'advisory']).optional(),
  cadence: z.enum(['monthly', 'quarterly']).optional(),
  currency: z.enum(['CAD', 'USD', 'EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'NZD']),
  agreementValue: decimal,
  alreadyClaimed: decimal,
  asOf: z.iso.datetime(),
  periodStart: z.string().regex(/^(?:19[0-9]{2}|[2-9][0-9]{3})-(?:0[1-9]|1[0-2])$/)
    .refine(value => !value.startsWith('9999') || value.endsWith('-01')),
  categories: z.array(category).max(100).refine(uniqueIds)
}).refine(value => value.categories.reduce((count, item) => count + item.subsections.length, 0) <= 200)

const fiscalYear = z.strictObject({
  fiscalYearId: nativeId,
  balance,
  lines: z.array(z.strictObject({
    categoryId: sourceId, subsectionId: sourceId, lineItemId: sourceId.optional(), budgetLineItemId: nativeId
  })).max(2000)
}).refine(value => new Set(value.lines.map(line =>
  JSON.stringify([line.categoryId, line.subsectionId, line.lineItemId]))).size === value.lines.length)
const nativeApplication = z.strictObject({
  id: nativeId, proponentId: nativeId, sharedAt: z.iso.datetime().max(32),
  status: statusBadge.nullable()
})
const context = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('agreement'), ...common, agreementNumber: z.string().trim().min(1).max(128).optional(),
    proponentIds: z.array(sourceId).min(1).max(250),
    financialFields: z.array(z.strictObject({
      target: z.enum(['claim', 'forecast']), title: bilingual,
      definition: z.record(z.string(), z.json()), nativeDefinition: z.json()
    })).optional(),
    financial: z.array(fiscalYear).max(12)
      .refine(years => new Set(years.map(year => year.balance.periodStart)).size === years.length)
      .default([])
  }),
  z.strictObject({
    kind: z.literal('opportunity'), ...common, proponentIds: z.array(sourceId).max(250),
    nativeApplications: z.array(nativeApplication).max(250).refine(uniqueIds).optional()
  })
]).refine(value => Date.parse(value.opensAt) < Date.parse(value.closesAt))

const contexts = z.array(z.strictObject({ id: sourceId, context }))
  .refine(items => new Set(items.map(item => item.id)).size === items.length)

const projection = z.object({ agencyId: nativeId, sourceRevision: revision, contexts })
const batch = z.strictObject({ batchId: sourceId, sourceRevision: revision, contexts })
const maxRequestBytes = 4 * 1024 * 1024
const maxSnapshotBytes = 64 * 1024 * 1024

const snapshotPages = (pending: z.infer<typeof batch>) => {
  const bytes = Buffer.byteLength(JSON.stringify(pending))
  if (pending.contexts.length <= 100 && bytes <= maxRequestBytes) return null
  if (bytes > maxSnapshotBytes) throw new SyncBlock('admin-complete-snapshot-size-limit')
  const { batchId, sourceRevision } = pending
  const emptyPageBytes = Buffer.byteLength(JSON.stringify({
    kind: 'page', batchId, sourceRevision, pageIndex: 255, pageCount: 256, contexts: []
  }))
  const pages: Array<typeof pending.contexts> = []
  let page: typeof pending.contexts = []
  let pageBytes = emptyPageBytes
  for (const item of pending.contexts) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item))
    if (emptyPageBytes + itemBytes > maxRequestBytes) throw new SyncBlock('admin-complete-snapshot-size-limit')
    if (page.length === 100 || pageBytes + itemBytes + Number(page.length > 0) > maxRequestBytes) {
      pages.push(page)
      page = []
      pageBytes = emptyPageBytes
    }
    pageBytes += itemBytes + Number(page.length > 0)
    page.push(item)
  }
  if (page.length) pages.push(page)
  if (pages.length > 256) throw new SyncBlock('admin-complete-snapshot-limit')
  if (pages.reduce((total, items) => total + Buffer.byteLength(JSON.stringify(items)), 0) > maxSnapshotBytes) {
    throw new SyncBlock('admin-complete-snapshot-size-limit')
  }
  return pages
}

/**
 * Compare a captured snapshot with its JSONB round trip.
 * @param value JSON value to hash.
 * @returns Hash independent of JSON object key order.
 */
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, item: unknown) => (
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)))
    : item
))).digest('hex')

/**
 * @param authorize Host-bound projection capability.
 * @param trx Current authorized connection transaction.
 * @param agencyId Exact Agency associated with the connection.
 * @param visibleNativeApplicationStatusIds Current application disclosure policy.
 * @returns Validated, stably ordered Admin snapshot.
 */
const projectSnapshot = async (authorize: GcsExtensionWriteAuthorization, trx: Transaction<Database>, agencyId: string,
  visibleNativeApplicationStatusIds: readonly string[]) => {
  if (!authorize.projectPortalAgencyContextV1) throw new SyncBlock('agency-projection-sdk-unavailable')
  const result = projection.safeParse(await authorize.projectPortalAgencyContextV1(trx, agencyId, undefined, {
    visibleNativeApplicationStatusIds
  }))
  if (!result.success) throw new SyncBlock('agency-projection-invalid')
  const snapshot = result.data
  if (snapshot.agencyId !== agencyId) throw new SyncBlock('agency-projection-scope-mismatch')
  snapshot.contexts.sort((left, right) => left.id.localeCompare(right.id))
  return snapshot
}

/**
 * Persist one complete Admin batch before a network attempt.
 * @param authorize Host-bound write authorization.
 * @param connection Server-provisioned Agency and connection binding.
 * @param transaction Runs work inside an authorized connection transaction.
 */
export const stageCurrent = async (
  authorize: GcsExtensionWriteAuthorization, connection: Connection, transaction: SyncTransaction
) => {
  await transaction(async (trx, current) => {
    if (current.pending_batch !== null) return
    const { selections } = await readStatusVisibility(trx, connection.hostAgencyId)
    const snapshot = await projectSnapshot(authorize, trx, connection.hostAgencyId, selections.application)
    if (snapshot.sourceRevision < current.published_revision) throw new SyncBlock('agency-projection-stale')
    if (snapshot.sourceRevision === current.published_revision) {
      if (digest(snapshot.contexts) !== current.published_digest) throw new SyncBlock('agency-projection-revision-conflict')
      return
    }
    const pending = batch.parse({ batchId: randomUUID(), sourceRevision: snapshot.sourceRevision, contexts: snapshot.contexts })
    snapshotPages(pending)
    await trx.updateTable(SYNC_TABLE).set({ pending_batch: json(pending), pending_status_ids: selections.application })
      .where('agency_id', '=', connection.hostAgencyId).execute()
  })
}

/**
 * Replay any pending batch, then reconcile the current source snapshot.
 * @param authorize Host-bound write authorization.
 * @param connection Server-provisioned Agency and connection binding.
 * @param transaction Runs work inside an authorized connection transaction.
 */
export const publishCurrent = async (
  authorize: GcsExtensionWriteAuthorization, connection: Connection, transaction: SyncTransaction
) => {
  /**
   * Deliver under the connection lock and record the exact Admin acknowledgment.
   * @param complete Whether the current source has been reconciled.
   * @returns The transaction that records publication progress.
   */
  const publishPending = (complete: boolean) => transaction(async (trx, current) => {
    if (current.pending_batch !== null) {
      const pending = batch.parse(current.pending_batch)
      const { selections } = await readStatusVisibility(trx, connection.hostAgencyId)
      if (current.pending_status_ids.some(id => !selections.application.includes(id))) {
        const latest = await projectSnapshot(authorize, trx, connection.hostAgencyId, selections.application)
        if (digest(latest.contexts) !== digest(pending.contexts)) {
          await trx.updateTable(SYNC_TABLE).set({ pending_batch: null, pending_status_ids: [] })
            .where('agency_id', '=', connection.hostAgencyId).execute()
          return false
        }
      }
      const client = adminClient(connection)
      const pages = snapshotPages(pending)
      if (pages) {
        const { batchId, sourceRevision } = pending
        await client.pushContextPages({ batchId, sourceRevision }, pages)
      } else {
        await client.pushContext(pending)
      }
      await trx.updateTable(SYNC_TABLE).set({
        pending_batch: null, pending_status_ids: [], published_revision: pending.sourceRevision,
        published_digest: digest(pending.contexts)
      }).where('agency_id', '=', connection.hostAgencyId).execute()
    }
    if (complete) {
      await trx.updateTable(SYNC_TABLE).set({ projection_error: null })
        .where('agency_id', '=', connection.hostAgencyId).execute()
    }
    return true
  })
  await publishPending(false)
  await stageCurrent(authorize, connection, transaction)
  if (!await publishPending(true)) throw new SyncBlock('exchange-retry-required')
}
