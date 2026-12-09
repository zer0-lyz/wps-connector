import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { existsSync, watch } from "node:fs";
import { registrationMatchesContract, repairWpsRegistration } from "../../scripts/wps-registration-repair.js";

const host = process.env.WPS_CONNECTOR_ADDIN_HOST || "127.0.0.1";
const port = Number(process.env.WPS_CONNECTOR_ADDIN_PORT || 3891);
const runtimeRoot = process.env.WPS_CONNECTOR_RUNTIME_ROOT || join(homedir(), ".local/share/wps-connector/runtime");
const rootDir = process.env.WPS_CONNECTOR_ADDIN_ROOT || join(runtimeRoot, "apps/wps-addin");

// WPS rewrites publish.xml / authaddin.json a few seconds after wps.exe or et.exe starts and
// flips the connector rows back to enable="enable_dev". A one-shot post-install repair is
// undone on the next document open, so the add-in server keeps the registration pinned to the
// deployed contract for as long as it runs.
const registrationWatchEnabled = process.env.WPS_CONNECTOR_REGISTRATION_WATCH !== "off";
const jsaddonsDir = process.env.WPS_JSADDONS_DIR || join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "kingsoft", "wps", "jsaddons");
const contractPath = process.env.WPS_ADDIN_CONTRACT || join(runtimeRoot, "config", "windows-addin-contract.json");
const registrationBackupRoot = process.env.WPS_JSADDONS_BACKUP_ROOT
  || join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Connector Suite", "backups", "wps-jsaddons");
let repairTimer = null;
let repairs = 0;

function repairNow(reason) {
  try {
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
    const result = repairWpsRegistration({ contractPath, jsaddonsDir, backupDir: join(registrationBackupRoot, `watch-${stamp}`), stamp });
    if (result.changed) {
      repairs += 1;
      console.error(`[wps-addin] repaired WPS registration (${reason}); repairs=${repairs}`);
    }
  } catch (error) {
    console.error(`[wps-addin] registration repair skipped (${reason}): ${error?.message || error}`);
  }
}

function scheduleRepair(reason) {
  if (!registrationWatchEnabled || repairTimer) return;
  // WPS writes the file in several bursts; repair once the dust settles.
  repairTimer = setTimeout(() => {
    repairTimer = null;
    if (!registrationMatchesContract({ contractPath, jsaddonsDir })) repairNow(reason);
  }, 1500);
  if (typeof repairTimer.unref === "function") repairTimer.unref();
}

function startRegistrationWatch() {
  if (!registrationWatchEnabled || !existsSync(jsaddonsDir) || !existsSync(contractPath)) return;
  scheduleRepair("startup");
  try {
    watch(jsaddonsDir, (_event, fileName) => {
      if (fileName && !/^(publish\.xml|authaddin\.json)$/.test(String(fileName))) return;
      scheduleRepair(`change:${fileName || "unknown"}`);
    });
  } catch (error) {
    console.error(`[wps-addin] registration watch unavailable: ${error?.message || error}`);
  }
}

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

function contentType(pathname) {
  const ext = pathname.includes(".") ? pathname.slice(pathname.lastIndexOf(".")) : ".html";
  return mimeTypes[ext] || "text/plain; charset=utf-8";
}

process.on("uncaughtException", (error) => {
  console.error(`[wps-addin] FATAL uncaughtException: ${error?.stack || error}`);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  console.error(`[wps-addin] FATAL unhandledRejection: ${reason?.stack || reason}`);
  process.exit(1);
});

async function sendAsset(res, relPath) {
  const isBinary = relPath.endsWith(".png");
  const body = await readFile(join(rootDir, relPath), isBinary ? undefined : "utf8");
  res.writeHead(200, { "content-type": contentType(relPath), "access-control-allow-origin": "*", "cache-control": "no-cache" });
  if (res.req?.method === "HEAD") return res.end();
  res.end(body);
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || `${host}:${port}`}`);
  const pathname = url.pathname;
  try {
    const safeMethod = req.method === "GET" || req.method === "HEAD";
    const paneRequest = pathname === "/index.html" && (url.searchParams.has("doc") || url.searchParams.has("session") || url.searchParams.has("view"));
    if (safeMethod && paneRequest) return sendAsset(res, "pane.html");
    if (safeMethod && (pathname === "/" || pathname === "/index.html" || pathname === "/runtime.html")) return sendAsset(res, "runtime.html");
    if (safeMethod && pathname === "/pane.html") return sendAsset(res, "pane.html");
    if (safeMethod && pathname === "/main.js") return sendAsset(res, "main.js");
    if (safeMethod && pathname === "/sourceFileMatcher.js") return sendAsset(res, "../../vendor/connector-shared/sourceFileMatcher.js");
    if (safeMethod && pathname === "/connectorSuiteUi.js") return sendAsset(res, "connectorSuiteUi.js");
    // Serve the host-neutral module directly so WPS and Office execute the
    // same table-settings UI and session-payload rules.
    if (safeMethod && pathname === "/shared/table-format-panel.js") return sendAsset(res, "../../vendor/connector-shared/modules/table-format-template/tableFormatPanel.js");
    if (safeMethod && pathname === "/tableFormatPanel.js") return sendAsset(res, "tableFormatPanel.js");
    if (safeMethod && pathname === "/ribbon.xml") return sendAsset(res, "ribbon.xml");
    if (safeMethod && pathname === "/icon.png") return sendAsset(res, "icon.png");
    if (safeMethod && pathname === "/images/connector.svg") return sendAsset(res, "images/connector.svg");
    if (safeMethod && pathname === "/images/agent.svg") return sendAsset(res, "images/agent.svg");
    if (safeMethod && pathname === "/images/js-debug.svg") return sendAsset(res, "images/js-debug.svg");
    if (req.method === "GET" && pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" });
      return res.end(JSON.stringify({
        ok: true,
        name: "wps-connector-addin",
        time: new Date().toISOString(),
        registration: {
          watching: registrationWatchEnabled,
          repairs,
          matchesContract: registrationMatchesContract({ contractPath, jsaddonsDir }),
          contractPath,
          jsaddonsDir,
        },
      }, null, 2));
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" });
    res.end("Not Found");
  } catch (error) {
    res.writeHead(500, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" });
    res.end(JSON.stringify({ ok: false, error: error.message }, null, 2));
  }
}

const server = createServer(handle);
server.on("error", (error) => {
  console.error(`[wps-addin] FATAL server error: ${error?.stack || error}`);
  process.exit(1);
});
server.listen(port, host, () => {
  console.error(`wps-connector addin server listening on http://${host}:${port}`);
  startRegistrationWatch();
});
