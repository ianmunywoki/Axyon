'use client';

import { Archive, ArchiveRestore, Check, CreditCard, Globe, Landmark, Lock, Pencil, Plus, Smartphone } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import '@/app/money-accounts.css';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Modal } from '@/components/Crm';
import { ErrorNote } from '@/components/ErrorNote';
import { PageSkeleton } from '@/components/Skeleton';
import { api, ApiError } from '@/lib/api';
import { ADDABLE, KIND, type MoneyAccount, type MoneyAccounts, type MoneyKind, usedFor } from '@/lib/moneyAccounts';
import { useApi } from '@/lib/useApi';

const ICON = { bank: Landmark, mpesa: Smartphone, paystack: CreditCard, wise: Globe } as const;

/**
 * Settings › Money accounts: the company's bank, M-Pesa, card and Wise accounts. Whoever sees money
 * in, or the bank, sees them; the company's owner alone adds, renames, archives and brings back.
 */
export default function MoneyAccountsPage() {
  const { companyId } = useParams<{ companyId: string }>();
  const path = `/v1/companies/${companyId}/money-accounts`;
  const { data, error, reload } = useApi<MoneyAccounts>(path);
  const [form, setForm] = useState<{ account?: MoneyAccount } | null>(null);
  const [archiving, setArchiving] = useState<MoneyAccount | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (error) return <main className="page page-narrow"><ErrorNote message={error} /></main>;
  if (!data) return <PageSkeleton narrow />;
  const live = data.items.filter((a) => !a.archived);
  const archived = data.items.filter((a) => a.archived);

  async function setArchived(a: MoneyAccount, to: boolean) {
    setProblem(null);
    setDone(null);
    setBusy(true);
    try {
      await api(`${path}/${a.id}`, { method: 'PUT', body: { archived: to } });
      setDone(to ? `${a.name} is archived. What went through it stays in the books.` : `${a.name} is back in use.`);
      reload();
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That didn’t go through. Try again.');
    }
    setBusy(false);
    setArchiving(null);
  }

  const row = (a: MoneyAccount) => {
    const Icon = ICON[a.kind];
    return (
      <li key={a.id}>
        <span className="share-icon"><Icon size={18} aria-hidden /></span>
        <div className="ma-what">
          <div className="ma-name"><b>{a.name}</b>{a.lastFour && <span className="figure muted" aria-label={`ending ${a.lastFour}`}>·· {a.lastFour}</span>}</div>
          <span className="small muted">{KIND[a.kind].label}. {a.archived ? 'Takes no more money.' : usedFor(a)}</span>
        </div>
        {data.canEdit && (
          <div className="ma-acts">
            {/* An archived one too: its name may have been taken since. */}
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setForm({ account: a })} aria-label={`Rename ${a.name}`}><Pencil size={14} aria-hidden /> Rename</button>
            {a.archived && <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setArchived(a, false)} aria-label={`Bring back ${a.name}`}><ArchiveRestore size={14} aria-hidden /> Bring back</button>}
            {!a.archived && !a.standard && <button type="button" className="btn btn-sm btn-ghost" onClick={() => setArchiving(a)} aria-label={`Archive ${a.name}`}><Archive size={14} aria-hidden /> Archive</button>}
          </div>
        )}
      </li>
    );
  };

  return (
    <main className="page page-narrow" style={{ maxWidth: 860 }}>
      <div>
        <div className="eyebrow">Settings · Money</div>
        <h1 className="title" style={{ marginTop: 8 }}>Money accounts</h1>
        <p className="lead" style={{ marginTop: 8 }}>The places your company holds money. Each has its own line in the books, so a report can tell one bank account from another.</p>
      </div>
      <ErrorNote message={problem} />
      {done && <div className="alert alert-success" role="status"><Check size={16} aria-hidden /><span>{done}</span></div>}

      <section className="card stack" aria-labelledby="ma-live">
        <div className="row-between">
          <h2 className="heading" id="ma-live" style={{ fontSize: 16 }}>In use</h2>
          {data.canEdit && <button type="button" className="btn btn-sm" onClick={() => setForm({})}><Plus size={15} aria-hidden /> Add an account</button>}
        </div>
        <ul className="ma-list">{live.map(row)}</ul>
      </section>

      {archived.length > 0 && (
        <section className="card stack" aria-labelledby="ma-old">
          <h2 className="heading" id="ma-old" style={{ fontSize: 16 }}>Archived</h2>
          <ul className="ma-list">{archived.map(row)}</ul>
        </section>
      )}

      <p className="small muted row" style={{ gap: 8, alignItems: 'flex-start' }}>
        <Lock size={16} aria-hidden style={{ flex: 'none', marginTop: 2 }} />
        <span>{data.canEdit
          ? 'Only you, the company’s owner, can change these. Axyon keeps the last four digits of a number, never the whole of it. Changing an account here changes nothing at your bank, or in the payment details on your invoices.'
          : 'Only the company’s owner adds, renames or archives a money account.'}</span>
      </p>

      {form && <AccountForm path={path} account={form.account} onClose={() => setForm(null)} onSaved={(words) => { setForm(null); setProblem(null); setDone(words); reload(); }} />}
      {archiving && (
        <ConfirmDialog
          title={`Archive ${archiving.name}?`}
          body="It takes no more money. Everything that went through it stays in the books and the reports, and you can bring it back. Axyon refuses if it still holds money or something is waiting to go through it."
          confirm="Archive"
          onCancel={() => setArchiving(null)}
          onConfirm={() => setArchived(archiving, true)}
        />
      )}
    </main>
  );
}

function AccountForm({ path, account, onClose, onSaved }: { path: string; account?: MoneyAccount; onClose: () => void; onSaved: (words: string) => void }) {
  const [kind, setKind] = useState<MoneyKind>(account?.kind ?? 'bank');
  const [name, setName] = useState(account?.name ?? '');
  const [lastFour, setLastFour] = useState(account?.lastFour ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = { name: name.trim(), lastFour: lastFour || null };
      const saved = await api<MoneyAccount>(account ? `${path}/${account.id}` : path, { method: account ? 'PUT' : 'POST', body: account ? body : { ...body, kind } });
      onSaved(account ? `Saved as ${saved.name}.` : `${saved.name} is added.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The account couldn’t be saved. Try again.');
      setBusy(false);
    }
  }

  return (
    <Modal title={account ? `Rename ${account.name}` : 'Add a money account'} onClose={onClose} labelId="ma-form">
      <form className="stack" onSubmit={submit} style={{ gap: 16 }}>
        <ErrorNote message={error} />
        {!account && (
          <div className="stack" style={{ gap: 8 }}>
            <span className="label" id="ma-kind">What it is</span>
            <div className="segmented" role="group" aria-labelledby="ma-kind">
              {ADDABLE.map((k) => <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>{KIND[k].label}</button>)}
            </div>
          </div>
        )}
        <div className="field"><label htmlFor="ma-name">Name</label><input id="ma-name" className="input" autoFocus required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder={KIND[kind].example} /></div>
        <div className="field">
          <label htmlFor="ma-four">Last four digits (optional)</label>
          <input id="ma-four" className="input figure" style={{ maxWidth: 120 }} inputMode="numeric" autoComplete="off" maxLength={4} pattern="[0-9]{4}" title="Four digits" value={lastFour} onChange={(e) => setLastFour(e.target.value.replace(/\D/g, ''))} />
          <span className="hint">Of the {KIND[kind].digits}, to tell accounts apart. Never type the whole number.</span>
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !name.trim() || (lastFour !== '' && lastFour.length !== 4)}>{busy ? 'Saving…' : account ? 'Save' : 'Add account'}</button>
        </div>
      </form>
    </Modal>
  );
}
