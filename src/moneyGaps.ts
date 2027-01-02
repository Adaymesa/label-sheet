/**
 * The words the money strip says about what it is counting.
 *
 * Here rather than in the page because this is the part of that strip with decisions in
 * it -- which name to use, what to call a gap, when a partial total has to admit it is
 * one -- and a decision nothing tests is how a row ends up reading " -- no label cost"
 * with nobody's name in front of it.
 *
 * Pure: turns a parcel's coverage into words. No IO.
 */
import { formatEur, type MoneyTotals, type ParcelCoverage } from './orders.js';

/**
 * Whose parcel it is.
 *
 * The tracking number stands in when the sheet has no name for it: a parcel added by
 * hand without one, or a label whose recipient could not be read. Blank counts as no
 * name, because an empty string is not a name and a list of dashes with nothing in front
 * of them says less than the tracking number would.
 */
export function nameFor(parcel: ParcelCoverage, recipients: ReadonlyMap<string, string>): string {
  const recipient = (recipients.get(parcel.tracking) ?? '').trim();
  return recipient === '' ? parcel.tracking : recipient;
}

/**
 * What the order export does not say about this parcel, in its own words.
 *
 * In the order the figures appear on the strip, so the words track the columns above
 * them. Empty when the parcel states all three of its own.
 *
 * A borrowed label cost is named with the amount rather than left out or called missing.
 * Left out, the estimate passes as the parcel's own figure; called missing, it sends
 * somebody looking for a number that is already standing in.
 */
export function gapsIn(parcel: ParcelCoverage): readonly string[] {
  return [
    parcel.hasRevenue ? '' : 'no price',
    parcel.hasFees ? '' : 'no fee estimate',
    parcel.hasShipping
      ? ''
      : parcel.estimatedShippingEurCents === null
        ? 'no label cost'
        : `label cost estimated at ${formatEur(parcel.estimatedShippingEurCents)}`,
  ].filter((gap) => gap !== '');
}

/**
 * One parcel said in full, for a tooltip and for a screen reader.
 *
 * The tracking number is not repeated when it is also standing in as the name: the same
 * thirteen characters twice looks like a bug, and gets read as one.
 */
export function describeParcel(
  parcel: ParcelCoverage,
  recipients: ReadonlyMap<string, string>,
): string {
  const gaps = gapsIn(parcel);
  const said = gaps.length === 0 ? 'all three figures' : gaps.join(', ');
  const name = nameFor(parcel, recipients);
  const who = name === parcel.tracking ? name : `${name} \u00b7 ${parcel.tracking}`;
  return `${who} \u2014 ${said}`;
}

/**
 * The line under a figure that stops a partial total being read as a complete one.
 *
 * Silent when the figure covers every parcel: a line that is always there stops being
 * read, and there is nothing to warn about. These figures come from an export that can
 * easily be a day out of date, so a partial one has to say so every time.
 */
export function coverageLine(known: number, parcels: number): string {
  if (known === parcels) return '';
  // Nought of seven is not a total. The screen shows a dash for that figure, and a line
  // reading "from 0 of 7" beneath it would describe a sum that was never done.
  return known === 0 ? `none of ${parcels} yet` : `from ${known} of ${parcels}`;
}

/**
 * The same line for the one figure that is not simply counted.
 *
 * It is counted over a different set of parcels from the other three, and part of it
 * leans on a label cost borrowed from elsewhere. Both have to be said here or the strip
 * reads as a column that ought to add up: "from 3 of 11" in the same words as the row
 * above reads as the same three parcels, and an estimate nobody mentions reads as a
 * figure somebody recorded.
 */
export function netCoverageLine(
  totals: Pick<MoneyTotals, 'netKnown' | 'netEstimated' | 'parcels'>,
): string {
  const { netKnown, netEstimated, parcels } = totals;
  if (netKnown === 0) return `none of ${parcels} yet`;

  if (netEstimated === 0) {
    return netKnown === parcels ? '' : `from ${netKnown} of ${parcels} with all three figures`;
  }

  // Covering every parcel is no reason to go quiet: a figure that covers all seven on
  // four borrowed label costs is still four estimates, and saying nothing here would
  // present it as seven parcels' own arithmetic.
  const covers = netKnown === parcels ? `all ${parcels}` : `from ${netKnown} of ${parcels}`;
  return `${covers}, ${netEstimated} with an estimated label cost`;
}
