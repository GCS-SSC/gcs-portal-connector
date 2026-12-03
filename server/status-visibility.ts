import { statusVisibilitySchema } from '../shared/status-visibility.ts'
import type { StatusVisibility } from '../shared/status-visibility.ts'
import { extensionDb } from './database.ts'
import { STATUS_VISIBILITY_TABLE } from './config.ts'

export { STATUS_VISIBILITY_BUCKETS } from '../shared/status-visibility.ts'
export type { StatusVisibility, StatusVisibilityBucket } from '../shared/status-visibility.ts'

/**
 * Read Agency settings, defaulting every form type to private.
 * @param db Host-supplied database or transaction.
 * @param agencyId Authorized Agency ID.
 * @returns Current visibility settings and version.
 */
export const readStatusVisibility = async (db: unknown, agencyId: string): Promise<StatusVisibility> => {
  const row = await extensionDb(db).selectFrom(STATUS_VISIBILITY_TABLE).select(['version', 'selections'])
    .where('agency_id', '=', agencyId).executeTakeFirst()
  return row
    ? statusVisibilitySchema.parse(row)
    : {
        version: 0,
        selections: { claim: [], forecast: [], application: [], other: [] }
      }
}
