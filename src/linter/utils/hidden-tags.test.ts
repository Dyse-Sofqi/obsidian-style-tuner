import { describe, expect, it } from 'vitest';
import {
  hasHiddenTag,
  isHiddenTag,
  normalizeHiddenTags,
  normalizeTagName,
} from './hidden-tags';

describe('normalizeTagName', () => {
  it('去掉前导 #、首尾空白并转小写', () => {
    expect(normalizeTagName('  #Private/Tag  ')).toBe('private/tag');
    expect(normalizeTagName('##Spec')).toBe('spec');
    expect(normalizeTagName('中文标签')).toBe('中文标签');
  });

  it('非字符串与空值返回空串', () => {
    expect(normalizeTagName('   ')).toBe('');
    expect(normalizeTagName('#')).toBe('');
    expect(normalizeTagName(null)).toBe('');
    expect(normalizeTagName(123)).toBe('');
  });
});

describe('normalizeHiddenTags', () => {
  it('非数组返回空列表', () => {
    expect(normalizeHiddenTags(undefined)).toEqual([]);
    expect(normalizeHiddenTags('private')).toEqual([]);
  });

  it('清理条目、去重并保持顺序', () => {
    expect(normalizeHiddenTags([' #Secret ', 'secret', '', '#a/b', null, 42])).toEqual([
      'secret',
      'a/b',
    ]);
  });
});

describe('isHiddenTag', () => {
  const hidden = ['secret', 'work/draft'];
  it('大小写不敏感地精确匹配', () => {
    expect(isHiddenTag('#Secret', hidden)).toBe(true);
    expect(isHiddenTag('WORK/DRAFT', hidden)).toBe(true);
    expect(isHiddenTag('#secret/child', hidden)).toBe(false);
    expect(isHiddenTag('', hidden)).toBe(false);
  });
});

describe('hasHiddenTag', () => {
  const hidden = ['secret'];
  it('任意标签命中即隐藏', () => {
    expect(hasHiddenTag(['public', '#Secret'], hidden)).toBe(true);
    expect(hasHiddenTag(['public', '#secret/child'], hidden)).toBe(false);
    expect(hasHiddenTag(['public'], hidden)).toBe(false);
    expect(hasHiddenTag([], hidden)).toBe(false);
    expect(hasHiddenTag(['secret'], [])).toBe(false);
  });
});
