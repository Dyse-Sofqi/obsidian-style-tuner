import { Prec, RangeSetBuilder } from '@codemirror/state';
import {
	Decoration,
	DecorationSet,
	EditorView,
	ViewPlugin,
	ViewUpdate,
} from '@codemirror/view';
import { findWeiboTopicRanges } from './linter/utils/weibo-topics';

/**
 * 实时预览（CodeMirror 6）里的微博话题修正：Obsidian 用 `.cm-hashtag` 标记
 * 标签词（`#话题`），这里给整段 `#话题#`（含闭合 `#` 后紧跟的被误判成第二个
 * 标签的正文）加一层标记类，由 CSS（src/css/weibo.css）把内层 `.cm-hashtag`
 * 的标签外观还原成普通文本。只加标记，不改写文档内容与光标行为。
 */
const WEIBO_TOPIC_MARK = Decoration.mark({ class: 'style-tuner-weibo-topic' });

export function weiboTopicsEditorExtension(isEnabled: () => boolean) {
	// 用最高优先级包住 Obsidian 自带的 .cm-hashtag 标记，样式覆盖才有稳定外层
	return Prec.highest(ViewPlugin.fromClass(
		class {
			decorations: DecorationSet;
			private enabled: boolean;

			constructor(view: EditorView) {
				this.enabled = isEnabled();
				this.decorations = this.build(view);
			}

			update(update: ViewUpdate): void {
				const enabled = isEnabled();
				if (enabled !== this.enabled || update.docChanged || update.viewportChanged) {
					this.enabled = enabled;
					this.decorations = this.build(update.view);
				}
			}

			private build(view: EditorView): DecorationSet {
				if (!this.enabled) return Decoration.none;

				const builder = new RangeSetBuilder<Decoration>();
				for (const { from, to } of view.visibleRanges) {
					const text = view.state.doc.sliceString(from, to);
					for (const range of findWeiboTopicRanges(text)) {
						builder.add(from + range.from, from + range.to, WEIBO_TOPIC_MARK);
					}
				}
				return builder.finish();
			}
		},
		{ decorations: (plugin) => plugin.decorations }
	));
}
