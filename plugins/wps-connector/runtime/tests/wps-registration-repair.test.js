import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registrationMatchesContract, repairWpsRegistration } from '../scripts/wps-registration-repair.js';

// WPS rewrites publish.xml / authaddin.json itself when wps.exe or et.exe starts and flips the
// connector rows to enable="enable_dev" / mode 2. The repair must put them back to the deployed
// contract, and must report a healthy registration as matching.
const root = await mkdtemp(join(tmpdir(), 'wps-registration-'));
const jsaddonsDir = join(root, 'jsaddons');
const contractPath = join(root, 'windows-addin-contract.json');
const backupDir = join(root, 'backups', 'stamp');
const url = 'http://127.0.0.1:3891';
const icon = `${url}/images/connector.svg`;
await writeFileSync(contractPath, JSON.stringify({
  contractVersion: 1,
  url: `${url}/`,
  image: icon,
  icon,
  imageUrl: icon,
  enable: 'enable',
  debug: '',
  install: 'null',
  registrations: [
    { name: 'wps_connector_wps_binding_v7', type: 'wps' },
    { name: 'wps_connector_et_binding_v7', type: 'et' },
  ],
}, null, 2), 'utf8');

try {
  const first = repairWpsRegistration({ contractPath, jsaddonsDir, backupDir, stamp: 'test' });
  assert.equal(first.ok, true);
  assert.equal(first.publishChanged, true, 'a missing publish.xml must be created');
  assert.equal(first.authChanged, true, 'a missing authaddin.json must be created');
  assert.equal(registrationMatchesContract({ contractPath, jsaddonsDir }), true, 'a freshly repaired registration must match the contract');

  const repairedPublish = readFileSync(join(jsaddonsDir, 'publish.xml'), 'utf8');
  assert.ok(repairedPublish.includes('enable="enable"'), 'rows must be enabled, not dev');
  assert.ok(!repairedPublish.includes('enable_dev'), 'no dev-mode rows may remain');

  const idempotent = repairWpsRegistration({ contractPath, jsaddonsDir, backupDir: join(root, 'backups', 'stamp2'), stamp: 'test2' });
  assert.equal(idempotent.changed, false, 'a healthy registration must not be rewritten again');
  assert.equal(registrationMatchesContract({ contractPath, jsaddonsDir }), true);

  // Simulate what WPS does on host start.
  const rewritten = repairedPublish.replaceAll('enable="enable"', 'enable="enable_dev"');
  await writeFileSync(join(jsaddonsDir, 'publish.xml'), rewritten, 'utf8');
  assert.equal(registrationMatchesContract({ contractPath, jsaddonsDir }), false, 'a WPS-rewritten registration must not match the contract');

  const repaired = repairWpsRegistration({ contractPath, jsaddonsDir, backupDir: join(root, 'backups', 'stamp3'), stamp: 'test3' });
  assert.equal(repaired.publishChanged, true);
  assert.equal(registrationMatchesContract({ contractPath, jsaddonsDir }), true, 'the repair must restore the contract');

  const auth = JSON.parse(readFileSync(join(jsaddonsDir, 'authaddin.json'), 'utf8'));
  for (const [sectionName, name] of [['wps', 'wps_connector_wps_binding_v7'], ['et', 'wps_connector_et_binding_v7']]) {
    const entries = Object.entries(auth[sectionName]).filter(([key]) => key !== 'namelist');
    assert.equal(entries.length, 1, `${sectionName} must hold exactly one connector entry`);
    const [key, entry] = entries[0];
    assert.equal(entry.name, name);
    assert.equal(entry.mode, 1, 'mode must be the non-debug mode');
    assert.equal(entry.isload, false);
    assert.equal(entry.path, url);
    assert.ok(String(auth[sectionName].namelist).split(';').includes(key), 'namelist must reference the connector entry');
  }

  // A foreign add-in must survive the repair untouched.
  await writeFileSync(join(jsaddonsDir, 'publish.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<jsplugins>\n    <jspluginonline type="wps" name="other_addin" url="http://127.0.0.1:9999/" enable="enable" />\n</jsplugins>\n`, 'utf8');
  const withForeign = repairWpsRegistration({ contractPath, jsaddonsDir, backupDir: join(root, 'backups', 'stamp4'), stamp: 'test4' });
  assert.equal(withForeign.publishChanged, true);
  const finalPublish = readFileSync(join(jsaddonsDir, 'publish.xml'), 'utf8');
  assert.ok(finalPublish.includes('name="other_addin"'), 'foreign add-in rows must be preserved');
  assert.equal(registrationMatchesContract({ contractPath, jsaddonsDir }), true);

  console.log('wps registration repair tests ok');
} finally {
  await rm(root, { recursive: true, force: true });
}
