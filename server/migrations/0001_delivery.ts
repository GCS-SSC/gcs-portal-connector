import { defineGcsExtensionMigration } from '@gcs-ssc/extensions/server'
import { sql } from 'kysely'

export default defineGcsExtensionMigration({
  /**
   * Install connection, export, and receipt state together.
   * @param db Host-supplied Kysely client or transaction.
   */
  up: async (db) => {
    await sql`
      CREATE TABLE extensions.gcs_portal_connector_sync (
        agency_id bigint PRIMARY KEY,
        connection_id text NOT NULL,
        admin_agency_id text NOT NULL,
        origin text NOT NULL,
        requested boolean NOT NULL DEFAULT true,
        cycle_started_at timestamptz,
        last_success_at timestamptz,
        projection_error text,
        feed_error text,
        published_revision integer NOT NULL DEFAULT 0,
        published_digest text,
        pending_batch jsonb,
        pending_status_ids text[] NOT NULL DEFAULT '{}',
        UNIQUE (origin, admin_agency_id, connection_id)
      )
    `.execute(db)
    await sql`
      CREATE TABLE extensions.gcs_portal_connector_export (
        agency_id bigint NOT NULL,
        connection_id text NOT NULL,
        sequence bigint NOT NULL CHECK (sequence > 0),
        submission_id text NOT NULL,
        evidence jsonb NOT NULL,
        PRIMARY KEY (agency_id, connection_id, sequence)
      )
    `.execute(db)
    await sql`
      CREATE TABLE extensions.gcs_portal_connector_delivery (
        agency_id bigint NOT NULL,
        connection_id text NOT NULL,
        sequence bigint NOT NULL,
        item_id text NOT NULL,
        outcome jsonb,
        acknowledged_at timestamptz,
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        last_error text,
        status_checked_at timestamptz,
        status_error text,
        PRIMARY KEY (agency_id, connection_id, sequence, item_id),
        FOREIGN KEY (agency_id, connection_id, sequence)
          REFERENCES extensions.gcs_portal_connector_export (agency_id, connection_id, sequence),
        CHECK (acknowledged_at IS NULL OR outcome IS NOT NULL)
      )
    `.execute(db)
    await sql`
      CREATE INDEX gcs_portal_connector_pending_delivery
        ON extensions.gcs_portal_connector_delivery (agency_id, connection_id, next_attempt_at, sequence)
        WHERE acknowledged_at IS NULL
    `.execute(db)
  },
  /**
   * Remove dependent tables before their owners.
   * @param db Host-supplied Kysely client or transaction.
   */
  down: async (db) => {
    await db.schema.dropTable('extensions.gcs_portal_connector_delivery').execute()
    await db.schema.dropTable('extensions.gcs_portal_connector_export').execute()
    await db.schema.dropTable('extensions.gcs_portal_connector_sync').execute()
  }
})
