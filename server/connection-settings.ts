import {
  createGcsExtensionUserError, defineGcsExtensionRouteHandler,
  getEncryptedExtensionSecret, setEncryptedExtensionSecret
} from '@gcs-ssc/extensions/server'
import type { GcsExtensionRouteContext } from '@gcs-ssc/extensions/server'
import { sql, type Kysely } from 'kysely'
import { connectionSchema, EXTENSION_KEY, nativeId, readConnections, SYNC_TABLE } from './config.ts'
import { readAdminConnectionIdentity } from './admin-client.ts'
import { extensionDb } from './database.ts'
import type { ExtensionDatabase } from './database.ts'
import { SyncBlock, syncTransaction } from './sync.ts'

const secretOptions = (agencyId: string, rootKey: string) => ({
  rootKey, extensionKey: EXTENSION_KEY, ownerType: 'agency' as const, ownerId: agencyId, secretKey: 'portal-admin-connection'
})

export const readAgencyConnection = async (db: ExtensionDatabase, agencyId: string, legacy = readConnections()) => {
  const rootKey = process.env.GCS_EXTENSION_SECRETS_KEY
  if (rootKey) {
    const secret = await getEncryptedExtensionSecret(db as unknown as Kysely<never>, secretOptions(agencyId, rootKey))
    if (secret !== null) return connectionSchema.parse(secret)
  }
  return legacy.find(candidate => candidate.hostAgencyId === agencyId)
}

const connectionInput = connectionSchema.omit({ hostAgencyId: true, intakeGroupId: true, agencyId: true, agencyName: true })

const settingsError = () => createGcsExtensionUserError({
  statusCode: 409, code: 'PORTAL_ADMIN_SETTINGS_UNAVAILABLE',
  message: {
    en: 'Check the connection details and approved Portal Admin origin. An existing connection can only have its API key rotated.',
    fr: 'Vérifiez les détails de connexion et l’origine approuvée de l’administration du portail. Seule la clé API d’une connexion existante peut être remplacée.'
  }
})

const settingsAgency = (context: GcsExtensionRouteContext) => {
  const agencyId = nativeId.parse(context.params.agencyId)
  if (context.authorizedScope?.type !== 'agency' || context.authorizedScope.agencyId !== agencyId) {
    throw createGcsExtensionUserError({
      statusCode: 403, code: 'PORTAL_ADMIN_SCOPE_REQUIRED',
      message: { en: 'Agency access is required.', fr: 'L’accès à l’organisme est requis.' }
    })
  }
  return agencyId
}

export const getConnectionSettings = defineGcsExtensionRouteHandler(async context => {
  const agencyId = settingsAgency(context)
  const connection = await readAgencyConnection(extensionDb(context.db), agencyId)
  return {
    configured: Boolean(connection),
    agencyName: connection?.agencyName ?? null,
    connectionId: connection?.connectionId ?? '',
    origin: connection?.origin ?? ''
  }
})

export const putConnectionSettings = defineGcsExtensionRouteHandler(async context => {
  const agencyId = settingsAgency(context)
  const input = connectionInput.safeParse(await context.readBody())
  const authorization = context.writeAuthorization
  const rootKey = process.env.GCS_EXTENSION_SECRETS_KEY
  if (!input.success || !authorization || !rootKey) throw settingsError()

  const db = extensionDb(context.db)
  const legacy = readConnections()
  const current = await readAgencyConnection(db, agencyId, legacy)
  const origin = new URL(input.data.origin).origin
  const allowed = process.env.GCS_SSC_PORTAL_ADMIN_ORIGINS?.split(',').map(value => value.trim()) ?? []
  if (!allowed.includes(origin) && (!current || new URL(current.origin).origin !== origin)) throw settingsError()
  const identity = await readAdminConnectionIdentity({ origin, token: input.data.token }).catch(() => {
    throw settingsError()
  })
  if (identity.connectionId !== input.data.connectionId || (current && (
    new URL(current.origin).origin !== origin || current.agencyId !== identity.agencyId || current.connectionId !== identity.connectionId
  ))) throw settingsError()
  const connection = {
    ...identity, token: input.data.token, origin, hostAgencyId: agencyId,
    ...(current?.intakeGroupId ? { intakeGroupId: current.intakeGroupId } : {})
  }
  const source = [origin, connection.agencyId, connection.connectionId]
  if (legacy.some(candidate => candidate.hostAgencyId !== agencyId
    && new URL(candidate.origin).origin === origin && candidate.agencyId === connection.agencyId
    && candidate.connectionId === connection.connectionId)) throw settingsError()
  try {
    await syncTransaction(db, authorization, connection, false)(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(source)}::text, 0))`.execute(trx)
      const duplicate = await trx.selectFrom(SYNC_TABLE).select('agency_id')
        .where('origin', '=', origin).where('admin_agency_id', '=', connection.agencyId)
        .where('connection_id', '=', connection.connectionId).where('agency_id', '!=', agencyId)
        .executeTakeFirst()
      if (duplicate) throw settingsError()
      await setEncryptedExtensionSecret(trx as unknown as Kysely<never>, {
        ...secretOptions(agencyId, rootKey), value: connection
      })
    })
  } catch (error) {
    if (error instanceof SyncBlock) throw settingsError()
    throw error
  }
  return { configured: true, agencyName: connection.agencyName, connectionId: connection.connectionId, origin }
})
