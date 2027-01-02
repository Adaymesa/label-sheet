/**
 * How a parcel left out of the after-fees-and-postage figure is named on screen.
 *
 * Here rather than in the page because this is the part of that strip with decisions in
 * it -- which name to use, what to call a gap -- and a decision nothing tests is how a
 * row ends up reading " -- no label cost" with nobody's name in front of it.
 *
 * Pure: turns a parcel's coverage into words. No IO.
 */
import type { ParcelCoverage } from './orders.js';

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
 * What the order export does not say about this parcel.
 *
 * In the order the figures appear on the strip, so the words track the columns above
 * them. Empty when the parcel states all three, which is the same thing as counted.
 */
export function gapsIn(parcel: ParcelCoverage): readonly string[] {
  return [
    parcel.hasRevenue ? '' : 'no price',
    parcel.hasFees ? '' : 'no fee estimate',
    parcel.hasShipping ? '' : 'no label cost',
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
