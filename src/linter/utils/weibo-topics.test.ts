import { describe, expect, it } from 'vitest';
import {
  buildLineStarts,
  filterTagsOutsideWeibo,
  findWeiboTopicRanges,
  offsetAtLineColFromStarts,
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
  it('默认关闭，可开启再关闭', () => {
    expect(isWeiboTopicFixEnabled()).toBe(false);
    setWeiboTopicFixEnabled(true);
    expect(isWeiboTopicFixEnabled()).toBe(true);
    setWeiboTopicFixEnabled(false);
    expect(isWeiboTopicFixEnabled()).toBe(false);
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

  it('长文档（大量行 / 大量话题）下结果与逐标签判断一致', () => {
    const lines: string[] = [];
    for (let i = 0; i < 2000; i++) {
      lines.push(i % 50 === 0 ? `#话题${i}# 正文 #tag${i}` : `第 ${i} 行普通正文`);
    }
    const longText = lines.join('\n');
    const longTags: { tag: string; position: { start: { line: number; col: number }; end: { line: number; col: number } } }[] = [];
    for (let i = 0; i < 2000; i += 50) {
      const lineStart = longText.indexOf(`#话题${i}#`);
      const line = longText.slice(0, lineStart).split('\n').length - 1;
      const col = lineStart - (longText.lastIndexOf('\n', lineStart - 1) + 1);
      longTags.push({
        tag: `#话题${i}`,
        position: { start: { line, col }, end: { line, col: col + `#话题${i}`.length } },
      });
      const tagStart = longText.indexOf(`#tag${i}`, lineStart);
      const tagCol = tagStart - (longText.lastIndexOf('\n', tagStart - 1) + 1);
      longTags.push({
        tag: `#tag${i}`,
        position: { start: { line, col: tagCol }, end: { line, col: tagCol + `#tag${i}`.length } },
      });
    }
    const filtered = filterTagsOutsideWeibo(longText, longTags);
    expect(filtered.map((t) => t.tag)).toEqual(
      longTags.filter((t) => t.tag.startsWith('#tag')).map((t) => t.tag)
    );
  });
});

describe('buildLineStarts / offsetAtLineColFromStarts', () => {
  it('行起点表与逐行 indexOf 的结果一致（含 CRLF 与越界）', () => {
    const text = 'ab\ncd\r\nef';
    const starts = buildLineStarts(text);
    expect(starts).toEqual([0, 3, 7]);
    expect(offsetAtLineColFromStarts(starts, text.length, 0, 1)).toBe(1);
    expect(offsetAtLineColFromStarts(starts, text.length, 1, 0)).toBe(3);
    expect(offsetAtLineColFromStarts(starts, text.length, 2, 2)).toBe(9);
    expect(offsetAtLineColFromStarts(starts, text.length, 3, 0)).toBeNull();
    expect(offsetAtLineColFromStarts(starts, text.length, 2, 99)).toBeNull();
    expect(offsetAtLineColFromStarts(starts, text.length, -1, 0)).toBeNull();
  });

  it('传入行起点表时 positionInWeiboRanges 与不传时结果一致', () => {
    const text = '第一行\n今天#话题#正文\n#tag';
    const ranges = findWeiboTopicRanges(text);
    const starts = buildLineStarts(text);
    const posIn = { start: { line: 1, col: 2 }, end: { line: 1, col: 6 } };
    const posOut = { start: { line: 2, col: 0 }, end: { line: 2, col: 4 } };
    expect(positionInWeiboRanges(text, posIn, ranges, starts)).toBe(true);
    expect(positionInWeiboRanges(text, posIn, ranges)).toBe(true);
    expect(positionInWeiboRanges(text, posOut, ranges, starts)).toBe(false);
    expect(positionInWeiboRanges(text, posOut, ranges)).toBe(false);
  });
});
