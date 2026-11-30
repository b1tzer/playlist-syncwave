import { ipcMain } from 'electron';
import { logCenter } from '../logging/logCenter';
import { getPlatform, resolveAdapter, listPlatforms } from '../platformRegistry';
import { broadcastAccountsChanged } from '../keepAliveService';
import { beginOAuthLogin, beginWebLogin } from '../webLoginService';
import {
  clearCachedLoginStatus,
  getCachedLoginStatus,
  setCachedLoginStatus,
} from '../loginStatusCache';
import { playlistCache, playlistCacheStore } from '../services';
import { broadcastPlaylistRefresh } from '../broadcast';
import { withTimeout as withTimeoutCore } from '../withTimeout';
import type { PlatformAdapter } from '../../platforms/base';

/** 歌单数据拉取超时：平台接口永久挂起时转为错误，渲染层 toast 提示而非一直 loading */
const PLAYLIST_FETCH_TIMEOUT_MS = 30_000;
/** 统一超时包装（withTimeout.ts）的用户可见文案变体：歌单加载超时提示「请稍后重试」 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return withTimeoutCore(promise, ms, () => new Error('请求超时，请稍后重试'));
}

/** 歌单类 IPC 的统一前置：已登录平台 + 凭证 */
async function withPlaylistCredential(platform: string): Promise<{
  credential: string;
  adapter: PlatformAdapter;
}> {
  const services = getPlatform(platform);
  const credential = services.getCredential();
  if (!credential) throw new Error('尚未登录');
  const adapter = await resolveAdapter(platform);
  return { credential, adapter };
}

/** 缓存全量切片出 offset/limit 一页，供渲染层滚动分页使用 */
function slicePage<T>(data: T[], offset: number, limit: number) {
  const from = Math.max(0, Math.floor(Number(offset) || 0));
  // 显式 limit=0 表示取 0 条（空页），不能像 NaN/undefined 一样回退 200
  const rawLimit = Number(limit);
  const size = Math.min(200, Math.max(0, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 200));
  return { items: data.slice(from, from + size), total: data.length };
}

/** 平台通用 IPC（登录/歌单数据/写操作；同步编排在 syncIpc.ts） */
export function registerPlatformIpc(): void {
  const ipcLog = logCenter.logger('ipc');

  ipcMain.handle('platform:list', () => {
    ipcLog.debug('platform.list', '查询平台列表');
    return listPlatforms();
  });

  ipcMain.handle('platform:create-qr', (_event, platform: string, channel?: string) =>
    ipcLog.time(
      'platform.create-qr',
      async () => {
        const adapter = await resolveAdapter(platform);
        // 空字符串不是有效渠道（渲染层历史 bug 曾传空串给 QQ音乐 API 导致 400）
        const normalized = channel?.trim() || undefined;
        return adapter.createQrLogin(normalized);
      },
      { platform, channel: channel?.trim() || 'default' },
    ),
  );

  /**
   * 网页登录（无扫码接口的平台，如 Apple Music）：
   * cookie 到手立即落最小凭证并返回临时登录态，界面不再等待后台抓取；
   * 凭证校验、昵称/邮箱补全在后台串行执行，完成后广播 accounts:changed 刷新。
   * 用户关闭窗口或超时返回 null。
   */
  ipcMain.handle('platform:begin-web-login', (_event, platform: string) =>
    ipcLog.time(
      'platform.begin-web-login',
      async () => {
        const services = getPlatform(platform);
        const webLogin = services.meta.webLogin;
        if (services.meta.loginType !== 'web' || !webLogin) {
          throw new Error('该平台不支持网页登录');
        }
        const adapter = await resolveAdapter(platform);

        // OAuth 回调模式（如 Spotify）：PKCE 准备 → 拦截回调取授权码 → 平台侧换完整凭证。
        // 凭证构造即完成登录，无「最小凭证先行」与页面资料抓取阶段。
        if (webLogin.oauth && adapter.webLoginPrepare && adapter.webLoginSetup) {
          const prepared = await adapter.webLoginPrepare();
          const code = await beginOAuthLogin(prepared.url, prepared.redirectUri, services.meta.name);
          if (!code) {
            ipcLog.info('platform.begin-web-login', 'OAuth 登录取消', { platform });
            return null;
          }
          const credential = await adapter.webLoginSetup(code);
          services.saveCredential(credential);
          clearCachedLoginStatus(platform);
          const account = await adapter.getLoginStatus(credential);
          setCachedLoginStatus(platform, account);
          broadcastAccountsChanged(platform);
          ipcLog.info('platform.begin-web-login', 'OAuth 登录完成', { platform });
          return account;
        }

        // 后台任务串行：先校验凭证，再把页面抓到的资料补进凭证
        let chain: Promise<void> = Promise.resolve();
        const queue = (task: () => Promise<void>) => {
          chain = chain.then(task).catch((e) => {
            ipcLog.warn('platform.web-login-background', '后台登录任务失败', {
              platform,
              message: e instanceof Error ? e.message : String(e),
            });
          });
        };
        const notify = () => broadcastAccountsChanged(platform);

        const loginResult = await beginWebLogin(
          webLogin.url,
          webLogin.cookieName,
          webLogin.cookieUrl,
          services.meta.name,
          webLogin.profileSelector,
          webLogin.accountProbe,
          {
            onCookie: (cookie) => {
              // 先落最小凭证：其他页面立即视为已登录，首次请求会自动补齐 developer token
              services.saveCredential(
                JSON.stringify({
                  v: 1,
                  mediaUserToken: cookie,
                  developerToken: '',
                  devTokenAt: 0,
                }),
              );
              setCachedLoginStatus(platform, {
                platform,
                userId: '',
                nickname: services.meta.name,
                pending: true,
              });
              notify();
              queue(async () => {
                try {
                  const provisional = services.getCredential();
                  if (!provisional) return;
                  const kept = await adapter.keepAlive(provisional);
                  if (kept.cookie) services.saveCredential(kept.cookie);
                  const credential = services.getCredential() ?? provisional;
                  const account = await adapter.getLoginStatus(credential);
                  if (!account) throw new Error('登录未生效');
                  setCachedLoginStatus(platform, account);
                  ipcLog.info('platform.begin-web-login', '凭证校验完成，登录态已刷新', {
                    platform,
                  });
                } catch (e) {
                  services.logout();
                  clearCachedLoginStatus(platform);
                  throw e;
                } finally {
                  notify();
                }
              });
            },
            onProfile: (profile) => {
              queue(async () => {
                const current = services.getCredential();
                if (!current) return;
                const updated =
                  profile && adapter.withWebLoginProfile
                    ? adapter.withWebLoginProfile(current, profile)
                    : current;
                if (updated !== current) services.saveCredential(updated);
                const account = await adapter.getLoginStatus(updated);
                if (account) setCachedLoginStatus(platform, account);
                ipcLog.debug('platform.begin-web-login', '后台账号资料已补全（不记录值）', {
                  platform,
                  hasNickname: Boolean(profile?.nickname),
                  hasEmail: Boolean(profile?.email),
                });
                notify();
              });
            },
          },
        );
        if (!loginResult) {
          ipcLog.info('platform.begin-web-login', '网页登录取消', { platform });
          return null;
        }
        ipcLog.info('platform.begin-web-login', '会话 cookie 已到手，立即返回登录态', {
          platform,
        });
        return { platform, userId: '', nickname: services.meta.name, pending: true };
      },
      { platform },
    ),
  );

  ipcMain.handle('platform:check-qr', (_event, platform: string, key: string) =>
    ipcLog.time(
      'platform.check-qr',
      async () => {
        const services = getPlatform(platform);
        const adapter = await resolveAdapter(platform);
        const result = await adapter.checkQrLogin(key);
        if (result.status === 'success' && result.cookie) {
          services.saveCredential(result.cookie);
          // 凭证已更换：清缓存，渲染层下次 login-status 查询用新凭证并重新缓存
          clearCachedLoginStatus(platform);
          ipcLog.info('platform.check-qr', '扫码登录成功，凭证已保存', { platform });
        }
        return result;
      },
      { platform },
      // 轮询接口高频调用，完成日志降为 debug
      'debug',
    ),
  );

  ipcMain.handle('platform:send-sms-code', (_event, platform: string, phone: string) =>
    ipcLog.time(
      'platform.send-sms-code',
      async () => {
        const adapter = await resolveAdapter(platform);
        if (!adapter.sendSmsCode) throw new Error('该平台不支持短信验证码登录');
        await adapter.sendSmsCode(phone);
      },
      { platform },
    ),
  );

  ipcMain.handle('platform:sms-login', (_event, platform: string, phone: string, code: string) =>
    ipcLog.time(
      'platform.sms-login',
      async () => {
        const services = getPlatform(platform);
        const adapter = await resolveAdapter(platform);
        if (!adapter.smsLogin) throw new Error('该平台不支持短信验证码登录');
        const credential = await adapter.smsLogin(phone, code);
        services.saveCredential(credential);
        // 凭证已更换：清缓存，渲染层下次 login-status 查询用新凭证并重新缓存
        clearCachedLoginStatus(platform);
        const account = await adapter.getLoginStatus(credential);
        setCachedLoginStatus(platform, account);
        broadcastAccountsChanged(platform);
        ipcLog.info('platform.sms-login', '短信验证码登录成功，凭证已保存', { platform });
        return account;
      },
      { platform },
    ),
  );

  ipcMain.handle('platform:login-status', (_event, platform: string) =>
    ipcLog.time(
      'platform.login-status',
      async () => {
        const services = getPlatform(platform);
        const credential = services.getCredential();
        if (!credential) return null;
        // 渲染层 reload（Ctrl+R）后主进程缓存直接命中，避免每平台全量网络查询拖慢界面
        const cached = getCachedLoginStatus(platform);
        if (cached !== undefined) return cached;
        const adapter = await resolveAdapter(platform);
        const account = await adapter.getLoginStatus(credential);
        setCachedLoginStatus(platform, account);
        return account;
      },
      { platform },
    ),
  );

  /** 是否存有凭证（不校验有效性）：区分「从未登录」与「曾登录但凭证失效」，供账号页三态红绿灯 */
  ipcMain.handle('platform:has-credential', (_event, platform: string) => {
    return getPlatform(platform).getCredential() !== null;
  });

  ipcMain.handle('platform:logout', (_event, platform: string) =>
    ipcLog.time(
      'platform.logout',
      async () => {
        clearCachedLoginStatus(platform);
        getPlatform(platform).logout();
      },
      { platform },
    ),
  );

  ipcMain.handle('platform:user-playlists', (_event, platform: string, force?: boolean) =>
    ipcLog.time(
      'platform.user-playlists',
      async () => {
        const { credential, adapter } = await withPlaylistCredential(platform);
        const result = await playlistCache.playlists(
          platform,
          // 登录态校验并入实际拉取路径：缓存命中时不产生平台请求；平台挂起时超时转错
          () =>
            withTimeout(
              (async () => {
                const account = await adapter.getLoginStatus(credential);
                if (!account) throw new Error('登录已过期，请重新扫码');
                return adapter.getUserPlaylists(credential, account.userId);
              })(),
              PLAYLIST_FETCH_TIMEOUT_MS,
            ),
          {
            force: force === true,
            onRefreshed: (event) =>
              broadcastPlaylistRefresh('playlist:list-refreshed', { platform, ...event }),
          },
        );
        ipcLog.info('platform.user-playlists', '歌单列表返回', {
          platform,
          count: result.data.length,
          fromCache: result.fromCache,
          stale: result.stale === true,
          force: force === true,
        });
        return result;
      },
      { platform, force: force === true },
    ),
  );

  ipcMain.handle(
    'platform:playlist-songs',
    (_event, platform: string, playlistId: string, force?: boolean) =>
      ipcLog.time(
        'platform.playlist-songs',
        async () => {
          const { credential, adapter } = await withPlaylistCredential(platform);
          const result = await playlistCache.songs(
            platform,
            playlistId,
            () =>
              withTimeout(
                adapter.getPlaylistSongs(credential, playlistId),
                PLAYLIST_FETCH_TIMEOUT_MS,
              ),
            {
              force: force === true,
              onRefreshed: (event) =>
                broadcastPlaylistRefresh('playlist:songs-refreshed', {
                  platform,
                  playlistId,
                  ...event,
                }),
            },
          );
          ipcLog.info('platform.playlist-songs', '歌单歌曲返回', {
            platform,
            playlistId,
            count: result.data.length,
            fromCache: result.fromCache,
            stale: result.stale === true,
            force: force === true,
          });
          return result;
        },
        { platform, playlistId, force: force === true },
      ),
  );

  ipcMain.handle(
    'platform:playlist-songs-page',
    (
      _event,
      platform: string,
      playlistId: string,
      offset: number,
      limit: number,
      force?: boolean,
      silent?: boolean,
    ) =>
      ipcLog.time(
        'platform.playlist-songs-page',
        async () => {
          const { credential, adapter } = await withPlaylistCredential(platform);
          const result = await playlistCache.songs(
            platform,
            playlistId,
            () =>
              withTimeout(
                adapter.getPlaylistSongs(credential, playlistId),
                PLAYLIST_FETCH_TIMEOUT_MS,
              ),
            {
              force: force === true,
              silent: silent === true,
              onRefreshed: (event) =>
                broadcastPlaylistRefresh('playlist:songs-refreshed', {
                  platform,
                  playlistId,
                  ...event,
                }),
            },
          );
          const page = slicePage(result.data, offset, limit);
          ipcLog.info('platform.playlist-songs-page', '歌单歌曲分页返回', {
            platform,
            playlistId,
            offset,
            limit,
            total: page.total,
            fromCache: result.fromCache,
            stale: result.stale === true,
          });
          return {
            ...page,
            fromCache: result.fromCache,
            stale: result.stale === true,
          };
        },
        { platform, playlistId, offset, limit },
      ),
  );

  ipcMain.handle(
    'platform:user-playlists-page',
    (
      _event,
      platform: string,
      offset: number,
      limit: number,
      force?: boolean,
      silent?: boolean,
    ) =>
      ipcLog.time(
        'platform.user-playlists-page',
        async () => {
          const { credential, adapter } = await withPlaylistCredential(platform);
          const result = await playlistCache.playlists(
            platform,
            () =>
              withTimeout(
                (async () => {
                  const account = await adapter.getLoginStatus(credential);
                  if (!account) throw new Error('登录已过期，请重新扫码');
                  return adapter.getUserPlaylists(credential, account.userId);
                })(),
                PLAYLIST_FETCH_TIMEOUT_MS,
              ),
            {
              force: force === true,
              silent: silent === true,
              onRefreshed: (event) =>
                broadcastPlaylistRefresh('playlist:list-refreshed', { platform, ...event }),
            },
          );
          const page = slicePage(result.data, offset, limit);
          ipcLog.info('platform.user-playlists-page', '歌单列表分页返回', {
            platform,
            offset,
            limit,
            total: page.total,
            fromCache: result.fromCache,
            stale: result.stale === true,
          });
          return {
            ...page,
            fromCache: result.fromCache,
            stale: result.stale === true,
          };
        },
        { platform, offset, limit },
      ),
  );

  ipcMain.handle(
    'platform:search-songs',
    (_event, platform: string, keyword: string, limit?: number, page?: number) =>
      ipcLog.time(
        'platform.search-songs',
        async () => {
          const { credential, adapter } = await withPlaylistCredential(platform);
          // 限速与风控由平台适配器/同步引擎负责；这里仅约束单次数量与页码
          const capped = Math.min(Math.max(1, Math.floor(limit ?? 30)), 50);
          const pageNum = Math.max(1, Math.floor(Number(page) || 1));
          return adapter.searchSongs(credential, keyword, capped, pageNum);
        },
        { platform, keyword, page },
      ),
  );

  ipcMain.handle(
    'platform:playlist-rename',
    (_event, platform: string, playlistId: string, name: string) =>
      ipcLog.time(
        'platform.playlist-rename',
        async () => {
          if (typeof name !== 'string' || !name.trim()) throw new Error('歌单名不能为空');
          const { credential, adapter } = await withPlaylistCredential(platform);
          await adapter.renamePlaylist(credential, playlistId, name.trim());
          // 就地同步缓存中的歌单名：不清缓存，避免旧名兜底闪回
          playlistCacheStore.updatePlaylistName(platform, playlistId, name.trim());
          ipcLog.info('platform.playlist-rename', '歌单重命名完成', { platform, playlistId });
        },
        { platform, playlistId },
      ),
  );

  ipcMain.handle('platform:playlist-create', (_event, platform: string, name: string) =>
    ipcLog.time(
      'platform.playlist-create',
      async () => {
        if (typeof name !== 'string' || !name.trim()) throw new Error('歌单名不能为空');
        const { credential, adapter } = await withPlaylistCredential(platform);
        const playlistId = await adapter.createPlaylist(credential, name.trim());
        playlistCacheStore.markStalePlaylists(platform);
        ipcLog.info('platform.playlist-create', '歌单创建完成', { platform, playlistId });
        return playlistId;
      },
      { platform },
    ),
  );

  ipcMain.handle('platform:playlist-delete', (_event, platform: string, playlistId: string) =>
    ipcLog.time(
      'platform.playlist-delete',
      async () => {
        const { credential, adapter } = await withPlaylistCredential(platform);
        await adapter.deletePlaylist(credential, playlistId);
        playlistCacheStore.removePlaylist(platform, playlistId);
        playlistCacheStore.markStaleSongs(platform, playlistId);
        ipcLog.info('platform.playlist-delete', '歌单删除完成', { platform, playlistId });
      },
      { platform, playlistId },
    ),
  );

  ipcMain.handle(
    'platform:playlist-remove-songs',
    (_event, platform: string, playlistId: string, songIds: string[]) =>
      ipcLog.time(
        'platform.playlist-remove-songs',
        async () => {
          if (!Array.isArray(songIds)) throw new Error('无效的歌曲列表');
          const { credential, adapter } = await withPlaylistCredential(platform);
          await adapter.removeSongsFromPlaylist(credential, playlistId, songIds);
          playlistCacheStore.markStaleSongs(platform, playlistId);
          playlistCacheStore.markStalePlaylists(platform);
          ipcLog.info('platform.playlist-remove-songs', '移除歌曲完成', {
            platform,
            playlistId,
            count: songIds.length,
          });
        },
        { platform, playlistId, count: Array.isArray(songIds) ? songIds.length : 0 },
      ),
  );

  ipcMain.handle(
    'platform:playlist-add-songs',
    (_event, platform: string, playlistId: string, songIds: string[]) =>
      ipcLog.time(
        'platform.playlist-add-songs',
        async () => {
          if (!Array.isArray(songIds)) throw new Error('无效的歌曲列表');
          const { credential, adapter } = await withPlaylistCredential(platform);
          await adapter.addSongsToPlaylist(credential, playlistId, songIds);
          playlistCacheStore.markStaleSongs(platform, playlistId);
          playlistCacheStore.markStalePlaylists(platform);
          ipcLog.info('platform.playlist-add-songs', '添加歌曲完成', {
            platform,
            playlistId,
            count: songIds.length,
          });
        },
        { platform, playlistId, count: Array.isArray(songIds) ? songIds.length : 0 },
      ),
  );
}
