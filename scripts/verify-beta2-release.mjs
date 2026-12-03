import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, verify } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const owner = 'ABDO-TECK';
const feed = 'pos-desktop-updates';
const repository = owner + '/' + feed;
const branch = 'refs/heads/codex/beta-0.0.15-beta.2-release';
const stable = '0.0.14';
const baseline = '0.0.15-beta.1';
const target = '0.0.15-beta.2';
const tag = 'v' + target;
const checksumName = 'SHA256SUMS.txt';
const notesName = 'release-notes.md';
const artifactName = 'beta2-signed-release';
const productionKey = readFileSync(new URL('../update_public_key.pem', import.meta.url));
const preserved = JSON.parse(readFileSync(new URL('../baselines/beta2-preserved-releases.json', import.meta.url)));
const transits = [
  { from: stable, to: target, channel: 'beta', repo: feed },
  { from: target, to: stable, channel: 'stable', repo: 'pos-desktop' },
].flatMap(route => ['delta', 'full'].map(type => ({
  ...route, type, stem: 'transition-' + route.from + '-to-' + route.channel + '-' + route.to + '-' + type,
})));
const assetNames = [
  'shell-manifest.json', 'shell-manifest.sig', 'shell-delta.zip',
  'shell-binary.json', 'shell-binary.signature', 'shell-binary.bin',
  'deployment-inventory.json', 'source-provenance.json', notesName,
  'channel-transitions.json', 'channel-transitions.sig',
  ...transits.flatMap(({ stem }) => ['.json', '.sig', '.zip'].map(extension => stem + extension)),
].sort();

const [, , mode, assetsRoot, stageRunId, downloadsRoot] = process.argv;
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.equal(process.env.GITHUB_REPOSITORY, repository);
assert.equal(process.env.GITHUB_REF, branch);
assert.equal(process.env.GITHUB_ACTOR_ID, '201360260');
assert.match(process.env.SOURCE_SHA ?? '', /^[a-f0-9]{40}$/);
assert.match(process.env.GITHUB_SHA ?? '', /^[a-f0-9]{40}$/);

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trimEnd();
}

function api(resource, args = []) {
  return JSON.parse(gh(['api', resource, ...args]));
}

function existingReleases() {
  for (const receipt of preserved) {
    const endpoint = 'repos/' + owner + '/' + receipt.repo;
    const release = api(endpoint + '/releases/' + receipt.route);
    assert.deepEqual({
      id: release.id, tag: release.tag_name, target: release.target_commitish,
      draft: release.draft, prerelease: release.prerelease,
    }, {
      id: receipt.id, tag: receipt.tag, target: receipt.target,
      draft: receipt.draft, prerelease: receipt.prerelease,
    }, 'Release metadata changed in ' + receipt.repo + '/' + receipt.route);
    const refs = api(endpoint + '/git/matching-refs/tags/' + receipt.tag);
    assert.deepEqual(refs.find(ref => ref.ref === 'refs/tags/' + receipt.tag)?.object, receipt.tag_object);
    const byName = new Map(release.assets.map(asset => [asset.name, asset]));
    assert.equal(release.assets.length, receipt.assets.length);
    for (const asset of receipt.assets) {
      const actual = byName.get(asset.name);
      assert(actual && actual.state === 'uploaded');
      assert.deepEqual(
        { id: actual.id, size: actual.size, digest: actual.digest },
        { id: asset.id, size: asset.size, digest: asset.digest },
        'Existing release asset changed: ' + receipt.tag + '/' + asset.name,
      );
    }
  }
  console.log('Verified both stable latest pointers, beta.1 and all their existing asset identities.');
}

function betaTag() {
  const refs = api('repos/' + repository + '/git/matching-refs/tags/' + tag);
  return refs.find(ref => ref.ref === 'refs/tags/' + tag)?.object;
}

function betaRelease() {
  const pages = api('repos/' + repository + '/releases?per_page=100', ['--paginate', '--slurp']);
  const matches = pages.flat().filter(release => release.tag_name === tag);
  assert(matches.length <= 1, 'More than one beta.2 release exists.');
  return matches[0];
}

if (mode === 'preflight') {
  existingReleases();
  assert(!betaTag() && !betaRelease(), 'Expected no beta.2 tag or release before staging.');
  process.exit(0);
}

assert(['freeze', 'verify', 'check-promotion', 'dry-run', 'publish', 'public'].includes(mode));
assert.match(stageRunId ?? '', /^[1-9][0-9]*$/);
const localStage = ['freeze', 'verify'].includes(mode);
let producerSha = process.env.GITHUB_SHA;
let approval;
if (!localStage) {
  approval = JSON.parse(readFileSync(new URL('../baselines/beta2-approved-stage.json', import.meta.url)));
  assert.equal(approval.run_id, stageRunId);
  assert.equal(approval.source_sha, process.env.SOURCE_SHA);
  assert.match(approval.workflow_sha, /^[a-f0-9]{40}$/);
  assert.match(approval.artifact_id, /^[1-9][0-9]*$/);
  assert.match(approval.artifact_sha256, /^[a-f0-9]{64}$/);
  assert.match(approval.checksums_sha256, /^[a-f0-9]{64}$/);
  producerSha = approval.workflow_sha;
}

if (mode === 'check-promotion') {
  existingReleases();
  const run = api('repos/' + repository + '/actions/runs/' + stageRunId);
  assert.equal(run.path, '.github/workflows/delta-release.yml');
  assert.equal(run.head_branch, branch.slice('refs/heads/'.length));
  assert.equal(run.head_sha, producerSha);
  assert.equal(run.head_repository.full_name, repository);
  assert.equal(run.event, 'workflow_dispatch');
  assert.equal(run.conclusion, 'success');
  assert.equal(run.actor.id, 201360260);
  assert.equal(run.triggering_actor.id, 201360260);
  const { jobs } = api('repos/' + repository + '/actions/runs/' + stageRunId + '/jobs');
  assert.equal(jobs.filter(job => job.name === 'Stage signed beta.2 and verify on Windows' && job.conclusion === 'success').length, 1);
  const artifact = api('repos/' + repository + '/actions/artifacts/' + approval.artifact_id);
  assert.equal(artifact.name, artifactName);
  assert.equal(artifact.expired, false);
  assert.equal(String(artifact.workflow_run.id), stageRunId);
  assert.equal(artifact.workflow_run.head_sha, producerSha);
  assert.equal(artifact.digest, 'sha256:' + approval.artifact_sha256);
  if (process.env.OPERATION === 'publish') {
    assert.match(approval.dry_run_id, /^[1-9][0-9]*$/);
    assert.match(approval.dry_run_workflow_sha, /^[a-f0-9]{40}$/);
    const dryRun = api('repos/' + repository + '/actions/runs/' + approval.dry_run_id);
    assert.equal(dryRun.path, run.path);
    assert.equal(dryRun.head_branch, run.head_branch);
    assert.equal(dryRun.head_sha, approval.dry_run_workflow_sha);
    assert.equal(dryRun.head_repository.full_name, repository);
    assert.equal(dryRun.event, 'workflow_dispatch');
    assert.equal(dryRun.conclusion, 'success');
    assert.equal(dryRun.actor.id, 201360260);
    assert.equal(dryRun.triggering_actor.id, 201360260);
    const dryRunJobs = api('repos/' + repository + '/actions/runs/' + approval.dry_run_id + '/jobs');
    assert.equal(dryRunJobs.jobs.filter(job => job.name === 'Dry-run promotion with read-only access' && job.conclusion === 'success').length, 1);
    const receipt = api('repos/' + repository + '/contents/baselines/beta2-approved-stage.json?ref=' + dryRun.head_sha);
    assert.equal(receipt.encoding, 'base64');
    const dryRunApproval = JSON.parse(Buffer.from(receipt.content, 'base64'));
    for (const field of ['run_id', 'source_sha', 'workflow_sha', 'artifact_id', 'artifact_sha256', 'checksums_sha256']) {
      assert.equal(dryRunApproval[field], approval[field], 'The dry-run verified different bytes: ' + field);
    }
  }
  process.exit(0);
}

function read(name) {
  return readFileSync(path.join(assetsRoot, name));
}

function hashBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function hashFile(file) {
  const hasher = createHash('sha256');
  for await (const chunk of createReadStream(file)) hasher.update(chunk);
  return hasher.digest('hex');
}

function signedJson(dataName, signatureName) {
  const raw = read(dataName);
  const base64 = read(signatureName).toString().trim();
  const signature = Buffer.from(base64, 'base64');
  assert.equal(signature.toString('base64'), base64, 'Invalid signature encoding: ' + signatureName);
  assert(verify('RSA-SHA256', raw, productionKey, signature), 'Invalid production signature: ' + dataName);
  return JSON.parse(raw);
}

const required = mode === 'freeze' ? assetNames : [...assetNames, checksumName].sort();
const entries = readdirSync(assetsRoot, { withFileTypes: true });
assert(entries.every(entry => entry.isFile()), 'Expected only ordinary release asset files.');
assert.deepEqual(entries.map(entry => entry.name).sort(), required);
const assets = new Map();
for (const name of required) {
  const file = path.join(assetsRoot, name);
  const size = statSync(file).size;
  assert(size > 0 && Number.isSafeInteger(size), 'Unexpected asset size: ' + name);
  assets.set(name, { sha256: await hashFile(file), size });
}
const checksums = assetNames.map(name => assets.get(name).sha256 + '  ' + name).join('\n') + '\n';

const provenance = JSON.parse(read('source-provenance.json'));
const stableReceipt = preserved.find(release => release.repo === 'pos-desktop');
const beta1Receipt = preserved.find(release => release.tag === 'v' + baseline);
const receiptHash = (receipt, name) => receipt.assets.find(asset => asset.name === name).digest.slice(7);
const stableInventory = receiptHash(stableReceipt, 'deployment-inventory.json');
assert.deepEqual(provenance, {
  format: 1, tag, source_repository: owner + '/pos-desktop', source_sha: process.env.SOURCE_SHA,
  baseline_beta_tag: beta1Receipt.tag, baseline_beta_source_sha: '1cade27190cc7ed81456a86a174fc6f35f46ae62',
  baseline_beta_inventory_sha256: receiptHash(beta1Receipt, 'deployment-inventory.json'),
  setup_tag: stableReceipt.tag, setup_source_sha: stableReceipt.tag_object.sha,
  setup_sha256: receiptHash(stableReceipt, 'POS-Desktop-Setup-' + stable + '.exe'),
  setup_inventory_sha256: stableInventory,
  updates_workflow_sha: producerSha, stage_run_id: stageRunId,
});
const deployment = JSON.parse(read('deployment-inventory.json'));
assert.equal(deployment.format, 1);
assert.equal(deployment.version, target);

const manifest = signedJson('shell-manifest.json', 'shell-manifest.sig');
assert.deepEqual(
  [manifest.format, manifest.operation, manifest.purpose, manifest.from_version, manifest.from_channel,
    manifest.from_native_version, manifest.version, manifest.native_version, manifest.channel, manifest.prerelease, manifest.migrations],
  [2, 'shell_delta', 'regular', baseline, 'beta', stable, target, stable, 'beta', true, []],
);
assert.deepEqual(manifest.source_data_compatibility, manifest.data_compatibility);
assert.deepEqual(manifest.source_native_shell, manifest.target_native_shell);
for (const [name, inventory] of Object.entries(deployment.files)) {
  assert.deepEqual(inventory, manifest.target_inventory.files['resources/app.asar.unpacked/' + name], 'Deployment inventory mismatch: ' + name);
}
const canonical = assets.get('shell-delta.zip');
assert.equal(manifest.package.asset, 'shell-delta.zip');
assert.deepEqual({ sha256: manifest.package.sha256, size: manifest.package.size }, canonical);
const binary = signedJson('shell-binary.json', 'shell-binary.signature');
assert.equal(binary.format, 1);
assert.equal(binary.manifest_sha256, assets.get('shell-manifest.json').sha256);
assert.deepEqual({ sha256: binary.sha256, size: binary.size }, assets.get('shell-binary.bin'));
const binaryWire = binary.size + assets.get('shell-binary.json').size + assets.get('shell-binary.signature').size;
assert(binaryWire < canonical.size, 'The complete binary transport must be smaller than the canonical ZIP.');

const index = signedJson('channel-transitions.json', 'channel-transitions.sig');
assert.equal(index.carrier_tag, tag);
assert.equal(index.format, 1);
assert.deepEqual(index.entries.map(entry => entry.descriptor).sort(), transits.map(route => route.stem + '.json').sort());
const betaInventory = assets.get('deployment-inventory.json').sha256;
for (const route of transits) {
  const entry = index.entries.find(candidate => candidate.descriptor === route.stem + '.json');
  assert.equal(entry.signature, route.stem + '.sig');
  assert.equal(entry.descriptor_sha256, assets.get(entry.descriptor).sha256);
  const descriptor = signedJson(entry.descriptor, entry.signature);
  for (const record of [entry, descriptor]) {
    assert.deepEqual(
      [record.from_version, record.version, record.channel, record.type, record.source_inventory_sha256],
      [route.from, route.to, route.channel, route.type, route.from === stable ? stableInventory : betaInventory],
    );
  }
  assert.equal(descriptor.target_inventory_sha256, route.to === stable ? stableInventory : betaInventory);
  assert.equal(descriptor.target_repo, route.repo);
  assert.equal(descriptor.target_tag, 'v' + route.to);
  assert.equal(descriptor.shell_sha256, manifest.source_native_shell.sha256);
  assert.deepEqual(descriptor.data_compatibility, manifest.data_compatibility);
  assert.equal(descriptor.package.asset, route.stem + '.zip');
  assert.deepEqual({ sha256: descriptor.package.sha256, size: descriptor.package.size }, assets.get(descriptor.package.asset));
}

if (mode === 'freeze') {
  writeFileSync(path.join(assetsRoot, checksumName), checksums, { flag: 'wx' });
}
if (mode !== 'freeze') {
  assert.equal(read(checksumName).toString(), checksums, 'Staged release asset bytes changed.');
}
console.log('Canonical ZIP: ' + canonical.size + ' bytes. Signed binary transport: ' + binaryWire +
  ' bytes. Savings: ' + (100 * (canonical.size - binaryWire) / canonical.size).toFixed(2) + '%.');
console.log('SHA-256 for staged checksum file: ' + hashBytes(checksums));
if (localStage) process.exit(0);

assert.equal(assets.get(checksumName).sha256, approval.checksums_sha256);
existingReleases();
// The feed tag records publication; source-provenance.json still records the artifact producer.
const publishSha = approval.release_target_sha;
assert.match(publishSha, /^[a-f0-9]{40}$/);
const tagObject = { type: 'commit', sha: publishSha, url: 'https://api.github.com/repos/' + repository + '/git/commits/' + publishSha };
const title = 'POS Desktop v' + target;
const normalizedNotes = text => text.replaceAll('\r\n', '\n').trimEnd();

function verifyRelease(release, draft, complete) {
  assert.equal(release.tag_name, tag);
  assert.equal(release.name, title);
  assert.equal(release.target_commitish, publishSha);
  assert.equal(release.draft, draft);
  assert.equal(release.prerelease, true);
  assert.equal(normalizedNotes(release.body), normalizedNotes(read(notesName).toString()));
  const seen = new Set();
  for (const asset of release.assets) {
    assert(!seen.has(asset.name), 'Duplicate release asset: ' + asset.name);
    const expected = assets.get(asset.name);
    assert(expected, 'Unexpected release asset: ' + asset.name);
    assert.equal(asset.state, 'uploaded');
    assert.equal(asset.digest, 'sha256:' + expected.sha256, 'Published digest mismatch: ' + asset.name);
    assert.equal(asset.size, expected.size);
    if (!draft) {
      assert.equal(asset.browser_download_url, 'https://github.com/' + repository + '/releases/download/' + tag + '/' + asset.name);
    }
    seen.add(asset.name);
  }
  if (complete) assert.equal(seen.size, assets.size);
  return seen;
}

if (mode === 'dry-run') {
  assert(!betaTag() && !betaRelease(), 'Beta.2 already has a tag or release.');
  console.log('The approved artifact is ready for read-only promotion verification.');
  process.exit(0);
}
const releasesEndpoint = 'repos/' + repository + '/releases';
if (approval.release_id !== undefined) assert.match(approval.release_id, /^[1-9][0-9]*$/);
let release = approval.release_id ? api(releasesEndpoint + '/' + approval.release_id) : betaRelease();
if (approval.release_id) assert.equal(String(release.id), approval.release_id);
if (mode === 'publish') {
  const existingTagRef = betaTag();
  if (existingTagRef) assert.deepEqual(existingTagRef, tagObject);
  if (!release) {
    assert(!existingTagRef, 'Beta.2 tag already exists without a release.');
    const repo = api('repos/' + repository);
    const defaultHead = api('repos/' + repository + '/git/ref/heads/' + repo.default_branch);
    assert.deepEqual(defaultHead.object, tagObject, 'The approved feed tag target differs from the default branch head.');
    release = api(releasesEndpoint, ['--method', 'POST', '-f', 'tag_name=' + tag,
      '-f', 'target_commitish=' + publishSha, '-f', 'name=' + title, '-f', 'body=' + read(notesName).toString(),
      '-F', 'draft=true', '-F', 'prerelease=true', '-f', 'make_latest=false']);
  }
  if (release.draft) {
    const uploaded = verifyRelease(release, true, false);
    const endpoint = releasesEndpoint + '/' + release.id;
    for (const name of required.filter(name => !uploaded.has(name))) {
      const upload = 'https://uploads.github.com/' + endpoint + '/assets?name=' + encodeURIComponent(name);
      api(upload, ['--method', 'POST', '-H', 'Content-Type: application/octet-stream', '--input', path.join(assetsRoot, name)]);
    }
    verifyRelease(api(endpoint), true, true);
    existingReleases();
    gh(['api', '--method', 'PATCH', endpoint, '-F', 'draft=false', '-F', 'prerelease=true', '-f', 'make_latest=false']);
    release = api(endpoint);
  }
}
assert(release, 'Expected a public beta.2 release.');
verifyRelease(release, false, true);
assert.deepEqual(betaTag(), tagObject);
assert(downloadsRoot && !existsSync(downloadsRoot), 'Expected a fresh public download directory.');
mkdirSync(downloadsRoot);
gh(['release', 'download', tag, '--repo', repository, '--pattern', '*', '--dir', downloadsRoot]);
assert.deepEqual(readdirSync(downloadsRoot).sort(), required);
for (const [name, expected] of assets) {
  assert.equal(await hashFile(path.join(downloadsRoot, name)), expected.sha256, 'Public download mismatch: ' + name);
}
existingReleases();
console.log('Verified the public beta.2 prerelease and every downloaded asset.');
console.log(release.html_url);
