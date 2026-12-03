import { expect, test } from 'bun:test'
import type { GcsExtensionRouteContext, GcsExtensionWriteAuthorization } from '@gcs-ssc/extensions/server'
import { Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'
import manifest from '../extension.config.ts'
import getStatusVisibility from '../server/api/status-visibility.get.ts'
import { saveStatusVisibility } from '../server/api/status-visibility.put.ts'
import { STATUS_VISIBILITY_TABLE } from '../server/config.ts'
import { extensionDb } from '../server/database.ts'
import migration from '../server/migrations/0003_status_visibility.ts'
import { readStatusVisibility } from '../server/status-visibility.ts'
import type { StatusVisibility } from '../shared/status-visibility.ts'

const databaseUrl = process.env.PORTAL_ADMIN_CONNECTOR_TEST_DATABASE_URL
if (databaseUrl && !new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('Disposable PostgreSQL URL required.')

test.skipIf(!databaseUrl)('fences concurrent Agency visibility edits and supports explicitly clearing all buckets', async () => {
  const db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: databaseUrl }) }) })
  let ownsSchema = false
  try {
    await db.schema.createSchema('extensions').execute()
    ownsSchema = true
    await db.transaction().execute(trx => migration.up(trx))
    const selections = { claim: [], forecast: [], application: [], other: [] }
    expect(await readStatusVisibility(db, '1')).toEqual({ version: 0, selections })
    expect(manifest.auditOwnership).toContainEqual({
      table: STATUS_VISIBILITY_TABLE, owner: { kind: 'owner', owner: 'agency', column: 'agency_id' }
    })

    const authorization: GcsExtensionWriteAuthorization = {
      lockAuthState: async trx => { expect(extensionDb(trx).isTransaction).toBe(true) },
      authorizeCurrentEntity: async trx => { expect(extensionDb(trx).isTransaction).toBe(true) },
      validatePortalStatusVisibilityIds: async (_trx, ids) => ids.every(id => id === '10' || id === '11')
    }
    const event = { context: { $db: db, params: { agencyId: '1' } } }
    /**
     * Create a route context for the authorized test Agency.
     * @param input Submitted visibility settings.
     * @returns The request context.
     */
    const context = (input: StatusVisibility): GcsExtensionRouteContext => ({
      event, db, config: {}, agencyConfig: {}, params: event.context.params,
      authorizedScope: { type: 'agency', agencyId: '1' },
      writeAuthorization: authorization,
      readBody: async <T>() => JSON.parse(JSON.stringify(input)) as T,
      getHeader: () => undefined
    })
    const first = { version: 0, selections: { ...selections, claim: ['10'] } }
    const second = { version: 0, selections: { ...selections, application: ['11'] } }
    await expect(getStatusVisibility(event)).rejects.toMatchObject({ statusCode: 403 })
    await expect(saveStatusVisibility({ ...context(first), writeAuthorization: undefined }))
      .rejects.toMatchObject({ statusCode: 403 })
    await expect(saveStatusVisibility({ ...context(first), params: { agencyId: '2' } }))
      .rejects.toMatchObject({ statusCode: 403 })
    await expect(saveStatusVisibility(context({ version: 0, selections: { ...selections, other: ['90'] } })))
      .rejects.toMatchObject({ statusCode: 400, code: 'PORTAL_STATUS_VISIBILITY_INVALID_STATUS' })
    await expect(saveStatusVisibility({ ...context(first), writeAuthorization: {
      ...authorization, validatePortalStatusVisibilityIds: undefined
    } })).rejects.toMatchObject({ statusCode: 503 })
    expect(await readStatusVisibility(db, '1')).toEqual({ version: 0, selections })

    const outcomes = await Promise.allSettled([saveStatusVisibility(context(first)), saveStatusVisibility(context(second))])
    const successes = outcomes.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
    const failures = outcomes.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    expect(successes).toHaveLength(1)
    expect(failures).toMatchObject([{ statusCode: 409, code: 'PORTAL_STATUS_VISIBILITY_STALE' }])
    expect(await readStatusVisibility(db, '1')).toEqual(successes[0])
    expect(await readStatusVisibility(db, '2')).toEqual({ version: 0, selections })
    const clear = { version: 1, selections }
    expect(await saveStatusVisibility(context(clear))).toEqual({ version: 2, selections })
    expect(await readStatusVisibility(db, '1')).toEqual({ version: 2, selections })
    await expect(saveStatusVisibility(context({ ...second, version: 1 }))).rejects.toMatchObject({ statusCode: 409 })
  } finally {
    if (ownsSchema) await db.schema.dropSchema('extensions').cascade().execute()
    await db.destroy()
  }
})
