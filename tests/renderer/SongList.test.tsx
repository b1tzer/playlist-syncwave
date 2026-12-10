// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { PlatformSong } from '@core/models/platform';
import SongList from '../../src/renderer/src/components/SongList';
import { I18nProvider } from '../../src/renderer/src/i18n';

const songs: PlatformSong[] = [
  { id: '1', title: '晴天', artist: '周杰伦', album: '叶惠美', durationMs: 269_000 },
  { id: '2', title: '青花瓷', artist: '周杰伦', album: '我很忙', durationMs: 239_000 },
];

beforeEach(() => {
  cleanup();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    initialSettings: { language: 'zh-CN' },
    platform: 'darwin',
    encyclopedia: { lookup: vi.fn(), confirm: vi.fn() },
    songDetail: { lookup: vi.fn().mockResolvedValue(null) },
    openExternal: vi.fn().mockResolvedValue(undefined),
  };
});

function renderList(
  overrides: {
    selectable?: boolean;
    encyclopediaSupported?: boolean;
    onRemoveSelected?: (ids: string[]) => Promise<boolean> | boolean;
    removeDisabled?: boolean;
    removeDisabledReason?: string;
  } = {},
) {
  return render(
    <I18nProvider>
      <SongList
        songs={songs}
        showIndex
        showHeader
        selectable={overrides.selectable ?? true}
        encyclopediaPlatform="netease"
        encyclopediaSupported={overrides.encyclopediaSupported ?? true}
        platformName="网易云音乐"
        onRemoveSelected={overrides.onRemoveSelected}
        removeDisabled={overrides.removeDisabled}
        removeDisabledReason={overrides.removeDisabledReason}
      />
    </I18nProvider>,
  );
}

describe('SongList — 百科面板与行选择交互', () => {
  it('点击歌名打开详情卡面板', () => {
    const view = renderList();
    fireEvent.click(view.getByText('晴天'));
    expect(view.getByText('歌曲详情')).toBeTruthy();
  });

  it('面板打开时点击其他行：只关闭面板，不选中该行', () => {
    const view = renderList();
    fireEvent.click(view.getByText('晴天'));
    expect(view.getByText('歌曲详情')).toBeTruthy();

    // 点击另一行（mousedown 先触发面板关闭，click 不应选中该行）
    const row = view.getByText('青花瓷').closest('li')!;
    fireEvent.mouseDown(row, { button: 0 });
    fireEvent.click(row);

    expect(view.queryByText('歌曲详情')).toBeNull();
    // 未出现批量选择工具条（未选中任何行）
    expect(view.queryByText(/已选/)).toBeNull();
  });

  it('面板未打开时点击行正常切换选中', () => {
    const view = renderList();
    const row = view.getByText('青花瓷').closest('li')!;
    fireEvent.mouseDown(row, { button: 0 });
    fireEvent.click(row);
    expect(view.getByText(/已选 1 首/)).toBeTruthy();
  });

  it('平台不支持百科时歌手/专辑为纯文本，歌名详情卡仍可点', () => {
    const view = renderList({ encyclopediaSupported: false });
    // 歌手/专辑没有可点链接（无 role=button 的歌手/专辑文本）
    expect(view.queryByRole('button', { name: '周杰伦' })).toBeNull();
    expect(view.queryByRole('button', { name: '叶惠美' })).toBeNull();
    // 歌名仍可点开详情卡（本地信息始终可用）
    fireEvent.click(view.getByText('晴天'));
    expect(view.getByText('歌曲详情')).toBeTruthy();
  });
});

describe('SongList — 全选与批量删除', () => {
  it('未选中任何歌曲时列头仍有全选入口，点击全选选中全部', () => {
    const view = renderList();
    expect(view.queryByText(/已选/)).toBeNull();
    fireEvent.click(view.getByRole('button', { name: '全选歌曲' }));
    expect(view.getByText(/已选 2 首/)).toBeTruthy();
  });

  it('Shift 点选连选锚点到当前行', () => {
    const view = renderList();
    const row1 = view.getByText('晴天').closest('li')!;
    fireEvent.mouseDown(row1, { button: 0 });
    fireEvent.click(row1);
    expect(view.getByText(/已选 1 首/)).toBeTruthy();

    const row2 = view.getByText('青花瓷').closest('li')!;
    fireEvent.click(row2, { shiftKey: true });
    expect(view.getByText(/已选 2 首/)).toBeTruthy();
  });

  it('拖拽超过 5px 框选多行，释放后同行 click 被抑制不撤销选择', () => {
    const view = renderList();
    const row1 = view.getByText('晴天').closest('li')!;
    const row2 = view.getByText('青花瓷').closest('li')!;
    fireEvent.mouseDown(row1, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.mouseMove(window, { clientX: 10, clientY: 20 });
    fireEvent.mouseEnter(row2);
    fireEvent.mouseUp(window);
    expect(view.getByText(/已选 2 首/)).toBeTruthy();

    // 拖拽结束同一行释放触发的 click 应被抑制
    fireEvent.click(row2);
    expect(view.getByText(/已选 2 首/)).toBeTruthy();
  });

  it('拖拽不足 5px 不进入框选，click 正常切换单行选中', () => {
    const view = renderList();
    const row1 = view.getByText('晴天').closest('li')!;
    fireEvent.mouseDown(row1, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.mouseMove(window, { clientX: 12, clientY: 12 });
    fireEvent.mouseUp(window);
    fireEvent.click(row1);
    expect(view.getByText(/已选 1 首/)).toBeTruthy();
  });

  it('批量删除成功后清空选择', async () => {
    const onRemoveSelected = vi.fn().mockResolvedValue(true);
    const view = renderList({ onRemoveSelected });
    fireEvent.click(view.getByRole('button', { name: '全选歌曲' }));
    fireEvent.click(view.getByRole('button', { name: /删除所选/ }));
    await waitFor(() => expect(onRemoveSelected).toHaveBeenCalledWith(['1', '2']));
    await waitFor(() => expect(view.queryByText(/已选/)).toBeNull());
  });

  it('批量删除失败时保留选择', async () => {
    const onRemoveSelected = vi.fn().mockResolvedValue(false);
    const view = renderList({ onRemoveSelected });
    fireEvent.click(view.getByRole('button', { name: '全选歌曲' }));
    fireEvent.click(view.getByRole('button', { name: /删除所选/ }));
    await waitFor(() => expect(onRemoveSelected).toHaveBeenCalled());
    expect(view.getByText(/已选 2 首/)).toBeTruthy();
  });

  it('Apple Music 无删除端点时批量按钮置灰并悬浮提示原因', () => {
    const view = renderList({
      removeDisabled: true,
      removeDisabledReason: 'Apple Music暂不支持删除歌曲',
    });
    fireEvent.click(view.getByRole('button', { name: '全选歌曲' }));
    const deleteButton = view.getByRole('button', {
      name: /删除所选/,
    }) as HTMLButtonElement;
    expect(deleteButton.disabled).toBe(true);
    fireEvent.mouseEnter(deleteButton.closest('span')!);
    expect(view.getByText('Apple Music暂不支持删除歌曲')).toBeTruthy();
  });
});
