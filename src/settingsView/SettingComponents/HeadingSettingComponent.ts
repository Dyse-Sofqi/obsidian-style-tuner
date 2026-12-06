import { CSSSetting, Heading } from '../../SettingHandlers';
import type { HeadingFocusController } from '../HeadingFocus';
import { getDescription, getTitle } from '../../Utils';
import { t } from '../../lang/helpers';
import { AbstractSettingComponent } from './AbstractSettingComponent';
import { ClassMultiToggleSettingComponent } from './ClassMultiToggleSettingComponent';
import { ClassToggleSettingComponent } from './ClassToggleSettingComponent';
import { InfoTextSettingComponent } from './InfoTextSettingComponent';
import { VariableColorSettingComponent } from './VariableColorSettingComponent';
import { VariableNumberSettingComponent } from './VariableNumberSettingComponent';
import { VariableNumberSliderSettingComponent } from './VariableNumberSliderSettingComponent';
import { VariableSelectSettingComponent } from './VariableSelectSettingComponent';
import { VariableTextSettingComponent } from './VariableTextSettingComponent';
import { VariableThemedColorSettingComponent } from './VariableThemedColorSettingComponent';
import { SettingType } from './types';
import { setIcon, Setting } from 'obsidian';
import { CSSSettingsManager } from 'src/SettingsManager';

export function createSettingComponent(
	parent: AbstractSettingComponent,
	sectionId: string,
	sectionName: string,
	setting: CSSSetting,
	settingsManager: CSSSettingsManager,
	isView: boolean
): AbstractSettingComponent | undefined {
	if (setting.type === SettingType.HEADING) {
		return new HeadingSettingComponent(
			parent,
			sectionId,
			sectionName,
			setting,
			settingsManager,
			isView
		);
	} else if (setting.type === SettingType.INFO_TEXT) {
		return new InfoTextSettingComponent(
			parent,
			sectionId,
			sectionName,
			setting,
			settingsManager,
			isView
		);
	} else if (setting.type === SettingType.CLASS_TOGGLE) {
		return new ClassToggleSettingComponent(
			parent,
			sectionId,
			sectionName,
			setting,
			settingsManager,
			isView
		);
	} else if (setting.type === SettingType.CLASS_SELECT) {
		return new ClassMultiToggleSettingComponent(
			parent,
			sectionId,
			sectionName,
			setting,
			settingsManager,
			isView
		);
	} else if (setting.type === SettingType.VARIABLE_TEXT) {
		return new VariableTextSettingComponent(
			parent,
			sectionId,
			sectionName,
			setting,
			settingsManager,
			isView
		);
	} else if (setting.type === SettingType.VARIABLE_NUMBER) {
		return new VariableNumberSettingComponent(
			parent,
			sectionId,
			sectionName,
			setting,
			settingsManager,
			isView
		);
	} else if (setting.type === SettingType.VARIABLE_NUMBER_SLIDER) {
		return new VariableNumberSliderSettingComponent(
			parent,
			sectionId,
			sectionName,
			setting,
			settingsManager,
			isView
		);
	} else if (setting.type === SettingType.VARIABLE_SELECT) {
		return new VariableSelectSettingComponent(
			parent,
			sectionId,
			sectionName,
			setting,
			settingsManager,
			isView
		);
	} else if (setting.type === SettingType.VARIABLE_COLOR) {
		return new VariableColorSettingComponent(
			parent,
			sectionId,
			sectionName,
			setting,
			settingsManager,
			isView
		);
	} else if (setting.type === SettingType.VARIABLE_THEMED_COLOR) {
		return new VariableThemedColorSettingComponent(
			parent,
			sectionId,
			sectionName,
			setting,
			settingsManager,
			isView
		);
	} else {
		return undefined;
	}
}

export function buildSettingComponentTree(opts: {
	containerEl: HTMLElement;
	isView: boolean;
	sectionId: string;
	sectionName: string;
	settings: CSSSetting[];
	settingsManager: CSSSettingsManager;
	/** 面板级「选项聚焦」控制器（同一面板的所有区块共用一份）。 */
	focusController?: HeadingFocusController;
}): HeadingSettingComponent {
	const {
		containerEl,
		isView,
		sectionId,
		settings,
		settingsManager,
		sectionName,
		focusController,
	} = opts;

	const root: HeadingSettingComponent = new HeadingSettingComponent(
		containerEl,
		sectionId,
		sectionName,
		settings[0],
		settingsManager,
		isView,
		focusController
	);

	let currentHeading: HeadingSettingComponent = root;

	for (const setting of settings.splice(1)) {
		if (setting.type === 'heading') {
			const newHeading: Heading = setting as Heading;

			if (newHeading.level < currentHeading.setting.level) {
				while (newHeading.level < currentHeading.setting.level) {
					currentHeading = currentHeading.parent;
				}

				if (currentHeading.setting.id === root.setting.id) {
					currentHeading = currentHeading.addSettingChild(
						newHeading
					) as HeadingSettingComponent;
				} else {
					currentHeading = currentHeading.parent.addSettingChild(
						newHeading
					) as HeadingSettingComponent;
				}
			} else if (newHeading.level === currentHeading.setting.level) {
				currentHeading = currentHeading.parent.addSettingChild(
					newHeading
				) as HeadingSettingComponent;
			} else {
				currentHeading = currentHeading.addSettingChild(
					newHeading
				) as HeadingSettingComponent;
			}
		} else {
			currentHeading.addSettingChild(setting);
		}
	}

	return root;
}

/** 搜索结果的计数文案（本地化，`{{count}}` 占位符）。 */
function resultCountLabel(count: number): string {
	return t('{{count}} Results').replace('{{count}}', String(count));
}

export class HeadingSettingComponent extends AbstractSettingComponent {
	setting: Heading;
	settingEl: Setting;
	parent: HeadingSettingComponent;
	children: AbstractSettingComponent[] = [];
	filteredChildren: AbstractSettingComponent[] = [];
	filterMode: boolean = false;
	filterResultCount: number = 0;
	resultsEl: HTMLElement;
	/**
	 * 选项聚焦控制器（整个面板共用一份）。子标题从父标题继承，
	 * 因此只有根标题需要外部传入。
	 */
	focusController?: HeadingFocusController;

	constructor(
		parent: AbstractSettingComponent | HTMLElement,
		sectionId: string,
		sectionName: string,
		setting: CSSSetting,
		settingsManager: CSSSettingsManager,
		isView: boolean,
		focusController?: HeadingFocusController
	) {
		super(parent, sectionId, sectionName, setting, settingsManager, isView);
		this.focusController =
			focusController ??
			(parent instanceof HeadingSettingComponent
				? parent.focusController
				: undefined);
	}

	/** 上一级标题；根标题（父节点是容器元素）为 null。 */
	get headingParent(): HeadingSettingComponent | null {
		return this.parent instanceof HeadingSettingComponent ? this.parent : null;
	}

	render(): void {
		if (!this.containerEl) return;
		this.focusController?.register(this);
		const title = getTitle(this.setting);
		const description = getDescription(this.setting);

		this.settingEl = new Setting(this.containerEl);
		this.settingEl.setHeading();
		this.settingEl.setClass('style-settings-heading');
		this.settingEl.setName(title);
		this.settingEl.setDesc(description ?? '');

		this.settingEl.settingEl.dataset.level = this.setting.level.toString();
		this.settingEl.settingEl.dataset.id = this.setting.id;

		const iconContainer = createSpan({
			cls: 'style-settings-collapse-indicator',
		});

		setIcon(iconContainer, 'right-triangle');

		this.settingEl.nameEl.prepend(iconContainer);

		this.resultsEl = this.settingEl.nameEl.createSpan({
			cls: 'style-settings-filter-result-count',
			text: this.filterMode
				? resultCountLabel(this.filterResultCount)
				: undefined,
		});

		this.settingEl.settingEl.addEventListener('click', () => {
			this.toggleVisible();
		});

		this.addResetButton();
		this.addExportButton();

		this.childEl = this.containerEl.createDiv({
			cls: 'style-settings-container',
		});
		this.setCollapsed(!!this.setting.collapsed);
	}

	destroy(): void {
		this.focusController?.unregister(this);
		this.removeChildren();
		this.settingEl?.settingEl.remove();
		this.childEl?.remove();
	}

	filter(filterString: string): number {
		this.filteredChildren = [];
		this.filterResultCount = 0;

		for (const child of this.children) {
			if (child.setting.type === SettingType.HEADING) {
				const childResultCount = (child as HeadingSettingComponent).filter(
					filterString
				);
				if (childResultCount > 0) {
					this.filterResultCount += childResultCount;
					this.filteredChildren.push(child);
				}
			} else {
				if (child.decisiveMatch(filterString)) {
					this.filteredChildren.push(child);
					this.filterResultCount += 1;
				}
			}
		}

		this.filterMode = true;
		if (this.filterResultCount) {
			this.setCollapsed(false);
		} else {
			this.setCollapsed(true);
		}
		this.renderChildren();
		this.resultsEl?.setText(resultCountLabel(this.filterResultCount));

		return this.filterResultCount;
	}

	clearFilter(): void {
		this.filteredChildren = [];

		for (const child of this.children) {
			if (child.setting.type === SettingType.HEADING) {
				(child as HeadingSettingComponent).clearFilter();
			}
		}

		this.filterMode = false;
		this.setCollapsed(true);
		this.renderChildren();
		this.resultsEl?.empty();
	}

	private renderChildren() {
		this.removeChildren();
		if (this.filterMode) {
			for (const child of this.filteredChildren) {
				this.addChild(child);
			}
		} else {
			for (const child of this.children) {
				this.addChild(child);
			}
		}
	}

	private removeChildren() {
		for (const child of this.children) {
			this.removeChild(child);
		}
	}

	/**
	 * 点击标题栏：展开 / 折叠。
	 *
	 * 展开时先交给选项聚焦（开启时折叠旁系标题、只留当前项与它的祖先链 /
	 * 子孙）；聚焦未开启或搜索过滤中不介入，随后照常展开。
	 */
	private toggleVisible() {
		if (!this.setting.collapsed) {
			this.setCollapsed(true);
			return;
		}
		this.focusController?.focus(this);
		if (this.setting.collapsed) {
			this.setCollapsed(false);
		}
	}

	/** 展开（选项聚焦与点击展开共用同一条路径）。 */
	expand(): void {
		if (this.setting.collapsed) this.setCollapsed(false);
	}

	/** 折叠（选项聚焦折叠旁系标题时使用）。 */
	collapse(): void {
		if (!this.setting.collapsed) this.setCollapsed(true);
	}

	private setCollapsed(collapsed: boolean) {
		this.setting.collapsed = collapsed;
		this.settingEl?.settingEl.toggleClass('is-collapsed', collapsed);

		if (collapsed) {
			this.removeChildren();
		} else {
			this.renderChildren();
		}
	}

	private addResetButton() {
		const { resetFn } = this.setting;
		if (resetFn) {
			this.settingEl.addExtraButton((b) => {
				b.setIcon('reset')
					.setTooltip(t('Reset all settings to default'))
					.onClick(resetFn);
			});
		}
	}

	private addExportButton() {
		this.settingEl.addExtraButton((b) => {
			b.setIcon('install');
			b.setTooltip(t('Export settings'));
			b.extraSettingsEl.onClickEvent((e) => {
				e.stopPropagation();
				let title = getTitle(this.setting);
				title =
					this.sectionName === title
						? title
						: `${this.sectionName} ${t('>')} ${title}`;
				this.settingsManager.export(
					title,
					this.settingsManager.getSettings(
						this.sectionId,
						this.getAllChildrenIds()
					)
				);
			});
		});
	}

	addSettingChild(child: CSSSetting): AbstractSettingComponent | undefined {
		const newSettingComponent = createSettingComponent(
			this,
			this.sectionId,
			this.sectionName,
			child,
			this.settingsManager,
			this.isView
		);
		if (!newSettingComponent) {
			return undefined;
		}

		this.children.push(newSettingComponent);
		return newSettingComponent;
	}

	getAllChildrenIds(): string[] {
		const children: string[] = [];
		for (const child of this.children) {
			children.push(child.setting.id);
			if (child.setting.type === 'heading') {
				children.push(
					...(child as HeadingSettingComponent).getAllChildrenIds()
				);
			}
		}
		return children;
	}
}
