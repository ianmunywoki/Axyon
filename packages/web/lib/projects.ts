/** Projects, tasks and time: what the API sends, and the words the interface uses for it. */

import { formatDate } from './money';

export type ProjectStatus = 'planned' | 'active' | 'on_hold' | 'done' | 'cancelled';
export type BillingType = 'fixed_price' | 'time_and_materials' | 'not_billable';
export type TaskStatus = 'todo' | 'in_progress' | 'waiting' | 'done';
export type Priority = 'low' | 'normal' | 'high' | 'urgent';
type Tone = 'neutral' | 'success' | 'warning' | 'critical' | 'axis';

export interface Project {
  id: string;
  code: string;
  name: string;
  clientId: string | null;
  clientName: string | null;
  division: string | null;
  ownerId: string;
  ownerName: string;
  startDate: string | null;
  endDate: string | null;
  status: ProjectStatus;
  budget: number | null;
  billingType: BillingType;
  rate: number | null;
  personRates: Record<string, number>;
  description: string | null;
}

export interface ProjectTotals {
  hours: number;
  billableHours: number;
  unbilledHours: number;
  invoicedHours: number;
  /** Time at the project's rates, in cents. */
  timeValue: number;
  someTimeUnrated: boolean;
  openTasks: number;
  overdueTasks: number;
}

export type ProjectSummary = Project & ProjectTotals;

export interface Task {
  id: string;
  title: string;
  description: string | null;
  projectId: string | null;
  projectCode: string | null;
  projectName: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  dueDate: string | null;
  priority: Priority;
  status: TaskStatus;
  checklist: { text: string; done: boolean }[];
  createdBy: string;
  comments: number;
}

export interface TaskDetail extends Task {
  canEdit: boolean;
  canMove: boolean;
  comments: never;
}

export interface TimeEntry {
  id: string;
  userId: string;
  userName: string;
  projectId: string;
  projectCode: string;
  projectName: string;
  taskId: string | null;
  taskTitle: string | null;
  /** The help desk request it was spent on. No number: this person no longer sees it. */
  request: { id: string; number: string | null } | null;
  date: string;
  hours: number;
  note: string | null;
  billable: boolean;
  billing: 'draft' | 'invoiced' | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
}

export interface ProjectDetail extends ProjectSummary {
  tasks: Task[];
  time: TimeEntry[];
  canBill: boolean;
  bills: { id: string; status: 'draft' | 'invoiced'; createdAt: string; invoiceId: string | null; invoiceNumber: string | null; invoiceTotal: number | null; hours: number }[];
}

export interface ProjectOptions {
  projects: { id: string; code: string; name: string; status: ProjectStatus }[];
  people: { id: string; name: string }[];
  me: string;
}

export interface TimeBill {
  id: string;
  projectId: string;
  projectCode: string;
  projectName: string;
  clientId: string;
  status: 'draft' | 'invoiced';
  groupBy: 'task' | 'person';
  lines: { description: string; quantity: number; rate: number; vat: 'standard'; account: string; division?: string; project?: string }[];
  invoiceId: string | null;
  hours: number;
  entries: number;
}

export const PROJECT_STATUS: Record<ProjectStatus, { label: string; tone: Tone }> = {
  planned: { label: 'Planned', tone: 'neutral' },
  active: { label: 'Active', tone: 'axis' },
  on_hold: { label: 'On hold', tone: 'warning' },
  done: { label: 'Done', tone: 'success' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};
export const PROJECT_RANK: Record<ProjectStatus, number> = { active: 0, on_hold: 1, planned: 2, done: 3, cancelled: 4 };

export const BILLING: Record<BillingType, string> = {
  fixed_price: 'Fixed price',
  time_and_materials: 'Time and materials',
  not_billable: 'Not billable',
};

export const TASK_STATUS: Record<TaskStatus, { label: string; tone: Tone }> = {
  todo: { label: 'To do', tone: 'neutral' },
  in_progress: { label: 'In progress', tone: 'axis' },
  waiting: { label: 'Waiting', tone: 'warning' },
  done: { label: 'Done', tone: 'success' },
};
export const TASK_RANK: Record<TaskStatus, number> = { in_progress: 0, waiting: 1, todo: 2, done: 3 };

export const PRIORITY: Record<Priority, string> = { urgent: 'Urgent', high: 'High', normal: 'Normal', low: 'Low' };
export const PRIORITY_RANK: Record<Priority, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

/** A project's dates in words, with one, both or neither known. */
export const projectDates = (start: string | null, end: string | null) =>
  start && end ? `${formatDate(start)} to ${formatDate(end)}` : start ? `From ${formatDate(start)}, no end date yet` : end ? `Until ${formatDate(end)}` : 'Not set';

/** 7.5 → "7.5", 2.25 → "2.25", 3 → "3". */
export const hours = (h: number) => (Math.round(h * 100) / 100).toLocaleString('en-KE', { maximumFractionDigits: 2 });

/** Hours typed by a person: above zero, at most 24, two decimals at most. */
export function parseHours(s: string): number | null {
  const v = Number(s.replace(',', '.').trim());
  return Number.isFinite(v) && v > 0 && v <= 24 && Math.abs(v * 100 - Math.round(v * 100)) < 1e-6 ? v : null;
}

/** "My tasks": your open tasks by when they are due, and what you finished this week. */
export interface MyTasks { today: string; overdue: Task[]; dueToday: Task[]; later: Task[]; recentlyDone: Task[] }

/**
 * My tasks after one task's status changes, shown at once while the server confirms it: the task
 * moves to the group it now belongs in (first in that group), by the same rules as the server.
 * An unknown id leaves the list as it was.
 */
export function regroupMine(mine: MyTasks, id: string, status: TaskStatus): MyTasks {
  const all = [...mine.overdue, ...mine.dueToday, ...mine.later, ...mine.recentlyDone];
  const task = all.find((t) => t.id === id);
  if (!task) return mine;
  const moved = { ...task, status };
  const without = (list: Task[]) => list.filter((t) => t.id !== id);
  const next: MyTasks = { today: mine.today, overdue: without(mine.overdue), dueToday: without(mine.dueToday), later: without(mine.later), recentlyDone: without(mine.recentlyDone) };
  const group: keyof Omit<MyTasks, 'today'> = status === 'done' ? 'recentlyDone'
    : moved.dueDate && moved.dueDate < mine.today ? 'overdue'
      : moved.dueDate === mine.today ? 'dueToday' : 'later';
  next[group] = [moved, ...next[group]];
  return next;
}
