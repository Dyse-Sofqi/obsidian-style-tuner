import type { YamlPropertyType } from './yaml-attributes';

/**
 * 「添加属性」输入框的候选与过滤规则（纯逻辑，不 import obsidian，单测直接覆盖）。
 *
 * 候选只有一个来源：**库内其它笔记用过的属性键**。数据由视图提供
 * （`metadataTypeManager.getAllPropertyInfos()` 的聚合），视图再排除两类键：
 *
 * - 当前笔记已有的键：那一行本来就在表上，重复提示没有意义；
 * - 「要插入的键」里的标准键：它们是这套笔记的骨架，任何笔记里都常驻一行，
 *   不属于「要添加」的候选空间。
 *
 * 排序按使用次数（count）从多到少——「大家都这么写」的键优先，没有 count 再按
 * 名称排。这和列表值候选「最近添加优先」是同一思路：把用户最可能想要的排最前。
 */

export interface PropertyKeyOption {
  /** frontmatter 键名；选中后真正写进文档的就是它 */
  key: string;
  /** 已知属性类型，决定候选项前的类型图标；读不到为 null */
  type?: YamlPropertyType | null;
  /** 全库中该键出现在多少篇笔记里 */
  count?: number;
}

/** 排序：按 count 降序、同数按名称；同名键（大小写不敏感）只留一个，先到先得。 */
export function rankPropertyKeyOptions(options: readonly PropertyKeyOption[]): PropertyKeyOption[] {
  const seen = new Set<string>();
  const ranked: PropertyKeyOption[] = [];

  for (const option of options) {
    const lower = option.key.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    ranked.push(option);
  }

  ranked.sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || a.key.localeCompare(b.key));
  return ranked;
}

/**
 * 候选的过滤：键名包含输入（忽略大小写）。
 *
 * 单独抽出来和 `filterListValues` 同一个理由——「过滤完还剩几个」直接决定弹层
 * 要不要出现，这条判断写错就会在界面上留下白色小方块。空输入给全部候选：点一下
 * 输入框就能浏览整份列表，是「下拉列表」的本意。
 */
export function filterPropertyKeyOptions(
  options: readonly PropertyKeyOption[],
  query: string
): PropertyKeyOption[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...options];

  return options.filter((option) => option.key.toLowerCase().includes(needle));
}

/**
 * 键名大小写不敏感地对齐到 frontmatter 里已有的写法。
 *
 * Obsidian 的属性键不分大小写：文档里已有 `Title`、用户敲了 `title`，写下去就
 * 会出现只差大小写的两份键。这里对齐成已有写法，让 `addProperty` 走「键已存在 →
 * 跳到那一行」的正常路径，而不是真的再加一个键。
 */
export function resolvePropertyKeyCase(
  frontmatter: Record<string, unknown> | null,
  key: string
): string {
  if (!frontmatter) return key;

  const lower = key.toLowerCase();
  for (const existing of Object.keys(frontmatter)) {
    if (existing.toLowerCase() === lower) return existing;
  }

  return key;
}
