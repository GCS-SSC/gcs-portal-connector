# GCS Portal Connector

This agency extension publishes GCS context to Portal Admin and receives Portal exports through the scoped integration API. It uses the public GCS SDK for context projection and native financial and Intake receipts.

## Connect an agency

1. Create a connection in Portal Admin with `context:write`, `submissions:read`, and `submissions:ack`.
2. Set server environment variable `GCS_SSC_PORTAL_ADMIN_CONNECTIONS` to a JSON array. Each entry has the host `hostAgencyId`, Admin `agencyId` and `connectionId`, HTTPS `origin`, and integration `token`. Loopback HTTP is available for local verification. For application import, also set `intakeGroupId` to the positive decimal GCS ID of an assignable group in the host agency. The token and group configuration stay on the server.
3. Enable **GCS Portal Connector** for the host agency. The `gcs-portal-connector:exchange` subscription uses the host's Level 1 queue. Set `GCS_QUEUE_LEVEL_1_ENABLED=true` on deployments where that level is disabled by default. The worker reconciles context and reads new submissions after enablement.
4. Open **Portal Admin sync** in the agency workspace. An agency Manager can select **Sync current state** to queue work for the next eligible Level 1 cycle. **Refresh status** shows the current cycle, last successful sync and delivery issues. Level 1 normally runs every five minutes and can wait longer during retry backoff.

Each Admin context batch replaces the complete connection snapshot. The connector rejects oversized batches and keeps the prior publication available. It persists submitted evidence before moving the cursor and commits native outcomes before acknowledging Admin. During disablement it retains staged evidence, checkpoints, and receipts.

The connector is enabled under its own extension key and creates its own exchange tables. Legacy enablement, queue history and delivery state are outside this cutover.

## Current Admin dependencies

Admin accepts complete snapshots of up to 100 agreement and opportunity contexts. Larger snapshots and additional host record types require an Admin contract for a staged scan. Its decimal cursor currently has no expiry behavior. Agency-wide Proponent verification requires Admin's scoped candidate search and link commands.

## Application delivery

An application export stages one `application` delivery and retains all submitted form definitions, answers, and attachment metadata. Before import the connector checks the exact native Opportunity and Stream against the published mapping through the SDK even when a complete Admin snapshot cannot be published and re-reads the exact Admin export for the current pinned organization link. An empty Opportunity proponent list allows any verified applicant the host authorizes.

The host receives the original export and the initial working JSON in one transaction with the delivery outcome. The source system is stable per Admin origin, agency, and connection. The source submission ID is the Portal submission ID across revisions. The numeric import reference is derived from both source keys, and the host detects collisions. Missing configuration and unavailable mappings remain due for retry. Conflicts remain visible in sync status.

`POST /v1/integration/submissions/:id/receipts` uses the export's decimal `sequence`, `revision`, `linkId`, and `linkRevision`, with `itemId: "application"`. Pending work reports `{ "status": "staged", "reason": "intake-import-pending" }`. A terminal conflict reports a blocked outcome with its reason. A committed Intake reports `{ "status": "imported", "kind": "intake", "nativeId": "<positive decimal>" }`. Admin stores the returned ID as both native references, allowing Portal to display it in the applicant's receipt. The connector replays a committed receipt if the response is lost.

Migration `0002_application_delivery` replaces legacy application form delivery rows with one aggregate delivery from each retained export. This leaves the feed checkpoint and Admin's prior receipts in place.

## Staff-created Intakes

On the native Intake Profile, select **Share with applicant** to publish the Intake reference and sharing date during the next successful reconciliation of the Opportunity. The linked applicant can read the entry in Portal Applications history. **Stop sharing** removes it during reconciliation. The host retains the Intake and its working data.

## Status visibility

In the Agency workspace, **Status visibility** lists the Agency's status catalog. An Agency Manager can select which statuses may appear on Claims, Forecasts, Applications and Other forms. Each selection governs one record type. An empty selection keeps that type's native statuses private.

The Level 1 worker sends selected statuses as applicant-facing badges on exact linked records. Moving to a private status or removing a selection clears the badge during a subsequent successful sync. The Portal manages its own submission lifecycle, including its Submitted label. Other forms need a linked native record with a GCS status. Evidence-only forms have no native status to publish. Staff-shared Intake metadata uses the Application selections for its badge.

## Verify

Run these commands from this directory after the host SDK build and workspace install.

```sh
bun run typecheck
bun run test:unit
bun run test:coverage
bun run test:e2e
bun run test:integration:postgres
```

Set `PORTAL_ADMIN_CONNECTOR_TEST_DATABASE_URL` to an empty disposable PostgreSQL database ending in `_test` for the PostgreSQL test. The UI coverage command applies the four configured thresholds. The PostgreSQL tests use an Admin HTTP fixture and an authorized SDK fixture to exercise migration, mapping, conflict handling, and replay across connector transactions. For a full-stack fixture, bind the Portal applicant's organization to an active native Proponent, publish the native Opportunity and its Stream, submit a bundle with two forms, and configure an assignable Agency group and the Agency's protected Submitted status. After sync, reload the Portal receipt and compare its visible reference and both Admin native references with the single GCS Intake ID.
