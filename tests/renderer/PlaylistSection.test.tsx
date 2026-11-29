// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import type { PlatformAccount, PlatformMeta } from '@core/models/platform';
import PlaylistSection from '../../src/renderer/src/components/PlaylistSection';
import { I18nProvider } from '../../src/renderer/src/i18n';
import { useAppStore } from '../../src/renderer/src/stores/appStore';
import { installMockElectronAPI } from './helpers/mockElectronAPI';
import { resetStores } from './helpers/resetStores';

const PLATS: PlatformMeta[] = [
  { id: 'netease', name: '网易云音乐', icon: 'cloud', capabilities: { read: true, write: true } },
  { id: 'qqmusic', name: 'QQ 音乐', icon: 'queue_music', capabilities: { read: true, write: true } },
];

const panelInputs = (view: ReturnType<typeof render>) =>
  view.getAllByPlaceholderText(/搜索歌曲添加到歌单/);

beforeEach(() => {
  cleanup();
  resetStores();
  const api = installMockElectronAPI();
  // 注入已连接平台与账号（PlaylistSection 经 appStore 订阅，测试不走 init）
  const accounts: Record<string, PlatformAccount> = {};
  for (const p of PLATS) accounts[p.id] = { platform: p.id, userId: 'u1', nickname: '测试用户' };
  useAppStore.setState({ platforms: PLATS, accounts });
  vi.mocked(api.platforms.list).mockResolvedValue(PLATS);
  vi.mocked(api.platforms.loginStatus).mockImplementation(async (p: string) => ({
    platform: p,
    userId: 'u1',
    nickname: '测试用户',
  }));
  vi.mocked(api.platforms.userPlaylistsPage).mockImplementation(async (platform: string) => ({
    items: [{ id: 'pl-1', name: `${platform}歌单`, songCount: 1 }],
    total: 1,
    fromCache: false,
  }));
  vi.mocked(api.platforms.playlistSongsPage).mockResolvedValue({
    items: [{ id: 's1', title: '歌曲一', artist: '歌手一' }],
    total: 1,
    fromCache: false,
  });
});

const renderSection = () =>
  render(
    <I18nProvider>
      <PlaylistSection />
    </I18nProvider>,
  );

describe('PlaylistSection — 添加歌曲面板唯一性', () => {
  it('打开歌单后「添加歌曲」面板只渲染一次', async () => {
    const view = renderSection();
    await view.findByText('netease歌单');
    const row = await view.findByText('netease歌单');
    row.click();
    const input = await view.findByPlaceholderText(/搜索歌曲添加到歌单/);
    expect(input).toBeTruthy();
    await waitFor(() => expect(panelInputs(view)).toHaveLength(1));
  });

  it('切换平台后「添加歌曲」面板不重复叠加（回归：兄弟组件同 key 导致面板复制）', async () => {
    const view = renderSection();
    const row = await view.findByText('netease歌单');
    row.click();
    await view.findByPlaceholderText(/搜索歌曲添加到歌单/);

    // 切到 QQ：左侧平台标签
    view.getByTitle('QQ 音乐').click();
    const qqRow = await view.findByText('qqmusic歌单');
    qqRow.click();
    await view.findByPlaceholderText(/搜索歌曲添加到歌单/);
    expect(panelInputs(view)).toHaveLength(1);

    // 切回网易云
    view.getByTitle('网易云音乐').click();
    const neRow = await view.findByText('netease歌单');
    neRow.click();
    await view.findByPlaceholderText(/搜索歌曲添加到歌单/);
    await waitFor(() => expect(panelInputs(view)).toHaveLength(1));
  });
});
