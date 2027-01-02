/**
 * What the orders exported from the Correos order filler say about money.
 *
 * The declared value printed on a label is a customs declaration, not a sale price: US
 * parcels go out as gifts with a fixed nominal value, so adding those up would undercount
 * most of what was actually sold. The real figures live in the extension that read the
 * marketplace order, and arrive here as a file it exports beside the labels. The tracking
 * number is what joins the two.
 *
 * Pure: parses text, adds up numbers, formats them. No IO.
 */

/** The export format this understands. A different one is refused, never guessed at. */
const SUPPORTED_VERSION = 1;

export class OrderExportError extends Error {}

/** Money an order carries, in euro cents. Null means unknown, which is not zero. */
export interface OrderMoney {
  readonly revenueEurCents: number | null;
  /** An estimate of the marketplace's cut, made by whatever exported this. */
  readonly feesEurCents: number | null;
  readonly shippingEurCents: number | null;
}

/**
 * What one parcel contributed to the totals, and what it could not.
 *
 * The totals say how many parcels they cover. This says *which*, so the screen can point
 * at the ones left out rather than only counting them: a missing label cost is not so
 * much a hole in the data as a job, since the figure can still be imported.
 */
export interface ParcelCoverage {
  readonly tracking: string;
  readonly hasRevenue: boolean;
  readonly hasFees: boolean;
  readonly hasShipping: boolean;
  /**
   * The label cost this parcel went into the net total on, when that cost was borrowed
   * from the other parcels rather than stated for this one. Null when the export stated
   * a cost of its own, and null when there was nothing to borrow.
   *
   * The amount and not just a flag, because the screen has to say what it filled in: an
   * estimate nobody can see the size of is indistinguishable from a made-up number.
   */
  readonly estimatedShippingEurCents: number | null;
  /** That the net total could use the parcel. The one rule it follows, written once. */
  readonly counted: boolean;
}

export interface MoneyTotals {
  readonly revenueEurCents: number;
  /** What is left after the marketplace's cut, over the parcels that state both. */
  readonly afterFeesEurCents: number;
  readonly shippingEurCents: number;
  /**
   * What is left once the marketplace and Correos have both been paid. Negative when the
   * postage came to more than the sale.
   *
   * Over the parcels that state a price and a fee estimate, each with its own label cost
   * or, failing that, with the typical one standing in -- see
   * `typicalLabelCostEurCents`. `netEstimated` says how many leaned on that.
   *
   * Not profit. What the goods cost to make is not in the export and is not guessed at.
   * Its own total rather than `afterFees - shipping`, because those two are counted over
   * different parcels: subtracting one from the other would mix a cut taken from parcels
   * that have no label cost with postage paid on parcels that have no fee estimate.
   */
  readonly netEurCents: number;
  /** Parcels asked about, whether or not a figure was found for them. */
  readonly parcels: number;
  /** How many of those had a figure. Less than `parcels` means the total is partial. */
  readonly revenueKnown: number;
  readonly afterFeesKnown: number;
  readonly shippingKnown: number;
  readonly netKnown: number;
  /**
   * How many of `netKnown` went in on a borrowed label cost. Never more than `netKnown`,
   * and the figure is only as good as this is small.
   */
  readonly netEstimated: number;
  /**
   * One row per parcel asked about, in the order asked about. Every count above is
   * derived from it, so the squares on screen and the "from 5 of 7" beside them cannot
   * disagree: they are one claim, not two that have to be kept in step.
   */
  readonly coverage: readonly ParcelCoverage[];
}

/**
 * Cents, or null.
 *
 * Anything that is not a whole, non-negative number is unknown rather than zero. A zero
 * is a figure, and it would quietly pull a total down instead of admitting a gap.
 */
function cents(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

export function parseOrderExport(text: string): ReadonlyMap<string, OrderMoney> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OrderExportError('That file is not valid JSON.');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new OrderExportError('That file is not an order export.');
  }

  const record = parsed as Record<string, unknown>;
  const version = record['version'];
  if (version !== SUPPORTED_VERSION) {
    throw new OrderExportError(
      `This reads order exports version ${SUPPORTED_VERSION}, and that file is version ${String(version)}.`,
    );
  }
  if (!Array.isArray(record['orders'])) {
    throw new OrderExportError('That order export lists no orders.');
  }

  const byTracking = new Map<string, OrderMoney>();
  for (const entry of record['orders'] as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const order = entry as Record<string, unknown>;
    const raw = order['tracking'];
    if (typeof raw !== 'string') continue;
    // Written down by hand in places, so match on the same shape the sheet uses.
    const tracking = raw.trim().toUpperCase();
    if (tracking === '') continue;
    byTracking.set(tracking, {
      revenueEurCents: cents(order['revenueEurCents']),
      feesEurCents: cents(order['feesEurCents']),
      shippingEurCents: cents(order['shippingEurCents']),
    });
  }
  return byTracking;
}

/**
 * What a label has typically cost, in euro cents, over every parcel the export states one
 * for. Null when it states none, which is not a cost of zero.
 *
 * The middle cost rather than the average. These run from about 7 EUR for a domestic
 * parcel to 22 EUR for a heavy one going abroad, and a handful of the expensive ones
 * would pull an average up over every parcel in the week. The middle one survives them.
 *
 * Over the whole export rather than the parcels on screen: the sheet shows a day at a
 * time, and a figure that shifted every time a label was ticked off would be read as the
 * arithmetic changing rather than the sample.
 */
export function typicalLabelCostEurCents(orders: ReadonlyMap<string, OrderMoney>): number | null {
  const costs = [...orders.values()]
    .map((money) => money.shippingEurCents)
    .filter((cost): cost is number => cost !== null)
    .sort((a, b) => a - b);

  if (costs.length === 0) return null;
  const after = costs.length / 2;
  // Whole cents. Half a cent in a total is an amount that cannot be paid.
  return costs.length % 2 === 1
    ? costs[Math.floor(after)]!
    : Math.round((costs[after - 1]! + costs[after]!) / 2);
}

export function totalsFor(
  trackings: readonly string[],
  orders: ReadonlyMap<string, OrderMoney>,
): MoneyTotals {
  let revenueEurCents = 0;
  let afterFeesEurCents = 0;
  let shippingEurCents = 0;
  let netEurCents = 0;
  const coverage: ParcelCoverage[] = [];
  const typical = typicalLabelCostEurCents(orders);

  for (const tracking of trackings) {
    // A parcel the export has never heard of is not skipped, it is a parcel that states
    // nothing. It was still on the sheet, and it still has to appear in the breakdown.
    const money = orders.get(tracking);
    const revenue = money ? money.revenueEurCents : null;
    const fees = money ? money.feesEurCents : null;
    const shipping = money ? money.shippingEurCents : null;

    // The one figure worth standing in for. Postage varies little from parcel to parcel,
    // so a label cost that never arrived can be borrowed from the ones that did. A price
    // cannot be borrowed -- every item sold for its own amount -- and the marketplace's
    // cut follows the price, so neither is ever filled in. Most parcels are missing only
    // the label cost, which is why this is worth doing at all: left out, the figure
    // covered a fifth of the week.
    const estimatedShipping =
      shipping === null && revenue !== null && fees !== null ? typical : null;
    const labelCost = shipping ?? estimatedShipping;

    // What the net total needs: a price, a fee estimate, and a label cost of either kind.
    // A parcel counted at no postage at all would read as one that shipped free, and one
    // counted without its fees as one the marketplace waved through.
    const counted = revenue !== null && fees !== null && labelCost !== null;

    coverage.push({
      tracking,
      hasRevenue: revenue !== null,
      hasFees: fees !== null,
      hasShipping: shipping !== null,
      estimatedShippingEurCents: estimatedShipping,
      counted,
    });

    if (revenue !== null) {
      revenueEurCents += revenue;
      // Both or neither. Counting a sale whose fees are unknown at its full value would
      // read as one the marketplace took nothing from.
      if (fees !== null) afterFeesEurCents += revenue - fees;
    }
    // Only ever what was actually paid. An estimate in here would be money nobody spent.
    if (shipping !== null) shippingEurCents += shipping;
    if (counted) netEurCents += revenue - fees - labelCost;
  }

  // Counted off the breakdown rather than tallied alongside it. Two counters walking the
  // same parcels are two chances to disagree, and the screen now shows both at once.
  const covering = (states: (parcel: ParcelCoverage) => boolean): number =>
    coverage.reduce((total, parcel) => total + (states(parcel) ? 1 : 0), 0);

  return {
    revenueEurCents,
    afterFeesEurCents,
    shippingEurCents,
    netEurCents,
    parcels: trackings.length,
    revenueKnown: covering((parcel) => parcel.hasRevenue),
    afterFeesKnown: covering((parcel) => parcel.hasRevenue && parcel.hasFees),
    shippingKnown: covering((parcel) => parcel.hasShipping),
    netKnown: covering((parcel) => parcel.counted),
    netEstimated: covering((parcel) => parcel.estimatedShippingEurCents !== null),
    coverage,
  };
}

/**
 * Spanish money: a dot every three digits, a comma before the cents.
 *
 * The sign is taken off first and put back in front. Splitting a negative into euros and
 * cents gives two negatives -- -150 would be "-2" and "-50" -- and printing both reads as
 * neither the right amount nor a loss.
 */
export function formatEur(totalCents: number): string {
  const sign = totalCents < 0 ? '-' : '';
  const magnitude = Math.abs(totalCents);
  const whole = Math.floor(magnitude / 100);
  const fraction = String(magnitude % 100).padStart(2, '0');
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${sign}${grouped},${fraction} €`;
}
