import { createHash } from 'node:crypto';
import type { Sql } from '../db.js';
import type { Deps } from '../deps.js';
import { badRequest, forbidden, notFound } from '../errors.js';
import { audit, lockCompany } from './books.js';
import { assertCanBrand, type Actor } from './permissions.js';
import { sniffImage } from './settings.js';
import { isUuid, optionalText } from './validate.js';

// ------------------------------------------------------------ brand control

/** Who looks after the brand: the owner, and the one person they appoint. */
export async function getBrandControl(sql: Sql, actor: Actor) {
  const { rows } = await sql.query<{ owner_id: string | null; owner_name: string | null; manager_id: string | null; manager_name: string | null }>(
    `select c.owner_user_id as owner_id, o.display_name as owner_name, c.brand_manager_id as manager_id, m.display_name as manager_name
       from companies c
       left join users o on o.id = c.owner_user_id
       left join users m on m.id = c.brand_manager_id`,
  );
  const r = rows[0]!;
  // Everyone may see who looks after the brand; only the owner needs their user IDs (to change it).
  const person = (id: string | null, name: string | null) => (id ? { ...(actor.isOwner ? { id } : {}), name } : null);
  return {
    owner: person(r.owner_id, r.owner_name),
    brandManager: person(r.manager_id, r.manager_name),
    canBrand: actor.canBrand,
    isOwner: actor.isOwner,
  };
}

/** The company's people, for the owner to choose a brand manager from. */
export async function listMembers(sql: Sql, actor: Actor) {
  if (!actor.isOwner && !actor.can('users', 'view')) throw forbidden('Your role does not allow you to see the team. Ask your company admin.');
  const { rows } = await sql.query<{ id: string; name: string; email: string; role: string; status: string }>(
    `select u.id, u.display_name as name, u.email, r.name as role, m.status
       from memberships m join users u on u.id = m.user_id join roles r on r.id = m.role_id
      where m.status = 'active' and not u.is_agent
      order by u.display_name`,
  );
  return rows;
}

export async function setBrandManager(sql: Sql, actor: Actor, userId: unknown) {
  if (!actor.isOwner) throw forbidden('Only the company owner can appoint the brand manager.');
  let id: string | null = null;
  if (userId !== null && userId !== undefined && userId !== '') {
    if (!isUuid(userId)) throw badRequest('INVALID_USER', 'Choose someone from your team');
    if (userId === actor.userId) throw badRequest('INVALID_USER', 'As the owner you can already change the brand. Choose someone else, or nobody.');
    const { rows } = await sql.query(
      `select 1 from memberships m join users u on u.id = m.user_id where m.user_id = $1::uuid and m.status = 'active' and not u.is_agent`,
      [userId],
    );
    if (!rows[0]) throw badRequest('INVALID_USER', 'Choose someone from your team');
    id = userId;
  }
  await sql.query(`update companies set brand_manager_id = $1::uuid where id = $2::uuid`, [id, actor.companyId]);
  await audit(sql, actor, id ? 'brand.manager_appointed' : 'brand.manager_removed', 'company', actor.companyId, { userId: id });
  return getBrandControl(sql, actor);
}

// ---------------------------------------------------------------- letterhead

export interface Margins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface LetterheadInput {
  /** The first page: a data URL of a PNG or JPEG at A4 proportions. Leave out to keep the current one. */
  first?: string;
  /** Pages 2 onwards. Leave out to keep the current one; null removes it (pages 2+ then use the first page). */
  next?: string | null;
  /** Writing area in millimetres from each edge, for the first page and for later pages. */
  margins: { first: Margins; next?: Margins };
  /** The uploaded file's name, shown in settings. */
  sourceName?: string | null;
}

const MAX_IMAGE = 4 * 1024 * 1024;
/** 3,600 px wide is A4 at about 435 dpi: plenty for print, and keeps decoding cheap in every browser. */
const MAX_WIDTH = 3600;
const A4_RATIO = 297 / 210;
export const DEFAULT_MARGINS = { first: { top: 45, right: 18, bottom: 30, left: 18 }, next: { top: 30, right: 18, bottom: 25, left: 18 } };

/** Width and height from the image header. PNG: IHDR. JPEG: the first start-of-frame marker. */
export function imageSize(buf: Buffer, type: 'image/png' | 'image/jpeg'): { width: number; height: number } | null {
  if (type === 'image/png') {
    if (buf.length < 24 || buf.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1]!;
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

/** The file really ends where an image ends: no script or second file hidden after it. */
function endsCleanly(buf: Buffer, type: 'image/png' | 'image/jpeg'): boolean {
  if (type === 'image/png') return buf.length > 12 && buf.subarray(buf.length - 8, buf.length - 4).toString('ascii') === 'IEND';
  return buf.length > 4 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;
}

function decodePage(dataUrl: unknown, label: string): { buf: Buffer; type: 'image/png' | 'image/jpeg' } {
  const m = /^data:([a-z/+.-]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl ?? ''));
  if (!m) throw badRequest('INVALID_LETTERHEAD', `${label}: upload a PDF, PNG or JPEG`);
  // Refuse oversize input before decoding it.
  if (m[2]!.length > Math.ceil((MAX_IMAGE * 4) / 3) + 4) throw badRequest('LETTERHEAD_TOO_LARGE', `${label} is over 4 MB. Export it at 150 dpi, or as a JPEG.`);
  const buf = Buffer.from(m[2]!, 'base64');
  if (buf.length > MAX_IMAGE) throw badRequest('LETTERHEAD_TOO_LARGE', `${label} is over 4 MB. Export it at 150 dpi, or as a JPEG.`);
  const type = sniffImage(buf);
  if ((type !== 'image/png' && type !== 'image/jpeg') || !endsCleanly(buf, type)) throw badRequest('INVALID_LETTERHEAD', `${label}: upload a PDF, PNG or JPEG`);
  const size = imageSize(buf, type);
  if (!size || size.width < 600 || size.width > MAX_WIDTH) throw badRequest('INVALID_LETTERHEAD', `${label} must be between 600 and ${MAX_WIDTH.toLocaleString('en-KE')} pixels wide`);
  const ratio = size.height / size.width;
  if (Math.abs(ratio - A4_RATIO) / A4_RATIO > 0.03) {
    throw badRequest('NOT_A4', `${label} is not A4 in shape (${size.width} × ${size.height} pixels). Use your A4 letterhead in portrait.`);
  }
  return { buf, type };
}

function cleanMargins(m: unknown, label: string): Margins {
  const v = (m ?? {}) as Record<string, unknown>;
  const out = {} as Margins;
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const n = v[side];
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 150) throw badRequest('INVALID_MARGINS', `${label}: each margin is between 0 and 150 mm`);
    out[side] = Math.round(n);
  }
  if (out.top + out.bottom > 297 - 120) throw badRequest('INVALID_MARGINS', `${label}: leave at least 120 mm of height to write in`);
  if (out.left + out.right > 210 - 120) throw badRequest('INVALID_MARGINS', `${label}: leave at least 120 mm of width to write in`);
  return out;
}

type LetterheadRow = { id: string; version: number; source_name: string | null; margins: { first: Margins; next: Margins }; has_next: boolean; active: boolean; created_at: string; created_by: string };

export async function getLetterhead(sql: Sql) {
  const { rows } = await sql.query<LetterheadRow>(
    `select l.id, l.version, l.source_name, l.margins, l.next_hash is not null as has_next, l.active, l.created_at::text as created_at, u.display_name as created_by
       from letterheads l join users u on u.id = l.created_by
      order by l.version desc limit 20`,
  );
  const shape = (r: LetterheadRow) => ({ id: r.id, version: r.version, sourceName: r.source_name, margins: r.margins, hasNext: r.has_next, createdAt: r.created_at, createdBy: r.created_by });
  const active = rows.find((r) => r.active);
  return { active: active ? shape(active) : null, history: rows.map(shape) };
}

/** Store an image once per company, by its SHA-256. Returns the hash. */
async function storeImage(sql: Sql, companyId: string, img: { buf: Buffer; type: string }): Promise<Buffer> {
  const hash = createHash('sha256').update(img.buf).digest();
  await sql.query(
    `insert into letterhead_images (company_id, sha256, image, type) values ($1::uuid, $2::bytea, $3::bytea, $4) on conflict do nothing`,
    [companyId, hash, img.buf, img.type],
  );
  return hash;
}

/** Save a new letterhead version. Changing only the writing area also makes a new version, so issued invoices never move. */
export async function saveLetterhead(sql: Sql, deps: Deps, actor: Actor, input: LetterheadInput) {
  assertCanBrand(actor);
  const margins = { first: cleanMargins(input?.margins?.first, 'First page'), next: cleanMargins(input?.margins?.next ?? input?.margins?.first, 'Later pages') };
  // Check the files before taking the company lock.
  const first = input.first === undefined ? null : decodePage(input.first, 'The letterhead');
  const next = input.next === undefined || input.next === null ? null : decodePage(input.next, 'The later-pages letterhead');
  const sourceName = optionalText(input.sourceName, 200, 'File name');

  await lockCompany(sql, actor.companyId);
  const { rows: cur } = await sql.query<{ id: string; first_hash: Buffer; next_hash: Buffer | null; source_name: string | null }>(
    `select id, first_hash, next_hash, source_name from letterheads where active`,
  );
  const current = cur[0];
  if (!first && !current) throw badRequest('INVALID_LETTERHEAD', 'Upload your letterhead');
  const { rows: v } = await sql.query<{ next: number }>(`select (coalesce(max(version), 0) + 1)::int as next from letterheads`);
  const version = v[0]!.next;
  if (version > 500) throw badRequest('TOO_MANY_VERSIONS', 'This company has saved 500 letterhead versions. Contact support.');

  const firstHash = first ? await storeImage(sql, actor.companyId, first) : current!.first_hash;
  const nextHash = input.next === undefined ? current?.next_hash ?? null : next ? await storeImage(sql, actor.companyId, next) : null;
  const id = deps.newId();
  if (current) await sql.query(`update letterheads set active = false where id = $1::uuid`, [current.id]);
  await sql.query(
    `insert into letterheads (id, company_id, version, first_hash, next_hash, source_name, margins, created_by)
     values ($1::uuid, $2::uuid, $3::int, $4::bytea, $5::bytea, $6, $7::jsonb, $8::uuid)`,
    [id, actor.companyId, version, firstHash, nextHash, sourceName ?? current?.source_name ?? null, JSON.stringify(margins), actor.userId],
  );
  if (first) {
    // A newly uploaded letterhead is used straight away; the company can switch back in settings.
    await sql.query(
      `insert into company_branding (company_id, document_style, updated_at, updated_by) values ($1::uuid, 'letterhead', now(), $2::uuid)
       on conflict (company_id) do update set document_style = 'letterhead', updated_at = now(), updated_by = excluded.updated_by`,
      [actor.companyId, actor.userId],
    );
  }
  await audit(sql, actor, 'brand.letterhead_saved', 'letterhead', id, { version, newImage: Boolean(first), margins });
  return getLetterhead(sql);
}

/** Stop using the letterhead: documents go back to the Axyon design. Old versions stay for issued invoices. */
export async function removeLetterhead(sql: Sql, actor: Actor) {
  assertCanBrand(actor);
  await lockCompany(sql, actor.companyId);
  await sql.query(`update letterheads set active = false where active`);
  await sql.query(`update company_branding set document_style = 'axyon', updated_at = now(), updated_by = $1::uuid`, [actor.userId]);
  await audit(sql, actor, 'brand.letterhead_removed', 'company', actor.companyId, {});
  return getLetterhead(sql);
}

export async function letterheadImage(sql: Sql, id: string, page: string): Promise<{ type: string; data: Buffer }> {
  if (!isUuid(id) || !['first', 'next'].includes(page)) throw notFound('Letterhead');
  const { rows } = await sql.query<{ type: string; b64: string }>(
    `select i.type, encode(i.image, 'base64') as b64
       from letterheads l
       join letterhead_images i on i.company_id = l.company_id
        and i.sha256 = case when $2 = 'next' then coalesce(l.next_hash, l.first_hash) else l.first_hash end
      where l.id = $1::uuid`,
    [id, page],
  );
  if (!rows[0]) throw notFound('Letterhead');
  return { type: rows[0].type, data: Buffer.from(rows[0].b64, 'base64') };
}
