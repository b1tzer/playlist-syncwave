import { ipcMain } from 'electron';
import { logCenter } from '../logging/logCenter';
import { encyclopediaService, songDetailService } from '../services';
import { isValidEntityId } from '../encyclopediaService';
import type { EncyclopediaConfirmRequest, EncyclopediaQuery } from '@core/models/encyclopedia';
import type { SongDetailRequest } from '@core/models/songDetail';

/** IPC 边界可选字段校验：undefined 或字符串（渲染层输入一律视为不可信） */
const isOptionalString = (v: unknown): boolean => v === undefined || typeof v === 'string';

/** 百科查询与歌曲详情补充 IPC */
export function registerEncyclopediaIpc(): void {
  const ipcLog = logCenter.logger('ipc');

  ipcMain.handle('encyclopedia:lookup', (_event, query: EncyclopediaQuery) =>
    ipcLog.time(
      'encyclopedia.lookup',
      async () => {
        if (
          typeof query !== 'object' ||
          query === null ||
          typeof query.platform !== 'string' ||
          (query.kind !== 'singer' && query.kind !== 'album') ||
          typeof query.name !== 'string' ||
          !query.name.trim() ||
          !isOptionalString(query.id) ||
          !isOptionalString(query.albumId) ||
          !isOptionalString(query.albumMid)
        ) {
          throw new Error('无效的百科查询参数');
        }
        return encyclopediaService.lookup(query);
      },
      { platform: query?.platform, kind: query?.kind, name: query?.name },
      'debug',
    ),
  );

  ipcMain.handle('encyclopedia:confirm', (_event, req: EncyclopediaConfirmRequest) =>
    ipcLog.time(
      'encyclopedia.confirm',
      async () => {
        if (
          typeof req !== 'object' ||
          req === null ||
          typeof req.platform !== 'string' ||
          (req.kind !== 'singer' && req.kind !== 'album') ||
          typeof req.name !== 'string' ||
          !req.name.trim() ||
          !isValidEntityId(req.entityId) ||
          typeof req.entityName !== 'string' ||
          !req.entityName
        ) {
          throw new Error('无效的百科纠偏参数');
        }
        encyclopediaService.confirm(req);
      },
      { platform: req?.platform, kind: req?.kind, name: req?.name },
      'debug',
    ),
  );

  ipcMain.handle('song-detail:lookup', (_event, request: SongDetailRequest) =>
    ipcLog.time(
      'song-detail.lookup',
      async () => {
        if (
          typeof request !== 'object' ||
          request === null ||
          typeof request.platform !== 'string' ||
          typeof request.songId !== 'string' ||
          !request.songId ||
          !isOptionalString(request.title) ||
          !isOptionalString(request.artist) ||
          (request.identifiers !== undefined &&
            (typeof request.identifiers !== 'object' ||
              request.identifiers === null ||
              !isOptionalString(request.identifiers.songMid) ||
              !isOptionalString(request.identifiers.albumMid) ||
              !isOptionalString(request.identifiers.albumId)))
        ) {
          throw new Error('无效的歌曲详情参数');
        }
        return songDetailService.lookup(request);
      },
      { platform: request?.platform, songId: request?.songId },
      'debug',
    ),
  );
}
