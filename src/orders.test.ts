import { describe, it, expect } from 'vitest';
import { parseOrderExport, totalsFor, formatEur, OrderExportError } from './orders.js';

const exported = (orders: unknown[]): string =>
  JSON.stringify({ version: 1, exportedAt: '2026-11-16T10:00:00.000Z', orders });

describe('parseOrderExport', () => {
  it('indexes orders by tracking number', () => {
    const map = parseOrderExport(
      exported([
        { tracking: 'LX554474175ES', revenueEurCents: 3491, shippingEurCents: 1245 },
        { tracking: 'LX554473886ES', revenueEurCents: 500, shippingEurCents: null },
      ]),
    );
    expect(map.get('LX554474175ES')).toEqual({
      revenueEurCents: 3491,
      feesEurCents: null,
      shippingEurCents: 1245,
    });
    expect(map.get('LX554473886ES')).toEqual({
      revenueEurCents: 500,
      feesEurCents: null,
      shippingEurCents: null,
    });
  });

  it('matches however the tracking number was written', () => {
    const map = parseOrderExport(exported([{ tracking: ' lx554474175es ', revenueEurCents: 1 }]));
    expect(map.has('LX554474175ES')).toBe(true);
  });

  it('ignores an order with no tracking number, which cannot be matched to a parcel', () => {
    const map = parseOrderExport(
      exported([{ revenueEurCents: 999 }, { tracking: 'LX554474175ES', revenueEurCents: 1 }]),
    );
    expect(map.size).toBe(1);
  });

  /**
   * Money that cannot be trusted has to be absent rather than zero: a zero is a figure,
   * and it would quietly drag a total down instead of saying it is incomplete.
   */
  it.each([
    ['a string', '12.45'],
    ['a negative', -5],
    ['a fraction of a cent', 10.5],
    ['not a number', NaN],
  ])('treats %s as unknown rather than as a figure', (_why, value) => {
    const map = parseOrderExport(exported([{ tracking: 'LX554474175ES', revenueEurCents: value }]));
    expect(map.get('LX554474175ES')?.revenueEurCents).toBeNull();
  });

  it.each([
    ['not JSON at all', 'hello'],
    ['JSON that is not an export', '[1,2,3]'],
    ['an export with no orders', '{"version":1}'],
  ])('refuses %s loudly', (_why, text) => {
    expect(() => parseOrderExport(text)).toThrow(OrderExportError);
  });

  it('refuses a version it was not written for, rather than guessing', () => {
    expect(() => parseOrderExport('{"version":2,"orders":[]}')).toThrow(/version 2/);
  });
});

describe('totalsFor', () => {
  const orders = parseOrderExport(
    exported([
      { tracking: 'AA000000001AA', revenueEurCents: 3491, feesEurCents: 365, shippingEurCents: 1245 },
      { tracking: 'AA000000002AA', revenueEurCents: 1200, feesEurCents: 176, shippingEurCents: 1100 },
      { tracking: 'AA000000003AA', revenueEurCents: 800, feesEurCents: null, shippingEurCents: null },
      { tracking: 'AA000000004AA', revenueEurCents: 2000, feesEurCents: 300, shippingEurCents: null },
      { tracking: 'AA000000005AA', revenueEurCents: 1000, feesEurCents: 0, shippingEurCents: 1000 },
      { tracking: 'AA000000006AA', revenueEurCents: null, feesEurCents: null, shippingEurCents: 900 },
      { tracking: 'AA000000007AA', revenueEurCents: 50, feesEurCents: 220, shippingEurCents: null },
    ]),
  );

  it('adds up only the parcels asked about', () => {
    const t = totalsFor(['AA000000001AA', 'AA000000002AA'], orders);
    expect(t.revenueEurCents).toBe(4691);
    expect(t.shippingEurCents).toBe(2345);
    expect(t.parcels).toBe(2);
  });

  /** The number that stops a partial total being read as a complete one. */
  it('counts how many parcels it actually had a figure for', () => {
    const t = totalsFor(['AA000000001AA', 'AA000000003AA', 'AA000000009AA'], orders);
    expect(t.parcels).toBe(3);
    expect(t.revenueKnown).toBe(2);
    expect(t.shippingKnown).toBe(1);
    expect(t.revenueEurCents).toBe(4291);
    expect(t.shippingEurCents).toBe(1245);
  });

  it('is all zeroes and knows nothing when none of them match', () => {
    const t = totalsFor(['ZZ999999999ZZ'], orders);
    expect(t).toEqual({
      revenueEurCents: 0,
      afterFeesEurCents: 0,
      shippingEurCents: 0,
      netEurCents: 0,
      parcels: 1,
      revenueKnown: 0,
      afterFeesKnown: 0,
      shippingKnown: 0,
      netKnown: 0,
      coverage: [
        {
          tracking: 'ZZ999999999ZZ',
          hasRevenue: false,
          hasFees: false,
          hasShipping: false,
          counted: false,
        },
      ],
    });
  });

  it('takes the marketplace cut off what was sold', () => {
    const t = totalsFor(['AA000000001AA', 'AA000000002AA'], orders);
    expect(t.revenueEurCents).toBe(4691);
    expect(t.afterFeesEurCents).toBe(4691 - 365 - 176);
    expect(t.afterFeesKnown).toBe(2);
  });

  /**
   * A parcel with a price but no fee estimate must not land in the after-fees total at
   * its full value: that would read as a sale the marketplace took nothing from.
   */
  it('leaves out a parcel whose fees are unknown rather than counting it whole', () => {
    const t = totalsFor(['AA000000001AA', 'AA000000003AA'], orders);
    expect(t.revenueEurCents).toBe(3491 + 800);
    expect(t.afterFeesEurCents).toBe(3491 - 365);
    expect(t.afterFeesKnown).toBe(1);
    expect(t.revenueKnown).toBe(2);
  });

  // What is left once the marketplace and Correos have both been paid. Not profit: what
  // the goods cost to make is not in this file and is not guessed at here.
  it('takes the postage off as well, for the parcels that state all three', () => {
    const t = totalsFor(['AA000000001AA', 'AA000000002AA'], orders);
    expect(t.netEurCents).toBe(3491 - 365 - 1245 + (1200 - 176 - 1100));
    expect(t.netKnown).toBe(2);
  });

  /**
   * The common case, and the one that would mislead: most parcels have a price and a fee
   * estimate but no label cost, because that was only recorded from a certain day on.
   * Counting one of those would say a parcel shipped for nothing.
   */
  it('leaves out a parcel whose label cost is unknown, even with a price and fees', () => {
    const t = totalsFor(['AA000000001AA', 'AA000000004AA'], orders);
    expect(t.afterFeesKnown).toBe(2);
    expect(t.netEurCents).toBe(3491 - 365 - 1245);
    expect(t.netKnown).toBe(1);
  });

  it('leaves out a parcel whose fees are unknown, however well the rest is known', () => {
    const t = totalsFor(['AA000000003AA'], orders);
    expect(t.netKnown).toBe(0);
    expect(t.netEurCents).toBe(0);
  });

  /**
   * The pair that proves zero is not unknown. The test above has a net of zero because
   * nothing was counted; this one has a net of zero because it worked out at zero, and
   * `netKnown` is the only thing that tells them apart. The screen shows a dash for the
   * first and "0,00" for the second, so a change that made `netKnown` always increment
   * would turn every unknown into a confident break-even and this is what would catch it.
   */
  it('breaks even knowingly, which is not the same as knowing nothing', () => {
    const t = totalsFor(['AA000000005AA'], orders);
    expect(t.netEurCents).toBe(0);
    expect(t.netKnown).toBe(1);
  });

  /**
   * A label bought for a parcel whose order was never priced -- the marketplace sync had
   * no usable exchange rate, say. The postage is real and counts; the net cannot be known
   * and does not. Without the second rule the strip would say a 9,00 EUR label was spent
   * and still report a net, which is the shape that reads as nonsense.
   */
  it('counts postage for a parcel it knows nothing else about, and nets nothing from it', () => {
    const t = totalsFor(['AA000000001AA', 'AA000000006AA'], orders);
    expect(t.shippingEurCents).toBe(1245 + 900);
    expect(t.shippingKnown).toBe(2);
    expect(t.netEurCents).toBe(3491 - 365 - 1245);
    expect(t.netKnown).toBe(1);
    expect(t.revenueKnown).toBe(1);
  });

  /**
   * Etsy's fixed part -- a listing and a payment charge -- does not shrink with the sale,
   * so a sale small enough is taken away entirely. Rare, but the total has to survive it:
   * flooring at zero would quietly turn a loss into break-even.
   */
  it('goes below zero after fees when the cut came to more than the sale', () => {
    const t = totalsFor(['AA000000007AA'], orders);
    expect(t.afterFeesEurCents).toBe(50 - 220);
    expect(t.afterFeesKnown).toBe(1);
  });

  /**
   * A small item posted abroad really can cost more to send than it sold for. The total
   * says so rather than flooring at zero: a loss that reads as break-even is a lie.
   */
  it('goes below zero when the postage came to more than the sale', () => {
    const t = totalsFor(['AA000000002AA'], orders);
    expect(t.netEurCents).toBe(1200 - 176 - 1100);
    expect(t.netEurCents).toBeLessThan(0);
    expect(t.netKnown).toBe(1);
  });

  /**
   * One row per parcel, so the screen can show which ones the net total left out instead
   * of only how many. "from 5 of 7" says a figure is partial; it does not say whose
   * label cost is missing, and that is the thing you can actually go and fix.
   */
  describe('the per-parcel breakdown', () => {
    const everything = [
      'AA000000001AA',
      'AA000000002AA',
      'AA000000003AA',
      'AA000000004AA',
      'AA000000005AA',
      'AA000000006AA',
      'AA000000007AA',
      'ZZ999999999ZZ',
    ];

    it('has a row for every parcel asked about, in the order they were asked about', () => {
      const t = totalsFor(['AA000000002AA', 'AA000000001AA'], orders);
      expect(t.coverage.map((parcel) => parcel.tracking)).toEqual([
        'AA000000002AA',
        'AA000000001AA',
      ]);
    });

    it('says which of the three figures each parcel states', () => {
      const t = totalsFor(['AA000000001AA', 'AA000000004AA'], orders);
      expect(t.coverage).toEqual([
        {
          tracking: 'AA000000001AA',
          hasRevenue: true,
          hasFees: true,
          hasShipping: true,
          counted: true,
        },
        {
          tracking: 'AA000000004AA',
          hasRevenue: true,
          hasFees: true,
          hasShipping: false,
          counted: false,
        },
      ]);
    });

    /**
     * A parcel the export has never heard of still gets a row. It is on the sheet, it is
     * one of the seven, and leaving it out of the breakdown would quietly renumber the
     * blocks so that six squares sat under the words "of 7".
     */
    it('still has a row for a parcel the export knows nothing about', () => {
      const t = totalsFor(['ZZ999999999ZZ'], orders);
      expect(t.coverage).toEqual([
        {
          tracking: 'ZZ999999999ZZ',
          hasRevenue: false,
          hasFees: false,
          hasShipping: false,
          counted: false,
        },
      ]);
    });

    /** The same rule the totals follow: a zero is a figure, not a gap. */
    it('treats a fee of zero as a figure the parcel states', () => {
      const [parcel] = totalsFor(['AA000000005AA'], orders).coverage;
      expect(parcel.hasFees).toBe(true);
      expect(parcel.counted).toBe(true);
    });

    /**
     * The whole reason the breakdown lives in here rather than being worked out again on
     * screen. The squares and the "from 5 of 7" beside them are one claim made twice, and
     * two counts of the same thing drift. This fails the moment they disagree.
     */
    it('agrees with every count the totals report', () => {
      const t = totalsFor(everything, orders);
      expect(t.coverage).toHaveLength(t.parcels);
      expect(t.coverage.filter((p) => p.hasRevenue)).toHaveLength(t.revenueKnown);
      expect(t.coverage.filter((p) => p.hasShipping)).toHaveLength(t.shippingKnown);
      expect(t.coverage.filter((p) => p.hasRevenue && p.hasFees)).toHaveLength(t.afterFeesKnown);
      expect(t.coverage.filter((p) => p.counted)).toHaveLength(t.netKnown);
    });

    /** Counted means all three, which is exactly what the net total adds up. */
    it('marks a parcel counted only when all three figures are there', () => {
      const t = totalsFor(everything, orders);
      expect(t.coverage.filter((p) => p.counted).map((p) => p.tracking)).toEqual([
        'AA000000001AA',
        'AA000000002AA',
        'AA000000005AA',
      ]);
    });
  });
});

describe('formatEur', () => {
  it.each([
    [0, '0,00 €'],
    [5, '0,05 €'],
    [99, '0,99 €'],
    [100, '1,00 €'],
    [1245, '12,45 €'],
    [371763, '3.717,63 €'],
    [100000000, '1.000.000,00 €'],
  ])('writes %i cents the way Spain does', (cents, expected) => {
    expect(formatEur(cents)).toBe(expected);
  });

  /**
   * A derived total can be negative -- both `afterFees` and `net` can -- though a parsed
   * figure never is, because `cents()` refuses one. It must not come out as "-1,-50":
   * splitting a negative gives two negatives. The minus belongs in front, once.
   *
   * -99 and -100 are here for the carry: -100 is the case where the cents are "00" and
   * the padding has to produce them from a magnitude, which is where a sign left in the
   * arithmetic would show up.
   */
  it.each([
    [-5, '-0,05 €'],
    [-99, '-0,99 €'],
    [-100, '-1,00 €'],
    [-150, '-1,50 €'],
    [-371763, '-3.717,63 €'],
  ])('puts the sign in front when %i cents is a loss', (cents, expected) => {
    expect(formatEur(cents)).toBe(expected);
  });
});
