import { createGcsExtensionUserError, defineGcsExtensionRouteHandler } from '@gcs-ssc/extensions/server'
import type { GcsExtensionRouteContext } from '@gcs-ssc/extensions/server'
import { STATUS_VISIBILITY_BUCKETS, statusVisibilitySchema } from '../../shared/status-visibility.ts'
import { STATUS_VISIBILITY_TABLE } from '../config.ts'
import { extensionDb, json } from '../database.ts'
import { statusVisibilityAgency } from '../status-visibility-route.ts'

/**
 * Replace the Agency’s visibility selections if the version still matches.
 * @param context Host-authorized route context.
 * @returns The committed settings and their new version.
 */
export const saveStatusVisibility = async (context: GcsExtensionRouteContext) => {
  const agencyId = statusVisibilityAgency(context)
  const authorization = context.writeAuthorization
  if (!authorization) {
    throw createGcsExtensionUserError({
      statusCode: 403, code: 'PORTAL_STATUS_VISIBILITY_MANAGER_REQUIRED',
      message: { en: 'Agency Manager access is required.', fr: 'L’accès de gestionnaire de l’organisme est requis.' }
    })
  }

  const input = statusVisibilitySchema.safeParse(await context.readBody())
  if (!input.success) {
    throw createGcsExtensionUserError({
      statusCode: 400, code: 'PORTAL_STATUS_VISIBILITY_INVALID',
      message: { en: 'The status selections are invalid.', fr: 'La sélection de statuts est invalide.' }
    })
  }

  const { version, selections } = input.data
  return extensionDb(context.db).transaction().execute(async trx => {
    await authorization.lockAuthState(trx)
    await (authorization.authorizeCurrentScope ?? authorization.authorizeCurrentEntity)(trx)

    const statusIds = [...new Set(STATUS_VISIBILITY_BUCKETS.flatMap(bucket => selections[bucket]))]
    if (statusIds.length) {
      if (!authorization.validatePortalStatusVisibilityIds) {
        throw createGcsExtensionUserError({
          statusCode: 503, code: 'PORTAL_STATUS_VISIBILITY_CATALOG_UNAVAILABLE',
          message: { en: 'The Agency status catalog could not be verified.', fr: 'Le catalogue des statuts de l’organisme n’a pas pu être vérifié.' }
        })
      }
      const valid = await authorization.validatePortalStatusVisibilityIds(trx, statusIds)
      if (valid !== true) {
        throw createGcsExtensionUserError({
          statusCode: 400, code: 'PORTAL_STATUS_VISIBILITY_INVALID_STATUS',
          message: { en: 'Refresh and select current Agency statuses.', fr: 'Actualisez et sélectionnez des statuts actuels de l’organisme.' }
        })
      }
    }

    const values = { version: version + 1, selections: json(selections) }
    const saved = version === 0
      ? await trx.insertInto(STATUS_VISIBILITY_TABLE).values({ agency_id: agencyId, ...values })
          .onConflict(conflict => conflict.column('agency_id').doNothing())
          .returning('version').executeTakeFirst()
      : await trx.updateTable(STATUS_VISIBILITY_TABLE).set(values)
          .where('agency_id', '=', agencyId).where('version', '=', version)
          .returning('version').executeTakeFirst()
    if (!saved) {
      throw createGcsExtensionUserError({
        statusCode: 409, code: 'PORTAL_STATUS_VISIBILITY_STALE',
        message: { en: 'Visibility settings changed. Refresh before saving again.', fr: 'Les paramètres de visibilité ont changé. Actualisez avant d’enregistrer de nouveau.' }
      })
    }
    return { version: saved.version, selections }
  })
}

export default defineGcsExtensionRouteHandler(saveStatusVisibility)
