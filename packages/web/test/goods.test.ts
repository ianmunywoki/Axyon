import { describe, expect, it } from 'vitest';
import { goodsDetail as printed } from '../../api/src/services/stock';
import { goodsDetail, mileageWords } from '../lib/goods';

// The words under a line of goods: the preview must say exactly what the issued invoice will.

describe('goods and mileage on an invoice, in words', () => {
  it('prints what the company chose, the same in the preview and on the invoice', () => {
    const goods = { serials: ['SN-1', 'SN-2'], location: 'Main store' };
    for (const serials of [true, false]) for (const location of [true, false]) for (const g of [goods, { ...goods, serials: ['SN-1'] }, { location: 'Van' }, {}]) {
      expect(goodsDetail({ serials, location }, g)).toBe(printed({ invoiceSerials: serials, invoiceLocation: location }, g));
    }
    expect(goodsDetail({ serials: true, location: true }, goods)).toBe('Serial numbers: SN-1, SN-2\nFrom Main store');
    expect(goodsDetail({ serials: false, location: false }, goods)).toBeUndefined();
  });

  it('describes mileage by vehicle, project and dates', () => {
    expect(mileageWords({ vehicle: 'KDA 123A', project: 'Pump house', from: '2026-12-10', to: '2026-12-12', trips: [1, 2] })).toBe('Mileage, KDA 123A: Pump house\n2 trips, 10 Dec 2026 to 12 Dec 2026. Quantity in km');
    expect(mileageWords({ vehicle: 'KDA 123A', project: 'Pump house', from: '2026-12-10', to: '2026-12-10', trips: [1] })).toContain('1 trip, 10 Dec 2026. Quantity');
  });
});
