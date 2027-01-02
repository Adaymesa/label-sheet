import { describe, it, expect } from 'vitest';
import {
  parseOrderExport,
  totalsFor,
  typicalLabelCostEurCents,
  formatEur,
  OrderExportError,
} from './orders.js';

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
      netEstimated: 0,
      coverage: [
        {
          tracking: 'ZZ999999999ZZ',
          hasRevenue: false,
          hasFees: false,
          hasShipping: false,
          estimatedShippingEurCents: null,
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
   * The common case: most parcels have a price and a fee estimate but no label cost,
   * because that was only recorded from a certain day on. Counting one of those at no
   * postage at all would say it shipped for free, so it goes in at what a label has
   * typically cost -- and the parcel says so, row by row, rather than passing the
   * estimate off as its own figure.
   */
  it('fills in a typical label cost for a parcel that states none of its own', () => {
    const t = totalsFor(['AA000000001AA', 'AA000000004AA'], orders);
    expect(t.afterFeesKnown).toBe(2);
    expect(t.netEurCents).toBe(3491 - 365 - 1245 + (2000 - 300 - 1050));
    expect(t.netKnown).toBe(2);
    expect(t.netEstimated).toBe(1);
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
   * Most parcels have a price and a fee estimate and no label cost: Correos charges were
   * only recorded from a certain day on. Left out, the figure covered a fifth of the week
   * and said nothing useful; counted at zero it would have claimed they shipped free. So
   * a parcel with nothing else missing goes in at what a label has typically cost, and
   * says on its own row that is what happened.
   */
  describe('the estimated label cost', () => {
    it('stands in for a parcel that states a price and fees but no label cost', () => {
      const t = totalsFor(['AA000000004AA'], orders);
      expect(t.netEurCents).toBe(2000 - 300 - 1050);
      expect(t.netKnown).toBe(1);
      expect(t.netEstimated).toBe(1);
    });

    /** Which cost went in, so the screen can show the parcel as an estimate and say so. */
    it('says on the parcel what it filled in', () => {
      const [parcel] = totalsFor(['AA000000004AA'], orders).coverage;
      expect(parcel!.hasShipping).toBe(false);
      expect(parcel!.estimatedShippingEurCents).toBe(1050);
      expect(parcel!.counted).toBe(true);
    });

    it('leaves a parcel that states its own label cost alone', () => {
      const [parcel] = totalsFor(['AA000000001AA'], orders).coverage;
      expect(parcel!.estimatedShippingEurCents).toBeNull();
      expect(parcel!.counted).toBe(true);
    });

    /**
     * A price and a fee estimate are not guessed at. Postage is much the same parcel to
     * parcel; what something sold for is not, and what the marketplace took depends on
     * what it sold for. Standing in for either would be inventing the figure, not
     * estimating it.
     */
    it.each([
      ['no price', 'AA000000006AA'],
      ['no fee estimate', 'AA000000003AA'],
    ])('does not stand in for a parcel with %s', (_why, tracking) => {
      const t = totalsFor([tracking], orders);
      expect(t.coverage[0]!.estimatedShippingEurCents).toBeNull();
      expect(t.coverage[0]!.counted).toBe(false);
      expect(t.netKnown).toBe(0);
    });

    it('stands in for nothing when the export states no label cost anywhere', () => {
      const none = parseOrderExport(
        exported([
          { tracking: 'AA000000001AA', revenueEurCents: 3491, feesEurCents: 365 },
          { tracking: 'AA000000002AA', revenueEurCents: 1200, feesEurCents: 176 },
        ]),
      );
      const t = totalsFor(['AA000000001AA', 'AA000000002AA'], none);
      expect(t.netKnown).toBe(0);
      expect(t.netEstimated).toBe(0);
      expect(t.coverage.every((p) => p.estimatedShippingEurCents === null)).toBe(true);
    });

    /**
     * The one total that must stay literal. "Spent on labels" is money that actually left
     * the account, and an estimate in there would be money nobody paid.
     */
    it('stays out of what was spent on labels', () => {
      const t = totalsFor(['AA000000001AA', 'AA000000004AA'], orders);
      expect(t.shippingEurCents).toBe(1245);
      expect(t.shippingKnown).toBe(1);
      expect(t.netKnown).toBe(2);
    });

    it('counts how many of the net parcels leaned on it', () => {
      const t = totalsFor(
        ['AA000000001AA', 'AA000000004AA', 'AA000000007AA', 'AA000000003AA'],
        orders,
      );
      expect(t.netKnown).toBe(3);
      expect(t.netEstimated).toBe(2);
    });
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
          estimatedShippingEurCents: null,
          counted: true,
        },
        {
          tracking: 'AA000000004AA',
          hasRevenue: true,
          hasFees: true,
          hasShipping: false,
          estimatedShippingEurCents: 1050,
          counted: true,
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
          estimatedShippingEurCents: null,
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
      expect(t.coverage.filter((p) => p.estimatedShippingEurCents !== null)).toHaveLength(
        t.netEstimated,
      );
    });

    /**
     * Counted means the net total could use the parcel: a price, a fee estimate, and a
     * label cost that is either its own or the estimate standing in for one. A price or a
     * fee estimate cannot be stood in for, so a parcel missing either is out.
     */
    it('marks a parcel counted only when the net total could use it', () => {
      const t = totalsFor(everything, orders);
      expect(t.coverage.filter((p) => p.counted).map((p) => p.tracking)).toEqual([
        'AA000000001AA',
        'AA000000002AA',
        'AA000000004AA',
        'AA000000005AA',
        'AA000000007AA',
      ]);
    });
  });
});

/**
 * What a label has typically cost, for the parcels whose own cost never arrived.
 *
 * The middle cost rather than the average: these run from about 7 EUR for a domestic
 * parcel to 22 EUR for a heavy one going abroad, and a handful of the expensive ones
 * would drag an average up over every parcel in the week.
 */
describe('typicalLabelCostEurCents', () => {
  const costing = (...costs: (number | null)[]) =>
    parseOrderExport(
      exported(
        costs.map((shippingEurCents, index) => ({
          tracking: `AA00000000${index}AA`,
          revenueEurCents: 1000,
          feesEurCents: 100,
          shippingEurCents,
        })),
      ),
    );

  it('is the middle of the label costs the export states', () => {
    expect(typicalLabelCostEurCents(costing(696, 1113, 2260))).toBe(1113);
  });

  it('splits the difference when there is no middle one', () => {
    expect(typicalLabelCostEurCents(costing(1000, 1100))).toBe(1050);
  });

  /** Cents are whole. Half a cent in a total is a figure that cannot be paid. */
  it('rounds to a whole cent rather than inventing a fraction of one', () => {
    expect(typicalLabelCostEurCents(costing(1000, 1101))).toBe(1051);
  });

  it('is the same wherever the costs arrive in the export', () => {
    expect(typicalLabelCostEurCents(costing(2260, 696, 1113))).toBe(1113);
  });

  it('ignores the parcels the export states no label cost for', () => {
    expect(typicalLabelCostEurCents(costing(null, 1113, null))).toBe(1113);
  });

  it('is that one cost when the export states only one', () => {
    expect(typicalLabelCostEurCents(costing(736))).toBe(736);
  });

  /**
   * Nothing to go on is not a cost of zero. Zero would put every unpriced parcel in the
   * figure as though it had shipped free, which is the exact reading the estimate exists
   * to avoid.
   */
  it('is nothing at all when the export states no label cost anywhere', () => {
    expect(typicalLabelCostEurCents(costing(null, null))).toBeNull();
    expect(typicalLabelCostEurCents(parseOrderExport(exported([])))).toBeNull();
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
