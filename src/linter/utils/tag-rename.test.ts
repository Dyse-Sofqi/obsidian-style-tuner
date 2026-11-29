import { describe, expect, it } from 'vitest';
import { applyTextEdits, offsetAtLineCol, renameTagInFrontmatterValue } from './tag-rename';

describe('offsetAtLineCol', () => {
  const content = 'first\nsecond\n#book\nlast';

  it('按 \\n 切行换算绝对下标', () => {
    expect(offsetAtLineCol(content, 0, 0)).toBe(0);
    expect(offsetAtLineCol(content, 2, 1)).toBe(14); // b
    expect(offsetAtLineCol(content, 3, 0)).toBe(19);
  });

  it('CRLF 的 \\r 归在行尾，不影响下一行起点', () => {
    const crlf = 'abc\r\n#book';
    expect(offsetAtLineCol(crlf, 1, 0)).toBe(5);
    expect(offsetAtLineCol(crlf, 1, 1)).toBe(6);
  });

  it('越界返回 null（防御缓存与原文错位）', () => {
    expect(offsetAtLineCol(content, 10, 0)).toBeNull();
    expect(offsetAtLineCol(content, 1, 999)).toBeNull();
  });
});

describe('applyTextEdits', () => {
  it('从后往前替换，前面的下标不被移位', () => {
    const edits = [
      { start: 13, end: 18, text: '#reading' }, // '#book'
      { start: 0, end: 5, text: '#novel' }, // 'first'
    ];
    expect(applyTextEdits('first\nsecond\n#book\nlast', edits)).toBe(
      '#novel\nsecond\n#reading\nlast'
    );
  });

  it('越界与倒序区间的编辑跳过', () => {
    expect(applyTextEdits('abc', [{ start: 2, end: 99, text: 'X' }])).toBe('abc');
    expect(applyTextEdits('abc', [{ start: 5, end: 8, text: 'X' }])).toBe('abc');
    expect(applyTextEdits('abc', [{ start: 0, end: 3, text: 'X' }])).toBe('X');
  });

  it('空编辑原样返回', () => {
    expect(applyTextEdits('abc', [])).toBe('abc');
  });
});

describe('renameTagInFrontmatterValue', () => {
  const old = 'book';

  it('数组形态：命中的项换成新名字', () => {
    expect(renameTagInFrontmatterValue(['a', 'Book', 'c'], old, 'reading')).toEqual([
      'a',
      'reading',
      'c',
    ]);
  });

  it('数组形态：没命中就原样返回同一个引用（调用方靠它避免无谓写盘）', () => {
    const value = ['a', 'novel'];
    expect(renameTagInFrontmatterValue(value, old, 'reading')).toBe(value);
  });

  it('逗号串形态：拆开改写后以逗号空格连接', () => {
    expect(renameTagInFrontmatterValue('a, Book, c', old, 'reading')).toBe('a, reading, c');
    expect(renameTagInFrontmatterValue('Book', old, 'reading')).toBe('reading');
  });

  it('带前导 # 的项也参与匹配，写入时不带 #', () => {
    expect(renameTagInFrontmatterValue(['#book'], old, 'reading')).toEqual(['reading']);
  });

  it('只差大小写也照常改写（统一写法）', () => {
    expect(renameTagInFrontmatterValue(['Book', 'BOOK'], 'book', 'book')).toEqual([
      'book',
      'book',
    ]);
  });

  it('非字符串项与未知形态原样保留', () => {
    const object = { tags: 'book' };
    expect(renameTagInFrontmatterValue([42, object], old, 'reading')).toEqual([42, object]);
    expect(renameTagInFrontmatterValue(42, old, 'reading')).toBe(42);
    expect(renameTagInFrontmatterValue(object, old, 'reading')).toBe(object);
  });
});

describe('renameTagInFrontmatterValue 子树模式', () => {
  it('数组：old/x 前缀换成新前缀，后缀大小写保留', () => {
    expect(
      renameTagInFrontmatterValue(['book', 'Book/Old', 'bookish'], 'book', 'reading', true)
    ).toEqual(['reading', 'reading/Old', 'bookish']);
  });

  it('关闭子树时嵌套标签不动', () => {
    expect(renameTagInFrontmatterValue(['Book/Old'], 'book', 'reading')).toEqual(['Book/Old']);
  });

  it('逗号串同样支持子树', () => {
    expect(renameTagInFrontmatterValue('a, book/note', 'book', 'reading', true)).toBe(
      'a, reading/note'
    );
  });

  it('更深层级一并改写前缀', () => {
    expect(renameTagInFrontmatterValue(['book/a/b'], 'book', 'reading', true)).toEqual([
      'reading/a/b',
    ]);
  });
});
