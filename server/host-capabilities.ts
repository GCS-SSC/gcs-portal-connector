import { MoneySchema } from '@gcs-ssc/extensions/money'
import type { GcsExtensionPortalAgreementSubmissionCommand, GcsExtensionWriteAuthorization } from '@gcs-ssc/extensions/server'
import { z } from 'zod'
import type { FollowUpEvidence } from './exchange.ts'
import { nativeId, revision, sourceId } from './config.ts'

const month = z.number().int().min(0).max(11)
const money = MoneySchema.refine(amount => amount.amount.length <= 38 && BigInt(amount.amount) >= BigInt(0))
const label = z.string().max(255).nullable()
const nativeScope = {
  agreementId: nativeId,
  streamId: nativeId,
  fiscalYearId: nativeId,
  applicantRecipientId: nativeId,
  customFieldDefinitions: z.array(z.json()).optional(),
  customFields: z.record(z.string(), z.json()).optional()
}

const claim = z.object({
  ...nativeScope,
  isFinalForYear: z.boolean(),
  periodStart: month,
  periodEnd: month,
  receivedDate: z.iso.date().refine(value => !value.startsWith('0000-')),
  lineItems: z.array(z.object({
    sourceLineId: z.string().min(1).max(255).optional(),
    budgetLineItemId: nativeId.nullable(),
    submittedCostCategory: label.optional(),
    submittedCostSubsection: label.optional(),
    submittedLineItem: label.optional(),
    description: z.string().trim().min(1),
    amount: money
  })).min(1).max(500)
}).refine(input => input.periodStart <= input.periodEnd)

const forecast = z.object({
  ...nativeScope,
  lineItems: z.array(z.object({
    budgetLineItemId: nativeId,
    month,
    amount: money,
    totalAmount: money.optional()
  })).min(1).max(2400)
}).refine(input => new Set(input.lineItems.map(line =>
  `${line.budgetLineItemId}:${line.month}`)).size === input.lineItems.length)

export const outcomeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('staged'), reason: z.string().trim().min(1).max(255) }),
  z.object({ status: z.literal('blocked'), reason: z.string().trim().min(1).max(255) }),
  z.object({ status: z.literal('imported'), kind: z.enum(['claim', 'forecast', 'intake']), nativeId })
])
export type Outcome = z.infer<typeof outcomeSchema>
export const processingOutcomeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('staged'), reason: z.string(), retryable: z.literal(true).optional() }),
  z.object({ status: z.literal('blocked'), reason: z.string(), retryable: z.literal(true).optional() }),
  z.object({
    status: z.literal('imported'), kind: z.enum(['claim', 'forecast', 'intake']), nativeId, nativeSubmissionId: nativeId
  }),
  z.object({ status: z.literal('applied'), nativeRevision: revision })
])
export type ProcessingOutcome = z.infer<typeof processingOutcomeSchema>

const financialReceipt = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('claim'), payload: claim }),
  z.object({ kind: z.literal('forecast'), payload: forecast })
])

type Source = {
  connectionId: string
  submissionId: string
  itemId: string
  sequence: string
  revision: number
}

const terminalFollowUpBlocks = new Set([
  'invalid-financial-follow-up', 'return-changed', 'request-unavailable',
  'follow-up-command-conflict', 'request-closed', 'request-read-only'
])

export type PortalFollowUpCommand = {
  source: Source
  evidence: FollowUpEvidence
}

const hostBlocked = z.object({ status: z.literal('blocked'), reason: z.string().regex(/^[a-z0-9_-]{1,120}$/) })
const hostReceiptResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('received'), agreementSubmissionId: nativeId, targetId: nativeId }),
  hostBlocked
])
const hostFollowUpResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('applied'), nativeRevision: revision }),
  hostBlocked
])

const reviewerName = z.string().trim().min(1).max(200).optional()
const projectedFollowUp = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('information-requested'), eventId: sourceId, threadId: sourceId, requestId: sourceId, message: z.string().trim().min(1).max(20000), reviewerName }),
  z.strictObject({ action: z.literal('information-closed'), eventId: sourceId, threadId: sourceId, requestId: sourceId }),
  z.strictObject({ action: z.literal('return-offered'), eventId: sourceId, returnId: sourceId, nativeRevision: revision, message: z.string().trim().min(1).max(500), reviewerName }),
  z.strictObject({ action: z.literal('return-withdrawn'), eventId: sourceId, returnId: sourceId, nativeRevision: revision })
])
export type ProjectedFollowUp = z.infer<typeof projectedFollowUp>
export const projectedFollowUps = z.array(projectedFollowUp)

export interface PortalAgreementSubmissionsV1 {
  receive(db: unknown, command: GcsExtensionPortalAgreementSubmissionCommand): Promise<z.infer<typeof hostReceiptResult>>
  applyFollowUp(db: unknown, command: PortalFollowUpCommand): Promise<z.infer<typeof hostFollowUpResult>>
  projectFollowUps(db: unknown, command: { source: Source, nativeId: string, nativeSubmissionId: string }): Promise<ProjectedFollowUp[]>
}

/**
 * Check each SDK operation independently so unsupported follow-ups stay staged.
 * @param authorization Host-bound write authorization.
 * @returns Available native receipt operations.
 */
export const detectPortalAgreementSubmissions = (authorization: GcsExtensionWriteAuthorization) => {
  if (!('portalAgreementSubmissionsV1' in authorization)) return
  const candidate = authorization.portalAgreementSubmissionsV1
  if (typeof candidate !== 'object' || candidate === null) return
  return {
    receive: 'receive' in candidate && typeof candidate.receive === 'function'
      ? candidate.receive.bind(candidate)
      : undefined,
    applyFollowUp: 'applyFollowUp' in candidate && typeof candidate.applyFollowUp === 'function'
      ? candidate.applyFollowUp.bind(candidate)
      : undefined,
    projectFollowUps: 'projectFollowUps' in candidate && typeof candidate.projectFollowUps === 'function'
      ? candidate.projectFollowUps.bind(candidate)
      : undefined
  }
}

/**
 * Validate the native financial mapping before asking the host to receive it.
 * @param authorization Host-bound write authorization.
 * @param db Host-supplied Kysely client or transaction.
 * @param command Validated native operation inputs.
 * @param command.source Stable source keys and export revision.
 * @param command.delivery Portal financial delivery payload.
 * @param command.agreementId Agreement pinned to the verified link.
 * @param command.streamId Stream pinned to the exported context.
 * @param command.proponentId Proponent pinned to the verified link.
 * @param command.subject Subject of the submitted bundle.
 * @param command.evidence Immutable Portal item.
 * @param command.requireCurrentLink Checks current link and immutable export identity before writing.
 * @returns Native receipt or blocked outcome.
 */
export const receiveFinancial = async (
  authorization: GcsExtensionWriteAuthorization, db: unknown, command: {
    source: Source
    delivery: unknown
    agreementId: string
    streamId: string
    proponentId: string
    subject: string
    evidence: unknown
    requireCurrentLink: () => Promise<boolean>
  }
): Promise<ProcessingOutcome> => {
  const receive = detectPortalAgreementSubmissions(authorization)?.receive
  if (!receive) {
    return { status: 'staged', reason: 'agreement-submission-receipt-sdk-unavailable', retryable: true }
  }

  const parsed = financialReceipt.safeParse(command.delivery)
  if (!parsed.success || parsed.data.kind !== command.subject
    || parsed.data.payload.agreementId !== command.agreementId
    || parsed.data.payload.streamId !== command.streamId
    || parsed.data.payload.applicantRecipientId !== command.proponentId) {
    return { status: 'blocked', reason: 'invalid-native-financial-mapping' }
  }

  const receipt: GcsExtensionPortalAgreementSubmissionCommand = {
    ...parsed.data,
    source: command.source,
    evidence: command.evidence
  }
  if (!await command.requireCurrentLink()) return { status: 'blocked', reason: 'link-inactive-or-revised', retryable: true }
  const result = hostReceiptResult.parse(await receive(db, receipt))
  return result.status === 'received'
    ? { status: 'imported', kind: receipt.kind, nativeId: result.targetId, nativeSubmissionId: result.agreementSubmissionId }
    : { ...result, retryable: true }
}

/**
 * Apply a follow-up only while its Admin identity is current.
 * @param authorization Host-bound write authorization.
 * @param db Host-supplied Kysely client or transaction.
 * @param command Validated native operation inputs.
 * @param requireCurrentLink Checks current link and immutable export identity before writing.
 * @returns Applied or blocked follow-up outcome.
 */
export const receiveFollowUp = async (
  authorization: GcsExtensionWriteAuthorization, db: unknown, command: PortalFollowUpCommand,
  requireCurrentLink: () => Promise<boolean>
): Promise<ProcessingOutcome> => {
  const apply = detectPortalAgreementSubmissions(authorization)?.applyFollowUp
  if (!apply) return { status: 'staged', reason: `${command.evidence.action}-sdk-unavailable`, retryable: true }
  if (!await requireCurrentLink()) return { status: 'blocked', reason: 'link-inactive-or-revised', retryable: true }
  const result = hostFollowUpResult.parse(await apply(db, command))
  if (result.status === 'applied' && command.evidence.action === 'return-pickup'
    && result.nativeRevision <= command.evidence.nativeRevision) {
    throw new Error('The host did not advance the native return revision.')
  }
  return result.status === 'applied' || terminalFollowUpBlocks.has(result.reason) ? result : { ...result, retryable: true }
}
