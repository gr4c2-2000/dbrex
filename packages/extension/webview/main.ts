/**
 * The results webview.
 *
 * Rows are windowed: only the visible slice exists in the DOM, and pages are
 * fetched from the host as the user scrolls. The old table rendered every row
 * it was handed, which was survivable only because it was never handed more
 * than 500.
 *
 * No framework and no chart library. The whole document is this file, and
 * custom view code runs in a sandboxed frame that this document cannot be
 * reached from.
 */

import type { HostMessage, Lane, ViewDefinition, WebviewMessage } from '../src/webviewProtocol';
import { WEBVIEW_PROTOCOL } from '../src/webviewProtocol';
import { buildSandboxDocument } from '../src/sandboxDocument';
import { cellText, copyText } from '../src/cellValue';
import { MARK_COLORS, markClass, swatchClass } from '../src/marks';
import { openValueModal } from './valueModal';

declare function acquireVsCodeApi(): { postMessage(message: WebviewMessage): void };

const vscode = acquireVsCodeApi();
const PAGE = 500;
const ROW_HEIGHT = 21;
const OVERSCAN = 20;

interface State {
  columns: readonly { name: string; type: string }[];
  rowCount: number;
  connection: string;
  sql: string;
  elapsedMs: number;
  truncated: boolean;
  views: readonly ViewDefinition[];
  active: string;
  pages: Map<number, readonly (readonly unknown[])[]>;
  requested: Set<number>;
  /**
   * Column widths in pixels, measured once and then never again.
   *
   * Undefined until the first page of this result has arrived; there is
   * nothing to measure before that.
   */
  widths?: readonly number[] | undefined;
  /**
   * Rows the user has marked, by row index, to the colour they chose.
   *
   * Kept here rather than on the row element because a row element lives only
   * as long as it is on screen — which is precisely the span a mark has to
   * outlast.
   */
  marks: Map<number, number>;
  status: 'idle' | 'running' | 'ready' | 'failed';
  message?: string | undefined;
  hint?: string | undefined;
  progressRows: number;
}

function freshState(): State {
  return {
    columns: [],
    rowCount: 0,
    connection: '',
    sql: '',
    elapsedMs: 0,
    truncated: false,
    views: [],
    active: 'table',
    pages: new Map(),
    requested: new Set(),
    marks: new Map(),
    status: 'idle',
    progressRows: 0,
  };
}

/**
 * One state per lane.
 *
 * An agent and a person share this panel. They used to share one state, so an
 * agent walking a schema replaced whatever was on screen, repeatedly. Each lane
 * now keeps its own result, its own paging and its own active view, and only
 * the lane being looked at is rendered.
 */
const lanes: Record<Lane, State> = { user: freshState(), agent: freshState() };
let shown: Lane = 'user';

/** The lane currently on screen. Reassigned when the tab changes. */
let state: State = lanes[shown];

/**
 * A lane that has received something while it was not on screen.
 *
 * Marked rather than switched to. Being dragged to an agent's result mid-read is
 * the behaviour this whole split exists to remove, so the lane says it has
 * something and waits.
 */
const unread: Record<Lane, boolean> = { user: false, agent: false };

function showLane(lane: Lane): void {
  shown = lane;
  state = lanes[lane];
  unread[lane] = false;
  render();
}

let laneBarEl: HTMLElement | undefined;

/**
 * The lane tabs.
 *
 * Hidden until an agent has actually run something: a person working alone has
 * no second lane to choose between, and a tab bar for it would be furniture.
 */
function laneBar(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'bar';
  laneBarEl = el;
  if (lanes.agent.status === 'idle') {
    el.hidden = true;
    return el;
  }

  const tab = (lane: Lane, label: string): HTMLButtonElement => {
    const button = document.createElement('button');
    button.className = 'secondary';
    button.textContent = unread[lane] ? `${label} ●` : label;
    button.setAttribute('aria-pressed', String(shown === lane));
    button.addEventListener('click', () => showLane(lane));
    return button;
  };

  el.append(tab('user', 'Mine'), tab('agent', 'Agent'));
  return el;
}

/** Redraw only the lane tabs, leaving the shown lane's scroll position alone. */
function renderTabs(): void {
  const previous = laneBarEl;
  if (previous === undefined) {
    render();
    return;
  }
  previous.replaceWith(laneBar());
}

const app = document.getElementById('app')!;
const bootstrap = JSON.parse(
  document.getElementById('sandbox-bootstrap')!.textContent ?? '{}',
) as { code?: string; nonce?: string };
const sandboxSource = bootstrap.code ?? '';
const sandboxNonce = bootstrap.nonce ?? '';

/**
 * Report a blocked resource instead of letting it fail in silence.
 *
 * A content policy denial is not an exception: nothing throws, the script
 * simply never runs. That is how the view sandbox stayed broken while looking
 * like a view that drew nothing.
 *
 * Reported once per rendered view. A page that trips the policy usually trips
 * it repeatedly, and one notification per violation is its own kind of broken.
 */
let violationReported = false;

window.addEventListener('securitypolicyviolation', event => {
  if (violationReported) return;
  violationReported = true;
  const detail = `blocked by the content policy: ${event.violatedDirective}`;
  showViewProblem(detail, 'The view was not allowed to run. This is a bug in DbRex, not in your view.');
  vscode.postMessage({ type: 'viewFailed', view: state.active, message: detail });
});

/** Put a problem where the chart would have been, and nowhere else. */
function showViewProblem(headline: string, detail?: string): void {
  const host = document.getElementById('view-host');
  if (!host) return;
  const box = document.createElement('div');
  box.className = 'message error';
  box.textContent = headline;
  if (detail !== undefined) {
    const note = document.createElement('div');
    note.className = 'hint';
    note.textContent = detail;
    box.append(note);
  }
  host.replaceChildren(box);
}

window.addEventListener('message', event => apply(event.data as HostMessage));
vscode.postMessage({ type: 'ready', protocol: WEBVIEW_PROTOCOL });

function apply(message: HostMessage): void {
  if (message.type === 'hello') return;

  // Written to the lane the message names, drawn only if that is the one on
  // screen: an agent's query must not pull the view away from what is being
  // read, and must not be lost either.
  const target = lanes[message.lane];

  // Anything in the user's lane was caused by the user, so that is where they
  // are looking: switch to it. Nothing switches to the agent's lane — being
  // pulled there mid-read is what this split exists to prevent.
  if (message.lane === 'user' && shown !== 'user') {
    shown = 'user';
    state = lanes.user;
    unread.user = false;
  }

  const visible = message.lane === shown;
  if (!visible) unread[message.lane] = true;

  switch (message.type) {
    case 'running':
      target.status = 'running';
      target.connection = message.connection;
      target.sql = message.sql;
      target.progressRows = 0;
      if (visible) render();
      else renderTabs();
      return;
    case 'progress':
      target.progressRows = message.rows;
      if (visible) updateBar();
      return;
    case 'failed':
      target.status = 'failed';
      target.message = message.message;
      target.hint = message.hint;
      if (visible) render();
      else renderTabs();
      return;
    case 'result':
      target.status = 'ready';
      target.columns = message.columns;
      target.rowCount = message.rowCount;
      target.connection = message.connection;
      target.sql = message.sql;
      target.elapsedMs = message.stats.elapsedMs;
      target.truncated = message.stats.truncated;
      target.views = message.views;
      target.pages = new Map();
      target.requested = new Set();
      target.widths = undefined;
      target.marks = new Map();
      if (target.active !== 'table' && !message.views.some(v => v.name === target.active)) {
        target.active = 'table';
      }
      if (message.defaultView !== undefined
        && message.views.some(v => v.name === message.defaultView)) {
        target.active = message.defaultView;
      }
      if (visible) render();
      else renderTabs();
      return;
    case 'rows': {
      target.pages.set(Math.floor(message.offset / PAGE), message.rows);
      if (!visible) return;
      if (state.active === 'table') paintRows();
      else renderView();
      return;
    }
  }
}

// ---------------------------------------------------------------- rendering

let scroller: HTMLDivElement | undefined;
let tbody: HTMLTableSectionElement | undefined;
let topPad: HTMLTableRowElement | undefined;
let bottomPad: HTMLTableRowElement | undefined;
let tableEl: HTMLTableElement | undefined;
let colgroupEl: HTMLElement | undefined;

function render(): void {
  app.replaceChildren(laneBar(), bar(), body());
  if (state.active === 'table') paintRows();
  else renderView();
}

function bar(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'bar';

  const tab = (name: string, label: string): HTMLButtonElement => {
    const button = document.createElement('button');
    button.className = 'secondary';
    button.textContent = label;
    button.setAttribute('aria-pressed', String(state.active === name));
    button.addEventListener('click', () => {
      state.active = name;
      render();
    });
    return button;
  };

  if (state.status === 'ready') {
    el.append(tab('table', 'Table'));
    for (const view of state.views) el.append(tab(view.name, view.label));
  }

  const summary = document.createElement('span');
  summary.className = 'sql';
  if (state.status === 'running') {
    summary.append(runningDino());
    const label = document.createElement('span');
    label.className = 'running-label';
    label.textContent = state.progressRows > 0 ? `${state.progressRows} rows…` : 'running…';
    summary.append(label);
  } else if (state.status === 'ready') {
    summary.textContent =
      `${state.rowCount} row${state.rowCount === 1 ? '' : 's'}` +
      `${state.truncated ? ' (truncated)' : ''} · ${state.elapsedMs}ms · ${state.connection}`;
  }
  el.append(summary);

  const spacer = document.createElement('span');
  spacer.className = 'spacer';
  el.append(spacer);

  if (state.status === 'running') {
    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
    el.append(cancel);
  } else if (state.status === 'ready') {
    const copy = document.createElement('button');
    copy.className = 'secondary';
    copy.textContent = 'Copy SQL';
    copy.addEventListener('click', () => vscode.postMessage({ type: 'copy', text: state.sql }));
    el.append(copy);
  }

  return el;
}

function body(): HTMLElement {
  // Every element the table paints through is about to be replaced. Holding a
  // reference to the one that just left the document is how a later paint ends
  // up styling a node nobody can see.
  tableEl = undefined;
  colgroupEl = undefined;
  actionsEl = undefined;
  closePalette();

  if (state.status === 'failed') {
    const el = document.createElement('div');
    el.className = 'message error';
    el.textContent = state.message ?? 'failed';
    if (state.hint) {
      const hint = document.createElement('div');
      hint.className = 'hint';
      hint.textContent = state.hint;
      el.append(hint);
    }
    return el;
  }

  if (state.status !== 'ready') {
    const el = document.createElement('div');
    el.className = 'message';
    el.textContent = state.status === 'running' ? 'Running…' : 'Run a statement with Ctrl+Enter.';
    return el;
  }

  if (state.active !== 'table') {
    const host = document.createElement('div');
    host.className = 'scroll';
    host.id = 'view-host';
    return host;
  }

  const wrapper = document.createElement('div');
  wrapper.className = 'scroll';
  const table = document.createElement('table');
  tableEl = table;

  // A column of its own per column, so a width can be set once and then left
  // alone. Widths arrive with the first page; until then the table lays itself
  // out, which is harmless because it has no rows yet.
  colgroupEl = document.createElement('colgroup');
  for (let index = 0; index < state.columns.length; index++) {
    colgroupEl.append(document.createElement('col'));
  }
  table.append(colgroupEl);

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');

  for (const column of state.columns) {
    const th = document.createElement('th');
    th.textContent = column.name;
    const type = document.createElement('span');
    type.className = 'type';
    type.textContent = column.type;
    th.append(type);
    headRow.append(th);
  }
  thead.append(headRow);

  tbody = document.createElement('tbody');
  topPad = document.createElement('tr');
  topPad.className = 'pad';
  bottomPad = document.createElement('tr');
  bottomPad.className = 'pad';

  table.append(thead, tbody);
  applyWidths();
  wrapper.append(table);
  wrapper.addEventListener('scroll', () => paintRows());
  // One strip for the whole grid, moved to the cell under the pointer. A pair
  // of buttons per cell would be some hundreds of elements rebuilt on every
  // scroll tick, for two that are ever visible.
  wrapper.addEventListener('mouseover', event => placeCellActions(event.target));
  // The strip stays while its palette is open, which is the one case where the
  // pointer legitimately leaves the grid on its way to a button.
  wrapper.addEventListener('mouseleave', () => { if (!paletteEl) actionsEl?.remove(); });
  scroller = wrapper;
  return wrapper;
}

/** Draw only the rows the viewport can show, and ask for the pages behind them. */
function paintRows(): void {
  if (!tbody || !scroller || !topPad || !bottomPad) return;

  if (state.widths === undefined && measureWidths()) applyWidths();

  const viewportRows = Math.ceil(scroller.clientHeight / ROW_HEIGHT) + OVERSCAN * 2;
  const first = Math.max(0, Math.floor(scroller.scrollTop / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(state.rowCount, first + viewportRows);

  request(first, last);

  const children: Node[] = [];
  topPad.style.height = `${first * ROW_HEIGHT}px`;
  bottomPad.style.height = `${Math.max(0, state.rowCount - last) * ROW_HEIGHT}px`;
  children.push(topPad);

  for (let index = first; index < last; index++) {
    const row = rowAt(index);
    const tr = document.createElement('tr');
    // The cell actions work from indices rather than from a captured value, so
    // a row that is repainted under the pointer cannot hand the inspector a
    // value from a page that has since been dropped.
    tr.dataset.row = String(index);
    const mark = state.marks.get(index);
    if (mark !== undefined) tr.className = markClass(mark);
    for (let column = 0; column < state.columns.length; column++) {
      const td = document.createElement('td');
      if (row === undefined) {
        td.textContent = '';
      } else {
        const value = row[column];
        if (value === null || value === undefined) td.className = 'null';
        else if (typeof value === 'number') td.className = 'num';
        td.textContent = cellText(value);
        td.title = td.textContent;
      }
      tr.append(td);
    }
    children.push(tr);
  }

  children.push(bottomPad);
  tbody.replaceChildren(...children);
}

function rowAt(index: number): readonly unknown[] | undefined {
  return state.pages.get(Math.floor(index / PAGE))?.[index % PAGE];
}

function request(first: number, last: number): void {
  for (let page = Math.floor(first / PAGE); page <= Math.floor(Math.max(first, last - 1) / PAGE); page++) {
    if (state.pages.has(page) || state.requested.has(page)) continue;
    state.requested.add(page);
    vscode.postMessage({ type: 'requestRows', lane: shown, offset: page * PAGE, limit: PAGE });
  }
}

// --------------------------------------------------------- column widths

/**
 * Why a column is measured once and then frozen.
 *
 * Only the rows in view exist in the DOM, so letting the browser lay the table
 * out means laying it out from whatever page happens to be loaded. Scroll a
 * page in and every column is sized again from different text: the whole grid
 * shifts sideways mid-scroll, and the column under the pointer is no longer the
 * column that was under it a moment ago.
 *
 * So the widths come from the first page to arrive and never change again.
 * Later rows that are wider are ellipsised — which is what the inspector is
 * for — and the grid stays where the user left it.
 */
const COLUMN_PADDING = 22;
const MIN_COLUMN = 56;
const MAX_COLUMN = 480;
/** Rows sampled for the measurement. The first page is 500; a fifth of it settles the width. */
const SAMPLE_ROWS = 100;
/** Longest strings per column actually passed to the type setter. */
const SAMPLE_WIDEST = 3;
/** No point measuring a 100KB payload against a 480px cap. */
const SAMPLE_CHARS = 200;

function measureWidths(): boolean {
  const rows = firstLoadedPage();
  if (rows === undefined) return false;

  const measure = textMeasurer();
  if (measure === undefined) return false;

  const widths = state.columns.map((column, index) => {
    // The header is a floor, not an afterthought: a column named longer than
    // anything in it still has to be readable.
    let width = measure(`${column.name}  ${column.type}`);
    for (const text of widest(rows, index)) width = Math.max(width, measure(text));
    return Math.min(MAX_COLUMN, Math.max(MIN_COLUMN, Math.ceil(width) + COLUMN_PADDING));
  });

  state.widths = widths;
  return true;
}

function firstLoadedPage(): readonly (readonly unknown[])[] | undefined {
  // Normally page zero, but a result opened by a jump into the middle should
  // measure from what it actually has rather than wait.
  const pages = [...state.pages.keys()].sort((a, b) => a - b);
  for (const page of pages) {
    const rows = state.pages.get(page);
    if (rows !== undefined && rows.length > 0) return rows;
  }
  return undefined;
}

/**
 * The few longest values in a column, as text.
 *
 * Character count picks the candidates and the font decides between them: in a
 * proportional font the longest string is not always the widest one, and
 * measuring every sampled cell to find that out costs far more than measuring
 * three.
 */
function widest(rows: readonly (readonly unknown[])[], column: number): string[] {
  const found: string[] = [];
  const limit = Math.min(rows.length, SAMPLE_ROWS);
  for (let index = 0; index < limit; index++) {
    const value = rows[index]?.[column];
    if (value === null || value === undefined) continue;
    const text = cellText(value).slice(0, SAMPLE_CHARS);
    if (found.length < SAMPLE_WIDEST) {
      found.push(text);
      found.sort((a, b) => b.length - a.length);
    } else if (text.length > (found[SAMPLE_WIDEST - 1]?.length ?? 0)) {
      found[SAMPLE_WIDEST - 1] = text;
      found.sort((a, b) => b.length - a.length);
    }
  }
  return found;
}

let measurer: ((text: string) => number) | undefined;

/**
 * Measure text in the font the grid is actually drawn in.
 *
 * Taken from a rendered cell rather than from the stylesheet: the editor's font
 * family and size are settings, and guessing them produces columns that are
 * narrow in exactly the configuration that is not yours.
 */
function textMeasurer(): ((text: string) => number) | undefined {
  if (measurer) return measurer;

  const sample = tableEl?.querySelector('th');
  if (!sample) return undefined;
  const style = getComputedStyle(sample);
  const context = document.createElement('canvas').getContext('2d');
  if (!context) return undefined;

  context.font = `${style.fontSize} ${style.fontFamily}`;
  measurer = text => context.measureText(text).width;
  return measurer;
}

/**
 * Hand the widths to the table.
 *
 * `table-layout: fixed` is the half that makes them stick: without it the
 * browser treats a column width as a suggestion and widens the column anyway
 * for content that does not fit.
 */
function applyWidths(): void {
  const widths = state.widths;
  if (!tableEl || !colgroupEl || widths === undefined) return;

  const cols = colgroupEl.children;
  let total = 0;
  for (let index = 0; index < cols.length; index++) {
    const width = widths[index];
    if (width === undefined) continue;
    (cols[index] as HTMLElement).style.width = `${width}px`;
    total += width;
  }

  tableEl.style.tableLayout = 'fixed';
  tableEl.style.width = `${total}px`;
}

// ----------------------------------------------------------- cell actions

/**
 * The buttons that appear at the edge of the cell under the pointer.
 *
 * A cell is a single ellipsised line, so a value longer than the column was
 * unreadable and — because the text does not wrap and cannot be selected out of
 * an overflowing cell — uncopyable. Copy takes it; the second button opens the
 * inspector, which is the only way to read a struct.
 *
 * The strip lives in the scroll wrapper rather than inside the cell: a cell
 * clips its overflow, and in a narrow column the buttons would be clipped with
 * it. Positioned in the wrapper's coordinates it may overhang, and it scrolls
 * with the row it belongs to.
 */
let actionsEl: HTMLElement | undefined;

function placeCellActions(target: EventTarget | null): void {
  if (!(target instanceof Element)) return;
  // Moving onto the buttons themselves must not reposition them away.
  if (target.closest('.cell-actions')) return;

  const td = target.closest('td');
  if (!(td instanceof HTMLTableCellElement) || !scroller) return;
  const tr = td.parentElement;
  if (!(tr instanceof HTMLTableRowElement)) return;

  const row = Number(tr.dataset.row);
  if (!Number.isInteger(row)) return;
  // A row whose page has not arrived has nothing to copy or inspect yet.
  if (rowAt(row) === undefined) return;

  const strip = cellActions();
  // The palette belongs to the row it was opened on; moving the strip off that
  // row would leave it pointing at one the user is no longer looking at.
  if (strip.dataset.row !== String(row)) closePalette();
  strip.dataset.row = String(row);
  strip.dataset.column = String(td.cellIndex);
  strip.dispatchEvent(new Event('dbrex-row'));
  scroller.append(strip);

  // Measured after it is in the document: its width depends on the font the
  // editor is using, and right-aligning it needs that width.
  const wrapper = scroller.getBoundingClientRect();
  const cell = td.getBoundingClientRect();
  strip.style.top = `${cell.top - wrapper.top + scroller.scrollTop}px`;
  strip.style.left =
    `${cell.right - wrapper.left + scroller.scrollLeft - strip.offsetWidth}px`;
}

function cellActions(): HTMLElement {
  if (actionsEl) return actionsEl;

  const el = document.createElement('div');
  el.className = 'cell-actions';

  const act = (label: string, icon: SVGSVGElement, run: (value: unknown, column: number, row: number) => void): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.append(icon);
    button.addEventListener('click', event => {
      // The grid is a table, not a form: a click here must not scroll it or
      // move the selection.
      event.preventDefault();
      event.stopPropagation();
      const row = Number(el.dataset.row);
      const column = Number(el.dataset.column);
      const values = rowAt(row);
      if (values === undefined) return;
      run(values[column], column, row);
    });
    return button;
  };

  el.append(
    markButton(el),
    act('Copy value', copyIcon(), value => copyToClipboard(copyText(value))),
    act('Inspect value', expandIcon(), (value, column, row) => openValueModal({
      column: state.columns[column]?.name ?? `column ${column + 1}`,
      type: state.columns[column]?.type ?? '',
      row,
      value,
      copy: copyToClipboard,
    })),
  );

  actionsEl = el;
  return el;
}

/**
 * The mark button, and the palette it opens.
 *
 * A wide result is read by scrolling sideways, and the row being read in the
 * last column is not the row you come back to in the first one. Marking it
 * keeps it findable for the length of that trip.
 *
 * The button shows the row's current colour, so the strip answers "is this one
 * marked, and which" without being clicked.
 */
function markButton(strip: HTMLElement): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.title = 'Mark this row';
  button.setAttribute('aria-label', 'Mark this row');

  const dot = document.createElement('span');
  dot.className = 'mark-dot';
  button.append(dot);

  button.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    const row = Number(strip.dataset.row);
    if (!Number.isInteger(row)) return;
    if (paletteEl) closePalette();
    else openPalette(strip, row);
  });

  // Painted when the strip is placed, because that is when the row is known.
  strip.addEventListener('dbrex-row', () => {
    const mark = state.marks.get(Number(strip.dataset.row));
    dot.className = mark === undefined ? 'mark-dot' : `mark-dot ${swatchClass(mark)}`;
  });

  return button;
}

let paletteEl: HTMLElement | undefined;
let paletteDismiss: ((event: MouseEvent) => void) | undefined;

function openPalette(strip: HTMLElement, row: number): void {
  if (!scroller) return;

  const el = document.createElement('div');
  el.className = 'palette';

  const choose = (mark: number | undefined): void => {
    if (mark === undefined) state.marks.delete(row);
    else state.marks.set(row, mark);
    closePalette();
    paintRows();
    // The strip survives the repaint, so its dot has to be told as well.
    strip.dispatchEvent(new Event('dbrex-row'));
  };

  const current = state.marks.get(row);
  MARK_COLORS.forEach((color, index) => {
    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.className = swatchClass(index);
    swatch.title = `Mark ${color}`;
    swatch.setAttribute('aria-pressed', String(current === index));
    swatch.addEventListener('click', () => choose(index));
    el.append(swatch);
  });

  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'clear';
  clear.title = 'Remove the mark';
  clear.addEventListener('click', () => choose(undefined));
  el.append(clear);

  scroller.append(el);
  const wrapper = scroller.getBoundingClientRect();
  const anchor = strip.getBoundingClientRect();
  el.style.top = `${anchor.bottom - wrapper.top + scroller.scrollTop + 2}px`;
  // Kept inside the visible width: a palette opening off the right edge of a
  // scrolled grid is a palette nobody can click.
  const left = anchor.right - wrapper.left + scroller.scrollLeft - el.offsetWidth;
  el.style.left = `${Math.max(scroller.scrollLeft + 2, left)}px`;

  paletteEl = el;
  // Anywhere else — another cell, the toolbar, the page — closes it.
  paletteDismiss = (event: MouseEvent) => {
    if (event.target instanceof Node && el.contains(event.target)) return;
    closePalette();
  };
  document.addEventListener('mousedown', paletteDismiss, true);
}

function closePalette(): void {
  if (paletteDismiss) document.removeEventListener('mousedown', paletteDismiss, true);
  paletteDismiss = undefined;
  paletteEl?.remove();
  paletteEl = undefined;
}

/** Copy, and say so: the host writes the clipboard in silence. */
function copyToClipboard(text: string): void {
  vscode.postMessage({ type: 'copy', text });
  toast(text === '' ? 'Copied nothing — the value is NULL' : 'Copied');
}

let toastTimer: number | undefined;

function toast(text: string): void {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  document.querySelector('.toast')?.remove();
  document.body.append(el);
  if (toastTimer !== undefined) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 1400);
}

function icon(paths: readonly string[]): SVGSVGElement {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/**
 * Two sheets, one behind the other.
 *
 * Drawn here rather than taken from the icon font: a webview has no codicons
 * unless the font is shipped into it, and two paths cost less than a font does.
 */
function copyIcon(): SVGSVGElement {
  return icon([
    'M5 1h7v9h-1.5V2.5H5V1z',
    'M3 4h6.5v10.5H3V4zm1.5 1.5v7.5h3.5V5.5H4.5z',
  ]);
}

/** A box with its corners pulled apart: the value, opened up. */
function expandIcon(): SVGSVGElement {
  return icon([
    'M2 2h5v1.5H4.56l3 3L6.5 7.56l-3-3V7H2V2z',
    'M14 14H9v-1.5h2.44l-3-3L9.5 8.44l3 3V9H14v5z',
  ]);
}

// ------------------------------------------------------------------- views

/**
 * Run a custom view inside a frame with an opaque origin.
 *
 * `sandbox="allow-scripts"` without `allow-same-origin` is what makes this a
 * real boundary: the frame cannot reach this document, cannot call
 * `acquireVsCodeApi`, and its own policy blocks every network destination. The
 * view gets its data by message, not by reaching for it.
 */
function renderView(): void {
  const host = document.getElementById('view-host');
  const view = state.views.find(v => v.name === state.active);
  if (!host || !view) return;

  // Views draw the first page; a diagram over a million rows is not a diagram.
  const rows = state.pages.get(0);
  if (rows === undefined) {
    if (!state.requested.has(0)) {
      state.requested.add(0);
      vscode.postMessage({ type: 'requestRows', lane: shown, offset: 0, limit: PAGE });
    }
    host.replaceChildren(message('Loading…'));
    return;
  }

  violationReported = false;
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.srcdoc = buildSandboxDocument({
    nonce: sandboxNonce,
    runtime: sandboxSource,
    view: view.code,
    css: view.css,
    color: cssVar('--vscode-foreground'),
  });

  frame.addEventListener('load', () => {
    frame.contentWindow?.postMessage({
      name: view.name,
      data: { columns: state.columns.map(c => c.name), types: state.columns.map(c => c.type), rows },
    }, '*');
  });

  window.addEventListener('message', event => {
    const payload = event.data as { viewError?: string; view?: string } | undefined;
    if (payload?.viewError) {
      vscode.postMessage({ type: 'viewFailed', view: payload.view ?? view.name, message: payload.viewError });
    }
  });

  host.replaceChildren(frame);
}

/**
 * The running dinosaur.
 *
 * Built from rectangles rather than an image so it inherits the editor's
 * foreground colour in any theme, and so it costs a few hundred bytes. Two leg
 * positions alternate in CSS; nothing here runs a timer.
 */
function runningDino(): SVGSVGElement {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 22 20');
  svg.setAttribute('class', 'dino');
  svg.setAttribute('aria-hidden', 'true');

  const box = (x: number, y: number, w: number, h: number, parent: Element): void => {
    const rect = document.createElementNS(NS, 'rect');
    rect.setAttribute('x', String(x));
    rect.setAttribute('y', String(y));
    rect.setAttribute('width', String(w));
    rect.setAttribute('height', String(h));
    parent.append(rect);
  };

  const body = document.createElementNS(NS, 'g');
  box(13, 1, 7, 6, body);      // head
  box(19, 3, 2, 2, body);      // snout
  box(12, 4, 2, 3, body);      // jaw
  box(7, 6, 8, 7, body);       // torso
  box(1, 7, 7, 3, body);       // tail
  box(0, 9, 3, 2, body);       // tail tip
  box(9, 12, 5, 3, body);      // hips
  box(11, 8, 3, 2, body);      // arm
  svg.append(body);

  // Eye: a hole punched in the head, so it works on any background.
  const eye = document.createElementNS(NS, 'rect');
  eye.setAttribute('x', '17');
  eye.setAttribute('y', '2');
  eye.setAttribute('width', '1');
  eye.setAttribute('height', '1');
  eye.setAttribute('class', 'dino-eye');
  svg.append(eye);

  const first = document.createElementNS(NS, 'g');
  first.setAttribute('class', 'dino-step-a');
  box(9, 15, 2, 4, first);
  box(12, 15, 2, 2, first);
  svg.append(first);

  const second = document.createElementNS(NS, 'g');
  second.setAttribute('class', 'dino-step-b');
  box(9, 15, 2, 2, second);
  box(12, 15, 2, 4, second);
  svg.append(second);

  return svg;
}

function message(text: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'message';
  el.textContent = text;
  return el;
}

function updateBar(): void {
  const existing = app.firstElementChild;
  if (existing) app.replaceChild(bar(), existing);
}

function cssVar(name: string): string {
  return getComputedStyle(document.body).getPropertyValue(name).trim() || 'inherit';
}
