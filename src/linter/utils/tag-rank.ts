/**
 * 全库标签的聚合与排序规则（纯逻辑，不 import obsidian，单测直接覆盖）。
 *
 * 输入是「每篇笔记去重后的标签列表」（`#` 前缀已由采集方去掉）；聚合规则：
 *
 * - **大小写不敏感合并**：`#Book` 与 `#book` 在 Obsidian 里是同一个标签，分开列
 *   只会让人以为是两个。代表写法取出现得更多的那份大小写，同数保留先遇到的
 *   （遍历顺序即文件顺序，先遇到的通常也是用户先写下的那副）；
 * - **次数 = 用到该标签的笔记数**（每篇笔记先去重再计数），与属性管理页签的
 *   「使用次数」同一口径——都回答「有多少篇笔记在用」；
 * - 排序：次数降序，同数按名称排——「最常用的排最前」，与属性管理、列表值
 *   候选的排序同一思路。
 */

export interface VaultTagStat {
  /** 标签本体（不带 `#`），保留库里见到的写法 */
  tag: string;
  /** 用到该标签的笔记数 */
  count: number;
}

export function rankVaultTags(perFile: readonly (readonly string[])[]): VaultTagStat[] {
  // lower → 次数 + 各写法的出现次数；variants 用 Map 的插入序保住「先遇到的」
  const merged = new Map<string, { count: number; variants: Map<string, number> }>();

  for (const tags of perFile) {
    for (const raw of tags) {
      const tag = raw.trim();
      if (!tag) continue;

      const lower = tag.toLowerCase();
      const entry = merged.get(lower) ?? { count: 0, variants: new Map<string, number>() };
      entry.count += 1;
      entry.variants.set(tag, (entry.variants.get(tag) ?? 0) + 1);
      merged.set(lower, entry);
    }
  }

  const stats: VaultTagStat[] = [];
  for (const entry of merged.values()) {
    let tag = '';
    let best = -1;
    for (const [variant, n] of entry.variants) {
      if (n > best) {
        tag = variant;
        best = n;
      }
    }
    stats.push({ tag, count: entry.count });
  }

  return stats.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}
