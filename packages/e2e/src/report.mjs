import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OUT } from './env.mjs';

/** What was opened and what was found. Written to results.json and results.md after every page set, so a stopped run still tells. */
export class Report {
  checks = [];
  findings = [];
  notes = [];
  skipped = [];
  refusals = {};
  started = new Date();
  checked(where, allowed) { this.checks.push({ ...where, allowed }); }
  add(kind, f) {
    if (this.findings.some((x) => x.kind === kind && x.set === f.set && x.role === f.role && x.path === f.path && x.what === f.what)) return;
    this.findings.push({ kind, ...f });
    console.log(`  ${kind}: ${f.role} ${f.path}: ${f.what.slice(0, 200)}`);
  }
  note(where, what) { this.notes.push({ ...where, what }); }
  skip(where, why) { this.skipped.push({ ...where, why }); }
  refusal(where, words) { (this.refusals[words] ??= []).push(`${where.role} ${where.path}`); }

  /** The same finding for several roles is one line. */
  grouped(kind) {
    const by = new Map();
    for (const f of this.findings.filter((x) => x.kind === kind)) {
      const key = `${f.path}|${f.what}`;
      if (!by.has(key)) by.set(key, { ...f, roles: [], shots: [] });
      const g = by.get(key);
      const who = f.set === 'plain' ? f.role : `${f.role} (${f.set})`;
      if (!g.roles.includes(who)) g.roles.push(who);
      if (f.shot && !g.shots.includes(f.shot)) g.shots.push(f.shot);
    }
    return [...by.values()].sort((a, b) => a.path.localeCompare(b.path));
  }
  save(name = 'results') {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, `${name}.json`), JSON.stringify({ checks: this.checks, findings: this.findings, notes: this.notes, skipped: this.skipped, refusals: this.refusals }, null, 1));
    writeFileSync(join(OUT, `${name}.md`), this.markdown());
  }
  totals() {
    const real = this.checks.filter((c) => !c.role.includes('dark'));
    return `${new Set(this.checks.map((c) => c.path)).size} pages, ${new Set(real.filter((c) => !c.role.startsWith('Signed')).map((c) => c.role)).size} roles, ${this.checks.length} openings, `
      + `${['Broken', 'Access', 'Looks wrong'].map((k) => `${this.grouped(k).length} ${k}`).join(', ')} (${Math.round((Date.now() - this.started) / 60_000)} minutes)`;
  }
  markdown() {
    const md = ['# Click-through results', '', this.totals(), ''];
    for (const kind of ['Broken', 'Access', 'Looks wrong']) {
      md.push(`## ${kind}`, '');
      const g = this.grouped(kind);
      if (!g.length) md.push('Nothing found.');
      for (const f of g) md.push(`- **${f.path}** · ${f.roles.join(', ')}: ${f.what}${f.shots[0] ? ` (${f.shots[0]})` : ''}`);
      md.push('');
    }
    const troubled = new Set(this.findings.map((f) => f.path));
    const fine = {};
    for (const c of this.checks) if (!troubled.has(c.path)) (fine[c.module] ??= new Set()).add(c.path);
    md.push('## Checked and fine', '');
    for (const [m, s] of Object.entries(fine)) md.push(`- ${m}: ${[...s].join(', ')}`);
    md.push('', '## Not opened', '');
    const no = {};
    for (const s of this.skipped) (no[`${s.path}: ${s.why}`] ??= []).push(`${s.role}${s.set === 'plain' ? '' : ` (${s.set})`}`);
    for (const [k, v] of Object.entries(no)) md.push(`- ${k} (${v.join(', ')})`);
    return `${md.join('\n')}\n`;
  }
}
