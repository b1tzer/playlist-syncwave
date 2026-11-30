import { BrowserWindow } from 'electron';

/** 广播歌单缓存后台刷新结果到所有窗口（渲染层按 platform/playlistId 过滤） */
export function broadcastPlaylistRefresh(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }
}
