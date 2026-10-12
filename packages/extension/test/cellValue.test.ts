import { describe, expect, it } from 'vitest';
import {
  cellText,
  copyText,
  formattedText,
  inspect,
  kindOf,
  stringify,
  summaryOf,
} from '../src/cellValue';

describe('the text a cell shows', () => {
  it('draws NULL for both null and a missing value', () => {
    expect(cellText(null)).toBe('NULL');
    expect(cellText(undefined)).toBe('NULL');
  });

  it('collapses a struct onto one line', () => {
    expect(cellText({ a: 1, b: [2, 3] })).toBe('{"a":1,"b":[2,3]}');
  });

  it('leaves a string alone, quotes and all', () => {
    expect(cellText('a "quoted" value')).toBe('a "quoted" value');
  });
});

describe('what copying a cell yields', () => {
  it('copies nothing for NULL, not the word the table draws', () => {
    // `NULL` pasted into a query or a shell is a different value that looks
    // right, which is the kind of mistake this avoids.
    expect(copyText(null)).toBe('');
    expect(copyText(undefined)).toBe('');
  });

  it('copies a struct as JSON', () => {
    expect(copyText([1, { a: 2 }])).toBe('[1,{"a":2}]');
  });

  it('copies a number as it reads', () => {
    expect(copyText(42)).toBe('42');
    expect(copyText(false)).toBe('false');
  });
});

describe('looking through a JSON string', () => {
  it('unwraps an object the server sent as text', () => {
    const result = inspect('{"a": 1}');
    expect(result.fromJsonString).toBe(true);
    expect(result.structured).toBe(true);
    expect(result.value).toEqual({ a: 1 });
  });

  it('unwraps an array too', () => {
    expect(inspect('[1, 2]').value).toEqual([1, 2]);
  });

  it('leaves a bare number alone, valid JSON though it is', () => {
    // `123` parses, and calling that "JSON the server sent" would relabel most
    // of a numeric column as structured.
    const result = inspect('123');
    expect(result.fromJsonString).toBe(false);
    expect(result.value).toBe('123');
  });

  it('leaves text that merely starts like JSON alone', () => {
    const result = inspect('{not json at all');
    expect(result.fromJsonString).toBe(false);
    expect(result.structured).toBe(false);
    expect(result.value).toBe('{not json at all');
  });

  it('reports an object as structured without a string to look through', () => {
    expect(inspect({ a: 1 })).toEqual({ value: { a: 1 }, fromJsonString: false, structured: true });
  });

  it('reports a scalar as having nothing to collapse', () => {
    expect(inspect(7).structured).toBe(false);
    expect(inspect(null).structured).toBe(false);
  });
});

describe('the formatted value', () => {
  it('pretty-prints a struct', () => {
    expect(formattedText({ a: 1 })).toBe('{\n  "a": 1\n}');
  });

  it('pretty-prints JSON that arrived as a string', () => {
    expect(formattedText('{"a":1}')).toBe('{\n  "a": 1\n}');
  });

  it('hands back a plain string exactly as it came', () => {
    // Reformatting what the column actually holds would be a lie.
    expect(formattedText('  padded  ')).toBe('  padded  ');
  });

  it('is empty for NULL', () => {
    expect(formattedText(null)).toBe('');
  });
});

describe('a node summary', () => {
  it('counts an array', () => {
    expect(summaryOf([1, 2, 3])).toBe('[3]');
  });

  it('counts an object', () => {
    expect(summaryOf({ a: 1, b: 2 })).toBe('{2}');
  });

  it('says nothing about a leaf', () => {
    expect(summaryOf('x')).toBe('');
  });
});

describe('value kinds', () => {
  it('names each one', () => {
    expect(kindOf(null)).toBe('null');
    expect(kindOf(undefined)).toBe('null');
    expect(kindOf(1)).toBe('number');
    expect(kindOf(true)).toBe('boolean');
    expect(kindOf('s')).toBe('string');
    expect(kindOf([])).toBe('array');
    expect(kindOf({})).toBe('object');
  });
});

describe('stringify', () => {
  it('survives a cycle rather than taking the render down with it', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => stringify(cyclic)).not.toThrow();
  });

  it('survives a bigint, which JSON refuses', () => {
    expect(stringify({ n: 10n })).toBe('{"n":"10"}');
  });
});
