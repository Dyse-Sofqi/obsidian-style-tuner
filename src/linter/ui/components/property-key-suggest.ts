import { App, setIcon } from 'obsidian';
import { filterPropertyKeyOptions, type PropertyKeyOption } from '../../utils/property-key-options';
import { KEY_ICON, TYPE_ICON } from './property-row';
import { TabCompleteSuggest } from './tab-complete-suggest';

/**
 * 「添加属性」输入框的候选弹层。
 *
 * 候选 = **库内其它笔记用过、而当前笔记还没有的键**（「要插入的键」的标准键由
 * 视图排除，见 `property-key-options.ts` 的说明），排序 / 过滤都在那份纯逻辑里
 * （单测覆盖），这里只管弹层本身。按键语义（Tab 补全不提交、Enter 确认原文、
 * 点击提交候选）由基类 `TabCompleteSuggest` 统一提供。
 */
export class PropertyKeySuggest extends TabCompleteSuggest<PropertyKeyOption> {
  constructor(
    app: App,
    input: HTMLInputElement,
    /** 候选键，已合并排好序 */
    private readonly getOptions: () => PropertyKeyOption[],
    private readonly onPick: (key: string) => void
  ) {
    super(app, input);
  }

  renderSuggestion(option: PropertyKeyOption, el: HTMLElement): void {
    el.empty();
    // Obsidian 默认的 `.suggestion-item` 是普通块级布局，图标 span 会按文本基线
    // 摆放（视觉上偏上）。这里给候选项挂上自己的 flex 排版类，见 src/css/linter.css。
    el.addClass('style-tuner-property-add-suggest-item');

    const icon = el.createSpan('style-tuner-property-add-suggest-icon');
    setIcon(icon, propertyKeyIcon(option));

    el.createSpan({ cls: 'style-tuner-property-add-suggest-name', text: option.key });
  }

  protected commitCandidate(option: PropertyKeyOption): void {
    // 点击的候选与回车的原文最终都走 addProperty（见视图）；
    // 原文路径下输入框由 addProperty 自己清空
    this.onPick(option.key);
  }

  protected commitTyped(text: string): void {
    this.onPick(text);
  }

  protected completeTextFor(option: PropertyKeyOption): string {
    return option.key;
  }

  protected collect(query: string): PropertyKeyOption[] {
    return filterPropertyKeyOptions(this.getOptions(), query).slice(0, 100);
  }
}

/** 属性键的图标与属性行同一套映射：固定键用专属图标，其余按类型。 */
export function propertyKeyIcon(option: PropertyKeyOption): string {
  return KEY_ICON[option.key.trim().toLowerCase()] ?? TYPE_ICON[option.type ?? 'text'];
}
