import { createGcsExtensionUserError, defineGcsExtensionRouteHandler } from '@gcs-ssc/extensions/server'
import type { GcsExtensionRouteContext } from '@gcs-ssc/extensions/server'
import { sql } from 'kysely'
import { DELIVERY_TABLE, EXPORT_TABLE, nativeId, SYNC_TABLE } from './config.ts'
import { readAgencyConnection } from './connection-settings.ts'
import { extensionDb, owner } from './database.ts'
import { matchesBinding, syncTransaction } from './sync.ts'

/**
 * Require the host-resolved Agency to match the requested route.
 * @param context Host-provided route or queue scope.
 * @returns Exact authorized Agency ID.
 */
const scope = (context: GcsExtensionRouteContext) => {
  const agencyId = nativeId.parse(context.params.agencyId)
  if (context.authorizedScope?.type !== 'agency' || context.authorizedScope.agencyId !== agencyId) {
    throw createGcsExtensionUserError({
      statusCode: 403, code: 'PORTAL_ADMIN_SCOPE_REQUIRED',
      message: { en: 'Agency access is required.', fr: 'L’accès à l’organisme est requis.' }
    })
  }
  return agencyId
}

/**
 * Resolve the server-owned binding without exposing its credential.
 * @param agencyId Resolved GCS Agency ID.
 * @returns Agency binding or safe configuration error.
 */
const connectionFor = async (db: ReturnType<typeof extensionDb>, agencyId: string) => {
  try {
    return { connection: await readAgencyConnection(db, agencyId), error: null }
  } catch {
    return { connection: undefined, error: 'connection-configuration-invalid' }
  }
}

export const getSync = defineGcsExtensionRouteHandler(async context => {
  const agencyId = scope(context)
  const db = extensionDb(context.db)
  const configured = await connectionFor(db, agencyId)
  const connection = configured.connection
  const saved = await db.selectFrom(SYNC_TABLE).selectAll().where('agency_id', '=', agencyId).executeTakeFirst()
  const capabilities = { organizationVerification: false, intakeAcknowledgment: Boolean(connection) }
  if (!connection || (saved && !matchesBinding(saved, connection))) {
    return {
      state: connection || configured.error ? 'failed' : 'unconfigured',
      lastSuccessfulSyncAt: saved?.last_success_at?.toISOString() ?? null,
      errorCode: configured.error ?? (connection ? 'connection-binding-changed' : 'connection-not-configured'),
      connection: null, capabilities,
      work: {
        state: 'blocked', error: configured.error ?? (connection ? 'connection-binding-changed' : 'connection-not-configured'),
        deliveryError: null, lastSuccessAt: saved?.last_success_at?.toISOString() ?? null,
        cursor: '0', pending: 0, blocked: 0
      }
    }
  }

  const identity = owner(connection)
  const [cursor, delivery] = await Promise.all([
    db.selectFrom(EXPORT_TABLE).select(sql<string>`sequence::text`.as('value'))
      .where(eb => eb.and(identity)).orderBy('sequence', 'desc').executeTakeFirst(),
    db.selectFrom(DELIVERY_TABLE).where(eb => eb.and(identity))
      .select([
        sql<string>`count(*) filter (where acknowledged_at is null)`.as('pending'),
        sql<string>`count(*) filter (where outcome->>'status' = 'blocked' or outcome->>'retryable' = 'true')`.as('blocked'),
        sql<string | null>`min(last_error)`.as('error'),
        sql<string | null>`min(status_error)`.as('status_error'),
        sql<string | null>`min(outcome->>'reason') filter (where outcome->>'status' = 'blocked' or outcome->>'retryable' = 'true')`.as('blocked_reason')
      ]).executeTakeFirstOrThrow()
  ])
  const error = saved?.projection_error ?? saved?.feed_error ?? null
  const blocked = Boolean(error && !/^(admin-http-5|exchange-retry-required)/.test(error))
  const running = saved?.cycle_started_at && Date.now() - saved.cycle_started_at.getTime() < 120_000
  const hasWork = !saved || saved.requested || saved.pending_batch !== null || saved.cycle_started_at !== null
  const lastSuccessfulSyncAt = saved?.last_success_at?.toISOString() ?? null
  return {
    state: running ? 'running' : error ? 'failed' : hasWork ? 'queued' : lastSuccessfulSyncAt ? 'succeeded' : 'idle',
    lastSuccessfulSyncAt,
    ...(error ? { errorCode: error } : {}),
    connection: { adminAgencyId: connection.agencyId, connectionId: connection.connectionId, origin: new URL(connection.origin).origin },
    capabilities,
    work: {
      state: running ? 'running' : blocked ? 'blocked' : error ? 'retrying' : hasWork ? 'queued' : 'idle',
      error: running ? null : error,
      deliveryError: delivery.blocked_reason ?? delivery.error ?? delivery.status_error,
      lastSuccessAt: lastSuccessfulSyncAt,
      cursor: cursor?.value ?? '0', pending: Number(delivery.pending), blocked: Number(delivery.blocked)
    }
  }
})

export const requestSync = defineGcsExtensionRouteHandler(async context => {
  const agencyId = scope(context)
  const { connection } = await connectionFor(extensionDb(context.db), agencyId)
  const authorization = context.writeAuthorization
  if (!connection || !authorization) {
    throw createGcsExtensionUserError({
      statusCode: 409, code: 'PORTAL_ADMIN_CONNECTION_UNAVAILABLE',
      message: { en: 'The Portal Admin connection is unavailable.', fr: 'La connexion à Administration du portail est indisponible.' }
    })
  }
  const transaction = syncTransaction(extensionDb(context.db), authorization, connection, false)
  const lastSuccessfulSyncAt = await transaction(async (trx, saved) => {
    await trx.updateTable(SYNC_TABLE).set({ requested: true }).where('agency_id', '=', agencyId).execute()
    await trx.updateTable(DELIVERY_TABLE).set({ next_attempt_at: new Date() })
      .where(eb => eb.and(owner(connection))).where('acknowledged_at', 'is', null).execute()
    return saved.last_success_at?.toISOString() ?? null
  })
  return { state: 'queued', lastSuccessfulSyncAt }
})
