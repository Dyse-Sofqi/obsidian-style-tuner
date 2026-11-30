import type { App, CachedMetadata, TFile } from 'obsidian';
import type { BatchFileSnapshot } from './batch-history';
import { logWarn } from './logger';
import { isBlankValue } from './properties-model';
import { isReservedPropertyKey } from './yaml-attributes';

/**
 * 属性的全库批量操作（重命名 / 删除）。
 *
 * 交互与「标签管理」的批量重命名 / 删除同一套（参照 `vault-tag-index.ts`）：
 * 按元数据缓存挑出真正用到该键的笔记，逐篇 `processFrontMatter` 改写——转义与
 * 序列化交给 Obsidian，与文档属性页签的写入口一致。属性没有行内形式，只碰
 * frontmatter；没有 frontmatter 的笔记不会凭空造出一个空块。
 *
 * 键名匹配**大小写不敏感**：Obsidian 把 `Title` / `title` 当同一个属性，批量操作
 * 必须把所有变体一并处理。本模块的逐篇判定与改写拆成纯函数（单测覆盖），批量
 * 编排只做进度与失败兜底：单篇失败只记告警并计入 `failed`，不中断批量。
 */

/** 批量进度的计数（进度通知只需要这几个数，不携带快照）。 */
export interface PropertyBatchProgressCounters {
  done: number;
  total: number;
  failed: number;
}

/** 批量进度的汇总：计数 + 逐篇全文快照（供批量历史撤回 / 重做）。 */
export interface PropertyBatchProgress extends PropertyBatchProgressCounters {
  /** 逐篇的全文前后快照（内容没变的笔记不进），供批量历史撤回 / 重做。 */
  snapshots: BatchFileSnapshot[];
}

export interface PropertyBatchOptions {
  /** 每改完一篇笔记回调一次，供进度提示。 */
  onProgress?: (progress: PropertyBatchProgressCounters) => void;
}

/**
 * frontmatter 里大小写不敏感匹配某个键的所有原始键，按书写顺序返回。
 *
 * 同一篇笔记里同逻辑键的多个变体（`Title` 与 `title` 并存）极少见但可能，
 * 重命名时无法决定谁的价值保留，调用方据数组长度跳过这种文件。
 */
export function matchPropertyKeys(
  frontmatter: Record<string, unknown>,
  keyLower: string
): string[] {
  const matches: string[] = [];
  for (const key of Object.keys(frontmatter)) {
    if (key.toLowerCase() === keyLower) matches.push(key);
  }
  return matches;
}

/**
 * 把 frontmatter 中的某个键**原位**重命名：其余键的书写顺序原样保留。
 *
 * 返回新对象、不改动传入对象；旧键不存在时原样返回同一引用——调用方据此跳过
 * 写盘（与标签批量「值没变不写」同一条约定）。`processFrontMatter` 给的是就地
 * 变异的普通对象，应用时需先清空再按序填回（见 `renameVaultProperty`）。
 */
export function renameKeyInPlace(
  frontmatter: Record<string, unknown>,
  oldKey: string,
  newKey: string
): Record<string, unknown> {
  if (!Object.hasOwn(frontmatter, oldKey)) return frontmatter;

  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(frontmatter)) {
    next[key === oldKey ? newKey : key] = value;
  }
  return next;
}

/** 缓存口径：这篇笔记的 frontmatter 里是否用了某个键（大小写不敏感）。 */
function frontmatterHasProperty(cache: CachedMetadata, keyLower: string): boolean {
  const frontmatter = cache.frontmatter as Record<string, unknown> | undefined;
  return !!frontmatter && matchPropertyKeys(frontmatter, keyLower).length > 0;
}

/** 全库有多少篇笔记的 frontmatter 用了某个键（弹窗的影响面计数）。 */
export function countPropertyNotes(app: App, key: string): number {
  const keyLower = key.trim().toLowerCase();
  if (!keyLower) return 0;

  let count = 0;
  for (const file of app.vault.getMarkdownFiles()) {
    const cache = app.metadataCache.getFileCache(file);
    if (cache && frontmatterHasProperty(cache, keyLower)) count += 1;
  }
  return count;
}

/**
 * 合并两个属性的值：**目标「接纳」源**——目标已有的值保持不变（重命名操作里
 * 目标是存活方），源的值只在目标空着的地方补全、在目标是列表的地方追加去重。
 *
 * - 源为空：没有可接纳的值，目标原样保留；
 * - 目标为空：整体接收源的值——最常见的整理场景（散落的键并进规范的键）；
 * - 一方是列表：合成列表，目标的项在前、源的项去重后追加（标量当作单项）；
 * - 双方都是非空标量：目标的值保留、源的值让位——标量没有「并存」的形态，
 *   覆盖任何一方都是丢数据，这里按「目标是存活方」的语义取目标。
 */
export function mergePropertyValues(targetValue: unknown, sourceValue: unknown): unknown {
  if (isBlankValue(sourceValue)) return targetValue;
  if (isBlankValue(targetValue)) return sourceValue;

  if (Array.isArray(targetValue) || Array.isArray(sourceValue)) {
    const items = Array.isArray(targetValue) ? [...targetValue] : [targetValue];
    const incoming = Array.isArray(sourceValue) ? sourceValue : [sourceValue];
    for (const item of incoming) {
      if (!items.some((existing) => sameItem(existing, item))) items.push(item);
    }
    return items;
  }

  return targetValue;
}

/** 列表项去重的相等判定：原始值直接比，嵌套结构按序列化结果比（frontmatter 里极少见）。 */
function sameItem(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * 批量重命名一个属性键：把所有用到它的笔记改写到新键名，返回进度汇总。
 *
 * 完全同名才是没改；只差大小写放行（统一写法）。目标键已存在的笔记执行**合并**：
 * 目标「接纳」源（见 `mergePropertyValues`——目标已有的值保持不变，空位补全、
 * 列表追加去重），随后源键删除。这正是把散落的键（`name`）并进规范键（`memo`）、
 * 或并进固定键（`aliases`）的整理操作；只有两类文件**整篇跳过**并计入 `failed`：
 *
 * - 同一篇里旧键有多个大小写变体——保留谁的值说不清；
 * - 目标键在同一篇里有多个大小写变体——接纳进哪一枚说不清。
 */
export async function renameVaultProperty(
  app: App,
  oldKey: string,
  newKey: string,
  options: PropertyBatchOptions = {}
): Promise<PropertyBatchProgress> {
  const { onProgress } = options;
  const oldTrimmed = oldKey.trim();
  const oldLower = oldTrimmed.toLowerCase();
  const newKeyClean = newKey.trim();
  if (
    !oldLower ||
    !newKeyClean ||
    // 完全同名才是没改；只差大小写是「统一写法」，照常执行
    newKeyClean === oldTrimmed ||
    // 保留键自己不能被重命名（键名由 Obsidian 写死）；但重命名**进**保留键是
    // 合法的整理操作——语义是「合并进它」，走下面的合并分支
    isReservedPropertyKey(oldTrimmed)
  ) {
    return { done: 0, total: 0, failed: 0, snapshots: [] };
  }

  const targets: TFile[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const cache = app.metadataCache.getFileCache(file);
    if (cache && frontmatterHasProperty(cache, oldLower)) targets.push(file);
  }

  let done = 0;
  let failed = 0;
  const snapshots: BatchFileSnapshot[] = [];

  for (const file of targets) {
    // 全文快照：撤回 / 重做按文件整篇还原
    const before = await app.vault.cachedRead(file);
    try {
      let skipped = false;
      await app.fileManager.processFrontMatter(file, (frontmatter) => {
        const oldMatches = matchPropertyKeys(frontmatter, oldLower);
        if (oldMatches.length === 0) return;

        if (oldMatches.length > 1) {
          skipped = true;
          logWarn(
            `skipped renaming the property "${oldTrimmed}" in "${file.path}": the frontmatter has ${oldMatches.length} case variants of the key`
          );
          return;
        }

        const oldMatch = oldMatches[0];
        const newMatches = matchPropertyKeys(frontmatter, newKeyClean.toLowerCase());
        if (newMatches.length > 1) {
          skipped = true;
          logWarn(
            `skipped renaming the property "${oldTrimmed}" in "${file.path}": the frontmatter has ${newMatches.length} case variants of the target key "${newKeyClean}"`
          );
          return;
        }

        if (newMatches.length === 0 || newMatches[0] === oldMatch) {
          // 目标键不存在（或只差大小写的同一枚键）：纯重命名，原位换名
          const next = renameKeyInPlace(frontmatter, oldMatch, newKeyClean);
          if (next === frontmatter) return;
          for (const key of Object.keys(frontmatter)) delete frontmatter[key];
          Object.assign(frontmatter, next);
          return;
        }

        // 目标键已存在：目标「接纳」源——目标已有的值保持不变，源的值并入
        // （空位补全 / 列表追加去重），随后源键删除
        frontmatter[newMatches[0]] = mergePropertyValues(
          frontmatter[newMatches[0]],
          frontmatter[oldMatch]
        );
        delete frontmatter[oldMatch];
      });

      if (skipped) failed += 1;
    } catch (error) {
      failed += 1;
      logWarn(
        `could not rename the property "${oldTrimmed}" in "${file.path}": ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    const after = await app.vault.cachedRead(file);
    if (after !== before) snapshots.push({ path: file.path, before, after });

    done += 1;
    onProgress?.({ done, total: targets.length, failed });
  }

  return { done, total: targets.length, failed, snapshots };
}

/**
 * 批量删除一个属性键：把所有用到它的笔记里的该键（含全部大小写变体）移除，
 * 返回进度汇总。与 `renameVaultProperty` 共用同一套目标挑选与失败兜底。
 */
export async function deleteVaultProperty(
  app: App,
  key: string,
  options: PropertyBatchOptions = {}
): Promise<PropertyBatchProgress> {
  const { onProgress } = options;
  const keyTrimmed = key.trim();
  const keyLower = keyTrimmed.toLowerCase();
  if (!keyLower) return { done: 0, total: 0, failed: 0, snapshots: [] };

  const targets: TFile[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const cache = app.metadataCache.getFileCache(file);
    if (cache && frontmatterHasProperty(cache, keyLower)) targets.push(file);
  }

  let done = 0;
  let failed = 0;
  const snapshots: BatchFileSnapshot[] = [];

  for (const file of targets) {
    // 全文快照：撤回 / 重做按文件整篇还原（与 renameVaultProperty 同一套约定）
    const before = await app.vault.cachedRead(file);
    try {
      await app.fileManager.processFrontMatter(file, (frontmatter) => {
        const matches = matchPropertyKeys(frontmatter, keyLower);
        for (const match of matches) delete frontmatter[match];
      });
    } catch (error) {
      failed += 1;
      logWarn(
        `could not delete the property "${keyTrimmed}" in "${file.path}": ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    const after = await app.vault.cachedRead(file);
    if (after !== before) snapshots.push({ path: file.path, before, after });

    done += 1;
    onProgress?.({ done, total: targets.length, failed });
  }

  return { done, total: targets.length, failed, snapshots };
}
