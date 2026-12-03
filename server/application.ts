import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { GcsExtensionWriteAuthorization } from '@gcs-ssc/extensions/server'
import { z } from 'zod'
import type { adminClient } from './admin-client.ts'
import { nativeId } from './config.ts'
import type { Connection } from './config.ts'
import { immutableEvidence } from './exchange.ts'
import type { SubmissionExport } from './exchange.ts'
import type { ProcessingOutcome } from './host-capabilities.ts'

const applicationLink = z.object({ contextId: nativeId, proponentId: nativeId })
const publishedMapping = z.object({
  kind: z.literal('opportunity'), streamId: nativeId, proponentIds: z.array(nativeId)
})
const allowsApplicant = (proponentIds: string[], applicant: string) =>
  proponentIds.length === 0 || proponentIds.includes(applicant)

const pending = (reason: string) => ({ status: 'staged', reason, retryable: true } as const)
const blocked = (reason: string) => ({ status: 'blocked', reason } as const)

/**
 * @param connection Validated Portal Admin connection.
 * @returns Stable source identity for native Intake receipts.
 */
export const intakeSourceSystem = (connection: Connection) => {
  const binding = JSON.stringify([new URL(connection.origin).origin, connection.agencyId, connection.connectionId])
  return `portal-admin:${createHash('sha256').update(binding).digest('hex')}`
}

/**
 * Import all pinned forms as one Intake under the authorized Agency transaction.
 * @param input Scoped operation inputs.
 * @param input.authorization Host-bound write authorization.
 * @param input.trx Active authorized transaction.
 * @param input.connection Server-owned connection and Intake group.
 * @param input.client Admin client for this connection.
 * @param input.entry Complete submission export.
 * @returns A delivery outcome to commit before acknowledging Admin.
 */
export const receiveApplication = async (input: {
  authorization: GcsExtensionWriteAuthorization
  trx: unknown
  connection: Connection
  client: ReturnType<typeof adminClient>
  entry: SubmissionExport
}): Promise<ProcessingOutcome> => {
  const { authorization, trx, connection, client, entry } = input
  const { context, link, subject, items } = entry.payload
  if (subject !== 'application' || context.kind !== 'opportunity' || link.active !== true
    || items.some(item => item.delivery.kind !== 'evidence')) {
    return blocked('invalid-application-export')
  }
  const mapped = applicationLink.safeParse(link)
  if (!mapped.success) return pending('intake-mapping-pending')
  const { contextId: opportunityId, proponentId: applicantRecipientId } = mapped.data
  const pinned = publishedMapping.safeParse(context)
  if (!pinned.success || !allowsApplicant(pinned.data.proponentIds, applicantRecipientId)) {
    return blocked('application-publication-mapping-conflict')
  }
  if (!connection.intakeGroupId) return pending('intake-group-pending')
  if (!authorization.receiveFundingCaseIntake || !authorization.projectFundingOpportunity) {
    return pending('intake-receipt-sdk-unavailable')
  }
  const projected = await authorization.projectFundingOpportunity(trx, opportunityId)
  if (!projected) return pending('intake-opportunity-unavailable')
  if (projected.agency.id !== connection.hostAgencyId || projected.opportunityId !== opportunityId
    || projected.stream.id !== pinned.data.streamId) {
    return blocked('application-publication-mapping-conflict')
  }
  if (!projected.active) return pending('intake-opportunity-unavailable')

  const live = await client.submission(entry.submissionId, entry.sequence)
  const sourceExport = z.record(z.string(), z.json()).parse(immutableEvidence(entry))
  if (!isDeepStrictEqual(immutableEvidence(live), sourceExport)) return blocked('application-export-conflict')
  if (!live.linkCurrent) return pending('link-inactive-or-revised')

  const sourceSystem = intakeSourceSystem(connection)
  const sourceSubmissionId = entry.submissionId
  const digest = createHash('sha256').update(JSON.stringify([sourceSystem, sourceSubmissionId])).digest()
  const applicationId = String((digest.readBigUInt64BE() % BigInt('9223372036854775807')) + BigInt(1))
  const result = await authorization.receiveFundingCaseIntake(trx, {
    opportunityId, applicantRecipientId, groupId: connection.intakeGroupId,
    applicationId, sourceSystem, sourceSubmissionId, sourceExport, application: sourceExport,
    revision: entry.revision,
    ...(entry.revision > 1 ? { expectedRevision: entry.revision - 1 } : {})
  })
  switch (result.status) {
    case 'created':
    case 'already_imported':
    case 'resubmitted': {
      if (result.revision !== entry.revision) throw new Error('The host returned a different Intake revision.')
      const id = nativeId.parse(result.intakeId)
      return { status: 'imported', kind: 'intake', nativeId: id, nativeSubmissionId: id }
    }
    case 'mapping_pending':
    case 'group_pending':
    case 'opportunity_unavailable':
    case 'submitted_status_unavailable':
      return pending(`intake-${result.status.replaceAll('_', '-')}`)
    case 'intake_id_conflict':
    case 'source_conflict':
    case 'application_id_conflict':
    case 'revision_conflict':
      return blocked(`intake-${result.status.replaceAll('_', '-')}`)
  }
}
