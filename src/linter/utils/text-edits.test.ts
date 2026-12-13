import {describe, expect, it} from 'vitest';
import {addEditsIfTheyDoNotClash, getEditsBetween} from './text-edits';
import {textReplacement} from './strings';

// Lines are a fixed width so a line's offset can be worked out without carrying the text around.
const lineWidth = 9;
// A change is widened to its own line and to the one either side of it, so changes stay clear of
// each other when the lines they sit on are four apart.
const clearSpacing = 4;

function buildText(lineCount: number): string {
  const lines: string[] = [];
  for (let index = 0; index < lineCount; index++) {
    lines.push(String(index).padStart(lineWidth, '0'));
  }

  return lines.join('\n');
}

function buildChanges(changeCount: number, firstLine: number, spacing: number, prefix: string): textReplacement[] {
  const changes: textReplacement[] = [];
  for (let index = 0; index < changeCount; index++) {
    const startIndex = (firstLine + index * spacing) * (lineWidth + 1);
    changes.push({startIndex, endIndex: startIndex + 4, value: prefix});
  }

  return changes;
}

describe('addEditsIfTheyDoNotClash', () => {
  it('adds more changes than the engine allows as call arguments', () => {
    // 150k changes used to reach `collected.push(...candidate)` and throw
    // "RangeError: Maximum call stack size exceeded" there, which hid what had gone wrong.
    const changeCount = 150000;
    const text = buildText(changeCount * clearSpacing);
    const collected: textReplacement[] = [];
    const candidate = buildChanges(changeCount, 0, clearSpacing, 'aaa');

    expect(addEditsIfTheyDoNotClash(collected, candidate, text)).toBe(true);
    expect(collected.length).toBe(changeCount);
  });

  it('compares both sets in one pass rather than every change against every other', () => {
    // Two sets this size made the old nested loop run for hours. The sweep finishes in well under
    // a second, so this bound is only here to rule out the quadratic version coming back.
    const changeCount = 160000;
    const spacing = 6;
    const text = buildText(changeCount * spacing * 2);
    const collected = buildChanges(changeCount, 0, spacing, 'aaa');
    const candidate = buildChanges(changeCount, 3, spacing, 'bbb');

    const startedAt = Date.now();
    expect(addEditsIfTheyDoNotClash(collected, candidate, text)).toBe(true);
    expect(collected.length).toBe(changeCount * 2);
    expect(Date.now() - startedAt).toBeLessThan(10000);
  });

  it('refuses a change that lands on the line next to a collected one', () => {
    const text = buildText(20);
    const collected = buildChanges(1, 4, clearSpacing, 'aaa');
    const candidate = buildChanges(1, 5, clearSpacing, 'bbb');

    expect(addEditsIfTheyDoNotClash(collected, candidate, text)).toBe(false);
    expect(collected.length).toBe(1);
  });

  it('accepts a change that lands on the far side of the lines already taken', () => {
    const text = buildText(20);
    const collected = buildChanges(1, 4, clearSpacing, 'aaa');
    const candidate = buildChanges(1, 8, clearSpacing, 'bbb');

    expect(addEditsIfTheyDoNotClash(collected, candidate, text)).toBe(true);
    expect(collected.length).toBe(2);
  });

  it('accepts the first change of a batch without anything to compare against', () => {
    const text = buildText(20);

    expect(addEditsIfTheyDoNotClash([], buildChanges(1, 0, clearSpacing, 'aaa'), text)).toBe(true);
  });
});

describe('getEditsBetween', () => {
  it('reports every separate change a rule made', () => {
    const before = 'one two\none two\none two';
    const after = 'ONE two\none two\nONE two';

    expect(getEditsBetween(before, after)).toEqual([
      {startIndex: 0, endIndex: 3, value: 'ONE'},
      {startIndex: 16, endIndex: 19, value: 'ONE'},
    ]);
  });

  it('reports nothing when a rule left the text alone', () => {
    expect(getEditsBetween('same', 'same')).toEqual([]);
  });
});
