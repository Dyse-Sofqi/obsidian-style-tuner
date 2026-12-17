import { describe, expect, it } from 'vitest';
import {
  filterTagsOutsideWeibo,
  findWeiboTopicRanges,
  overlapsWeiboRange,
  positionInWeiboRanges,
  setWeiboTopicFixEnabled,
  isWeiboTopicFixEnabled,
} from './weibo-topics';

describe('findWeiboTopicRanges', () => {
  it('识别两个 # 夹着文字的话题', () => {
    const text = '今天看了#流浪地球# 很好看';
    expect(findWeiboTopicRanges(text)).toEqual([{ from: 4, to: 10 }]);
  });

  it('闭合 # 后紧跟文字时延伸到第二个被误判的标签结束', () => {
    const text = '今天看了#流浪地球#很好看';
    expect(findWeiboTopicRanges(text)).toEqual([{ from: 4, to: 13 }]);
  });

  it('闭合 # 后紧跟正文时连同被识别出的第二个标签一起覆盖', () => {
    const text = '#话题#正文';
    expect(findWeiboTopicRanges(text)).toEqual([{ from: 0, to: 6 }]);
  });

  it('闭合 # 后是空白 / 标点时不向后延伸', () => {
    expect(findWeiboTopicRanges('#话题# 正文')).toEqual([{ from: 0, to: 4 }]);
    expect(findWeiboTopicRanges('#话题#。正文')).toEqual([{ from: 0, to: 4 }]);
  });

  it('多个紧邻的话题全部覆盖', () => {
    const text = '#a#b#c#';
    const ranges = findWeiboTopicRanges(text);
    expect(overlapsWeiboRange(ranges, 0, 2)).toBe(true);
    expect(overlapsWeiboRange(ranges, 2, 4)).toBe(true);
    expect(overlapsWeiboRange(ranges, 4, 6)).toBe(true);
  });

  it('没有闭合 # 或中间有空白时不算话题', () => {
    expect(findWeiboTopicRanges('#普通标签 文本')).toEqual([]);
    expect(findWeiboTopicRanges('#a 和 #b#')).toEqual([{ from: 5, to: 8 }]);
    expect(findWeiboTopicRanges('##')).toEqual([]);
  });

  it('转义的 \\# 不算话题开头', () => {
    expect(findWeiboTopicRanges('\\#话题#')).toEqual([]);
  });

  it('两个 # 中间带 ~ 等标点的微博格式', () => {
    const samples = [
      '#今天求梓树味的票票#',
      '#周末了啊小可爱们~#',
      '#手中的票票投起来~#',
    ];
    for (const sample of samples) {
      expect(findWeiboTopicRanges(sample)).toEqual([{ from: 0, to: sample.length }]);
    }
  });

  it('中间带空白（普通连续标签 #tag1 #tag2）不被误判为话题', () => {
    expect(findWeiboTopicRanges('#tag1 #tag2')).toEqual([]);
    expect(findWeiboTopicRanges('#tag1 #tag2 #tag3')).toEqual([]);
    expect(findWeiboTopicRanges('#tag1 #')).toEqual([]);
  });

  it('前面夹着普通标签时，后面的微博话题仍能识别', () => {
    expect(findWeiboTopicRanges('#普通标签 和 #话题#')).toEqual([
      { from: 8, to: 12 },
    ]);
  });
});

describe('overlapsWeiboRange', () => {
  it('半开区间：只在端点相接不算重叠', () => {
    const ranges = [{ from: 4, to: 8 }];
    expect(overlapsWeiboRange(ranges, 0, 4)).toBe(false);
    expect(overlapsWeiboRange(ranges, 8, 10)).toBe(false);
    expect(overlapsWeiboRange(ranges, 3, 5)).toBe(true);
    expect(overlapsWeiboRange(ranges, 7, 9)).toBe(true);
  });
});

describe('positionInWeiboRanges', () => {
  const text = '第一行\n今天#话题#正文';
  const ranges = findWeiboTopicRanges(text);

  it('多行文本里的缓存位置能命中微博话题', () => {
    const start = text.indexOf('#话题');
    expect(
      positionInWeiboRanges(
        text,
        { start: { line: 1, col: start - 4 }, end: { line: 1, col: start - 4 + 3 } },
        ranges
      )
    ).toBe(true);
    // 闭合 # 开启的第二个标签（#正文）同样在话题区间内
    expect(
      positionInWeiboRanges(
        text,
        { start: { line: 1, col: start - 4 + 3 }, end: { line: 1, col: start - 4 + 6 } },
        ranges
      )
    ).toBe(true);
  });

  it('区间外的普通标签不受影响，越界位置返回 false', () => {
    expect(
      positionInWeiboRanges(
        text,
        { start: { line: 0, col: 0 }, end: { line: 0, col: 2 } },
        ranges
      )
    ).toBe(false);
    expect(
      positionInWeiboRanges(
        text,
        { start: { line: 9, col: 0 }, end: { line: 9, col: 1 } },
        ranges
      )
    ).toBe(false);
  });
});

describe('开关默认值', () => {
  it('默认开启，可关闭再打开', () => {
    expect(isWeiboTopicFixEnabled()).toBe(true);
    setWeiboTopicFixEnabled(false);
    expect(isWeiboTopicFixEnabled()).toBe(false);
    setWeiboTopicFixEnabled(true);
    expect(isWeiboTopicFixEnabled()).toBe(true);
  });
});

describe('filterTagsOutsideWeibo', () => {
  const text = '#今天求梓树味的票票#\n真实标签 #book';
  const tags = [
    { tag: '#今天求梓树味的票票', position: { start: { line: 0, col: 0 }, end: { line: 0, col: 10 } } },
    { tag: '#book', position: { start: { line: 1, col: 5 }, end: { line: 1, col: 10 } } },
  ];

  it('剔除话题里的伪标签，保留真实标签', () => {
    expect(filterTagsOutsideWeibo(text, tags)).toEqual([tags[1]]);
  });

  it('没有话题时原样返回全部标签', () => {
    expect(filterTagsOutsideWeibo('真实标签 #book', [tags[1]])).toEqual([tags[1]]);
  });
});
