import { afterEach, describe, it, expect, vi } from 'vitest';
import { setDefaultTransports, type LogEntry, type LogTransport } from '@core/logging';
import { KugouAdapter, isKugouImportLinkSupported, type KugouApi, type KugouDevice } from '../../src/platforms/kugou';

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

const DEVICE: KugouDevice = {
  guid: 'guid-1',
  mid: '123456789012345678901234567890',
  dev: 'ABCDEFGHIJ',
  dfid: 'DFID-1',
};

function makeApi(overrides: Partial<KugouApi> = {}): KugouApi {
  return {
    login_qr_key: async () => ({ status: 200, body: { data: { qrcode: 'key-1' } }, cookie: [] }),
    login_qr_create: async () => ({
      status: 200,
      body: { data: { base64: 'data:image/png;base64,AAAA' } },
      cookie: [],
    }),
    login_qr_check: async () => ({ status: 200, body: { data: { status: 1 } }, cookie: [] }),
    user_info: async () => {
      throw { status: 502, body: { error_msg: '接口不可用' }, cookie: [] };
    },
    user_detail: async () => ({
      status: 200,
      body: { data: { info: { userid: 123, nickname: '测试' } } },
      cookie: [],
    }),
    user_playlist: async () => ({ status: 200, body: { data: { info: [] } }, cookie: [] }),
    playlist_track_all_new: async () => ({ status: 200, body: { data: { info: [] } }, cookie: [] }),
    playlist_track_all: async () => ({ status: 200, body: { data: { songs: [] } }, cookie: [] }),
    search: async () => ({ status: 200, body: { data: { lists: [] } }, cookie: [] }),
    playlist_add: async () => ({ status: 200, body: { data: { listid: 99 } }, cookie: [] }),
    playlist_tracks_add: async () => ({ status: 200, body: {}, cookie: [] }),
    playlist_tracks_del: async () => ({ status: 200, body: {}, cookie: [] }),
    playlist_del: async () => ({ status: 200, body: {}, cookie: [] }),
    playlist_update: async () => ({ status: 200, body: {}, cookie: [] }),
    register_dev: async () => ({ status: 200, body: { data: { dfid: 'DFID-2' } }, cookie: [] }),
    login_token: async () => ({
      status: 200,
      body: { data: { token: 't2', userid: 123, t1: 't1-1' } },
      cookie: [],
    }),
    ...overrides,
  };
}

describe('KugouAdapter — 映射契约', () => {
  it('二维码登录：key 与图片正确映射', async () => {
    const adapter = new KugouAdapter(makeApi(), DEVICE);
    const ticket = await adapter.createQrLogin();
    expect(ticket).toEqual({ key: 'key-1', qrBase64: 'data:image/png;base64,AAAA' });
  });

  it('二维码登录：无 dfid 时先注册设备', async () => {
    const register = vi.fn(async () => ({
      status: 200,
      body: { data: { dfid: 'DFID-2' } },
      cookie: [],
    }));
    const api = makeApi({ register_dev: register });
    const adapter = new KugouAdapter(api, { ...DEVICE, dfid: undefined });
    await adapter.createQrLogin();
    expect(register).toHaveBeenCalledTimes(1);
    // 注册成功后再次出码不再重复注册
    await adapter.createQrLogin();
    expect(register).toHaveBeenCalledTimes(1);
  });

  it('二维码轮询：0→expired、2→scanned、1→waiting、4→success+cookie', async () => {
    for (const [status, result] of [
      [0, 'expired'],
      [2, 'scanned'],
      [1, 'waiting'],
    ] as const) {
      const api = makeApi({
        login_qr_check: async () => ({ status: 200, body: { data: { status } }, cookie: [] }),
      });
      expect(await new KugouAdapter(api, DEVICE).checkQrLogin('key-1')).toEqual({ status: result });
    }
    const api = makeApi({
      login_qr_check: async () => ({
        status: 200,
        body: { data: { status: 4, token: 'tok-1', userid: 456 } },
        cookie: [],
      }),
    });
    expect(await new KugouAdapter(api, DEVICE).checkQrLogin('key-1')).toEqual({
      status: 'success',
      cookie: 'token=tok-1;userid=456',
    });
  });

  it('账号信息映射；无 userId 返回 null', async () => {
    const ok = await new KugouAdapter(makeApi(), DEVICE).getLoginStatus('token=t;userid=123');
    expect(ok).toEqual({ platform: 'kugou', userId: '123', nickname: '测试' });

    const none = await new KugouAdapter(
      makeApi({ user_detail: async () => ({ status: 200, body: { data: {} }, cookie: [] }) }),
      DEVICE,
    ).getLoginStatus('bad');
    expect(none).toBeNull();
  });

  it('登录态：优先 get_my_userinfo 的平铺字段', async () => {
    const api = makeApi({
      user_info: async () => ({
        status: 200,
        body: { data: { userid: 789, nickname: '平铺昵称' } },
        cookie: [],
      }),
    });
    const account = await new KugouAdapter(api, DEVICE).getLoginStatus('token=t;userid=789');
    expect(account).toEqual({ platform: 'kugou', userId: '789', nickname: '平铺昵称' });
  });

  it('登录态：两接口失败时凭证 userid 兜底', async () => {
    const api = makeApi({
      user_info: async () => {
        throw { status: 502, body: { error_msg: '不可用' }, cookie: [] };
      },
      user_detail: async () => {
        throw { status: 502, body: { error_msg: '也不可用' }, cookie: [] };
      },
    });
    const account = await new KugouAdapter(api, DEVICE).getLoginStatus('token=t;userid=555');
    expect(account).toEqual({ platform: 'kugou', userId: '555', nickname: '酷狗用户' });
  });

  it('登录态：会话失效错误码不兜底，抛平台错误', async () => {
    const api = makeApi({
      user_info: async () => {
        throw { status: 502, body: { error_code: 20017, error_msg: '设备不匹配' }, cookie: [] };
      },
      user_detail: async () => {
        throw { status: 502, body: { error_code: 20017, error_msg: '设备不匹配' }, cookie: [] };
      },
    });
    await expect(
      new KugouAdapter(api, DEVICE).getLoginStatus('token=t;userid=555'),
    ).rejects.toThrow('设备不匹配');
  });

  it('接口失败落 error 日志：开发模式含出入参，token 脱敏', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const memory = new MemoryTransport();
    setDefaultTransports([memory]);

    const api = makeApi({
      user_playlist: async () => {
        throw { status: 502, body: { error_code: 500, error_msg: '接口不可用' }, cookie: [] };
      },
    });
    await expect(
      new KugouAdapter(api, DEVICE).getUserPlaylists('token=t1;userid=555', '555'),
    ).rejects.toThrow('接口不可用');

    const entry = memory.entries.find((e) => e.event === 'http.call' && e.level === 'error');
    expect(entry).toBeDefined();
    expect(entry!.module).toBe('platform.kugou');
    expect(entry!.context).toMatchObject({ method: 'kugou', url: 'user_playlist' });

    const requestBody = JSON.parse(entry!.context!.requestBody as string) as Record<
      string,
      unknown
    >;
    // 敏感 cookie 子树逐项掩码（递归深度修复后保留结构、逐值掩码，
    // 旧行为是对象被 String 成 '[object Object]' 丢失结构），凭证值绝不明文出现
    expect(JSON.stringify(requestBody)).not.toContain('t1');
    expect(JSON.stringify(requestBody)).not.toContain('555');
    const cookie = requestBody.cookie as Record<string, unknown>;
    expect(typeof cookie).toBe('object');
    expect(cookie['token']).toBe('***');
    expect(cookie['userid']).toBe('***');
    expect(typeof requestBody.page).toBe('number');

    const responseBody = JSON.parse(entry!.context!.responseBody as string) as Record<
      string,
      unknown
    >;
    expect((responseBody.body as Record<string, unknown>).error_code).toBe(500);
  });

  it('歌单列表映射：id/name/songCount/coverUrl/webUrl', async () => {
    const api = makeApi({
      user_playlist: async () => ({
        status: 200,
        body: {
          data: {
            info: [
              {
                listid: 5,
                name: '我的歌单',
                count: 42,
                pic: 'http://c1.kgimg.com/stdmusic/{size}/20190626/a.jpg',
                type: 0,
                from_listid: 12345,
                list_create_gid: 'collection_3_1_4_0',
              },
            ],
          },
        },
        cookie: [],
      }),
    });
    const list = await new KugouAdapter(api, DEVICE).getUserPlaylists('c', '1');
    expect(list).toEqual([
      {
        id: '5',
        name: '我的歌单',
        songCount: 42,
        coverUrl: 'https://c1.kgimg.com/stdmusic/300/20190626/a.jpg',
        webUrl: 'https://www.kugou.com/yy/special/single/12345.html',
        ownerId: '1',
        extraIds: {
          globalCollectionId: 'collection_3_1_4_0',
          specialId: '12345',
          type: '0',
        },
      },
    ]);
  });

  it('歌单列表过滤：收藏的他人歌单（type=1）不显示，自建/系统歌单保留', async () => {
    const api = makeApi({
      user_playlist: async () => ({
        status: 200,
        body: {
          data: {
            info: [
              { listid: 1, name: '默认收藏', count: 0, type: 0, is_def: 1 },
              { listid: 2, name: '我喜欢', count: 42, type: 0, is_def: 2 },
              { listid: 3, name: '收藏的官方歌单', count: 224, type: 1 },
              { listid: 7, name: '自建歌单', count: 24, type: 0 },
            ],
          },
        },
        cookie: [],
      }),
    });
    const list = await new KugouAdapter(api, DEVICE).getUserPlaylists('c', '1');
    expect(list.map((p) => p.name)).toEqual(['默认收藏', '我喜欢', '自建歌单']);
  });

  it('歌单列表映射：带 encode_gcid 时优先用官方分享页 songlist 链接（自建/收藏通用）', async () => {
    const api = makeApi({
      user_playlist: async () => ({
        status: 200,
        body: {
          data: {
            info: [
              {
                listid: 5,
                name: '自建歌单',
                count: 3,
                type: 0,
                specialid: 0,
                encode_gcid: 'gcid_3zco8lfbz7z0f8',
              },
              {
                listid: 6,
                name: '自建歌单2',
                count: 8,
                type: 0,
                from_listid: 12345,
                gcid: 'gcid_abcdefgh1234',
                list_create_userid: 666646761,
              },
            ],
          },
        },
        cookie: [],
      }),
    });
    const list = await new KugouAdapter(api, DEVICE).getUserPlaylists('c', '1');
    // 自建歌单：创建者 uid 用登录用户兜底
    expect(list[0].webUrl).toBe(
      'https://www.kugou.com/songlist/gcid_3zco8lfbz7z0f8/' +
        '?src_cid=3zco8lfbz7z0f8&uid=1&chl=link&iszlist=1',
    );
    // 条目提供 list_create_userid 时优先使用
    expect(list[1].webUrl).toBe(
      'https://www.kugou.com/songlist/gcid_abcdefgh1234/' +
        '?src_cid=abcdefgh1234&uid=666646761&chl=link&iszlist=1',
    );
  });

  it('歌单列表映射：gcid 为旧格式 collection_3_xxx 时不拼 songlist 链接', async () => {
    const api = makeApi({
      user_playlist: async () => ({
        status: 200,
        body: {
          data: {
            info: [{ listid: 5, name: 'x', count: 1, type: 0, encode_gcid: 'collection_3_1_4_0' }],
          },
        },
        cookie: [],
      }),
    });
    const list = await new KugouAdapter(api, DEVICE).getUserPlaylists('c', '1');
    // 旧格式 gcid 不可用：自建歌单回退到客户端分享落地页，绝不能拼出 songlist/collection_3_xxx
    expect(list[0].webUrl).not.toContain('songlist');
  });

  it('歌单列表映射：自建歌单无 specialid，用官方分享页链接补 webUrl', async () => {
    const api = makeApi({
      user_playlist: async () => ({
        status: 200,
        body: {
          data: { info: [{ listid: 5, name: '自建歌单', count: 3, type: 0 }] },
        },
        cookie: [],
      }),
    });
    const list = await new KugouAdapter(api, DEVICE).getUserPlaylists('c', '1');
    expect(list).toEqual([
      {
        id: '5',
        name: '自建歌单',
        songCount: 3,
        coverUrl: undefined,
        webUrl:
          'https://activity.kugou.com/share/v-a00a45b0/index.html' +
          '?u=1' +
          '&h1=143298444507010930495471534764048014549' +
          '&h2=406dd14b2efd5e51affd6da64c84d0f6' +
          '&specialid=-2147483648' +
          '&global_specialid=5' +
          '&cType=0',
        ownerId: '1',
        extraIds: { type: '0' },
      },
    ]);
  });

  it('歌单歌曲映射：文件名解析、timelen 毫秒、封面占位、fileid 缓存', async () => {
    const del = vi.fn(async () => ({ status: 200, body: {}, cookie: [] }));
    const api = makeApi({
      user_playlist: async () => ({
        status: 200,
        body: {
          data: { info: [{ listid: 5, name: 'x', count: 1, type: 0 }] },
        },
        cookie: [],
      }),
      playlist_track_all_new: async () => ({
        status: 200,
        body: {
          data: {
            info: [
              {
                hash: 'ABC123',
                name: '周杰伦 - 晴天.mp3',
                albuminfo: { name: '叶惠美', id: 77 },
                album_id: '77',
                mixsongid: 88,
                fileid: 1001,
                timelen: 269000,
                cover: 'https://img.example/{size}/a.jpg',
              },
            ],
          },
        },
        cookie: [],
      }),
      playlist_tracks_del: del,
    });
    const adapter = new KugouAdapter(api, DEVICE);
    const songs = await adapter.getPlaylistSongs('c', '5');
    expect(songs).toEqual([
      {
        id: 'abc123',
        title: '晴天',
        artist: '周杰伦',
        album: '叶惠美',
        coverUrl: 'https://img.example/240/a.jpg',
        durationMs: 269000,
        identifiers: { albumId: '77', fileId: '1001', mixSongId: '88' },
      },
    ]);
    // fileid 缓存生效：删歌直接映射，不再拉取歌单歌曲
    await adapter.removeSongsFromPlaylist('c', '5', ['abc123']);
    expect(del).toHaveBeenCalledWith(expect.objectContaining({ listid: '5', fileids: '1001' }));
  });

  it('歌单歌曲：singerinfo 数组优先，封面缺失回退官方图床', async () => {
    const api = makeApi({
      user_playlist: async () => ({
        status: 200,
        body: { data: { info: [{ listid: 5, name: 'x', count: 1, type: 0 }] } },
        cookie: [],
      }),
      playlist_track_all_new: async () => ({
        status: 200,
        body: {
          data: {
            info: [
              {
                hash: 'ABC123',
                name: '周杰伦 - 晴天.mp3',
                singerinfo: [{ name: '周杰伦' }, { name: '费玉清' }],
                fileid: 1001,
                timelen: 269000,
              },
            ],
          },
        },
        cookie: [],
      }),
    });
    const songs = await new KugouAdapter(api, DEVICE).getPlaylistSongs('c', '5');
    expect(songs[0]).toMatchObject({
      id: 'abc123',
      title: '晴天',
      artist: '周杰伦 / 费玉清',
      coverUrl: 'https://imge.kugou.com/stdmusic/240/abc123.jpg',
      durationMs: 269000,
    });
  });

  it('歌单歌曲：微秒脏时长归一化（162000000 → 2:42），离谱值置空', async () => {
    const api = makeApi({
      user_playlist: async () => ({
        status: 200,
        body: { data: { info: [{ listid: 5, name: 'x', count: 1, type: 0 }] } },
        cookie: [],
      }),
      playlist_track_all_new: async () => ({
        status: 200,
        body: {
          data: {
            info: [
              { hash: 'ABC123', name: 'Hoaprox - Ngẫu Hứng.mp3', timelen: 162000000 },
              { hash: 'DEF456', name: '某人 - 超长录音.mp3', timelen: 90000000000 },
            ],
          },
        },
        cookie: [],
      }),
    });
    const songs = await new KugouAdapter(api, DEVICE).getPlaylistSongs('c', '5');
    expect(songs[0].durationMs).toBe(162000);
    expect(songs[0].title).toBe('Ngẫu Hứng');
    expect(songs[0].artist).toBe('Hoaprox');
    // 换算后仍超 2 小时（90000s）的离谱值置空
    expect(songs[1].durationMs).toBeUndefined();
  });

  it('歌单歌曲：收藏歌单直接走公开歌单接口，不调云歌单接口', async () => {
    const fallback = vi.fn(async () => ({
      status: 200,
      // 公开接口歌曲在 songs 字段，混有 {fileid, shield} 屏蔽位条目（缺 hash）需过滤
      body: {
        data: {
          songs: [
            { hash: 'DEF456', name: '刘若英 - 后来.mp3', timelen: 240000 },
            { fileid: 1, shield: 1 },
          ],
        },
      },
      cookie: [],
    }));
    const newApi = vi.fn(async () => ({ status: 200, body: { data: { info: [] } }, cookie: [] }));
    const api = makeApi({
      user_playlist: async () => ({
        status: 200,
        body: {
          data: {
            info: [
              { listid: 5, name: 'x', count: 1, type: 1, list_create_gid: 'collection_3_1_4_0' },
            ],
          },
        },
        cookie: [],
      }),
      playlist_track_all_new: newApi,
      playlist_track_all: fallback,
    });
    const adapter = new KugouAdapter(api, DEVICE);
    const songs = await adapter.getPlaylistSongs('c', '5');
    expect(newApi).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledWith(expect.objectContaining({ id: 'collection_3_1_4_0' }));
    // 屏蔽位条目被过滤，仅映射真实歌曲
    expect(songs).toHaveLength(1);
    expect(songs[0]).toMatchObject({ id: 'def456', title: '后来', artist: '刘若英' });
  });

  it('歌单歌曲：收藏歌单公开接口返回空时回退云歌单接口', async () => {
    const fallback = vi.fn(async () => ({
      status: 200,
      body: { data: { songs: [] } },
      cookie: [],
    }));
    const newApi = vi.fn(async () => ({
      status: 200,
      body: { data: { info: [{ hash: 'DEF456', name: '刘若英 - 后来.mp3', timelen: 240000 }] } },
      cookie: [],
    }));
    const api = makeApi({
      user_playlist: async () => ({
        status: 200,
        body: {
          data: {
            info: [
              { listid: 5, name: 'x', count: 1, type: 1, list_create_gid: 'collection_3_1_4_0' },
            ],
          },
        },
        cookie: [],
      }),
      playlist_track_all: fallback,
      playlist_track_all_new: newApi,
    });
    const adapter = new KugouAdapter(api, DEVICE);
    const songs = await adapter.getPlaylistSongs('c', '5');
    expect(fallback).toHaveBeenCalledWith(expect.objectContaining({ id: 'collection_3_1_4_0' }));
    expect(newApi).toHaveBeenCalledWith(expect.objectContaining({ listid: '5', type: 1 }));
    expect(songs[0]).toMatchObject({ id: 'def456', title: '后来', artist: '刘若英' });
  });

  it('搜索映射：v2 接口 lists 为歌曲对象数组（flat），高亮清理、{size} 替换、结果缓存、分页透传', async () => {
    const search = vi.fn(async () => ({
      status: 200,
      body: {
        data: {
          lists: [
            {
              FileHash: 'ABC123',
              SongName: '<em>晴天</em>',
              SingerName: '周杰伦',
              SingerId: [3520],
              AlbumName: '叶惠美',
              AlbumID: 77,
              MixSongID: 88,
              Image: 'https://img.example/{size}/a.jpg',
              Duration: 269,
            },
          ],
        },
      },
      cookie: [],
    }));
    const api = makeApi({ search });
    const adapter = new KugouAdapter(api, DEVICE);
    const songs = await adapter.searchSongs('c', '晴天', 20, 2);
    expect(songs).toEqual([
      {
        id: 'abc123',
        title: '晴天',
        artist: '周杰伦',
        album: '叶惠美',
        coverUrl: 'https://img.example/240/a.jpg',
        durationMs: 269000,
        // 实测：SingerId 数字数组 → singerIds（点歌手名按 id 直达，无同名歧义）
        identifiers: { singerIds: ['3520'], albumId: '77', mixSongId: '88' },
      },
    ]);
    // 分页参数透传平台接口（page 从 1 起）
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({ keyword: '晴天', page: 2, pagesize: 20 }),
    );
    // 搜索结果缓存的元数据支撑加歌
    const add = vi.fn(async () => ({ status: 200, body: {}, cookie: [] }));
    const api2 = makeApi({ search: api.search, playlist_tracks_add: add });
    const adapter2 = new KugouAdapter(api2, DEVICE);
    await adapter2.searchSongs('c', '晴天');
    await adapter2.addSongsToPlaylist('c', '99', ['abc123']);
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ listid: '99', data: '晴天|abc123|77|88' }),
    );
  });

  it('搜索映射：SingerId 为 0 的上游脏数据不进入 singerIds（点击回退名字搜索）', async () => {
    const api = makeApi({
      search: async () => ({
        status: 200,
        body: {
          data: {
            lists: [
              {
                FileHash: 'ABC123',
                SongName: '晴天 (原唱 周杰伦)',
                SingerName: 'RyaVocal',
                SingerId: [0],
                AlbumName: 'Cover',
                AlbumID: 77,
                MixSongID: 88,
                Duration: 269,
              },
            ],
          },
        },
        cookie: [],
      }),
    });
    const songs = await new KugouAdapter(api, DEVICE).searchSongs('c', '晴天');
    expect(songs[0].artist).toBe('RyaVocal');
    expect(songs[0].identifiers?.singerIds).toBeUndefined();
    expect(songs[0].identifiers).toEqual({ albumId: '77', mixSongId: '88' });
  });

  it('搜索映射：兼容嵌套数组协议版本（lists[0] 为歌曲数组）', async () => {
    const api = makeApi({
      search: async () => ({
        status: 200,
        body: {
          data: {
            lists: [
              [
                {
                  FileHash: 'ABC123',
                  SongName: '晴天',
                  SingerName: '周杰伦',
                  AlbumName: '叶惠美',
                  Duration: 269,
                },
              ],
            ],
          },
        },
        cookie: [],
      }),
    });
    const adapter = new KugouAdapter(api, DEVICE);
    const songs = await adapter.searchSongs('c', '晴天');
    expect(songs).toEqual([
      expect.objectContaining({ id: 'abc123', title: '晴天', artist: '周杰伦' }),
    ]);
  });

  it('搜索错误分类：502 可重试、error_code=1002 限流', async () => {
    const retryable = new KugouAdapter(
      makeApi({
        search: async () => {
          throw { status: 502, body: { error_msg: '网络错误' }, cookie: [] };
        },
      }),
      DEVICE,
    );
    await expect(retryable.searchSongs('c', '晴天')).rejects.toMatchObject({
      message: '酷狗：网络错误',
      retryable: true,
      rateLimited: false,
    });

    const limited = new KugouAdapter(
      makeApi({
        search: async () => {
          throw { status: 502, body: { error_code: 1002, error_msg: '操作频繁' }, cookie: [] };
        },
      }),
      DEVICE,
    );
    await expect(limited.searchSongs('c', '晴天')).rejects.toMatchObject({
      message: '酷狗音乐：操作太频繁，请稍后重试',
      retryable: true,
      rateLimited: true,
    });
  });

  it('创建歌单：返回新歌单 ID；失败抛异常', async () => {
    const api = makeApi();
    expect(await new KugouAdapter(api, DEVICE).createPlaylist('c', '新歌单')).toBe('99');

    const bad = new KugouAdapter(
      makeApi({ playlist_add: async () => ({ status: 200, body: {}, cookie: [] }) }),
      DEVICE,
    );
    await expect(bad.createPlaylist('c', 'x')).rejects.toThrow('酷狗：创建歌单失败');
  });

  it('创建歌单：响应未携带 listid（歌单实际已建）→ 回读歌单列表按名称兜底找回 id', async () => {
    // 回归：v5/add_list 部分协议版本不返回 listid，曾导致「说失败但歌单已创建」
    const api = makeApi({
      playlist_add: async () => ({ status: 200, body: { status: 1 }, cookie: [] }),
      user_playlist: async () => ({
        status: 200,
        body: { data: { info: [{ listid: 666, name: 'Coding Playlist' }] } },
        cookie: [],
      }),
    });
    const adapter = new KugouAdapter(api, DEVICE);
    expect(await adapter.createPlaylist('c', 'Coding Playlist')).toBe('666');
  });

  it('创建歌单：响应无 listid 且列表同步延迟 → 稍等重试后按名称兜底', async () => {
    let calls = 0;
    const api = makeApi({
      playlist_add: async () => ({ status: 200, body: { status: 1 }, cookie: [] }),
      user_playlist: async () => {
        calls++;
        return {
          status: 200,
          body: {
            data: { info: calls === 1 ? [] : [{ listid: 777, name: '延迟歌单' }] },
          },
          cookie: [],
        };
      },
    });
    const adapter = new KugouAdapter(api, DEVICE);
    expect(await adapter.createPlaylist('c', '延迟歌单')).toBe('777');
    expect(calls).toBe(2);
  });

  it('创建歌单：listid 为 0 视为无效，回读兜底；列表也没有 → 抛错', async () => {
    const api = makeApi({
      playlist_add: async () => ({ status: 200, body: { data: { listid: 0 } }, cookie: [] }),
    });
    await expect(new KugouAdapter(api, DEVICE).createPlaylist('c', '幽灵歌单')).rejects.toThrow(
      '酷狗：创建歌单失败',
    );
  });

  it('添加歌曲：元数据缓存 miss 时抛明确错误', async () => {
    const adapter = new KugouAdapter(makeApi(), DEVICE);
    await expect(adapter.addSongsToPlaylist('c', '99', ['unknown'])).rejects.toThrow('缺少元数据');
  });

  it('重命名歌单：索引 miss 时重拉列表并携带 total_ver', async () => {
    const update = vi.fn(async () => ({ status: 200, body: {}, cookie: [] }));
    const api = makeApi({
      user_playlist: async () => ({
        status: 200,
        body: {
          data: {
            info: [{ listid: 5, name: '我的歌单', count: 1, type: 0, total_ver: 7 }],
          },
        },
        cookie: [],
      }),
      playlist_update: update,
    });
    const adapter = new KugouAdapter(api, DEVICE);
    await adapter.renamePlaylist('c', '5', '新名字');
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ listid: '5', name: '新名字', type: 0, total_ver: 7 }),
    );
  });

  it('删除歌单：透传歌单 id', async () => {
    const del = vi.fn(async () => ({ status: 200, body: {}, cookie: [] }));
    const api = makeApi({ playlist_del: del });
    await new KugouAdapter(api, DEVICE).deletePlaylist('c', '99');
    expect(del).toHaveBeenCalledWith(expect.objectContaining({ listid: '99' }));
  });

  it('保活：login_token 续期返回新凭证；失败回退登录态校验', async () => {
    const ok = await new KugouAdapter(makeApi(), DEVICE).keepAlive('token=t1;userid=123');
    expect(ok).toEqual({ alive: true, cookie: 'token=t2;userid=123;t1=t1-1' });

    const fallback = new KugouAdapter(
      makeApi({
        login_token: async () => {
          throw { status: 502, body: { error_msg: '刷新失败' }, cookie: [] };
        },
      }),
      DEVICE,
    );
    expect(await fallback.keepAlive('token=t1;userid=123')).toEqual({ alive: true });

    const dead = new KugouAdapter(
      makeApi({
        login_token: async () => {
          throw { status: 502, body: { error_code: 20017, error_msg: '设备不匹配' }, cookie: [] };
        },
      }),
      DEVICE,
    );
    expect(await dead.keepAlive('token=t1;userid=123')).toEqual({ alive: false });
  });

  it('空响应不抛异常，返回空数组；未知歌单抛错', async () => {
    const adapter = new KugouAdapter(makeApi(), DEVICE);
    expect(await adapter.getUserPlaylists('c', '1')).toEqual([]);
    expect(await adapter.searchSongs('c', 'x')).toEqual([]);
    await expect(adapter.getPlaylistSongs('c', 'nonexistent')).rejects.toThrow('找不到歌单');
  });
});

describe('KugouAdapter — 服务端链接导入', () => {
  const fast = { pollIntervalMs: 5, timeoutMs: 1000 };
  const credential = 'token=<redacted>;userid=123';
  const neteaseUrl = 'https://music.163.com/#/playlist?id=123456';
  const qqUrl = 'https://y.qq.com/n/ryqq/playlist/123456';

  /**
   * 默认成功路径：add_task 返回 task_id，首轮轮询 status=3 终态成功，
   * query_task 读回两首歌与一条未匹配，改名成功。
   * 响应形状为按库文档推断的合理结构（add_task 的任务 id 字段名、
   * status 响应字段路径、query_task 的歌曲/未匹配字段未经真机验证）。
   */
  function importApi(overrides: Partial<KugouApi> = {}): KugouApi {
    const statusFn =
      overrides.import_playlist !== undefined
        ? undefined
        : async () => ({
            status: 200,
            body: { status: 1, data: [{ task_id: 'task-1', status: 3, listid: '777' }] },
            cookie: [],
          });
    return makeApi({
      import_playlist: async (params) => {
        const operation = params?.operation;
        if (operation === 'add_task') {
          return { status: 200, body: { status: 1, data: { task_id: 'task-1' } }, cookie: [] };
        }
        if (operation === 'query_task_status') {
          return statusFn!();
        }
        if (operation === 'query_task') {
          return {
            status: 200,
            body: {
              status: 1,
              data: {
                listid: '777',
                listname: '原歌单名',
                songs: [
                  { hash: 'ABC123', songname: '晴天', singername: '周杰伦', album_name: 'Jay' },
                  { hash: 'DEF456', songname: '稻香', singername: '周杰伦', album_name: '稻香' },
                ],
                missed: [{ songname: '不存在之歌', singername: '虚构艺人' }],
              },
            },
            cookie: [],
          };
        }
        throw { status: 400, body: { error_msg: `不支持的操作: ${String(operation)}` }, cookie: [] };
      },
      // 改名需解析歌单索引：列表里含刚导入的歌单
      user_playlist: async () => ({
        status: 200,
        body: { data: { info: [{ listid: '777', name: '原歌单名', type: 0, total_ver: 0 }] } },
        cookie: [],
      }),
      ...overrides,
    });
  }

  it('链接导入成功全流程：建任务→轮询成功→读回歌曲与未匹配→改名', async () => {
    const addTaskFn = vi.fn(async () => ({
      status: 200,
      body: { status: 1, data: { task_id: 'task-1' } },
      cookie: [],
    }));
    const updateFn = vi.fn(async () => ({ status: 200, body: {}, cookie: [] }));
    const onPoll = vi.fn();
    const api = importApi({
      import_playlist: async (params) => {
        if (params?.operation === 'add_task') return addTaskFn(params);
        const fallback = importApi();
        return fallback.import_playlist!(params);
      },
      playlist_update: updateFn,
    });
    const result = await new KugouAdapter(api, DEVICE).importPlaylistFromLink(
      credential,
      neteaseUrl,
      '目标歌单名',
      { ...fast, onPoll },
    );
    expect(addTaskFn).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'add_task', task_type: 0, url: neteaseUrl }),
    );
    expect(result.playlistId).toBe('777');
    expect(result.matchedCount).toBe(2);
    expect(result.unmatchedCount).toBe(1);
    expect(result.songs?.map((s) => s.id)).toEqual(['abc123', 'def456']);
    expect(result.songs?.map((s) => s.title)).toEqual(['晴天', '稻香']);
    expect(result.renamed).toBe(true);
    expect(updateFn).toHaveBeenCalledWith(
      expect.objectContaining({ listid: '777', name: '目标歌单名' }),
    );
    expect(onPoll).toHaveBeenCalled();
  });

  it('QQ 歌单链接同样可导入', async () => {
    const result = await new KugouAdapter(importApi(), DEVICE).importPlaylistFromLink(
      credential,
      qqUrl,
      '目标歌单名',
      fast,
    );
    expect(result.playlistId).toBe('777');
    expect(result.matchedCount).toBe(2);
  });

  it('建任务直接返回歌单 id：跳过轮询直接读回', async () => {
    const statusFn = vi.fn(async () => ({ status: 200, body: {}, cookie: [] }));
    const api = importApi({
      import_playlist: async (params) => {
        if (params?.operation === 'add_task') {
          return { status: 200, body: { status: 1, data: { listid: '777' } }, cookie: [] };
        }
        if (params?.operation === 'query_task_status') return statusFn(params);
        const fallback = importApi();
        return fallback.import_playlist!(params);
      },
    });
    const result = await new KugouAdapter(api, DEVICE).importPlaylistFromLink(
      credential,
      neteaseUrl,
      '目标歌单名',
      fast,
    );
    expect(result.playlistId).toBe('777');
    expect(statusFn).not.toHaveBeenCalled();
    expect(result.songs).toHaveLength(2);
  });

  it('任务失败：状态 >=10 抛中文错误', async () => {
    const api = importApi({
      import_playlist: async (params) => {
        if (params?.operation === 'add_task') {
          return { status: 200, body: { status: 1, data: { task_id: 'task-1' } }, cookie: [] };
        }
        if (params?.operation === 'query_task_status') {
          return {
            status: 200,
            body: {
              status: 1,
              data: [{ task_id: 'task-1', status: 12, msg: '链接无法识别' }],
            },
            cookie: [],
          };
        }
        const fallback = importApi();
        return fallback.import_playlist!(params);
      },
    });
    await expect(
      new KugouAdapter(api, DEVICE).importPlaylistFromLink(credential, neteaseUrl, '目标歌单名', fast),
    ).rejects.toThrow('服务端导入失败');
  });

  it('轮询超时：一直处理中直到超时抛错', async () => {
    const api = importApi({
      import_playlist: async (params) => {
        if (params?.operation === 'add_task') {
          return { status: 200, body: { status: 1, data: { task_id: 'task-1' } }, cookie: [] };
        }
        if (params?.operation === 'query_task_status') {
          return {
            status: 200,
            body: { status: 1, data: [{ task_id: 'task-1', status: 1 }] },
            cookie: [],
          };
        }
        const fallback = importApi();
        return fallback.import_playlist!(params);
      },
    });
    await expect(
      new KugouAdapter(api, DEVICE).importPlaylistFromLink(credential, neteaseUrl, '目标歌单名', {
        pollIntervalMs: 5,
        timeoutMs: 30,
      }),
    ).rejects.toThrow('超时');
  });

  it('非法 URL：非网易云/QQ 歌单链接抛错且不发请求', async () => {
    const importFn = vi.fn(async () => ({ status: 200, body: {}, cookie: [] }));
    const api = importApi({ import_playlist: importFn });
    await expect(
      new KugouAdapter(api, DEVICE).importPlaylistFromLink(
        credential,
        'https://open.spotify.com/playlist/abc',
        '目标歌单名',
        fast,
      ),
    ).rejects.toThrow('仅支持网易云 / QQ 音乐歌单链接');
    expect(importFn).not.toHaveBeenCalled();
  });

  it('响应结构异常：建任务无 taskId 抛错', async () => {
    const api = importApi({
      import_playlist: async (params) => {
        if (params?.operation === 'add_task') {
          return { status: 200, body: { status: 1, data: {} }, cookie: [] };
        }
        const fallback = importApi();
        return fallback.import_playlist!(params);
      },
    });
    await expect(
      new KugouAdapter(api, DEVICE).importPlaylistFromLink(credential, neteaseUrl, '目标歌单名', fast),
    ).rejects.toThrow('未拿到导入任务');
  });

  it('读回结构无法识别：只返回歌单 id，不编造数量与清单', async () => {
    const api = importApi({
      import_playlist: async (params) => {
        if (params?.operation === 'query_task') {
          return { status: 200, body: { status: 1, data: {} }, cookie: [] };
        }
        const fallback = importApi();
        return fallback.import_playlist!(params);
      },
    });
    const result = await new KugouAdapter(api, DEVICE).importPlaylistFromLink(
      credential,
      neteaseUrl,
      '目标歌单名',
      fast,
    );
    expect(result.playlistId).toBe('777');
    expect(result.songs).toBeUndefined();
    expect(result.matchedCount).toBeUndefined();
    expect(result.unmatchedCount).toBeUndefined();
  });

  it('改名失败不影响任务：返回 renamed=false，歌单 id 仍在', async () => {
    const api = importApi({
      playlist_update: async () => {
        throw { status: 502, body: { error_msg: '改名失败' }, cookie: [] };
      },
    });
    const result = await new KugouAdapter(api, DEVICE).importPlaylistFromLink(
      credential,
      neteaseUrl,
      '目标歌单名',
      fast,
    );
    expect(result.playlistId).toBe('777');
    expect(result.renamed).toBe(false);
  }, 15000);

  it('URL 准入判断：仅网易云/QQ 歌单链接放行', () => {
    expect(isKugouImportLinkSupported('https://music.163.com/#/playlist?id=123456')).toBe(true);
    expect(isKugouImportLinkSupported('https://music.163.com/playlist?id=123456')).toBe(true);
    expect(isKugouImportLinkSupported('https://y.qq.com/n/ryqq/playlist/123456')).toBe(true);
    expect(isKugouImportLinkSupported('https://m.y.qq.com/n/ryqq/playlist/123456')).toBe(true);
    expect(isKugouImportLinkSupported('https://open.spotify.com/playlist/abc')).toBe(false);
    expect(isKugouImportLinkSupported('https://music.163.com/#/song?id=123')).toBe(false);
    expect(isKugouImportLinkSupported('https://y.qq.com/n/ryqq/album/123')).toBe(false);
    expect(isKugouImportLinkSupported('not a url')).toBe(false);
  });
});
