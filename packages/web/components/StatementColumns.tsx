'use client';

import { headingSignature, readStatement } from '@axyon/ledger';
import { useMemo } from 'react';
import { todayIso } from '@/lib/money';
import { assignRole, COLUMN_ROLES, type ColumnChoices, type ColumnRole, dateChoices, datesIn, headingsWidth, mappingFrom, readAs } from '@/lib/statements';
import '@/app/statements.css';

/** How many rows of the file are shown to choose from. */
const SHOWN = 14;

/**
 * Say which column is which: the file's own rows, a menu over each column, and the first lines read
 * back with those choices, by the same code the server uses. Everything Axyon fills in is a starting
 * point; where a date can be read two ways, only the person can say.
 */
export function StatementColumns({ rows, headings, onHeadings, choices, onChange, mpesa }: {
  rows: string[][];
  headings: number;
  onHeadings: (row: number) => void;
  choices: ColumnChoices;
  onChange: (c: ColumnChoices) => void;
  mpesa: boolean;
}) {
  const columns = headingsWidth(rows, headings);
  const from = Math.max(0, headings - 3);
  const shown = rows.slice(from, headings + SHOWN);
  const dates = useMemo(() => datesIn(choices, rows, headings), [choices, rows, headings]);
  const how = useMemo(() => dateChoices(dates), [dates]);
  const mapping = useMemo(() => mappingFrom(choices), [choices]);
  const reading = useMemo(() => (mapping.ok ? readStatement(rows, headingSignature(rows[headings] ?? []), mapping.value, { today: todayIso(), phoneInReference: mpesa }) : null), [mapping, rows, headings, mpesa]);
  const set = (part: Partial<ColumnChoices>) => onChange({ ...choices, ...part });
  const has = (r: ColumnRole) => choices.roles.includes(r);

  return (
    <div className="stack" style={{ gap: 18 }}>
      <div className="st-map" tabIndex={0} role="group" aria-label="The first rows of the file. Choose what each column is.">
        <table>
          <thead>
            <tr>
              <th className="st-no" scope="col"><span className="sr-only">Row</span></th>
              {Array.from({ length: columns }, (_, c) => (
                <th key={c} scope="col">
                  <select className="input" aria-label={`Column ${c + 1}, ${rows[headings]?.[c] || 'no heading'}`} value={choices.roles[c] ?? ''}
                    onChange={(e) => onChange(assignRole(choices, c, e.target.value as ColumnRole, rows, headings))}>
                    {COLUMN_ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                  </select>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((r, i) => {
              const n = from + i;
              return (
                <tr key={n} data-headings={n === headings || undefined} data-above={n < headings || undefined}>
                  <td className="st-no">{n + 1}</td>
                  {Array.from({ length: columns }, (_, c) => <td key={c} data-used={(n > headings && !!choices.roles[c]) || undefined} title={r[c] || undefined}>{r[c] ?? ''}</td>)}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="st-choices">
        <label className="field">
          <span className="label">Row with the headings</span>
          <select className="input" value={headings} onChange={(e) => onHeadings(Number(e.target.value))}>
            {rows.slice(0, 50).map((r, i) => ({ r, i })).filter(({ r }) => r.filter((c) => c.trim()).length > 1).map(({ r, i }) => (
              <option key={i} value={i}>Row {i + 1}: {r.filter((c) => c.trim()).slice(0, 4).join(', ').slice(0, 60)}</option>
            ))}
          </select>
        </label>

        {has('date') && (
          <fieldset>
            <legend>How the dates are written</legend>
            {how.options.length === 0 && <p className="small tone-critical">Some of these are not dates Axyon can read. Check the column.</p>}
            {how.ambiguous && !choices.dateOrder && <p className="small muted">Every date in this file can be read two ways. Choose the right one: Kenyan banks mostly write the day first.</p>}
            {how.options.map((o) => (
              <label key={o.value} className="check">
                <input type="radio" name="date-order" checked={choices.dateOrder === o.value} onChange={() => set({ dateOrder: o.value })} />{o.label}
              </label>
            ))}
          </fieldset>
        )}

        <label className="field">
          <span className="label">How amounts are written</span>
          <select className="input" value={choices.decimal} onChange={(e) => set({ decimal: e.target.value as '.' | ',' })}>
            <option value=".">1,234.50</option>
            <option value=",">1.234,50</option>
          </select>
          {has('out') && (
            <span className="check" style={{ marginTop: 4 }}>
              <input id="out-minus" type="checkbox" checked={choices.outMinus} onChange={(e) => set({ outMinus: e.target.checked })} /><label htmlFor="out-minus" style={{ fontWeight: 400 }}>Money out is written with a minus</label>
            </span>
          )}
        </label>

        {has('status') && (
          <label className="field">
            <span className="label">Word for a payment that went through</span>
            <input className="input" maxLength={40} value={choices.keep} onChange={(e) => set({ keep: e.target.value })} />
            <span className="hint">Rows with any other status are left out, and listed.</span>
          </label>
        )}

        <label className="field">
          <span className="label">Rows that are not payments start with</span>
          <input className="input" maxLength={500} value={choices.leaveOut} onChange={(e) => set({ leaveOut: e.target.value })} />
          <span className="hint">Words, with commas between. Only a row with no date or no amount is left out, and each one is listed.</span>
        </label>
      </div>

      <div className="soft-box st-read" role="status" aria-live="polite">
        {!mapping.ok ? <span>{mapping.problem}</span> : !reading ? <span>The headings can’t be found in this file. Choose their row again.</span> : reading.lines.length || reading.problems.length ? (
          <>
            {reading.lines.slice(0, 3).map((l) => <span key={l.row}><span className="muted">Row {l.row} reads as </span>{readAs(l)}</span>)}
            {reading.problems.length > 0 && <span className="tone-critical">Row {reading.problems[0]!.row}: {reading.problems[0]!.message}{reading.problems.length > 1 ? ` And ${reading.problems.length - 1} more rows can’t be read.` : ''}</span>}
            {reading.chainBreak && !reading.problems.length && <span className="tone-critical">The balances stop following at row {reading.chainBreak.row}. A column may be chosen wrongly.</span>}
          </>
        ) : <span>There are no lines below that row.</span>}
      </div>
      {mapping.ok && mapping.value.balance === null && <p className="small muted">With no balance column, Axyon can’t check that no line is missing. Choose it if the file has one.</p>}
    </div>
  );
}
