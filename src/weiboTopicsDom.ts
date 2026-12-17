/**
 * 阅读视图里的微博话题修正：Obsidian 把 `#话题#` 渲染成 `<a class="tag">`
 * 标签链接（闭合的 `#` 紧跟正文时还会把 `#正文` 再渲染成一个标签链接）。
 * 开启修正后，把这些标签链接还原成普通文本节点——不改变文档源内容。
 */
export function unwrapWeiboTagAnchors(root: ParentNode): void {
	const anchors = Array.from(root.querySelectorAll('a.tag'));
	if (anchors.length === 0) return;

	const handled = new Set<Element>();
	for (const anchor of anchors) {
		if (handled.has(anchor) || !anchor.isConnected) continue;
		const text = anchor.textContent ?? '';
		if (!text.startsWith('#')) continue;

		const next = anchor.nextSibling;
		if (!next) continue;

		if (next.nodeType === 3 /* Node.TEXT_NODE */) {
			const nextText = next.textContent ?? '';
			if (!nextText.startsWith('#')) continue;
			// `#话题# 正文`：保留后续文本节点里的闭合 `#`，只把标签链接还原成文本
			anchor.replaceWith(document.createTextNode(text));
			continue;
		}

		if (next instanceof Element && next.matches('a.tag')) {
			const nextText = next.textContent ?? '';
			if (!nextText.startsWith('#')) continue;
			// `#话题#正文`：闭合 `#` 被当成第二个标签的开头，两个链接一并还原
			handled.add(next);
			anchor.replaceWith(document.createTextNode(text + nextText));
			next.remove();
		}
	}
}
