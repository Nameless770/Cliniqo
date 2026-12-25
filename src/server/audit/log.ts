import 'server-only';

import { headers } from 'next/headers';

import { getDb, type Db } from '@/db/client';
import type { AuditAction } from './actions';
import { auditEvent } from '@/db/schema';
import { FOREIGN_KEY_VIOLATION, sqlStateOf } from '@/lib/pg-errors';
import { uuidv7 } from '@/lib/uuidv7';

/**
 * Audit writer.
 *
 * Takes a transaction rather than opening its own, so the audit row and the operation it
 * describes commit together or not at all. A rolled-back operation leaves no phantom
 * entry, and a committed one cannot go unlogged.
 *
 * This is the seam the full audited-data-access layer will build on in phase 3b: that
 * layer will be the only code permitted to read patient tables, and it will call this on
 * every read. For now, auth events use it directly.
 */

/**
 * The transaction handle Drizzle hands to a `db.transaction(...)` callback.
 *
 * Derived from the real database type rather than hand-written, so it cannot drift from
 * what callers actually pass. Accepting the full handle (not just `insert`) keeps the
 * door open for the data-access layer to read inside the same transaction.
 */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export type AuditEntityType =
  | 'patient'
  | 'patient_allergy'
  | 'patient_flag'
  | 'appointment'
  | 'visit_note'
  | 'visit_note_version'
  | 'prescription'
  | 'prescription_item'
  | 'user_account'
  | 'user_role'
  | 'session'
  | 'patient_account'
  | 'patient_session'
  | 'clinic'
  | 'break_glass_grant'
  | 'triage_conversation'
  | 'triage_message'
  | 'invoice'
  | 'invoice_line'
  | 'payment'
  | 'user_identity'
  | 'patient_identity'
  | 'user_totp'
  | 'patient_merge'
  | 'audit_event'
  | 'audit_review';

export type AuditInput = {
  clinicId: string;
  actorUserId?: string | null;
  /** Set instead of actorUserId when the action came from a patient via the portal. */
  actorPatientAccountId?: string | null;
  /** Roles held AT THIS MOMENT. A snapshot, because grants change and the log must not lie. */
  actorRoleCodes?: string[] | null;
  actorIp?: string | null;
  actorUserAgent?: string | null;
  sessionId?: string | null;
  /**
   * A member of the closed action union. Not a string: free-text actions drift across
   * pull requests until "who accessed this record" is no longer answerable by query.
   */
  action: AuditAction;
  outcome: 'allowed' | 'denied' | 'error';
  /**
   * Whose PHI was touched. Populate on EVERY event that touches patient data, even when
   * `entityId` points at a note or a prescription — this column is what answers
   * "who accessed this patient's record" (§164.528) and "whose records did this
   * compromised account touch" (60-day breach clock) as single-index lookups.
   */
  subjectPatientId?: string | null;
  entityType?: AuditEntityType | null;
  entityId?: string | null;
  purpose?: string | null;
  breakGlassGrantId?: string | null;
  /**
   * Normally omitted: resolved from the request by `currentRequestId()`. Pass one only to
   * attribute a row to a request this call is not running inside.
   */
  requestId?: string | null;
  /**
   * Field NAMES and result counts only.
   *
   * Never field values, search terms, or note content. An audit log carrying PHI is a
   * second copy of the database with a six-year retention requirement and weaker access
   * controls than the original.
   */
  metadata?: Record<string, unknown> | null;
};

/** The UUID shape middleware issues. A shape check, not a version check. */
const REQUEST_ID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The correlation id for the request being served, or null when there is no request.
 *
 * Resolved HERE rather than passed in by callers. There are twenty-six `writeAuditEvent`
 * call sites across eleven modules, and a correlation id threaded by hand through all of
 * them is one a future call site forgets — the same reasoning that put authorization and
 * the audit write itself inside the data-access layer instead of at each caller.
 *
 * Returns null rather than throwing in three cases that are all normal:
 *
 *   - outside a request scope entirely (the maintenance script, the test suite), where
 *     `headers()` throws by design;
 *   - on a path the middleware matcher skips, such as /api/health;
 *   - when the header is not the shape middleware issues.
 *
 * That last one is defence in depth rather than a live threat: middleware overwrites any
 * inbound `x-request-id` before this can see it. But this value lands in an append-only
 * table that is retained for six years and read as evidence, so an unvalidated string from
 * a header does not reach it — the same reasoning as `safeInet` on the actor's IP.
 *
 * A missing correlation id must never cost an audit row. The row is the record; the id
 * only makes it easier to group.
 */
export async function currentRequestId(): Promise<string | null> {
  try {
    const value = (await headers()).get('x-request-id');
    return value && REQUEST_ID_SHAPE.test(value) ? value : null;
  } catch {
    return null;
  }
}

export async function writeAuditEvent(tx: Tx, input: AuditInput): Promise<void> {
  await tx.insert(auditEvent).values({
    // Supplied here, not defaulted in the database: v7 is time-ordered, which keeps
    // inserts on this very hot table at the right-hand edge of the index.
    id: uuidv7(),
    occurredAt: new Date(),
    clinicId: input.clinicId,
    actorUserId: input.actorUserId ?? null,
    actorPatientAccountId: input.actorPatientAccountId ?? null,
    actorRoleCodes: input.actorRoleCodes ?? null,
    actorIp: input.actorIp ?? null,
    actorUserAgent: input.actorUserAgent ?? null,
    sessionId: input.sessionId ?? null,
    action: input.action,
    outcome: input.outcome,
    subjectPatientId: input.subjectPatientId ?? null,
    entityType: input.entityType ?? null,
    entityId: input.entityId ?? null,
    purpose: input.purpose ?? null,
    breakGlassGrantId: input.breakGlassGrantId ?? null,
    // Explicit value wins; otherwise resolved from the request. See currentRequestId().
    requestId: input.requestId ?? (await currentRequestId()),
    metadata: input.metadata ?? null,
  });
}

/**
 * Record an attempt that changed nothing: it was refused, or it failed.
 *
 * In a transaction of its own, so the row survives the operation it describes.
 *
 * Returns false when the patient it names does not exist. The foreign key decides that by
 * refusing the row, and the attempt is then recorded without a subject. It counts as
 * denied, because someone guessing at addresses belongs beside the other refusals.
 */
export async function writeAuditAttempt(input: AuditInput): Promise<boolean> {
  const write = (row: AuditInput) =>
    getDb().transaction((tx) => writeAuditEvent(tx, row));

  try {
    await write(input);
    return true;
  } catch (error) {
    const unknownPatientId = input.subjectPatientId;
    if (!unknownPatientId || sqlStateOf(error) !== FOREIGN_KEY_VIOLATION) throw error;

    await write({
      ...input,
      outcome: 'denied',
      subjectPatientId: null,
      // The audit page shows this column and not the metadata.
      ...(input.entityId ? {} : { entityType: 'patient', entityId: unknownPatientId }),
      metadata: { ...input.metadata, unknownPatientId },
    });
    return false;
  }
}
