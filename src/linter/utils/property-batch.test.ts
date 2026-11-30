import { describe, expect, it } from 'vitest';
import { matchPropertyKeys, mergePropertyValues, renameKeyInPlace } from './property-batch';

describe('mergePropertyValues', () => {
  it('adopts the whole source value when the target is blank', () => {
    expect(mergePropertyValues('', 'hello')).toBe('hello');
    expect(mergePropertyValues([], ['a', 'b'])).toEqual(['a', 'b']);
    expect(mergePropertyValues(null, 'x')).toBe('x');
  });

  it('keeps the target untouched when the source is blank', () => {
    expect(mergePropertyValues('kept', '')).toBe('kept');
    expect(mergePropertyValues(['kept'], [])).toEqual(['kept']);
  });

  it('appends source items to a target list, target items first, deduped', () => {
    expect(mergePropertyValues(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c']);
    // 目标是标量、源是列表：标量当作单项，合成为列表
    expect(mergePropertyValues('a', ['a', 'b'])).toEqual(['a', 'b']);
    // 源是标量、目标是列表：追加单项
    expect(mergePropertyValues(['a'], 'b')).toEqual(['a', 'b']);
  });

  it('keeps the target scalar when both sides are non-blank scalars', () => {
    // 「memo 接纳 name」而不是「name 覆盖 memo」：目标是存活方
    expect(mergePropertyValues('B', 'A')).toBe('B');
    expect(mergePropertyValues(2, 1)).toBe(2);
  });

  it('treats equal scalars as a no-op merge', () => {
    expect(mergePropertyValues('same', 'same')).toBe('same');
  });
});

describe('matchPropertyKeys', () => {
  it('finds the exact key', () => {
    expect(matchPropertyKeys({ title: 'a', memo: 'b' }, 'title')).toEqual(['title']);
  });

  it('matches case variants in writing order', () => {
    expect(matchPropertyKeys({ Title: 'a', memo: 'b', title: 'c' }, 'title')).toEqual([
      'Title',
      'title',
    ]);
  });

  it('returns an empty array when the key is missing', () => {
    expect(matchPropertyKeys({ memo: 'b' }, 'title')).toEqual([]);
  });
});

describe('renameKeyInPlace', () => {
  it('renames the key in place, preserving the order of the other keys', () => {
    const next = renameKeyInPlace(
      { aliases: ['x'], Title: 'a', memo: 'b' },
      'Title',
      'title'
    );

    expect(Object.keys(next)).toEqual(['aliases', 'title', 'memo']);
    expect(next['title']).toBe('a');
  });

  it('does not mutate the input object', () => {
    const frontmatter = { Title: 'a' };
    renameKeyInPlace(frontmatter, 'Title', 'title');

    expect(frontmatter).toEqual({ Title: 'a' });
  });

  it('returns the same reference when the key is missing', () => {
    const frontmatter = { memo: 'b' };
    expect(renameKeyInPlace(frontmatter, 'title', 'name')).toBe(frontmatter);
  });
});
