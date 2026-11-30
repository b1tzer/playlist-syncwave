import { BrowserWindow, nativeTheme } from 'electron';

/** 与 renderer/styles.css 的 --sw-surface 保持一致；拉伸时新暴露区域先由原生窗口填色，避免白边 */
export function windowBackgroundColor(): string {
  return nativeTheme.shouldUseDarkColors ? '#121318' : '#f7f7f9';
}

/** 主题切换时同步所有窗口原生底色（settings:set 与 nativeTheme.updated 共用） */
export function syncWindowBackground(): void {
  const color = windowBackgroundColor();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.setBackgroundColor(color);
  }
}
