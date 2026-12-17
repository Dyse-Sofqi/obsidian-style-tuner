/**
 * 标签管理里的「隐藏使用该标签的文档」配置。
 *
 * 纯逻辑模块（不依赖 obsidian），单测直接覆盖：标签名统一去掉前导 `#`、
 * trim 并转小写；隐藏列表里只存归一化后的标签名，比较时大小写不敏感。
 * 目前按**精确标签名**匹配（一个标签一个眼睛开关），不隐式带动子标签，
 * 这样每行图标的状态与用户点击切换的语义一一对应。
 */

/** 归一化单个标签名：去掉前导 `#`、去首尾空白、转小写。 */
export function normalizeTagName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^#+/, '').trim().toLowerCase();
}

/** 归一化设置里读出的隐藏标签列表（过滤空值并去重，保持首次出现顺序）。 */
export function normalizeHiddenTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    const tag = normalizeTagName(item);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
  }
  return result;
}

/** 某个标签是否在隐藏列表中（大小写不敏感）。 */
export function isHiddenTag(tag: string, hiddenTags: readonly string[]): boolean {
  const normalized = normalizeTagName(tag);
  if (!normalized) return false;
  return hiddenTags.some((hidden) => normalizeTagName(hidden) === normalized);
}

/** 一组标签里是否有命中隐藏列表的标签。 */
export function hasHiddenTag(
  tags: readonly string[],
  hiddenTags: readonly string[]
): boolean {
  if (tags.length === 0 || hiddenTags.length === 0) return false;
  const hidden = new Set(
    hiddenTags.map((tag) => normalizeTagName(tag)).filter((tag) => tag !== '')
  );
  if (hidden.size === 0) return false;
  return tags.some((tag) => hidden.has(normalizeTagName(tag)));
}
