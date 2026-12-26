'use client';

import { CircleCheck, Grip, ImageUp, Images, Slash, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ErrorNote } from '@/components/ErrorNote';
import { BrandControlCard } from '@/components/BrandControlCard';
import { useCompany } from '@/components/Shell';
import { api, ApiError, type Look } from '@/lib/api';
import { AXYON_BLUE, contrastOnWhite, dotVars, initials, readableShade } from '@/lib/brand';
import { keepUnsaved } from '@/lib/keepUnsaved';
import '@/app/look.css';

type ColorKey = 'primaryColor' | 'secondaryColor' | 'inkColor' | 'neutralColor';
const SWATCHES: { key: ColorKey; label: string; hint: string }[] = [
  { key: 'primaryColor', label: 'Primary', hint: 'Logo and brand moments' },
  { key: 'secondaryColor', label: 'Secondary', hint: 'Often your second brand colour' },
  { key: 'inkColor', label: 'Ink', hint: 'Dark text and panels' },
  { key: 'neutralColor', label: 'Neutral', hint: 'Background warmth' },
];
const SOURCE_KEY = { primary: 'primaryColor', secondary: 'secondaryColor', ink: 'inkColor' } as const;
const DOT_SIZE_CHOICES = [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']] as const;
const DOT_SPACING_CHOICES = [['tight', 'Tight'], ['normal', 'Normal'], ['airy', 'Airy']] as const;

export default function CompanyLookPage() {
  const { companyId, companyName, look, refreshLook, can, logoUrl, vatRegistered } = useCompany();
  // Only the owner, or the brand manager they appoint, can change the look.
  const admin = can('brand:edit');
  const [draft, setDraft] = useState<Look>(look);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  // What saving the look said, shown in the save bar at the bottom, where the button is.
  const [saveNote, setSaveNote] = useState<{ tone: 'success' | 'critical'; text: string } | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const bgFile = useRef<HTMLInputElement>(null);
  const [bgBusy, setBgBusy] = useState(false);

  // A new logo or picture brings the saved look again: what was changed here and not saved stays.
  const savedLook = useRef(look);
  const justSaved = useRef(false);
  useEffect(() => {
    const before = savedLook.current;
    savedLook.current = look;
    const saved = justSaved.current;
    justSaved.current = false;
    setDraft((d) => (saved ? look : keepUnsaved(d, before, look)));
  }, [look]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(look);
  const source = draft[SOURCE_KEY[draft.actionSource]];
  const action = readableShade(source);
  const set = (patch: Partial<Look>) => {
    setSaved(null);
    setSaveNote(null);
    setDraft((d) => ({ ...d, ...patch }));
  };
  const undo = () => {
    setSaveNote(null);
    setDraft(look);
  };

  async function save() {
    setSaving(true);
    setSaveNote(null);
    try {
      await api(`/v1/companies/${companyId}/settings/look`, {
        method: 'PUT',
        body: {
          primaryColor: draft.primaryColor, secondaryColor: draft.secondaryColor, inkColor: draft.inkColor, neutralColor: draft.neutralColor,
          actionSource: draft.actionSource, warmth: draft.warmth, pattern: draft.pattern, patternStrength: draft.patternStrength, patternTone: draft.patternTone,
          patternDotSize: draft.patternDotSize, patternSpacing: draft.patternSpacing, documentFooter: draft.documentFooter ?? '',
        },
      });
      justSaved.current = true;
      await refreshLook();
      setSaveNote({ tone: 'success', text: 'Saved. Everyone at the company now sees this look.' });
    } catch (err) {
      setSaveNote({ tone: 'critical', text: err instanceof ApiError ? err.message : 'Could not save the look. Try again.' });
    } finally {
      setSaving(false);
    }
  }

  async function upload(f: File) {
    setError(null);
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(f.type)) return setError('Use a PNG, JPEG or WebP image. SVG is not accepted for security reasons.');
    if (f.size > 512 * 1024) return setError('Keep the logo under 512 KB. A square PNG of 512 × 512 pixels is plenty.');
    const dataUrl = await new Promise<string>((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result));
      r.onerror = () => rej(r.error);
      r.readAsDataURL(f);
    });
    try {
      await api(`/v1/companies/${companyId}/settings/logo`, { method: 'PUT', body: { dataUrl } });
      await refreshLook();
      setSaved('Logo updated.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not upload the logo.');
    }
  }

  async function uploadBackground(f: File) {
    setError(null);
    setSaved(null);
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(f.type)) return setError('Use a JPEG, PNG or WebP picture.');
    if (f.size > 15 * 1024 * 1024) return setError('That picture is over 15 MB. Choose a smaller one.');
    setBgBusy(true);
    try {
      const dataUrl = await toBackgroundJpeg(f);
      await api(`/v1/companies/${companyId}/settings/background`, { method: 'PUT', body: { dataUrl } });
      await refreshLook();
      setSaved('Background picture added. It now shows faintly behind every page.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Could not use that picture.');
    } finally {
      setBgBusy(false);
    }
  }

  async function removeBackground() {
    try {
      await api(`/v1/companies/${companyId}/settings/background`, { method: 'DELETE' });
      await refreshLook();
      setSaved('Background picture removed.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not remove the picture.');
    }
  }

  async function removeLogo() {
    try {
      await api(`/v1/companies/${companyId}/settings/logo`, { method: 'DELETE' });
      await refreshLook();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not remove the logo.');
    }
  }

  const dotsColor = draft.patternTone === 'brand' ? draft.primaryColor : AXYON_BLUE;
  const previewVars = {
    '--action': action,
    '--brand': draft.primaryColor,
    '--dots': dotsColor,
    ...dotVars(draft.patternDotSize, draft.patternSpacing),
    '--neutral': draft.neutralColor,
    '--warmth-pct': `${Math.round(draft.warmth * 0.3)}%`,
  } as React.CSSProperties;
  const logo = logoUrl ? <img src={logoUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} /> : <span style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', background: draft.primaryColor, color: '#fff', fontWeight: 700 }}>{initials(companyName)}</span>;

  return (
    <main className="page">
      <header className="row-between" style={{ alignItems: 'flex-end' }}>
        <div style={{ flex: '1 1 480px' }}>
          <div className="eyebrow">Settings · Company</div>
          <h1 className="title" style={{ marginTop: 8 }}>Company look</h1>
          <p className="lead" style={{ marginTop: 8 }}>Make Axyon feel like {companyName.replace(/ (Ltd|Limited)\.?$/i, '')}. Your logo and colours appear for everyone in the company, and on what clients see.</p>
        </div>
      </header>
      <ErrorNote message={error} />
      {saved && <div className="alert alert-success" role="status"><CircleCheck size={16} style={{ color: 'var(--success)' }} aria-hidden /><span>{saved}</span></div>}
      <BrandControlCard companyId={companyId} />

      <div className="grid-12" style={{ alignItems: 'start' }}>
        <fieldset disabled={!admin} className="span-5 stack" style={{ border: 0, padding: 0, margin: 0, gap: 18 }}>
          <section className="card stack" aria-labelledby="lg">
            <h2 id="lg" className="heading" style={{ fontSize: 15 }}>Logo</h2>
            <div className="row" style={{ gap: 16 }}>
              <div style={{ width: 72, height: 72, borderRadius: 16, overflow: 'hidden', flex: 'none' }}>{logo}</div>
              <div className="small muted" style={{ flex: 1 }}>{look.hasLogo ? 'Shown exactly as designed. Axyon never recolours it.' : 'No logo yet. Your initials appear in your primary colour until you add one.'}</div>
            </div>
            <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
              <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
              <button type="button" className="btn btn-sm" onClick={() => file.current?.click()}><ImageUp size={15} aria-hidden /> {look.hasLogo ? 'Replace' : 'Upload logo'}</button>
              {look.hasLogo && <button type="button" className="btn btn-sm btn-ghost" onClick={removeLogo}><Trash2 size={15} aria-hidden /> Remove</button>}
            </div>
            <p className="small muted">PNG, JPEG or WebP, square, up to 512 KB.</p>
          </section>

          <section className="card stack" aria-labelledby="bc">
            <h2 id="bc" className="heading" style={{ fontSize: 15 }}>Brand colours</h2>
            <p className="small muted" style={{ marginTop: -8 }}>From your brand guidelines. Click a colour to change it.</p>
            <div className="row" style={{ flexWrap: 'wrap', gap: 18, alignItems: 'flex-start' }}>
              {SWATCHES.map((s) => (
                <label key={s.key} className="swatch">
                  <input type="color" value={draft[s.key]} onChange={(e) => set({ [s.key]: e.target.value.toUpperCase() } as Partial<Look>)} aria-label={`${s.label} colour`} />
                  <span><b style={{ color: 'var(--ink)' }}>{s.label}</b><br /><span className="figure">{draft[s.key]}</span></span>
                </label>
              ))}
            </div>
          </section>

          <section className="card stack" aria-labelledby="ac" style={{ gap: 10 }}>
            <h2 id="ac" className="heading" style={{ fontSize: 15 }}>Buttons and links</h2>
            <p className="small muted" style={{ marginTop: -4 }}>Axyon checks the colour is readable as text on white.</p>
            {(['primary', 'secondary', 'ink'] as const).map((k) => {
              const hex = draft[SOURCE_KEY[k]];
              const ratio = contrastOnWhite(hex);
              const ok = ratio >= 4.5;
              const on = draft.actionSource === k;
              return (
                <button key={k} type="button" className="option" aria-pressed={on} onClick={() => set({ actionSource: k })}>
                  <span style={{ width: 28, height: 28, borderRadius: 9, background: readableShade(hex), flex: 'none' }} />
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <b>{k[0]!.toUpperCase() + k.slice(1)}{on ? ' · in use' : ''}</b><br />
                    <span className="small" style={{ color: ok ? 'var(--success)' : 'var(--warning)' }}>
                      {ok ? 'Readable as text. Good for buttons and links.' : `Too light for text. Axyon uses ${readableShade(hex)} for buttons and keeps ${hex} for brand moments.`}
                    </span>
                  </span>
                  <span className="figure small muted">{ratio.toFixed(1)}:1</span>
                </button>
              );
            })}
          </section>

          <section className="card stack" aria-labelledby="bg">
            <h2 id="bg" className="heading" style={{ fontSize: 15 }}>Background</h2>
            <p className="small muted" style={{ marginTop: -8 }}>Shown faintly at the top of every page in Axyon, for everyone in the company. Never printed on documents.</p>
            <div className="seg-cards" role="radiogroup" aria-label="Background">
              {([
                { k: 'none', label: 'Plain', icon: Slash },
                { k: 'dots', label: 'Dots', icon: Grip },
                { k: 'image', label: 'Your picture', icon: Images },
              ] as const).map((o) => {
                const Icon = o.icon;
                const on = draft.pattern === o.k;
                const needsUpload = o.k === 'image' && !look.hasBackground;
                return (
                  <button key={o.k} type="button" role="radio" aria-checked={on} className="seg-card" onClick={() => (needsUpload ? bgFile.current?.click() : set({ pattern: o.k }))}>
                    <span className={`seg-thumb ${o.k}`} style={o.k === 'image' && look.hasBackground ? { backgroundImage: `url("/v1/companies/${companyId}/background?v=${encodeURIComponent(look.backgroundVersion ?? '')}")` } : undefined}>
                      {(o.k === 'none' || needsUpload) && <Icon size={18} aria-hidden />}
                    </span>
                    <span>{needsUpload ? 'Add a picture' : o.label}</span>
                  </button>
                );
              })}
            </div>
            <input ref={bgFile} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void uploadBackground(f); }} />
            {draft.pattern === 'dots' && (
              <>
                <div className="field">
                  <span className="label">Dot colour</span>
                  <div className="segmented" role="group" aria-label="Dot colour">
                    {([['axyon', 'Axyon blue'], ['brand', 'Your primary colour']] as const).map(([k, label]) => (
                      <button key={k} type="button" aria-pressed={draft.patternTone === k} onClick={() => set({ patternTone: k })}>{label}</button>
                    ))}
                  </div>
                </div>
                <div className="look-dots">
                  <div className="field">
                    <span className="label">Dot size</span>
                    <div className="segmented" role="group" aria-label="Dot size">
                      {DOT_SIZE_CHOICES.map(([k, label]) => (
                        <button key={k} type="button" aria-pressed={draft.patternDotSize === k} onClick={() => set({ patternDotSize: k })}>{label}</button>
                      ))}
                    </div>
                  </div>
                  <div className="field">
                    <span className="label">Dot spacing</span>
                    <div className="segmented" role="group" aria-label="Dot spacing">
                      {DOT_SPACING_CHOICES.map(([k, label]) => (
                        <button key={k} type="button" aria-pressed={draft.patternSpacing === k} onClick={() => set({ patternSpacing: k })}>{label}</button>
                      ))}
                    </div>
                  </div>
                </div>
              </>
            )}
            {draft.pattern !== 'none' && (
              <label className="field">
                <span className="label row-between"><span>Strength</span><span className="figure muted">{draft.patternStrength}%</span></span>
                <input type="range" min={5} max={60} step={1} value={draft.patternStrength} onChange={(e) => set({ patternStrength: Number(e.target.value) })} style={{ accentColor: action }} />
              </label>
            )}
            {look.hasBackground && (
              <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
                <button type="button" className="btn btn-sm" disabled={bgBusy} onClick={() => bgFile.current?.click()}><ImageUp size={15} aria-hidden /> {bgBusy ? 'Preparing…' : 'Replace picture'}</button>
                <button type="button" className="btn btn-sm btn-ghost" onClick={removeBackground}><Trash2 size={15} aria-hidden /> Remove picture</button>
              </div>
            )}
            {bgBusy && !look.hasBackground && <p className="small muted" aria-live="polite">Preparing your picture…</p>}
            <p className="small muted">A wide photo or texture works best, 2000 pixels across or more. Axyon redraws it in your browser as a clean JPEG (removing location and camera details) before it is uploaded.</p>
            <label className="field">
              <span className="label">Warmth, from your neutral colour</span>
              <input type="range" min={0} max={100} step={5} value={draft.warmth} onChange={(e) => set({ warmth: Number(e.target.value) })} style={{ accentColor: action }} />
            </label>
          </section>

          <section className="card stack" aria-labelledby="dc">
            <h2 id="dc" className="heading" style={{ fontSize: 15 }}>Documents and emails</h2>
            <label className="field">
              <span className="label">Footer on invoices, quotes and statements</span>
              <input className="input" maxLength={200} value={draft.documentFooter ?? ''} placeholder={`${companyName} · Nairobi, Kenya · your website`} onChange={(e) => set({ documentFooter: e.target.value })} />
            </label>
          </section>
          {!admin && <p className="small muted">Only your company’s owners and admins can change the look.</p>}
        </fieldset>

        <div className="span-7 stack look-previews" style={{ gap: 18, ...previewVars }}>
          <div className="small muted" style={{ fontWeight: 600, letterSpacing: '.06em' }}>LIVE PREVIEW</div>
          <section aria-label="Home preview" style={{ position: 'relative', overflow: 'hidden', borderRadius: 20, padding: '22px 24px', background: 'color-mix(in srgb, var(--neutral) var(--warmth-pct), #fcfbf9)', boxShadow: 'var(--card-shadow)', color: '#0a0a0c' }}>
            {draft.pattern === 'dots' && <div className="brand-backdrop dots" aria-hidden style={{ position: 'absolute', left: 0, height: '100%', opacity: draft.patternStrength / 100 }} />}
            {draft.pattern === 'image' && look.hasBackground && <div className="brand-backdrop image" aria-hidden style={{ position: 'absolute', left: 0, height: '100%', opacity: draft.patternStrength / 100, backgroundImage: `url("/v1/companies/${companyId}/background?v=${encodeURIComponent(look.backgroundVersion ?? '')}")` }} />}
            <div className="row" style={{ position: 'relative' }}>
              <div style={{ width: 34, height: 34, borderRadius: 9, overflow: 'hidden', flex: 'none' }}>{logo}</div>
              <div style={{ flex: 1 }}><div className="small" style={{ color: '#6b6e76' }}>Thursday, 26 November</div><div style={{ fontSize: 24, lineHeight: '30px', fontWeight: 600, letterSpacing: '-0.02em', color: draft.inkColor }}>Good morning.</div></div>
              <span style={{ fontWeight: 600, fontSize: 13, padding: '8px 16px', borderRadius: 999, background: 'var(--action)', color: '#fff' }}>New invoice</span>
            </div>
            <div className="row" style={{ position: 'relative', marginTop: 16, alignItems: 'stretch' }}>
              <div style={{ flex: 1, background: '#fff', borderRadius: 14, padding: '12px 14px', fontSize: 13 }}><b>2 invoices overdue</b><div style={{ color: '#6b6e76' }}>KES&nbsp;96,000</div><span style={{ display: 'inline-block', marginTop: 6, color: 'var(--action)', fontWeight: 600 }}>See invoices</span></div>
              <div style={{ flex: 1, background: '#fff', borderRadius: 14, padding: '12px 14px', fontSize: 13 }}><b>Money coming in</b><div className="figure" style={{ color: '#6b6e76' }}>KES&nbsp;412,000</div><div style={{ marginTop: 8, height: 6, borderRadius: 999, background: 'linear-gradient(90deg, #b42318 0 23%, transparent 23% 24%, var(--action) 24% 56%, transparent 56% 57%, color-mix(in srgb, var(--action) 35%, #fff) 57%)' }} /></div>
            </div>
          </section>
          <div className="grid-12" style={{ gap: 18 }}>
            <section aria-label="Invoice preview" style={{ gridColumn: 'span 7', minWidth: 0, background: '#fff', borderRadius: 16, overflow: 'hidden', boxShadow: 'var(--card-shadow)', display: 'flex', flexDirection: 'column', fontSize: 11, lineHeight: '16px', color: draft.inkColor }}>
              <div style={{ height: 6, background: draft.primaryColor }} />
              <div className="row" style={{ padding: '20px 22px 0', alignItems: 'flex-start' }}>
                <div style={{ width: 40, height: 40, borderRadius: 8, overflow: 'hidden', flex: 'none' }}>{logo}</div>
                <div style={{ flex: 1 }}><b style={{ fontSize: 13 }}>{companyName}</b><div style={{ color: '#6b6e76' }}>Nairobi, Kenya</div></div>
                <div style={{ textAlign: 'right' }}><div style={{ fontSize: 18, lineHeight: '22px', fontWeight: 600 }}>Invoice</div><div className="figure" style={{ color: '#6b6e76' }}>INV-2026-0021</div></div>
              </div>
              <div className="stack" style={{ padding: '16px 22px', gap: 6 }}>
                <div className="row-between" style={{ color: '#6b6e76', borderBottom: '1px solid #eeece7', paddingBottom: 6 }}><span>Description</span><span>Amount, KES</span></div>
                <div className="row-between"><span>Website redesign, milestone 2</span><span className="figure">20,000.00</span></div>
                <div className="row-between"><span>Managed hosting, November</span><span className="figure">10,000.00</span></div>
                {vatRegistered && <div className="row-between" style={{ color: '#6b6e76' }}><span>VAT 16%</span><span className="figure">4,800.00</span></div>}
                <div className="row-between" style={{ fontWeight: 600, fontSize: 13, borderTop: `1px solid ${draft.inkColor}`, paddingTop: 6 }}><span>Total due</span><span className="figure">KES&nbsp;{vatRegistered ? '34,800.00' : '30,000.00'}</span></div>
              </div>
              <div className="row" style={{ marginTop: 'auto', padding: '10px 22px', background: `color-mix(in srgb, ${draft.neutralColor} 30%, #fff)`, color: '#4a4d55', gap: 8 }}>
                <span style={{ width: 8, height: 8, borderRadius: 2, background: draft.primaryColor }} />
                <span>{draft.documentFooter || `${companyName} · Nairobi, Kenya`}</span>
              </div>
            </section>
            <section aria-label="Sign-in preview" style={{ gridColumn: 'span 5', minWidth: 0, borderRadius: 16, overflow: 'hidden', background: draft.inkColor, color: '#fff', position: 'relative', minHeight: 300, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: 22 }}>
              {draft.pattern === 'dots' && <div aria-hidden style={{ position: 'absolute', inset: 0, backgroundImage: `radial-gradient(circle, ${dotsColor} var(--dot-r), transparent var(--dot-fade))`, backgroundSize: 'var(--dot-gap) var(--dot-gap)', opacity: 0.45, WebkitMaskImage: 'linear-gradient(160deg, #000, transparent 65%)', maskImage: 'linear-gradient(160deg, #000, transparent 65%)' }} />}
              <div style={{ position: 'relative', width: 48, height: 48, borderRadius: 12, overflow: 'hidden' }}>{logo}</div>
              <div style={{ position: 'relative' }}>
                <div style={{ fontSize: 20, lineHeight: '26px', fontWeight: 600 }}>Sign in to {companyName.replace(/ (Ltd|Limited)\.?$/i, '')}</div>
                <div className="small" style={{ color: 'rgba(255,255,255,.66)', marginTop: 4 }}>Powered by Axyon</div>
                <div style={{ marginTop: 14, height: 36, borderRadius: 10, background: 'rgba(255,255,255,.1)', border: '1px solid rgba(255,255,255,.18)' }} />
                <div style={{ marginTop: 8, height: 36, borderRadius: 10, background: readableShade(draft.secondaryColor) }} />
              </div>
            </section>
          </div>
          <p className="small muted">Paid, due soon and overdue keep the same colours for every company, so they always mean the same thing. The branded sign-in page goes live with your company’s own Axyon address, such as axyon.radd.co.ke.</p>
        </div>
      </div>

      {/* At the end of the form; while there are changes it stays at the bottom of the window. */}
      {admin && (
        <div className="look-savebar" data-dirty={dirty ? 'true' : 'false'} role="group" aria-label="Save the look">
          <span className="look-savebar-note" role="status" aria-live="polite" data-tone={saveNote?.tone}>
            {saveNote ? saveNote.text : dirty ? 'You have changes that are not saved yet.' : 'Everything here is saved.'}
          </span>
          {dirty && <button type="button" className="btn btn-ghost" disabled={saving} onClick={undo}>Undo changes</button>}
          <button type="button" className="btn btn-primary" disabled={!dirty || saving} onClick={save}>{saving ? 'Saving…' : dirty ? 'Save look' : 'Saved'}</button>
        </div>
      )}
    </main>
  );
}

/**
 * Redraw a picture as a JPEG no wider than 2000 pixels and under 2 MB. Redrawing drops metadata
 * (location, camera) and anything hidden in the file, so only plain pixels reach the server.
 */
async function toBackgroundJpeg(f: File): Promise<string> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(f);
  } catch {
    throw new Error('That picture could not be read. Try a JPEG or PNG.');
  }
  if (bmp.width < 400 || bmp.height < 200) throw new Error('That picture is too small. Use one at least 1200 pixels across.');
  let width = Math.min(2000, bmp.width);
  for (let attempt = 0; attempt < 6; attempt++) {
    const height = Math.round((bmp.height * width) / bmp.width);
    if (height > 4000) {
      width = Math.floor((4000 * bmp.width) / bmp.height);
      continue;
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bmp, 0, 0, width, height);
    const url = canvas.toDataURL('image/jpeg', attempt < 2 ? 0.82 : 0.72);
    if (url.length * 0.75 < 1.9 * 1024 * 1024) return url;
    width = Math.max(400, Math.round(width * 0.8));
  }
  throw new Error('That picture is too detailed to make small enough. Try another one.');
}
