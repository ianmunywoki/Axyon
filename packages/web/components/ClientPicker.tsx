'use client';

import { Plus, Search, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, type Client, type ClientSummary } from '@/lib/api';
import { countryName, termsLabel } from '@/lib/labels';
import { formatMoney } from '@/lib/money';
import { ClientForm } from './ClientForm';

/**
 * Choose who the invoice is for. Search by name, client ID or KRA PIN; add a new client without
 * leaving the invoice. The chosen client shows their ID, PIN, terms, what they withhold and what they owe.
 */
export function ClientPicker({
  companyId,
  value,
  onChange,
  canCreate,
}: {
  companyId: string;
  value: ClientSummary | null;
  onChange: (c: ClientSummary | null) => void;
  canCreate: boolean;
}) {
  const [all, setAll] = useState<ClientSummary[] | null>(null);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [adding, setAdding] = useState(false);
  const listId = useId();
  const box = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  const load = () => api<ClientSummary[]>(`/v1/companies/${companyId}/clients`).then(setAll).catch(() => setAll([]));
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  useEffect(() => {
    if (adding) dialog.current?.showModal();
    else dialog.current?.close();
  }, [adding]);

  const matches = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = all ?? [];
    if (!needle) return list.slice(0, 8);
    return list.filter((c) => [c.name, c.code, c.kraPin ?? '', c.taxId ?? ''].some((s) => s.toLowerCase().includes(needle))).slice(0, 8);
  }, [all, q]);
  const options = canCreate ? matches.length + 1 : matches.length;

  function pick(c: ClientSummary) {
    onChange(c);
    setOpen(false);
    setQ('');
  }

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setActive((a) => Math.min(a + 1, options - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === 'Enter' && open) {
      e.preventDefault();
      if (active < matches.length) pick(matches[active]!);
      else if (canCreate) setAdding(true);
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  }

  if (value) {
    return (
      <div className="client-card">
        <div className="client-avatar" aria-hidden>{value.name.slice(0, 2).toUpperCase()}</div>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontWeight: 600 }}>
            {value.name} <span className="code">· {value.code}</span>
          </div>
          <div className="small muted" style={{ marginTop: 2 }}>
            {value.kraPin ? `KRA PIN ${value.kraPin}` : `${countryName(value.country)} · Tax no. ${value.taxId}`}
            {value.email ? ` · ${value.email}` : ''} · {termsLabel(value.paymentTermsDays)}
          </div>
          <div className="row" style={{ gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
            {value.withholdsIncomeTax && <span className="tag tag-warning">Withholds 5% income tax</span>}
            {value.withholdsVat && <span className="tag tag-warning">Withholds 2% VAT</span>}
            {value.owed > 0 ? (
              <span className={`tag ${value.overdue > 0 ? 'tag-critical' : ''}`}>
                Owes {formatMoney(value.owed)}{value.overdue > 0 ? `, ${formatMoney(value.overdue)} overdue` : ''}
              </span>
            ) : (
              <span className="tag tag-success">Nothing owed</span>
            )}
          </div>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onChange(null)} aria-label="Change client">
          <X size={15} aria-hidden /> Change
        </button>
      </div>
    );
  }

  return (
    <div ref={box} className="combo">
      <label htmlFor={`${listId}-input`} className="label">Bill to</label>
      <div className="combo-input">
        <Search size={16} aria-hidden className="muted" />
        <input
          id={`${listId}-input`}
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open ? `${listId}-${active}` : undefined}
          className="input"
          placeholder="Search clients by name, ID or KRA PIN"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
            setActive(0);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKey}
          autoComplete="off"
        />
      </div>
      {open && (
        <ul id={listId} role="listbox" className="combo-list">
          {all === null && <li className="combo-empty">Loading clients…</li>}
          {all !== null && matches.length === 0 && <li className="combo-empty">{q ? `No client matches “${q}”.` : 'No clients yet.'}</li>}
          {matches.map((c, i) => (
            <li
              key={c.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className="combo-option"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(c)}
              onMouseEnter={() => setActive(i)}
            >
              <span style={{ flex: 1, minWidth: 0 }}>
                <b style={{ fontWeight: 600 }}>{c.name}</b> <span className="code">{c.code}</span>
                <span className="small muted" style={{ display: 'block' }}>{c.kraPin ?? c.taxId}</span>
              </span>
              {c.owed > 0 && <span className="small figure" style={{ color: c.overdue ? 'var(--critical)' : 'var(--ink-muted)' }}>owes {formatMoney(c.owed)}</span>}
            </li>
          ))}
          {canCreate && (
            <li
              id={`${listId}-${matches.length}`}
              role="option"
              aria-selected={active === matches.length}
              className="combo-option combo-add"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setAdding(true)}
              onMouseEnter={() => setActive(matches.length)}
            >
              <Plus size={16} aria-hidden /> New client{q ? `: “${q}”` : ''}
            </li>
          )}
        </ul>
      )}
      {typeof document !== 'undefined' && createPortal(
      <dialog ref={dialog} className="dialog dialog-wide" onClose={() => setAdding(false)} aria-labelledby={`${listId}-title`}>
          {adding && (
            <div className="dialog-body">
              <h2 id={`${listId}-title`} className="heading">New client</h2>
              <ClientForm
                companyId={companyId}
                compact
                initialName={q.trim()}
                onCancel={() => setAdding(false)}
                onSaved={(c: Client) => {
                  setAdding(false);
                  load();
                  pick({ ...c, owed: 0, overdue: 0, invoiceCount: 0, lastInvoiceDate: null });
                }}
              />
            </div>
          )}
        </dialog>,
        document.body,
      )}
    </div>
  );
}
