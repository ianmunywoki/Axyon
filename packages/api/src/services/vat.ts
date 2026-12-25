import type { Sql } from '../db.js';
import type { Actor } from './permissions.js';

/**
 * For Home: Company details say "not registered for VAT", and something the company sells charges it.
 * Such an invoice was issued before Axyon refused it, or the box was unticked by mistake. A company that
 * did leave the register keeps its older invoices, which were right: those aren't counted. For whoever
 * can put it right (settings:edit) and may see the invoices.
 */
export async function vatNotRegistered(sql: Sql, actor: Actor): Promise<{ invoices: number; amount: number; repeating: number; quotes: number } | null> {
  if (actor.vatRegistered || !actor.can('settings', 'edit') || !actor.can('invoices', 'view')) return null;
  const { rows } = await sql.query<{ invoices: number; amount: string; repeating: number; quotes: number }>(
    `with wrong as (
       select i.vat_minor - coalesce((select sum(c.vat_minor) from credit_notes c where c.invoice_id = i.id), 0) as vat
         from invoices i
        where i.vat_minor > 0 and i.import_batch_id is null and i.status not in ('credited', 'void')
          and i.created_at > coalesce((select max(a.at) from audit_log a where a.action = 'company.details_updated'
                                          and (a.detail->'changes'->'vatRegistered'->>'to') = 'false'), '-infinity'::timestamptz))
     select (select count(*)::int from wrong where vat > 0) as invoices,
            (select coalesce(sum(vat), 0)::text from wrong where vat > 0) as amount,
            (select count(*)::int from recurring_invoices r where r.status = 'active' and lines_charge_vat(r.lines)) as repeating,
            (select count(*)::int from quotes q where q.status in ('open', 'accepted') and q.vat_minor > 0) as quotes`,
  );
  const r = rows[0]!;
  return r.invoices + r.repeating + r.quotes > 0 ? { invoices: r.invoices, amount: Number(r.amount), repeating: r.repeating, quotes: r.quotes } : null;
}
