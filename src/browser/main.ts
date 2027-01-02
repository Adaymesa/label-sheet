/**
 * Composition root for the browser app.
 *
 * Everything here is wiring and DOM. The domain logic (Code 128, extraction, barcode
 * geometry) lives in ../ and is covered by unit tests against real label PDFs.
 */
import workerSource from 'virtual:pdf-worker';
import cmaps from 'virtual:cmaps';
import { configurePdf, readPdfText, PdfReadError } from '../pdfText.js';
import { extractLabel } from '../extractLabel.js';
import { barcodeSvg } from '../barcodeSvg.js';
import { parseTrackingNumber } from '../trackingNumber.js';
import { buildSheetPdf, canEncode, type InkImage, type SheetRow } from '../pdf.js';
import {
  formatEur,
  OrderExportError,
  parseOrderExport,
  totalsFor,
  type OrderMoney,
  type ParcelCoverage,
} from '../orders.js';
import { coverageLine, describeParcel, netCoverageLine } from '../moneyGaps.js';
import {
  ALL_DAYS,
  dayKey,
  formatDay,
  groupByDay,
  selectedLabels,
  WINDOW_DAYS,
  type DatedLabel,
  type DayGroup,
} from '../queue.js';
import { isPdf, labelFilesToRead, type LoadScope } from '../folderLoad.js';
import { markPrinted, printedAt, type PrintedRecord } from '../printed.js';
import { loadPrinted, savePrinted } from './printedStore.js';
import {
  ensureReadable,
  folderPickingSupported,
  listFolder,
  pickFolder,
  readFile,
  type FolderOutcome,
} from './folderAccess.js';
import { clearFolder, loadFolder, saveFolder } from './folderStore.js';
import type { CustomsCategory } from '../types.js';

const base64ToBytes = (b64: string): Uint8Array => {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
};

// pdf.js insists on a worker; build one from the source inlined into this page so the
// app stays a single file with no network access.
configurePdf({
  workerSrc: URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' })),
  cMaps: {
    async get(name) {
      const b64 = cmaps[name];
      return b64 ? base64ToBytes(b64) : null;
    },
  },
});

interface Failure {
  readonly sourceName: string;
  readonly reason: string;
}

const labels: DatedLabel[] = [];

/**
 * What the orders exported from the Correos order filler say each parcel was worth.
 *
 * Empty until such a file turns up, and the figures stay off screen until then: an
 * unexplained zero would be worse than no number at all.
 */
let orderMoney: ReadonlyMap<string, OrderMoney> = new Map();
const failures: Failure[] = [];

/** Days whose labels are on the sheet. Selecting a day takes all of it. */
const selectedDays = new Set<string>();

/** Tracking codes unticked by hand. Held apart from the day so re-selecting a day is whole. */
const excluded = new Set<string>();

/**
 * What has been printed before, as far as this browser knows. Advisory: it marks a row
 * and never decides one, so an empty record only ever costs a badge.
 */
let printedRecord: PrintedRecord = loadPrinted(Date.now());

/**
 * How far back the days on offer reach. A week by default; everything once she has asked
 * for everything, so a folder loaded in full is not then hidden by the week's window.
 */
let windowDays: number = WINDOW_DAYS;

/** The folder the labels are in, once she has pointed at one. */
let labelsFolder: FileSystemDirectoryHandle | null = null;

/**
 * One load at a time, whichever way it was started.
 *
 * Reading is a sequence of awaits over shared state and one progress bar, so two runs
 * interleaving leaves the bar owned by whichever finishes first while the other is still
 * going. Guarding only the folder buttons was not enough: a drop lands on the same loop.
 */
let loading = false;

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};

const dropzone = $<HTMLDivElement>('dropzone');
const days = $<HTMLDivElement>('days');
const folder = $<HTMLDivElement>('folder');
const folderPick = $<HTMLButtonElement>('folderPick');
const folderKnown = $<HTMLDivElement>('folderKnown');
const folderName = $<HTMLElement>('folderName');
const folderWeek = $<HTMLButtonElement>('folderWeek');
const folderAll = $<HTMLButtonElement>('folderAll');
const folderChange = $<HTMLButtonElement>('folderChange');
const folderNote = $<HTMLParagraphElement>('folderNote');
const picker = $<HTMLInputElement>('picker');
const sheet = $<HTMLDivElement>('sheet');
const problems = $<HTMLDivElement>('problems');
const empty = $<HTMLParagraphElement>('empty');
const summary = $<HTMLParagraphElement>('summary');
const printButton = $<HTMLButtonElement>('print');
const downloadButton = $<HTMLButtonElement>('download');
const money = $<HTMLDivElement>('money');
const moneyRevenue = $<HTMLElement>('moneyRevenue');
const moneyRevenueOf = $<HTMLElement>('moneyRevenueOf');
const moneyAfterFees = $<HTMLElement>('moneyAfterFees');
const moneyAfterFeesOf = $<HTMLElement>('moneyAfterFeesOf');
const moneyShipping = $<HTMLElement>('moneyShipping');
const moneyShippingOf = $<HTMLElement>('moneyShippingOf');
const moneyNet = $<HTMLElement>('moneyNet');
const moneyNetOf = $<HTMLElement>('moneyNetOf');
const moneyNetBlocks = $<HTMLDivElement>('moneyNetBlocks');
const moneyNetBlocksWrap = $<HTMLDivElement>('moneyNetBlocksWrap');
const moneyTip = $<HTMLElement>('moneyTip');

/**
 * Which of the three states a parcel's square is in.
 *
 * Filled: the price, the fees and the label cost are all this parcel's own. Half-filled:
 * it is in the figure, on a label cost borrowed from the other parcels. Hollow: the figure
 * could not use it, and what it is missing is in the tooltip.
 */
const state = (parcel: ParcelCoverage): string => {
  if (parcel.estimatedShippingEurCents !== null) return 'money-block is-estimated';
  return parcel.counted ? 'money-block is-counted' : 'money-block';
};

/**
 * The tooltip under the squares, put where the square is.
 *
 * Centred on the square, then pulled back inside the card. It has to be free to sit left
 * of its own column: the squares are in the last of the four figures, hard against the
 * right-hand edge, and a line of words is wider than the column it belongs to. Measured
 * after it is shown, because a hidden element has no width.
 */
const showTip = (block: HTMLElement): void => {
  moneyTip.textContent = block.getAttribute('aria-label');
  moneyTip.hidden = false;

  // Everything is in the coordinates the tooltip is positioned in: pixels from the left
  // of the column the squares are in, which is what `left` means for it.
  const anchor = moneyNetBlocksWrap.getBoundingClientRect().left;
  const card = money.getBoundingClientRect();
  const padding = parseFloat(getComputedStyle(money).paddingLeft);
  const centred = block.offsetLeft + block.offsetWidth / 2 - moneyTip.offsetWidth / 2;
  const leftmost = card.left + padding - anchor;
  const rightmost = card.right - padding - moneyTip.offsetWidth - anchor;
  // The floor is applied last, so a tooltip too wide for the whole card lines up with the
  // card's left edge and runs off to the right rather than off to the left.
  moneyTip.style.left = `${Math.round(Math.max(leftmost, Math.min(centred, rightmost)))}px`;
};

const hideTip = (): void => {
  moneyTip.hidden = true;
};

const clearButton = $<HTMLButtonElement>('clear');
const showTracking = $<HTMLInputElement>('showTracking');
const showTrackingLabel = $<HTMLLabelElement>('showTrackingLabel');
const printHint = $<HTMLParagraphElement>('printHint');
const progress = $<HTMLDivElement>('progress');
const progressBar = $<HTMLDivElement>('progressBar');
const progressText = $<HTMLParagraphElement>('progressText');
const byHandForm = $<HTMLFormElement>('byHandForm');
const byHandCode = $<HTMLInputElement>('byHandCode');
const byHandName = $<HTMLInputElement>('byHandName');
const byHandError = $<HTMLParagraphElement>('byHandError');

/**
 * Two columns of roughly 34mm rows on an A4 page with 11mm margins.
 * Only used to tell the user how much paper to expect.
 */
const PARCELS_PER_PAGE = 16;

/**
 * Yield so the progress bar paints between files.
 *
 * requestAnimationFrame alone is not enough: browsers stop firing it in a background or
 * occluded tab, which would stall the whole run the moment she switches tabs. Race it
 * against a timer so work always continues.
 */
const yieldToBrowser = (): Promise<void> =>
  new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    requestAnimationFrame(finish);
    setTimeout(finish, 50);
  });

/**
 * Run one loading operation, and only one.
 *
 * Every way of getting labels onto the page goes through here -- a drop, the file picker,
 * a folder read -- so there is a single owner of `loading` rather than a flag each caller
 * remembers to set. A second attempt while one is running is dropped rather than queued:
 * the work is idempotent, and the honest answer to a double click is to ignore it.
 */
async function runExclusive(work: () => Promise<void>): Promise<void> {
  if (loading) return;
  loading = true;
  renderFolder();
  try {
    await work();
  } finally {
    loading = false;
    renderFolder();
  }
}

/** Reads an order export, or reports why it could not be read. */
function applyOrderExport(text: string, sourceName: string): void {
  try {
    orderMoney = parseOrderExport(text);
  } catch (error) {
    failures.push({
      sourceName,
      reason: error instanceof OrderExportError ? error.message : 'Could not read that file.',
    });
  }
}

const isJson = (name: string): boolean => /\.json$/i.test(name);

/** What the Correos order filler calls the file it exports beside the labels. */
const ORDER_EXPORT_NAME = 'orders.json';

async function addFiles(files: readonly File[]): Promise<void> {
  // An order export can be dropped on with the labels rather than sitting in the folder.
  for (const file of files.filter((f) => isJson(f.name))) {
    applyOrderExport(await file.text(), file.name);
  }

  const pdfs = files.filter((f) => isPdf(f.name));
  const rejected = files.filter((f) => !pdfs.includes(f) && !isJson(f.name));
  for (const file of rejected) {
    failures.push({ sourceName: file.name, reason: 'Not a PDF file.' });
  }

  // Reading is sequential and can take a few seconds for a big batch, so show progress
  // rather than leaving the page looking frozen.
  const showProgress = pdfs.length > 1;
  if (showProgress) {
    progress.hidden = false;
    progressBar.style.width = '0%';
    progressText.textContent = `Reading ${pdfs.length} labels...`;
    await yieldToBrowser();
  }

  let done = 0;
  for (const file of pdfs) {
    if (showProgress) {
      progressText.textContent = `Reading label ${done + 1} of ${pdfs.length}`;
      progressBar.style.width = `${(done / pdfs.length) * 100}%`;
      await yieldToBrowser();
    }
    done++;

    if (labels.some((l) => l.label.sourceName === file.name)) continue;
    try {
      const page = await readPdfText(new Uint8Array(await file.arrayBuffer()));
      const result = extractLabel(page, file.name);
      if (result.ok) {
        if (labels.some((l) => l.label.tracking === result.label.tracking)) {
          failures.push({
            sourceName: file.name,
            reason: `Already on the sheet (${result.label.tracking}).`,
          });
        } else {
          // The download time, which is when the label was made. It comes free with the
          // file, so the pile sorts itself into days without opening anything.
          labels.push({ label: result.label, madeAt: file.lastModified });
        }
      } else {
        failures.push({ sourceName: result.sourceName, reason: result.reason });
      }
    } catch (error) {
      const reason =
        error instanceof PdfReadError ? error.message : `Could not read this file: ${String(error)}`;
      failures.push({ sourceName: file.name, reason });
    }
  }

  progress.hidden = true;
  selectADayIfNoneChosen();
  render();
}

/**
 * Open on today's batch, which is the run being prepared nine times out of ten.
 *
 * Only ever fills an empty selection, so it cannot undo a choice already made -- adding
 * more files to a sheet leaves the days she picked alone. When nothing arrived today
 * the newest day stands in, because an empty sheet after a drop reads as a failure.
 */
function selectADayIfNoneChosen(): void {
  if (selectedDays.size > 0) return;
  const now = Date.now();
  const groups = groupByDay(labels, now, windowDays);
  const today = dayKey(now);
  const opening = groups.find((g) => g.day === today) ?? groups[0];
  if (opening) selectedDays.add(opening.day);
}

/**
 * Wording for the customs badge. Short on purpose: it shares a line with the recipient
 * name in a half-width column, and these mirror the captions printed on the CN22 form.
 */
const CATEGORY_TEXT: Readonly<Record<CustomsCategory, string>> = {
  gift: 'Gift',
  'commercial-sample': 'Sample',
  merchandise: 'Merch.',
  documents: 'Docs',
  'returned-goods': 'Returned',
  other: 'Other',
};

/**
 * The day chips, built from the labels rather than a fixed 1/2/3/7 -- a day with nothing
 * in it is never offered, and every day offered has something behind it.
 */
function renderDays(groups: readonly DayGroup[], today: string): void {
  days.replaceChildren();

  const kept = groups.reduce((n, group) => n + group.labels.length, 0);
  const older = labels.length - kept;

  // Still shown when every day is empty: dropping a folder of nothing but old labels is
  // the one case where the note is the only thing that explains the blank page.
  days.hidden = groups.length === 0 && older === 0;

  for (const group of groups) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'day';
    const on = selectedDays.has(group.day);
    chip.setAttribute('aria-pressed', String(on));

    const name = document.createElement('span');
    name.textContent = formatDay(group.day, today);

    const count = document.createElement('span');
    count.className = 'day-count';
    count.textContent = String(group.labels.length);

    chip.append(name, count);
    chip.addEventListener('click', () => {
      if (selectedDays.has(group.day)) selectedDays.delete(group.day);
      else {
        selectedDays.add(group.day);
        // Taking a day means taking all of it. Anything unticked in it last time starts
        // ticked again, so re-selecting a day never hides a parcel behind old state.
        for (const dated of group.labels) excluded.delete(dated.label.tracking);
      }
      render();
    });

    days.append(chip);
  }

  // Dropping the whole Downloads folder is the intended gesture, so most of what arrives
  // is older than the week on offer. Say how many were left out: a label that vanishes
  // with nothing said reads as the app having lost it.
  if (older > 0) {
    const note = document.createElement('p');
    note.className = 'days-note';
    note.textContent =
      older === 1
        ? '1 label older than a week, not shown'
        : `${older} labels older than a week, not shown`;
    days.append(note);
  }
}

function render(): void {
  const now = Date.now();
  const today = dayKey(now);
  const groups = groupByDay(labels, now, windowDays);

  renderDays(groups, today);

  // Everything in a chosen day is on the sheet; the unticked ones stay visible, dimmed,
  // so a change of mind costs one click. `chosen` is what actually reaches paper.
  const shown = selectedLabels(groups, selectedDays, new Set());
  const chosen = selectedLabels(groups, selectedDays, excluded);

  sheet.replaceChildren();

  for (const dated of shown) {
    const label = dated.label;
    const isExcluded = excluded.has(label.tracking);

    // The parcel is the control. One idea, one gesture, a target the size of the card --
    // rather than a checkbox to tick and a cross to press that both meant "not this one".
    const row = document.createElement('article');
    row.className = isExcluded ? 'parcel excluded' : 'parcel';
    row.tabIndex = 0;
    row.setAttribute('role', 'checkbox');
    row.setAttribute('aria-checked', String(!isExcluded));
    // A hand-entered parcel has neither name nor destination, and "Print , " helps nobody.
    const described =
      [label.recipient, label.destination].filter(Boolean).join(', ') || label.tracking;
    row.setAttribute('aria-label', `Print ${described}`);

    const name = document.createElement('h2');
    name.className = 'parcel-name';
    const who = document.createElement('span');
    who.className = 'parcel-who';
    who.textContent = label.recipient;
    if (label.recipient) name.append(who);

    // Only when the label actually carries a customs declaration. No badge is the right
    // answer for a domestic parcel, and for a category we could not read.
    if (label.category) {
      const tag = document.createElement('span');
      tag.className = 'parcel-tag';
      tag.dataset['category'] = label.category;
      tag.textContent = CATEGORY_TEXT[label.category];
      name.append(tag);
    }
    // Nothing to say: no name, no customs badge. Leave the line out rather than empty.
    name.hidden = name.childElementCount === 0;

    const meta = document.createElement('p');
    meta.className = 'parcel-meta';
    meta.textContent = [label.destination, label.weight].filter(Boolean).join('  \u00b7  ');
    // A hand-entered parcel has neither, and an empty line still takes up space.
    meta.hidden = meta.textContent === '';

    // Says so, does nothing about it. Printing a label twice is sometimes exactly what
    // she wants -- a torn sticker, a jam -- so this warns and never decides.
    const printedTime = printedAt(printedRecord, label.tracking);
    if (printedTime !== null) {
      const badge = document.createElement('span');
      badge.className = 'parcel-printed';
      badge.textContent = `Printed ${formatDay(dayKey(printedTime), today)}`;
      meta.append(badge);
    }

    const code = document.createElement('div');
    code.className = 'parcel-barcode';
    code.innerHTML = barcodeSvg(label.tracking).svg;

    // Off by default, but a printed tracking number is the only fallback if a scan fails.
    const tracking = document.createElement('p');
    tracking.className = 'parcel-tracking';
    tracking.textContent = label.tracking;
    tracking.hidden = !showTracking.checked;

    // Shows the state; it is not a second thing to aim at. Dimming alone would leave
    // "is this one on?" to be judged from a shade of grey.
    const state = document.createElement('span');
    state.className = 'parcel-state';
    state.setAttribute('aria-hidden', 'true');
    state.textContent = isExcluded ? '' : '\u2713';

    const toggle = (): void => {
      if (isExcluded) excluded.delete(label.tracking);
      else excluded.add(label.tracking);
      render();
    };

    row.addEventListener('click', toggle);
    row.addEventListener('keydown', (event) => {
      if (event.key !== ' ' && event.key !== 'Enter') return;
      event.preventDefault(); // Space scrolls the page otherwise.
      toggle();
    });

    row.append(name, meta, code, tracking, state);
    sheet.append(row);
  }

  problems.replaceChildren();
  if (failures.length > 0) {
    const heading = document.createElement('h2');
    heading.textContent =
      failures.length === 1 ? '1 label could not be added' : `${failures.length} labels could not be added`;

    const list = document.createElement('ul');
    for (const failure of failures) {
      const item = document.createElement('li');
      const file = document.createElement('span');
      file.className = 'problem-file';
      file.textContent = failure.sourceName;
      item.append(file, document.createTextNode(` \u2014 ${failure.reason}`));
      list.append(item);
    }

    const note = document.createElement('p');
    note.className = 'problem-note';
    note.textContent = 'Print these ones the way you normally do.';

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'ghost';
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => {
      failures.length = 0;
      render();
    });

    problems.append(heading, list, note, dismiss);
  }

  const loaded = labels.length;
  const count = chosen.length;

  empty.hidden = loaded > 0;
  clearButton.hidden = loaded === 0 && failures.length === 0;
  showTrackingLabel.hidden = loaded === 0;
  document.body.classList.toggle('has-labels', loaded > 0);

  // The button carries the number, because it is the last thing read before paper is
  // committed. The summary says how many of what is on screen that is.
  printButton.disabled = count === 0;
  downloadButton.disabled = count === 0;
  printButton.textContent = count === 1 ? 'Print 1 label' : `Print ${count} labels`;

  // Only ever about the parcels that are actually going out, so it tracks the ticking.
  const totals = totalsFor(
    chosen.map((dated) => dated.label.tracking),
    orderMoney,
  );
  money.hidden = orderMoney.size === 0 || count === 0;

  // A total of nothing is not zero. "0,00" reads as a figure -- the marketplace took
  // nothing, the labels were free -- when what is true is that nobody knows yet. The
  // domain is careful about this; it would be thrown away here by formatting it.
  const figure = (cents: number, known: number): string =>
    known === 0 ? '\u2014' : formatEur(cents);

  moneyRevenue.textContent = figure(totals.revenueEurCents, totals.revenueKnown);
  moneyAfterFees.textContent = figure(totals.afterFeesEurCents, totals.afterFeesKnown);
  moneyShipping.textContent = figure(totals.shippingEurCents, totals.shippingKnown);
  moneyNet.textContent = figure(totals.netEurCents, totals.netKnown);
  // What each figure is counted over, in words, from the module that owns that wording.
  // A partial total that looks complete is worse than no total, and these come from a
  // separate export that can easily be a day out of date.
  moneyRevenueOf.textContent = coverageLine(totals.revenueKnown, totals.parcels);
  moneyAfterFeesOf.textContent = coverageLine(totals.afterFeesKnown, totals.parcels);
  moneyShippingOf.textContent = coverageLine(totals.shippingKnown, totals.parcels);
  moneyNetOf.textContent = netCoverageLine(totals);

  // Coloured only when there is a figure to colour, and red only for a real loss. A dash
  // is neither, and nor is a total of nothing.
  moneyNet.classList.toggle('is-figure', totals.netKnown > 0);
  moneyNet.classList.toggle('is-loss', totals.netKnown > 0 && totals.netEurCents < 0);

  // One square per parcel, in the order they will print, so a gap in the figure above can
  // be pointed at instead of only counted. The count beside them comes from the same
  // breakdown, so the two cannot drift apart.
  //
  // Named by recipient rather than tracking: the tracking is there too, but "Ana Ruiz" is
  // what tells her which parcel this is without going and looking it up.
  const recipients = new Map(chosen.map((dated) => [dated.label.tracking, dated.label.recipient]));

  // A colour says how the parcel went in. It cannot say whose it is or which of its
  // figures are its own, and those are the two things worth knowing, so each square
  // carries them in words -- the same words the tooltip shows and a screen reader reads.
  //
  // Buttons rather than decoration, because the words have to be reachable without a
  // mouse. Only the first is in the tab order; the arrow keys walk the rest, so a week of
  // a hundred and seventy parcels is one stop on the way down the page rather than a
  // hundred and seventy.
  moneyNetBlocks.replaceChildren(
    ...totals.coverage.map((parcel, index) => {
      const block = document.createElement('button');
      block.type = 'button';
      block.className = state(parcel);
      block.tabIndex = index === 0 ? 0 : -1;
      block.setAttribute('aria-label', describeParcel(parcel, recipients));
      return block;
    }),
  );
  // The squares it describes have just been replaced, so whatever it was pointing at is
  // gone. It comes back on the next hover.
  hideTip();

  const pages = Math.ceil(count / PARCELS_PER_PAGE);
  const parcels =
    count === shown.length
      ? `${count === 1 ? '1 parcel' : `${count} parcels`}`
      : `${count} of ${shown.length} parcels`;
  summary.textContent =
    count === 0
      ? shown.length === 0
        ? ''
        : `Nothing ticked  \u00b7  ${shown.length} on screen`
      : `${parcels}  \u00b7  ${pages === 1 ? '1 page' : `${pages} pages`}`;
}

dropzone.addEventListener('click', () => picker.click());
dropzone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    picker.click();
  }
});

picker.addEventListener('change', () => {
  void runExclusive(() => addFiles([...(picker.files ?? [])]));
  picker.value = '';
});

for (const type of ['dragenter', 'dragover'] as const) {
  dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    dropzone.classList.add('over');
  });
}
for (const type of ['dragleave', 'drop'] as const) {
  dropzone.addEventListener(type, () => dropzone.classList.remove('over'));
}
dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  void runExclusive(() => addFiles([...(event.dataTransfer?.files ?? [])]));
});

// Dropping anywhere on the page works, but never let a stray drop navigate away.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (event) => {
  event.preventDefault();
  void runExclusive(() => addFiles([...(event.dataTransfer?.files ?? [])]));
});

/**
 * Add a parcel from a tracking number alone, for when Correos has made the label but
 * will not hand over the PDF.
 *
 * The barcode is regenerated from the number either way, so a typed number produces the
 * same symbol a PDF would have. What is missing is the PDF's guarantee that the number
 * is right, which is why parseTrackingNumber checks the S10 check digit before we get
 * here. Name, destination and weight stay empty rather than invented.
 */
byHandForm.addEventListener('submit', (event) => {
  event.preventDefault();

  const parsed = parseTrackingNumber(byHandCode.value);
  if (!parsed.ok) {
    byHandError.textContent = parsed.reason;
    byHandError.hidden = false;
    byHandCode.focus();
    return;
  }

  if (labels.some((l) => l.label.tracking === parsed.tracking)) {
    byHandError.textContent = `${parsed.tracking} is already on the sheet.`;
    byHandError.hidden = false;
    byHandCode.select();
    return;
  }

  const madeAt = Date.now();
  labels.push({
    label: {
      tracking: parsed.tracking,
      recipient: byHandName.value.trim(),
      destination: '',
      weight: null,
      category: null,
      sourceName: parsed.tracking,
    },
    madeAt,
  });

  // Typing a number is an explicit request for that parcel, so it has to appear whatever
  // was selected beforehand. selectADayIfNoneChosen is not enough: it only fills an empty
  // selection, so with another day already on, this one would land on a day that is
  // switched off and the sheet would stay empty.
  selectedDays.add(dayKey(madeAt));
  excluded.delete(parsed.tracking);

  byHandError.hidden = true;
  byHandCode.value = '';
  byHandName.value = '';
  byHandCode.focus();
  render();
});

// Clear a stale complaint as soon as the number is being corrected.
byHandCode.addEventListener('input', () => {
  byHandError.hidden = true;
});

/**
 * The squares answer to a pointer, to the keyboard and to a finger.
 *
 * Delegated to the row rather than bound to each square, because the squares are thrown
 * away and rebuilt every time a label is ticked or a day is picked: a listener each would
 * be a hundred and seventy to hang up again on every render.
 */
const blockAt = (target: EventTarget | null): HTMLElement | null =>
  target instanceof Element ? target.closest<HTMLElement>('.money-block') : null;

moneyNetBlocks.addEventListener('pointerover', (event) => {
  const block = blockAt(event.target);
  if (block) showTip(block);
});

// Only when the pointer has left the squares altogether, and not out from under a square
// that still has the keyboard's attention.
moneyNetBlocks.addEventListener('pointerleave', () => {
  if (!moneyNetBlocks.contains(document.activeElement)) hideTip();
});

moneyNetBlocks.addEventListener('focusin', (event) => {
  const block = blockAt(event.target);
  if (block) showTip(block);
});
moneyNetBlocks.addEventListener('focusout', () => hideTip());

// A tap is the case the browser's own tooltip abandons entirely: no hover to wait for and,
// in Safari, no focus either. The tap itself puts the words up, and the next tap anywhere
// else takes them down again.
moneyNetBlocks.addEventListener('click', (event) => {
  const block = blockAt(event.target);
  if (block) showTip(block);
});
document.addEventListener('pointerdown', (event) => {
  if (!blockAt(event.target)) hideTip();
});

// One square in the tab order and the arrows for the rest: the standard way round a row of
// many small things, and the only way a week of them is not a hundred and seventy stops on
// the way down the page.
moneyNetBlocks.addEventListener('keydown', (event) => {
  const block = blockAt(event.target);
  if (!block) return;
  if (event.key === 'Escape') {
    hideTip();
    return;
  }

  const squares = [...moneyNetBlocks.children].filter(
    (child): child is HTMLElement => child instanceof HTMLElement,
  );
  const from = squares.indexOf(block);
  const to =
    event.key === 'ArrowRight' || event.key === 'ArrowDown'
      ? from + 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
        ? from - 1
        : event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? squares.length - 1
            : from;
  // Off either end is a stop, not a wrap: these are in the order they will print, and
  // jumping from the last parcel of the week back to the first reads as a glitch.
  const next = squares[to];
  if (to === from || next === undefined) return;

  event.preventDefault();
  block.tabIndex = -1;
  next.tabIndex = 0;
  next.focus();
});

showTracking.addEventListener('change', render);

/**
 * Embedded in an iframe (a preview pane, say) the browser blocks window.print(), and the
 * button would just look broken. Say so instead, and offer the keyboard shortcut.
 */
const isEmbedded = (): boolean => {
  try {
    return window.self !== window.top;
  } catch {
    return true; // cross-origin parent — definitely embedded
  }
};

const isMac = /mac/i.test(navigator.platform || navigator.userAgent);
$<HTMLElement>('printKey').textContent = isMac ? 'Cmd' : 'Ctrl';

/**
 * Draws a name no standard PDF font can spell, so the PDF can place it as a picture.
 *
 * Embedding a font that covers Japanese would add megabytes to a page that has to stay
 * one downloadable file. Two names in a folder of two hundred need this, so they are
 * drawn here, where the browser already has the glyphs, and handed over as one bit per
 * pixel -- black or nothing, which is all a printed name is.
 */
function inkImage(text: string, heightMm: number): InkImage {
  const pxPerMm = 12; // well past any printer, and still only a few kB at this size
  const emPx = Math.round(heightMm * pxPerMm);
  const canvas = document.createElement('canvas');
  const measuring = canvas.getContext('2d');
  if (!measuring) throw new Error('no 2d canvas context');

  const font = `700 ${emPx}px ui-sans-serif, -apple-system, BlinkMacSystemFont, sans-serif`;
  measuring.font = font;
  const widthPx = Math.max(1, Math.ceil(measuring.measureText(text).width));
  const heightPx = Math.ceil(emPx * 1.3);

  canvas.width = widthPx;
  canvas.height = heightPx;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no 2d canvas context');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, widthPx, heightPx);
  ctx.fillStyle = '#000';
  ctx.font = font;
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(text, 0, emPx);

  const { data } = ctx.getImageData(0, 0, widthPx, heightPx);
  const rowBytes = Math.ceil(widthPx / 8);
  const bits = new Uint8Array(rowBytes * heightPx);
  for (let y = 0; y < heightPx; y++) {
    for (let x = 0; x < widthPx; x++) {
      // Anything darker than mid grey becomes ink; there is no grey on this page.
      if (data[(y * widthPx + x) * 4]! < 128) {
        bits[y * rowBytes + (x >> 3)]! |= 0x80 >> (x & 7);
      }
    }
  }
  return { widthPx, heightPx, bits, heightMm: heightPx / pxPerMm };
}

/** The rows the PDF draws, in the order the sheet shows them. */
function sheetRows(chosen: readonly DatedLabel[]): SheetRow[] {
  return chosen.map(({ label }) => ({
    name: label.recipient === '' || canEncode(label.recipient)
      ? label.recipient
      : inkImage(label.recipient, 3.9),
    meta: [label.destination, label.weight].filter(Boolean).join('  \u00b7  '),
    tracking: label.tracking,
    tag: label.category
      ? { text: CATEGORY_TEXT[label.category], filled: label.category === 'merchandise' }
      : null,
  }));
}

downloadButton.addEventListener('click', () => {
  const chosen = selectedLabels(
    groupByDay(labels, Date.now(), windowDays),
    selectedDays,
    excluded,
  );
  if (chosen.length === 0) return;

  const pdf = buildSheetPdf(sheetRows(chosen));
  const url = URL.createObjectURL(new Blob([pdf], { type: 'application/pdf' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `label-sheet-${dayKey(Date.now())}.pdf`;
  link.click();
  // Let the download start before the blob goes away.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
});

printButton.addEventListener('click', () => {
  if (isEmbedded()) {
    printHint.hidden = false;
    return;
  }

  const now = Date.now();
  const chosen = selectedLabels(groupByDay(labels, now, windowDays), selectedDays, excluded);

  try {
    window.print();
  } catch {
    printHint.hidden = false;
    return;
  }

  // Recorded on the way to the printer, not on the way back: `afterprint` fires whether
  // the dialog was accepted or cancelled, so it can tell us nothing this does not. A jam
  // is answered by printing the day again, which is the same gesture as printing it.
  printedRecord = markPrinted(
    printedRecord,
    chosen.map((dated) => dated.label.tracking),
    now,
  );
  savePrinted(printedRecord);
  render();
});
clearButton.addEventListener('click', () => {
  labels.length = 0;
  failures.length = 0;
  selectedDays.clear();
  excluded.clear();
  windowDays = WINDOW_DAYS;
  render();
});

// --- the labels folder ------------------------------------------------------------
//
// Pointing at the folder once and then asking for a week or the lot, rather than picking
// files out of Downloads by hand every time. The folder is remembered; permission to read
// it is not, which is why every path back into it starts from a button she pressed.

/** Every way this can fail, said plainly. Nothing here is a stack trace. */
function noteFor(outcome: FolderOutcome): string {
  switch (outcome.kind) {
    case 'unsupported':
      return 'This browser cannot open a folder. Drag the labels on instead -- everything else works the same.';
    case 'cancelled':
      // Chrome refuses Downloads itself and says so in its own dialog, which reaches us
      // as a cancellation. Worth saying, because the obvious folder is the blocked one.
      return 'No folder chosen. Note that Chrome will not hand over the Downloads folder itself -- point this at a folder inside it, such as Downloads/labels.';
    case 'blocked':
      return 'The browser will not give a page that folder. Downloads, Desktop, Documents and your home folder are all refused; a folder inside one of them is fine.';
    case 'denied':
      return 'Permission to read that folder was not given. Press the button again to be asked once more.';
    case 'gone':
      return 'That folder has moved or been deleted. Choose it again.';
    case 'failed':
      return `Could not read that folder: ${outcome.reason}`;
  }
}

function showNote(text: string): void {
  folderNote.textContent = text;
  folderNote.hidden = false;
}

function renderFolder(): void {
  folder.hidden = !folderPickingSupported();
  folderPick.hidden = labelsFolder !== null;
  folderKnown.hidden = labelsFolder === null;
  if (labelsFolder) folderName.textContent = labelsFolder.name;

  for (const button of [folderPick, folderWeek, folderAll, folderChange]) {
    button.disabled = loading;
  }
}

/**
 * Read a scope out of the remembered folder.
 *
 * Permission is asked for first and from inside the click, because a handle restored from
 * storage comes back needing it again and the browser only grants that during a gesture.
 * A folder that has since moved forgets itself rather than failing the same way forever.
 */
async function loadFromFolder(scope: LoadScope): Promise<void> {
  if (!labelsFolder) return;

  const readable = await ensureReadable(labelsFolder);
  if (readable.kind !== 'ok') {
    if (readable.kind === 'gone') {
      labelsFolder = null;
      await clearFolder();
    }
    showNote(noteFor(readable));
    return;
  }

  const listed = await listFolder(readable.handle);
  if (listed.kind !== 'ok') {
    if (listed.kind === 'gone') {
      labelsFolder = null;
      await clearFolder();
    }
    showNote(noteFor(listed));
    return;
  }

  // The order filler writes its export beside the labels. Read before anything decides
  // there is nothing to load: what the parcels were worth does not depend on which of
  // them are in scope, and the scope can perfectly well be empty while the figures are
  // not. Absent is the normal case and says nothing; present and unreadable is reported.
  const exportFile = await readFile(readable.handle, ORDER_EXPORT_NAME);
  if (exportFile) applyOrderExport(await exportFile.text(), ORDER_EXPORT_NAME);

  const unreadable = listed.skipped > 0 ? ` (${listed.skipped} could not be read)` : '';
  const wanted = labelFilesToRead(listed.entries, scope, Date.now(), WINDOW_DAYS);
  if (wanted.length === 0) {
    // Said before the window is widened: nothing was added, so nothing should move.
    showNote(
      listed.entries.length === 0
        ? `No PDFs in ${readable.handle.name}${unreadable}.`
        : `Nothing from the last week in ${readable.handle.name}${unreadable}. Try Everything.`,
    );
    return;
  }

  // Asking for everything widens the days on offer to match, or the folder would be read
  // in full and then mostly hidden behind the week's window. Narrowing back drops the days
  // that have left it, so they are not still selected if it widens again later.
  windowDays = scope === 'all' ? ALL_DAYS : WINDOW_DAYS;
  if (scope !== 'all') {
    const offered = new Set(groupByDay(labels, Date.now(), windowDays).map((g) => g.day));
    for (const day of [...selectedDays]) if (!offered.has(day)) selectedDays.delete(day);
  }

  // A file can be moved or cleaned up between listing the folder and opening it; those
  // come back null and are dropped rather than failing the whole load.
  const opened = await Promise.all(wanted.map((entry) => readFile(readable.handle, entry.name)));
  const files = opened.filter((file): file is File => file !== null);
  const vanished = opened.length - files.length;

  showNote(
    `Read ${files.length} label${files.length === 1 ? '' : 's'} from ${readable.handle.name}` +
      (vanished > 0 ? ` (${vanished} could not be opened)` : '') +
      unreadable +
      '.',
  );

  await addFiles(files);
}

async function chooseFolder(): Promise<void> {
  const picked = await pickFolder();
  if (picked.kind !== 'ok') {
    showNote(noteFor(picked));
    return;
  }

  labelsFolder = picked.handle;
  await saveFolder(picked.handle);
  folderNote.hidden = true;
  renderFolder();
}

folderPick.addEventListener('click', () => void runExclusive(chooseFolder));
folderChange.addEventListener('click', () => void runExclusive(chooseFolder));
folderWeek.addEventListener('click', () => void runExclusive(() => loadFromFolder('week')));
folderAll.addEventListener('click', () => void runExclusive(() => loadFromFolder('all')));

/**
 * Bring back the folder from last time, without asking for permission.
 *
 * Permission has to be requested from a gesture, so all this does is put the buttons back;
 * pressing one is what asks. Failing to restore is silent -- she is simply offered the
 * picker, which is what someone with no folder saved sees anyway.
 */
async function restoreFolder(): Promise<void> {
  if (!folderPickingSupported()) return;
  labelsFolder = await loadFolder();
  renderFolder();
}

render();
renderFolder();
void restoreFolder();
