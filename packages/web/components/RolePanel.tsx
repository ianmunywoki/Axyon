'use client';

import { describeRole, EVERYONE_CAN, OWNER_ALONE, ROLE_SUMMARY } from '@/lib/access';
import '@/app/connections.css';

export interface RoleInfo { name: string; isSystem: boolean; grants: string[] }

/** One line for a role: the standard roles' own words, or the first things a company's own role can do. */
export function roleLine(role: RoleInfo): string {
  if (role.isSystem && ROLE_SUMMARY[role.name]) return ROLE_SUMMARY[role.name]!;
  const d = describeRole(role.grants);
  if (d.all) return 'Everything.';
  if (!d.can.length) return 'Only their own tasks, time, claims and record.';
  return `${d.can.slice(0, 2).join('. ')}${d.can.length > 2 ? `, and ${d.can.length - 2} more` : ''}.`;
}

/** "What this role can do", in plain words, from the role's own grants: shown before anyone is given it. */
export function RolePanel({ role, id }: { role: RoleInfo; id?: string }) {
  const d = describeRole(role.grants);
  return (
    <div className="role-panel" id={id} aria-live="polite">
      <h3>What {role.name} can do</h3>
      {role.isSystem && ROLE_SUMMARY[role.name] && <p className="small">{ROLE_SUMMARY[role.name]}</p>}
      {d.all ? (
        <p className="small">Everything in every part of Axyon.</p>
      ) : d.can.length > 0 ? (
        <ul>{d.can.map((line) => <li key={line}>{line}</li>)}</ul>
      ) : (
        <p className="small">Nothing in the company’s records beyond their own.</p>
      )}
      {!d.all && d.cannotSee.length > 0 && <p className="small muted">Can’t see: {d.cannotSee.join(', ')}.</p>}
      <p className="small muted">Everyone, whatever their role: {EVERYONE_CAN.map((x) => x.charAt(0).toLowerCase() + x.slice(1)).join('; ')}.</p>
      {d.all && <p className="small muted">Kept for the company’s owner alone, whoever else holds this role: {OWNER_ALONE.map((x) => x.charAt(0).toLowerCase() + x.slice(1)).join('; ')}.</p>}
    </div>
  );
}
