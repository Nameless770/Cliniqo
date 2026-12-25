import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { RoleCode } from '@/lib/roles';

import { appPool, closePools, seedBaseline, type Baseline } from '../helpers/db';
import { actingAs, makeSession, testDb } from '../helpers/actions';

/*
 * Stand in for the two seams, and only those — see tests/helpers/actions.ts. Everything
 * below this runs the REAL audited data-access layer against the REAL test database.
 */
vi.mock('@/db/client', async () => {
  const { testDb } = await import('../helpers/actions');
  const schema = await import('@/db/schema');
  return { getDb: () => testDb, schema };
});

vi.mock('@/server/auth/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/auth/session')>();
  const { currentSession } = await import('../helpers/actions');
  return {
    ...actual,
    getSession: () => Promise.resolve(currentSession()),
    requireSession: async () => {
      const s = currentSession();
      if (!s) throw new Error('no session');
      return s;
    },
    requestMeta: () => Promise.resolve({ ip: null, userAgent: 'integration-test' }),
  };
});

// vitest hoists vi.mock above these imports, so the code under test sees the seams.
import { ReadBudgetExceededError } from '@/server/data-access/audited';
import { createInvoice } from '@/server/data-access/billing';
import { createPatient, getPatient, patientExists } from '@/server/data-access/patients';
import { addAllergy, listAllergies } from '@/server/data-access/clinical-facts';
import { getNote } from '@/server/data-access/notes';
import { AuthorizationError } from '@/server/auth/authorize';

/**
 * Integration coverage for the audited patient path.
 *
 * These are the checks that would have caught this session's bugs before a browser did:
 * a creation that failed to name its subject, and a role boundary that only the UI
 * enforced.
 */
describe('patient access through the audited layer', () => {
  let base: Baseline;

  beforeAll(async () => {
    base = await seedBaseline();
  });

  afterAll(async () => {
    await closePools();
  });

  it('a receptionist registers a patient, and the audit row names the new patient', async () => {
    actingAs(
      makeSession('receptionist', { userId: base.providerId, clinicId: base.clinicId }),
    );

    const created = await createPatient({
      legalFirstName: 'Integration',
      legalLastName: 'Created',
      dateOfBirth: '1991-04-05',
      confirmedNotDuplicate: true,
    });

    expect(created.id).toBeTruthy();
    expect(created.mrn).toMatch(/^TST-/); // seeded clinic's prefix

    // The row must exist AND be attributable — the subjectFrom fix. Before it, this event
    // threw "Audit misuse" and no patient was ever created through the app.
    const audit = await appPool.query(
      `SELECT subject_patient_id, entity_id, metadata
         FROM audit_event
        WHERE action = 'patient.create' AND subject_patient_id = $1`,
      [created.id],
    );
    expect(audit.rowCount).toBe(1);
    expect(audit.rows[0].entity_id).toBe(created.id);
    // Field NAMES only — never a value. A name in the metadata would be PHI in the log.
    const meta = audit.rows[0].metadata as { fields: string[] };
    expect(meta.fields).toContain('legalFirstName');
    expect(JSON.stringify(meta)).not.toContain('Integration');
  });

  it('a receptionist is refused the clinical view, and the denial is audited', async () => {
    actingAs(
      makeSession('receptionist', { userId: base.providerId, clinicId: base.clinicId }),
    );

    // getPatient returns a narrowed 'identifying' scope for a receptionist rather than
    // throwing — that boundary is covered elsewhere. Here we assert the hard refusal:
    // a receptionist has no clinical read grant at all, so a clinical-only read throws.
    await expect(listAllergies(base.patientId)).rejects.toBeInstanceOf(
      AuthorizationError,
    );

    const denial = await appPool.query(
      `SELECT outcome, metadata
         FROM audit_event
        WHERE action = 'authz.denied' AND actor_user_id = $1
        ORDER BY occurred_at DESC LIMIT 1`,
      [base.providerId],
    );
    expect(denial.rowCount).toBe(1);
    expect(denial.rows[0].outcome).toBe('denied');
    expect(denial.rows[0].metadata.permission).toBe('patient.read.clinical');
  });

  it('a doctor CAN read the clinical view of a patient', async () => {
    actingAs(makeSession('doctor', { userId: base.providerId, clinicId: base.clinicId }));

    const view = await getPatient(base.patientId);
    expect(view).not.toBeNull();
    expect(view!.scope).toBe('full');
  });

  /*
   * An address can hold any id, or any text. Both used to end in a server error, and the
   * audit log never heard of the attempt.
   */
  describe('given an id nobody has', () => {
    const NOBODY = '00000000-0000-4000-8000-000000000000';
    const NOTE = '00000000-0000-4000-8000-000000000001';
    /** It could be anything, so it must not be repeated anywhere. */
    const TEXT = 'Jane Doe, 1990-01-01';
    const NOT_FOUND = { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' };
    const allergy = {
      allergenType: 'drug',
      allergenName: 'Penicillin',
      severity: 'severe',
    } as const;

    /** How `run` ends for someone with this role, and every audit row it leaves. */
    async function attempt(
      role: RoleCode,
      run: () => Promise<unknown>,
      userId = base.providerId,
    ) {
      const session = makeSession(role, { userId, clinicId: base.clinicId });
      actingAs(session);
      const outcome = await run().catch((error: unknown) => error);

      const { rows } = await appPool.query(
        `SELECT action, outcome, subject_patient_id AS patient, entity_type AS type,
                entity_id AS id, metadata, audit_event::text AS whole
           FROM audit_event WHERE session_id = $1`,
        [session.sessionId],
      );
      return { outcome, rows };
    }

    it.each<[string, string, () => Promise<unknown>]>([
      ['a chart', 'patient.read', () => getPatient(NOBODY)],
      ['the new-invoice form', 'patient.read', () => patientExists(NOBODY)],
      ['a list', 'allergy.read', () => listAllergies(NOBODY)],
      ['a write', 'allergy.create', () => addAllergy(NOBODY, allergy)],
    ])(
      '%s is not found, and the attempt is recorded once',
      async (_what, action, run) => {
        const { outcome, rows } = await attempt('doctor', run);

        expect(outcome).toMatchObject(NOT_FOUND);
        expect(rows).toEqual([
          expect.objectContaining({
            action,
            outcome: 'denied',
            patient: null,
            type: 'patient',
            id: NOBODY,
            metadata: expect.objectContaining({ unknownPatientId: NOBODY }),
          }),
        ]);
      },
    );

    it('keeps the id of the record that was asked for along with it', async () => {
      const { outcome, rows } = await attempt('doctor', () => getNote(NOTE, NOBODY));

      expect(outcome).toMatchObject(NOT_FOUND);
      expect(rows).toEqual([
        expect.objectContaining({
          type: 'visit_note',
          id: NOTE,
          metadata: expect.objectContaining({ unknownPatientId: NOBODY }),
        }),
      ]);
    });

    it.each<[string, string, () => Promise<unknown>]>([
      ['a chart', 'patient.read', () => getPatient(TEXT)],
      ['a write', 'allergy.create', () => addAllergy(TEXT, allergy)],
    ])('text in place of an id is never repeated: %s', async (_what, action, run) => {
      const { outcome, rows } = await attempt('doctor', run);

      expect(outcome).toMatchObject(NOT_FOUND);
      expect(rows).toEqual([
        expect.objectContaining({
          action,
          outcome: 'denied',
          patient: null,
          id: null,
          metadata: { malformedId: true },
        }),
      ]);
      expect(rows[0].whole).not.toContain('Jane');
    });

    it('still names a real patient when only the other id is text', async () => {
      const { outcome, rows } = await attempt('doctor', () =>
        getNote(TEXT, base.patientId),
      );

      expect(outcome).toMatchObject(NOT_FOUND);
      expect(rows).toEqual([
        expect.objectContaining({
          outcome: 'denied',
          patient: base.patientId,
          id: null,
          metadata: { malformedId: true },
        }),
      ]);
    });

    it.each([
      ['an unknown id', NOBODY, { unknownPatientId: NOBODY }],
      ['text', TEXT, {}],
    ])(
      'tells someone without the permission nothing, and records it: %s',
      async (_what, id, recorded) => {
        const { outcome, rows } = await attempt('receptionist', () => listAllergies(id));

        expect(outcome).toBeInstanceOf(AuthorizationError);
        expect(rows).toEqual([
          expect.objectContaining({
            action: 'authz.denied',
            outcome: 'denied',
            patient: null,
            metadata: expect.objectContaining(recorded),
          }),
        ]);
        expect(rows[0].whole).not.toContain('Jane');
      },
    );

    it('records it when the read budget is what refuses', async () => {
      await appPool.query(
        `INSERT INTO audit_event (id, clinic_id, actor_user_id, action, outcome)
         SELECT gen_random_uuid(), $1, $2, 'patient.read', 'allowed'
           FROM generate_series(1, 120)`,
        [base.clinicId, base.otherProviderId],
      );
      const { outcome, rows } = await attempt(
        'doctor',
        () => getPatient(NOBODY),
        base.otherProviderId,
      );

      expect(outcome).toBeInstanceOf(ReadBudgetExceededError);
      expect(rows).toEqual([
        expect.objectContaining({
          outcome: 'denied',
          id: NOBODY,
          metadata: expect.objectContaining({ reason: 'read_budget_exceeded' }),
        }),
      ]);
    });

    it('changes nothing for a real patient', async () => {
      const { rows } = await attempt('doctor', () => getPatient(base.patientId));

      expect(rows).toEqual([
        expect.objectContaining({
          action: 'patient.read',
          outcome: 'allowed',
          patient: base.patientId,
          type: 'patient',
          id: base.patientId,
          metadata: null,
        }),
      ]);
    });

    it('does not mistake another missing row for a missing patient', async () => {
      const { outcome, rows } = await attempt('admin', () =>
        createInvoice({
          patientId: base.patientId,
          appointmentId: NOBODY,
          lines: [{ description: 'Visit', quantity: 1, unitAmountCents: 100 }],
        }),
      );

      expect(outcome).toBeInstanceOf(Error);
      expect(outcome).not.toMatchObject(NOT_FOUND);
      expect(rows).toEqual([
        expect.objectContaining({ outcome: 'error', patient: base.patientId }),
      ]);
    });

    it('does not mistake an outage for a missing patient', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(testDb, 'transaction').mockRejectedValue(new Error('unreachable'));
      try {
        const { outcome } = await attempt('doctor', () => getPatient(NOBODY));
        expect(outcome).toMatchObject({ message: 'unreachable' });
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
});
