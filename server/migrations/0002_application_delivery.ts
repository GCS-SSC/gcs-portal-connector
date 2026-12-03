import { defineGcsExtensionMigration } from '@gcs-ssc/extensions/server'
import { sql } from 'kysely'
import { APPLICATION_ITEM_ID } from '../exchange.ts'
import { DELIVERY_TABLE, EXPORT_TABLE } from '../config.ts'

export default defineGcsExtensionMigration({
  /**
   * Replace legacy application form work with one delivery per immutable export.
   * @param db Host-supplied migration database.
   */
  up: async (db) => {
    const applications = sql`
      SELECT agency_id, connection_id, sequence FROM ${sql.table(EXPORT_TABLE)}
      WHERE evidence->>'kind' = 'submission'
        AND (evidence #>> '{payload,subject}' = 'application'
          OR evidence #>> '{payload,context,kind}' = 'opportunity')
    `
    await sql`
      DELETE FROM ${sql.table(DELIVERY_TABLE)}
      WHERE (agency_id, connection_id, sequence) IN (${applications})
    `.execute(db)
    await sql`
      INSERT INTO ${sql.table(DELIVERY_TABLE)} (agency_id, connection_id, sequence, item_id)
      SELECT agency_id, connection_id, sequence, ${APPLICATION_ITEM_ID} FROM (${applications}) AS applications
    `.execute(db)
  }
})
