import { describe, expect, it } from 'vitest';
import {
  BATCH_HISTORY_LIMIT,
  BatchHistory,
  type BatchOperationRecord,
} from './batch-history';

const record = (label: string): BatchOperationRecord => ({
  kind: 'property-rename',
  label,
  files: [],
});

describe('BatchHistory', () => {
  it('starts empty', () => {
    const history = new BatchHistory();
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(false);
    expect(history.takeUndo()).toBeNull();
    expect(history.takeRedo()).toBeNull();
  });

  it('undoes in LIFO order and moves records to the redo stack', () => {
    const history = new BatchHistory();
    history.record(record('a'));
    history.record(record('b'));

    expect(history.peekUndo()?.label).toBe('b');

    const undone = history.takeUndo();
    expect(undone?.label).toBe('b');
    history.recordRedo(undone!);
    expect(history.canUndo).toBe(true);
    expect(history.peekRedo()?.label).toBe('b');

    const redone = history.takeRedo();
    expect(redone?.label).toBe('b');
    history.recordUndo(redone!);
    expect(history.peekUndo()?.label).toBe('b');
  });

  it('clears the redo stack when a new operation is recorded', () => {
    const history = new BatchHistory();
    history.record(record('a'));
    history.recordRedo(history.takeUndo()!);
    expect(history.canRedo).toBe(true);

    history.record(record('b'));
    expect(history.canRedo).toBe(false);
    expect(history.peekUndo()?.label).toBe('b');
  });

  it('drops the oldest record beyond the limit', () => {
    const history = new BatchHistory();
    for (let index = 0; index < BATCH_HISTORY_LIMIT + 3; index += 1) {
      history.record(record(`op-${index}`));
    }

    expect(history.peekUndo()?.label).toBe(`op-${BATCH_HISTORY_LIMIT + 2}`);

    // 最早的几条已被丢掉：连续撤回最多回到 op-2
    let undone = 0;
    while (history.takeUndo()) undone += 1;
    expect(undone).toBe(BATCH_HISTORY_LIMIT);
    expect(history.canUndo).toBe(false);
  });
});
