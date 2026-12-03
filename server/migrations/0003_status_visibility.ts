import { defineGcsExtensionMigration } from '@gcs-ssc/extensions/server'
import { sql } from 'kysely'

export default defineGcsExtensionMigration({
  /**
   * Install the Agency visibility settings table.
   * @param db Host migration database.
   */
  up: async db => {
    await sql`
      CREATE TABLE extensions.gcs_portal_connector_status_visibility (
        agency_id bigint PRIMARY KEY,
        version integer NOT NULL CHECK (version > 0),
        selections jsonb NOT NULL CHECK (jsonb_typeof(selections) = 'object')
      )
    `.execute(db)
  }
})
