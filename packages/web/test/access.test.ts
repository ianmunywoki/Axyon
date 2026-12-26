import { describe, expect, it } from 'vitest';
import { SYSTEM_ROLES } from '../../api/src/services/permissions';
import { describeRole, guardedPages, PAGES, railItems, refusedPage, RESERVED_GRANTS, ROLE_SUMMARY, searchSources } from '@/lib/access';
import { clientParam, rowsForClient } from '@/lib/clientFilter';
import { currentTrail, resetTrail, visit } from '@/lib/trail';

const grants = (name: string) => SYSTEM_ROLES.find((r) => r.name === name)!.grants.map(([m, a]) => `${m}:${a}`);
const can = (list: string[]) => (p: string) => list.includes(p) || list.includes(`${p.split(':')[0]}:admin`);

describe('role words (Settings › People)', () => {
  it('has a one-line summary for every standard role', () => {
    for (const r of SYSTEM_ROLES) expect(ROLE_SUMMARY[r.name], r.name).toBeTruthy();
  });

  it('describes every permission a standard role holds, and nothing it doesn’t', () => {
    for (const r of SYSTEM_ROLES.filter((x) => x.name !== 'Owner')) {
      // Each grant has its words, or is one nothing uses yet (and so promises nothing).
      for (const [m, a] of r.grants) expect(describeRole([`${m}:${a}`]).can, `${r.name} ${m}:${a}`).toHaveLength(RESERVED_GRANTS.includes(`${m}:${a}`) ? 0 : 1);
    }
    expect(describeRole(grants('Owner'))).toMatchObject({ all: true, cannotSee: [] });
  });

  it('says what Sales can and can’t do in plain words', () => {
    const d = describeRole(grants('Sales'));
    expect(d.all).toBe(false);
    expect(d.can).toEqual(['See clients, their people and their files', 'Add clients and their people', 'See leads, deals and follow-ups', 'Add leads, deals and follow-ups', 'Move deals and turn leads into clients',
      'See the company library, and in one list every file on records they can see', 'Add files to the library, and make documents from templates']);
    expect(d.can.join(' ')).not.toMatch(/invoice|quote|payment|journal/i);
    expect(d.cannotSee).toEqual(expect.arrayContaining(['Sales', 'Money in', 'Spend', 'Payroll', 'People', 'Reports']));
  });

  it('keeps HR off the money, and the Accountant off people’s records', () => {
    expect(describeRole(grants('HR')).can).toEqual([
      'See employee records and leave', 'Add employees and record leave', 'Change employee records', 'Approve or decline leave',
      'See pay runs and salaries', 'Prepare pay runs and set pay',
    ]);
    // The Accountant never sees people's records. Pay runs and salaries: taken away on 17 Dec 2026,
    // given back to read on 23 Dec 2026 (AP-017), and nothing more than read.
    const acc = describeRole(grants('Accountant'));
    expect(acc.cannotSee).toEqual(expect.arrayContaining(['People', 'Pipeline']));
    expect(acc.cannotSee).not.toContain('Payroll');
    expect(acc.can).toContain('See pay runs and salaries');
    for (const more of ['Prepare pay runs and set pay', 'Approve pay runs and record paying them', 'Download the PAYE, SHIF and NSSF files', 'See employee records and leave']) {
      expect(acc.can).not.toContain(more);
    }
    expect(acc.can).not.toContain('Record paying a bill');
  });

  it('gives the Employee seat nothing in the company’s records, and ignores modules it doesn’t know', () => {
    expect(describeRole(grants('Employee'))).toMatchObject({ all: false, can: [] });
    expect(describeRole(['rockets:launch', 'nonsense', 'projects:view']).can).toEqual(['See every project, task and timesheet']);
  });
});

describe('the rail and the command bar, by role', () => {
  it('always has Home and your own work; the rest only with the permission', () => {
    expect(railItems(can([])).map((i) => [i.label, i.path])).toEqual([['Home', ''], ['My tasks', '/tasks']]);
    expect(railItems(can(['pettycash:view'])).map((i) => i.path)).toEqual(['', '/spend/petty-cash', '/tasks']);
    expect(railItems(can(['payments:view'])).map((i) => i.path)).toEqual(['', '/money-in', '/tasks']);
    // The help desk: everyone's requests, or one's own under its own name.
    expect(railItems(can(['desk:view', 'desk:see'])).map((i) => [i.label, i.path])).toContainEqual(['Help desk', '/help-desk']);
    expect(railItems(can(['desk:see'])).map((i) => [i.label, i.path])).toContainEqual(['My requests', '/help-desk']);
    expect(railItems(can(['desk:create'])).map((i) => [i.label, i.path])).toContainEqual(['My requests', '/help-desk/new']);
    expect(searchSources(can(['desk:see']))).toEqual(['tasks', 'requests']);
    expect(searchSources(can([]))).toEqual(['tasks']);
    expect(searchSources(can(['hr:view']))).toEqual(['tasks', 'people']);
  });
});

describe('the way back (lib/trail)', () => {
  it('keeps the pages visited, names the ones that name themselves, and cuts back on return', () => {
    resetTrail();
    visit('/c/1/clients');
    visit('/c/1/clients/a');
    visit('/c/1/invoices/x');
    expect(currentTrail().map((s) => s.path)).toEqual(['/c/1/clients', '/c/1/clients/a', '/c/1/invoices/x']);
    visit('/c/1/clients/a');
    expect(currentTrail().map((s) => s.path)).toEqual(['/c/1/clients', '/c/1/clients/a']);
    for (let i = 0; i < 20; i++) visit(`/c/1/p/${i}`);
    expect(currentTrail()).toHaveLength(12);
    resetTrail();
  });
});

describe('a list filtered to one client', () => {
  it('takes only an id from the address, and filters by it', () => {
    const id = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
    expect(clientParam(`?client=${id.toUpperCase()}`)).toBe(id);
    expect(clientParam('?client=<script>')).toBeNull();
    expect(clientParam('?client=')).toBeNull();
    expect(clientParam('')).toBeNull();
    const rows = [{ c: id }, { c: 'other' }, { c: null }];
    expect(rowsForClient(rows, id, (r) => r.c)).toEqual([{ c: id }]);
    expect(rowsForClient(rows, null, (r) => r.c)).toHaveLength(3);
  });
});

describe('a page someone may not open', () => {
  const nobody = () => false;
  it('is named and explained at once, whatever its rule, and never with a program word', () => {
    const quiet = ['myRecord'];
    for (const key of guardedPages()) {
      const r = refusedPage(PAGES[key].path, nobody, true);
      if (quiet.includes(key)) expect(r).toBeNull();
      else if (key === 'helpDesk') expect(r?.message).toBe('Your role does not show clients’ requests, and none is assigned to you.');
      else expect(r?.message, key).toMatch(/^Your role can’t [a-z][^:_]+\. Ask your company admin if you need to\.$/);
      expect(refusedPage(PAGES[key].path, () => true, true), key).toBeNull();
    }
  });
  it('covers every form that makes something new', () => {
    for (const path of ['/clients/new', '/invoices/new', '/quotes/new', '/projects/new', '/people/new', '/spend/suppliers/new', '/reports/journals/new', '/stock/items/new', '/spend/bills/new', '/spend/orders/new', '/money-in/statements/import', '/settings/rules/new']) {
      expect(refusedPage(path, (p) => !/:(create|edit)$/.test(p), true)?.title, path).toBeTruthy();
    }
  });
  it('says the company holds no goods, even to its owner, rather than blaming their role', () => {
    const owner = (p: string) => !/^(inventory|purchasing):/.test(p);
    for (const path of ['/stock', '/stock/items/new', '/stock/movements', '/spend/orders', '/spend/orders/new']) expect(refusedPage(path, owner, false)?.message, path).toMatch(/^This company doesn’t sell or hold goods/);
  });
  it('leaves pages open to all, records and people’s own pages alone', () => {
    for (const path of ['', '/tasks', '/claims', '/people/me', '/clients/7c9e6679-7425-40de-944b-e07fc1f90ae7']) expect(refusedPage(path, nobody, true)).toBeNull();
    expect(refusedPage('/people', (p) => p === 'people:me', true)).toBeNull();
    expect(refusedPage('/people', nobody, true)?.title).toBe('Employees');
  });
});
