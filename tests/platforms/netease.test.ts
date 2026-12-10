import { afterEach, describe, it, expect, vi } from 'vitest';
import { setDefaultTransports, type LogEntry, type LogTransport } from '@core/logging';
import { NeteaseAdapter, type NcmApi } from '../../src/platforms/netease';

/** 收集日志的内存传输 */
class MemoryTransport implements LogTransport {
  readonly name = 'memory';
  entries: LogEntry[] = [];
  write(entry: LogEntry): void {
    this.entries.push(entry);
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
  setDefaultTransports([]);
});

function makeApi(overrides: Partial<NcmApi> = {}): NcmApi {
  return {
    login_qr_key: async () => ({ body: { data: { unikey: 'key-1' } } }),
    login_qr_create: async () => ({
      body: { data: { qrimg: 'data:image/png;base64,AAAA' } },
    }),
    login_qr_check: async () => ({ body: { code: 801 } }),
    login_status: async () => ({
      body: { data: { account: { id: 12345 }, profile: { nickname: '测试' } } },
    }),
    user_playlist: async () => ({ body: { playlist: [] } }),
    playlist_detail: async () => ({ body: { playlist: { tracks: [] } } }),
    cloudsearch: async () => ({ body: { result: { songs: [] } } }),
    playlist_create: async () => ({ body: { playlist: { id: 1 } } }),
    playlist_tracks: async () => ({ body: { code: 200 } }),
    ...overrides,
  };
}

describe('NeteaseAdapter — 映射契约', () => {
  it('二维码登录：key 与图片正确映射', async () => {
    const adapter = new NeteaseAdapter(makeApi());
    const ticket = await adapter.createQrLogin();
    expect(ticket).toEqual({ key: 'key-1', qrBase64: 'data:image/png;base64,AAAA' });
  });

  it('二维码轮询：801→waiting、802→scanned、800→expired、803→success+cookie', async () => {
    for (const [code, status] of [
      [801, 'waiting'],
      [802, 'scanned'],
      [800, 'expired'],
    ] as const) {
      const api = makeApi({ login_qr_check: async () => ({ body: { code } }) });
      expect(await new NeteaseAdapter(api).checkQrLogin('key-1')).toEqual({ status });
    }
    const api = makeApi({
      login_qr_check: async () => ({ body: { code: 803, cookie: 'MUSIC_U=abc' } }),
    });
    expect(await new NeteaseAdapter(api).checkQrLogin('key-1')).toEqual({
      status: 'success',
      cookie: 'MUSIC_U=abc',
    });
  });

  it('账号信息映射；无 userId 返回 null', async () => {
    const ok = await new NeteaseAdapter(makeApi()).getLoginStatus('MUSIC_U=abc');
    expect(ok).toEqual({ platform: 'netease', userId: '12345', nickname: '测试' });

    const none = await new NeteaseAdapter(
      makeApi({ login_status: async () => ({ body: { data: {} } }) }),
    ).getLoginStatus('bad');
    expect(none).toBeNull();
  });

  it('歌单列表映射：id/name/songCount；http 封面强制升级 https', async () => {
    const api = makeApi({
      user_playlist: async () => ({
        body: {
          playlist: [
            {
              id: 1,
              name: '我的收藏',
              trackCount: 42,
              coverImgUrl: 'http://p1.music.126.net/a.jpg',
            },
          ],
        },
      }),
    });
    const list = await new NeteaseAdapter(api).getUserPlaylists('c', '1');
    expect(list).toEqual([
      {
        id: '1',
        name: '我的收藏',
        songCount: 42,
        coverUrl: 'https://p1.music.126.net/a.jpg',
        webUrl: 'https://music.163.com/#/playlist?id=1',
        appUrl: 'orpheus://playlist/1',
      },
    ]);
  });

  it('歌单列表：过滤「我喜欢的音乐」（specialType=5）', async () => {
    const api = makeApi({
      user_playlist: async () => ({
        body: {
          playlist: [
            { id: 1, name: '普通歌单', trackCount: 10, specialType: 0 },
            { id: 5, name: '我喜欢的音乐', trackCount: 99, specialType: 5 },
          ],
        },
      }),
    });
    const list = await new NeteaseAdapter(api).getUserPlaylists('c', '1');
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('1');
  });

  it('歌单列表：过滤收藏的他人歌单（subscribed=true）', async () => {
    const api = makeApi({
      user_playlist: async () => ({
        body: {
          playlist: [
            { id: 1, name: '我的歌单', trackCount: 10, subscribed: false },
            { id: 2, name: '别人的歌单', trackCount: 99, subscribed: true },
            // 老协议版本无 subscribed 字段：默认保留（视为自有）
            { id: 3, name: '无字段歌单', trackCount: 1 },
          ],
        },
      }),
    });
    const list = await new NeteaseAdapter(api).getUserPlaylists('c', '1');
    expect(list.map((p) => p.id)).toEqual(['1', '3']);
  });

  it('接口失败落 error 日志：开发模式含出入参，cookie 脱敏', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const memory = new MemoryTransport();
    setDefaultTransports([memory]);

    const api = makeApi({
      login_status: async () => {
        throw { status: 502, body: { code: 502, message: '服务不可用' } };
      },
    });
    await expect(new NeteaseAdapter(api).getLoginStatus('MUSIC_U=secret')).rejects.toThrow();

    const entry = memory.entries.find((e) => e.event === 'http.call' && e.level === 'error');
    expect(entry).toBeDefined();
    expect(entry!.module).toBe('platform.netease');
    expect(entry!.context).toMatchObject({ method: 'ncm', url: 'login_status' });

    const requestBody = JSON.parse(entry!.context!.requestBody as string) as Record<
      string,
      unknown
    >;
    expect(requestBody.cookie).not.toContain('MUSIC_U=secret');

    const responseBody = JSON.parse(entry!.context!.responseBody as string) as Record<
      string,
      unknown
    >;
    expect((responseBody.body as Record<string, unknown>).code).toBe(502);
  });

  it('搜索风控（405）→ 抛可重试且带限流标记的 SearchError', async () => {
    const api = makeApi({
      cloudsearch: async () => {
        const e = { status: 405, body: { code: 405, message: '操作频繁，请稍候再试' } };
        throw e;
      },
    });
    await expect(new NeteaseAdapter(api).searchSongs('c', '晴天')).rejects.toMatchObject({
      message: '网易云音乐：操作太频繁，请稍后重试',
      retryable: true,
      rateLimited: true,
    });
  });

  it('歌单歌曲映射：歌手 id 为 0 的上游脏数据不进入 singerIds（点击回退名字搜索）', async () => {
    const api = makeApi({
      playlist_detail: async () => ({
        body: {
          playlist: {
            tracks: [
              {
                id: 8,
                name: '晴天 (原唱 周杰伦)',
                ar: [{ id: 0, name: 'RyaVocal' }],
                al: { name: 'Cover' },
                dt: 240000,
              },
            ],
          },
        },
      }),
    });
    const songs = await new NeteaseAdapter(api).getPlaylistSongs('c', '1');
    expect(songs[0].artist).toBe('RyaVocal');
    expect(songs[0].identifiers?.singerIds).toBeUndefined();
    expect(songs[0].identifiers).toBeUndefined();
  });

  it('歌单歌曲映射：多歌手拼接、时长毫秒', async () => {
    const api = makeApi({
      playlist_detail: async () => ({
        body: {
          playlist: {
            tracks: [
              {
                id: 7,
                name: '千里之外',
                ar: [{ name: '周杰伦' }, { name: '费玉清' }],
                al: { name: '依然范特西' },
                dt: 269000,
              },
            ],
          },
        },
      }),
    });
    const songs = await new NeteaseAdapter(api).getPlaylistSongs('c', '1');
    expect(songs).toEqual([
      {
        id: '7',
        title: '千里之外',
        artist: '周杰伦 / 费玉清',
        album: '依然范特西',
        durationMs: 269000,
      },
    ]);
  });

  it('歌单歌曲映射：专辑 id、原曲 id、别名填入 identifiers', async () => {
    const api = makeApi({
      playlist_detail: async () => ({
        body: {
          playlist: {
            tracks: [
              {
                id: 7,
                name: '晴天',
                ar: [{ id: 6452, name: '周杰伦' }],
                al: { id: 14415, name: '叶惠美', picUrl: 'http://p1.music.126.net/x.jpg' },
                dt: 269000,
                originSongSimpleData: { songId: 12345 },
                alia: ['晴天（Live）'],
              },
            ],
          },
        },
      }),
    });
    const songs = await new NeteaseAdapter(api).getPlaylistSongs('c', '1');
    expect(songs[0].identifiers).toEqual({
      albumId: '14415',
      singerIds: ['6452'],
      originSongId: '12345',
      aliases: ['晴天（Live）'],
    });
  });

  it('搜索映射与 limit/offset 透传（offset 按页码换算）', async () => {
    const fn = vi.fn(async () => ({ body: { result: { songs: [] } } }));
    const adapter = new NeteaseAdapter(makeApi({ cloudsearch: fn }));
    await adapter.searchSongs('c', '晴天', 10);
    expect(fn).toHaveBeenCalledWith({
      keywords: '晴天',
      type: 1,
      limit: 10,
      offset: 0,
      cookie: 'c',
    });
    await adapter.searchSongs('c', '晴天', 10, 3);
    expect(fn).toHaveBeenLastCalledWith({
      keywords: '晴天',
      type: 1,
      limit: 10,
      offset: 20,
      cookie: 'c',
    });
  });

  it('搜索映射：提取专辑与封面 URL', async () => {
    const api = makeApi({
      cloudsearch: async () => ({
        body: {
          result: {
            songs: [
              {
                id: 3,
                name: 'Golden',
                ar: [{ name: 'Cory Wong' }],
                al: { name: 'Wong Notes', picUrl: 'https://example.com/cover.jpg' },
                dt: 210000,
              },
            ],
          },
        },
      }),
    });
    const songs = await new NeteaseAdapter(api).searchSongs('c', 'Golden');
    expect(songs[0]).toMatchObject({
      id: '3',
      title: 'Golden',
      artist: 'Cory Wong',
      album: 'Wong Notes',
      coverUrl: 'https://example.com/cover.jpg',
      durationMs: 210000,
    });
  });

  it('空响应不抛异常，返回空数组', async () => {
    const adapter = new NeteaseAdapter(makeApi());
    expect(await adapter.getUserPlaylists('c', '1')).toEqual([]);
    expect(await adapter.getPlaylistSongs('c', '1')).toEqual([]);
    expect(await adapter.searchSongs('c', 'x')).toEqual([]);
  });

  it('创建歌单：返回新歌单 ID', async () => {
    const api = makeApi({
      playlist_create: async () => ({ body: { playlist: { id: 99 } } }),
    });
    expect(await new NeteaseAdapter(api).createPlaylist('c', '新歌单')).toBe('99');
  });

  it('歌单名超限截断：41 字 ASCII 与 21 字中文建单/改名前截到 40 字数', async () => {
    const createFn = vi.fn(async () => ({ body: { playlist: { id: 99 } } }));
    const renameFn = vi.fn(async () => ({ body: { code: 200 } }));
    const api = makeApi({ playlist_create: createFn, playlist_name_update: renameFn });
    const adapter = new NeteaseAdapter(api);
    await adapter.createPlaylist('c', 'A'.repeat(41));
    expect(createFn).toHaveBeenCalledWith({
      name: 'A'.repeat(40),
      privacy: '0',
      cookie: 'c',
    });
    await adapter.createPlaylist('c', '测'.repeat(21));
    expect(createFn).toHaveBeenCalledWith({
      name: '测'.repeat(20),
      privacy: '0',
      cookie: 'c',
    });
    await adapter.renamePlaylist('c', '99', 'B'.repeat(45));
    expect(renameFn).toHaveBeenCalledWith({ id: '99', name: 'B'.repeat(40), cookie: 'c' });
  });

  it('创建歌单失败：抛出异常', async () => {
    const api = makeApi({ playlist_create: async () => ({ body: {} }) });
    await expect(new NeteaseAdapter(api).createPlaylist('c', 'x')).rejects.toThrow();
  });

  it('添加歌曲：ids 逗号拼接透传', async () => {
    const fn = vi.fn(async () => ({ body: { code: 200 } }));
    const api = makeApi({ playlist_tracks: fn });
    await new NeteaseAdapter(api).addSongsToPlaylist('c', '99', ['1', '2', '3']);
    expect(fn).toHaveBeenCalledWith({ op: 'add', pid: '99', tracks: '1,2,3', cookie: 'c' });
  });

  it('添加歌曲：NCM 对象异常转为带真实原因的 Error', async () => {
    const api = makeApi({
      playlist_tracks: async () => {
        throw { body: { code: 405, message: '操作频繁，请稍后重试' } };
      },
    });
    await expect(new NeteaseAdapter(api).addSongsToPlaylist('c', '99', ['1'])).rejects.toThrow(
      '网易云接口错误 code=405：操作频繁，请稍后重试',
    );
  });

  it('添加歌曲：code 非 200 抛异常，空列表跳过', async () => {
    const bad = new NeteaseAdapter(
      makeApi({ playlist_tracks: async () => ({ body: { code: 502 } }) }),
    );
    await expect(bad.addSongsToPlaylist('c', '99', ['1'])).rejects.toThrow();

    const fn = vi.fn();
    const api = makeApi({ playlist_tracks: fn });
    await new NeteaseAdapter(api).addSongsToPlaylist('c', '99', []);
    expect(fn).not.toHaveBeenCalled();
  });

  it('重命名歌单：透传歌单 id 与新名称', async () => {
    const fn = vi.fn(async () => ({ body: { code: 200 } }));
    const api = makeApi({ playlist_name_update: fn });
    await new NeteaseAdapter(api).renamePlaylist('c', '99', '新名字');
    expect(fn).toHaveBeenCalledWith({ id: '99', name: '新名字', cookie: 'c' });
  });

  it('删除歌单：透传歌单 id', async () => {
    const fn = vi.fn(async () => ({ body: { code: 200 } }));
    const api = makeApi({ playlist_delete: fn });
    await new NeteaseAdapter(api).deletePlaylist('c', '99');
    expect(fn).toHaveBeenCalledWith({ id: '99', cookie: 'c' });
  });

  it('移除歌曲：tracks 逗号拼接透传，空列表跳过', async () => {
    const fn = vi.fn(async () => ({ body: { code: 200 } }));
    const api = makeApi({ playlist_tracks: fn });
    await new NeteaseAdapter(api).removeSongsFromPlaylist('c', '99', ['1', '2', '3']);
    expect(fn).toHaveBeenCalledWith({ op: 'del', pid: '99', tracks: '1,2,3', cookie: 'c' });

    const fn2 = vi.fn();
    const api2 = makeApi({ playlist_tracks: fn2 });
    await new NeteaseAdapter(api2).removeSongsFromPlaylist('c', '99', []);
    expect(fn2).not.toHaveBeenCalled();
  });
});

describe('NeteaseAdapter — 服务端导入', () => {
  const songs = [
    { name: '晴天', artist: '周杰伦', album: 'Jay' },
    { name: '稻香', artist: '周杰伦' },
  ];
  const tracks = [
    { id: 101, name: '晴天', ar: [{ id: 1, name: '周杰伦' }], al: { name: 'Jay' } },
    { id: 102, name: '稻香', ar: [{ id: 1, name: '周杰伦' }], al: { name: '稻香' } },
  ];

  /** 默认成功路径：建任务返回 taskId，首轮轮询即成功，回读返回两首歌 */
  function importApi(overrides: Partial<NcmApi> = {}): NcmApi {
    return makeApi({
      playlist_import_name_task_create: async () => ({
        body: { code: 200, data: { taskId: 'task-1' } },
      }),
      playlist_import_task_status: async () => ({
        body: {
          code: 200,
          data: [
            {
              taskId: 'task-1',
              status: 'SUCCESS',
              playlistId: '987',
              matchedCount: 2,
              unmatchedCount: 0,
            },
          ],
        },
      }),
      playlist_detail: async () => ({ body: { playlist: { tracks } } }),
      playlist_name_update: async () => ({ body: { code: 200 } }),
      ...overrides,
    });
  }

  const fast = { pollIntervalMs: 5, timeoutMs: 1000 };

  it('建任务参数映射：name/artist/album 原样进 local JSON，成功返回歌单 id 与回读歌曲', async () => {
    const createFn = vi.fn(async () => ({
      body: { code: 200, data: { taskId: 'task-1' } },
    }));
    const api = importApi({ playlist_import_name_task_create: createFn });
    const result = await new NeteaseAdapter(api).importPlaylistFromMetadata(
      'c',
      '我的歌单',
      songs,
      fast,
    );
    expect(createFn).toHaveBeenCalledWith({
      local: JSON.stringify([
        { name: '晴天', artist: '周杰伦', album: 'Jay' },
        { name: '稻香', artist: '周杰伦' },
      ]),
      cookie: 'c',
    });
    expect(result.playlistId).toBe('987');
    expect(result.matchedCount).toBe(2);
    expect(result.unmatchedCount).toBe(0);
    expect(result.songs?.map((s) => s.id)).toEqual(['101', '102']);
  });

  it('建任务直接返回歌单 id：跳过轮询直接回读', async () => {
    const statusFn = vi.fn(async () => ({ body: {} }));
    const api = importApi({
      playlist_import_name_task_create: async () => ({
        body: { code: 200, data: { playlistId: '555' } },
      }),
      playlist_import_task_status: statusFn,
    });
    const result = await new NeteaseAdapter(api).importPlaylistFromMetadata(
      'c',
      '我的歌单',
      songs,
      fast,
    );
    expect(result.playlistId).toBe('555');
    expect(statusFn).not.toHaveBeenCalled();
    expect(result.songs).toHaveLength(2);
  });

  it('轮询成功：pending 两轮后终态成功', async () => {
    let polls = 0;
    const api = importApi({
      playlist_import_task_status: async () => {
        polls += 1;
        if (polls < 3) {
          return {
            body: { code: 200, data: [{ taskId: 'task-1', status: 'PROCESSING' }] },
          };
        }
        return {
          body: {
            code: 200,
            data: [{ taskId: 'task-1', status: 'SUCCESS', playlistId: '987', matchedCount: 2 }],
          },
        };
      },
    });
    const result = await new NeteaseAdapter(api).importPlaylistFromMetadata(
      'c',
      '我的歌单',
      songs,
      fast,
    );
    expect(polls).toBe(3);
    expect(result.playlistId).toBe('987');
  });

  it('轮询超时：一直 pending 直到超时抛错', async () => {
    const api = importApi({
      playlist_import_task_status: async () => ({
        body: { code: 200, data: [{ taskId: 'task-1', status: 'PROCESSING' }] },
      }),
    });
    await expect(
      new NeteaseAdapter(api).importPlaylistFromMetadata('c', '我的歌单', songs, {
        pollIntervalMs: 5,
        timeoutMs: 30,
      }),
    ).rejects.toThrow('超时');
  });

  it('任务失败：状态 FAILED 抛中文错误', async () => {
    const api = importApi({
      playlist_import_task_status: async () => ({
        body: {
          code: 200,
          data: [{ taskId: 'task-1', status: 'FAILED', msg: '导入失败' }],
        },
      }),
    });
    await expect(
      new NeteaseAdapter(api).importPlaylistFromMetadata('c', '我的歌单', songs, fast),
    ).rejects.toThrow('服务端导入失败');
  });

  it('响应结构异常：建任务无 taskId 抛错', async () => {
    const api = importApi({
      playlist_import_name_task_create: async () => ({ body: { code: 200, data: {} } }),
    });
    await expect(
      new NeteaseAdapter(api).importPlaylistFromMetadata('c', '我的歌单', songs, fast),
    ).rejects.toThrow('未拿到导入任务');
  });

  it('响应结构异常：状态无法识别时继续轮询直至超时', async () => {
    const api = importApi({
      playlist_import_task_status: async () => ({
        body: { code: 200, data: { somethingElse: true } },
      }),
    });
    await expect(
      new NeteaseAdapter(api).importPlaylistFromMetadata('c', '我的歌单', songs, {
        pollIntervalMs: 5,
        timeoutMs: 30,
      }),
    ).rejects.toThrow('超时');
  });

  it('回读失败不抛错：只返回歌单 id', async () => {
    const api = importApi({
      playlist_detail: async () => {
        throw new Error('网络错误');
      },
    });
    const result = await new NeteaseAdapter(api).importPlaylistFromMetadata(
      'c',
      '我的歌单',
      songs,
      fast,
    );
    expect(result.playlistId).toBe('987');
    expect(result.songs).toBeUndefined();
  }, 15000);

  it('真机响应结构：data.tasks[0] 的 COMPLETE 终态识别成功，succCount 记为匹配数', async () => {
    const renameFn = vi.fn(async () => ({ body: { code: 200 } }));
    const onPoll = vi.fn();
    const api = importApi({
      playlist_import_name_task_create: async () => ({
        body: { code: 200, msg: '', data: { taskId: 204979539 }, message: '' },
      }),
      playlist_import_task_status: async () => ({
        body: {
          code: 200,
          msg: '',
          data: {
            tasks: [
              {
                id: 204979539,
                parentId: 0,
                playlistId: 18711499789,
                status: 'COMPLETE',
                createTime: 1796899119000,
                msg: '导入完成',
                succCount: 8,
                playlistStatus: 0,
                imgUrl: null,
                playlistName: null,
                playlistPrivacy: 0,
                type: 'LINK_CRAWL',
              },
            ],
            taskProcess: '1个歌单导入成功！',
          },
          message: '',
        },
      }),
      playlist_name_update: renameFn,
    });
    const result = await new NeteaseAdapter(api).importPlaylistFromMetadata(
      'c',
      '我的歌单',
      songs,
      { ...fast, onPoll },
    );
    expect(result.playlistId).toBe('18711499789');
    expect(result.matchedCount).toBe(8);
    expect(result.renamed).toBe(true);
    expect(renameFn).toHaveBeenCalledWith({
      id: '18711499789',
      name: '我的歌单',
      cookie: 'c',
    });
    expect(onPoll).toHaveBeenCalledWith(
      expect.objectContaining({ taskProcess: '1个歌单导入成功！', status: 'COMPLETE' }),
    );
  });

  it('改名失败不影响任务：歌单已建成，renamed 为 false', async () => {
    const api = importApi({
      playlist_name_update: async () => ({ body: { code: 500, message: '改名失败' } }),
    });
    const result = await new NeteaseAdapter(api).importPlaylistFromMetadata(
      'c',
      '我的歌单',
      songs,
      fast,
    );
    expect(result.playlistId).toBe('987');
    expect(result.renamed).toBe(false);
    expect(result.songs).toHaveLength(2);
  }, 15000);

  it('改名瞬时失败重试：前两次抛错、第三次成功，renamed 为 true', async () => {
    let attempts = 0;
    const api = importApi({
      playlist_name_update: async () => {
        attempts += 1;
        if (attempts <= 2) throw new Error('socket hang up');
        return { body: { code: 200 } };
      },
    });
    const result = await new NeteaseAdapter(api).importPlaylistFromMetadata(
      'c',
      '我的歌单',
      songs,
      fast,
    );
    expect(attempts).toBe(3);
    expect(result.playlistId).toBe('987');
    expect(result.renamed).toBe(true);
  }, 15000);

  it('轮询瞬时错误容忍：两次查询失败后成功，仍正常完成', async () => {
    let polls = 0;
    const api = importApi({
      playlist_import_task_status: async () => {
        polls += 1;
        if (polls <= 2) throw new Error('socket hang up');
        return {
          body: {
            code: 200,
            data: [{ taskId: 'task-1', status: 'SUCCESS', playlistId: '987', matchedCount: 2 }],
          },
        };
      },
    });
    const result = await new NeteaseAdapter(api).importPlaylistFromMetadata(
      'c',
      '我的歌单',
      songs,
      fast,
    );
    expect(polls).toBe(3);
    expect(result.playlistId).toBe('987');
  });

  it('真机 IMPORTING 中间态不判成功：playlistId 为 0 占位，继续轮询到 COMPLETE', async () => {
    let polls = 0;
    const renameFn = vi.fn(async () => ({ body: { code: 200 } }));
    const api = importApi({
      playlist_import_task_status: async () => {
        polls += 1;
        if (polls === 1) {
          return {
            body: {
              code: 200,
              msg: '',
              data: {
                tasks: [
                  {
                    id: 204979539,
                    parentId: 0,
                    playlistId: 0,
                    status: 'IMPORTING',
                    msg: '正在导入',
                    succCount: 0,
                    type: 'LINK_CRAWL',
                  },
                ],
                taskProcess: '1个歌单正在导入中：0/1',
              },
              message: '',
            },
          };
        }
        return {
          body: {
            code: 200,
            msg: '',
            data: {
              tasks: [
                {
                  id: 204979539,
                  parentId: 0,
                  playlistId: 18711499789,
                  status: 'COMPLETE',
                  msg: '导入完成',
                  succCount: 2,
                  type: 'LINK_CRAWL',
                },
              ],
              taskProcess: '1个歌单导入成功！',
            },
            message: '',
          },
        };
      },
      playlist_name_update: renameFn,
    });
    const result = await new NeteaseAdapter(api).importPlaylistFromMetadata(
      'c',
      '我的歌单',
      songs,
      fast,
    );
    expect(polls).toBe(2);
    expect(result.playlistId).toBe('18711499789');
    expect(result.matchedCount).toBe(2);
    expect(result.renamed).toBe(true);
    expect(renameFn).toHaveBeenCalledWith({
      id: '18711499789',
      name: '我的歌单',
      cookie: 'c',
    });
  });

  it('轮询连续失败 5 次抛错（不再无限轮询）', async () => {
    const api = importApi({
      playlist_import_task_status: async () => {
        throw new Error('socket hang up');
      },
    });
    await expect(
      new NeteaseAdapter(api).importPlaylistFromMetadata('c', '我的歌单', songs, fast),
    ).rejects.toThrow('连续失败 5 次');
  });

  it('轮询进度回调：每次查到状态都收到已等待时间与上游文本', async () => {
    let polls = 0;
    const onPoll = vi.fn();
    const api = importApi({
      playlist_import_task_status: async () => {
        polls += 1;
        if (polls === 1) {
          return {
            body: { code: 200, data: [{ taskId: 'task-1', status: 'PROCESSING' }] },
          };
        }
        return {
          body: {
            code: 200,
            data: [
              {
                taskId: 'task-1',
                status: 'COMPLETE',
                playlistId: '987',
                succCount: 2,
              },
            ],
            taskProcess: '1个歌单导入成功！',
          },
        };
      },
    });
    await new NeteaseAdapter(api).importPlaylistFromMetadata('c', '我的歌单', songs, {
      ...fast,
      onPoll,
    });
    expect(onPoll).toHaveBeenCalledTimes(2);
    expect(onPoll).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ status: 'PROCESSING', elapsedMs: expect.any(Number) }),
    );
    expect(onPoll).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        status: 'COMPLETE',
        taskProcess: '1个歌单导入成功！',
        elapsedMs: expect.any(Number),
      }),
    );
  });
});
