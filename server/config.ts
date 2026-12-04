import { z } from 'zod'
import { nativeId } from '../shared/database-id.ts'

export { nativeId, sequence } from '../shared/database-id.ts'

export const EXTENSION_KEY = 'gcs-portal-connector'
export const SYNC_TABLE = 'extensions.gcs_portal_connector_sync'
export const DELIVERY_TABLE = 'extensions.gcs_portal_connector_delivery'
export const EXPORT_TABLE = 'extensions.gcs_portal_connector_export'
export const STATUS_VISIBILITY_TABLE = 'extensions.gcs_portal_connector_status_visibility'
export const sourceId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/)
export const revision = z.number().int().min(1).max(2147483647)

const secureOrigin = z.url().refine(value => {
  const url = new URL(value)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  return (url.protocol === 'https:' || (loopback && url.protocol === 'http:'))
    && url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash
}, 'Use an HTTPS origin or a loopback HTTP origin.')

export const connectionSchema = z.object({
  hostAgencyId: nativeId,
  agencyId: sourceId,
  agencyName: z.object({ en: z.string(), fr: z.string() }).optional(),
  connectionId: sourceId,
  origin: secureOrigin,
  intakeGroupId: nativeId.optional(),
  token: z.string().regex(/^gcs_[a-zA-Z0-9_-]{43}$/)
}).strict()

export type Connection = z.infer<typeof connectionSchema>

/**
 * Reject duplicate host agencies, Admin connections, and credentials before scheduling work.
 * @returns Validated connection bindings.
 */
export const readConnections = (): Connection[] => {
  const raw = process.env.GCS_SSC_PORTAL_ADMIN_CONNECTIONS
  if (!raw) return []
  try {
    const input: unknown = JSON.parse(raw)
    const connections = z.array(connectionSchema).parse(input)
    for (const keys of [
      connections.map(connection => connection.hostAgencyId),
      connections.map(connection => JSON.stringify([new URL(connection.origin).origin, connection.agencyId, connection.connectionId])),
      connections.map(connection => connection.token)
    ]) {
      if (new Set(keys).size !== connections.length) throw new Error('Duplicate connection binding.')
    }
    return connections
  } catch {
    throw new Error('Invalid GCS_SSC_PORTAL_ADMIN_CONNECTIONS configuration.')
  }
}
