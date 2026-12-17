import { App, getAllTags, type CachedMetadata } from 'obsidian';
import { hasHiddenTag, normalizeHiddenTags } from './linter/utils/hidden-tags';

type MetadataCacheLike = {
	getCachedFiles: () => string[];
	resolvedLinks: Record<string, Record<string, number>>;
	trigger: (name: string) => void;
};

type GraphEngineLike = {
	render?: (...args: unknown[]) => unknown;
};

type ResolvedLinksMap = Record<string, Record<string, number>>;

/**
 * 标签管理的「隐藏使用该标签的文档」在核心界面上的落地：
 *
 * - **核心文件列表**：给匹配的文件行（`.nav-file` / `.nav-file-title[data-path]`）
 *   加 `style-tuner-hidden-by-tag` 类，由 CSS 隐藏；用 MutationObserver 跟随
 *   文件树的增删 / 展开收起。
 * - **关系图谱（全局 / 局部）**：图谱渲染时把 metadataCache 的 `getCachedFiles`
 *   过滤掉隐藏文档，并把 `resolvedLinks` 的隐藏目标链接一并裁掉；通过在
 *   `dataEngine.render` 外层记深度实现，只影响图谱渲染这一小段同步调用，
 *   不改写 core 缓存与其他功能读取到的数据。
 *
 * 开关切换 / 标签内容变化时重建隐藏文档集合，并触发 `resolved` 事件让图谱重绘。
 */
export class HiddenTagFileVisibility {
	private hiddenPaths = new Set<string>();
	private hiddenVersion = 0;
	private linksCache: {
		version: number;
		source: ResolvedLinksMap;
		result: ResolvedLinksMap;
	} | null = null;

	private active = false;
	private graphRenderDepth = 0;
	private patchedEngines = new WeakSet<object>();
	private observer: MutationObserver | null = null;
	private applyTimer: number | null = null;

	private cachePatch: {
		metadataCache: MetadataCacheLike;
		originalGetCachedFiles: MetadataCacheLike['getCachedFiles'];
		hadOwnGetCachedFiles: boolean;
		originalResolvedDescriptor: PropertyDescriptor | undefined;
		hadOwnResolved: boolean;
		getRawResolvedLinks: () => ResolvedLinksMap;
	} | null = null;

	constructor(
		private readonly app: App,
		private readonly getHiddenTags: () => readonly string[]
	) {}

	start(): void {
		if (this.active) return;
		this.active = true;
		this.installCachePatch();
		this.rebuild();
		if (typeof MutationObserver !== 'undefined' && document.body) {
			this.observer = new MutationObserver((mutations) => {
				if (mutations.some((mutation) => isExplorerMutation(mutation))) {
					this.scheduleExplorerApply();
				}
			});
			this.observer.observe(document.body, {
				childList: true,
				subtree: true,
				attributes: true,
				attributeFilter: ['data-path'],
			});
		}
		this.applyExplorerVisibility();
		this.hookGraphEngines();
	}

	stop(): void {
		this.active = false;
		this.observer?.disconnect();
		this.observer = null;
		if (this.applyTimer !== null) {
			window.clearTimeout(this.applyTimer);
			this.applyTimer = null;
		}
		this.uninstallCachePatch();
		this.clearExplorerMarkers();
		this.hiddenPaths.clear();
		this.linksCache = null;
	}

	/** 隐藏标签设置或全库标签变化后，重建「需要隐藏的文档」集合。 */
	rebuild(): void {
		const hiddenTags = normalizeHiddenTags(this.getHiddenTags());
		const next = new Set<string>();
		if (hiddenTags.length > 0) {
			for (const file of this.app.vault.getMarkdownFiles()) {
				const cache = this.app.metadataCache.getFileCache(file);
				if (!cache) continue;
				if (this.cacheHidden(cache, hiddenTags)) next.add(file.path);
			}
		}
		this.replaceHiddenPaths(next);
	}

	/** 单篇笔记元数据变化：只重算这篇是否命中隐藏标签。 */
	onMetadataChanged(path: string, cache: CachedMetadata | null): void {
		this.linksCache = null;
		const hiddenTags = normalizeHiddenTags(this.getHiddenTags());
		const shouldHide = hiddenTags.length > 0 && !!cache && this.cacheHidden(cache, hiddenTags);
		this.setPathHidden(path, shouldHide);
	}

	onFileDeleted(path: string): void {
		this.linksCache = null;
		this.setPathHidden(path, false);
	}

	onFileRenamed(newPath: string, oldPath: string): void {
		this.linksCache = null;
		if (!this.hiddenPaths.has(oldPath)) return;
		const next = new Set(this.hiddenPaths);
		next.delete(oldPath);
		next.add(newPath);
		this.replaceHiddenPaths(next);
	}

	/** 链接解析更新（metadataCache resolved）后，缓存的裁剪链接表作废。 */
	invalidateLinks(): void {
		this.linksCache = null;
	}

	/** 布局变化：新的图谱视图 / 文件树可能刚挂载，补一轮挂钩与文件行标记。 */
	onLayoutChange(): void {
		this.hookGraphEngines();
		this.scheduleExplorerApply();
	}

	private cacheHidden(cache: CachedMetadata, hiddenTags: readonly string[]): boolean {
		const tags = getAllTags(cache) ?? [];
		return hasHiddenTag(tags, hiddenTags);
	}

	private replaceHiddenPaths(next: Set<string>): void {
		if (setsEqual(this.hiddenPaths, next)) return;
		this.hiddenPaths = next;
		this.hiddenVersion += 1;
		this.linksCache = null;
		this.applyExplorerVisibility();
		this.refreshGraphs();
	}

	private setPathHidden(path: string, hidden: boolean): void {
		const wasHidden = this.hiddenPaths.has(path);
		if (wasHidden === hidden) return;
		if (hidden) this.hiddenPaths.add(path);
		else this.hiddenPaths.delete(path);
		this.hiddenVersion += 1;
		this.linksCache = null;
		this.applyExplorerVisibility();
		this.refreshGraphs();
	}

	// ------------------------------------------------------------------
	// metadataCache 包装（只在图谱渲染期间生效）
	// ------------------------------------------------------------------

	private installCachePatch(): void {
		if (this.cachePatch) return;
		const metadataCache = this.app.metadataCache as unknown as MetadataCacheLike;
		const originalGetCachedFiles = metadataCache.getCachedFiles;
		const hadOwnGetCachedFiles = Object.prototype.hasOwnProperty.call(
			metadataCache,
			'getCachedFiles'
		);
		const hadOwnResolved = Object.prototype.hasOwnProperty.call(
			metadataCache,
			'resolvedLinks'
		);
		const originalResolvedDescriptor = Object.getOwnPropertyDescriptor(
			metadataCache,
			'resolvedLinks'
		);
		let rawResolvedLinks = metadataCache.resolvedLinks;

		metadataCache.getCachedFiles = () => {
			const files = originalGetCachedFiles.call(metadataCache);
			if (!this.active || this.graphRenderDepth === 0 || this.hiddenPaths.size === 0) {
				return files;
			}
			const visible = files.filter((path: string) => !this.hiddenPaths.has(path));
			return visible.length === files.length ? files : visible;
		};

		Object.defineProperty(metadataCache, 'resolvedLinks', {
			configurable: true,
			enumerable: originalResolvedDescriptor?.enumerable ?? true,
			get: () => {
				if (
					this.active &&
					this.graphRenderDepth > 0 &&
					this.hiddenPaths.size > 0
				) {
					return this.filteredResolvedLinks(rawResolvedLinks);
				}
				return rawResolvedLinks;
			},
			set: (value: ResolvedLinksMap) => {
				rawResolvedLinks = value;
				this.linksCache = null;
			},
		});

		this.cachePatch = {
			metadataCache,
			originalGetCachedFiles,
			hadOwnGetCachedFiles,
			originalResolvedDescriptor,
			hadOwnResolved,
			getRawResolvedLinks: () => rawResolvedLinks,
		};
	}

	private uninstallCachePatch(): void {
		const patch = this.cachePatch;
		if (!patch) return;
		const { metadataCache } = patch;
		if (patch.hadOwnGetCachedFiles) {
			metadataCache.getCachedFiles = patch.originalGetCachedFiles;
		} else {
			delete (metadataCache as Partial<MetadataCacheLike>).getCachedFiles;
		}
		if (patch.originalResolvedDescriptor) {
			const descriptor = { ...patch.originalResolvedDescriptor };
			if ('value' in descriptor) descriptor.value = patch.getRawResolvedLinks();
			Object.defineProperty(metadataCache, 'resolvedLinks', descriptor);
		} else if (!patch.hadOwnResolved) {
			delete (metadataCache as Partial<MetadataCacheLike>).resolvedLinks;
		}
		this.cachePatch = null;
	}

	private filteredResolvedLinks(raw: ResolvedLinksMap): ResolvedLinksMap {
		if (
			this.linksCache &&
			this.linksCache.version === this.hiddenVersion &&
			this.linksCache.source === raw
		) {
			return this.linksCache.result;
		}
		const filtered: ResolvedLinksMap = {};
		for (const source of Object.keys(raw)) {
			if (this.hiddenPaths.has(source)) continue;
			const targets = raw[source];
			if (!targets) continue;
			let kept: Record<string, number> | null = null;
			for (const target of Object.keys(targets)) {
				if (this.hiddenPaths.has(target)) continue;
				(kept ??= {})[target] = targets[target];
			}
			filtered[source] = kept ?? {};
		}
		this.linksCache = {
			version: this.hiddenVersion,
			source: raw,
			result: filtered,
		};
		return filtered;
	}

	// ------------------------------------------------------------------
	// 关系图谱
	// ------------------------------------------------------------------

	private hookGraphEngines(): void {
		let patchedAny = false;
		for (const viewType of ['graph', 'localgraph']) {
			for (const leaf of this.app.workspace.getLeavesOfType(viewType)) {
				const view = leaf.view as unknown as {
					dataEngine?: GraphEngineLike;
					engine?: GraphEngineLike;
				};
				const engine = view.dataEngine ?? view.engine;
				if (engine && this.patchGraphEngine(engine)) patchedAny = true;
			}
		}
		if (patchedAny && this.hiddenPaths.size > 0) this.refreshGraphs();
	}

	private patchGraphEngine(engine: GraphEngineLike): boolean {
		if (typeof engine.render !== 'function') return false;
		if (this.patchedEngines.has(engine)) return false;
		const originalRender = engine.render;
		const self = this;
		engine.render = function (this: GraphEngineLike, ...args: unknown[]) {
			if (!self.active) return originalRender.apply(this, args);
			self.graphRenderDepth += 1;
			try {
				return originalRender.apply(this, args);
			} finally {
				self.graphRenderDepth -= 1;
			}
		};
		this.patchedEngines.add(engine);
		return true;
	}

	private refreshGraphs(): void {
		if (!this.active) return;
		const hasGraph =
			this.app.workspace.getLeavesOfType('graph').length > 0 ||
			this.app.workspace.getLeavesOfType('localgraph').length > 0;
		if (!hasGraph) return;
		const metadataCache = this.app.metadataCache as unknown as MetadataCacheLike;
		metadataCache.trigger('resolved');
	}

	// ------------------------------------------------------------------
	// 核心文件列表（DOM 标记 + CSS 隐藏）
	// ------------------------------------------------------------------

	private scheduleExplorerApply(): void {
		if (!this.active || this.applyTimer !== null) return;
		this.applyTimer = window.setTimeout(() => {
			this.applyTimer = null;
			this.applyExplorerVisibility();
		}, 0);
	}

	private applyExplorerVisibility(): void {
		if (!this.active || typeof document === 'undefined') return;
		const titles = Array.from(document.querySelectorAll<HTMLElement>('.nav-file-title[data-path]'));
		for (const title of titles) {
			const path = title.getAttribute('data-path') ?? '';
			const hide = this.hiddenPaths.has(path);
			title.classList.toggle('style-tuner-hidden-by-tag', hide);
			const row = title.closest<HTMLElement>('.nav-file');
			row?.classList.toggle('style-tuner-hidden-by-tag', hide);
		}
	}

	private clearExplorerMarkers(): void {
		if (typeof document === 'undefined') return;
		for (const el of Array.from(document.querySelectorAll('.style-tuner-hidden-by-tag'))) {
			el.classList.remove('style-tuner-hidden-by-tag');
		}
	}
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	if (a.size !== b.size) return false;
	for (const value of a) {
		if (!b.has(value)) return false;
	}
	return true;
}

const EXPLORER_SELECTOR =
	'.nav-files-container, .nav-folder, [data-type="file-explorer"]';
const EXPLORER_ITEM_SELECTOR =
	'.nav-file, .nav-file-title, .nav-folder, .nav-files-container, [data-type="file-explorer"]';

/**
 * 只关心文件树区域的变动：编辑器 / 弹窗的高频 DOM 变动直接忽略，
 * 避免每敲一个字都扫一遍文件列表。
 */
function isExplorerMutation(mutation: MutationRecord): boolean {
	const target =
		mutation.target instanceof Element
			? mutation.target
			: mutation.target.parentElement;
	if (target?.closest(EXPLORER_SELECTOR)) return true;
	if (mutation.type === 'attributes') return false;
	for (const node of Array.from(mutation.addedNodes)) {
		if (!(node instanceof Element)) continue;
		if (node.matches(EXPLORER_ITEM_SELECTOR)) return true;
		if (node.querySelector(EXPLORER_ITEM_SELECTOR)) return true;
	}
	return false;
}
