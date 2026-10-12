/**
 * What a cell holds, as text.
 *
 * Shared by the table, its tooltip, the clipboard and the value inspector, so
 * none of the four can disagree about what a value is. Free of both `vscode`
 * and the DOM on purpose: the webview imports it, and this is the half of the
 * inspector that can be tested without a document.
 */

export type ValueKind = 'null' | 'number' | 'boolean' | 'string' | 'array' | 'object';

export function kindOf(value: unknown): ValueKind {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'number':
    case 'bigint':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'object':
      return 'object';
    default:
      return 'string';
  }
}

/** True when there is structure to collapse: an object or an array. */
export function isStructured(value: unknown): boolean {
  return value !== null && typeof value === 'object';
}

/** The text the table draws in a cell. One line, however long the value is. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'object') return stringify(value);
  return String(value);
}

/**
 * What copying a cell puts on the clipboard.
 *
 * NULL copies as nothing rather than as the word the table draws: the string
 * `NULL` pasted into a query or a shell is a different value that looks right.
 */
export function copyText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return stringify(value);
  return String(value);
}

/**
 * The same value, laid out to be read.
 *
 * A string is handed back as it came — reformatting what the column actually
 * holds would be a lie — unless it holds JSON, which is the case the inspector
 * exists for.
 */
export function formattedText(value: unknown): string {
  const inner = inspect(value).value;
  if (inner === null || inner === undefined) return '';
  if (typeof inner === 'object') return stringify(inner, 2);
  return String(inner);
}

/** The value a tree should be built from, and where it came from. */
export interface Inspected {
  readonly value: unknown;
  /** The cell held a string containing JSON, and `value` is what it held. */
  readonly fromJsonString: boolean;
  /** A tree is worth drawing. */
  readonly structured: boolean;
}

/**
 * Look through a JSON string.
 *
 * Engines return a struct as an object and just as often as text: a Trino
 * `json` column, a Kafka payload, a `TEXT` column someone writes JSON into.
 * Unwrapping it here means every caller gets the same answer about whether a
 * cell has structure in it.
 */
export function inspect(value: unknown): Inspected {
  if (typeof value === 'string') {
    const parsed = parseJson(value);
    if (parsed !== undefined) {
      return { value: parsed.value, fromJsonString: true, structured: isStructured(parsed.value) };
    }
  }
  return { value, fromJsonString: false, structured: isStructured(value) };
}

/** `{3}` for an object, `[12]` for an array, nothing for a leaf. */
export function summaryOf(value: unknown): string {
  if (Array.isArray(value)) return `[${value.length}]`;
  if (isStructured(value)) return `{${Object.keys(value as object).length}}`;
  return '';
}

/**
 * `JSON.stringify` that cannot throw.
 *
 * A value that will not serialise — a cycle, a bigint — is still worth showing,
 * and an exception here would take the whole table render down with it.
 */
export function stringify(value: unknown, indent = 0): string {
  try {
    return JSON.stringify(value, bigintToString, indent) ?? String(value);
  } catch {
    return String(value);
  }
}

function bigintToString(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

/**
 * Parse a string as JSON, but only an object or an array.
 *
 * `123`, `true` and `null` are all valid JSON documents, and treating them as
 * "JSON the server sent" would relabel most of a numeric column as structured.
 */
function parseJson(text: string): { value: unknown } | undefined {
  const trimmed = text.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return undefined;
  try {
    return { value: JSON.parse(trimmed) };
  } catch {
    return undefined;
  }
}
