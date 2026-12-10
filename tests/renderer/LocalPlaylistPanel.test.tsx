// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { LocalPlaylist, LocalPlaylistSong } from '@core/models/localPlaylist';
import type { PlatformAccount, PlatformMeta } from '@core/models/platform';
import LocalPlaylistPanel from '../../src/renderer/src/components/LocalPlaylistPanel';
import { I18nProvider } from '../../src/renderer/src/i18n';
import { useAppStore } from '../../src/renderer/src/stores/appStore';
import { useToastStore } from '../../src/renderer/src/stores/toastStore';
import { installMockElectronAPI } from './helpers/mockElectronAPI';
import { resetStores } from './helpers/resetStores';

const PLATS: PlatformMeta[] = [
  { id: 'netease', name: '网易云音乐', icon: 'cloud', capabilities: { read: true, write: true } },
  { id: 'qqmusic', name: 'QQ 音乐', icon: 'queue_music', capabilities: { read: true, write: true } },
];

const stamp = '2026-01-01T00:00:00.000Z';
const mkPlaylist = (id: string, name: string, songCount: number): LocalPlaylist => ({
  id,
  name,
  songCount,
  createdAt: stamp,
  updatedAt: stamp,
});

const SONGS: LocalPlaylistSong[] = [
  { id: 0, title: '歌一', artist: '歌手一' },
  { id: 1, title: '歌二', artist: '歌手二' },
];

let songsById: Record<string, LocalPlaylistSong[]>;
let mocks: {
  songs: ReturnType<typeof vi.fn>;
  rename: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  saveTextFile: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  cleanup();
  resetStores();
  songsById = { a: SONGS, b: SONGS, c: [] };
  const api = installMockElectronAPI();
  const accounts: Record<string, PlatformAccount> = {};
  for (const p of PLATS) accounts[p.id] = { platform: p.id, userId: 'u1', nickname: '测试用户' };
  useAppStore.setState({ platforms: PLATS, accounts });
  vi.mocked(api.localPlaylists.list).mockResolvedValue([
    mkPlaylist('a', '歌单 A', 2),
    mkPlaylist('b', '歌单 B', 2),
    mkPlaylist('c', '歌单 C', 0),
  ]);
  const local = api.localPlaylists as unknown as Record<string, ReturnType<typeof vi.fn>>;
  local.songs = vi.fn(async (id: string) => songsById[id] ?? []);
  local.rename = vi.fn().mockResolvedValue(undefined);
  local.delete = vi.fn().mockResolvedValue(undefined);
  local.removeSongs = vi.fn().mockResolvedValue(undefined);
  const saveTextFile = vi.fn().mockResolvedValue(true);
  (api as unknown as Record<string, unknown>).saveTextFile = saveTextFile;
  mocks = {
    songs: local.songs,
    rename: local.rename,
    delete: local.delete,
    saveTextFile,
  };
});

const renderPanel = () =>
  render(
    <I18nProvider>
      <LocalPlaylistPanel />
    </I18nProvider>,
  );

/** 取列表行（行内 role=button 的 div；详情头也含歌单名，需排除非行内命中） */
const rowOf = (view: ReturnType<typeof render>, name: string) => {
  for (const el of view.getAllByText(name)) {
    const row = el.closest('[role="button"]');
    if (row) return row as HTMLElement;
  }
  throw new Error(`未找到歌单行：${name}`);
};

const openMenuFor = (view: ReturnType<typeof render>, name: string) => {
  const row = rowOf(view, name);
  fireEvent.contextMenu(row, { clientX: 10, clientY: 10 });
  return row;
};

describe('LocalPlaylistPanel — 右键菜单作用于右键目标', () => {
  it('重命名作用于右键目标歌单，而非当前选中项', async () => {
    const view = renderPanel();
    const rowA = await view.findByText('歌单 A');
    fireEvent.click(rowA.closest('[role="button"]')!);
    await waitFor(() => expect(mocks.songs).toHaveBeenCalledWith('a'));

    openMenuFor(view, '歌单 B');
    fireEvent.click(view.getByRole('menuitem', { name: /重命名/ }));
    const input = view.getByDisplayValue('歌单 B') as HTMLInputElement;
    expect(input).toBeTruthy();

    fireEvent.change(input, { target: { value: '歌单 B 改名' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.rename).toHaveBeenCalledWith('b', '歌单 B 改名'));
  });

  it('同步到平台按右键目标歌单拉取歌曲', async () => {
    const view = renderPanel();
    await view.findByText('歌单 B');
    openMenuFor(view, '歌单 B');
    fireEvent.click(view.getByRole('menuitem', { name: /同步到 网易云音乐/ }));
    await waitFor(() => expect(mocks.songs).toHaveBeenCalledWith('b'));
  });

  it('导出按右键目标歌单拉取歌曲并保存同名文件', async () => {
    const view = renderPanel();
    await view.findByText('歌单 B');
    openMenuFor(view, '歌单 B');
    fireEvent.click(view.getByRole('menuitem', { name: /导出为 M3U/ }));
    await waitFor(() => expect(mocks.songs).toHaveBeenCalledWith('b'));
    await waitFor(() =>
      expect(mocks.saveTextFile).toHaveBeenCalledWith('歌单 B', expect.any(String), 'm3u'),
    );
  });

  it('无歌曲的歌单：同步与导出菜单项置灰', async () => {
    const view = renderPanel();
    await view.findByText('歌单 C');
    openMenuFor(view, '歌单 C');
    const syncItem = view.getByRole('menuitem', { name: /同步到 网易云音乐/ }) as HTMLButtonElement;
    const exportItem = view.getByRole('menuitem', { name: /导出为 M3U/ }) as HTMLButtonElement;
    expect(syncItem.disabled).toBe(true);
    expect(exportItem.disabled).toBe(true);
    // 重命名与删除仍可用
    expect(
      (view.getByRole('menuitem', { name: /重命名/ }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('歌曲数为正但实际拉取为空时同步给警告提示，不静默失败', async () => {
    songsById.b = [];
    const view = renderPanel();
    await view.findByText('歌单 B');
    openMenuFor(view, '歌单 B');
    fireEvent.click(view.getByRole('menuitem', { name: /同步到 网易云音乐/ }));
    await waitFor(() =>
      expect(
        useToastStore
          .getState()
          .toasts.some((t) => t.type === 'warning' && t.title === '所选歌单没有歌曲可同步'),
      ).toBe(true),
    );
  });

  it('删除作用于右键目标：取消不删，确认后删除目标 id', async () => {
    const view = renderPanel();
    await view.findByText('歌单 B');

    openMenuFor(view, '歌单 B');
    fireEvent.click(view.getByRole('menuitem', { name: /删除歌单/ }));
    expect(view.getByText(/确认删除「歌单 B」？/)).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: '取消' }));
    expect(view.queryByText(/确认删除「歌单 B」？/)).toBeNull();
    expect(mocks.delete).not.toHaveBeenCalled();

    openMenuFor(view, '歌单 B');
    fireEvent.click(view.getByRole('menuitem', { name: /删除歌单/ }));
    fireEvent.click(view.getByRole('button', { name: '删除歌单' }));
    await waitFor(() => expect(mocks.delete).toHaveBeenCalledWith('b'));
  });
});
