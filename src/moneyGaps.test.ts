import { describe, it, expect } from 'vitest';
import { nameFor, gapsIn, describeParcel } from './moneyGaps.js';
import type { ParcelCoverage } from './orders.js';

const parcel = (over: Partial<ParcelCoverage> = {}): ParcelCoverage => ({
  tracking: 'LX559000018ES',
  hasRevenue: true,
  hasFees: true,
  hasShipping: true,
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
