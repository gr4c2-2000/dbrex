/**
 * The cell value inspector.
 *
 * A grid cell is one line with its overflow hidden, which is right for a table
 * and useless for a struct: the value cannot be read past the ellipsis and
 * cannot be selected at all. This is where a value is read in full — pretty
 * printed, every object and array a section that collapses — and where it can
 * be copied.
 *
 * Sections are `<details>`, so collapsing costs no script and keeps working if
 * this file ever stops running. Two levels start open: enough to see the shape
 * of a row, not enough to turn a nested payload into a wall of text.
 */

import {
  cellText,
  copyText,
  formattedText,
  inspect,
  kindOf,
  summaryOf,
  type ValueKind,
} from '../src/cellValue';

export interface ValueModalOptions {
  readonly column: string;
  readonly type: string;
  /** Row index as stored, counted from zero. */
  readonly row: number;
  readonly value: unknown;
  /** Put text on the clipboard and tell the user it happened. */
  readonly copy: (text: string) => void;
}

/** Depth at which a section starts collapsed. */
const OPEN_DEPTH = 2;

/** A string longer than this, or one with a newline in it, gets its own block. */
const INLINE_LIMIT = 120;

/** Closes whatever is open. One inspector at a time; a stack of them is noise. */
let dismiss: (() => void) | undefined;

export function openValueModal(options: ValueModalOptions): void {
  dismiss?.();

  const { value } = options;
  const inspected = inspect(value);
  // Captured before anything takes focus, so Escape leaves the grid where it was.
  const restoreFocus = focusKeeper();

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';

  const dialog = document.createElement('div');
  dialog.className = 'modal';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', `Value of ${options.column}`);

  const body = document.createElement('div');
  body.className = 'modal-body';
  // Focused on open, so the keyboard scrolls the value rather than walking the
  // header buttons, and so Escape has somewhere to come from.
  body.tabIndex = -1;
  body.append(inspected.structured ? tree(inspected.value) : raw(value));

  const close = (): void => {
    document.removeEventListener('keydown', onKey);
    overlay.remove();
    dismiss = undefined;
    restoreFocus();
  };

  function onKey(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    close();
  }

  dialog.append(header(options, inspected.fromJsonString, body, close), body);
  overlay.append(dialog);

  // Clicking the backdrop closes; clicking inside it must not. Comparing the
  // target to the overlay is what distinguishes the two.
  overlay.addEventListener('mousedown', event => {
    if (event.target === overlay) close();
  });

  document.addEventListener('keydown', onKey);
  document.body.append(overlay);
  body.focus();
  dismiss = close;
}

/** Remember what had focus, and hand it back. */
function focusKeeper(): () => void {
  const previous = document.activeElement;
  return () => {
    if (previous instanceof HTMLElement) previous.focus();
  };
}

function header(
  options: ValueModalOptions,
  fromJsonString: boolean,
  body: HTMLElement,
  close: () => void,
): HTMLElement {
  const el = document.createElement('div');
  el.className = 'modal-header';

  const title = document.createElement('div');
  title.className = 'modal-title';
  const name = document.createElement('span');
  name.className = 'modal-column';
  name.textContent = options.column;
  const meta = document.createElement('span');
  meta.className = 'muted';
  // The row number is what makes a copied value traceable back to the grid.
  meta.textContent = `${options.type} · row ${options.row + 1}`
    + (fromJsonString ? ' · JSON in text' : '');
  title.append(name, meta);
  el.append(title);

  const spacer = document.createElement('span');
  spacer.className = 'spacer';
  el.append(spacer);

  if (body.querySelector('details') !== null) {
    el.append(
      button('Collapse', 'secondary', () => setOpen(body, false)),
      button('Expand', 'secondary', () => setOpen(body, true)),
    );
  }

  const exact = copyText(options.value);
  const pretty = formattedText(options.value);
  el.append(button('Copy', 'secondary', () => options.copy(exact)));
  // Offered only when it would put something else on the clipboard; two
  // buttons that do the same thing is a question the user has to answer for
  // no reason.
  if (pretty !== exact) {
    el.append(button('Copy pretty', 'secondary', () => options.copy(pretty)));
  }

  el.append(button('Close', 'secondary', close));
  return el;
}

function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = className;
  el.textContent = label;
  el.addEventListener('click', onClick);
  return el;
}

function setOpen(body: HTMLElement, open: boolean): void {
  for (const details of body.querySelectorAll('details')) details.open = open;
}

/** A value with no structure: shown whole, selectable, wrapped. */
function raw(value: unknown): HTMLElement {
  const el = document.createElement('pre');
  el.className = `raw ${kindOf(value)}`;
  el.textContent = cellText(value);
  return el;
}

function tree(value: unknown): HTMLElement {
  const el = document.createElement('div');
  el.className = 'tree';
  el.append(node(undefined, value, 0));
  return el;
}

function node(key: string | undefined, value: unknown, depth: number): HTMLElement {
  // A field holding JSON as text is the common shape of a payload column, and
  // reading it means looking through the string rather than at it.
  const inspected = inspect(value);
  if (!inspected.structured) return leaf(key, value);

  const inner = inspected.value;
  const details = document.createElement('details');
  details.className = 'node';
  details.open = depth < OPEN_DEPTH;

  const summary = document.createElement('summary');
  if (key !== undefined) summary.append(keyEl(key));
  const count = document.createElement('span');
  count.className = 'muted';
  count.textContent = summaryOf(inner) + (inspected.fromJsonString ? ' json' : '');
  summary.append(count);
  details.append(summary);

  const children = document.createElement('div');
  children.className = 'children';
  const entries = Array.isArray(inner)
    ? inner.map((item, index) => [String(index), item] as const)
    : Object.entries(inner as Record<string, unknown>);

  if (entries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'leaf muted';
    empty.textContent = Array.isArray(inner) ? 'empty array' : 'empty object';
    children.append(empty);
  }
  for (const [childKey, child] of entries) children.append(node(childKey, child, depth + 1));

  details.append(children);
  return details;
}

function leaf(key: string | undefined, value: unknown): HTMLElement {
  const kind = kindOf(value);
  const el = document.createElement('div');
  el.className = 'leaf';
  if (key !== undefined) el.append(keyEl(key));

  const text = kind === 'null' ? 'null' : String(value);
  // A long or multi-line string in quotes on one line is unreadable, and
  // escaping its newlines into `\n` is worse. It gets a block of its own.
  if (kind === 'string' && (text.length > INLINE_LIMIT || text.includes('\n'))) {
    const block = document.createElement('pre');
    block.className = 'val string block';
    block.textContent = text;
    el.classList.add('leaf-block');
    el.append(block);
    return el;
  }

  el.append(valueEl(kind, kind === 'string' ? JSON.stringify(value) : text));
  return el;
}

function keyEl(key: string): HTMLElement {
  const el = document.createElement('span');
  el.className = 'key';
  el.textContent = key;
  return el;
}

function valueEl(kind: ValueKind, text: string): HTMLElement {
  const el = document.createElement('span');
  el.className = `val ${kind}`;
  el.textContent = text;
  return el;
}
