import type { HeadingSettingComponent } from './SettingComponents/HeadingSettingComponent';

/**
 * 样式设置面板标题层级的「选项聚焦」控制器（取自 MDRazor 列表的选项聚焦）。
 *
 * 样式设置里每个标题都是一层可折叠容器（「列表伸缩」）。开启选项聚焦后，
 * 展开某个标题时只保留「当前项 + 祖先链 + 子孙」，其余无关标题（兄弟、父兄弟
 * 等旁系）一律折叠——长列表逐层展开时不会被旁系内容淹没，与编辑器的选项聚焦
 * 同义。
 *
 * 组件在 render 时登记、destroy（被折叠或被整体重建）时注销，因此注册表里
 * 只有当前真正挂在 DOM 上的标题：折叠动作不会波及尚未渲染的深层标题，也不会
 * 在重渲染后留下失效引用。
 */
export class HeadingFocusController {
	/** 当前挂载中的标题组件（Set 保证注销是 O(1) 且不会重复登记）。 */
	private headings = new Set<HeadingSettingComponent>();

	/**
	 * @param isEnabled 运行时的开关读取器（面板每次动作时现读，切换设置立即生效；
	 *                  样式搜索进行中时返回 false，搜索展开行为不受聚焦干扰）。
	 */
	constructor(private readonly isEnabled: () => boolean) {}

	register(heading: HeadingSettingComponent): void {
		this.headings.add(heading);
	}

	unregister(heading: HeadingSettingComponent): void {
		this.headings.delete(heading);
	}

	/**
	 * 以 target 为焦点：target、它的祖先链与子孙保持展开，其余挂载中的标题折叠。
	 *
	 * 祖先一定已经展开（否则 target 根本没被渲染出来），所以这里只需折叠旁系；
	 * 子孙留在原地（不强制展开），用户之前展开到哪一层就保持到哪一层。
	 */
	focus(target: HeadingSettingComponent): void {
		if (!this.isEnabled()) return;

		const chain = new Set<HeadingSettingComponent>();
		for (
			let node: HeadingSettingComponent | null = target;
			node;
			node = node.headingParent
		) {
			chain.add(node);
		}

		// 折叠会销毁被折叠标题的子树并从注册表中注销，先取快照再遍历
		for (const heading of Array.from(this.headings)) {
			if (chain.has(heading) || this.isDescendantOf(heading, target)) {
				continue;
			}
			heading.collapse();
		}

		target.expand();
	}

	/** heading 是否为 ancestor 的子孙（含更深层级的标题）。 */
	private isDescendantOf(
		heading: HeadingSettingComponent,
		ancestor: HeadingSettingComponent
	): boolean {
		for (let node = heading.headingParent; node; node = node.headingParent) {
			if (node === ancestor) return true;
		}
		return false;
	}
}
