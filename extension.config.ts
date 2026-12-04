import { defineGcsAuditOwnership, defineGcsExtension } from '@gcs-ssc/extensions'
import { DELIVERY_TABLE, EXPORT_TABLE, STATUS_VISIBILITY_TABLE, SYNC_TABLE } from './server/config.ts'

export default defineGcsExtension({
  key: 'gcs-portal-connector',
  sdkVersion: '^0.4.0',
  name: { en: 'GCS Portal Connector', fr: 'Connecteur du portail GCS' },
  description: {
    en: 'Synchronizes Agency context and submission evidence with Portal Admin.',
    fr: 'Synchronise le contexte de l’organisme et les éléments de preuve des soumissions avec Administration du portail.'
  },
  configurationScope: 'agency',
  configurationAccess: 'manager',
  requiredHostCapabilities: [
    'agency-only-configuration', 'configuration-access', 'server-handlers', 'server-handler-rbac',
    'migrations', 'audit-ownership', 'extension-lifecycle-hooks', 'background-queue', 'agreement-submission-receipt', 'portal-agency-context-v1',
    'scheduled-intake-import', 'funding-case-intake-receipt',
    'agency-config', 'extension-secrets', 'extension-ui', 'extension-api-client', 'agency-workspace', 'agency-workspace-navigation'
  ],
  admin: {
    agency: { path: './components/AgencyWorkspace.vue' },
    agencyWorkspace: {
      navigation: { category: 'management', order: 81 },
      label: { en: 'Portal', fr: 'Portail' },
      icon: 'i-lucide-refresh-cw',
      tabs: [
        { id: 'sync', label: { en: 'Sync', fr: 'Synchronisation' }, icon: 'i-lucide-refresh-cw' },
        { id: 'connection-settings', label: { en: 'Connection settings', fr: 'Paramètres de connexion' }, icon: 'i-lucide-key-round' },
        { id: 'status-visibility', label: { en: 'Status visibility', fr: 'Visibilité des statuts' }, icon: 'i-lucide-eye' }
      ]
    }
  },
  auditOwnership: defineGcsAuditOwnership([
    { table: SYNC_TABLE, owner: { kind: 'owner', owner: 'agency', column: 'agency_id' } },
    { table: EXPORT_TABLE, owner: { kind: 'owner', owner: 'agency', column: 'agency_id' } },
    { table: STATUS_VISIBILITY_TABLE, owner: { kind: 'owner', owner: 'agency', column: 'agency_id' } },
    { table: DELIVERY_TABLE, owner: { kind: 'owner', owner: 'agency', column: 'agency_id' } }
  ]),
  nitroPlugin: './server/import-queue.ts',
  migrations: [
    { path: './server/migrations/0001_delivery.ts' },
    { path: './server/migrations/0002_application_delivery.ts' },
    { path: './server/migrations/0003_status_visibility.ts' }
  ],
  serverHandlers: [
    {
      route: '/agencies/[agencyId]/connection', method: 'get',
      rbac: { subject: 'agency', action: 'delete', agency: { param: 'agencyId' } },
      path: './server/api/connection.get.ts'
    },
    {
      route: '/agencies/[agencyId]/connection', method: 'put',
      rbac: { subject: 'agency', action: 'delete', agency: { param: 'agencyId' } },
      path: './server/api/connection.put.ts'
    },
    {
      route: '/agencies/[agencyId]/status-visibility', method: 'get',
      rbac: { subject: 'agency', action: 'read', agency: { param: 'agencyId' } },
      path: './server/api/status-visibility.get.ts'
    },
    {
      route: '/agencies/[agencyId]/status-visibility', method: 'put',
      rbac: { subject: 'agency', action: 'delete', agency: { param: 'agencyId' } },
      path: './server/api/status-visibility.put.ts'
    },
    {
      route: '/agencies/[agencyId]/sync/status', method: 'get',
      rbac: { subject: 'agency', action: 'read', agency: { param: 'agencyId' } },
      path: './server/api/sync.get.ts'
    },
    {
      route: '/agencies/[agencyId]/sync/run', method: 'post',
      rbac: { subject: 'agency', action: 'delete', agency: { param: 'agencyId' } },
      path: './server/api/sync.post.ts'
    }
  ]
})
