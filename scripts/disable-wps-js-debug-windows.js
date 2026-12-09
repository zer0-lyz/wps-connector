#!/usr/bin/env node
// Windows counterpart of scripts/disable-wps-js-debug-mac.js: one-shot repair of the WPS
// add-in registration files. The always-on watcher lives in apps/wps-addin/server.js.
import { homedir } from "node:os";
import { join } from "node:path";
import { repairWpsRegistration } from "./wps-registration-repair.js";

const home = homedir();
const appData = process.env.APPDATA || join(home, "AppData", "Roaming");
const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
const jsaddonsDir = process.env.WPS_JSADDONS_DIR || join(appData, "kingsoft", "wps", "jsaddons");
const contractPath = process.env.WPS_ADDIN_CONTRACT
  || join(localAppData, "WPS Connector", "runtime", "config", "windows-addin-contract.json");
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
const backupDir = join(
  process.env.WPS_JSADDONS_BACKUP_ROOT || join(localAppData, "Connector Suite", "backups", "wps-jsaddons"),
  stamp,
);

try {
  console.log(JSON.stringify(repairWpsRegistration({ contractPath, jsaddonsDir, backupDir, stamp }), null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
  process.exit(1);
}
