// 版本一致性回归：产品版本号在 10 个地方各写一份，改一处漏九处就会在
// 更新检查、pane 抬头、插件清单之间给出互相矛盾的版本。
// 这个测试只做一件事：把这些分散的副本钉在一起。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const runtime = process.env.RUNTIME_DIR || join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(runtime, rel), 'utf8');

let failed = 0;
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  | ' + detail : ''}`);
  if (!ok) failed++;
};

const pkg = JSON.parse(read('package.json'));
const VERSION = pkg.version;
check('package.json version 是 x.y.z', /^\d+\.\d+\.\d+$/.test(VERSION), VERSION);

const lock = JSON.parse(read('package-lock.json'));
check('package-lock.json 顶层 version 与 package.json 一致', lock.version === VERSION, `${lock.version} vs ${VERSION}`);
check('package-lock.json packages[""].version 与 package.json 一致', lock.packages?.['']?.version === VERSION, `${lock.packages?.['']?.version} vs ${VERSION}`);

const expect = (rel, pattern, label) => {
  const text = read(rel);
  const match = pattern.exec(text);
  check(`${label}（${rel}）`, match?.[1] === VERSION, match ? `got ${match[1]}, want ${VERSION}` : 'pattern not found');
};

expect('apps/bridge/server.js', /startConnectorPlatformHeartbeat\(\{ version: "([^"]+)" \}\)/, '心跳上报版本');
expect('apps/bridge/connectorPlatform.js', /adapter\.version \|\| "([^"]+)"/, '适配器默认版本');

console.log('');
expect('apps/wps-addin/pane.html', /const WPS_CONNECTOR_PANE_VERSION="([^"]+)";/, 'pane 抬头版本');
expect('apps/wps-addin/main.js', /const WPS_CONNECTOR_CLIENT_VERSION = "([^"]+)";/, '客户端版本');
expect('apps/wps-addin/connectorSuiteUi.js', /productVersion: "([^"]+)"/, 'pane UI productVersion');
expect('vendor/connector-shared/browserUiModel.js', /productVersion: "([^"]+)"/, '共享 UI productVersion');
expect('vendor/connector-shared/featureRegistry.js', /export const PRODUCT_VERSION = "([^"]+)";/, 'featureRegistry PRODUCT_VERSION');

const lockShared = JSON.parse(read('vendor/connector-shared/shared-lock.json'));
check('shared-lock.json productVersion 与 package.json 一致', lockShared.productVersion === VERSION, `${lockShared.productVersion} vs ${VERSION}`);

const plugin = JSON.parse(read('plugins/wps-connector/.codex-plugin/plugin.json'));
check('Codex 插件清单 version 与 package.json 一致', plugin.version === VERSION, `${plugin.version} vs ${VERSION}`);

const mirrorPkg = JSON.parse(read('plugins/wps-connector/runtime/package.json'));
check('插件镜像 package.json 与顶层一致', mirrorPkg.version === VERSION, `${mirrorPkg.version} vs ${VERSION}`);

const mcp = read('apps/mcp/server.js');
const mcpVersion = /serverInfo: \{ name: "wps-connector", version: "([^"]+)" \}/.exec(mcp)?.[1];
check('MCP serverInfo.version 与 package.json 一致（漏改历来在此）', mcpVersion === VERSION, `got ${mcpVersion}, want ${VERSION}`);

console.log('');
// build 串不是语义版本，但必须四处同步，否则 WPS 会拿旧缓存跑新代码。
const mainBuild = /const WPS_CONNECTOR_CLIENT_BUILD = "([^"]+)";/.exec(read('apps/wps-addin/main.js'))?.[1];
const paneBuild = /const WPS_CONNECTOR_PANE_BUILD="([^"]+)";/.exec(read('apps/wps-addin/pane.html'))?.[1];
check('main.js 与 pane.html 的 build 串一致', Boolean(mainBuild) && mainBuild === paneBuild, `${mainBuild} vs ${paneBuild}`);

// 缓存串由 build 派生：日期段的点去掉，末尾的 .N 保留（2026.12.01-x.1 -> 20261201-x.1）。
const queryBuild = mainBuild?.replace(/^(\d{4})\.(\d{2})\.(\d{2})/, '$1$2$3');
const paneHtml = read('apps/wps-addin/pane.html');
const runtimeHtml = read('apps/wps-addin/runtime.html');
const tagged = (html, file) => new RegExp(`${file.replaceAll('.', '\\.')}\\?v=([^"']+)`).exec(html)?.[1];

for (const file of ['connectorSuiteUi.js', 'sourceFileMatcher.js', 'main.js']) {
  const found = tagged(paneHtml, file);
  check(`pane.html 引用 ${file} 的缓存串与 build 一致`, found === queryBuild, `${found} vs ${queryBuild}`);
}
for (const file of ['connectorSuiteUi.js', 'main.js']) {
  const found = tagged(runtimeHtml, file);
  check(`runtime.html 引用 ${file} 的缓存串与 build 一致`, found === queryBuild, `${found} vs ${queryBuild}`);
}

check('镜像目录的 build 串与顶层一致',
  read('plugins/wps-connector/runtime/apps/wps-addin/main.js') === read('apps/wps-addin/main.js'), 'mirror main.js 与顶层字节一致');

console.log(failed ? `\nversion-consistency: ${failed} failed` : '\nversion-consistency test ok');
process.exit(failed ? 1 : 0);
