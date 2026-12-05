import { expect, mock, test } from 'bun:test'
import type {
  GcsExtensionPortalAgreementSubmissionCommand, GcsExtensionPortalAgreementSubmissionResult
} from '@gcs-ssc/extensions/server'
import { adminClient } from '../server/admin-client.ts'
import { immutableEvidence, exportEntry, scopedPage } from '../server/exchange.ts'
import { receiveFinancial, receiveFollowUp } from '../server/host-capabilities.ts'
import type { PortalFollowUpCommand } from '../server/host-capabilities.ts'
import { connection, entry, projectedContext, requiredAnswers } from './fixtures.ts'

test('validates scoped, ordered Admin export pages without truncating cursors', () => {
  const page = { entries: [entry], nextCursor: entry.sequence }
  expect(scopedPage(page, connection, '0')).toEqual([entry])
  expect(() => scopedPage(page, { ...connection, agencyId: 'other' }, '0')).toThrow('agency and connection')
  expect(() => scopedPage(page, connection, entry.sequence)).toThrow('order')
  expect(() => scopedPage({ ...page, nextCursor: '0' }, connection, '0')).toThrow('cursor')
  expect(immutableEvidence(exportEntry.parse(entry))).not.toHaveProperty('linkCurrent')
})

test('uses Admin integration paths, decimal query parameters and same-body receipt acknowledgments', async () => {
  const requests: string[] = []
  const server = Bun.serve({
    port: 0,
    /**
     * Serve the documented Admin wire shapes on a loopback origin.
     * @param request Incoming loopback fixture request.
     * @returns Simulated Admin API response.
     */
    fetch: async (request) => {
      expect(request.headers.get('authorization')).toBe(`Bearer ${connection.token}`)
      const url = new URL(request.url)
      requests.push(`${request.method} ${url.pathname}${url.search}`)
      if (url.pathname.endsWith('/context-batches')) {
        const body = await request.json()
        expect(body.contexts).toEqual([projectedContext])
        return Response.json({ batchId: body.batchId, sourceRevision: body.sourceRevision })
      }
      if (url.pathname.endsWith('/receipts')) return Response.json(await request.json())
      if (url.pathname.endsWith('/submissions')) return Response.json({ entries: [entry], nextCursor: entry.sequence })
      return Response.json(entry)
    }
  })
  try {
    const client = adminClient({ ...connection, origin: `http://127.0.0.1:${server.port}` })
    await client.pushContext({ batchId: 'batch-1', sourceRevision: 2, contexts: [projectedContext] })
    expect(await client.submissions('0')).toEqual([entry])
    expect(await client.submission(entry.submissionId, entry.sequence)).toEqual(entry)
    await client.acknowledge(entry.submissionId, {
      sequence: entry.sequence, revision: entry.revision, linkId: entry.linkId, linkRevision: entry.linkRevision,
      itemId: 'form-1', outcome: { status: 'imported', kind: 'claim', nativeId: '9' }
    })
    expect(requests).toEqual([
      'POST /v1/integration/context-batches', 'GET /v1/integration/submissions?after=0&limit=10',
      `GET /v1/integration/submissions/submission-1?sequence=${entry.sequence}`,
      'POST /v1/integration/submissions/submission-1/receipts'
    ])
  } finally {
    await server.stop(true)
  }
})

test('leaves submissions staged when the native receipt SDK is missing', async () => {
  const authorization = {
    lockAuthState: async () => {},
    authorizeCurrentEntity: async () => {}
  }
  const command = {
    source: { connectionId: 'main', submissionId: 'submission-1', itemId: 'form-1', sequence: entry.sequence, revision: 1 },
    delivery: entry.payload.items[0]?.delivery, agreementId: '4', streamId: '5',
    proponentId: '6', subject: 'claim', evidence: entry.payload, requireCurrentLink: async () => true
  }
  expect(await receiveFinancial(authorization, undefined, command)).toEqual({
    status: 'staged', reason: 'agreement-submission-receipt-sdk-unavailable', retryable: true
  })
  const receive = mock(async () => ({ status: 'received' as const, targetId: '9', agreementSubmissionId: '10' }))
  const withSdk = { ...authorization, portalAgreementSubmissionsV1: { receive } }
  expect(await receiveFinancial(withSdk, undefined, { ...command, proponentId: 'other' })).toEqual({
    status: 'blocked', reason: 'invalid-native-financial-mapping'
  })
  expect(await receiveFinancial(withSdk, undefined, { ...command, requireCurrentLink: async () => false })).toEqual({
    status: 'blocked', reason: 'link-inactive-or-revised', retryable: true
  })
  expect(receive).not.toHaveBeenCalled()
})

test('passes pinned field definitions and accepts a receipt with omitted custom answers', async () => {
  const receive = mock(async (
    _db: unknown, command: GcsExtensionPortalAgreementSubmissionCommand
  ): Promise<GcsExtensionPortalAgreementSubmissionResult> => {
    expect(command.payload).toMatchObject({ customFieldDefinitions: [{ id: '17' }] })
    return { status: 'received', targetId: '9', agreementSubmissionId: '10' }
  })
  const authorization = {
    lockAuthState: async () => {},
    authorizeCurrentEntity: async () => {},
    portalAgreementSubmissionsV1: { receive }
  }
  const command = {
    source: { connectionId: 'main', submissionId: 'submission-1', itemId: 'form-1', sequence: entry.sequence, revision: 1 },
    agreementId: '4', streamId: '5', proponentId: '6', subject: 'claim',
    evidence: entry.payload, requireCurrentLink: async () => true
  }
  const [item] = entry.payload.items
  if (!item) throw new Error('Expected a financial item in the fixture.')
  const { customFields: _mapped, ...basePayload } = item.delivery.payload
  const payload = { ...basePayload, customFieldDefinitions: [{ id: '17' }] }

  expect(await receiveFinancial(authorization, undefined, { ...command, delivery: { kind: 'claim', payload: { ...payload, customFields: requiredAnswers } } }))
    .toMatchObject({ status: 'imported', nativeId: '9' })
  expect(receive.mock.calls[0]?.[1].payload.customFields).toEqual(requiredAnswers)
  expect(await receiveFinancial(authorization, undefined, {
    ...command, delivery: { kind: 'claim', payload }
  })).toMatchObject({ status: 'imported', nativeId: '9' })
  expect(receive.mock.calls[1]?.[1].payload.customFields).toBeUndefined()
  expect(await receiveFinancial(authorization, undefined, {
    ...command, delivery: { kind: 'claim', payload: { ...payload, customFields: ['invalid map'] } }
  })).toEqual({ status: 'blocked', reason: 'invalid-native-financial-mapping' })
  expect(receive).toHaveBeenCalledTimes(2)
})

test('settles a withdrawn return and preserves retry for temporarily unavailable native scope', async () => {
  const authorization = { lockAuthState: async () => {}, authorizeCurrentEntity: async () => {} }
  const command: PortalFollowUpCommand = {
    source: { connectionId: 'main', submissionId: 'submission-1', itemId: 'form-1', sequence: entry.sequence, revision: 1 },
    evidence: {
      action: 'return-pickup', submissionId: 'submission-1', revision: 1, sequence: 2,
      nativeId: '9', nativeSubmissionId: '10', nativeRevision: 3, linkId: 'link-1', linkRevision: 1,
      returnId: 'return-1', commandId: 'pickup-1'
    }
  }
  const currentLink = async () => true
  expect(await receiveFollowUp(authorization, undefined, command, currentLink)).toEqual({
    status: 'staged', reason: 'return-pickup-sdk-unavailable', retryable: true
  })
  const receive = async () => ({ status: 'received' as const, agreementSubmissionId: '10', targetId: '9' })
  for (const reason of ['return-changed', 'submission-scope-changed']) {
    const applyFollowUp = async () => ({ status: 'blocked' as const, reason })
    const result = await receiveFollowUp({ ...authorization, portalAgreementSubmissionsV1: { receive, applyFollowUp } },
      undefined, command, currentLink)
    expect(result).toEqual(reason === 'return-changed'
      ? { status: 'blocked', reason }
      : { status: 'blocked', reason, retryable: true })
  }
})
