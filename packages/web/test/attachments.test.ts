import { describe, expect, it } from 'vitest';
import { fileUrl, formatSize, fromHref, fromText, viewable } from '../lib/attachments';

describe('attachments: how files read and where they link', () => {
  it('writes sizes the way people read them', () => {
    expect(formatSize(512)).toBe('512 bytes');
    expect(formatSize(1005)).toBe('1 KB');
    expect(formatSize(1024)).toBe('1 KB');
    expect(formatSize(840 * 1024)).toBe('840 KB');
    expect(formatSize(3.4 * 1024 * 1024)).toBe('3.4 MB');
    expect(formatSize(10 * 1024 * 1024)).toBe('10 MB');
  });

  it('opens pictures and PDFs in the viewer, downloads everything else', () => {
    expect(viewable({ kind: 'image' })).toBe(true);
    expect(viewable({ kind: 'pdf' })).toBe(true);
    for (const kind of ['word', 'excel', 'powerpoint', 'csv', 'text', 'email'] as const) expect(viewable({ kind })).toBe(false);
    expect(fileUrl('c1', 'f1')).toBe('/v1/companies/c1/attachments/f1/file');
    expect(fileUrl('c1', 'f1', true)).toBe('/v1/companies/c1/attachments/f1/file?inline=1');
  });

  it('links each file to the page it came from', () => {
    expect(fromHref('c1', { type: 'comment', id: 'm1', taskId: 't1', label: 'Trip history', detail: null })).toBe('/c/c1/tasks/t1#comment-m1');
    expect(fromHref('c1', { type: 'task', id: 't1', taskId: 't1', label: 'Trip history' })).toBe('/c/c1/tasks/t1');
    expect(fromHref('c1', { type: 'activity', id: 'a1', leadId: null, dealId: 'd1', label: 'Sent it', on: 'Telemetry' })).toBe('/c/c1/pipeline/deals/d1');
    expect(fromHref('c1', { type: 'activity', id: 'a1', leadId: 'l1', dealId: null, label: 'Called', on: 'Kisima' })).toBe('/c/c1/pipeline/leads/l1');
    expect(fromHref('c1', { type: 'project', id: 'p1', label: 'Fleet' })).toBe('/c/c1/projects/p1');
    expect(fromText({ type: 'comment', id: 'm1', taskId: 't1', label: 'Trip history', detail: null })).toBe('Comment on Trip history');
    expect(fromText({ type: 'activity', id: 'a1', leadId: null, dealId: 'd1', label: 'Sent the proposal', on: null })).toBe('Note: Sent the proposal');
  });
});
