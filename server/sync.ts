import { isGcsExtensionUserError, lockGcsExtensionLifecycleScope } from '@gcs-ssc/extensions/server'
import type { GcsExtensionWriteAuthorization } from '@gcs-ssc/extensions/server'
import type { Selectable, Transaction } from 'kysely'
import { AdminResponseError } from './admin-client.ts'
import { EXTENSION_KEY, SYNC_TABLE } from './config.ts'
import type { Connection } from './config.ts'
import type { Database, ExtensionDatabase, SyncRow } from './database.ts'

/** Identifies a blocking condition safe to show to staff. */
export class SyncBlock extends Error {}

export type SyncTransaction = <T>(work: (
  trx: Transaction<Database>, current: Selectable<SyncRow>
) => Promise<T>) => Promise<T>

/**
 * Persist the connection identity independently of its rotating credential.
 * @param connection Server-provisioned Agency and connection binding.
 * @returns Connection identity for storage.
 */
export const savedBinding = (connection: Connection) => ({
  agency_id: connection.hostAgencyId,
  connection_id: connection.connectionId,
  admin_agency_id: connection.agencyId,
  origin: new URL(connection.origin).origin
})

/**
 * Prevent a replacement scope from inheriting old cursors and receipts.
 * @param row Persisted connection identity.
 * @param connection Server-provisioned Agency and connection binding.
 * @returns Whether the configured identity matches the saved connection.
 */
export const matchesBinding = (row: Selectable<SyncRow>, connection: Connection) => {
  const binding = savedBinding(connection)
  return row.connection_id === binding.connection_id && row.admin_agency_id === binding.admin_agency_id
    && row.origin === binding.origin
}

/**
 * Serialize exchange and recheck enablement on the same connection as the write.
 * @param db Host-supplied Kysely client or transaction.
 * @param authorization Host-bound write authorization.
 * @param connection Server-provisioned Agency and connection binding.
 * @param scheduled Whether the queue must acquire the lifecycle lock.
 * @returns Transaction wrapper for one Agency connection.
 */
export const syncTransaction = (
  db: ExtensionDatabase, authorization: GcsExtensionWriteAuthorization, connection: Connection, scheduled: boolean
): SyncTransaction => {
  return work => db.transaction().execute(async trx => {
    if (scheduled) await lockGcsExtensionLifecycleScope(trx as unknown as Transaction<unknown>, EXTENSION_KEY, connection.hostAgencyId)
    await authorization.lockAuthState(trx)
    if (!scheduled) await (authorization.authorizeCurrentScope ?? authorization.authorizeCurrentEntity)(trx)
    await trx.insertInto(SYNC_TABLE).values(savedBinding(connection))
      .onConflict(conflict => conflict.column('agency_id').doNothing()).execute()
    const current = await trx.selectFrom(SYNC_TABLE).selectAll().where('agency_id', '=', connection.hostAgencyId)
      .forUpdate().executeTakeFirstOrThrow()
    if (!matchesBinding(current, connection)) throw new SyncBlock('connection-binding-changed')
    return work(trx, current)
  })
}

/**
 * Translate failures without retaining remote or host internals.
 * @param error Failure from the affected exchange phase.
 * @returns Stable error code for staff status.
 */
export const syncError = (error: unknown) => {
  if (error instanceof SyncBlock) return error.message
  if (isGcsExtensionUserError(error) && error.code === 'PORTAL_AGENCY_CONTEXT_ADMIN_UNSUPPORTED') {
    return 'admin-complete-snapshot-limit'
  }
  if (error instanceof AdminResponseError) return `admin-http-${error.status}`
  return 'exchange-retry-required'
}
