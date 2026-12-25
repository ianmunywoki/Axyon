import type { Sql } from '../db.js';
import { badRequest, forbidden } from '../errors.js';
import { imageSize } from './brand.js';
import { assertCan, assertCanBrand, type Actor } from './permissions.js';

// ------------------------------------------------------------------ colour

const HEX = /^#[0-9A-F]{6}$/;

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}

/** WCAG contrast of a colour against white. */
export function contrastOnWhite(hex: string): number {
  return 1.05 / (luminance(hex) + 0.05);
}

/** The colour itself if text in it is readable on white (4.5:1), else the nearest deeper shade that is. */
export function readableShade(hex: string): string {
  let [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
  let out = hex;
  for (let i = 0; i < 40 && contrastOnWhite(out) < 4.5; i++) {
    r = Math.round(r * 0.92);
    g = Math.round(g * 0.92);
    b = Math.round(b * 0.92);
    out = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`.toUpperCase();
  }
  return out;
}

// -------------------------------------------------------------------- look

export interface Look {
  primaryColor: string;
  secondaryColor: string;
  inkColor: string;
  neutralColor: string;
  actionSource: 'primary' | 'secondary' | 'ink';
  /** Worked out: the colour buttons and links actually use. */
  actionColor: string;
  warmth: number;
  /** A background behind every page: none, the brand dots, or the company's own image. */
  pattern: 'none' | 'dots' | 'image';
  /** How strongly the pattern or image shows, 5 to 60. */
  patternStrength: number;
  /** The dots in Axyon's own blue (the default), or in the company's primary colour. */
  patternTone: 'axyon' | 'brand';
  /** How big the dots are, and how far apart. Medium and normal are the look Axyon started with. */
  patternDotSize: (typeof DOT_SIZES)[number];
  patternSpacing: (typeof DOT_SPACINGS)[number];
  hasBackground: boolean;
  backgroundVersion: string | null;
  documentFooter: string | null;
  /** Documents use Axyon's built-in design (logo and colours) or the company's uploaded letterhead. */
  documentStyle: 'axyon' | 'letterhead';
  hasLogo: boolean;
  logoVersion: string | null;
}

export const DOT_SIZES = ['small', 'medium', 'large'] as const;
export const DOT_SPACINGS = ['tight', 'normal', 'airy'] as const;

const DEFAULT_LOOK = {
  primary_color: '#2D4BD8',
  secondary_color: '#2D4BD8',
  ink_color: '#0A0A0C',
  neutral_color: '#E7E3DA',
  action_source: 'secondary',
  warmth: 30,
  // Axyon's dots, in Axyon's blue, until a company picks its own background (Ian, 17 Dec 2026).
  pattern: 'dots',
  pattern_strength: 22,
  pattern_tone: 'axyon',
  pattern_dot_size: 'medium',
  pattern_spacing: 'normal',
  has_background: false,
  background_version: null,
  document_footer: null,
  document_style: 'axyon',
  has_logo: false,
  logo_version: null,
};

type LookRow = typeof DEFAULT_LOOK & {
  action_source: Look['actionSource'];
  pattern: Look['pattern'];
  pattern_tone: Look['patternTone'];
  pattern_dot_size: Look['patternDotSize'];
  pattern_spacing: Look['patternSpacing'];
  document_footer: string | null;
  document_style: Look['documentStyle'];
  logo_version: string | null;
  background_version: string | null;
};

function toLook(r: LookRow): Look {
  const source = r.action_source === 'primary' ? r.primary_color : r.action_source === 'ink' ? r.ink_color : r.secondary_color;
  return {
    primaryColor: r.primary_color,
    secondaryColor: r.secondary_color,
    inkColor: r.ink_color,
    neutralColor: r.neutral_color,
    actionSource: r.action_source,
    actionColor: readableShade(source),
    warmth: r.warmth,
    pattern: r.pattern,
    patternStrength: r.pattern_strength,
    patternTone: r.pattern_tone,
    patternDotSize: r.pattern_dot_size,
    patternSpacing: r.pattern_spacing,
    hasBackground: r.has_background,
    backgroundVersion: r.background_version,
    documentFooter: r.document_footer,
    documentStyle: r.document_style,
    hasLogo: r.has_logo,
    logoVersion: r.logo_version,
  };
}

/** Every member can read the look: the app needs it to draw itself in the company's brand. */
export async function getLook(sql: Sql): Promise<Look> {
  const { rows } = await sql.query<LookRow>(
    `select primary_color, secondary_color, ink_color, neutral_color, action_source, warmth, pattern, pattern_strength, pattern_tone, pattern_dot_size, pattern_spacing, document_footer,
            document_style, logo is not null as has_logo, extract(epoch from logo_updated_at)::bigint::text as logo_version,
            background is not null as has_background, extract(epoch from background_updated_at)::bigint::text as background_version
       from company_branding`,
  );
  return toLook((rows[0] as LookRow | undefined) ?? (DEFAULT_LOOK as LookRow));
}

/** The colours a company's documents carry before it has saved a look of its own: the same ones it sees itself. */
export const defaultDocumentLook = () => {
  const { primaryColor, secondaryColor, inkColor, neutralColor, actionSource, warmth, documentFooter, hasLogo } = toLook(DEFAULT_LOOK as LookRow);
  return { primaryColor, secondaryColor, inkColor, neutralColor, actionSource, warmth, documentFooter, hasLogo: Boolean(hasLogo) };
};

export interface LookInput {
  primaryColor?: string;
  secondaryColor?: string;
  inkColor?: string;
  neutralColor?: string;
  actionSource?: string;
  warmth?: number;
  pattern?: string;
  patternStrength?: number;
  patternTone?: string;
  patternDotSize?: string;
  patternSpacing?: string;
  documentFooter?: string | null;
  documentStyle?: string;
}

export async function updateLook(sql: Sql, actor: Actor, input: LookInput): Promise<Look> {
  assertCanBrand(actor);
  const current = await getLook(sql);
  const color = (v: unknown, fallback: string, label: string) => {
    if (v === undefined) return fallback;
    const s = String(v).trim().toUpperCase();
    if (!HEX.test(s)) throw badRequest('INVALID_COLOR', `${label} must be a colour like #26399B`);
    return s;
  };
  const next = {
    primary: color(input.primaryColor, current.primaryColor, 'Primary colour'),
    secondary: color(input.secondaryColor, current.secondaryColor, 'Secondary colour'),
    ink: color(input.inkColor, current.inkColor, 'Ink colour'),
    neutral: color(input.neutralColor, current.neutralColor, 'Neutral colour'),
    source: input.actionSource ?? current.actionSource,
    warmth: input.warmth ?? current.warmth,
    pattern: input.pattern ?? current.pattern,
    strength: input.patternStrength ?? current.patternStrength,
    tone: input.patternTone ?? current.patternTone,
    dotSize: input.patternDotSize ?? current.patternDotSize,
    spacing: input.patternSpacing ?? current.patternSpacing,
    footer: input.documentFooter === undefined ? current.documentFooter : input.documentFooter ? String(input.documentFooter).trim() : null,
    style: input.documentStyle ?? current.documentStyle,
  };
  if (!['axyon', 'letterhead'].includes(next.style)) throw badRequest('INVALID_DOCUMENT_STYLE', 'Documents use the Axyon design or your letterhead');
  if (next.style === 'letterhead') {
    const { rows } = await sql.query(`select 1 from letterheads where active`);
    if (rows.length === 0) throw badRequest('NO_LETTERHEAD', 'Upload a letterhead first');
  }
  if (!['primary', 'secondary', 'ink'].includes(next.source)) throw badRequest('INVALID_ACTION_SOURCE', 'Buttons can use the primary, secondary or ink colour');
  if (!Number.isInteger(next.warmth) || next.warmth < 0 || next.warmth > 100) throw badRequest('INVALID_WARMTH', 'Warmth goes from 0 to 100');
  if (!['none', 'dots', 'image'].includes(next.pattern)) throw badRequest('INVALID_PATTERN', 'The background is none, dots or your image');
  if (next.pattern === 'image' && !current.hasBackground) throw badRequest('NO_BACKGROUND', 'Upload a background image first');
  if (!Number.isInteger(next.strength) || next.strength < 5 || next.strength > 60) throw badRequest('INVALID_STRENGTH', 'Strength goes from 5 to 60');
  if (!['axyon', 'brand'].includes(next.tone)) throw badRequest('INVALID_PATTERN_TONE', 'The dots are in Axyon’s blue or your primary colour');
  if (!(DOT_SIZES as readonly unknown[]).includes(next.dotSize)) throw badRequest('INVALID_DOT_SIZE', 'The dots are small, medium or large');
  if (!(DOT_SPACINGS as readonly unknown[]).includes(next.spacing)) throw badRequest('INVALID_DOT_SPACING', 'The dots are tight, normal or airy');
  if (next.footer && next.footer.length > 200) throw badRequest('INVALID_FOOTER', 'Keep the footer under 200 characters');

  await sql.query(
    `insert into company_branding (company_id, primary_color, secondary_color, ink_color, neutral_color, action_source, warmth, pattern, document_footer, document_style, pattern_strength, pattern_tone, pattern_dot_size, pattern_spacing, updated_at, updated_by)
     values ($1::uuid, $2, $3, $4, $5, $6, $7::int, $8, $9, $11, $12::int, $13, $14, $15, now(), $10::uuid)
     on conflict (company_id) do update set primary_color = excluded.primary_color, secondary_color = excluded.secondary_color,
       ink_color = excluded.ink_color, neutral_color = excluded.neutral_color, action_source = excluded.action_source,
       warmth = excluded.warmth, pattern = excluded.pattern, document_footer = excluded.document_footer, pattern_strength = excluded.pattern_strength,
       pattern_tone = excluded.pattern_tone, pattern_dot_size = excluded.pattern_dot_size, pattern_spacing = excluded.pattern_spacing, document_style = excluded.document_style, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    [actor.companyId, next.primary, next.secondary, next.ink, next.neutral, next.source, next.warmth, next.pattern, next.footer, actor.userId, next.style, next.strength, next.tone, next.dotSize, next.spacing],
  );
  await audit(sql, actor, 'company.look_updated', {
    primary: next.primary, secondary: next.secondary, action: next.source, documents: next.style,
    background: next.pattern, dots: { tone: next.tone, size: next.dotSize, spacing: next.spacing },
  });
  return getLook(sql);
}

// -------------------------------------------------------------------- logo

const MAX_LOGO = 512 * 1024;

/** Identify an image by its first bytes, never by what the browser claims. */
export function sniffImage(buf: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

export async function setLogo(sql: Sql, actor: Actor, dataUrl: unknown): Promise<Look> {
  assertCanBrand(actor);
  const m = /^data:([a-z/+.-]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl ?? ''));
  if (!m) throw badRequest('INVALID_LOGO', 'Upload a PNG, JPEG or WebP image');
  // Refuse oversize input before decoding it.
  if (m[2]!.length > Math.ceil((MAX_LOGO * 4) / 3) + 4) throw badRequest('LOGO_TOO_LARGE', 'Keep the logo under 512 KB. A square PNG of 512 × 512 pixels is plenty.');
  const buf = Buffer.from(m[2]!, 'base64');
  if (buf.length > MAX_LOGO) throw badRequest('LOGO_TOO_LARGE', 'Keep the logo under 512 KB. A square PNG of 512 × 512 pixels is plenty.');
  const type = sniffImage(buf);
  if (!type) throw badRequest('INVALID_LOGO', 'Upload a PNG, JPEG or WebP image. SVG is not accepted for security reasons.');
  await sql.query(
    `insert into company_branding (company_id, logo, logo_type, logo_updated_at, updated_at, updated_by)
     values ($1::uuid, decode($2, 'base64'), $3, now(), now(), $4::uuid)
     on conflict (company_id) do update set logo = excluded.logo, logo_type = excluded.logo_type,
       logo_updated_at = excluded.logo_updated_at, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    [actor.companyId, buf.toString('base64'), type, actor.userId],
  );
  await audit(sql, actor, 'company.logo_updated', { type, bytes: buf.length });
  return getLook(sql);
}

export async function removeLogo(sql: Sql, actor: Actor): Promise<Look> {
  assertCanBrand(actor);
  await sql.query(`update company_branding set logo = null, logo_type = null, logo_updated_at = now(), updated_at = now(), updated_by = $1::uuid`, [actor.userId]);
  await audit(sql, actor, 'company.logo_removed', {});
  return getLook(sql);
}

export async function getLogo(sql: Sql): Promise<{ type: string; data: Buffer } | null> {
  const { rows } = await sql.query<{ logo_type: string; b64: string }>(`select logo_type, encode(logo, 'base64') as b64 from company_branding where logo is not null`);
  return rows[0] ? { type: rows[0].logo_type, data: Buffer.from(rows[0].b64, 'base64') } : null;
}

// ----------------------------------------------------------------- details

export interface CompanyDetails {
  legalName: string;
  tradingName: string | null;
  kraPin: string | null;
  vatRegistered: boolean;
  address: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  /** How clients pay: printed on every invoice. */
  paymentInstructions: string | null;
  reportingFramework: string;
  baseCurrency: string;
}

export async function getDetails(sql: Sql): Promise<CompanyDetails> {
  const { rows } = await sql.query<Record<string, unknown>>(
    `select legal_name, trading_name, kra_pin, vat_registered, address, phone, email, website, payment_instructions, reporting_framework, base_currency from companies`,
  );
  const r = rows[0]!;
  return {
    legalName: r.legal_name as string,
    tradingName: (r.trading_name as string) ?? null,
    kraPin: (r.kra_pin as string) ?? null,
    vatRegistered: Boolean(r.vat_registered),
    address: (r.address as string) ?? null,
    phone: (r.phone as string) ?? null,
    email: (r.email as string) ?? null,
    website: (r.website as string) ?? null,
    paymentInstructions: (r.payment_instructions as string) ?? null,
    reportingFramework: r.reporting_framework as string,
    baseCurrency: r.base_currency as string,
  };
}

export async function updateDetails(sql: Sql, actor: Actor, input: Partial<CompanyDetails>): Promise<CompanyDetails> {
  assertCan(actor, 'settings', 'edit');
  const cur = await getDetails(sql);
  const text = (v: unknown, fallback: string | null, max: number, label: string): string | null => {
    if (v === undefined) return fallback;
    if (v === null || String(v).trim() === '') return null;
    const s = String(v).trim();
    if (s.length > max) throw badRequest('INVALID_DETAILS', `${label} is too long`);
    return s;
  };
  const legalName = text(input.legalName, cur.legalName, 200, 'Legal name');
  if (!legalName) throw badRequest('INVALID_DETAILS', 'Enter the legal name');
  const kraPin = text(input.kraPin, cur.kraPin, 11, 'KRA PIN')?.toUpperCase() ?? null;
  if (kraPin && !/^[AP][0-9]{9}[A-Z]$/.test(kraPin)) throw badRequest('INVALID_KRA_PIN', 'A KRA PIN looks like P051234567A');
  const email = text(input.email, cur.email, 200, 'Email');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('INVALID_EMAIL', 'Enter a valid email address');
  if (input.vatRegistered !== undefined && typeof input.vatRegistered !== 'boolean') throw badRequest('INVALID_DETAILS', 'VAT registered must be true or false');
  const vatRegistered = input.vatRegistered ?? cur.vatRegistered;
  // Where clients send money is the most sensitive line on an invoice: only the owner can change it.
  const paymentInstructions = text(input.paymentInstructions, cur.paymentInstructions, 500, 'How clients pay');
  if (paymentInstructions !== cur.paymentInstructions && !actor.isOwner) {
    throw forbidden('Only the company owner can change how clients pay you.');
  }
  await sql.query(
    `update companies set legal_name = $1, trading_name = $2, kra_pin = $3, vat_registered = $4, address = $5, phone = $6, email = $7, website = $8,
            payment_instructions = $10
      where id = $9::uuid`,
    [legalName, text(input.tradingName, cur.tradingName, 200, 'Trading name'), kraPin, vatRegistered, text(input.address, cur.address, 300, 'Address'),
      text(input.phone, cur.phone, 40, 'Phone'), email, text(input.website, cur.website, 200, 'Website'), actor.companyId,
      paymentInstructions],
  );
  const next = await getDetails(sql);
  const changes = Object.fromEntries(
    (Object.keys(next) as (keyof CompanyDetails)[]).filter((k) => next[k] !== cur[k]).map((k) => [k, { from: cur[k], to: next[k] }]),
  );
  await audit(sql, actor, 'company.details_updated', { changes });
  return next;
}

async function audit(sql: Sql, actor: Actor, action: string, detail: Record<string, unknown>) {
  await sql.query(
    `insert into audit_log (company_id, actor_id, action, target_type, target_id, detail) values ($1::uuid, $2::uuid, $3, 'company', $1::text, $4::jsonb)`,
    [actor.companyId, actor.userId, action, JSON.stringify(detail)],
  );
}


// ---------------------------------------------------------- background

const MAX_BACKGROUND = 2 * 1024 * 1024;

/**
 * The company's own background image, shown faintly behind every page. The browser re-draws it as a
 * JPEG first (dropping metadata). Here only the JPEG start, frame header and end are checked; it is
 * always served as image/jpeg with nosniff, so other bytes inside can't run. Server re-encoding is planned.
 */
export async function setBackground(sql: Sql, actor: Actor, dataUrl: unknown): Promise<Look> {
  assertCanBrand(actor);
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl ?? ''));
  if (!m) throw badRequest('INVALID_BACKGROUND', 'Upload a JPEG, PNG or WebP image');
  if (m[1]!.length > Math.ceil((MAX_BACKGROUND * 4) / 3) + 4) throw badRequest('BACKGROUND_TOO_LARGE', 'Keep the background under 2 MB');
  const buf = Buffer.from(m[1]!, 'base64');
  if (buf.length > MAX_BACKGROUND || sniffImage(buf) !== 'image/jpeg' || buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) {
    throw badRequest('INVALID_BACKGROUND', 'Upload a JPEG, PNG or WebP image');
  }
  const size = imageSize(buf, 'image/jpeg');
  if (!size || size.width < 400 || size.width > 4000 || size.height < 200 || size.height > 4000) {
    throw badRequest('INVALID_BACKGROUND', 'The background should be between 400 and 4,000 pixels wide');
  }
  await sql.query(
    `insert into company_branding (company_id, background, background_type, background_updated_at, pattern, updated_at, updated_by)
     values ($1::uuid, $2::bytea, 'image/jpeg', now(), 'image', now(), $3::uuid)
     on conflict (company_id) do update set background = excluded.background, background_type = excluded.background_type,
       background_updated_at = now(), pattern = 'image', updated_at = now(), updated_by = excluded.updated_by`,
    [actor.companyId, buf, actor.userId],
  );
  await audit(sql, actor, 'company.background_updated', { bytes: buf.length, width: size.width, height: size.height });
  return getLook(sql);
}

export async function removeBackground(sql: Sql, actor: Actor): Promise<Look> {
  assertCanBrand(actor);
  await sql.query(
    `update company_branding set background = null, background_type = null, background_updated_at = now(),
            pattern = case when pattern = 'image' then 'none' else pattern end, updated_at = now(), updated_by = $1::uuid`,
    [actor.userId],
  );
  await audit(sql, actor, 'company.background_removed', {});
  return getLook(sql);
}

export async function getBackground(sql: Sql): Promise<{ type: string; data: Buffer } | null> {
  const { rows } = await sql.query<{ type: string; b64: string }>(
    `select background_type as type, encode(background, 'base64') as b64 from company_branding where background is not null`,
  );
  return rows[0] ? { type: rows[0].type, data: Buffer.from(rows[0].b64, 'base64') } : null;
}
