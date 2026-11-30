import { ipcMain } from 'electron';
import { logCenter } from '../logging/logCenter';
import {
  clearSyncTasks,
  listSyncTasks,
  reconcileStaleRunningTasks,
  removeSyncTask,
  upsertSyncTask,
} from '../syncHistoryService';
import {
  addLocalPlaylistSongs,
  createLocalPlaylist,
  deleteLocalPlaylist,
  getLocalPlaylistSongs,
  listLocalPlaylists,
  removeLocalPlaylistSongs,
  renameLocalPlaylist,
  updateLocalSongIdentifiers,
} from '../localPlaylistService';
import { importPlatformPlaylistToLocal } from '../localPlaylistImportService';
import { broadcastPlaylistRefresh } from '../broadcast';
import type { SyncTaskRecord } from '@core/models/sync';

/** 同步历史与本地歌单 IPC（应用数据的读写面） */
export function registerDataIpc(): void {
  const ipcLog = logCenter.logger('ipc');

  // --- 同步历史（SQLite 持久化）---

  ipcMain.handle('sync-history:list', () =>
    ipcLog.time(
      'sync-history.list',
      async () => {
        // 归因残留 running：不在活跃执行集合的「终态写回丢失」任务归为 interrupted，
        // 防止窗口 reload 后同步历史出现永不结束的「进行中」
        const reconciled = reconcileStaleRunningTasks();
        if (reconciled > 0) {
          ipcLog.info('sync-history.list', '已归因残留 running 任务', { count: reconciled });
        }
        return listSyncTasks();
      },
      undefined,
      'debug',
    ),
  );

  ipcMain.handle('sync-history:upsert', (_event, task: SyncTaskRecord) =>
    ipcLog.time(
      'sync-history.upsert',
      async () => {
        upsertSyncTask(task);
      },
      { taskId: task.id, status: task.status, progress: task.progress },
      // 进度更新时高频写入，完成日志降为 debug
      'debug',
    ),
  );

  ipcMain.handle('sync-history:remove', (_event, id: string) =>
    ipcLog.time(
      'sync-history.remove',
      async () => {
        removeSyncTask(id);
      },
      { taskId: id },
    ),
  );

  ipcMain.handle('sync-history:clear', () =>
    ipcLog.time('sync-history.clear', async () => {
      clearSyncTasks();
    }),
  );

  // --- 本地歌单库 ---

  ipcMain.handle('local-playlist:list', () =>
    ipcLog.time('local-playlist.list', async () => listLocalPlaylists(), undefined, 'debug'),
  );

  ipcMain.handle('local-playlist:create', (_event, name: unknown, songs: unknown) =>
    ipcLog.time('local-playlist.create', async () => createLocalPlaylist(name, songs), {
      songCount: Array.isArray(songs) ? songs.length : 0,
    }),
  );

  ipcMain.handle(
    'local-playlist:import-platform',
    (_event, platform: unknown, playlist: unknown, targetId?: unknown) =>
      ipcLog.time(
        'local-playlist.import-platform',
        async () => {
          const result = await importPlatformPlaylistToLocal(platform, playlist, targetId);
          broadcastPlaylistRefresh('local-playlist:changed', { id: result.playlist.id });
          return result;
        },
        { platform: String(platform ?? '') },
      ),
  );

  ipcMain.handle('local-playlist:rename', (_event, id: unknown, name: unknown) =>
    ipcLog.time(
      'local-playlist.rename',
      async () => {
        renameLocalPlaylist(id, name);
      },
      { id: String(id) },
    ),
  );

  ipcMain.handle('local-playlist:delete', (_event, id: unknown) =>
    ipcLog.time(
      'local-playlist.delete',
      async () => {
        deleteLocalPlaylist(id);
      },
      { id: String(id) },
    ),
  );

  ipcMain.handle('local-playlist:songs', (_event, id: unknown) =>
    ipcLog.time(
      'local-playlist.songs',
      async () => getLocalPlaylistSongs(id),
      { id: String(id) },
      'debug',
    ),
  );

  ipcMain.handle('local-playlist:add-songs', (_event, id: unknown, songs: unknown) =>
    ipcLog.time(
      'local-playlist.add-songs',
      async () => {
        addLocalPlaylistSongs(id, songs);
      },
      { id: String(id), count: Array.isArray(songs) ? songs.length : 0 },
    ),
  );

  ipcMain.handle('local-playlist:remove-songs', (_event, id: unknown, positions: unknown) =>
    ipcLog.time(
      'local-playlist.remove-songs',
      async () => {
        removeLocalPlaylistSongs(id, positions);
      },
      { id: String(id), count: Array.isArray(positions) ? positions.length : 0 },
    ),
  );

  ipcMain.handle(
    'local-playlist:update-song-identifiers',
    (_event, id: unknown, songId: unknown, identifiers: unknown) =>
      ipcLog.time(
        'local-playlist.update-song-identifiers',
        async () => {
          updateLocalSongIdentifiers(id, songId, identifiers);
        },
        { id: String(id), songId: String(songId) },
        'debug',
      ),
  );
}
