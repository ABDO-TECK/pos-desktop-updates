import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const [, , mode, evidencePath, assetsRoot] = process.argv;
assert(['staged', 'live'].includes(mode));
const report = JSON.parse(readFileSync(evidencePath, 'utf8').replace(/^\uFEFF/, ''));
const manifestRaw = readFileSync(path.join(assetsRoot, 'shell-manifest.json'));
const manifest = JSON.parse(manifestRaw);
const size = name => statSync(path.join(assetsRoot, name)).size;
const payload = size('shell-binary.bin');
const overhead = size('shell-binary.json') + size('shell-binary.signature');
const canonical = size('shell-delta.zip');

assert.equal(report.mode, mode);
assert.equal(report.passed, true);
assert.equal(report.manifest_sha256, createHash('sha256').update(manifestRaw).digest('hex'));
assert.deepEqual(
  [report.source.app, report.source.native, report.source.inventory_sha256],
  [manifest.from_version, manifest.from_native_version, manifest.source_inventory_sha256],
);
assert.deepEqual(
  [report.target.app, report.target.native, report.target.inventory_sha256],
  [manifest.version, manifest.native_version, manifest.target_inventory_sha256],
);
assert(report.source.business_record_id);
assert.equal(report.source.business_record_id, report.target.business_record_id);
assert(report.apply_job_id);
assert(Number.isSafeInteger(report.supervisor.source_pid) && report.supervisor.source_pid > 0);
assert(Number.isSafeInteger(report.supervisor.candidate_pid) && report.supervisor.candidate_pid > 0);
assert.notEqual(report.supervisor.source_pid, report.supervisor.candidate_pid);
assert.equal(report.supervisor.outcome, 'completed');
assert.equal(report.target.health, 'ok');
const health = report.supervisor.candidate_health;
assert.deepEqual([health.version, health.native_version, health.php, health.database, health.window_visible],
  [manifest.version, manifest.native_version, true, true, true]);
assert(['workspace', 'sign-in', 'password-change'].includes(health.ui));

const transport = report.transport;
assert.equal(transport.selection, 'binary_delta');
assert.equal(transport.binary_payload_bytes, payload);
assert.equal(transport.binary_overhead_bytes, overhead);
assert.equal(transport.binary_total_bytes, payload + overhead);
assert.equal(transport.canonical_format2_zip_bytes, canonical);
assert.equal(transport.savings_bytes, canonical - payload - overhead);
assert(transport.savings_bytes > 0);
assert.equal(transport.canonical_zip_requested, false);
assert.equal(transport.proof, mode === 'staged' ? 'staged_release_io' : 'public_tls_wire_and_product_job');
console.log('Verified ' + mode + ' installed app and shell identities, preserved business record and applied binary transport.');
