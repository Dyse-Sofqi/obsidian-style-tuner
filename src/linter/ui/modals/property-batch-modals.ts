import { App, Modal } from 'obsidian';
import { getTextInLanguage } from '../../lang/helpers';
import { isValidYamlAttributeKey } from '../../utils/yaml-attributes';

/**
 * 属性全库重命名 / 删除的弹窗，交互与标签的 `TagRenameModal` /
 * `TagDeleteConfirmModal` 一致（影响面前置、破坏性操作用警示色确认）。
 *
 * 与标签重命名一样，**目标已是已有属性时是「合并进它」**（目标接纳源，见
 * `mergePropertyValues`）——包括合并进 Obsidian 固定键：`name` → `aliases` 是
 * 正当的整理操作，不是「重命名 aliases」（后者才是被禁止的，由视图菜单对保留键
 * 禁用）。要拦的只有会写出坏 frontmatter 的非法键名（冒号 / 空白 / 特殊开头），
 * 这类问题阻止提交。
 *
 * 删除一个「要插入的键」里的标准键时，lint 会把它重新插回来，所以要给
 * 「连配置里的条目一起移除」的选项（默认勾选，彻底清除）。
 */

/**
 * 属性重命名弹窗：输入新键名，确认后由调用方批量应用到所有使用该键的笔记。
 *
 * 打开时就能看到影响面（该键出现在多少篇笔记里）；输入过程实时提示三种情况：
 * 保留键 / 非法键名（阻止提交）、目标键已存在（合并提示，不阻止）。输入框预填
 * 当前键名并全选；新旧键名**完全相同**才视为没改——只差大小误会真正执行
 * （统一写法：匹配按大小写不敏感命中所有变体，改写统一成新写法）。
 */
export class PropertyRenameModal extends Modal {
  constructor(
    app: App,
    private readonly oldKey: string,
    /** 该键现存的笔记数（调用方按缓存统计） */
    private readonly noteCount: number,
    /** 查询某个键名是否已是库里存在的属性，存在则返回它的笔记数（大小写不敏感） */
    private readonly getExistingKeyCount: (key: string) => number | null,
    private readonly onRename: (newKey: string) => void
  ) {
    super(app);
  }

  onOpen(): void {
    this.contentEl.createEl('h3', {
      text: getTextInLanguage('properties-view.property-rename-title'),
      cls: 'style-tuner-linter-modal-heading',
    });

    this.contentEl.createEl('p', {
      cls: 'style-tuner-property-batch-hint',
      text: getTextInLanguage('properties-view.property-rename-scope').replace(
        '{COUNT}',
        String(this.noteCount)
      ),
    });

    const input = this.contentEl.createEl('input', {
      type: 'text',
      cls: 'style-tuner-property-batch-input',
      attr: { value: this.oldKey, spellcheck: 'false' },
    });

    const hint = this.contentEl.createEl('p', {
      cls: 'style-tuner-property-batch-warning',
    });
    hint.hide();

    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      this.submit(input.value);
    });
    window.setTimeout(() => {
      input.focus();
      input.select();
    }, 50);

    this.contentEl.createDiv('modal-button-container', (buttonsEl) => {
      buttonsEl
        .createEl('button', { text: getTextInLanguage('cancel-button-text') })
        .addEventListener('click', () => this.close());

      const submit = buttonsEl.createEl('button', {
        attr: { type: 'submit' },
        cls: 'mod-cta',
        text: getTextInLanguage('properties-view.property-rename-confirm'),
      });
      submit.addEventListener('click', () => this.submit(input.value));

      // 输入过程的实时提示：非法键名禁用提交，目标已存在是合并提示（不阻止，
      // 合并进保留键同样是「接纳」语义）。放在按钮创建之后，才能直接扳动提交
      // 按钮的可用态
      const updateHint = (): void => {
        const newKey = input.value.trim();
        submit.disabled = false;

        if (!newKey || newKey === this.oldKey) {
          // 没改：与标签重命名一致，提示藏起来、提交放行（submit 里会空转）
          hint.hide();
          return;
        }

        if (!isValidYamlAttributeKey(newKey)) {
          hint.setText(getTextInLanguage('properties-view.property-rename-invalid'));
          hint.show();
          submit.disabled = true;
          return;
        }

        const count = this.getExistingKeyCount(newKey.toLowerCase());
        if (count !== null) {
          hint.setText(
            getTextInLanguage('properties-view.property-rename-merge-hint')
              .replace('{KEY}', newKey)
              .replace('{COUNT}', String(count))
          );
          hint.show();
          return;
        }

        hint.hide();
      };
      input.addEventListener('input', updateHint);
      updateHint();
    });
  }

  private submit(raw: string): void {
    const newKey = raw.trim();
    this.close();
    // 完全同名才是没改；只差大小写放行（统一写法）。非法键名在输入提示里已禁用
    // 提交，这里兜底再挡一次；目标是已有属性（含保留键）走「合并进它」
    if (!newKey || newKey === this.oldKey) return;
    if (!isValidYamlAttributeKey(newKey)) return;
    this.onRename(newKey);
  }
}

/** 删除确认弹窗的附加选项：决定要不要显示「连配置条目一起移除」的复选框与提示。 */
export interface PropertyDeleteHints {
  /** 该键是否是「要插入的键」里的标准键——是则显示移除条目的复选框。 */
  hasStandardEntry: boolean;
  /** 该键是否由「YAML 时间戳」规则管理——是则显示「lint 会重新插入」的提示。 */
  isTimestampKey: boolean;
}

/**
 * 删除属性的确认弹窗（破坏性操作，参考标签删除的确认流程）。
 *
 * 影响面（受影响笔记数）由调用方按缓存统计；确认按钮用 `mod-warning` 警示色。
 * 标准键额外给「同时从『要插入的键』中移除」复选框（默认勾选）——不勾的话
 * lint 会按配置把键重新插回来，删除等于白做；时间戳键不提供移除选项（那条
 * 规则的键由自己的配置掌管），只提示会重新插入。
 */
export class PropertyDeleteConfirmModal extends Modal {
  constructor(
    app: App,
    private readonly key: string,
    private readonly noteCount: number,
    private readonly hints: PropertyDeleteHints,
    private readonly onDelete: (removeStandardEntry: boolean) => void
  ) {
    super(app);
  }

  onOpen(): void {
    this.contentEl.createEl('h3', {
      text: getTextInLanguage('properties-view.property-delete-title'),
      cls: 'style-tuner-linter-modal-heading',
    });

    this.contentEl.createEl('p', {
      cls: 'style-tuner-property-batch-hint',
      text: getTextInLanguage('properties-view.property-delete-hint')
        .replace('{KEY}', this.key)
        .replace('{COUNT}', String(this.noteCount)),
    });

    if (this.hints.isTimestampKey) {
      this.contentEl.createEl('p', {
        cls: 'style-tuner-property-batch-warning',
        text: getTextInLanguage('properties-view.property-delete-timestamp-hint'),
      });
    }

    let removeStandardEntry = true;
    if (this.hints.hasStandardEntry) {
      const option = this.contentEl.createEl('label', { cls: 'style-tuner-property-batch-option' });
      const checkbox = option.createEl('input', { type: 'checkbox' });
      // 默认勾选：删除通常意味着「这个属性不要了」，配置里留着只会被 lint 插回来
      checkbox.checked = true;
      checkbox.addEventListener('change', () => {
        removeStandardEntry = checkbox.checked;
      });
      option.createSpan({
        text: getTextInLanguage('properties-view.property-delete-standard'),
      });
    }

    this.contentEl.createDiv('modal-button-container', (buttonsEl) => {
      buttonsEl
        .createEl('button', { text: getTextInLanguage('cancel-button-text') })
        .addEventListener('click', () => this.close());

      const submit = buttonsEl.createEl('button', {
        attr: { type: 'submit' },
        cls: 'mod-warning',
        text: getTextInLanguage('properties-view.property-delete-confirm'),
      });
      submit.addEventListener('click', () => {
        this.close();
        this.onDelete(removeStandardEntry);
      });
    });
  }
}
