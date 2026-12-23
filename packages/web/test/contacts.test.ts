import { describe, expect, it } from 'vitest';
import { clientChanges } from '../lib/contacts';

describe('the client form sends only what was changed (review of W2-00, L7)', () => {
  const loaded = { name: 'Kilima', contactName: 'Old', email: 'old@x.example', phone: null, notes: null, paymentTermsDays: 30, withholdsVat: false };
  const body = { name: 'Kilima', contactName: 'Old', email: 'old@x.example', phone: null, notes: null, paymentTermsDays: 30, withholdsVat: false };

  it('leaves the contact out when only something else changed', () => {
    expect(clientChanges(loaded, { ...body, notes: 'Prefers calls', paymentTermsDays: 14 })).toEqual({ notes: 'Prefers calls', paymentTermsDays: 14 });
    expect(clientChanges(loaded, body)).toEqual({});
  });

  it('says what the form was opened with when the contact, email or phone changed, cleared ones included', () => {
    const was = { contactName: 'Old', email: 'old@x.example', phone: null };
    expect(clientChanges(loaded, { ...body, phone: '0700 1' })).toEqual({ phone: '0700 1', was });
    expect(clientChanges(loaded, { ...body, contactName: null, email: null })).toEqual({ contactName: null, email: null, was });
  });
});
