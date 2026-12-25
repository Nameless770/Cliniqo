import { redirect } from 'next/navigation';

import { AppShell } from '@/components/shell/AppShell';
import { getSession } from '@/server/auth/session';
import { breakGlassReviewBadge } from '@/server/data-access/break-glass';
import { staffAccessRequestBadge } from '@/server/data-access/staff';

/**
 * Route group `(staff)` — every authenticated route lives beneath this layout.
 *
 * Draws the shell. NOT A CHECK THE PAGES CAN RELY ON: a browser keeps a layout it already
 * has, so a click from one staff page to another runs the new page and not this. Every page
 * beneath checks the session itself, through `guardPage` or `getSession`.
 *
 * IMPORTANT: this is authentication, not authorization. It answers "is someone signed
 * in", never "may this person read this record". Per CLAUDE.md rule 2 every server action
 * re-checks its own authorization and trusts no caller — a layout guard is defence in
 * depth and a redirect convenience. Treating it as the access-control boundary is exactly
 * how a direct call to an unguarded action leaks a chart.
 */
export default async function StaffLayout({ children }: { children: React.ReactNode }) {
  const active = await getSession({ allowTemporaryPassword: true });

  if (!active) redirect('/login');

  /*
   * With a temporary password only the form that replaces it opens, so the menu is empty
   * and nothing is counted for it.
   *
   * NEVER REDIRECT TO THE FORM FROM HERE. The form is beneath this layout, so the browser
   * would keep the layout, and the redirect with it, and follow it without end.
   */
  const permissions = active.mustChangePassword ? new Set<string>() : active.permissions;

  /* Each is null for anyone lacking the permission its screen needs; both gate themselves. */
  const pendingReviews = await breakGlassReviewBadge(permissions, active.clinicId);
  const accessRequests = await staffAccessRequestBadge(permissions, active.clinicId);

  const badges: Record<string, number> = {};
  if (pendingReviews) badges['/break-glass'] = pendingReviews;
  if (accessRequests) badges['/staff'] = accessRequests;

  return (
    <AppShell
      userName={active.fullName}
      roles={active.roles}
      permissions={[...permissions]}
      clinicName={active.clinicName}
      badges={badges}
    >
      {children}
    </AppShell>
  );
}
