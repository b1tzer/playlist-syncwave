import { createRequire } from 'node:module';
import type {
  PlatformPlaylist,
  PlatformSong,
  PlatformSongIdentifiers,
} from '@core/models/platform';
import type {
  EncyclopediaCandidate,
  EncyclopediaContent,
  EncyclopediaKind,
  EncyclopediaTrack,
} from '@core/models/encyclopedia';
import type { SongDetailData } from '@core/models/songDetail';
import {
  SearchError,
  SyncAbortedError,
  type ServerImportPollInfo,
  type ServerImportResult,
} from '@core/models/sync';
import type { PlatformModule } from '../meta';
import {
  BasePlatformAdapter,
  type KeepAliveResult,
  type LoginStatusRaw,
  type PlatformEncyclopedia,
  type PlatformSongDetail,
  type QrCheckRaw,
} from '../base';
import {
  artistNames,
  asArray,
  asObject,
  compactIdentifiers,
  pickString,
  toHttps,
  type JsonObject,
} from '../json';
import { normalizeReleaseDate } from '../releaseDate';
import { attachSongUrl, songWebUrl } from '../songUrl';
import { logHttpError } from '@core/logging';

/** NeteaseCloudMusicApi 的模块函数签名（CJS） */
export type NcmApiFn = (query?: Record<string, unknown>) => Promise<unknown>;

export type NcmApi = Record<string, NcmApiFn>;

/**
 * 网易云适配器：基于 NeteaseCloudMusicApi。
 * 仅实现平台差异原语（接口调用与字段映射），
 * 流程骨架（扫码状态机/耗时统计/统一日志）由 BasePlatformAdapter 模板方法提供。
 */
export class NeteaseAdapter extends BasePlatformAdapter {
  readonly platform = 'netease';
  protected readonly platformLabel = '网易云';

  constructor(private readonly api: NcmApi) {
    super();
  }

  /**
   * NCM 接口调用：将 NCM 风格对象异常（{ body: { code, message } }）
   * 转为带真实原因的 Error，避免错误原因被吞成 [object Object]；
   * 失败时记录完整出入参（开发模式，敏感字段脱敏）。
   */
  private async callNcm(fn: NcmApiFn, query?: Record<string, unknown>): Promise<unknown> {
    try {
      return await fn(query);
    } catch (e) {
      const name = this.apiNameOf(fn);
      if (e instanceof Error) {
        logHttpError(this.log, 'http.call', '网易云接口请求失败', e, {
          method: 'ncm',
          url: name,
          requestBody: query,
        });
        throw e;
      }
      const body = asObject(asObject(e).body);
      const code = body.code !== undefined ? Number(body.code) : undefined;
      const message = pickString(body.message, body.msg) ?? '网易云接口请求失败';
      const error = new Error(
        code !== undefined ? `网易云接口错误 code=${code}：${message}` : message,
      );
      logHttpError(this.log, 'http.call', '网易云接口请求失败', error, {
        method: 'ncm',
        url: name,
        requestBody: query,
        responseBody: e,
      });
      throw error;
    }
  }

  /** 反查库函数对应的接口名（仅失败分支调用，用于定位出错接口） */
  private apiNameOf(fn: NcmApiFn): string {
    for (const [name, candidate] of Object.entries(this.api)) {
      if (candidate === fn) return name;
    }
    return fn.name || 'unknown';
  }

  // ==============================
  // 百科原语（歌手/专辑：有登录态时带 cookie，未登录匿名）
  // ==============================

  readonly encyclopedia: PlatformEncyclopedia = {
    search: async (
      kind: EncyclopediaKind,
      name: string,
      credential?: string,
    ): Promise<EncyclopediaCandidate[]> => {
      return this.searchEncyclopedia(kind, name, credential);
    },
    detail: async (
      kind: EncyclopediaKind,
      id: string,
      name?: string,
      credential?: string,
    ): Promise<EncyclopediaContent> => {
      return this.fetchEncyclopediaDetail(kind, id, name, credential);
    },
  };

  private async searchEncyclopedia(
    kind: EncyclopediaKind,
    name: string,
    credential?: string,
  ): Promise<EncyclopediaCandidate[]> {
    const res = asObject(
      await this.callNcm(this.api.cloudsearch!, {
        keywords: name,
        type: kind === 'singer' ? 100 : 10,
        limit: 20,
        offset: 0,
        cookie: credential ?? '',
      }),
    );
    const result = asObject(asObject(res.body).result);
    const rawList = asArray(kind === 'singer' ? result.artists : result.albums);
    return (
      rawList
        .map((raw) => {
          const item = asObject(raw);
          const artist = asObject(item.artist);
          const aliases = asArray(item.alias ?? item.alia)
            .map((a) => pickString(a))
            .filter((a): a is string => a !== undefined && a.length > 0);
          return {
            id: String(item.id),
            name: pickString(item.name) ?? '',
            ...(aliases.length ? { aliases } : {}),
            picUrl: toHttps(pickString(item.picUrl, item.coverImgUrl, item.img1v1Url)),
            // 专辑候选附歌手名，帮助同名专辑消歧
            ...(kind === 'album' && pickString(artist.name)
              ? { singer: pickString(artist.name) }
              : {}),
          };
        })
        // 无 id 或上游记 0（翻唱/改编条目缺 id）的残缺条目无法点选确认，直接过滤
        .filter((c) => c.id !== '' && c.id !== '0')
    );
  }

  private async fetchEncyclopediaDetail(
    kind: EncyclopediaKind,
    id: string,
    _name?: string,
    credential?: string,
  ): Promise<EncyclopediaContent> {
    if (kind === 'singer') return this.fetchSingerSongs(id, credential);
    return this.fetchAlbumTracks(id, credential);
  }

  /** 面板曲目附歌曲页跳转：网易歌曲页用数字 id（mapTrack 的 id 即数字 id） */
  private withSongUrl(song: PlatformSong): EncyclopediaTrack {
    return attachSongUrl(song, (s) => songWebUrl.netease(s.id));
  }

  /** 歌手的歌：artists 模块返回 artist + hotSongs（实测 50 首热门，条目同 track 形） */
  private async fetchSingerSongs(id: string, credential?: string): Promise<EncyclopediaContent> {
    const res = asObject(await this.callNcm(this.api.artists!, { id, cookie: credential ?? '' }));
    const body = asObject(res.body);
    const artist = asObject(body.artist);
    const songs = asArray(body.hotSongs).map((t) => this.withSongUrl(mapTrack(t)));
    return {
      kind: 'singer',
      id,
      name: pickString(artist.name) ?? '',
      songs,
      imageUrl: toHttps(pickString(artist.cover, artist.picUrl, artist.img1v1Url)),
      source: 'netease',
      sourceUrl: `https://music.163.com/#/artist?id=${encodeURIComponent(id)}`,
    };
  }

  /** 专辑曲目：album 模块返回专辑信息 + songs 曲目清单 + publishTime（实测） */
  private async fetchAlbumTracks(id: string, credential?: string): Promise<EncyclopediaContent> {
    const res = asObject(await this.callNcm(this.api.album!, { id, cookie: credential ?? '' }));
    const body = asObject(res.body);
    const album = asObject(body.album);
    const songs = asArray(body.songs).map((t) => this.withSongUrl(mapTrack(t)));
    return {
      kind: 'album',
      id,
      name: pickString(album.name) ?? '',
      releaseDate: normalizeReleaseDate(pickString(album.publishTime)),
      songs,
      imageUrl: toHttps(pickString(album.picUrl, album.blurPicUrl)),
      source: 'netease',
      sourceUrl: `https://music.163.com/#/album?id=${encodeURIComponent(id)}`,
    };
  }

  // ==============================
  // 歌曲详情补充（歌词 + 发行时间；有登录态时带 cookie）
  // ==============================

  readonly songDetail: PlatformSongDetail = {
    detail: (songId, identifiers, meta, credential): Promise<SongDetailData> => {
      return this.fetchSongDetail(songId, identifiers, meta, credential);
    },
  };

  private async fetchSongDetail(
    songId: string,
    identifiers: PlatformSongIdentifiers,
    _meta?: { title?: string; artist?: string },
    credential?: string,
  ): Promise<SongDetailData> {
    const id = Number(songId);
    const cookie = credential ?? '';
    const [lyricRes, detailRes] = await Promise.all([
      this.callNcm(this.api.lyric!, { id, cookie }).catch(() => null),
      this.callNcm(this.api.song_detail!, { ids: String(id), cookie }).catch(() => null),
    ]);
    const song = asObject(asArray(asObject(asObject(detailRes).body).songs)[0]);
    // 发行时间优先歌曲自身 publishTime（毫秒时间戳），缺失时回退专辑详情
    let releaseDate = normalizeReleaseDate(pickString(song.publishTime));
    if (!releaseDate) {
      const albumId = pickString(asObject(song.al).id, identifiers.albumId);
      if (albumId) {
        const albumRes = asObject(
          await this.callNcm(this.api.album!, { id: Number(albumId), cookie }).catch(() => null),
        );
        releaseDate = normalizeReleaseDate(
          pickString(asObject(asObject(albumRes.body).album).publishTime),
        );
      }
    }
    // 实测：lyric 模块返回 { status, body, cookie }，歌词在 body.lrc.lyric
    const lyrics = lyricRes
      ? pickString(asObject(asObject(asObject(lyricRes).body).lrc).lyric)
      : undefined;
    return {
      lyrics,
      releaseDate,
      webUrl: songWebUrl.netease(songId),
    };
  }

  // --- 读原语 ---

  protected async qrCreateKey(_channel?: string): Promise<string> {
    const keyRes = asObject(await this.callNcm(this.api.login_qr_key!));
    const key = pickString(asObject(asObject(keyRes.body).data).unikey);
    if (!key) throw new Error('网易云：获取二维码 key 失败');
    return key;
  }

  protected async qrBuildImage(key: string): Promise<string | undefined> {
    const qrRes = asObject(await this.callNcm(this.api.login_qr_create!, { key, qrimg: true }));
    return pickString(asObject(asObject(qrRes.body).data).qrimg);
  }

  protected async qrCheckStatus(key: string): Promise<QrCheckRaw> {
    const res = asObject(await this.callNcm(this.api.login_qr_check!, { key }));
    const body = asObject(res.body);
    return {
      code: body.code as number | undefined,
      cookie: pickString(body.cookie),
    };
  }

  protected async fetchLoginStatus(cookie: string): Promise<LoginStatusRaw> {
    const res = asObject(await this.callNcm(this.api.login_status!, { cookie }));
    const data = asObject(asObject(res.body).data);
    const profile = asObject(data.profile);
    const account = asObject(data.account);
    return {
      userId: pickString(account.id, profile.userId),
      nickname: pickString(profile.nickname),
    };
  }

  protected async doKeepAlive(cookie: string): Promise<KeepAliveResult> {
    // 优先走 login_refresh 续期；扫码登录无 refresh token 时接口报错，回退为登录态校验
    try {
      const res = asObject(await this.callNcm(this.api.login_refresh!, { cookie }));
      const refreshed = pickString(asObject(res.body).cookie);
      if (refreshed) return { alive: true, cookie: refreshed };
    } catch (e) {
      this.log.debug('keepalive.check', 'token 刷新不可用，回退为登录态校验', {
        message: e instanceof Error ? e.message : String(e),
      });
    }
    const raw = await this.fetchLoginStatus(cookie);
    return { alive: Boolean(raw.userId) };
  }

  protected async fetchPlaylists(cookie: string, userId: string): Promise<PlatformPlaylist[]> {
    const raw: JsonObject[] = [];
    const pageSize = 100;
    // 接口默认 limit=30：必须显式分页拉取，否则超过 30 个歌单会被截断。
    // 防御上限 50 页（5000 个歌单），避免接口异常时无限循环。
    for (let page = 0; page < 50; page++) {
      const res = asObject(
        await this.callNcm(this.api.user_playlist!, {
          uid: userId,
          cookie,
          limit: pageSize,
          offset: page * pageSize,
        }),
      );
      const body = asObject(res.body);
      const list = asArray(body.playlist);
      raw.push(...list.map((p) => asObject(p)));
      // more 兼容布尔/数字两种上游语义（与 QQ 侧一致）：非显式 true 即视为没有更多，
      // 避免上游返回 0/"false"/缺字段且恰好满页时拉到 50 页上限
      const more = body.more === true || Number(body.more) === 1;
      if (!more || list.length < pageSize) break;
    }
    return (
      raw
        .map((p) => asObject(p))
        // 过滤收藏类特殊歌单：specialType=5 是「我喜欢的音乐」收藏夹；
        // subscribed=true 为收藏的他人歌单，与自建/系统歌单规则一致（仅显示自有歌单）
        .filter((item) => Number(item.specialType ?? 0) === 0 && item.subscribed !== true)
        .map((item) => {
          const id = String(item.id);
          return {
            id,
            name: pickString(item.name) ?? '未命名歌单',
            songCount: Number(item.trackCount ?? item.track_count ?? 0),
            coverUrl: toHttps(pickString(item.coverImgUrl)),
            webUrl: `https://music.163.com/#/playlist?id=${id}`,
            appUrl: `orpheus://playlist/${id}`,
            ownerId: pickString(asObject(item.creator).userId, item.userId),
          };
        })
    );
  }

  protected async fetchPlaylistSongs(cookie: string, playlistId: string): Promise<PlatformSong[]> {
    const res = asObject(await this.callNcm(this.api.playlist_detail!, { id: playlistId, cookie }));
    const tracks = asObject(asObject(res.body).playlist).tracks;
    return asArray(tracks).map(mapTrack);
  }

  protected async doSearch(
    cookie: string,
    keyword: string,
    limit: number,
    page = 1,
  ): Promise<PlatformSong[]> {
    // 新版搜索接口（/api/cloudsearch/pc）：旧 search 接口（/api/search/get）易被风控
    let res: JsonObject;
    try {
      res = asObject(
        await this.api.cloudsearch!({
          keywords: keyword,
          type: 1,
          limit,
          offset: (page - 1) * limit,
          cookie,
        }),
      );
    } catch (e) {
      // NCM 风格错误：{ status, body: { code, message } }
      const obj = asObject(e);
      const body = asObject(obj.body);
      const message = pickString(body.message, body.msg) ?? '搜索请求失败';
      const code = body.code !== undefined ? Number(body.code) : undefined;
      // 405 操作频繁、5xx 网络错误可重试
      const retryable = code === 405 || code === undefined || code >= 500;
      this.log.warn('search.songs', '搜索请求失败', { keyword, code, retryable, message });
      // 限流源头友好化：message 直接可展示；非限流错误保持原始文案（技术细节由日志记录）
      const friendly =
        code === 405 ? '网易云音乐：操作太频繁，请稍后重试' : message;
      throw new SearchError(friendly, retryable, code === 405);
    }
    const songs = asObject(asObject(res.body).result).songs;
    return asArray(songs).map(mapTrack);
  }

  // --- 写原语 ---

  protected async doCreatePlaylist(cookie: string, name: string): Promise<string> {
    const res = asObject(
      await this.callNcm(this.api.playlist_create!, {
        name: truncatePlaylistName(name),
        privacy: '0',
        cookie,
      }),
    );
    const playlist = asObject(asObject(res.body).playlist);
    return pickString(playlist.id, asObject(res.body).id) ?? '';
  }

  protected async doAddSongs(cookie: string, playlistId: string, songIds: string[]): Promise<void> {
    await this.updateTracks(cookie, playlistId, 'add', songIds, '添加歌曲');
  }

  protected async doRenamePlaylist(
    cookie: string,
    playlistId: string,
    name: string,
  ): Promise<void> {
    const res = asObject(
      await this.callNcm(this.api.playlist_name_update!, {
        id: playlistId,
        name: truncatePlaylistName(name),
        cookie,
      }),
    );
    assertOk(asObject(res.body), '重命名歌单');
  }

  protected async doDeletePlaylist(cookie: string, playlistId: string): Promise<void> {
    const res = asObject(await this.callNcm(this.api.playlist_delete!, { id: playlistId, cookie }));
    assertOk(asObject(res.body), '删除歌单');
  }

  protected async doRemoveSongs(
    cookie: string,
    playlistId: string,
    songIds: string[],
  ): Promise<void> {
    await this.updateTracks(cookie, playlistId, 'del', songIds, '移除歌曲');
  }

  // --- 服务端导入（网易云官方导入接口：元数据建任务 → 轮询状态）---

  /**
   * 服务端导入：歌单元数据直投网易云服务端匹配建单，绕过本地逐首搜索与 405 风控。
   * 异步任务模型：建任务拿 taskId → 轮询状态（默认 2s 间隔、120s 超时）→ 成功后改名回读。
   * 真机实测结论（2026-12-10）：状态响应为 data.tasks[0]（status:"COMPLETE"、
   * playlistId、succCount、taskProcess），约 1 秒完成，歌单原子建成（首次查到时歌曲已全在），
   * 服务端 local 模式忽略传入的歌单名、默认命名为“{昵称}的本地音乐歌单”，故成功后需改名。
   * 轮询解析全部防御性进行——未知字段不 crash，无法识别的状态继续轮询直至超时；
   * 超时/失败时抛中文错误，调用方回落本地匹配。建任务成功但回读/改名失败时不抛错
   * （歌单已建成），只返回 playlistId 与可解析的数量、改名结果。
   * 单次状态查询瞬时失败（如 socket hang up / 502）只记日志继续轮询，
   * 连续失败 5 次才抛错（实测抖动约占三分之一请求）。
   */
  async importPlaylistFromMetadata(
    cookie: string,
    playlistName: string,
    songs: Array<{ name: string; artist?: string; album?: string }>,
    options: {
      pollIntervalMs?: number;
      timeoutMs?: number;
      shouldAbort?: () => boolean;
      /** 轮询进度回调：建任务后与每次查到状态后触发（只报已等待时间与上游原样文本） */
      onPoll?: (info: ServerImportPollInfo) => void;
    } = {},
  ): Promise<ServerImportResult> {
    const pollIntervalMs = options.pollIntervalMs ?? 2000;
    const timeoutMs = options.timeoutMs ?? 120_000;
    const startedAt = Date.now();
    const createRes = asObject(
      await this.callNcm(this.api.playlist_import_name_task_create!, {
        local: JSON.stringify(
          songs.map((s) => ({
            name: s.name,
            ...(s.artist !== undefined ? { artist: s.artist } : {}),
            ...(s.album !== undefined ? { album: s.album } : {}),
          })),
        ),
        cookie,
      }),
    );
    const createBody = asObject(createRes.body);
    // 建任务响应可能直接带新建歌单 id（同步完成）：直接走回读，不再轮询
    const directPlaylistId = extractImportPlaylistId(createBody);
    const taskId = extractImportTaskId(createBody);
    if (directPlaylistId !== undefined) {
      this.log.info('import.task-done', '服务端导入建任务直接返回歌单 id', {
        playlistName,
        playlistId: directPlaylistId,
        count: songs.length,
      });
      const renamed = await this.renameImportedPlaylist(cookie, directPlaylistId, playlistName);
      return {
        playlistId: directPlaylistId,
        songs: await this.readBackImportedSongs(cookie, directPlaylistId),
        renamed,
      };
    }
    if (!taskId) {
      this.log.warn('import.create-no-task', '服务端导入建任务未返回 taskId', {
        playlistName,
        count: songs.length,
      });
      throw new Error(
        '网易云：服务端导入失败（未拿到导入任务 id），请重试或关闭服务端导入走本地匹配',
      );
    }
    this.log.info('import.task-created', '服务端导入任务已创建', {
      playlistName,
      taskId,
      count: songs.length,
    });

    // 轮询任务状态直至终态或超时；单次查询瞬时失败只记日志继续，连续失败才抛错
    let consecutiveFailures = 0;
    for (;;) {
      if (options.shouldAbort?.()) {
        throw new SyncAbortedError({
          items: [],
          failed: [],
          total: songs.length,
          matched: 0,
          added: 0,
        });
      }
      let statusBody: JsonObject;
      try {
        const statusRes = asObject(
          await this.callNcm(this.api.playlist_import_task_status!, { id: taskId, cookie }),
        );
        statusBody = asObject(statusRes.body);
        consecutiveFailures = 0;
      } catch (e) {
        consecutiveFailures += 1;
        const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);
        this.log.warn('import.task-poll-error', '服务端导入状态查询失败，继续轮询', {
          taskId,
          consecutiveFailures,
          elapsedSeconds,
          message: e instanceof Error ? e.message : String(e),
        });
        options.onPoll?.({ elapsedMs: Date.now() - startedAt });
        if (Date.now() - startedAt >= timeoutMs) {
          throw new Error(
            `网易云：服务端导入超时（${Math.round(timeoutMs / 1000)}s 未完成），请重试或关闭服务端导入走本地匹配`,
          );
        }
        if (consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
          throw new Error(
            `网易云：服务端导入状态查询连续失败 ${MAX_CONSECUTIVE_POLL_FAILURES} 次（网络不稳定），请重试或关闭服务端导入走本地匹配`,
          );
        }
        await sleep(pollIntervalMs);
        continue;
      }
      const parsed = parseImportTaskStatus(statusBody, taskId);
      const elapsedMs = Date.now() - startedAt;
      options.onPoll?.({
        elapsedMs,
        taskProcess: parsed.taskProcess,
        status: parsed.status,
      });
      if (parsed.outcome === 'success') {
        const playlistId = parsed.playlistId;
        if (!playlistId) {
          throw new Error(
            '网易云：服务端导入已完成，但未返回新建歌单 id，请在网易云客户端核对后重试',
          );
        }
        this.log.info('import.task-done', '服务端导入任务完成', {
          playlistName,
          playlistId,
          matchedCount: parsed.matchedCount,
          unmatchedCount: parsed.unmatchedCount,
          taskProcess: parsed.taskProcess,
        });
        const renamed = await this.renameImportedPlaylist(cookie, playlistId, playlistName);
        const imported = await this.readBackImportedSongs(cookie, playlistId);
        return {
          playlistId,
          ...(parsed.matchedCount !== undefined ? { matchedCount: parsed.matchedCount } : {}),
          ...(parsed.unmatchedCount !== undefined
            ? { unmatchedCount: parsed.unmatchedCount }
            : {}),
          ...(imported !== undefined ? { songs: imported } : {}),
          renamed,
        };
      }
      if (parsed.outcome === 'failed') {
        throw new Error(
          `网易云：服务端导入失败${parsed.message ? `（${parsed.message}）` : ''}，请重试或关闭服务端导入走本地匹配`,
        );
      }
      // 未终态：继续轮询；超时按失败处理，调用方回落本地匹配
      if (Date.now() - startedAt >= timeoutMs) {
        this.log.warn('import.task-timeout', '服务端导入轮询超时', {
          playlistName,
          taskId,
          timeoutMs,
        });
        throw new Error(
          `网易云：服务端导入超时（${Math.round(timeoutMs / 1000)}s 未完成），请重试或关闭服务端导入走本地匹配`,
        );
      }
      this.log.debug('import.task-polling', '服务端导入任务进行中', {
        taskId,
        status: parsed.status,
        taskProcess: parsed.taskProcess,
        elapsedSeconds: Math.round(elapsedMs / 1000),
      });
      await sleep(pollIntervalMs);
    }
  }

  /**
   * 服务端导入成功后把歌单改成用户要的名字（best-effort）：
   * 服务端 local 模式忽略传入的歌单名、默认命名为“{昵称}的本地音乐歌单”，
   * 改名失败只记 warn、不让整个任务失败，调用方据 renamed 在报告里注明。
   * 改名接口幂等，瞬时网络抖动时重试 3 次（真机实测：单次调用可能撞上突发断开）。
   */
  private async renameImportedPlaylist(
    cookie: string,
    playlistId: string,
    playlistName: string,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.doRenamePlaylist(cookie, playlistId, playlistName);
        this.log.info('import.renamed', '服务端导入后已改名', { playlistId, playlistName });
        return true;
      } catch (e) {
        this.log.warn('import.rename-failed', '服务端导入后改名失败，保留服务端默认名', {
          playlistId,
          playlistName,
          attempt: attempt + 1,
          message: e instanceof Error ? e.message : String(e),
        });
        if (attempt < 2) await sleep(2000);
      }
    }
    return false;
  }

  /** 服务端导入成功后回读歌单歌曲（供调用方逐首对账）：读不到返回 undefined，不抛错 */
  private async readBackImportedSongs(
    cookie: string,
    playlistId: string,
  ): Promise<PlatformSong[] | undefined> {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await this.fetchPlaylistSongs(cookie, playlistId);
      } catch (e) {
        this.log.warn('import.read-back-failed', '服务端导入后回读歌单失败', {
          playlistId,
          attempt: attempt + 1,
          message: e instanceof Error ? e.message : String(e),
        });
        if (attempt < 4) await sleep(2000);
      }
    }
    return undefined;
  }

  /** 批量增删歌曲共用接口（新版批量操作，老接口易被风控） */
  private async updateTracks(
    cookie: string,
    playlistId: string,
    op: 'add' | 'del',
    songIds: string[],
    label: string,
  ): Promise<void> {
    const res = asObject(
      await this.callNcm(this.api.playlist_tracks!, {
        op,
        pid: playlistId,
        tracks: songIds.join(','),
        cookie,
      }),
    );
    assertOk(
      asObject(res.body),
      label,
      pickString(asObject(res.body).message, asObject(res.body).msg) ?? '',
    );
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 服务端导入轮询：单次状态查询瞬时失败的连续容忍次数（超过即抛错走回落） */
const MAX_CONSECUTIVE_POLL_FAILURES = 5;

/** 响应体中取首个指定键的非空字符串/数字值 */
function pickFieldValue(obj: JsonObject, keys: string[]): unknown {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.length > 0) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/** 导入响应可能嵌套的层级：body / body.data / body.result / body.data.result */
function nestedBodies(body: JsonObject): JsonObject[] {
  const data = asObject(body.data);
  return [body, data, asObject(body.result), asObject(data.result)];
}

/** 导入建任务响应中找 taskId：taskId/taskID/taskid/id 均可（建任务产物即任务） */
function extractImportTaskId(body: JsonObject): string | undefined {
  for (const obj of nestedBodies(body)) {
    const value = pickFieldValue(obj, ['taskId', 'taskID', 'taskid', 'id']);
    if (value !== undefined) return String(value);
  }
  return undefined;
}

/**
 * 响应体中找新建歌单 id：只认 playlistId 系键名，绝不把通用 id 当歌单 id
 *（建任务响应里的 id 是任务 id，误认会导致回读一个不存在的歌单）。
 */
function extractImportPlaylistId(body: JsonObject): string | undefined {
  for (const obj of nestedBodies(body)) {
    const value = pickFieldValue(obj, ['playlistId', 'playlist_id', 'playlistID']);
    if (value === undefined || value === null) continue;
    const id = String(value).trim();
    // 进行中的任务会带 playlistId: 0 占位，不是真正的歌单 id，不得据此判成功
    if (id !== '' && id !== '0') return id;
  }
  return undefined;
}

/** 任务对象里找歌单 id：通用 id 只有与 taskId 不同时才可能是歌单 id */
function extractTaskObjectPlaylistId(task: JsonObject, taskId: string): string | undefined {
  const id = pickFieldValue(task, ['id']);
  if (id !== undefined && String(id) !== taskId) return String(id);
  return undefined;
}

/** 响应体中找数值型计数字段（布尔值不算数） */
function pickImportCount(obj: JsonObject, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * 任务状态响应中找任务对象：data 可能是对象或数组，result 也可能包一层；
 * 真机结构为 data.tasks[0]（asArray 对对象返回 []，必须显式钻进 tasks 数组）。
 */
function findImportTaskObject(body: JsonObject): JsonObject | undefined {
  const dataArray = asArray(body.data);
  const data = asObject(body.data);
  const candidates: unknown[] = [
    ...dataArray,
    ...asArray(data.tasks),
    ...asArray(asObject(body.result).tasks),
    ...asArray(body.tasks),
    data,
    asObject(body.result),
    asObject(data.result),
    body,
  ];
  const keys = [
    'status',
    'state',
    'taskStatus',
    'finished',
    'playlistId',
    'playlist_id',
    'success',
  ];
  for (const candidate of candidates) {
    const obj = asObject(candidate);
    if (keys.some((k) => obj[k] !== undefined)) return obj;
  }
  return undefined;
}

interface ParsedImportStatus {
  outcome: 'success' | 'failed' | 'pending';
  playlistId?: string;
  matchedCount?: number;
  unmatchedCount?: number;
  message?: string;
  /** 上游原样状态词（大写，如 COMPLETE / PROCESSING） */
  status?: string;
  /** 上游原样进度文本（如 data.taskProcess “1个歌单导入成功！”） */
  taskProcess?: string;
}

/**
 * 导入任务状态防御性解析：只认明确的终态信号——
 * 成功：成功类状态词（含真机实测的 COMPLETE）/ finished=true / 已出现新建歌单 id；
 * 失败：失败类状态词 / success=false；其余一律 pending，继续轮询。
 * 进行中状态（IMPORTING 等）一律 pending，哪怕带了歌单 id 占位；
 * playlistId 为 0 是占位（任务进行中时服务端返回），不算新建歌单 id。
 * 数量只取数值型字段，解析不到就不返回，调用方不得编造。
 * taskProcess 可能在 body.data 层（如 data.taskProcess），与任务对象同级取。
 */
function parseImportTaskStatus(body: JsonObject, taskId: string): ParsedImportStatus {
  const task = findImportTaskObject(body) ?? body;
  const statusValue = pickFieldValue(task, ['status', 'state', 'taskStatus']);
  const status = typeof statusValue === 'string' ? statusValue.toUpperCase() : undefined;
  const message = pickString(task.msg, task.message, task.info);
  const taskProcess = pickString(
    asObject(body.data).taskProcess,
    task.taskProcess,
    body.taskProcess,
  );
  const matchedCount = pickImportCount(task, [
    'matchedCount',
    'matched',
    'successCount',
    'success',
    'matchCount',
    'succCount',
    'matchedNum',
  ]);
  const unmatchedCount = pickImportCount(task, [
    'unmatchedCount',
    'unmatched',
    'failCount',
    'failed',
    'failedCount',
    'missCount',
    'missed',
    'missedNum',
  ]);
  const playlistId =
    extractImportPlaylistId(task) ?? extractTaskObjectPlaylistId(task, taskId);
  if (status === 'FAILED' || status === 'FAIL' || status === 'ERROR' || task.success === false) {
    return { outcome: 'failed', message, status, taskProcess };
  }
  // 明确的进行中状态：继续轮询，哪怕响应里带了歌单 id（IMPORTING 时为占位 0，
  // 极少数情况下也可能带真实 id——歌单尚未建完，不得据此提前判成功）。
  if (
    status === 'IMPORTING' ||
    status === 'PROCESSING' ||
    status === 'PENDING' ||
    status === 'RUNNING' ||
    status === 'WAITING' ||
    status === 'IN_PROGRESS' ||
    status === 'QUEUED'
  ) {
    return { outcome: 'pending', message, status, taskProcess };
  }
  if (
    status === 'SUCCESS' ||
    status === 'FINISHED' ||
    status === 'COMPLETED' ||
    status === 'COMPLETE' ||
    status === 'DONE' ||
    task.finished === true ||
    playlistId !== undefined
  ) {
    return { outcome: 'success', playlistId, matchedCount, unmatchedCount, message, status, taskProcess };
  }
  return { outcome: 'pending', message, status, taskProcess };
}

/**
 * 网易云歌单名上限 40 字数（ASCII 计 1，全角/CJK 计 2；超限建单/改名返回
 * 400“标题字数异常，请修改”——真机实测：40 字 ASCII 与 20 字中文可过，41 字 ASCII 与
 * 21 字中文被拒）。建单/改名前先截到上限，宁可名字稍短也不让整单失败。
 */
const PLAYLIST_NAME_MAX_UNITS = 40;

function playlistNameUnits(name: string): number {
  let units = 0;
  for (const ch of name) {
    units += (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
  }
  return units;
}

function truncatePlaylistName(name: string): string {
  if (playlistNameUnits(name) <= PLAYLIST_NAME_MAX_UNITS) return name;
  let units = 0;
  let out = '';
  for (const ch of name) {
    const w = (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
    if (units + w > PLAYLIST_NAME_MAX_UNITS) break;
    units += w;
    out += ch;
  }
  return out;
}

/** 写操作响应校验：code 非 200 抛出带原因的平台错误 */
function assertOk(body: JsonObject, action: string, message?: string): void {
  if (body.code !== undefined && Number(body.code) !== 200) {
    const suffix = message !== undefined ? `：${message}` : '';
    throw new Error(`网易云：${action}失败 code=${String(body.code)}${suffix}`);
  }
}

function mapTrack(t: unknown): PlatformSong {
  const item = asObject(t);
  const album = asObject(item.al ?? item.album);
  const originSong = asObject(item.originSongSimpleData);
  const aliases = asArray(item.alia)
    .map((a) => pickString(a))
    .filter((a): a is string => a !== undefined);
  const singerIds = asArray(item.ar ?? item.artists)
    .map((a) => pickString(asObject(a).id))
    // 上游翻唱/改编条目的歌手 id 常为 0（数字 0 经 pickString 转成 "0"），
    // 直达 artists 接口必 404：过滤掉，点击时回退名字搜索
    .filter((id): id is string => id !== undefined && id !== '0');
  const identifiers = {
    albumId: pickString(album.id),
    ...(singerIds.length ? { singerIds } : {}),
    originSongId: pickString(originSong.songId),
    aliases,
  };
  return {
    id: String(item.id),
    title: pickString(item.name, item.title) ?? '未知歌曲',
    artist: artistNames(asArray(item.ar ?? item.artists)),
    album: pickString(album.name),
    coverUrl: toHttps(pickString(album.picUrl)),
    durationMs: typeof item.dt === 'number' ? item.dt : undefined,
    genre: pickString(item.genre),
    identifiers: compactIdentifiers(identifiers),
  };
}

/** 网易云音乐平台插件模块 */
const neteaseModule: PlatformModule = {
  meta: {
    id: 'netease',
    name: '网易云音乐',
    icon: 'graphic_eq',
    capabilities: { read: true, write: true, encyclopedia: true },
  },
  createAdapter: () => {
    // 重依赖懒加载：测试环境 import 本模块不会触发 require
    const ncm = createRequire(import.meta.url)('NeteaseCloudMusicApi') as NcmApi;
    return new NeteaseAdapter(ncm);
  },
};

export default neteaseModule;
