import { describe, it, expect } from 'vitest';
import {
  coverageLine,
  describeParcel,
  gapsIn,
  nameFor,
  netCoverageLine,
} from './moneyGaps.js';
import type { ParcelCoverage } from './orders.js';

const parcel = (over: Partial<ParcelCoverage> = {}): ParcelCoverage => ({
  tracking: 'LX559000018ES',
  hasRevenue: true,
  hasFees: true,
  hasShipping: true,
  estimatedShippingEurCents: null,
  counted: true,
  ...over,
});

describe('nameFor', () => {
  const recipients = new Map([['LX559000018ES', 'Ana Ruiz']]);

  it('uses the name the sheet has for the parcel', () => {
    expect(nameFor(parcel(), recipients)).toBe('Ana Ruiz');
  });

  it('falls back to the tracking number when the sheet has no name', () => {
    expect(nameFor(parcel({ tracking: 'LX559111005ES' }), recipients)).toBe('LX559111005ES');
  });

  /**
   * The case that put a bare dash on screen. A parcel added by hand without a name has a
   * recipient of "", not of nothing, so a fallback that only catches absence sails past
   * it and the row reads " -- no label cost" with nobody in front of it. Whitespace is
   * the same thing with the cursor moved.
   */
  it.each([
    ['empty', ''],
    ['a space', ' '],
    ['only whitespace', '   \t '],
  ])('falls back to the tracking number when the name is %s', (_why, recipient) => {
    expect(nameFor(parcel(), new Map([['LX559000018ES', recipient]]))).toBe('LX559000018ES');
  });

  it('keeps a name that merely has space around it', () => {
    expect(nameFor(parcel(), new Map([['LX559000018ES', '  Ana Ruiz  ']]))).toBe('Ana Ruiz');
  });
});

describe('gapsIn', () => {
  it('says nothing is missing when all three figures are there', () => {
    expect(gapsIn(parcel())).toEqual([]);
  });

  it.each([
    ['hasRevenue', 'no price'],
    ['hasFees', 'no fee estimate'],
    ['hasShipping', 'no label cost'],
  ])('names the one figure %s does not have', (field, expected) => {
    expect(gapsIn(parcel({ [field]: false, counted: false }))).toEqual([expected]);
  });

  /**
   * An estimated label cost is a different thing from a missing one: the parcel is in the
   * figure, on a cost borrowed from the others. Saying "no label cost" for it would send
   * someone looking for a number that is already standing in, and saying nothing at all
   * would pass the estimate off as the parcel's own.
   */
  it('calls an estimated label cost estimated, and says what it was', () => {
    const filled = parcel({ hasShipping: false, estimatedShippingEurCents: 1113 });
    expect(gapsIn(filled)).toEqual(['label cost estimated at 11,13 \u20ac']);
  });

  it('still says no label cost when there was nothing to estimate from', () => {
    expect(gapsIn(parcel({ hasShipping: false, counted: false }))).toEqual(['no label cost']);
  });

  /** In the order the strip reads, so the words track the columns above them. */
  it('names all three in the order the figures appear', () => {
    const nothing = parcel({
      hasRevenue: false,
      hasFees: false,
      hasShipping: false,
      counted: false,
    });
    expect(gapsIn(nothing)).toEqual(['no price', 'no fee estimate', 'no label cost']);
  });
});

describe('describeParcel', () => {
  const recipients = new Map([['LX559000018ES', 'Ana Ruiz']]);

  it('says who it is and what is missing', () => {
    const short = parcel({ hasShipping: false, counted: false });
    expect(describeParcel(short, recipients)).toBe(
      'Ana Ruiz \u00b7 LX559000018ES \u2014 no label cost',
    );
  });

  it('lists every gap when more than one figure is missing', () => {
    const bare = parcel({ hasRevenue: false, hasFees: false, counted: false });
    expect(describeParcel(bare, recipients)).toBe(
      'Ana Ruiz \u00b7 LX559000018ES \u2014 no price, no fee estimate',
    );
  });

  it('says the cost it leaned on when the label cost was estimated', () => {
    const filled = parcel({ hasShipping: false, estimatedShippingEurCents: 1113 });
    expect(describeParcel(filled, recipients)).toBe(
      'Ana Ruiz \u00b7 LX559000018ES \u2014 label cost estimated at 11,13 \u20ac',
    );
  });

  /** A counted parcel is still hoverable, and saying nothing would read as a failure. */
  it('says so when nothing is missing', () => {
    expect(describeParcel(parcel(), recipients)).toBe(
      'Ana Ruiz \u00b7 LX559000018ES \u2014 all three figures',
    );
  });

  /**
   * Without this the line reads "LX559000018ES - LX559000018ES - all three figures", the
   * same thirteen characters twice, which looks like a bug and is read as one.
   */
  it('says the tracking number once when that is all it has to go on', () => {
    expect(describeParcel(parcel(), new Map())).toBe(
      'LX559000018ES \u2014 all three figures',
    );
  });
});

/**
 * The line under a figure that stops a partial total being read as a complete one.
 *
 * Here rather than on screen because the strip says this four times over, and four
 * wordings of one fact drift apart: the day one of them starts counting something
 * slightly different, nothing fails and the card quietly contradicts itself.
 */
describe('coverageLine', () => {
  it('says nothing when the figure covers every parcel', () => {
    expect(coverageLine(7, 7)).toBe('');
  });

  /** A figure nobody has is a dash on screen, and "from 0 of 7" would read as a total. */
  it('says none yet when the figure covers no parcel at all', () => {
    expect(coverageLine(0, 7)).toBe('none of 7 yet');
  });

  it('says how many of them it covers', () => {
    expect(coverageLine(5, 7)).toBe('from 5 of 7');
  });
});

describe('netCoverageLine', () => {
  const net = (netKnown: number, netEstimated: number, parcels = 7) => ({
    netKnown,
    netEstimated,
    parcels,
  });

  /**
   * The one figure counted over a different set of parcels from the rest of the strip.
   * Without the last four words it says "from 3 of 11" in the same breath as the row above
   * and reads as the same three parcels, so the strip looks like a column that ought to
   * add up and does not.
   */
  it('says which parcels it is counted over', () => {
    expect(netCoverageLine(net(5, 0))).toBe('from 5 of 7 with all three figures');
  });

  it('says nothing when every parcel stated all three', () => {
    expect(netCoverageLine(net(7, 0))).toBe('');
  });

  it('says none yet when no parcel could be counted', () => {
    expect(netCoverageLine(net(0, 0))).toBe('none of 7 yet');
  });

  /**
   * The figure is no longer only what was stated, so the line cannot go on saying "with
   * all three figures" as though it were. How much of it leans on an estimate is the
   * first thing worth knowing about it.
   */
  it('says how many of them leaned on an estimated label cost', () => {
    expect(netCoverageLine(net(6, 2))).toBe('from 6 of 7, 2 with an estimated label cost');
  });

  it('counts one of them as one', () => {
    expect(netCoverageLine(net(6, 1))).toBe('from 6 of 7, 1 with an estimated label cost');
  });

  /**
   * Covering every parcel is no reason to go quiet here. A figure that covers all seven
   * on four borrowed label costs is still a figure with four estimates in it, and saying
   * nothing would present it as seven parcels' own arithmetic.
   */
  it('still says so when it covers every parcel on borrowed label costs', () => {
    expect(netCoverageLine(net(7, 3))).toBe('all 7, 3 with an estimated label cost');
  });
});
