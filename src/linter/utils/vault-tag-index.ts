import { App, getAllTags, type CachedMetadata, type TFile } from 'obsidian';
import { rankVaultTags, type VaultTagStat } from './tag-rank';
import type { BatchFileSnapshot } from './batch-history';
import {
  applyTextEdits,
  offsetAtLineCol,
  removeTagFromFrontmatterValue,
  renameTagInFrontmatterValue,
  tagMatches,
  type TextEdit,
} from './tag-rename';
import { logWarn } from './logger';
import {
  findWeiboTopicRanges,
  isWeiboTopicFixEnabled,
  positionInWeiboRanges,
} from './weibo-topics';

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
  private pending: Promise<VaultTagStat[]> | null = null;
  private perFileTags = new Map<string, string[]>();
  private generation = 0;

  constructor(private readonly app: App) {}

  /** 元数据变化后调用；下次取值时重建。 */
  invalidate(): void {
    this.generation += 1;
    this.cache = null;
    this.pending = null;
    this.perFileTags.clear();
  }

  /** 最近一次建好的缓存（尚未建好时为空数组，供同步回调取用）。 */
  getCached(): VaultTagStat[] {
    return this.cache ?? [];
  }

  /** 全库标签统计，已按使用笔记数从高到低排序。 */
  async get(): Promise<VaultTagStat[]> {
    if (this.cache) return this.cache;
    if (this.pending) return this.pending;

    const generation = this.generation;
    const loading = this.build(generation);
    this.pending = loading;
    try {
      const result = await loading;
      if (generation === this.generation) this.cache = result;
      return result;
    } finally {
      if (this.pending === loading) this.pending = null;
    }
  }

  /** 使用某标签的笔记数（内存口径，大小写不敏感，可含子树）。 */
  countFilesUsingTag(tagLower: string, includeSubtree: boolean): number {
    let count = 0;
    for (const tags of this.perFileTags.values()) {
      if (tags.some((tag) => tagMatches(tag, tagLower, includeSubtree))) count += 1;
    }
    return count;
  }

  private async build(generation: number): Promise<VaultTagStat[]> {
    const perFile: string[][] = [];
    const perFileTags = new Map<string, string[]>();
    const fixEnabled = isWeiboTopicFixEnabled();

    for (const file of this.app.vault.getMarkdownFiles()) {
      const cache = this.app.metadataCache.getFileCache(file);
      if (!cache) continue;

      const tags = await collectTagsForFile(this.app, file, cache, fixEnabled);
      perFileTags.set(file.path, tags.map((tag) => tag.toLowerCase()));
      perFile.push(tags);
    }

    if (generation === this.generation) this.perFileTags = perFileTags;
    return rankVaultTags(perFile);
  }
}

function stripHash(raw: string): string {
  return raw.replace(/^#+/, '').trim();
}

/** 只要 frontmatter 里的标签（行内标签由 cache.tags 单独过滤）。 */
function getFrontmatterTags(cache: CachedMetadata): string[] {
  if (!cache.frontmatter) return [];
  return getAllTags({ frontmatter: cache.frontmatter } as CachedMetadata) ?? [];
}

/** 一篇笔记的全部标签：frontmatter 原样 + 行内标签（开启修正时剔除微博话题）。 */
async function collectTagsForFile(
  app: App,
  file: TFile,
  cache: CachedMetadata,
  fixEnabled: boolean
): Promise<string[]> {
  const seen = new Set<string>();
  const tags: string[] = [];
  const push = (raw: string): void => {
    const tag = stripHash(raw);
    if (!tag) return;
    const lower = tag.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    tags.push(tag);
  };

  for (const raw of getFrontmatterTags(cache)) push(raw);

  let inline = cache.tags ?? [];
  if (fixEnabled && inline.length > 0) {
    let content: string | null = null;
    try {
      content = await app.vault.cachedRead(file);
    } catch {
      content = null;
    }
    if (content !== null) {
      const ranges = findWeiboTopicRanges(content);
      inline = inline.filter(
        (cached) => !positionInWeiboRanges(content, cached.position, ranges)
      );
    }
  }
  for (const cached of inline) push(cached.tag);

  return tags;
}

/** 该笔记是否真的用到了某标签（开启修正时忽略微博话题里的行内误判）。 */
async function fileUsesTagFiltered(
  app: App,
  file: TFile,
  cache: CachedMetadata,
  tagLower: string,
  includeSubtree: boolean
): Promise<boolean> {
  for (const raw of getFrontmatterTags(cache)) {
    if (tagMatches(stripHash(raw).toLowerCase(), tagLower, includeSubtree)) return true;
  }
  const inline = cache.tags ?? [];
  if (inline.length === 0) return false;

  const matches = (raw: string): boolean =>
    tagMatches(stripHash(raw).toLowerCase(), tagLower, includeSubtree);
  if (!isWeiboTopicFixEnabled()) return inline.some((cached) => matches(cached.tag));

  let content: string;
  try {
    content = await app.vault.cachedRead(file);
  } catch {
    return inline.some((cached) => matches(cached.tag));
  }
  const ranges = findWeiboTopicRanges(content);
  return inline.some(
    (cached) =>
      matches(cached.tag) &&
      !positionInWeiboRanges(content, cached.position, ranges)
  );
}

/** 缓存里是否用了某个标签（frontmatter 与行内都算，大小写不敏感，含子树语义）。 */
export function fileUsesTag(cache: CachedMetadata, tagLower: string, includeSubtree: boolean): boolean {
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

/** 批量进度的计数（进度通知只需要这几个数，不携带快照）。 */
export interface TagRenameProgressCounters {
  done: number;
  total: number;
  failed: number;
}

/** 批量进度的汇总：计数 + 逐篇全文快照（供批量历史撤回 / 重做）。 */
export interface TagRenameProgress extends TagRenameProgressCounters {
  /** 逐篇的全文前后快照（内容没变的笔记不进），供批量历史撤回 / 重做。 */
  snapshots: BatchFileSnapshot[];
}

export interface TagRenameOptions {
  /** 子树重命名：`#old/x` 一并改成 `#new/x`（与 Tag Wrangler 的层级语义一致）。 */
  includeSubtree?: boolean;
  /** 每改完一篇笔记回调一次，供进度提示。 */
  onProgress?: (progress: TagRenameProgressCounters) => void;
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
    return { done: 0, total: 0, failed: 0, snapshots: [] };
  }

  const replacement = `#${newTagClean}`;

  const targets: { file: TFile; cache: CachedMetadata }[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const cache = app.metadataCache.getFileCache(file);
    if (!cache) continue;
    if (await fileUsesTagFiltered(app, file, cache, oldLower, includeSubtree)) {
      targets.push({ file, cache });
    }
  }

  let done = 0;
  let failed = 0;
  const snapshots: BatchFileSnapshot[] = [];

  for (const { file, cache } of targets) {
    // 全文快照：撤回 / 重做按文件整篇还原（行内 + frontmatter 一次覆盖）。
    // before 在任何写入前取，after 在两段写都结束后取
    const before = await app.vault.cachedRead(file);
    let fileFailed = false;

    if (hasInlineTag(cache, oldLower, includeSubtree)) {
      try {
        await app.vault.process(file, (content) => {
          const edits: TextEdit[] = [];
          const weiboRanges = isWeiboTopicFixEnabled() ? findWeiboTopicRanges(content) : [];
          for (const cached of cache.tags ?? []) {
            // 开启微博话题修正时，`#话题#` 里被误判的标签不参与重命名
            if (weiboRanges.length > 0 && positionInWeiboRanges(content, cached.position, weiboRanges)) {
              continue;
            }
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
          return edits.length === 0 ? content : applyTextEdits(content, edits);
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

    const after = await app.vault.cachedRead(file);
    if (after !== before) snapshots.push({ path: file.path, before, after });

    done += 1;
    if (fileFailed) failed += 1;
    onProgress?.({ done, total: targets.length, failed });
  }

  return { done, total: targets.length, failed, snapshots };
}

/**
 * 批量删除一个标签：把所有用到它的笔记里的该标签移除，返回进度汇总。
 *
 * 与 `renameVaultTag` 共用同一套定位与两段写（先正文后 frontmatter），差异只在
 * 两点：
 *
 * - **正文**：命中位置替换为空串，且把标签前的**一个空格一并吃掉**
 *   （`读了一本 #book` → `读了一本`，不留双空格）；
 * - **frontmatter**：命中的项从 `tags` / `tag` 里移除；若移除后整条键没有残留值
 *   （数组清空 / 逗号串清空），把键一并删掉——不留 `tags: []` 这种空键。
 *
 * 子树语义由 `includeSubtree` 控制（缺省 true，与 Tag Wrangler 的层级行为一致；
 * 关闭则只删精确命中的本名，`old/…` 后代原样保留）。只按缓存挑出真正用到的笔记；
 * 单篇失败只记告警并计入 `failed`，不中断批量。
 */
export async function deleteVaultTag(
	app: App,
	oldTag: string,
	options: TagRenameOptions = {}
): Promise<TagRenameProgress> {
	// includeSubtree 缺省 true：删除的层级语义与 Tag Wrangler 一致（删父连后代）
	const { includeSubtree = true, onProgress } = options;
	const oldLower = oldTag.trim().replace(/^#+/, '').toLowerCase();
	if (!oldLower) return { done: 0, total: 0, failed: 0, snapshots: [] };

	const targets: { file: TFile; cache: CachedMetadata }[] = [];
	for (const file of app.vault.getMarkdownFiles()) {
		const cache = app.metadataCache.getFileCache(file);
		if (!cache) continue;
		if (await fileUsesTagFiltered(app, file, cache, oldLower, includeSubtree)) {
			targets.push({ file, cache });
		}
	}

	let done = 0;
	let failed = 0;
	const snapshots: BatchFileSnapshot[] = [];

	for (const { file, cache } of targets) {
		// 全文快照：撤回 / 重做按文件整篇还原（与 renameVaultTag 同一套约定）
		const before = await app.vault.cachedRead(file);
		let fileFailed = false;

		if (hasInlineTag(cache, oldLower, includeSubtree)) {
			try {
				await app.vault.process(file, (content) => {
					const edits: TextEdit[] = [];
					const weiboRanges = isWeiboTopicFixEnabled() ? findWeiboTopicRanges(content) : [];
					for (const cached of cache.tags ?? []) {
						// 开启微博话题修正时，`#话题#` 里被误判的标签不参与删除
						if (weiboRanges.length > 0 && positionInWeiboRanges(content, cached.position, weiboRanges)) {
							continue;
						}
						const body = cached.tag.replace(/^#+/, '');
						if (!tagMatches(body.toLowerCase(), oldLower, includeSubtree)) continue;
						const start = offsetAtLineCol(
							content,
							cached.position.start.line,
							cached.position.start.col
						);
						if (start === null) continue;
						const end = offsetAtLineCol(content, cached.position.end.line, cached.position.end.col);
						if (end === null || end < start) continue;
						// 吃掉标签前的一个空格：删除后不留双空格
						const trimmedStart = start > 0 && content[start - 1] === ' ' ? start - 1 : start;
						edits.push({ start: trimmedStart, end, text: '' });
					}
					return edits.length === 0 ? content : applyTextEdits(content, edits);
				});
			} catch (error) {
				fileFailed = true;
				logWarn(
					`could not delete inline tags in "${file.path}": ${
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
						const next = removeTagFromFrontmatterValue(frontmatter[key], oldLower, includeSubtree);
						if (next === null) delete frontmatter[key];
						else if (next !== frontmatter[key]) frontmatter[key] = next;
					}
				});
			} catch (error) {
				fileFailed = true;
				logWarn(
					`could not delete the tag from the frontmatter of "${file.path}": ${
						error instanceof Error ? error.message : String(error)
					}`
				);
			}
		}

		const after = await app.vault.cachedRead(file);
		if (after !== before) snapshots.push({ path: file.path, before, after });

		done += 1;
		if (fileFailed) failed += 1;
		onProgress?.({ done, total: targets.length, failed });
	}

	return { done, total: targets.length, failed, snapshots };
}
