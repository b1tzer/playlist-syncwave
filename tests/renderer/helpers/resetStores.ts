import { initialAppState, useAppStore } from '../../../src/renderer/src/stores/appStore';
import { useToastStore } from '../../../src/renderer/src/stores/toastStore';

/**
 * 重置渲染层 store 到初始状态。
 * 重要：zustand store 是模块级单例——vitest 跨测试文件天然隔离（各自独立模块注册表），
 * 但同一文件内多个用例共享同一实例，必须 beforeEach 显式重置，防止状态跨用例泄漏。
 * 新增 store 在此追加重置。
 */
export function resetStores(): void {
  useToastStore.setState({ toasts: [], seq: 0, taskCardIds: new Map() });
  useAppStore.setState(initialAppState);
}
