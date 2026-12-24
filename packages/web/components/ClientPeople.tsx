'use client';

import { Archive, Pencil, Plus } from 'lucide-react';
import { useState } from 'react';
import '@/app/contacts.css';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Modal } from '@/components/Crm';
import { ErrorNote } from '@/components/ErrorNote';
import { useCompany } from '@/components/Shell';
import { api, ApiError } from '@/lib/api';
import { type Contact, type ContactList, GETS, getsText } from '@/lib/contacts';

/**
 * The people at a client: add, change, archive, and choose the main contact. The main contact's name,
 * email and phone are the client's own, so changing them here changes them on the client (`onChange`).
 */
export function ClientPeople({ companyId, clientId, clientName, list, onChange }: {
  companyId: string;
  clientId: string;
  clientName: string;
  list: ContactList | undefined;
  onChange: () => void;
}) {
  const { can } = useCompany();
  const [form, setForm] = useState<{ contact?: Contact } | null>(null);
  const [archiving, setArchiving] = useState<Contact | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const base = `/v1/companies/${companyId}/clients/${clientId}/contacts`;
  const people = list?.contacts ?? [];
  const canEdit = can('clients:edit');

  async function act(contact: Contact, what: 'primary' | 'archive', otherwise: string) {
    setError(null);
    setBusy(true);
    try {
      await api(`${base}/${contact.id}/${what}`, { method: 'POST' });
      onChange();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : otherwise);
    }
    setBusy(false);
    setArchiving(null);
  }

  return (
    <section className="card stack" aria-labelledby="client-people">
      <div className="row-between">
        <h2 id="client-people" className="heading" style={{ fontSize: 16 }}>People</h2>
        {can('clients:create') && <button type="button" className="btn btn-sm" onClick={() => setForm({})}><Plus size={15} aria-hidden /> Add a person</button>}
      </div>
      <ErrorNote message={error} />
      {!list ? (
        <p className="small muted" style={{ margin: 0 }}>Loading people…</p>
      ) : people.length === 0 ? (
        <p className="small muted" style={{ margin: 0 }}>Nobody yet.{can('clients:create') ? ` Add the people you deal with at ${clientName}.` : ''}</p>
      ) : (
        <ul className="contact-list">
          {people.map((p) => (
            <li key={p.id}>
              <div className="people-who">
                <div className="people-name">
                  <b>{p.name}</b>
                  {p.primary && <span className="tag">Main contact</span>}
                  {p.jobTitle && <span className="small muted">{p.jobTitle}</span>}
                </div>
                {(p.email || p.phone) && (
                  <div className="people-reach small">
                    {p.email && <a href={`mailto:${encodeURIComponent(p.email).replace('%40', '@')}`}>{p.email}</a>}
                    {p.phone && <span>{p.phone}</span>}
                  </div>
                )}
                <span className="small muted">{getsText(p.gets)}</span>
              </div>
              {canEdit && (
                <div className="people-actions">
                  {!p.primary && <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => act(p, 'primary', 'The main contact couldn’t be changed.')} aria-label={`Make ${p.name} the main contact`}>Make main contact</button>}
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setForm({ contact: p })} aria-label={`Change ${p.name}`}><Pencil size={14} aria-hidden /> Change</button>
                  {/* The main contact goes last: someone else is chosen first. */}
                  {(!p.primary || people.length === 1) && (
                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => setArchiving(p)} aria-label={`Archive ${p.name}`}><Archive size={14} aria-hidden /> Archive</button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {form && (
        <ContactForm base={base} contact={form.contact} canEdit={canEdit} first={!people.some((p) => p.primary) && canEdit} onClose={() => setForm(null)} onSaved={() => { setForm(null); onChange(); }} />
      )}
      {archiving && (
        <ConfirmDialog
          title={`Archive ${archiving.name}?`}
          body={archiving.primary
            ? <>They are the only person at {clientName}, so the client will have no contact name, email or phone until you add someone. This can’t be undone.</>
            : <>They will no longer show for {clientName}. Axyon keeps a record of who they were. This can’t be undone, but you can add them again.</>}
          confirm="Archive"
          danger
          onCancel={() => setArchiving(null)}
          onConfirm={() => act(archiving, 'archive', 'That person couldn’t be archived.')}
        />
      )}
    </section>
  );
}

function ContactForm({ base, contact, canEdit, first, onClose, onSaved }: { base: string; contact?: Contact; canEdit: boolean; first: boolean; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ name: contact?.name ?? '', jobTitle: contact?.jobTitle ?? '', email: contact?.email ?? '', phone: contact?.phone ?? '' });
  const [gets, setGets] = useState(contact?.gets ?? []);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF((x) => ({ ...x, [k]: e.target.value }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(contact ? `${base}/${contact.id}` : base, {
        method: contact ? 'PUT' : 'POST',
        body: { name: f.name, jobTitle: f.jobTitle || null, email: f.email || null, phone: f.phone || null, gets },
      });
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That person could not be saved.');
      setBusy(false);
    }
  }

  return (
    <Modal title={contact ? `Change ${contact.name}` : 'Add a person'} onClose={onClose} labelId="contact-t">
      <form className="stack" onSubmit={submit} style={{ gap: 16 }}>
        <ErrorNote message={error} />
        {(contact?.primary || (!contact && first)) && (
          <p className="small muted" style={{ margin: 0 }}>{contact ? 'This is the main contact' : 'The first person is the main contact'}: their name, email and phone are the ones on the client.</p>
        )}
        <div className="grid-2">
          <div className="field"><label htmlFor="ct-name">Name</label><input id="ct-name" className="input" autoFocus required maxLength={120} value={f.name} onChange={set('name')} /></div>
          <div className="field"><label htmlFor="ct-job">Job title</label><input id="ct-job" className="input" maxLength={120} value={f.jobTitle} onChange={set('jobTitle')} placeholder="Finance manager" /></div>
          <div className="field"><label htmlFor="ct-email">Email</label><input id="ct-email" type="email" className="input" maxLength={200} value={f.email} onChange={set('email')} /></div>
          <div className="field"><label htmlFor="ct-phone">Phone</label><input id="ct-phone" type="tel" className="input" maxLength={40} value={f.phone} onChange={set('phone')} placeholder="0712 345 678" /></div>
        </div>
        {/* What someone is sent, like the main contact, is for whoever may edit the client. */}
        {canEdit && <fieldset className="checks">
          <legend className="label">What they get</legend>
          {GETS.map((g) => (
            <label key={g.key} className="check">
              <input type="checkbox" checked={gets.includes(g.key)} onChange={(e) => setGets((x) => (e.target.checked ? [...x, g.key] : x.filter((k) => k !== g.key)))} />
              <span>{g.label}</span>
            </label>
          ))}
        </fieldset>}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !f.name.trim()}>{busy ? 'Saving…' : contact ? 'Save changes' : 'Add person'}</button>
        </div>
      </form>
    </Modal>
  );
}
