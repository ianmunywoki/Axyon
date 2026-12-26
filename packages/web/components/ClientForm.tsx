'use client';

import { useState } from 'react';
import { api, ApiError, type Client } from '@/lib/api';
import { clientChanges } from '@/lib/contacts';
import { COUNTRIES, DIVISIONS, TERMS } from '@/lib/labels';
import { useApi } from '@/lib/useApi';
import { ErrorNote } from './ErrorNote';

export type ClientDraft = Partial<Omit<Client, 'id' | 'code' | 'createdAt' | 'archived'>>;

const PIN = /^[AP][0-9]{9}[A-Z]$/;

/** Add or edit a client. Kenyan clients need a KRA PIN; clients abroad need their own tax number. */
export function ClientForm({
  companyId,
  client,
  onSaved,
  onCancel,
  compact,
  initialName,
}: {
  companyId: string;
  client?: Client;
  initialName?: string;
  onSaved: (c: Client) => void;
  onCancel?: () => void;
  compact?: boolean;
}) {
  const thisYear = Number(new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 4));
  const [f, setF] = useState<ClientDraft>(
    client ?? { name: initialName ?? '', country: 'KE', paymentTermsDays: 30, withholdsIncomeTax: false, withholdsVat: false, joinedYear: thisYear },
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (patch: ClientDraft) => setF((x) => ({ ...x, ...patch }));
  // Offered only where the company has dollars on.
  const { data: currencies } = useApi<{ items: { on: boolean }[] }>(compact ? null : `/v1/companies/${companyId}/currencies`);
  const usdOn = !compact && !!currencies?.items[0]?.on;
  const kenyan = (f.country ?? 'KE') === 'KE';
  const pin = (f.kraPin ?? '').toUpperCase().replace(/\s/g, '');
  const pinBad = kenyan && pin.length > 0 && !PIN.test(pin);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const body = {
      name: f.name,
      country: f.country ?? 'KE',
      kraPin: kenyan ? pin : null,
      taxId: kenyan ? null : f.taxId,
      email: f.email || null,
      phone: f.phone || null,
      address: f.address || null,
      contactName: f.contactName || null,
      paymentTermsDays: Number(f.paymentTermsDays ?? 30),
      defaultDivision: f.defaultDivision || null,
      withholdsIncomeTax: Boolean(f.withholdsIncomeTax),
      withholdsVat: Boolean(f.withholdsVat),
      notes: f.notes || null,
      ...(usdOn ? { defaultCurrency: f.defaultCurrency ?? 'KES' } : {}),
      ...(client ? {} : { joinedYear: Number(f.joinedYear ?? thisYear) }),
    };
    try {
      const saved = client
        ? await api<Client>(`/v1/companies/${companyId}/clients/${client.id}`, { method: 'PUT', body: clientChanges(client, body) })
        : await api<Client>(`/v1/companies/${companyId}/clients`, { method: 'POST', body });
      onSaved(saved);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The client could not be saved.');
      setBusy(false);
    }
  }

  return (
    <form className="stack" onSubmit={save} style={{ gap: 16 }}>
      <ErrorNote message={error} />
      <div className="field">
        <label htmlFor="cf-name">Client name</label>
        <input id="cf-name" className="input" value={f.name ?? ''} onChange={(e) => set({ name: e.target.value })} required maxLength={200} autoFocus placeholder="As registered, e.g. Kilima Logistics Ltd" />
      </div>
      <div className="grid-2">
        <div className="field">
          <label htmlFor="cf-country">Country</label>
          <select id="cf-country" className="select" value={f.country ?? 'KE'} onChange={(e) => set({ country: e.target.value })}>
            {COUNTRIES.map(([c, n]) => <option key={c} value={c}>{n}</option>)}
          </select>
        </div>
        {kenyan ? (
          <div className="field">
            <label htmlFor="cf-pin">KRA PIN</label>
            <input id="cf-pin" className="input mono" value={pin} onChange={(e) => set({ kraPin: e.target.value })} required maxLength={11}
              placeholder="P051234567A" aria-invalid={pinBad} aria-describedby="cf-pin-hint" autoCapitalize="characters" spellCheck={false} />
            <span id="cf-pin-hint" className="hint" style={pinBad ? { color: 'var(--critical)' } : undefined}>
              {pinBad ? 'A letter, nine digits and a letter.' : 'Needed for every Kenyan client.'}
            </span>
          </div>
        ) : (
          <div className="field">
            <label htmlFor="cf-tax">Tax number</label>
            <input id="cf-tax" className="input mono" value={f.taxId ?? ''} onChange={(e) => set({ taxId: e.target.value })} required maxLength={50} placeholder="Their VAT or tax ID" />
            <span className="hint">Their tax number in their own country.</span>
          </div>
        )}
      </div>
      <div className="grid-2">
        <div className="field">
          <label htmlFor="cf-email">Billing email</label>
          <input id="cf-email" type="email" className="input" value={f.email ?? ''} onChange={(e) => set({ email: e.target.value })} maxLength={200} placeholder="accounts@client.co.ke" />
        </div>
        <div className="field">
          <label htmlFor="cf-contact">Contact person</label>
          <input id="cf-contact" className="input" value={f.contactName ?? ''} onChange={(e) => set({ contactName: e.target.value })} maxLength={120} />
        </div>
      </div>
      {!compact && (
        <div className="grid-2">
          <div className="field">
            <label htmlFor="cf-phone">Phone</label>
            <input id="cf-phone" className="input" value={f.phone ?? ''} onChange={(e) => set({ phone: e.target.value })} maxLength={40} />
          </div>
          <div className="field">
            <label htmlFor="cf-div">Usual division</label>
            <select id="cf-div" className="select" value={f.defaultDivision ?? ''} onChange={(e) => set({ defaultDivision: e.target.value })}>
              <option value="">None</option>
              {DIVISIONS.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>
        </div>
      )}
      <div className="field">
        <label htmlFor="cf-addr">Address</label>
        <textarea id="cf-addr" className="input textarea" rows={2} value={f.address ?? ''} onChange={(e) => set({ address: e.target.value })} maxLength={300} />
      </div>
      <div className="grid-2">
        <div className="field">
          <label htmlFor="cf-terms">Payment terms</label>
          <select id="cf-terms" className="select" value={f.paymentTermsDays ?? 30} onChange={(e) => set({ paymentTermsDays: Number(e.target.value) })}>
            {TERMS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
        </div>
        {!client && (
          <div className="field">
            <label htmlFor="cf-year">Client since</label>
            <select id="cf-year" className="select" value={f.joinedYear ?? thisYear} onChange={(e) => set({ joinedYear: Number(e.target.value) })} aria-describedby="cf-year-hint">
              {Array.from({ length: thisYear - 1999 }, (_, i) => thisYear - i).map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
            <span id="cf-year-hint" className="hint">Sets their ID: CL-{String((f.joinedYear ?? thisYear) % 100).padStart(2, '0')}-…</span>
          </div>
        )}
      </div>
      <fieldset className="checks">
        <legend className="label">Tax they deduct when paying you</legend>
        <label className="check">
          <input type="checkbox" checked={Boolean(f.withholdsIncomeTax)} onChange={(e) => set({ withholdsIncomeTax: e.target.checked })} />
          <span>Withholds 5% income tax <span className="muted">(most companies and government bodies)</span></span>
        </label>
        <label className="check">
          <input type="checkbox" checked={Boolean(f.withholdsVat)} onChange={(e) => set({ withholdsVat: e.target.checked })} />
          <span>Withholds 2% VAT <span className="muted">(appointed withholding VAT agents)</span></span>
        </label>
      </fieldset>
      {usdOn && (
        <div className="field">
          <label htmlFor="cf-currency">New invoices and quotes start in</label>
          <select id="cf-currency" className="select" value={f.defaultCurrency ?? 'KES'} onChange={(e) => set({ defaultCurrency: e.target.value === 'USD' ? 'USD' : undefined })}>
            <option value="KES">Kenya shillings</option>
            <option value="USD">US dollars</option>
          </select>
        </div>
      )}
      {!compact && (
        <div className="field">
          <label htmlFor="cf-notes">Notes</label>
          <textarea id="cf-notes" className="input textarea" rows={2} value={f.notes ?? ''} onChange={(e) => set({ notes: e.target.value })} maxLength={1000} placeholder="Only your team sees these" />
        </div>
      )}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        {onCancel && <button type="button" className="btn" onClick={onCancel}>Cancel</button>}
        <button className="btn btn-primary" disabled={busy || pinBad || !f.name?.trim()}>{busy ? 'Saving…' : client ? 'Save changes' : 'Add client'}</button>
      </div>
    </form>
  );
}
