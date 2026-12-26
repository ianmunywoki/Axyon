import type { Sql } from '../db.js';
import type { Actor } from './permissions.js';

/**
 * For Home: Company details say "not registered for VAT", and something the company sells charges it.
 * Such a thing was made before Axyon refused it, or the box was unticked by mistake. On an upgrade this
 * is what tells a company that charged VAT and never ticked the box.
 *
 * A company that did leave the register keeps its older invoices, which were right. So an invoice, or an
 * asset sold, counts only if it was made while the box was not ticked: the last change of the box before
 * it says so, or, with none before it, what the first change after it found. Only changes by someone
 * whose role may make them are read: anyone may write a line in the audit log by SQL. An invoice
 * brought in counts only if it is dated since the company joined Axyon.
 *
 * For whoever can put it right (settings:edit) and may see the invoices.
 */
export async function vatNotRegistered(sql: Sql, actor: Actor): Promise<{ invoices: number; amount: number; repeating: number; quotes: number; drafts: number; assets: number } | null> {
  if (actor.vatRegistered || !actor.can('settings', 'edit') || !actor.can('invoices', 'view')) return null;
  const { rows } = await sql.query<{ invoices: number; amount: string; repeating: number; quotes: number; drafts: number; assets: number }>(
    `with said as (
       select a.at, a.id, a.detail->'changes'->'vatRegistered'->>'from' as was, a.detail->'changes'->'vatRegistered'->>'to' as became
         from audit_log a
        where a.action = 'company.details_updated' and a.detail->'changes'->'vatRegistered' is not null
          and exists (select 1 from memberships m join role_permissions p on p.role_id = m.role_id and p.company_id = m.company_id
                       where m.company_id = a.company_id and m.user_id = a.actor_id and p.module = 'settings' and p.action in ('edit', 'admin'))),
     made as (
       select i.created_at as at, 'invoice' as kind, i.vat_minor - coalesce((select sum(c.vat_minor) from credit_notes c where c.invoice_id = i.id), 0) as vat
         from invoices i
        where i.vat_minor > 0 and i.status not in ('credited', 'void')
          and (i.import_batch_id is null or i.issue_date >= (select (c.created_at at time zone 'Africa/Nairobi')::date from companies c where c.id = i.company_id))
       union all
       select d.decided_at, 'asset', d.vat_minor from asset_disposals d where d.status = 'approved' and d.vat_minor > 0),
     wrong as (
       select m.kind, m.vat from made m
        where m.vat > 0 and coalesce((select s.became from said s where s.at <= m.at order by s.at desc, s.id desc limit 1),
                                     (select s.was from said s where s.at > m.at order by s.at, s.id limit 1), 'false') <> 'true')
     select (select count(*)::int from wrong where kind = 'invoice') as invoices,
            (select count(*)::int from wrong where kind = 'asset') as assets,
            (select coalesce(sum(vat), 0)::text from wrong) as amount,
            (select count(*)::int from recurring_invoices r where r.status = 'active' and lines_charge_vat(r.lines)) as repeating,
            (select count(*)::int from recurring_invoice_drafts d where d.status = 'ready' and lines_charge_vat(d.lines)) as drafts,
            (select count(*)::int from quotes q where q.status in ('open', 'accepted') and q.vat_minor > 0) as quotes`,
  );
  const r = rows[0]!;
  return r.invoices + r.assets + r.repeating + r.quotes + r.drafts > 0 ? { ...r, amount: Number(r.amount) } : null;
}
