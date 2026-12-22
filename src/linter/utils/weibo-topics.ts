/**
 * 微博话题格式（两个 `#` 夹着文字，如 `#今日话题#`）的识别与配置开关。
 *
 * Obsidian 会把 `#今日话题#` 里的 `#今日话题` 识别成一个标签（闭合的 `#`
 * 只是结束符，紧跟文字时它还会开始第二个标签），于是微博话题会混进标签
 * 管理、被格式化规则当作标签处理，在阅读视图 / 实时预览里也显示成标签。
 *
 * `fixWeiboTopics` 设置默认关闭：开启时本模块帮助插件各处把这类文本从
 * 「标签」里排除；关闭后所有逻辑退回原有行为（完全按 Obsidian 的标签口径）。
 *
 * 纯逻辑模块，不依赖 obsidian，单测直接覆盖。
 */

export interface WeiboRange {
  /** 起始下标（含） */
  from: number;
  /** 结束下标（不含） */
  to: number;
}

/**
 * `#文字#`：两个 `#` 中间是连续的正文，**不允许空白**（否则 `#tag1 #tag2`
 * 这类普通连续标签会被误伤）。`~` 等标点属于正文（`#周末了啊小可爱们~#`）。
 * 不要求前一个字符是空白（「看#今日话题#」也是话题）。
 */
const WEIBO_TOPIC_REGEX = /#([^\s#]+)#/g;

/** Obsidian 标签本体允许的字符（用于闭合 `#` 后紧跟正文时把第二个标签一起覆盖）。 */
const TAG_BODY_CHAR = /[\p{L}\p{N}_\-/\p{Extended_Pictographic}]/u;

let fixEnabled = false;

/** 由 linter 设置的加载 / 切换同步过来；默认关闭。 */
export function setWeiboTopicFixEnabled(enabled: boolean): void {
  fixEnabled = enabled === true;
}

export function isWeiboTopicFixEnabled(): boolean {
  return fixEnabled;
}

/**
 * 找出文本里所有微博话题区间。
 *
 * 闭合 `#` 后如果紧跟标签允许的字符（`#话题#正文`），Obsidian 会把闭合 `#`
 * 连同后面的文字识别成第二个标签（`#正文`），所以区间向后延伸到该标签结束，
 * 让调用方把这一截一并视为微博话题的一部分。
 */
export function findWeiboTopicRanges(text: string): WeiboRange[] {
  const ranges: WeiboRange[] = [];
  WEIBO_TOPIC_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WEIBO_TOPIC_REGEX.exec(text)) !== null) {
    const from = match.index;
    const reject = (): void => {
      // 这个 `#` 不是话题开头：从它的下一个字符重新扫描，
      // 让后面真正的 `#话题#`（如「#a 和 #b#」里的 `#b#`）还能被命中
      WEIBO_TOPIC_REGEX.lastIndex = from + 1;
    };

    // 反斜杠转义的 `\#` 不是话题开头
    if (from > 0 && text[from - 1] === '\\') {
      reject();
      continue;
    }

    const closing = from + match[0].length - 1;
    let to = closing + 1;
    const nextChar = to < text.length ? text[to] : '';
    if (nextChar && TAG_BODY_CHAR.test(nextChar)) {
      // `#话题#正文`：闭合 `#` 后紧跟文字，Obsidian 会把 `#正文` 当成第二个
      // 标签，把这段一并纳入话题区间
      while (to < text.length && TAG_BODY_CHAR.test(text[to])) to += 1;
    }

    ranges.push({ from, to });
    WEIBO_TOPIC_REGEX.lastIndex = to;
  }
  return ranges;
}

/** 某段文本区间是否与任一微博话题区间重叠。 */
export function overlapsWeiboRange(
  ranges: readonly WeiboRange[],
  from: number,
  to: number
): boolean {
  for (const range of ranges) {
    if (from < range.to && to > range.from) return true;
  }
  return false;
}

/**
 * 预计算每一行行首的绝对下标（`lineStarts[line]` 即该行第 0 列的偏移）。
 *
 * 一篇长文档里往往有成百上千个行内标签，而缓存里给的是 (line, col)。
 * 如果每个标签都从头 `indexOf('\n')` 数行，复杂度是「标签数 × 行数」——
 * 13 MB、几百个微博话题的小说实测要卡 7 秒。整篇扫一遍建好行起点表后，
 * 每个位置就是 O(1) 的查表。
 */
export function buildLineStarts(text: string): number[] {
  const starts = [0];
  let index = text.indexOf('\n');
  while (index !== -1) {
    starts.push(index + 1);
    index = text.indexOf('\n', index + 1);
  }
  return starts;
}

/** 用行起点表把 (line, col) 换算成绝对下标；越界返回 null。 */
export function offsetAtLineColFromStarts(
  lineStarts: readonly number[],
  textLength: number,
  line: number,
  col: number
): number | null {
  if (!Number.isInteger(line) || line < 0 || line >= lineStarts.length) return null;
  const target = lineStarts[line] + col;
  return target <= textLength ? target : null;
}

/** `line` / `col` 从 0 开始，与 Obsidian 缓存的位置口径一致；越界返回 null。 */
function offsetAtLineCol(text: string, line: number, col: number): number | null {
  let offset = 0;
  let current = 0;
  while (current < line) {
    const next = text.indexOf('\n', offset);
    if (next === -1) return null;
    offset = next + 1;
    current += 1;
  }
  const target = offset + col;
  return target <= text.length ? target : null;
}

export interface SourcePosition {
  start: { line: number; col: number };
  end: { line: number; col: number };
}

/**
 * Obsidian 缓存里的标签位置是否落在某个微博话题里。
 *
 * 批量判断时（成百上千个标签）请先建一次 `buildLineStarts(text)` 并通过
 * `lineStarts` 传入，否则每次调用都会从头数行，长文档会退化成 O(标签 × 行)。
 */
export function positionInWeiboRanges(
  text: string,
  position: SourcePosition,
  ranges: readonly WeiboRange[],
  lineStarts?: readonly number[]
): boolean {
  if (ranges.length === 0) return false;
  const start = lineStarts
    ? offsetAtLineColFromStarts(lineStarts, text.length, position.start.line, position.start.col)
    : offsetAtLineCol(text, position.start.line, position.start.col);
  const end = lineStarts
    ? offsetAtLineColFromStarts(lineStarts, text.length, position.end.line, position.end.col)
    : offsetAtLineCol(text, position.end.line, position.end.col);
  if (start === null || end === null || end < start) return false;
  return overlapsWeiboRange(ranges, start, end);
}

/**
 * 从 Obsidian 缓存的标签列表里剔除落在微博话题区间内的行内标签。
 * 泛型只要求带 position，方便主插件直接处理 CachedMetadata.tags。
 */
export function filterTagsOutsideWeibo<T extends { position: SourcePosition }>(
  text: string,
  tags: readonly T[]
): T[] {
  if (tags.length === 0) return [];
  const ranges = findWeiboTopicRanges(text);
  if (ranges.length === 0) return [...tags];
  const lineStarts = buildLineStarts(text);
  return tags.filter((tag) => !positionInWeiboRanges(text, tag.position, ranges, lineStarts));
}
