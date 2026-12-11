import { expect, test } from 'bun:test'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import type {
  GcsExtensionFundingCaseIntakeReceiptInput,
  GcsExtensionRouteEvent,
  GcsExtensionPortalAgreementSubmissionCommand,
  GcsExtensionWriteAuthorization,
  GcsPortalAdminAgencySnapshotV1,
  GcsPortalAgencyContextOptionsV1,
  GcsPortalAgencyContextPageRequestV1,
  GcsPortalAgencyContextPageV1,
  GcsQueueContext
} from '@gcs-ssc/extensions/server'
import { DELIVERY_TABLE, EXPORT_TABLE, EXTENSION_KEY, STATUS_VISIBILITY_TABLE, SYNC_TABLE } from '../server/config.ts'
import { extensionDb, json } from '../server/database.ts'
import { syncConnection } from '../server/import-queue.ts'
import { getSync, requestSync } from '../server/routes.ts'
import migration from '../server/migrations/0001_delivery.ts'
import applicationMigration from '../server/migrations/0002_application_delivery.ts'
import visibilityMigration from '../server/migrations/0003_status_visibility.ts'
import { applicationEntry, connection, entry, projectedContext, projectedOpportunity, requiredAnswers } from './fixtures.ts'

const databaseUrl = process.env.PORTAL_ADMIN_CONNECTOR_TEST_DATABASE_URL
if (databaseUrl && !new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('Disposable PostgreSQL URL required.')

test.skipIf(!databaseUrl)('reconciles a snapshot and retries a lost native acknowledgment without duplicate writes', async () => {
  const db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: databaseUrl }) }) })
  const connector = extensionDb(db)
  const batches: { batchId: string; sourceRevision: number; contexts: unknown[] }[] = []
  const receipts: unknown[] = []
  let sourceRevision = 1
  let contexts = [projectedContext]
  let enabled = false
  let retryProjection = false
  let feedAvailable = true
  let nativeCalls = 0
  let reads = 0
  const selectedStatus = {
    label: { en: '✓' + 'a'.repeat(254), fr: 'é'.repeat(254) + '𐐷' },
    colour: 'green' as const,
    terminal: false
  }
  let currentStatusId = '71'
  let badgeRevision = 0
  let badgeWrites = 0
  let status: typeof selectedStatus | null = null
  let badgeNativeId = '9'
  let includeSharedIntake = false
  let oversizedContexts: GcsPortalAdminAgencySnapshotV1['contexts'] | null = null
  let loseNextContextResponse = false
  const snapshotRequests: unknown[] = []
  let loseFinalizeResponse = true
  let projectStaffEvents = false
  let questionReviewerName = '  Riley Chen  '
  let loseFirstStaffAcknowledgment = true
  const staffCommands: { action: string; commandId: string; sequence: number; reviewerName?: string }[] = []
  const pickupExport = {
    kind: 'return-pickup', sequence: String(BigInt(entry.sequence) + BigInt(1)), submissionId: entry.submissionId,
    revision: entry.revision, linkId: entry.linkId, linkRevision: entry.linkRevision, linkCurrent: true, createdAt: entry.createdAt,
    payload: {
      action: 'return-pickup' as const, submissionId: entry.submissionId, revision: entry.revision, sequence: 4,
      linkId: entry.linkId, linkRevision: entry.linkRevision, nativeId: '9', nativeSubmissionId: '10',
      returnId: 'native-return', nativeRevision: 4, commandId: 'applicant-pickup'
    }
  }
  let offerPickup = false
  let applyCalls = 0
  const server = Bun.serve({
    port: 0,
    /**
     * Commit each simulated Admin request and drop selected replies.
     * @param request Incoming loopback fixture request.
     * @returns Simulated Admin API response.
     */
    fetch: async (request) => {
      const url = new URL(request.url)
      if (url.pathname.endsWith('/context-batches')) {
        const requestBody = await request.json()
        batches.push(requestBody)
        if (batches.length === 1 || loseNextContextResponse) {
          loseNextContextResponse = false
          return Response.json({ invalid: 'simulated lost reply' })
        }
        return Response.json({ batchId: requestBody.batchId, sourceRevision: requestBody.sourceRevision })
      }
      if (url.pathname.endsWith('/context-snapshots')) {
        const input = await request.json()
        snapshotRequests.push(input)
        const { batchId, sourceRevision, pageIndex } = input
        if (input.kind === 'page') return Response.json({ batchId, sourceRevision, pageIndex })
        if (loseFinalizeResponse) {
          loseFinalizeResponse = false
          return new Response(null, { status: 503 })
        }
        return Response.json({ batchId, sourceRevision })
      }
      if (url.pathname.endsWith('/receipts')) {
        const requestBody = await request.json()
        if (requestBody.itemId !== 'event') expect(await getSync(event)).toMatchObject({
          work: { state: 'running', lastSuccessAt: null, pending: 1 }
        })
        receipts.push(requestBody)
        if (receipts.length === 1) return Response.json({ invalid: 'simulated lost reply' })
        return Response.json(requestBody)
      }
      if (url.pathname.endsWith('/follow-ups')) {
        if (request.method === 'GET') return Response.json({
          revision: entry.revision, sequence: staffCommands.length + 1 + (offerPickup ? 2 : 0), linkId: entry.linkId, linkRevision: entry.linkRevision,
          nativeId: '9', nativeSubmissionId: '10', commandIds: staffCommands.map(command => command.commandId)
        })
        const command = await request.json()
        if (command.action === 'record-linked') return Response.json({ sequence: 1, revision: 1 })
        expect(command.sequence).toBe(staffCommands.length + 1 + (offerPickup ? 2 : 0))
        staffCommands.push(command)
        if (loseFirstStaffAcknowledgment) {
          loseFirstStaffAcknowledgment = false
          return new Response(null, { status: 503 })
        }
        return Response.json({ sequence: command.sequence + 1, revision: 1 })
      }
      if (url.pathname.endsWith('/status-badge')) {
        const identity = { revision: entry.revision, linkId: entry.linkId, linkRevision: entry.linkRevision,
          nativeId: badgeNativeId, nativeSubmissionId: '10' }
        if (request.method === 'PUT') {
          expect(await request.json()).toEqual({ ...identity, expectedBadgeRevision: badgeRevision,
            status: badgeRevision === 0 ? selectedStatus : null })
          badgeWrites++
          status = badgeRevision === 0 ? selectedStatus : null
          badgeRevision++
          if (badgeRevision === 1) return new Response(null, { status: 503 })
        }
        return Response.json({ ...identity, badgeRevision, status })
      }
      reads++
      if (url.pathname.endsWith('/submissions')) {
        if (!feedAvailable) return Response.json({}, { status: 503 })
        const after = url.searchParams.get('after')
        if (offerPickup && after === entry.sequence) return Response.json({ entries: [pickupExport], nextCursor: pickupExport.sequence })
        return Response.json({ entries: after === '0' ? [entry] : [], nextCursor: after === pickupExport.sequence ? pickupExport.sequence : entry.sequence })
      }
      return Response.json(url.searchParams.get('sequence') === pickupExport.sequence ? pickupExport : entry)
    }
  })
  async function project(trx: unknown, agencyId: string): Promise<GcsPortalAdminAgencySnapshotV1>
  async function project(trx: unknown, agencyId: string, page: undefined, options: GcsPortalAgencyContextOptionsV1): Promise<GcsPortalAdminAgencySnapshotV1>
  async function project(trx: unknown, agencyId: string, page: GcsPortalAgencyContextPageRequestV1, options?: GcsPortalAgencyContextOptionsV1): Promise<GcsPortalAgencyContextPageV1>

  /**
   * Returns the Admin replacement snapshot for the test agency.
   * @param _trx Host transaction supplied by the caller.
   * @param agencyId Agency bound to the test connection.
   * @param page Optional host page request, which the connector must never make.
   * @param options Current permissions for staff-shared Intake statuses.
   * @returns Complete replacement snapshot.
   */
  // eslint-disable-next-line prefer-arrow/prefer-arrow-functions
  async function project(
    _trx: unknown, agencyId: string, page?: GcsPortalAgencyContextPageRequestV1, options?: GcsPortalAgencyContextOptionsV1
  ): Promise<GcsPortalAdminAgencySnapshotV1 | GcsPortalAgencyContextPageV1> {
    if (page) throw new Error('The connector only reads the complete Admin snapshot.')
    if (retryProjection) throw new Error('The snapshot changed during the requested scan.')
    if (includeSharedIntake) {
      const status = options?.visibleNativeApplicationStatusIds?.includes('71') ? selectedStatus : null
      return { agencyId, sourceRevision, contexts: [{ ...projectedOpportunity, context: {
        ...projectedOpportunity.context,
        nativeApplications: [{ id: '99', proponentId: '6', sharedAt: entry.createdAt, status }]
      } }] }
    }
    return { agencyId, sourceRevision, contexts: oversizedContexts ?? contexts }
  }
  const authorization = {
    lockAuthState: async (trx: unknown) => {
      expect(extensionDb(trx).isTransaction).toBe(true)
      if (!enabled) throw new Error('Extension disabled')
    },
    authorizeCurrentEntity: async () => { expect(enabled).toBe(true) },
    projectPortalAgencyContextV1: project,
    /**
     * @param _db Authorized host transaction.
     * @param input Native receipt identity expected by the test.
     * @returns Current native status for the linked Claim.
     */
    projectPortalSubmissionStatusV1: async (_db, input) => {
      expect(input).toEqual({ kind: 'claim', nativeId: '9', nativeSubmissionId: '10',
        opportunityOrAgreementId: '4', proponentId: '6', connectionId: 'main', submissionId: 'submission-1', itemId: 'form-1' })
      return { ...selectedStatus, statusId: currentStatusId }
    },
    portalAgreementSubmissionsV1: {
      /**
       * Write a unique native receipt inside the extension transaction.
       * @param raw Host transaction passed to the receipt operation.
       * @param command Validated financial mapping passed to the SDK.
       * @returns Native IDs recorded by the fixture.
       */
      receive: async (raw: unknown, command: GcsExtensionPortalAgreementSubmissionCommand) => {
        expect(command.payload.customFields).toEqual(requiredAnswers)
        nativeCalls++
        await sql`INSERT INTO connector_native_receipt VALUES (9)`.execute(extensionDb(raw))
        return { status: 'received', agreementSubmissionId: '10', targetId: '9' }
      },
      applyFollowUp: async (raw, command) => {
        expect(extensionDb(raw).isTransaction).toBe(true)
        expect(command.source).toEqual({ connectionId: 'main', submissionId: entry.submissionId,
          sequence: pickupExport.sequence, itemId: 'form-1', revision: 1 })
        expect(command.evidence).toEqual(pickupExport.payload)
        applyCalls++
        return { status: 'applied', nativeRevision: 5 }
      },
      projectFollowUps: async (raw, target) => {
        expect(extensionDb(raw).isTransaction).toBe(true)
        expect(target).toEqual({
          source: { connectionId: 'main', submissionId: entry.submissionId, sequence: entry.sequence, itemId: 'form-1', revision: 1 },
          nativeId: '9', nativeSubmissionId: '10'
        })
        return projectStaffEvents ? [
          { eventId: 'question-1', action: 'information-requested', threadId: 'native-thread', requestId: 'native-question', message: 'Please confirm costs.', reviewerName: questionReviewerName },
          { eventId: 'return-1', action: 'return-offered', returnId: 'native-return', nativeRevision: 4, message: 'Please revise costs.', reviewerName: 'Morgan Roy' }
        ] : []
      }
    }
  } satisfies GcsExtensionWriteAuthorization & Record<string, unknown>
  const queue: GcsQueueContext = {
    db,
    /**
     * Bind scheduled authority to the configured Agency.
     * @param _key Extension key supplied to the scheduler.
     * @param agencyId Agency bound to the scheduled write authority.
     * @returns Scheduled scope checks and domain operations.
     */
    createWriteAuthorization: (_key, agencyId) => {
      expect(agencyId).toBe('1')
      return {
        ...authorization,
        /** Fail if the scheduled cycle asks for legacy scope authority. */
        authorizeCurrentEntity: async () => { throw new Error('Legacy scope gate used for a scheduled cycle') }
      }
    },
    runForAgency: async (_id, run) => run()
  }
  const liveConnection = { ...connection, origin: `http://127.0.0.1:${server.port}` }
  const tick = () => syncConnection(queue, liveConnection)
  const envKey = 'GCS_SSC_PORTAL_ADMIN_CONNECTIONS'
  const oldConnections = process.env[envKey]
  process.env[envKey] = JSON.stringify([liveConnection])
  const event = {
    context: {
      $db: db, params: { agencyId: '1' }, gcsExtension: {
        extensionKey: EXTENSION_KEY, config: {}, agencyConfig: {}, writeAuthorization: authorization,
        agency: { scope: { type: 'agency', agencyId: '1' } }
      }
    }
  }
  let ownsSchema = false
  try {
    await db.schema.createSchema('extensions').execute()
    ownsSchema = true
    await db.transaction().execute(trx => migration.up(trx))
    await db.transaction().execute(trx => visibilityMigration.up(trx))
    await sql`CREATE TABLE connector_native_receipt (id bigint PRIMARY KEY)`.execute(db)
    await expect(tick()).rejects.toThrow('disabled')
    expect(batches).toHaveLength(0)
    expect(reads).toBe(0)

    enabled = true
    const wrongAgencyEvent = { context: { ...event.context, params: { agencyId: '2' } } }
    await expect(getSync(wrongAgencyEvent)).rejects.toThrow('Agency access is required')
    expect(await getSync(event)).toMatchObject({
      state: 'queued', lastSuccessfulSyncAt: null, capabilities: { intakeAcknowledgment: true }
    })
    retryProjection = true
    expect(await requestSync(event)).toEqual({ state: 'queued', lastSuccessfulSyncAt: null })
    expect(await getSync(event)).toMatchObject({ work: { state: 'queued', error: null } })
    expect(await connector.selectFrom(SYNC_TABLE).selectAll().executeTakeFirstOrThrow()).toMatchObject({
      requested: true, pending_batch: null
    })
    retryProjection = false
    expect(batches).toHaveLength(0)
    await tick()
    expect(batches).toHaveLength(1)
    expect(receipts).toHaveLength(1)
    expect(nativeCalls).toBe(1)
    const staged = await connector.selectFrom(EXPORT_TABLE).selectAll().executeTakeFirstOrThrow()
    expect(staged.sequence).toBe(entry.sequence)
    const pending = await connector.selectFrom(DELIVERY_TABLE).selectAll().executeTakeFirstOrThrow()
    expect(pending.acknowledged_at).toBeNull()
    expect(pending.last_error).toBe('acknowledgment-failed')
    expect(pending.outcome).toMatchObject({ status: 'imported', nativeId: '9' })
    expect(await getSync(event)).toMatchObject({
      work: { state: 'retrying', deliveryError: 'acknowledgment-failed', lastSuccessAt: null, pending: 1 }
    })
    expect(await connector.selectFrom(SYNC_TABLE).selectAll().executeTakeFirstOrThrow())
      .toMatchObject({ last_success_at: null, requested: true })

    contexts = [
      { ...projectedContext, context: { ...projectedContext.context, agreementNumber: 'TEST-UPDATED' } },
      { ...projectedContext, id: '11' }
    ]
    sourceRevision++
    await connector.updateTable(DELIVERY_TABLE).set({ next_attempt_at: new Date(0) }).execute()
    await tick()
    expect(batches).toHaveLength(3)
    expect(batches[1]).toEqual(batches[0])
    expect(batches[2]?.batchId).not.toBe(batches[0]?.batchId)
    expect(batches[2]).toMatchObject({ sourceRevision: 2, contexts: [contexts[1], contexts[0]] })
    expect(receipts[1]).toEqual(receipts[0])
    expect(nativeCalls).toBe(1)
    expect(await connector.selectFrom(DELIVERY_TABLE).selectAll().executeTakeFirstOrThrow())
      .toMatchObject({ acknowledged_at: expect.any(Date), status_error: null })
    const recovered = await connector.selectFrom(SYNC_TABLE).selectAll().executeTakeFirstOrThrow()
    expect(recovered).toMatchObject({
      published_revision: 2, pending_batch: null, requested: false, cycle_started_at: null,
      projection_error: null, feed_error: null, last_success_at: expect.any(Date)
    })

    enabled = false
    contexts = []
    sourceRevision++
    await expect(tick()).rejects.toThrow('disabled')
    expect(batches).toHaveLength(3)
    enabled = true
    await tick()
    expect(batches[3]).toMatchObject({ sourceRevision: 3, contexts: [] })
    const latestStatus = await getSync(event)
    expect(latestStatus).toMatchObject({ state: 'succeeded', work: { cursor: entry.sequence } })
    expect(JSON.stringify(latestStatus)).not.toContain(connection.token)
    expect(badgeWrites).toBe(0)
    const selectStatus = (claim: string[], application: string[] = []) => connector.insertInto(STATUS_VISIBILITY_TABLE)
      .values({ agency_id: '1', version: 1, selections: json({ claim, forecast: ['71'], application, other: [] }) })
      .onConflict(conflict => conflict.column('agency_id').doUpdateSet(({ ref }) => ({ selections: ref('excluded.selections') })))
      .execute()
    await selectStatus([])
    await tick()
    expect(badgeWrites).toBe(0)
    await selectStatus(['71'])
    badgeNativeId = '999'
    await tick()
    expect(badgeWrites).toBe(0)
    badgeNativeId = '9'
    await tick()
    expect(JSON.stringify(status)).toBe(JSON.stringify(selectedStatus))
    expect(badgeWrites).toBe(1)
    expect(await getSync(event)).toMatchObject({ work: { deliveryError: 'status-badge-retry-required' } })
    await tick()
    expect(badgeWrites).toBe(1)
    expect(await getSync(event)).toMatchObject({ work: { deliveryError: null } })
    currentStatusId = '72'
    await tick()
    expect(status).toBeNull()
    expect(badgeWrites).toBe(2)
    await expect(syncConnection(queue, { ...liveConnection, agencyId: 'another-agency' })).rejects
      .toThrow('connection-binding-changed')
    expect(batches).toHaveLength(4)

    sourceRevision++
    contexts = Array.from({ length: 101 }, (_, index) => ({ ...projectedContext, id: String(index) }))
    feedAvailable = false
    expect(await tick()).toBe(false)
    expect(batches).toHaveLength(4)
    expect(snapshotRequests).toMatchObject([
      { kind: 'page', pageIndex: 0, pageCount: 2 },
      { kind: 'page', pageIndex: 1, pageCount: 2 },
      { kind: 'finalize', pageCount: 2 }
    ])
    expect(await connector.selectFrom(SYNC_TABLE).selectAll().executeTakeFirstOrThrow()).toMatchObject({
      cycle_started_at: null, projection_error: 'admin-http-503', feed_error: 'admin-http-503', published_revision: 3
    })
    feedAvailable = true
    await tick()
    expect(snapshotRequests.slice(3)).toEqual(snapshotRequests.slice(0, 3))
    expect(await connector.selectFrom(SYNC_TABLE).selectAll().executeTakeFirstOrThrow()).toMatchObject({
      published_revision: sourceRevision, pending_batch: null, projection_error: null
    })
    sourceRevision++
    oversizedContexts = Array.from({ length: 20 }, (_, index) => ({
      ...projectedOpportunity,
      id: String(index + 100),
      context: {
        ...projectedOpportunity.context,
        nativeApplications: Array.from({ length: 250 }, (_, item) => ({
          id: String(item + 1), proponentId: '6', sharedAt: entry.createdAt, status: selectedStatus
        }))
      }
    }))
    expect(Buffer.byteLength(JSON.stringify(oversizedContexts))).toBeGreaterThan(4 * 1024 * 1024)
    const beforeLargeRequest = snapshotRequests.length
    await tick()
    expect(snapshotRequests.slice(beforeLargeRequest)).toMatchObject([
      { kind: 'page', pageIndex: 0, pageCount: 2 },
      { kind: 'page', pageIndex: 1, pageCount: 2 },
      { kind: 'finalize', pageCount: 2 }
    ])
    expect(snapshotRequests.slice(beforeLargeRequest).every(body => Buffer.byteLength(JSON.stringify(body)) <= 4 * 1024 * 1024)).toBe(true)
    expect((await connector.selectFrom(SYNC_TABLE).select('published_revision').executeTakeFirstOrThrow()).published_revision)
      .toBe(sourceRevision)
    sourceRevision++
    includeSharedIntake = true
    loseNextContextResponse = true
    await selectStatus([], ['71'])
    await tick()
    expect(batches.at(-1)).toMatchObject({ sourceRevision, contexts: [
      { context: { nativeApplications: [{ id: '99', status: selectedStatus }] } }
    ] })
    expect((await connector.selectFrom(SYNC_TABLE).selectAll().executeTakeFirstOrThrow()).pending_batch).not.toBeNull()
    const batchCountWithVisibleStatus = batches.length
    await selectStatus([])
    sourceRevision++
    await tick()
    expect(batches.length).toBe(batchCountWithVisibleStatus + 1)
    expect(batches.at(-1)).toMatchObject({ sourceRevision, contexts: [
      { context: { nativeApplications: [{ id: '99', status: null }] } }
    ] })
    projectStaffEvents = true
    await tick()
    expect(staffCommands.map(command => [command.action, command.sequence])).toEqual([['information-requested', 1]])
    expect(await getSync(event)).toMatchObject({ work: { deliveryError: 'follow-up-projection-retry-required' } })
    questionReviewerName = 'Riley Roy'
    await tick()
    expect(staffCommands.map(command => [command.action, command.sequence, command.reviewerName])).toEqual([
      ['information-requested', 1, 'Riley Chen'], ['return-offered', 2, 'Morgan Roy']
    ])
    expect(await getSync(event)).toMatchObject({ work: { deliveryError: null } })
    await tick()
    expect(staffCommands).toHaveLength(2)
    offerPickup = true
    await tick()
    expect(applyCalls).toBe(1)
    expect(staffCommands.at(-1)).toMatchObject({ action: 'return-confirmed', returnId: 'native-return', nativeRevision: 5, sequence: 5 })
    await tick()
    expect(applyCalls).toBe(1)
    expect(staffCommands).toHaveLength(3)
  } finally {
    if (oldConnections === undefined) Reflect.deleteProperty(process.env, envKey)
    else process.env[envKey] = oldConnections
    await server.stop(true)
    await db.schema.dropTable('connector_native_receipt').ifExists().execute()
    if (ownsSchema) await db.schema.dropSchema('extensions').cascade().execute()
    await db.destroy()
  }
}, 30_000)

test.skipIf(!databaseUrl)('recovers legacy application work and atomically stages and acknowledges aggregate Intake receipts', async () => {
  const db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: databaseUrl }) }) })
  const connector = extensionDb(db)
  const fresh = {
    ...applicationEntry, sequence: '9007199254740995', submissionId: 'submission-fresh',
    payload: { ...applicationEntry.payload, submissionId: 'submission-fresh' }
  }
  const conflict = {
    ...fresh, sequence: '9007199254740996', submissionId: 'submission-conflict',
    payload: { ...fresh.payload, submissionId: 'submission-conflict' }
  }
  const changed = {
    ...fresh, sequence: '9007199254740997', submissionId: 'submission-changed',
    payload: { ...fresh.payload, submissionId: 'submission-changed' }
  }
  const wrongStream = {
    ...fresh, sequence: '9007199254740998', submissionId: 'submission-wrong-stream',
    payload: { ...fresh.payload, submissionId: 'submission-wrong-stream',
      context: { ...fresh.payload.context, streamId: '999' } }
  }
  const entries = [applicationEntry, fresh, conflict, changed, wrongStream]
  const receipts: unknown[] = []
  const commands: GcsExtensionFundingCaseIntakeReceiptInput[] = []
  let linkCurrent = true
  let hasOpportunityDefault = false
  let loseReply = true
  let followUps = 0
  const server = Bun.serve({
    port: 0,
    /**
     * Return scoped exports and simulate a lost imported acknowledgment.
     * @param request Scoped integration request.
     * @returns Admin fixture response.
     */
    fetch: async request => {
      const url = new URL(request.url)
      if (url.pathname.endsWith('/context-batches')) {
        const { batchId, sourceRevision } = await request.json()
        return Response.json({ batchId, sourceRevision })
      }
      if (url.pathname.endsWith('/follow-ups')) {
        followUps++
        return new Response(null, { status: 400 })
      }
      if (url.pathname.endsWith('/receipts')) {
        const receipt = await request.json()
        receipts.push(receipt)
        if (receipt.outcome.status === 'imported' && loseReply) {
          loseReply = false
          return Response.json({ lost: true })
        }
        return Response.json(receipt)
      }
      if (url.pathname.endsWith('/submissions')) {
        const after = url.searchParams.get('after') ?? '0'
        const page = entries.filter(item => BigInt(item.sequence) > BigInt(after))
        return Response.json({ entries: page, nextCursor: page.at(-1)?.sequence ?? after })
      }
      const live = entries.find(item => item.sequence === url.searchParams.get('sequence'))
      if (!live) return new Response(null, { status: 404 })
      if (linkCurrent && live.submissionId === changed.submissionId) {
        return Response.json({ ...live, linkCurrent, payload: { ...live.payload, submittedBy: 'different-applicant' } })
      }
      return Response.json({ ...live, linkCurrent })
    }
  })
  const authorization: GcsExtensionWriteAuthorization = {
    lockAuthState: async trx => { expect(extensionDb(trx).isTransaction).toBe(true) },
    authorizeCurrentEntity: async () => {},
    /**
     * Resolve just the application Opportunity while full publication is unavailable.
     * @param trx Host-authorized PostgreSQL transaction.
     * @param opportunityId Native Opportunity ID.
     * @returns The authorized Opportunity projection.
     */
    projectFundingOpportunity: async (trx, opportunityId) => {
      expect(extensionDb(trx).isTransaction).toBe(true)
      expect(opportunityId).toBe(projectedOpportunity.id)
      const stream = { id: '5', nameEn: 'Stream', nameFr: 'Volet' }
      return {
        sourceSystem: 'gcs-ssc', foreignSystemId: opportunityId, opportunityId, active: true, editable: true,
        agency: { id: '1', nameEn: 'Agency', nameFr: 'Organisme' },
        program: { id: '7', nameEn: 'Program', nameFr: 'Programme' },
        stream, streams: [stream], nameEn: 'Opportunity', nameFr: 'Possibilité',
        objectiveEn: 'Objective', objectiveFr: 'Objectif', attachmentTypes: [],
        startDate: '2026-01-01', startTime: '00:00:00', endDate: '2027-01-01', endTime: '23:59:59'
      }
    },
    /**
     * Write an Intake surrogate inside the connector transaction.
     * @param trx Host-authorized PostgreSQL transaction.
     * @param command Complete native Intake receipt input.
     * @returns The native ID or the simulated host collision.
     */
    receiveFundingCaseIntake: async (trx, command) => {
      commands.push(command)
      if (!hasOpportunityDefault) return { status: 'group_pending' }
      if (command.sourceSubmissionId === conflict.submissionId) return { status: 'application_id_conflict' }
      const saved = await sql<{ id: string }>`
        INSERT INTO connector_intake_fixture (source, command) VALUES (${command.sourceSubmissionId}, ${json(command)})
        RETURNING id::text
      `.execute(extensionDb(trx))
      const native = saved.rows[0]
      if (!native) throw new Error('Missing native fixture result.')
      return { status: 'created', intakeId: native.id, revision: command.revision }
    }
  }
  const queue: GcsQueueContext = {
    db, createWriteAuthorization: () => authorization, runForAgency: async (_id, run) => run()
  }
  const liveConnection = { ...connection, origin: `http://127.0.0.1:${server.port}` }
  const identity = { agency_id: connection.hostAgencyId, connection_id: connection.connectionId }
  const due = () => connector.updateTable(DELIVERY_TABLE).set({ next_attempt_at: new Date(0) })
    .where('acknowledged_at', 'is', null).execute()
  const deliveries = () => connector.selectFrom(DELIVERY_TABLE).selectAll().orderBy('sequence').execute()
  let ownsSchema = false
  try {
    await db.schema.createSchema('extensions').execute()
    ownsSchema = true
    await db.transaction().execute(trx => migration.up(trx))
    await db.transaction().execute(trx => visibilityMigration.up(trx))
    await sql`CREATE TABLE connector_intake_fixture (id bigserial PRIMARY KEY, source text UNIQUE, command jsonb)`.execute(db)
    await connector.insertInto(EXPORT_TABLE)
      .values({ ...identity, sequence: applicationEntry.sequence, submission_id: applicationEntry.submissionId,
        evidence: json(applicationEntry) }).execute()
    await connector.insertInto(DELIVERY_TABLE).values(applicationEntry.payload.items.map(form => ({
      ...identity, sequence: applicationEntry.sequence, item_id: form.itemId,
      outcome: json({ status: 'blocked', reason: 'admin-native-intake-receipt-unavailable' }),
      acknowledged_at: form.itemId === 'application' ? new Date() : null
    }))).execute()
    await connector.transaction().execute(trx => applicationMigration.up(trx))
    expect(await deliveries()).toMatchObject([{ sequence: applicationEntry.sequence, item_id: 'application', outcome: null }])

    await syncConnection(queue, liveConnection)
    expect(commands).toHaveLength(3)
    expect(commands.every(command => command.groupId === null)).toBe(true)
    commands.length = 0
    expect((await deliveries()).slice(0, 3)).toMatchObject(entries.slice(0, 3).map(item => ({
      sequence: item.sequence, item_id: 'application', outcome: { reason: 'intake-group-pending', retryable: true }
    })))
    expect(receipts.filter(receipt => (receipt as { outcome: { status: string } }).outcome.status === 'staged')).toEqual(entries.slice(0, 3).map(item => ({
      sequence: item.sequence, revision: item.revision, linkId: item.linkId, linkRevision: item.linkRevision,
      itemId: 'application', outcome: { status: 'staged', reason: 'intake-import-pending' }
    })))

    hasOpportunityDefault = true
    const configured = liveConnection
    linkCurrent = false
    await due()
    await syncConnection(queue, configured)
    expect(commands).toHaveLength(0)
    expect((await deliveries())[0]?.outcome).toMatchObject({ reason: 'link-inactive-or-revised' })

    linkCurrent = true
    await due()
    await syncConnection(queue, configured)
    expect(commands).toHaveLength(3)
    for (const [index, command] of commands.entries()) {
      const exportEntry = entries[index]
      if (!exportEntry) throw new Error('Unexpected Intake command.')
      expect(command).toMatchObject({
        opportunityId: '31', applicantRecipientId: '6', groupId: null,
        sourceSubmissionId: exportEntry.submissionId, revision: 1
      })
      expect(command.sourceSystem).toMatch(/^portal-admin:[a-f0-9]{64}$/)
      expect(String(command.applicationId)).toMatch(/^[1-9]\d{0,18}$/)
      const { linkCurrent: _linkCurrent, ...evidence } = exportEntry
      expect(command.sourceExport).toEqual(evidence)
      expect(command.application).toEqual(command.sourceExport)
    }
    expect((await deliveries())[0]).toMatchObject({
      last_error: 'acknowledgment-failed', acknowledged_at: null,
      outcome: { status: 'imported', kind: 'intake', nativeId: '1', nativeSubmissionId: '1' }
    })
    expect((await deliveries())[2]?.outcome).toEqual({ status: 'blocked', reason: 'intake-application-id-conflict' })
    expect((await deliveries())[3]?.outcome).toEqual({ status: 'blocked', reason: 'application-export-conflict' })
    expect((await deliveries())[4]?.outcome).toEqual({ status: 'blocked', reason: 'application-publication-mapping-conflict' })
    expect(receipts).toContainEqual({
      sequence: conflict.sequence, revision: 1, linkId: conflict.linkId, linkRevision: conflict.linkRevision,
      itemId: 'application', outcome: { status: 'blocked', reason: 'intake-application-id-conflict' }
    })

    await due()
    await Promise.all([syncConnection(queue, configured), syncConnection(queue, configured)])
    expect(commands).toHaveLength(3)
    expect(followUps).toBe(0)
    const exact = { sequence: applicationEntry.sequence, revision: 1, linkId: applicationEntry.linkId,
      linkRevision: applicationEntry.linkRevision, itemId: 'application',
      outcome: { status: 'imported', kind: 'intake', nativeId: '1' } }
    expect(receipts.filter(receipt => JSON.stringify(receipt) === JSON.stringify(exact))).toHaveLength(2)
    expect((await deliveries()).every(row => row.acknowledged_at)).toBe(true)
    const native = await sql<{ count: string }>`SELECT count(*)::text FROM connector_intake_fixture`.execute(db)
    expect(native.rows[0]?.count).toBe('2')
    expect((await connector.selectFrom(EXPORT_TABLE).select('evidence').orderBy('sequence').execute()).map(row => row.evidence))
      .toEqual(entries)
  } finally {
    await server.stop(true)
    await db.schema.dropTable('connector_intake_fixture').ifExists().execute()
    if (ownsSchema) await db.schema.dropSchema('extensions').cascade().execute()
    await db.destroy()
  }
}, 30_000)

test.skipIf(!databaseUrl)('stores and rotates an Agency connection without returning the token', async () => {
  const db = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: databaseUrl }) }) })
  const { createApp, createError, eventHandler, toNodeListener } = await import('h3')
  const { getConnectionSettings, putConnectionSettings, readAgencyConnection } = await import('../server/connection-settings.ts')
  const rootKey = process.env.GCS_EXTENSION_SECRETS_KEY
  const origins = process.env.GCS_SSC_PORTAL_ADMIN_ORIGINS
  process.env.GCS_EXTENSION_SECRETS_KEY = Buffer.alloc(32, 41).toString('base64')
  const agencyName = { en: 'Test Agency', fr: 'Agence de test' }
  const rotatedToken = `gcs_${'y'.repeat(43)}`
  const app = createApp().use(eventHandler(async event => {
    if (event.path === '/v1/integration/connection') {
      const key = event.node.req.headers.authorization
      if (key !== `Bearer ${connection.token}` && key !== `Bearer ${rotatedToken}`) {
        throw createError({ statusCode: 401 })
      }
      return { agencyId: connection.agencyId, connectionId: connection.connectionId, agencyName }
    }
    const context = {
      $db: db,
      params: { agencyId: connection.hostAgencyId },
      gcsExtension: {
        extensionKey: EXTENSION_KEY, config: {}, agencyConfig: {},
        agency: { scope: { type: 'agency', agencyId: connection.hostAgencyId } },
        writeAuthorization: {
          lockAuthState: async () => {},
          authorizeCurrentEntity: async () => {}
        }
      }
    } satisfies GcsExtensionRouteEvent['context']
    const request = Object.assign(event, { context })
    try {
      return await (event.method === 'GET' ? getConnectionSettings(request) : putConnectionSettings(request))
    } catch (error) {
      throw createError(error instanceof Error ? error : { statusCode: 500 })
    }
  }))
  const { createServer } = await import('node:http')
  const server = createServer(toNodeListener(app))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fixture server address is missing.')
  const origin = `http://127.0.0.1:${address.port}`
  process.env.GCS_SSC_PORTAL_ADMIN_ORIGINS = origin
  const endpoint = origin + '/connection'
  const save = (token: string, targetOrigin = origin, connectionId = connection.connectionId) => fetch(endpoint, {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, origin: targetOrigin, connectionId })
  })
  try {
    await db.schema.createSchema('extensions').execute()
    await db.transaction().execute(trx => migration.up(trx))
    await sql`CREATE TABLE extensions.secret_entry (
      id bigserial PRIMARY KEY, extension_key text NOT NULL, owner_type text NOT NULL,
      owner_id text NOT NULL, secret_key text NOT NULL, ciphertext text NOT NULL,
      iv text NOT NULL, auth_tag text NOT NULL, algorithm text NOT NULL,
      key_version integer NOT NULL, metadata jsonb NOT NULL, updated_at timestamptz,
      _deleted boolean NOT NULL
    )`.execute(db)
    expect((await save(connection.token, 'https://unapproved.example.test')).status).toBe(409)
    expect((await save(connection.token, origin, 'different-connection')).status).toBe(409)
    expect((await save(`gcs_${'z'.repeat(43)}`)).status).toBe(409)
    const saved = await save(connection.token)
    expect(saved.status).toBe(200)
    expect(await saved.json()).toEqual({
      configured: true, agencyName, connectionId: connection.connectionId, origin
    })
    expect((await save(rotatedToken)).status).toBe(200)
    const readback = await fetch(endpoint)
    expect(await readback.text()).not.toContain(rotatedToken)
    expect(await readAgencyConnection(extensionDb(db), connection.hostAgencyId)).toEqual({ ...connection, origin, agencyName, token: rotatedToken })
    const encrypted = await sql<{ ciphertext: string }>`SELECT ciphertext FROM extensions.secret_entry`.execute(db)
    expect(encrypted.rows).toHaveLength(1)
    expect(encrypted.rows[0]?.ciphertext).not.toContain(rotatedToken)
  } finally {
    server.close()
    if (rootKey === undefined) delete process.env.GCS_EXTENSION_SECRETS_KEY
    else process.env.GCS_EXTENSION_SECRETS_KEY = rootKey
    if (origins === undefined) delete process.env.GCS_SSC_PORTAL_ADMIN_ORIGINS
    else process.env.GCS_SSC_PORTAL_ADMIN_ORIGINS = origins
    await db.schema.dropSchema('extensions').cascade().execute()
    await db.destroy()
  }
})
