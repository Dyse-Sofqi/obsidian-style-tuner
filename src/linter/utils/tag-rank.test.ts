import { describe, expect, it } from 'vitest';
import { rankVaultTags } from './tag-rank';

describe('rankVaultTags', () => {
  it('大小写不敏感合并成一个标签；次数是各写法出现次数之和', () => {
    const ranked = rankVaultTags([['Book'], ['book'], ['book', 'Book'], ['Book']]);

    expect(ranked).toEqual([{ tag: 'Book', count: 5 }]);
  });

  it('代表写法取出现得更多的那份大小写', () => {
    const ranked = rankVaultTags([['note'], ['NOTE'], ['note']]);

    expect(ranked).toEqual([{ tag: 'note', count: 3 }]);
  });

  it('次数降序、同数按名称排', () => {
    const ranked = rankVaultTags([['zeta'], ['alpha', 'zeta'], ['alpha']]);

    expect(ranked.map((stat) => stat.tag)).toEqual(['alpha', 'zeta']);
  });

  it('代表写法同数时保留先遇到的', () => {
    const ranked = rankVaultTags([['Mix'], ['mix']]);

    expect(ranked[0].tag).toBe('Mix');
  });

  it('空标签与空输入', () => {
    expect(rankVaultTags([['', '   ']])).toEqual([]);
    expect(rankVaultTags([])).toEqual([]);
  });
});
