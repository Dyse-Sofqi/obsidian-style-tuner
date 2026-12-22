/**
 * 标签重命名的纯规则（不 import obsidian，单测直接覆盖）。
 *
 * Obsidian 的标签大小写不敏感（`#Book` 与 `#book` 是同一个），重命名要同时命中
 * 所有大小写变体，统一写成新名字。两处要改：
 *
 * - **frontmatter 的 `tags` / `tag`**：值有两种形态——YAML 数组、逗号分隔的字符串；
 *   实际改写交给 `processFrontMatter`（转义由它负责），这里只算出新值；
 * - **正文行内 `#标签`**：**按缓存位置替换**，不做全文正则——位置来自 Obsidian
 *   的解析缓存（`cache.tags[].position`），只有解析器认定的标签才在里面，代码块
 *   与行内代码里的 `#book` 天然不会被误改（正则方案做不到，也是 Tag Wrangler
 *   的做法）。
 *
 * 子树重命名（`includeSubtree`）：开启后 `#old/sub`、`#old/a/b` 这类**后代标签**
 * 也跟着改前缀（`#old/a/b` → `#new/a/b`，层级语义与 Tag Wrangler 一致）；关闭时
 * 只精确改本名，嵌套标签原样不动。
 *
 * **只差大小写的重命名是真实操作**（统一写法）：匹配照常按大小写不敏感命中所有
 * 变体，改写统一成新写法——`#Book` / `#BOOK` / `#book` 混用的话，一次改名全部
 * 归一。调用方（弹窗 / `renameVaultTag`）只在**完全同名**时短路。
 */

/** 标签是否命中：精确相等，或子树模式下带 `old/` 前缀（大小写不敏感）。 */
export function tagMatches(lower: string, oldLower: string, includeSubtree: boolean): boolean {
  return lower === oldLower || (includeSubtree && lower.startsWith(`${oldLower}/`));
}

/** 文本替换的一份编辑：原文的 [start, end) 区间换成 text。 */
export interface TextEdit {
  start: number;
  end: number;
  text: string;
}

/**
 * 把缓存里的 (line, col) 定位换算成原文绝对下标。
 *
 * 行按 `\n` 切（与 Obsidian 缓存一致），CRLF 文件的 `\r` 归在行尾、不影响下一行
 * 的起点。定位越界（文件在缓存生成后被改过）返回 `null`，调用方放弃该处。
 *
 * 同一篇文档要换算多个位置时，先 `buildLineStarts(content)` 一次并传入
 * `lineStarts`，避免每次调用都从头数行（长文档上那是 O(位置数 × 行数)）。
 */
export function offsetAtLineCol(
  content: string,
  line: number,
  col: number,
  lineStarts?: readonly number[]
): number | null {
  if (lineStarts) {
    if (!Number.isInteger(line) || line < 0 || line >= lineStarts.length) return null;
    const target = lineStarts[line] + col;
    return target <= content.length ? target : null;
  }
  let offset = 0;
  let current = 0;
  while (current < line) {
    const next = content.indexOf('\n', offset);
    if (next === -1) return null;
    offset = next + 1;
    current += 1;
  }
  const target = offset + col;
  return target <= content.length ? target : null;
}

/**
 * 批量应用文本编辑：按起点从后往前替换，前面的下标不会被后面的改动移位。
 * 越界 / 起点为负的编辑跳过（防御缓存与原文错位）。
 */
export function applyTextEdits(content: string, edits: readonly TextEdit[]): string {
  const ordered = [...edits].sort((a, b) => b.start - a.start);

  let result = content;
  for (const edit of ordered) {
    if (edit.start < 0 || edit.end < edit.start || edit.end > result.length) continue;
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }

  return result;
}

/**
 * 单个标签项的改写：精确命中返回新名字；子树模式下 `old/…` 前缀换成新前缀、
 * **后缀保留原样**（`Book/Old` → `reading/Old`，层级部分的大小写是用户自己的）。
 * 未命中返回 `null`。
 */
function rewriteTagItem(
  item: string,
  oldLower: string,
  newTag: string,
  includeSubtree: boolean
): string | null {
  const body = item.trim().replace(/^#+/, '');
  const lower = body.toLowerCase();

  if (lower === oldLower) return newTag;
  if (includeSubtree && lower.startsWith(`${oldLower}/`)) {
    return newTag + body.slice(oldLower.length);
  }

  return null;
}

/**
 * frontmatter 的 `tags` / `tag` 值改写。
 *
 * 数组形态：命中（大小写不敏感、忽略前导 `#`）的字符串项换成新名字；逗号串形态：
 * 按逗号拆开改写后以 `, ` 连接（与文档属性页签把字符串值规范化为数组的取向一致）。
 * 没有命中就**原样返回同一个引用**——调用方靠引用相等判断「没改」，避免无谓写盘。
 * 形态不认识（对象、数字等）也原样返回。
 */
export function renameTagInFrontmatterValue(
  value: unknown,
  oldLower: string,
  newTag: string,
  includeSubtree = false
): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      if (typeof item !== 'string') return item;
      const rewritten = rewriteTagItem(item, oldLower, newTag, includeSubtree);
      if (rewritten !== null) {
        changed = true;
        return rewritten;
      }
      return item;
    });
    return changed ? next : value;
  }

  if (typeof value === 'string') {
    const parts = value.split(',').map((part) => part.trim());
    let changed = false;
    const next = parts.map((part) => {
      if (!part) return part;
      const rewritten = rewriteTagItem(part, oldLower, newTag, includeSubtree);
      if (rewritten !== null) {
        changed = true;
        return rewritten;
      }
      return part;
    });
    return changed ? next.join(', ') : value;
  }

  return value;
}

/**
 * 从 frontmatter 的 `tags` / `tag` 值里**移除**命中的标签项（数组 / 逗号串两种形态）。
 *
 * 返回 `null` 表示整条键已经没有残留值（数组清空 / 逗号串清空）——调用方应把
 * 键一并删掉，不留 `tags: []` 这种空键；返回原引用表示没有命中（不做无谓写盘）。
 * 命中判定同 `rewriteTagItem`：大小写不敏感、忽略前导 `#`，子树模式下
 * `old/…` 前缀的后代一并移除。
 */
export function removeTagFromFrontmatterValue(
  value: unknown,
  oldLower: string,
  includeSubtree: boolean
): unknown | null {
  if (Array.isArray(value)) {
    let removed = false;
    const next = value.filter((item) => {
      if (typeof item !== 'string') return true;
      const lower = item.trim().replace(/^#+/, '').toLowerCase();
      if (tagMatches(lower, oldLower, includeSubtree)) {
        removed = true;
        return false;
      }
      return true;
    });
    if (!removed) return value;
    return next.length > 0 ? next : null;
  }

  if (typeof value === 'string') {
    const parts = value.split(',').map((part) => part.trim());
    const kept = parts.filter((part) => {
      if (part === '') return false;
      return !tagMatches(part.replace(/^#+/, '').toLowerCase(), oldLower, includeSubtree);
    });
    if (kept.length === parts.length) return value;
    if (kept.length === 0) return null;
    return kept.join(', ');
  }

  return value;
}
