import { Kysely, sql } from 'kysely'
import type { Generated } from 'kysely'
import type { Connection, EXPORT_TABLE, STATUS_VISIBILITY_TABLE, SYNC_TABLE } from './config.ts'
import { DELIVERY_TABLE } from './config.ts'

interface ExportRow {
  agency_id: string
  connection_id: string
  sequence: string
  submission_id: string
  evidence: unknown
}

interface DeliveryRow {
  agency_id: string
  connection_id: string
  sequence: string
  item_id: string
  outcome: Generated<unknown>
  acknowledged_at: Generated<Date | null>
  next_attempt_at: Generated<Date>
  last_error: Generated<string | null>
  status_checked_at: Generated<Date | null>
  status_error: Generated<string | null>
}

export interface SyncRow {
  agency_id: string
  connection_id: string
  admin_agency_id: string
  origin: string
  requested: Generated<boolean>
  cycle_started_at: Generated<Date | null>
  last_success_at: Generated<Date | null>
  projection_error: Generated<string | null>
  feed_error: Generated<string | null>
  published_revision: Generated<number>
  published_digest: Generated<string | null>
  pending_batch: Generated<unknown>
  pending_status_ids: Generated<string[]>
}

export interface Database {
  [SYNC_TABLE]: SyncRow
  [EXPORT_TABLE]: ExportRow
  [DELIVERY_TABLE]: DeliveryRow
  [STATUS_VISIBILITY_TABLE]: { agency_id: string; version: number; selections: unknown }
}

export const extensionDb = (db: unknown): Kysely<Database> => {
  if (!(db instanceof Kysely)) throw new Error('The GCS extension requires a Kysely database.')
  return db
}

export const json = (value: unknown) => sql<unknown>`${JSON.stringify(value)}::jsonb`

export const owner = (connection: Connection) => {
  return { agency_id: connection.hostAgencyId, connection_id: connection.connectionId }
}

/**
 * Select retryable items in due order within one connection.
 * @param db Host-supplied Kysely client or transaction.
 * @param connection Server-provisioned Agency and connection binding.
 * @returns Query for outstanding delivery items.
 */
export const dueDeliveries = (db: Kysely<Database>, connection: Connection) => {
  return db.selectFrom(DELIVERY_TABLE).select([sql<string>`sequence::text`.as('sequence'), 'item_id'])
    .where('agency_id', '=', connection.hostAgencyId)
    .where('connection_id', '=', connection.connectionId)
    .where('acknowledged_at', 'is', null)
    .where('next_attempt_at', '<=', sql<Date>`now()`)
    .orderBy('next_attempt_at')
    .orderBy('sequence')
    .orderBy('item_id')
    .limit(25)
}

export type ExtensionDatabase = Kysely<Database>
