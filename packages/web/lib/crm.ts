/** The pipeline's shapes, as the API sends them (packages/api/src/services/crm.ts). Amounts are cents. */

export type Outcome = 'open' | 'won' | 'lost';

export interface Stage {
  id: string;
  name: string;
  position: number;
  probability: number;
  outcome: Outcome;
  archived: boolean;
}

export interface Deal {
  id: string;
  title: string;
  lead: { id: string; name: string | null } | null;
  client: { id: string; code: string | null; name: string | null } | null;
  with: string;
  value: number;
  weighted: number;
  expectedClose: string | null;
  ownerId: string;
  owner: string;
  division: string | null;
  stage: { id: string; name: string; probability: number; outcome: Outcome };
  lostReason: string | null;
  closedAt: string | null;
  quote: { id: string; number: string | null } | null;
  /** The project started from this won deal, if this person may see it. */
  project: { id: string; code: string; name: string } | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  /** When it reached its stage, and how many days ago that was (Kenyan days). */
  stageSince: string;
  daysInStage: number;
  /** The earliest follow-up still to do on it, or null when it has no next step. */
  nextDue: string | null;
}

export interface Pipeline {
  today: string;
  /** An open deal this long in one stage with no next step has gone cold. */
  stuckDays: number;
  stages: Stage[];
  deals: Deal[];
  /** True when the list stopped at 2,000 deals; the totals still count every one. */
  cut: boolean;
  totals: { stageId: string; count: number; value: number; weighted: number }[];
  open: { count: number; value: number; weighted: number };
}

export interface Lead {
  id: string;
  personName: string | null;
  companyName: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  source: string;
  ownerId: string;
  owner: string;
  status: 'new' | 'contacted' | 'qualified' | 'disqualified';
  disqualifiedReason: string | null;
  division: string | null;
  notes: string | null;
  client: { id: string; code: string | null; name: string | null } | null;
  convertedAt: string | null;
  createdAt: string;
}

export interface LeadSummary extends Lead {
  openDeals: number;
  openValue: number;
  nextDue: string | null;
}

export interface Activity {
  id: string;
  kind: 'call' | 'meeting' | 'note' | 'follow_up';
  subject: string;
  notes: string | null;
  dueDate: string | null;
  done: boolean;
  doneAt: string | null;
  leadId: string | null;
  dealId: string | null;
  on: string | null;
  ownerId: string;
  owner: string;
  createdAt: string;
}

export interface Duplicate {
  kind: 'lead' | 'client';
  id: string;
  name: string;
  match: 'email' | 'phone';
  code?: string;
}

export interface Person {
  id: string;
  name: string;
}

export const SOURCES: { value: string; label: string }[] = [
  { value: 'referral', label: 'Referral' },
  { value: 'website', label: 'Website' },
  { value: 'linkedin', label: 'LinkedIn' },
  { value: 'event', label: 'Event' },
  { value: 'other', label: 'Other' },
];
export const sourceLabel = (v: string) => SOURCES.find((s) => s.value === v)?.label ?? v;

/** Lead statuses: colour only for status (green qualified, red disqualified). */
export const LEAD_STATUS: Record<Lead['status'], { label: string; tone: 'neutral' | 'warning' | 'success' | 'critical' }> = {
  new: { label: 'New', tone: 'neutral' },
  contacted: { label: 'Contacted', tone: 'warning' },
  qualified: { label: 'Qualified', tone: 'success' },
  disqualified: { label: 'Disqualified', tone: 'critical' },
};
export const LEAD_RANK: Record<string, number> = { new: 0, contacted: 1, qualified: 2, disqualified: 3 };

export const ACTIVITY_KINDS: { value: Activity['kind']; label: string }[] = [
  { value: 'call', label: 'Call' },
  { value: 'meeting', label: 'Meeting' },
  { value: 'note', label: 'Note' },
  { value: 'follow_up', label: 'Follow-up' },
];
export const activityLabel = (v: string) => ACTIVITY_KINDS.find((k) => k.value === v)?.label ?? v;

export const outcomeTone = (o: Outcome) => (o === 'won' ? 'success' : o === 'lost' ? 'critical' : 'neutral');

/** An open deal that has sat in its stage for `stuckDays` or more with no follow-up to do. */
export const goneCold = (d: Pick<Deal, 'daysInStage' | 'nextDue' | 'stage'>, stuckDays: number) =>
  d.stage.outcome === 'open' && d.daysInStage >= stuckDays && d.nextDue === null;
