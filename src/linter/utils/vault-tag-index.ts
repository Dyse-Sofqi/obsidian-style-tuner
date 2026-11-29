import { App, getAllTags, type CachedMetadata, type TFile } from 'obsidian';
import { rankVaultTags, type VaultTagStat } from './tag-rank';
import {
  applyTextEdits,
  offsetAtLineCol,
  renameTagInFrontmatterValue,
  type TextEdit,
} from './tag-rename';
import { logWarn } from './logger';

/** 标签是否命中：精确相等，或子树模式下带 `old/` 前缀（大小写不敏感）。 */
function tagMatches(lower: string, oldLower: string, includeSubtree: boolean): boolean {
  return lower === oldLower || (includeSubtree && lower.startsWith(`${oldLower}/`));
}

/**
 * 全库标签的索引（按使用笔记数排序）。
 *
 * 标签管理页签的数据源：遍历全库缓存的 `getAllTags`（frontmatter 的 `tags` 与
 * 行内 `#标签` 都算，返回值带 `#` 前缀，这里统一去掉），每篇笔记**大小写不敏感
 * 地去重**——一篇笔记里 `#Book` 和 `#book` 只算一次，交给 `rankVaultTags` 聚合
 * 排序（合并规则见那份纯逻辑）。
 *
 * 扫描一次要遍历全库缓存，所以结果整体缓存一份，由调用方在元数据变化时
 * `invalidate()`——与 `ListValueIndex` 同一套约定。
 */
export class VaultTagIndex {
  private cache: VaultTagStat[] | null = null;

  constructor(private readonly app: App) {}

  /** 元数据变化后调用；下次取值时重建。 */
  invalidate(): void {
    this.cache = null;
  }

  /** 全库标签统计，已按使用笔记数从高到低排序。 */
  get(): VaultTagStat[] {
    if (!this.cache) this.cache = this.build();
    return this.cache;
  }

  private build(): VaultTagStat[] {
    const perFile: string[][] = [];

    for (const file of this.app.vault.getMarkdownFiles()) {
      const cache = this.app.metadataCache.getFileCache(file);
      if (!cache) continue;

      const seen = new Set<string>();
      const tags: string[] = [];
      for (const raw of getAllTags(cache) ?? []) {
        const tag = raw.replace(/^#+/, '').trim();
        if (!tag) continue;

        const lower = tag.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        tags.push(tag);
      }
      perFile.push(tags);
    }

    return rankVaultTags(perFile);
  }
}

/** 缓存里是否用了某个标签（frontmatter 与行内都算，大小写不敏感，含子树语义）。 */
function fileUsesTag(cache: CachedMetadata, tagLower: string, includeSubtree: boolean): boolean {
  for (const raw of getAllTags(cache) ?? []) {
    if (tagMatches(raw.replace(/^#+/, '').trim().toLowerCase(), tagLower, includeSubtree)) {
      return true;
    }
  }
  return false;
}

/** frontmatter 里是否真的有 `tags` / `tag` 键。 */
function hasFrontmatterTagKey(cache: CachedMetadata): boolean {
  const frontmatter = cache.frontmatter as Record<string, unknown> | undefined;
  return (
    !!frontmatter && (Object.hasOwn(frontmatter, 'tags') || Object.hasOwn(frontmatter, 'tag'))
  );
}

/** 正文里是否有该标签的行内形式（`cache.tags`，含子树语义）。 */
function hasInlineTag(cache: CachedMetadata, tagLower: string, includeSubtree: boolean): boolean {
  for (const cached of cache.tags ?? []) {
    if (tagMatches(cached.tag.replace(/^#+/, '').trim().toLowerCase(), tagLower, includeSubtree)) {
      return true;
    }
  }
  return false;
}

/** 批量重命名的进度：targets 是按缓存挑出的笔记总数。 */
export interface TagRenameProgress {
  done: number;
  total: number;
  failed: number;
}

export interface TagRenameOptions {
  /** 子树重命名：`#old/x` 一并改成 `#new/x`（与 Tag Wrangler 的层级语义一致）。 */
  includeSubtree?: boolean;
  /** 每改完一篇笔记回调一次，供进度提示。 */
  onProgress?: (progress: TagRenameProgress) => void;
}

/**
 * 批量重命名一个标签：把所有用到它的笔记改写到新名字，返回进度汇总。
 *
 * 每篇笔记分两段写（**先正文、后 frontmatter**——frontmatter 改写会移位文件
 * 开头的字节，缓存里的正文位置只对改写前的原文有效，反过来会替换到错误的地方）：
 *
 * - **正文行内**：按缓存位置替换（`cache.tags[].position`，解析器认定的才是
 *   标签），代码块与行内代码里的 `#book` 天然不会被误碰——与 Tag Wrangler
 *   同一套思路。子树模式下按各命中的写法换算替换文本（后缀保留原样）。
 * - **frontmatter**：走 `processFrontMatter`（转义与数组形态由它负责——与文档
 *   属性页签的写入口一致）。只有真的有 `tags` / `tag` 键才写：没有 frontmatter
 *   的笔记不能凭空造出一个空块（与 `deleteProperty` 同一条底线）；值没变也不写。
 *
 * 只按缓存挑出真正用到该标签的笔记，其余文件一个字节都不碰；单篇失败只记告警并
 * 计入 `failed`，不中断批量（其余笔记照常改完）。
 */
export async function renameVaultTag(
  app: App,
  oldTag: string,
  newTag: string,
  options: TagRenameOptions = {}
): Promise<TagRenameProgress> {
  const { includeSubtree = false, onProgress } = options;
  const oldRaw = oldTag.trim().replace(/^#+/, '');
  const oldLower = oldRaw.toLowerCase();
  const newTagClean = newTag.trim().replace(/^#+/, '');
  // 只差大小写**不是**没改：那是「统一写法」的正经操作——匹配仍按大小写不敏感
  // 命中所有变体，改写统一成新写法。只有完全同名才是真正的无操作。
  if (!oldLower || !newTagClean || newTagClean === oldRaw) {
    return { done: 0, total: 0, failed: 0 };
  }

  const replacement = `#${newTagClean}`;

  const targets: { file: TFile; cache: CachedMetadata }[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const cache = app.metadataCache.getFileCache(file);
    if (!cache) continue;
    if (fileUsesTag(cache, oldLower, includeSubtree)) targets.push({ file, cache });
  }

  let done = 0;
  let failed = 0;

  for (const { file, cache } of targets) {
    let fileFailed = false;

    if (hasInlineTag(cache, oldLower, includeSubtree)) {
      try {
        await app.vault.process(file, (content) => {
          const edits: TextEdit[] = [];
          for (const cached of cache.tags ?? []) {
            const body = cached.tag.replace(/^#+/, '');
            const lower = body.toLowerCase();
            // 精确命中换成新名字；子树命中换成「新前缀 + 原后缀」（层级部分的
            // 大小写是用户自己的，不统一）
            let text: string | null = null;
            if (lower === oldLower) text = replacement;
            else if (includeSubtree && lower.startsWith(`${oldLower}/`)) {
              text = `#${newTagClean}${body.slice(oldLower.length)}`;
            }
            if (text === null) continue;

            const start = offsetAtLineCol(
              content,
              cached.position.start.line,
              cached.position.start.col
            );
            if (start === null) continue;
            const end = offsetAtLineCol(content, cached.position.end.line, cached.position.end.col);
            if (end === null || end < start) continue;
            edits.push({ start, end, text });
          }
          return applyTextEdits(content, edits);
        });
      } catch (error) {
        fileFailed = true;
        logWarn(
          `could not rename inline tags in "${file.path}": ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    if (hasFrontmatterTagKey(cache)) {
      try {
        await app.fileManager.processFrontMatter(file, (frontmatter) => {
          for (const key of ['tags', 'tag'] as const) {
            if (!Object.hasOwn(frontmatter, key)) continue;
            const next = renameTagInFrontmatterValue(
              frontmatter[key],
              oldLower,
              newTagClean,
              includeSubtree
            );
            // 引用相等 = 没命中，不赋值，让 processFrontMatter 少做无谓写盘
            if (next !== frontmatter[key]) frontmatter[key] = next;
          }
        });
      } catch (error) {
        fileFailed = true;
        logWarn(
          `could not rename the tag in the frontmatter of "${file.path}": ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    done += 1;
    if (fileFailed) failed += 1;
    onProgress?.({ done, total: targets.length, failed });
  }

  return { done, total: targets.length, failed };
}
