import { addContact, listContacts, updateContact, type ContactGets } from '../services/contacts.js';
import { actIn, clientsOf, countFor, type SeedContext } from './kit.js';

// Sample people at the sample company's own clients (development only): two or three each, with what
// they get. Added through the same service as the API, once: only while no client has anyone besides
// its main contact.

interface Person { name: string; job: string; email: string; phone?: string; gets: ContactGets[] }
/** By part of the client's name: the main contact's name and job, then the others. */
const PEOPLE: { client: string; main: { name: string; job: string; phone: string }; others: Person[] }[] = [
  { client: 'Kilima Logistics', main: { name: 'Grace Wambui', job: 'Finance manager', phone: '0700 000 101' }, others: [
    { name: 'Daniel Mutiso', job: 'Operations director', email: 'daniel@kilima.example', phone: '0700 000 102', gets: ['quotes'] },
    { name: 'Lucy Atieno', job: 'IT officer', email: 'it@kilima.example', gets: ['tickets'] }] },
  { client: 'Simba Ridge', main: { name: 'Joseph Kariuki', job: 'Group accountant', phone: '0700 000 111' }, others: [
    { name: 'Naomi Chepkoech', job: 'General manager', email: 'gm@simbaridge.example', phone: '0700 000 112', gets: ['quotes', 'tickets'] }] },
  { client: 'Nyota Microfinance', main: { name: 'Peter Kamau', job: 'Accounts payable', phone: '0700 000 121' }, others: [
    { name: 'Aisha Mohamed', job: 'Head of information security', email: 'security@nyota.example', phone: '0700 000 122', gets: ['quotes', 'tickets'] },
    { name: 'Brian Otieno', job: 'Procurement officer', email: 'procurement@nyota.example', gets: ['quotes'] }] },
  { client: 'Mto Water', main: { name: 'Caroline Akinyi', job: 'Procurement manager', phone: '0700 000 131' }, others: [
    { name: 'Samuel Odhiambo', job: 'ICT manager', email: 'ict@mtowater.example', phone: '0700 000 132', gets: ['tickets'] }] },
  { client: 'Baraka Health', main: { name: 'Mary Njoki', job: 'Practice administrator', phone: '0700 000 141' }, others: [
    { name: 'Dr Hassan Ali', job: 'Medical director', email: 'director@barakahealth.example', gets: ['quotes'] }] },
  { client: 'Jua Solar', main: { name: 'Kennedy Mwangi', job: 'Accountant', phone: '0700 000 151' }, others: [
    { name: 'Sharon Wanjala', job: 'Marketing lead', email: 'marketing@juasolar.example', phone: '0700 000 152', gets: ['tickets'] }] },
  { client: 'Kijani Agro', main: { name: 'Esther Muthoni', job: 'Finance officer', phone: '0700 000 161' }, others: [
    { name: 'Paul Kiprono', job: 'Managing director', email: 'md@kijaniagro.example', gets: ['quotes', 'statements'] }] },
  { client: 'Amani Schools', main: { name: 'Ruth Nafula', job: 'Bursar', phone: '0700 000 171' }, others: [
    { name: 'James Maina', job: 'Head teacher', email: 'head@amanischools.example', phone: '0700 000 172', gets: ['quotes'] },
    { name: 'Faith Wairimu', job: 'Computer studies teacher', email: 'ict@amanischools.example', gets: ['tickets'] }] },
  { client: 'Harbour Freight', main: { name: 'Oliver Grant', job: 'Payables', phone: '+44 20 7946 0101' }, others: [
    { name: 'Sophie Turner', job: 'Technology manager', email: 'technology@harbourfreight.example', phone: '+44 20 7946 0102', gets: ['quotes', 'tickets'] }] },
  { client: 'Pwani Fresh', main: { name: 'Fatuma Said', job: 'Office manager', phone: '0700 000 181' }, others: [
    { name: 'Ali Bakari', job: 'Export manager', email: 'exports@pwanifresh.example', gets: ['quotes'] }] },
  { client: 'Tausi Fashion', main: { name: 'Zawadi Achieng', job: 'Founder', phone: '0700 000 191' }, others: [
    { name: 'Mercy Nduta', job: 'Shop manager', email: 'shop@tausi.example', gets: ['tickets'] }] },
  { client: 'Zuri Dental', main: { name: 'Anne Wangari', job: 'Accounts', phone: '0700 000 201' }, others: [
    { name: 'Dr Victor Kimani', job: 'Lead dentist', email: 'victor@zuridental.example', phone: '0700 000 202', gets: ['quotes', 'tickets'] }] },
];

export async function addContactSamples(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'client_contacts', 'not is_primary')) > 0) return false;
  const clients = await clientsOf(ctx);
  let any = false;
  for (const { client, main, others } of PEOPLE) {
    const at = clients.find((c) => c.name.startsWith(client));
    if (!at) continue;
    await actIn(ctx)(ctx.owner.id, async (sql, a) => {
      const primary = (await listContacts(sql, a, at.id)).contacts.find((c) => c.primary);
      // Someone already named stays; one going by the client's own name gets a name.
      if (primary) {
        const unnamed = primary.name === at.name;
        await updateContact(sql, a, at.id, primary.id, {
          ...(unnamed ? { name: main.name } : {}),
          ...(unnamed || primary.name === main.name ? { jobTitle: primary.jobTitle ?? main.job, phone: primary.phone ?? main.phone } : {}),
        });
      }
      for (const p of others) await addContact(sql, ctx.deps, a, at.id, { name: p.name, jobTitle: p.job, email: p.email, phone: p.phone ?? null, gets: p.gets });
    });
    any = true;
  }
  return any;
}
