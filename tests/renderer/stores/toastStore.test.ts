import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TOAST_LEAVE_MS,
  closeTaskToast,
  finishTaskToast,
  notify,
  notifyTask,
  useToastStore,
} from '../../../src/renderer/src/stores/toastStore';
import { resetStores } from '../helpers/resetStores';

const toasts = (): ReturnType<typeof useToastStore.getState>['toasts'] =>
  useToastStore.getState().toasts;

beforeEach(() => {
  resetStores();
});

describe('toastStore — 通知栈 store', () => {
  it('notify 追加卡片并按类型设定自动消失时长', () => {
    notify('success', '完成', '详情');
    notify('error', '失败');
    const list = toasts();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ type: 'success', title: '完成', duration: 5500 });
    expect(list[1]).toMatchObject({ type: 'error', title: '失败', duration: 6000 });
  });

  it('超出同屏上限挤掉最旧一条（MAX_VISIBLE=4）', () => {
    for (let i = 1; i <= 5; i += 1) notify('info', `消息${i}`);
    const list = toasts();
    expect(list).toHaveLength(4);
    expect(list.map((t) => t.title)).toEqual(['消息2', '消息3', '消息4', '消息5']);
  });

  it('notifyTask 同 key 更新同一张卡：id 复用、不堆叠', () => {
    notifyTask('k1', { title: '任务A', progress: 0.2 });
    const firstId = toasts()[0].id;
    notifyTask('k1', { title: '任务A', progress: 0.8 });
    const list = toasts();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(firstId);
    expect(list[0].progress).toBe(0.8);
  });

  it('notifyTask 不同 key 各自成卡', () => {
    notifyTask('k1', { title: 'A' });
    notifyTask('k2', { title: 'B' });
    expect(toasts()).toHaveLength(2);
  });

  it('finishTaskToast 原地转结果卡：复用 id、持久标记移除、时长生效', () => {
    notifyTask('k1', { title: '任务A', progress: 0.5 });
    const id = toasts()[0].id;
    finishTaskToast('k1', { type: 'success', title: '任务A', detail: '完成' });
    const list = toasts();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id, type: 'success', title: '任务A', duration: 5500 });
    expect(list[0].persistent).toBeUndefined();
    expect(list[0].progress).toBeUndefined();
  });

  it('finishTaskToast 对未登记的 key 静默不动', () => {
    notify('info', '普通卡');
    finishTaskToast('不存在', { type: 'success', title: 'x' });
    expect(toasts()).toHaveLength(1);
  });

  it('closeTaskToast 关闭持久卡：leaving 动画后从堆栈移除', async () => {
    vi.useFakeTimers();
    try {
      notifyTask('k1', { title: '任务A' });
      closeTaskToast('k1');
      expect(toasts()).toHaveLength(1);
      expect(toasts()[0].leaving).toBe(true);
      await vi.advanceTimersByTimeAsync(TOAST_LEAVE_MS);
      expect(toasts()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('dismiss 手动关闭：leaving 标记 → 250ms 后移除', async () => {
    vi.useFakeTimers();
    try {
      notify('info', '消息');
      const id = toasts()[0].id;
      useToastStore.getState().dismiss(id);
      expect(toasts()[0].leaving).toBe(true);
      await vi.advanceTimersByTimeAsync(TOAST_LEAVE_MS);
      expect(toasts()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('持久卡被手动关闭后任务结束：不复活结果通知', async () => {
    vi.useFakeTimers();
    try {
      notifyTask('k1', { title: '任务A' });
      const id = toasts()[0].id;
      useToastStore.getState().dismiss(id);
      await vi.advanceTimersByTimeAsync(TOAST_LEAVE_MS);
      expect(toasts()).toHaveLength(0);
      finishTaskToast('k1', { type: 'error', title: '任务A', detail: '失败' });
      expect(toasts()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
