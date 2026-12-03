import type { Connection } from '../server/config.ts'
import type { ExportEntry } from '../server/exchange.ts'

export const connection: Connection = {
  hostAgencyId: '1', agencyId: 'admin-agency', connectionId: 'main', origin: 'http://127.0.0.1',
  token: `gcs_${'x'.repeat(43)}`
}

export const requiredAnswers = { 17: 'Required explanation', 18: { rows: [{ hours: 0, confirmed: false }] } }

export const entry = {
  sequence: '9007199254740993', submissionId: 'submission-1', revision: 1, kind: 'submission',
  createdAt: '2026-12-03T12:00:00.000Z', linkId: 'link-1', linkRevision: 2, linkCurrent: true,
  payload: {
    formatVersion: 1, agencyId: connection.agencyId, submissionId: 'submission-1', revision: 1,
    organizationId: 'organization-1', publicationId: 'publication-1', contextRevision: 1,
    submittedAt: '2026-12-03T12:00:00.000Z', submittedBy: 'applicant-1', subject: 'claim', context: { kind: 'agreement', streamId: '5' },
    link: { id: 'link-1', revision: 2, contextId: '4', organizationId: 'organization-1', proponentId: '6', connectionId: connection.connectionId },
    items: [{
      itemId: 'form-1', formId: 'form-1', formRevision: 1, definition: {}, answers: {}, attachments: [],
      delivery: { kind: 'claim', payload: {
        agreementId: '4', streamId: '5', applicantRecipientId: '6', fiscalYearId: '7',
        customFields: requiredAnswers,
        isFinalForYear: false, periodStart: 0, periodEnd: 1, receivedDate: '2026-12-03',
        lineItems: [{ budgetLineItemId: '8', description: 'Travel', amount: { currency: 'CAD', amount: '1000' } }]
      } }
    }]
  }
} satisfies ExportEntry

export const projectedContext = {
  id: '4',
  context: {
    kind: 'agreement' as const, agreementNumber: 'TEST-001', title: { en: 'Agreement', fr: 'Entente' }, streamId: '5',
    program: { id: '7', title: { en: 'Program', fr: 'Programme' } },
    streamTitle: { en: 'Stream', fr: 'Volet' }, financial: [],
    proponentIds: ['6'], opensAt: '2026-01-01T00:00:00.000Z', closesAt: '2027-01-01T00:00:00.000Z'
  }
}

export const projectedOpportunity = {
  id: '31',
  context: {
    kind: 'opportunity' as const, title: { en: 'Opportunity', fr: 'Possibilité' }, streamId: '5',
    program: projectedContext.context.program, streamTitle: projectedContext.context.streamTitle,
    proponentIds: ['6'], opensAt: projectedContext.context.opensAt, closesAt: projectedContext.context.closesAt
  }
}

export const applicationEntry = {
  ...entry, sequence: '9007199254740994', submissionId: 'submission-intake', linkId: 'link-application',
  payload: {
    ...entry.payload, submissionId: 'submission-intake', subject: 'application', context: projectedOpportunity.context,
    link: { ...entry.payload.link, id: 'link-application', contextId: '31', active: true },
    items: [
      {
        itemId: 'application', formId: 'application', formRevision: 2, definition: { title: 'Form one' },
        answers: { response: 'Ada' }, attachments: [{ name: 'support.pdf' }], delivery: { kind: 'evidence' }
      },
      {
        itemId: 'budget', formId: 'budget', formRevision: 4, definition: { title: 'Form two' },
        answers: { response: '1000' }, attachments: [], delivery: { kind: 'evidence' }
      }
    ]
  }
} satisfies ExportEntry
