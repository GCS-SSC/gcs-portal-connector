import { z } from 'zod'
import type { Connection } from './config.ts'
import { nativeId, revision, sequence, sourceId } from './config.ts'

const link = z.looseObject({
  id: sourceId,
  revision,
  contextId: sourceId,
  organizationId: sourceId,
  proponentId: sourceId,
  connectionId: sourceId
})
const delivery = z.discriminatedUnion('kind', [
  z.looseObject({ kind: z.literal('evidence') }),
  z.looseObject({ kind: z.literal('blocked'), reason: z.string().min(1).max(255) }),
  z.looseObject({ kind: z.literal('claim'), payload: z.json() }),
  z.looseObject({ kind: z.literal('forecast'), payload: z.json() })
])
const item = z.looseObject({
  itemId: sourceId, formId: sourceId, formRevision: revision,
  definition: z.record(z.string(), z.json()), answers: z.record(z.string(), z.json()),
  attachments: z.array(z.json()), delivery
}).refine(value => value.itemId === value.formId)
const submission = z.looseObject({
  formatVersion: z.literal(1),
  submissionId: sourceId,
  revision,
  agencyId: sourceId,
  organizationId: sourceId,
  publicationId: sourceId,
  contextRevision: revision,
  submittedAt: z.iso.datetime(),
  submittedBy: z.string().min(1),
  subject: z.enum(['agreement', 'claim', 'forecast', 'application']),
  context: z.looseObject({ kind: z.enum(['agreement', 'opportunity']), streamId: sourceId }),
  link,
  items: z.array(item).min(1).max(100).refine(items => new Set(items.map(item => item.itemId)).size === items.length)
})

const followUpFields = {
  submissionId: sourceId, revision, sequence: revision, linkId: sourceId, linkRevision: revision,
  nativeId, nativeSubmissionId: nativeId, commandId: sourceId
}
const pickup = z.looseObject({
  ...followUpFields, action: z.literal('return-pickup'), returnId: sourceId, nativeRevision: revision
})
const reply = z.looseObject({
  ...followUpFields, action: z.literal('information-reply'), threadId: sourceId.optional(), requestId: sourceId,
  message: z.string().trim().min(1).max(5000), nativeRevision: revision.nullable()
})

const exportFields = {
  sequence: sequence.refine(value => value !== '0'),
  submissionId: sourceId,
  revision,
  linkId: sourceId,
  linkRevision: revision,
  linkCurrent: z.boolean(),
  createdAt: z.iso.datetime()
}
export const exportEntry = z.discriminatedUnion('kind', [
  z.looseObject({ ...exportFields, kind: z.literal('submission'), payload: submission }),
  z.looseObject({ ...exportFields, kind: z.literal('return-pickup'), payload: pickup }),
  z.looseObject({ ...exportFields, kind: z.literal('information-reply'), payload: reply })
])
const exportPage = z.object({ entries: z.array(exportEntry).max(10), nextCursor: sequence })

export type ExportEntry = z.infer<typeof exportEntry>
export type SubmissionExport = Extract<ExportEntry, { kind: 'submission' }>
export const APPLICATION_ITEM_ID = 'application'

export const isApplicationExport = (entry: SubmissionExport) =>
  entry.payload.subject === 'application' || entry.payload.context.kind === 'opportunity'

export type FollowUpEvidence = z.infer<typeof pickup> | z.infer<typeof reply>

/**
 * Require the export envelope and submitted identity to agree.
 * @param entry Validated Admin export.
 * @param connection Server-provisioned Agency and connection binding.
 * @returns The validated scoped export.
 */
export const scopedEntry = (entry: ExportEntry, connection: Connection): ExportEntry => {
  const { payload } = entry
  const linkId = entry.kind === 'submission' ? entry.payload.link.id : entry.payload.linkId
  const linkRevision = entry.kind === 'submission' ? entry.payload.link.revision : entry.payload.linkRevision
  if (payload.submissionId !== entry.submissionId || payload.revision !== entry.revision
    || linkId !== entry.linkId || linkRevision !== entry.linkRevision) {
    throw new Error('Admin export has inconsistent submission or link identity.')
  }
  if (entry.kind === 'submission' &&
    (entry.payload.agencyId !== connection.agencyId || entry.payload.link.connectionId !== connection.connectionId
      || entry.payload.organizationId !== entry.payload.link.organizationId)) {
    throw new Error('Admin export does not match the configured agency and connection.')
  }
  return entry
}

/**
 * Reject pages that can skip evidence or move the durable cursor backward.
 * @param input Admin data or scoped operation input.
 * @param connection Server-provisioned Agency and connection binding.
 * @param after Last staged export cursor.
 * @returns Validated exports in cursor order.
 */
export const scopedPage = (input: unknown, connection: Connection, after: string) => {
  const page = exportPage.parse(input)
  let cursor = after
  for (const entry of page.entries) {
    scopedEntry(entry, connection)
    if (BigInt(entry.sequence) <= BigInt(cursor)) throw new Error('Admin export order is invalid.')
    cursor = entry.sequence
  }
  if (page.nextCursor !== cursor) throw new Error('Admin export cursor does not match the staged entries.')
  return page.entries
}

export const immutableEvidence = ({ linkCurrent: _linkCurrent, ...evidence }: ExportEntry) => {
  return evidence
}
