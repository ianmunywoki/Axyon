import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SYSTEM_ROLES } from '../../api/dist/services/permissions.js';
import { COMPANY, dirOf, newPassword, peopleFile, readPeople, ROOT, script, Session, SETS, startApi, stop, writePeople } from './env.mjs';

/**
 * A company with sample data and one person signed up in each standard role, made the way anyone
 * makes them: the owner signs up, the seed fills the company (npm run dev:seed), the owner invites
 * each person with a role, and each accepts, chooses a password and sets up an authenticator.
 * Runs once per set; delete the set's folder to start again.
 */
export async function setUp(set) {
  if (existsSync(peopleFile(set)) && readPeople(set).ready) return;
  if (existsSync(join(dirOf(set), 'db'))) throw new Error(`${dirOf(set)} holds a set-up that did not finish. Delete that folder and run again.`);
  mkdirSync(dirOf(set), { recursive: true });
  const owner = { role: 'Owner', name: 'Olive Owner', email: 'owner@clicks.example', password: newPassword() };
  const data = { ready: false, companyId: '', people: { Owner: owner } };

  let api = await startApi(set);
  data.companyId = (await new Session().ok('POST', '/v1/signup', {
    companyName: COMPANY, plan: 'business', kraPin: 'P051234567A', ownerName: owner.name, email: owner.email, password: owner.password,
  })).companyId;
  writePeople(set, data);
  await addClients(await new Session().signIn(owner), data.companyId);
  writePeople(set, data);
  await stop(api); // the development database allows one process at a time

  await script(`seed-${set}`, [join(ROOT, 'packages/api/dist/seed.js')], set, { AXYON_SEED_COMPANY: COMPANY, ...(SETS[set].goods ? { AXYON_SEED_GOODS: '1' } : {}) });

  api = await startApi(set);
  const base = `/v1/companies/${data.companyId}`;
  const own = await new Session().signIn(owner);
  writePeople(set, data);
  const { roles } = await own.ok('GET', `${base}/team`);
  for (const { name: role } of SYSTEM_ROLES) {
    if (role === 'Owner') continue;
    const slug = role.toLowerCase().replaceAll(' ', '-');
    const p = { role, name: `Tess ${role}`, email: `${slug}@clicks.example`, password: newPassword() };
    const inv = await own.ok('POST', `${base}/team/invitations`, { email: p.email, roleId: roles.find((r) => r.name === role).id });
    await new Session().ok('POST', `/v1/public/invitations/${inv.token}/accept`, { name: p.name, password: p.password });
    await new Session().signIn(p);
    data.people[role] = p;
    writePeople(set, data);
  }

  // The Employee's sign-in is linked to a record of their own, as an owner would (People, the record, Sign-in).
  const { members } = await own.ok('GET', `${base}/team`);
  const staff = await own.ok('GET', `${base}/people/employees`);
  const list = Array.isArray(staff) ? staff : staff.employees;
  const spare = list.find((e) => e.name === 'Collins Kiprotich');
  if (!spare) throw new Error('The seed no longer adds Collins Kiprotich, whose record the test Employee is linked to');
  await own.ok('PUT', `${base}/people/employees/${spare.id}/account`, { userId: members.find((m) => m.email === data.people.Employee.email).id });

  // One task each, so everyone has a task of their own to open.
  for (const p of Object.values(data.people)) {
    if (p.role !== 'Owner') await own.ok('POST', `${base}/tasks`, { title: `Check the ${p.role.toLowerCase()} pages`, assigneeId: members.find((m) => m.email === p.email).id });
  }

  data.ready = true;
  writePeople(set, data);
  await stop(api);
}

/**
 * Clients and a few older invoices, as the owner. The seed only tops up a named company, and
 * leaves out what needs clients (deals, projects, repeating invoices) while it has none, so they come first.
 */
async function addClients(own, companyId) {
  const base = `/v1/companies/${companyId}`;
  await own.ok('PUT', `${base}/settings/company`, {
    legalName: COMPANY, tradingName: 'RADD', kraPin: 'P051234567A', address: 'Nairobi, Kenya', phone: '+254 700 000 000', email: 'hello@clicks.example', vatRegistered: true,
    paymentInstructions: 'Bank transfer to the account on your contract',
  });
  const clients = [
    ['Kilima Logistics Ltd', 'P051190001K', true], ['Simba Ridge Hotels Ltd', 'P051190002L', true], ['Nyota Microfinance Bank', 'P051190003M', true],
    ['Mto Water Services Company', 'P051190004N', true], ['Baraka Health Clinics', 'P051190005P', false], ['Jua Solar Kenya Ltd', 'P051190006Q', false],
    ['Kijani Agro Ltd', 'P051190007R', true], ['Amani Schools Trust', 'P051190008S', false], ['Pwani Fresh Exports', 'P051190009T', false],
  ];
  const daysAgo = (n) => new Date(Date.now() + 3 * 3_600_000 - n * 86_400_000).toISOString().slice(0, 10);
  for (const [i, [name, kraPin, withholdsIncomeTax]] of clients.entries()) {
    const c = await own.ok('POST', `${base}/clients`, { name, kraPin, withholdsIncomeTax, paymentTermsDays: 30, email: `accounts${i}@clients.example`, address: 'Nairobi' });
    for (const back of [75, 45]) {
      await own.ok('POST', `${base}/invoices`, {
        clientId: c.id, issueDate: daysAgo(back + i),
        lines: [{ description: 'IT Care, per user per month', quantity: 10 + i, rate: 450_000, vat: 'standard', division: 'Managed Services' }],
      });
    }
  }
}
