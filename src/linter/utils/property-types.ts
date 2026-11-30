import { App } from 'obsidian';
import { logWarn } from './logger';
import {
	isReservedPropertyKey,
	YAML_PROPERTY_WIDGET,
	type YamlPropertyType,
} from './yaml-attributes';

/**
 * 把某个 frontmatter 键登记成指定的 Obsidian 属性类型。
 *
 * Obsidian「属性」面板读的类型来自 `<configDir>/types.json`（形如
 * `{"types":{"键":"控件名"}}`），运行时的真源是 `app.metadataTypeManager`。
 * 这两者都不在公开类型定义里，按项目约定用 `as` 收窄 + 能力探测：
 *
 * 1. 优先 `app.metadataTypeManager.setType(key, widget)` —— Obsidian 自己会写文件
 *    并同步内存状态，不会出现「文件改了但界面没变」；
 * 2. 退化到 `vault.readConfigJson / writeConfigJson('types')` 直接改文件，
 *    Obsidian 有文件监听（`configDir + "/types.json"`），会自己重新载入。
 *
 * `aliases` / `tags` / `cssclasses` 是 Obsidian 写死类型的保留键（加载 types.json 后
 * 会用内置表覆盖），对它们直接跳过——写了也只会被忽略。
 *
 * 只负责「写」，不负责「删」：条目被移除时类型登记保留，因为这个登记是库级、
 * 面向所有笔记的，别的笔记可能已经有这个键。
 *
 * @return {boolean} 是否真的写进去了
 */
export async function assignPropertyType(
	app: App,
	key: string,
	type: YamlPropertyType
): Promise<boolean> {
	const trimmedKey = key.trim();
	if (!trimmedKey) return false;
	if (isReservedPropertyKey(trimmedKey)) return false;

	const widget = YAML_PROPERTY_WIDGET[type];

	const manager = (
		app as unknown as { metadataTypeManager?: MetadataTypeManagerLike }
	).metadataTypeManager;
	if (typeof manager?.setType === 'function') {
		try {
			await manager.setType(trimmedKey, widget);
			return true;
		} catch (error) {
			logWarn(
				`could not set the property type of "${trimmedKey}" via metadataTypeManager: ${
					error instanceof Error ? error.message : String(error)
				}`
			);
		}
	}

	const vault = app.vault as unknown as ConfigJsonVaultLike;
	if (
		typeof vault?.readConfigJson === 'function' &&
		typeof vault?.writeConfigJson === 'function'
	) {
		try {
			const data = (await vault.readConfigJson('types')) as TypesConfig | null;
			const types = { ...(data?.types ?? {}) };
			types[trimmedKey] = widget;
			await vault.writeConfigJson('types', { ...(data ?? {}), types });
			return true;
		} catch (error) {
			logWarn(
				`could not write the property type of "${trimmedKey}" to types.json: ${
					error instanceof Error ? error.message : String(error)
				}`
			);
		}
	}

	return false;
}

/**
 * 从 types.json 里移除某个键的类型登记（所有大小写变体一并清）。
 *
 * 全库重命名 / 删除属性后调用：键本身已经不存在了，登记留着只会让「属性管理」
 * 里多一条使用次数为 0 的僵尸条目。重命名时先移除旧键，再按原类型登记新键。
 *
 * `metadataTypeManager` 没有公开的「取消登记」入口，只能走 types.json 文件——
 * Obsidian 有文件监听，会自己重新载入（与 `assignPropertyType` 的退化路径同一
 * 套能力探测）。写不到时只记告警返回 false：登记残留只是显示层面的残留，
 * 不影响笔记数据。
 *
 * @return {boolean} 是否真的移除了
 */
export async function removePropertyTypeRegistration(app: App, key: string): Promise<boolean> {
	const trimmedKey = key.trim();
	if (!trimmedKey) return false;

	const vault = app.vault as unknown as ConfigJsonVaultLike;
	if (
		typeof vault?.readConfigJson !== 'function' ||
		typeof vault?.writeConfigJson !== 'function'
	) {
		return false;
	}

	try {
		const data = (await vault.readConfigJson('types')) as TypesConfig | null;
		const types = { ...(data?.types ?? {}) };

		const lower = trimmedKey.toLowerCase();
		let removed = false;
		for (const existing of Object.keys(types)) {
			if (existing.toLowerCase() === lower) {
				delete types[existing];
				removed = true;
			}
		}
		if (!removed) return false;

		await vault.writeConfigJson('types', { ...(data ?? {}), types });
		return true;
	} catch (error) {
		logWarn(
			`could not remove the property type of "${trimmedKey}" from types.json: ${
				error instanceof Error ? error.message : String(error)
			}`
		);
		return false;
	}
}

interface MetadataTypeManagerLike {
	setType?: (key: string, type: string) => unknown;
	/** 返回 Obsidian 内部的控件名（`multitext` / `number` / …） */
	getAssignedType?: (key: string) => unknown;
	getTypeInfo?: (key: string) => {expected?: {type?: unknown}; widget?: unknown} | null;
	getAllPropertyInfos?: () =>
		| Map<string, {widget?: unknown; count?: unknown}>
		| Record<string, {widget?: unknown; count?: unknown}>;
	/**
	 * 新 API（1.13+）：全库属性键聚合，小写键 → `{ name: 原始大小写, widget }`。
	 * 旧入口 `getAllPropertyInfos` 在这一版已不存在（废弃提示指向的就是本方法），
	 * 键清单与使用次数也拆成了两个方法。
	 */
	getAllProperties?: () => Record<string, {name?: unknown; widget?: unknown}>;
	/** 各键在全库 frontmatter 里出现的次数（小写键 → 次数）。 */
	getPropertyOccurrences?: () => Record<string, number>;
}

/** 反查表：Obsidian 控件名 → 本插件的属性类型（`multitext` 就是「列表」）。 */
const WIDGET_TO_PROPERTY_TYPE: Record<string, YamlPropertyType> = Object.fromEntries(
	Object.entries(YAML_PROPERTY_WIDGET).map(([type, widget]) => [widget, type as YamlPropertyType])
);

function firstWidgetName(manager: MetadataTypeManagerLike, key: string): string | null {
	// 三个入口都是内部 API，不同版本留的不一样，按可用性依次试。
	// 每一步单独 try：某一版把返回值改成对象也不至于让整条读取链断掉。
	try {
		const assigned = manager.getAssignedType?.(key);
		if (typeof assigned === 'string' && assigned) return assigned;
	} catch {
		// 忽略，继续试下一个入口
	}

	try {
		const info = manager.getTypeInfo?.(key);
		const type = info?.expected?.type ?? info?.widget;
		if (typeof type === 'string' && type) return type;
	} catch {
		// 同上
	}

	try {
		const infos = manager.getAllPropertyInfos?.();
		const lower = key.toLowerCase();
		const info = infos instanceof Map ? infos.get(lower) : infos?.[lower];
		const widget = info?.widget;
		if (typeof widget === 'string' && widget) return widget;
	} catch {
		// 同上
	}

	return null;
}

/**
 * 读取某个键在 `types.json` 里登记过的属性类型。
 *
 * 侧边栏属性视图用它来决定控件：登记过的键按登记的类型渲染，没登记的才回落到
 * 「按值推断」。读不到（版本差异、键从没登记过）时返回 `null`，调用方继续用
 * 下一级推断，不会因此报错。
 */
export function readPropertyType(app: App, key: string): YamlPropertyType | null {
	const trimmedKey = key.trim();
	if (!trimmedKey) return null;

	const manager = (app as unknown as {metadataTypeManager?: MetadataTypeManagerLike})
		.metadataTypeManager;
	if (!manager) return null;

	const widget = firstWidgetName(manager, trimmedKey);
	if (!widget) return null;

	return WIDGET_TO_PROPERTY_TYPE[widget] ?? null;
}

/** 全库里某个属性键的信息：键名（库里见到的原始大小写）与用了它的笔记数。 */
export interface VaultPropertyKeyInfo {
	key: string;
	count?: number;
}

/**
 * 全库已出现过的属性键，供「添加属性」的候选下拉用。
 *
 * 数据源是 `metadataTypeManager` 的聚合（设置里「所有属性」面板用的同一份）：
 *
 * - 键清单：`getAllProperties()`（1.13+，小写键 → `{ name: 原始大小写, widget }`，
 *   覆盖全库 frontmatter 里出现过的所有键）；旧版入口 `getAllPropertyInfos` 作为
 *   退化路径保留——1.13 上它已不存在，探测为函数才走。
 * - 使用次数：`getPropertyOccurrences()`（小写键 → 次数），拿不到就缺省，
 *   排序退化按名称。
 *
 * 都是内部 API，按项目约定能力探测 + 整体 try/catch：拿不到就返回空数组，
 * 候选退化为空，功能不报错。类型映射不在这里做：候选构建时逐键走
 * `readPropertyType`（三级探测），避免把三种返回形态再抄一遍。
 */
export function allVaultPropertyKeys(app: App): VaultPropertyKeyInfo[] {
	const manager = (
		app as unknown as { metadataTypeManager?: MetadataTypeManagerLike }
	).metadataTypeManager;
	if (!manager) return [];

	try {
		let occurrences: Record<string, number> | null = null;
		try {
			const raw = manager.getPropertyOccurrences?.();
			if (raw && typeof raw === 'object') occurrences = raw as Record<string, number>;
		} catch {
			// 次数拿不到不影响键清单，count 缺省即可
		}

		const result: VaultPropertyKeyInfo[] = [];

		if (typeof manager.getAllProperties === 'function') {
			const props = manager.getAllProperties();
			for (const [lower, info] of Object.entries(props ?? {})) {
				// 值里的 name 是库里见到的原始大小写，优先用它——写下去的键和库里
				// 其它笔记保持同一副面孔，而不是一律小写
				const key = typeof info?.name === 'string' && info.name.trim() ? info.name : lower;
				// 次数表里没有的键 = 登记过但还没被任何笔记用到，记 0——属性管理的
				// 「隐藏使用次数为 0」靠它生效；undefined 只留给次数 API 整个拿不到
				// 的退化情形（此时区分不了「没用过」和「未知」）
				const used = occurrences ? (occurrences[lower] ?? 0) : undefined;
				result.push({ key, count: used });
			}
			return result;
		}

		if (typeof manager.getAllPropertyInfos === 'function') {
			const infos = manager.getAllPropertyInfos();
			const entries: [string, {widget?: unknown; count?: unknown}][] =
				infos instanceof Map ? [...infos] : Object.entries(infos ?? {});
			for (const [key, info] of entries) {
				if (typeof key !== 'string' || !key.trim()) continue;
				const known = typeof info?.count === 'number' ? info.count : undefined;
				const used = known ?? (occurrences ? (occurrences[key.toLowerCase()] ?? 0) : undefined);
				result.push({ key, count: used });
			}
		}

		return result;
	} catch (error) {
		logWarn(
			`could not read the vault property keys: ${
				error instanceof Error ? error.message : String(error)
			}`
		);
		return [];
	}
}


interface ConfigJsonVaultLike {
	readConfigJson?: (name: string) => Promise<unknown>;
	writeConfigJson?: (name: string, data: unknown) => Promise<unknown>;
}

interface TypesConfig {
	types?: Record<string, unknown>;
}
