// Windows 上 Node/libuv 无法对文件系统路径做 AF_UNIX listen（EACCES, errno -4092），
// 所以连接器在 win32 必须改用命名管道；POSIX 仍然用 ~/.dsh 下的 unix socket。
// 服务端（deepseek/index.js，DSH 侧）与客户端（catalog.js、bridge 探针）必须算出同一条路径，
// 因此默认路径只在这里定义一次。
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PIPE_PREFIX = '\\\\.\\pipe\\';

export const isWindows = process.platform === 'win32';

// 命名管道名在 Windows 上是扁平全局命名空间，按当前用户分段避免同机多账号互相撞名。
function pipeName(baseName, env) {
  const user = String(env.USERNAME || env.USER || homedir() || 'default').replace(/[^A-Za-z0-9._-]/g, '-');
  return `${PIPE_PREFIX}connector-suite-${baseName}-${user}`;
}

export function isPipePath(path) {
  const value = String(path || '');
  return /^\\\\[.?]\\pipe\\/i.test(value) || /^\/\/[.?]\/pipe\//i.test(value);
}

// env 变量优先；否则 win32 用命名管道、POSIX 用 ~/.dsh/<baseName>。
export function defaultSocketPath(envVar, baseName, env = process.env) {
  const override = String(env?.[envVar] || '').trim();
  if (override) return override;
  if (isWindows) return pipeName(baseName, env || process.env);
  return join(homedir(), '.dsh', baseName);
}

// 管道没有可 stat 的文件系统节点：有服务监听时 existsSync 为 true，关闭后回到 false，
// 正好等价于「socket 文件存在且是 socket」。POSIX 保留原来的 isSocket 判定。
export function socketExists(path) {
  if (isPipePath(path)) return existsSync(path);
  try { return statSync(path).isSocket(); } catch { return false; }
}
