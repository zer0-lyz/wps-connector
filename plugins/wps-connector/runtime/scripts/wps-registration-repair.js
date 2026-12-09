// Shared WPS add-in registration repair, used by:
//   - scripts/disable-wps-js-debug-windows.js (one-shot, installer / manual)
//   - apps/wps-addin/server.js (watcher, because WPS rewrites the files while it runs)
//
// WPS rewrites publish.xml and authaddin.json a few seconds after wps.exe / et.exe start and
// flips the connector rows it just loaded to enable="enable_dev" / mode 2. mac repairs this
// once after deployment; on Windows the hosts stay open, so a one-shot repair is undone
// again on the next document open and the installer contract check fails afterwards.
import { existsSync, copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";

const connectorNamePrefix = "wps_connector_";

function isConnectorItem(item) {
  return item && typeof item === "object" && String(item.name || "").startsWith(connectorNamePrefix);
}

export function loadContract(contractPath) {
  if (!contractPath || !existsSync(contractPath)) throw new Error(`WPS add-in contract is missing: ${contractPath}`);
  const contract = JSON.parse(readFileSync(contractPath, "utf8"));
  const url = String(contract.url || "").replace(/\/$/, "");
  const registrations = Array.isArray(contract.registrations) ? contract.registrations : [];
  if (!url || !registrations.length) throw new Error(`WPS add-in contract is incomplete: ${contractPath}`);
  return { url, icon: contract.icon || `${url}/images/connector.svg`, registrations, raw: contract };
}

function moveLegacyBackups(jsaddonsDir, backupDir) {
  if (!existsSync(jsaddonsDir)) return 0;
  mkdirSync(backupDir, { recursive: true });
  let moved = 0;
  for (const name of readdirSync(jsaddonsDir)) {
    if (!/^(publish\.xml|authaddin\.json|jsaddinblockhost\.ini)\.bak-/.test(name) && !name.startsWith("wps-connector-disabled-")) continue;
    const source = join(jsaddonsDir, name);
    const target = join(backupDir, name);
    if (existsSync(target)) continue;
    renameSync(source, target);
    moved += 1;
  }
  return moved;
}

function normalizePublishXml({ jsaddonsDir, contract, backup }) {
  const path = join(jsaddonsDir, "publish.xml");
  const before = existsSync(path)
    ? readFileSync(path, "utf8")
    : '<?xml version="1.0" encoding="UTF-8"?>\n<jsplugins>\n</jsplugins>\n';
  if (existsSync(path)) backup(path);
  let after = before
    .replace(/enable="enable_dev"/g, 'enable="enable"')
    .replace(/debug="code"/g, 'debug=""')
    .replace(/\s*<jspluginonline\b(?=[^>]*name="wps_connector_[^"]+")[^>]*\/?>(?:<\/jspluginonline>)?/g, "");
  const entries = contract.registrations.map((registration) =>
    `    <jspluginonline type="${registration.type}" image="${contract.icon}" name="${registration.name}" debug="${contract.raw.debug ?? ""}" icon="${contract.icon}" enable="${contract.raw.enable ?? "enable"}" install="${contract.raw.install ?? "null"}" imageUrl="${contract.icon}" url="${contract.url}/"/>`,
  ).join("\n");
  if (/<\/jsplugins>\s*$/.test(after)) {
    after = after.replace(/\s*<\/jsplugins>\s*$/, `\n${entries}\n</jsplugins>\n`);
  } else {
    after = `<?xml version="1.0" encoding="UTF-8"?>\n<jsplugins>\n${entries}\n</jsplugins>\n`;
  }
  if (after !== before) writeFileSync(path, after, "utf8");
  return after !== before;
}

function normalizeAuthAddin({ jsaddonsDir, contract, backup, stamp }) {
  const path = join(jsaddonsDir, "authaddin.json");
  if (existsSync(path)) backup(path);
  const original = existsSync(path) ? readFileSync(path, "utf8") : null;
  let data = { et: { namelist: "" }, wps: { namelist: "" } };
  if (original !== null) {
    try {
      data = JSON.parse(original);
    } catch {
      copyFileSync(path, `${path}.bak-${stamp}-invalid-json`);
    }
  }
  const definitions = {};
  for (const registration of contract.registrations) definitions[String(registration.type)] = String(registration.name);
  for (const sectionName of ["et", "wps"]) {
    if (!data[sectionName] || typeof data[sectionName] !== "object") data[sectionName] = { namelist: "" };
    const section = data[sectionName];
    const name = definitions[sectionName];
    const desiredKey = name ? createHash("sha256").update(`${name}|${contract.url}`).digest("hex").slice(0, 32) : "";
    // Drop connector rows WPS added or renamed, but keep the current key in place so a healthy
    // file is not rewritten just because of key ordering.
    for (const [key, item] of Object.entries(section)) {
      if (key !== "namelist" && key !== desiredKey && isConnectorItem(item)) delete section[key];
    }
    if (!name) continue;
    const entry = {
      enable: true,
      icon: contract.icon,
      image: contract.icon,
      imageUrl: contract.icon,
      isload: false,
      md5: "",
      mode: 1,
      name,
      path: contract.url,
    };
    section[desiredKey] = entry;
    const current = String(section.namelist || "").split(";").filter(Boolean);
    const others = current.filter((existingKey) => section[existingKey] && !isConnectorItem(section[existingKey]));
    section.namelist = [...new Set([...others, desiredKey])].join(";");
  }
  const serialized = `${JSON.stringify(data, null, 4)}\n`;
  // Only the bytes matter: an idempotent run must not report a change.
  const changed = original === null || serialized !== original;
  if (changed) writeFileSync(path, serialized, "utf8");
  return changed;
}

export function repairWpsRegistration({ contractPath, jsaddonsDir, backupDir, stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12) }) {
  const contract = loadContract(contractPath);
  mkdirSync(jsaddonsDir, { recursive: true });
  const backups = new Set();
  const backup = (path) => {
    if (!existsSync(path)) return;
    mkdirSync(backupDir, { recursive: true });
    const backupPath = join(backupDir, basename(path));
    // Only keep the first copy per run: the watcher repairs many times and must not fill the disk.
    if (backups.has(backupPath) || existsSync(backupPath)) { backups.add(backupPath); return; }
    copyFileSync(path, backupPath);
    backups.add(backupPath);
  };
  const legacyBackupsMoved = moveLegacyBackups(jsaddonsDir, backupDir);
  const publishChanged = normalizePublishXml({ jsaddonsDir, contract, backup });
  const authChanged = normalizeAuthAddin({ jsaddonsDir, contract, backup, stamp });
  return { ok: true, jsaddonsDir, backupDir, contractPath, legacyBackupsMoved, publishChanged, authChanged, changed: publishChanged || authChanged };
}

export function registrationMatchesContract({ contractPath, jsaddonsDir }) {
  try {
    const contract = loadContract(contractPath);
    const publishPath = join(jsaddonsDir, "publish.xml");
    if (!existsSync(publishPath)) return false;
    const nodes = [...readFileSync(publishPath, "utf8").matchAll(/<jspluginonline\b([^>]*)\/?>/g)].map((match) =>
      Object.fromEntries([...match[1].matchAll(/([\w:-]+)="([^"]*)"/g)].map((attribute) => [attribute[1], attribute[2]])));
    return contract.registrations.every((registration) => nodes.filter((node) =>
      node.name === String(registration.name)
      && node.type === String(registration.type)
      && node.url === contract.raw.url
      && node.image === contract.raw.image
      && node.icon === contract.raw.icon
      && node.imageUrl === contract.raw.imageUrl
      && node.enable === String(contract.raw.enable ?? "enable")
      && node.debug === String(contract.raw.debug ?? "")
      && node.install === String(contract.raw.install ?? "null")).length === 1);
  } catch {
    return false;
  }
}
