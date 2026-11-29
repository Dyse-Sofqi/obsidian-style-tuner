import { App, Modal } from 'obsidian';
import { getTextInLanguage } from '../../lang/helpers';

/**
 * 标签重命名弹窗：输入新名字，确认后由调用方批量应用到所有使用该标签的笔记。
 *
 * 打开时就能看到三件事：
 *
 * - **影响面**（该标签出现在多少篇笔记里，数据来自调用方的标签索引）——按下去
 *   之前心里有数；
 * - **子树复选框**（默认勾选）：`#a` → `#b` 时 `#a/x` 一并变成 `#b/x`，与
 *   Tag Wrangler 的层级语义一致；不勾则只精确改本名；
 * - **合并提示**：输入的名字已是库里另一个标签时，实时提示将并入它的现存笔记
 *   数——合并不阻止（那是 Tag Wrangler 的正当用法之一），只提醒防误操作。
 *
 * 输入框预填当前标签并全选；新旧名字**完全相同**才视为没改——只差大小写会
 * 真正执行（统一写法：匹配按大小写不敏感命中所有变体，改写统一成新写法）。
 */
export class TagRenameModal extends Modal {
  constructor(
    app: App,
    private readonly oldTag: string,
    /** 该标签现存的笔记数（调用方从标签索引取） */
    private readonly noteCount: number,
    /** 查询某个名字是否已是库里存在的标签，存在则返回它的笔记数（大小写不敏感） */
    private readonly getExistingTagCount: (tag: string) => number | null,
    private readonly onRename: (newTag: string, includeSubtree: boolean) => void
  ) {
    super(app);
  }

  onOpen(): void {
    this.contentEl.createEl('h3', {
      text: getTextInLanguage('properties-view.tag-rename-title'),
      cls: 'style-tuner-linter-modal-heading',
    });

    this.contentEl.createEl('p', {
      cls: 'style-tuner-tag-rename-hint',
      text: getTextInLanguage('properties-view.tag-rename-scope').replace(
        '{COUNT}',
        String(this.noteCount)
      ),
    });

    const input = this.contentEl.createEl('input', {
      type: 'text',
      cls: 'style-tuner-tag-rename-input',
      attr: { value: this.oldTag, spellcheck: 'false' },
    });

    const mergeHint = this.contentEl.createEl('p', {
      cls: 'style-tuner-tag-rename-merge',
    });
    mergeHint.hide();
    const updateMergeHint = (): void => {
      const newLower = input.value.trim().replace(/^#+/, '').toLowerCase();
      if (!newLower || newLower === this.oldTag.toLowerCase()) {
        mergeHint.hide();
        return;
      }
      const count = this.getExistingTagCount(newLower);
      if (count === null) {
        mergeHint.hide();
        return;
      }
      mergeHint.setText(
        getTextInLanguage('properties-view.tag-rename-merge-hint')
          .replace('{TAG}', `#${newLower}`)
          .replace('{COUNT}', String(count))
      );
      mergeHint.show();
    };
    input.addEventListener('input', updateMergeHint);

    const option = this.contentEl.createEl('label', { cls: 'style-tuner-tag-rename-option' });
    const subtree = option.createEl('input', { type: 'checkbox' });
    subtree.checked = true;
    option.createSpan({
      text: getTextInLanguage('properties-view.tag-rename-subtree'),
    });

    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      this.submit(input.value, subtree.checked);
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
        text: getTextInLanguage('properties-view.tag-rename-confirm'),
      });
      submit.addEventListener('click', () => this.submit(input.value, subtree.checked));
    });
  }

  private submit(raw: string, includeSubtree: boolean): void {
    const newTag = raw.trim().replace(/^#+/, '');
    this.close();
    // 完全同名才是没改；只差大小写放行（统一写法）
    if (!newTag || newTag === this.oldTag) return;
    this.onRename(newTag, includeSubtree);
  }
}

/**
 * 删除标签的确认弹窗（删除是破坏性操作，参考 Tag Wrangler 的确认流程）。
 *
 * 影响面（受影响笔记数）随「含子标签」复选框实时刷新——计数由调用方按口径
 * 提供；确认按钮用 `mod-warning` 警示色而不是强调色，与「删除」的分量匹配。
 */
export class TagDeleteConfirmModal extends Modal {
  constructor(
    app: App,
    private readonly tag: string,
    private readonly getNoteCount: (includeSubtree: boolean) => number,
    private readonly onDelete: (includeSubtree: boolean) => void
  ) {
    super(app);
  }

  onOpen(): void {
    this.contentEl.createEl('h3', {
      text: getTextInLanguage('properties-view.tag-delete-title'),
      cls: 'style-tuner-linter-modal-heading',
    });

    const hint = this.contentEl.createEl('p', { cls: 'style-tuner-tag-rename-hint' });
    const updateHint = (includeSubtree: boolean): void => {
      hint.setText(
        getTextInLanguage('properties-view.tag-delete-hint')
          .replace('{TAG}', `#${this.tag}`)
          .replace('{COUNT}', String(this.getNoteCount(includeSubtree)))
      );
    };
    updateHint(false);

    const option = this.contentEl.createEl('label', { cls: 'style-tuner-tag-rename-option' });
    const subtree = option.createEl('input', { type: 'checkbox' });
    // 删除是破坏性操作，默认只删本名（保守）；要连后代一起删由用户显式勾选
    subtree.checked = false;
    option.createSpan({ text: getTextInLanguage('properties-view.tag-delete-subtree') });
    subtree.addEventListener('change', () => updateHint(subtree.checked));

    this.contentEl.createDiv('modal-button-container', (buttonsEl) => {
      buttonsEl
        .createEl('button', { text: getTextInLanguage('cancel-button-text') })
        .addEventListener('click', () => this.close());

      const submit = buttonsEl.createEl('button', {
        attr: { type: 'submit' },
        cls: 'mod-warning',
        text: getTextInLanguage('properties-view.tag-delete-confirm'),
      });
      submit.addEventListener('click', () => {
        this.close();
        this.onDelete(subtree.checked);
      });
    });
  }
}
