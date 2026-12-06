import { describe, expect, it } from 'vitest';
import { HeadingFocusController } from './HeadingFocus';
import type { HeadingSettingComponent } from './SettingComponents/HeadingSettingComponent';

/**
 * 标题层级的「选项聚焦」纯逻辑回归。
 *
 * 只验证焦点选择（哪些标题该折叠、哪些该保留），不碰 DOM：用最小替身实现
 * 控制器真正依赖的三件事 —— `headingParent`、`collapse()`、`expand()`。
 */
class StubHeading {
	parent: StubHeading | null;
	collapsed = false;

	constructor(
		public name: string,
		parent: StubHeading | null
	) {
		this.parent = parent;
	}

	get headingParent(): StubHeading | null {
		return this.parent;
	}

	collapse(): void {
		this.collapsed = true;
	}

	expand(): void {
		this.collapsed = false;
	}
}

function buildPanel() {
	// 两个区块：A（含 A1 → A1a、A2）与 B
	const sectionA = new StubHeading('A', null);
	const groupA1 = new StubHeading('A1', sectionA);
	const itemA1a = new StubHeading('A1a', groupA1);
	const groupA2 = new StubHeading('A2', sectionA);
	const sectionB = new StubHeading('B', null);

	const all = [sectionA, groupA1, itemA1a, groupA2, sectionB];
	return { sectionA, groupA1, itemA1a, groupA2, sectionB, all };
}

function setup(enabled = true) {
	const panel = buildPanel();
	const controller = new HeadingFocusController(() => enabled);
	for (const heading of panel.all) {
		controller.register(heading as unknown as HeadingSettingComponent);
	}
	return { ...panel, controller };
}

/** 折叠状态快照（便于整体比对）。 */
function collapsedMap(headings: StubHeading[]) {
	return Object.fromEntries(headings.map((h) => [h.name, h.collapsed]));
}

describe('HeadingFocusController', () => {
	it('展开某个标题时只保留祖先链与子孙，旁系全部折叠', () => {
		const { controller, sectionA, groupA1, itemA1a, groupA2, sectionB, all } =
			setup();
		// 先把所有标题展开，模拟用户逐层打开后再聚焦
		for (const heading of all) heading.collapsed = false;

		controller.focus(groupA1 as unknown as HeadingSettingComponent);

		expect(collapsedMap(all)).toEqual({
			A: false,
			A1: false,
			A1a: false, // 子孙留在原地（原本展开就保持展开）
			A2: true, // 兄弟折叠
			B: true, // 别的区块折叠
		});
		// 引用断言：祖先与自身确实没被折叠
		expect(sectionA.collapsed).toBe(false);
		expect(groupA1.collapsed).toBe(false);
		expect(itemA1a.collapsed).toBe(false);
		expect(groupA2.collapsed).toBe(true);
		expect(sectionB.collapsed).toBe(true);
	});

	it('聚焦深层标题时保留整条祖先链', () => {
		const { controller, sectionA, groupA1, itemA1a, groupA2, sectionB, all } =
			setup();
		for (const heading of all) heading.collapsed = false;

		controller.focus(itemA1a as unknown as HeadingSettingComponent);

		expect(sectionA.collapsed).toBe(false);
		expect(groupA1.collapsed).toBe(false);
		expect(itemA1a.collapsed).toBe(false);
		expect(groupA2.collapsed).toBe(true);
		expect(sectionB.collapsed).toBe(true);
	});

	it('聚焦折叠中的标题会展开它自身', () => {
		const { controller, groupA1 } = setup();
		groupA1.collapsed = true;

		controller.focus(groupA1 as unknown as HeadingSettingComponent);

		expect(groupA1.collapsed).toBe(false);
	});

	it('开关关闭时不介入', () => {
		const { controller, groupA1, groupA2, sectionB, all } = setup(false);
		for (const heading of all) heading.collapsed = false;

		controller.focus(groupA1 as unknown as HeadingSettingComponent);

		expect(groupA2.collapsed).toBe(false);
		expect(sectionB.collapsed).toBe(false);
	});

	it('注销后的标题不再被折叠（面板重建后的失效引用）', () => {
		const { controller, groupA1, groupA2 } = setup();
		groupA2.collapsed = false;
		controller.unregister(groupA2 as unknown as HeadingSettingComponent);

		controller.focus(groupA1 as unknown as HeadingSettingComponent);

		expect(groupA2.collapsed).toBe(false);
	});
});
