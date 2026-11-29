import { describe, expect, it } from 'vitest';
import {
  filterPropertyKeyOptions,
  rankPropertyKeyOptions,
  resolvePropertyKeyCase,
  type PropertyKeyOption,
} from './property-key-options';

const option = (key: string, extra: Partial<PropertyKeyOption> = {}): PropertyKeyOption => ({
  key,
  ...extra,
});

describe('rankPropertyKeyOptions', () => {
  it('按 count 降序、同数按名称，没有 count 的最后（按 0 处理）', () => {
    const ranked = rankPropertyKeyOptions([
      option('status', { count: 3 }),
      option('author', { count: 5 }),
      option('source', { count: 5 }),
      option('memo'),
    ]);

    expect(ranked.map((item) => item.key)).toEqual([
      'author', // count 同为 5，按名称排
      'source',
      'status',
      'memo',
    ]);
  });

  it('同名键（大小写不敏感）只留一个，先到先得', () => {
    const ranked = rankPropertyKeyOptions([
      option('title', { count: 9 }),
      option('Title', { count: 2 }),
      option('status'),
    ]);

    expect(ranked.map((item) => item.key)).toEqual(['title', 'status']);
  });
});

describe('filterPropertyKeyOptions', () => {
  const options = [option('tags'), option('title'), option('status')];

  it('空输入给全部候选（点一下输入框就能浏览整份列表）', () => {
    expect(filterPropertyKeyOptions(options, '')).toHaveLength(3);
    expect(filterPropertyKeyOptions(options, '   ')).toHaveLength(3);
  });

  it('按键名过滤，忽略大小写', () => {
    expect(filterPropertyKeyOptions(options, 'TA').map((item) => item.key)).toEqual([
      'tags',
      'status',
    ]);
    expect(filterPropertyKeyOptions(options, 'TITL').map((item) => item.key)).toEqual(['title']);
  });

  it('对不上就没有候选', () => {
    expect(filterPropertyKeyOptions(options, 'zzz')).toEqual([]);
  });
});

describe('resolvePropertyKeyCase', () => {
  const frontmatter = { Title: 'hello', tags: ['a'] };

  it('对齐到 frontmatter 里已有的写法', () => {
    expect(resolvePropertyKeyCase(frontmatter, 'title')).toBe('Title');
    expect(resolvePropertyKeyCase(frontmatter, 'TAGS')).toBe('tags');
  });

  it('没有同名键就原样返回', () => {
    expect(resolvePropertyKeyCase(frontmatter, 'status')).toBe('status');
    expect(resolvePropertyKeyCase(null, 'title')).toBe('title');
  });
});
