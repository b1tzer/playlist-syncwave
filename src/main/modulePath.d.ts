/** electron-vite `?modulePath` 导入：默认导出子进程入口打包产物路径（utilityProcess.fork 用） */
declare module '*?modulePath' {
  const modulePath: string;
  export default modulePath;
}
