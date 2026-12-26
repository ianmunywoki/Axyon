'use client';

import { Plus, X } from 'lucide-react';
import { useRef, useState } from 'react';
import '@/app/rules.css';
import { ErrorNote } from '@/components/ErrorNote';
import { ApiError } from '@/lib/api';
import { parseMoney } from '@/lib/money';
import { capital, codeName, daysLabel, draftBody, type DraftCondition, emptyDraft, fieldName, type Named, opName, type RuleChoices, type RuleDraft, type RuleOp, triggerPick } from '@/lib/rules';

/** Several from a list: a menu that adds one, and what is chosen, each with a way out. */
function Several({ label, add, items, chosen, onChange }: { label: string; add: string; items: Named[]; chosen: string[]; onChange: (ids: string[]) => void }) {
  const left = items.filter((i) => !chosen.includes(i.id));
  return (
    <div className="rule-pick">
      <select className="select" aria-label={label} value="" onChange={(e) => e.target.value && onChange([...chosen, e.target.value])} disabled={!left.length}>
        <option value="">{left.length ? add : 'Nothing more to add'}</option>
        {left.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
      </select>
      {chosen.length > 0 && (
        <ul className="rule-picked" aria-label={`Chosen: ${label}`}>
          {chosen.map((id) => {
            const name = items.find((i) => i.id === id)?.name ?? 'No longer here';
            return <li key={id}><span>{name}</span><button type="button" onClick={() => onChange(chosen.filter((x) => x !== id))} aria-label={`Leave out ${name}`}><X size={14} aria-hidden /></button></li>;
          })}
        </ul>
      )}
    </div>
  );
}

/** Making or changing a rule: when, if, tell. Everything is chosen from what this person may see (services/rules.ts, ruleChoices). */
export function RuleForm({ choices, initial, submit, onSave, onCancel }: {
  choices: RuleChoices; initial?: RuleDraft; submit: string; onSave: (body: Record<string, unknown>) => Promise<void>; onCancel: () => void;
}) {
  const [d, setD] = useState<RuleDraft>(() => initial ?? emptyDraft(choices.triggers[0]?.type));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const next = useRef(d.conditions.length);
  const set = (part: Partial<RuleDraft>) => setD((x) => ({ ...x, ...part }));
  const t = choices.triggers.find((x) => x.type === d.trigger);
  const lists: Record<string, Named[]> = { client: choices.clients, supplier: choices.suppliers, stage: choices.stages };
  // A field whose list this person can't see has nothing to choose from: not offered.
  const fields = t ? Object.entries(t.fields).filter(([k, f]) => f.type !== 'id' || lists[k]?.length) : [];
  const optionsOf = (field: string): Named[] => lists[field] ?? (t?.fields[field]?.values ?? []).map((v) => ({ id: v, name: codeName(v) }));

  const change = (key: number, part: Partial<DraftCondition>) => set({ conditions: d.conditions.map((c) => (c.key === key ? { ...c, ...part } : c)) });
  function add() {
    const [field, f] = fields[0]!;
    set({ conditions: [...d.conditions, { key: next.current++, field, op: f.type === 'amount' ? 'more_than' : 'is', one: '', many: [] }] });
  }
  async function save(e: React.FormEvent) {
    e.preventDefault();
    const made = draftBody(d, t, parseMoney);
    if ('problem' in made) return setProblem(made.problem);
    setBusy(true);
    setProblem(null);
    try {
      await onSave(made.body);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'The rule could not be saved.');
      setBusy(false);
    }
  }

  return (
    <form className="card rule-form" onSubmit={save} noValidate>
      <label className="field">
        <span className="label">Name</span>
        <input className="input" value={d.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} placeholder="Late invoices" />
      </label>

      <fieldset>
        <legend>When</legend>
        <div className="rule-when">
          <label className="field">
            <span className="label">This happens</span>
            <select className="select" value={d.trigger} onChange={(e) => set({ trigger: e.target.value, conditions: [] })}>
              {!t && <option value={d.trigger}>Choose</option>}
              {choices.triggers.map((x) => <option key={x.type} value={x.type}>{triggerPick(x.type)}</option>)}
            </select>
          </label>
          {t && t.daysMin !== null && (
            <label className="field">
              <span className="label">{daysLabel(t.type)}</span>
              <input className="input" inputMode="numeric" value={d.days} onChange={(e) => set({ days: e.target.value })} aria-describedby="r-days" />
            </label>
          )}
        </div>
        {t && t.daysMin !== null && <p className="small muted" id="r-days" style={{ margin: 0 }}>From {t.daysMin} to {t.daysMax}. Axyon looks once a day.</p>}
        {t?.outsider && <p className="small muted" style={{ margin: 0 }}>Someone outside your company can set this off, so its messages can come at any time.</p>}
      </fieldset>

      <fieldset>
        <legend>If</legend>
        {d.conditions.length === 0 && <p className="small muted" style={{ margin: 0 }}>Every time. Add a condition to be told only about some.</p>}
        {t && d.conditions.length > 1 && (
          <select className="select" aria-label="How many must be true" value={d.match} onChange={(e) => set({ match: e.target.value as 'all' | 'any' })} style={{ maxWidth: 260 }}>
            <option value="all">All of these are true</option>
            <option value="any">Any of these is true</option>
          </select>
        )}
        {d.conditions.length > 0 && (
          <ul className="rule-conditions">
            {d.conditions.map((c, i) => {
              const f = t?.fields[c.field];
              if (!f) return null;
              const n = `Condition ${i + 1}`;
              return (
                <li key={c.key}>
                  <select className="select" aria-label={`${n}: what`} value={c.field} onChange={(e) => change(c.key, { field: e.target.value, op: t!.fields[e.target.value]!.type === 'amount' ? 'more_than' : 'is', one: '', many: [] })}>
                    {fields.map(([k]) => <option key={k} value={k}>{capital(fieldName(k))}</option>)}
                    {!fields.some(([k]) => k === c.field) && <option value={c.field}>{capital(fieldName(c.field))}</option>}
                  </select>
                  <select className="select" aria-label={`${n}: how`} value={c.op} onChange={(e) => change(c.key, { op: e.target.value as RuleOp })}>
                    {f.ops.map((o) => <option key={o} value={o}>{opName(o, f.type)}</option>)}
                  </select>
                  <div className="rule-value">
                    {c.op === 'one_of' ? <Several label={`${n}: any of`} add="Add one" items={optionsOf(c.field)} chosen={c.many} onChange={(many) => change(c.key, { many })} />
                      : c.op === 'is_empty' ? null
                        : f.type === 'amount' ? <div className="input-prefix"><span aria-hidden>KES</span><input className="input" inputMode="decimal" aria-label={`${n}: amount in shillings`} value={c.one} onChange={(e) => change(c.key, { one: e.target.value })} placeholder="50,000" /></div>
                          : f.type === 'date' ? <input className="input" type="date" aria-label={`${n}: date`} value={c.one} onChange={(e) => change(c.key, { one: e.target.value })} />
                            : (
                              <select className="select" aria-label={`${n}: which`} value={c.one} onChange={(e) => change(c.key, { one: e.target.value })}>
                                <option value="">Choose</option>
                                {optionsOf(c.field).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                              </select>
                            )}
                  </div>
                  <button type="button" className="btn btn-ghost btn-icon" onClick={() => set({ conditions: d.conditions.filter((x) => x.key !== c.key) })} aria-label={`Leave out condition ${i + 1}`}><X size={16} aria-hidden /></button>
                </li>
              );
            })}
          </ul>
        )}
        {fields.length > 0 && d.conditions.length < 10 && <div><button type="button" className="btn btn-sm" onClick={add}><Plus size={15} aria-hidden /> Add a condition</button></div>}
      </fieldset>

      <fieldset>
        <legend>Tell</legend>
        <div className="rule-people">
          <div className="field"><span className="label">People</span><Several label="People to tell" add="Add a person" items={choices.people} chosen={d.members} onChange={(members) => set({ members })} /></div>
          <div className="field"><span className="label">Everyone with a role</span><Several label="Roles to tell" add="Add a role" items={choices.roles} chosen={d.roles} onChange={(roles) => set({ roles })} /></div>
        </div>
        <p className="small muted" style={{ margin: 0 }}>They see it on Home, under “For you”. Anyone who may not open the record isn’t told.</p>
      </fieldset>

      <ErrorNote message={problem} />
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : submit}</button>
      </div>
    </form>
  );
}

/** Said wherever rules are, so nobody waits for one that can't come. */
export function RulesNote({ running, paused }: { running: boolean; paused: boolean }) {
  if (running && !paused) return null;
  return (
    <p className={`note ${paused ? 'note-warning' : 'note-info'}`} role="status" style={{ margin: 0 }}>
      <span>{!running ? 'Rules aren’t running on this server yet. You can write them and switch them on; they tell nobody until they are.' : 'Every rule is paused. What happens meanwhile isn’t told later.'}</span>
    </p>
  );
}
