import { deflateSync, crc32 } from 'node:zlib';
import { uploadAttachment } from '../services/attachments.js';
import { createActivity } from '../services/crm.js';
import { addComment } from '../services/projects.js';
import { actIn, countFor, ensureStaff, type SeedContext } from './kit.js';

// Sample files (development only): a screenshot on a task comment, a PDF on a deal's note and a CSV on
// a project. All three are drawn or written here, never real documents. Added through the same
// services as the API, once: only while the company has no files and the sample records are there.

export async function addAttachmentSamples(ctx: SeedContext): Promise<boolean> {
  if ((await countFor(ctx, 'attachments')) > 0) return false;
  const find = async (sql: string, ...params: unknown[]) =>
    (await ctx.pg.query<{ id: string }>(`${sql} limit 1`, [ctx.companyId, ...params])).rows[0]?.id ?? null;
  const task = await find(`select id from tasks where company_id = $1 and title = $2`, 'Driver app sign-in with an M-Pesa number');
  const deal = await find(`select id from crm_deals where company_id = $1 and title = $2`, 'Water telemetry dashboards');
  const project = await find(`select id from projects where company_id = $1 and name = $2`, 'Fleet tracking integration');
  if (!task && !deal && !project) return false;

  const { deps, owner } = ctx;
  const act = actIn(ctx);
  const data = (b: Buffer) => b.toString('base64');

  if (task) {
    const kevin = await ensureStaff(ctx, 'kevin');
    await act(kevin, async (sql, a) => {
      const shot = await uploadAttachment(sql, deps, a, { on: 'task', id: task, name: 'Airtel code arriving.png', data: data(phoneScreenshot()), draft: true });
      return addComment(sql, deps, a, task, { body: 'Airtel works too. Screenshot from the test phone.', attachmentIds: [shot.id] });
    });
  }
  if (deal) {
    await act(owner.id, async (sql, a) => {
      const doc = await uploadAttachment(sql, deps, a, { on: 'deal', id: deal, name: 'Kisima telemetry proposal v2.pdf', data: data(proposalPdf()), draft: true });
      return createActivity(sql, deps, a, { kind: 'note', subject: 'Sent the revised proposal', dealId: deal, notes: 'Now with three pilot sites.', attachmentIds: [doc.id] });
    });
  }
  if (project) {
    const csv = 'Vehicle,Tracker ID,Depot\nKCX 112A,TRK-0001,Nairobi\nKDA 450B,TRK-0002,Nairobi\nKDC 781C,TRK-0003,Mombasa\nKDE 093D,TRK-0004,Kisumu\n';
    await act(owner.id, (sql, a) => uploadAttachment(sql, deps, a, { on: 'project', id: project, name: 'Vehicle list.csv', data: data(Buffer.from(csv)) }));
  }
  return true;
}

// ---------------------------------------------------------------- drawing

/** A plain picture of a phone screen showing a one-time code in a message: grey bars, no real text. */
export function phoneScreenshot(): Buffer {
  const w = 360;
  const h = 640;
  const px = Buffer.alloc(w * h * 3, 0xf4);
  const rect = (x: number, y: number, rw: number, rh: number, rgb: [number, number, number]) => {
    for (let j = Math.max(0, y); j < Math.min(h, y + rh); j++) {
      for (let i = Math.max(0, x); i < Math.min(w, x + rw); i++) px.set(rgb, (j * w + i) * 3);
    }
  };
  rect(0, 0, w, 56, [45, 75, 216]); // the app bar
  rect(20, 20, 120, 16, [255, 255, 255]);
  for (let n = 0; n < 4; n++) {
    rect(20, 90 + n * 110, 260, 80, [255, 255, 255]); // message bubbles
    rect(36, 108 + n * 110, 180, 10, [200, 200, 206]);
    rect(36, 128 + n * 110, 120, 10, [200, 200, 206]);
  }
  rect(36, 438, 150, 26, [31, 122, 69]); // the code, in green
  rect(0, h - 64, w, 64, [255, 255, 255]);
  rect(20, h - 46, w - 100, 28, [232, 232, 236]);
  rect(w - 64, h - 48, 44, 32, [45, 75, 216]);

  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let j = 0; j < h; j++) px.copy(raw, j * (w * 3 + 1) + 1, j * w * 3, (j + 1) * w * 3);
  const chunk = (type: string, body: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    const typed = Buffer.concat([Buffer.from(type, 'latin1'), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed));
    return Buffer.concat([len, typed, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bits per channel
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A one-page PDF proposal. */
export function proposalPdf(): Buffer {
  const lines = [
    'Water telemetry dashboards: proposal, version 2',
    'For Kisima Water Engineers. Sample data, not a real document.',
    '',
    'Pilot: three sites (Thika, Ruiru, Juja), readings every 15 minutes.',
    'Dashboards: levels, flow and alerts by SMS.',
    'Price: KES 3,200,000 before VAT, in three stages.',
  ];
  return paperPdf(lines);
}

/** A one-page PDF of these lines, the first as its heading, with a correct cross-reference table. */
export function paperPdf(lines: string[]): Buffer {
  const text = lines.map((l, i) => `BT /F1 ${i === 0 ? 16 : 11} Tf 64 ${760 - i * 22} Td (${l.replace(/[\\()]/g, (c) => `\\${c}`)}) Tj ET`).join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(text, 'latin1')} >>\nstream\n${text}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
