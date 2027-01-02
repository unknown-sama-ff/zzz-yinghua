import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MAX_VERIFIED_MODELS,
  ensureParallaxModel,
  getVerifiedModelCacheSizeForTests,
  resetVerifiedModelCacheForTests,
  verifyCachedModelFile,
} from './model.js';

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function createTempDir(t) {
  const root = path.resolve('node_modules/.cache/parallax-model-tests');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'case-'));
  t.after(async () => {
    resetVerifiedModelCacheForTests();
    assert.ok(dir.startsWith(root + path.sep));
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function writeModelFixture(dir, name, content) {
  const file = path.join(dir, name);
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
  await fs.writeFile(file, buffer);
  const st = await fs.lstat(file, { bigint: true });
  const maxStatMs = Math.ceil(Number(st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs) / 1e6);
  return { file, size: buffer.length, checksum: sha256(buffer), maxStatMs };
}

test('aged valid model file hits cache on 2nd+ verification with zero re-reads using real wall clock', async (t) => {
  resetVerifiedModelCacheForTests();
  const dir = await createTempDir(t);
  const fixture = await writeModelFixture(dir, 'aged-real.onnx', Buffer.alloc(4096, 0x5a));
  // Wait strictly beyond the 2-second racy-stat guard in real wall-clock time so both mtimeNs and ctimeNs age naturally.
  await delay(2150);

  const readSpy = t.mock.method(fsSync, 'createReadStream');

  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum), true);
  assert.equal(readSpy.mock.callCount(), 1, 'cold verification hashes the file once');
  assert.equal(getVerifiedModelCacheSizeForTests(), 1);

  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum), true);
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum), true);
  assert.equal(readSpy.mock.callCount(), 1, 'warm verifications skip reading the file');

  // Different checksum for the same file path misses cache and fails closed.
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, '0'.repeat(64)), false);
  assert.equal(readSpy.mock.callCount(), 2);
});

test('fresh (<2s) file is not cached even after passing SHA-256, catching same-tick same-size in-place tamper immediately', async (t) => {
  resetVerifiedModelCacheForTests();
  const dir = await createTempDir(t);
  const original = Buffer.from('A'.repeat(1024));
  const fixture = await writeModelFixture(dir, 'fresh.onnx', original);
  const readSpy = t.mock.method(fsSync, 'createReadStream');

  // Verify immediately while <2s old (real Date.now).
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum), true);
  assert.equal(readSpy.mock.callCount(), 1);
  assert.equal(getVerifiedModelCacheSizeForTests(), 0, 'fresh file must not populate cache');

  // Backdating mtime alone via utimes leaves ctime fresh (<2s), so it still must not populate cache.
  const past = new Date(Date.now() - 10_000);
  await fs.utimes(fixture.file, past, past);
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum), true);
  assert.equal(readSpy.mock.callCount(), 2);
  assert.equal(getVerifiedModelCacheSizeForTests(), 0, 'utimes-backdated file with fresh ctime must not populate cache');

  // Even if hashing itself spans past the 2s threshold, preStat age before hashing still blocks caching.
  let nowCalls = 0;
  const advancingClock = () => (nowCalls++ === 0 ? fixture.maxStatMs + 500 : fixture.maxStatMs + 5000);
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: advancingClock }), true);
  assert.equal(readSpy.mock.callCount(), 3);
  assert.equal(getVerifiedModelCacheSizeForTests(), 0, 'file aged only during hashing must not populate cache');

  // Same-tick, same-size in-place overwrite (preserving inode and size) is caught immediately on the next check.
  const handle = await fs.open(fixture.file, 'r+');
  try {
    const tampered = Buffer.from('B'.repeat(1024));
    await handle.write(tampered, 0, tampered.length, 0);
  } finally {
    await handle.close();
  }
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum), false);
  assert.equal(readSpy.mock.callCount(), 4, 'tampered fresh file is re-hashed and rejected immediately');
  assert.equal(getVerifiedModelCacheSizeForTests(), 0);
});

test('future file timestamps never populate or hit the cache', async (t) => {
  resetVerifiedModelCacheForTests();
  const dir = await createTempDir(t);
  const fixture = await writeModelFixture(dir, 'future.onnx', Buffer.from('future-model-bytes'));
  const readSpy = t.mock.method(fsSync, 'createReadStream');

  const behindClock = () => fixture.maxStatMs - 5000;
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: behindClock }), true);
  assert.equal(readSpy.mock.callCount(), 1);
  assert.equal(getVerifiedModelCacheSizeForTests(), 0);

  // Populate normally with aged clock, then simulate clock jumping backwards before stat timestamps.
  const agedClock = () => fixture.maxStatMs + 5000;
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: agedClock }), true);
  assert.equal(getVerifiedModelCacheSizeForTests(), 1);
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: behindClock }), true);
  assert.equal(readSpy.mock.callCount(), 3, 'clock regression invalidates cache and re-hashes');
  assert.equal(getVerifiedModelCacheSizeForTests(), 0);
});

test('symlink pointing to a valid model bypasses cache and still passes full SHA-256 verification', async (t) => {
  resetVerifiedModelCacheForTests();
  const dir = await createTempDir(t);
  const target = await writeModelFixture(dir, 'target.onnx', Buffer.from('valid-symlink-target-payload'));
  const readSpy = t.mock.method(fsSync, 'createReadStream');

  // 1) Deterministic symlink-lstat test (runs on every OS, including Windows without symlink privileges):
  // First cache a regular file, then simulate that path becoming a symlink.
  const agedNow = () => target.maxStatMs + 5000;
  assert.equal(await verifyCachedModelFile(target.file, target.size, target.checksum, { now: agedNow }), true);
  assert.equal(readSpy.mock.callCount(), 1);
  assert.equal(getVerifiedModelCacheSizeForTests(), 1);

  const realLstat = fs.lstat.bind(fs);
  const lstatMock = t.mock.method(fs, 'lstat', async (p, opts) => {
    const st = await realLstat(p, opts);
    return {
      ...st,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      isFile: () => false,
      isSymbolicLink: () => true,
    };
  });

  assert.equal(await verifyCachedModelFile(target.file, target.size, target.checksum, { now: agedNow }), true);
  assert.equal(readSpy.mock.callCount(), 2, 'symlink bypasses cache and runs full SHA-256');
  assert.equal(getVerifiedModelCacheSizeForTests(), 0, 'symlink deletes prior cached entry and never caches');

  assert.equal(await verifyCachedModelFile(target.file, target.size, target.checksum, { now: agedNow }), true);
  assert.equal(readSpy.mock.callCount(), 3, 'subsequent symlink check also runs full SHA-256');
  assert.equal(getVerifiedModelCacheSizeForTests(), 0);
  lstatMock.mock.restore();

  // 2) Real OS symlink check (always runs on Linux/macOS CI and Developer-Mode Windows).
  const linkPath = path.join(dir, 'model-link.onnx');
  let createdRealSymlink = false;
  try {
    await fs.symlink(target.file, linkPath, 'file');
    createdRealSymlink = true;
  } catch (error) {
    if (error?.code !== 'EPERM' || process.platform !== 'win32') throw error;
  }
  if (createdRealSymlink) {
    const linkStat = await fs.lstat(linkPath, { bigint: true });
    assert.equal(linkStat.isSymbolicLink(), true);
    const linkAgedNow = () => Math.ceil(Number(linkStat.ctimeNs) / 1e6) + 5000;
    const beforeCalls = readSpy.mock.callCount();
    assert.equal(await verifyCachedModelFile(linkPath, target.size, target.checksum, { now: linkAgedNow }), true);
    assert.equal(await verifyCachedModelFile(linkPath, target.size, target.checksum, { now: linkAgedNow }), true);
    assert.equal(readSpy.mock.callCount(), beforeCalls + 2, 'real OS symlink bypasses cache on every verification');
    assert.equal(getVerifiedModelCacheSizeForTests(), 0);
  }
});

test('mutating mtime, content, size, or deleting a cached file invalidates cache and catches corruption', async (t) => {
  resetVerifiedModelCacheForTests();
  const dir = await createTempDir(t);
  const original = Buffer.from('M'.repeat(2048));
  const fixture = await writeModelFixture(dir, 'mutable.onnx', original);
  const agedNow = () => fixture.maxStatMs + 60_000;
  const readSpy = t.mock.method(fsSync, 'createReadStream');

  // Populate and confirm warm hit.
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: agedNow }), true);
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: agedNow }), true);
  assert.equal(readSpy.mock.callCount(), 1);
  assert.equal(getVerifiedModelCacheSizeForTests(), 1);

  // Mutating mtime alone invalidates the cached signature and forces a re-hash.
  const shiftedMtime = new Date(fixture.maxStatMs - 5000);
  await fs.utimes(fixture.file, shiftedMtime, shiftedMtime);
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: agedNow }), true);
  assert.equal(readSpy.mock.callCount(), 2, 'mtime mutation forces full re-hash');

  // Re-populate with fresh clock after utimes, then corrupt in-place with the exact same size.
  const stAfterUtimes = await fs.lstat(fixture.file, { bigint: true });
  const agedAfterUtimes = () => Math.ceil(Number(stAfterUtimes.ctimeNs) / 1e6) + 60_000;
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: agedAfterUtimes }), true);
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: agedAfterUtimes }), true);
  const readsBeforeTamper = readSpy.mock.callCount();

  // Delay slightly so mtime/ctime tick advances when overwriting.
  await delay(20);
  const corrupted = Buffer.from('X'.repeat(2048));
  await fs.writeFile(fixture.file, corrupted);
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: agedAfterUtimes }), false);
  assert.equal(readSpy.mock.callCount(), readsBeforeTamper + 1, 'same-size corruption invalidates cache and fails SHA-256');
  assert.equal(getVerifiedModelCacheSizeForTests(), 0);

  // Restore valid file, cache it, then mutate size.
  await fs.writeFile(fixture.file, original);
  const stRestored = await fs.lstat(fixture.file, { bigint: true });
  const agedRestored = () => Math.ceil(Number(stRestored.ctimeNs) / 1e6) + 60_000;
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: agedRestored }), true);
  assert.equal(getVerifiedModelCacheSizeForTests(), 1);

  await fs.appendFile(fixture.file, Buffer.from('extra'));
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: agedRestored }), false);
  assert.equal(getVerifiedModelCacheSizeForTests(), 0, 'size mutation invalidates cache immediately');

  // Restore, cache, then unlink (ENOENT).
  await fs.writeFile(fixture.file, original);
  const stBeforeDelete = await fs.lstat(fixture.file, { bigint: true });
  const agedBeforeDelete = () => Math.ceil(Number(stBeforeDelete.ctimeNs) / 1e6) + 60_000;
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: agedBeforeDelete }), true);
  assert.equal(getVerifiedModelCacheSizeForTests(), 1);

  await fs.unlink(fixture.file);
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: agedBeforeDelete }), false);
  assert.equal(getVerifiedModelCacheSizeForTests(), 0, 'deleted file invalidates cache immediately');
});

test('MAX_VERIFIED_MODELS = 16 cap evicts the oldest entry cleanly', async (t) => {
  resetVerifiedModelCacheForTests();
  assert.equal(MAX_VERIFIED_MODELS, 16);
  const dir = await createTempDir(t);
  const fixtures = [];
  for (let i = 0; i < MAX_VERIFIED_MODELS + 1; i++) {
    fixtures.push(await writeModelFixture(dir, `model-${i}.onnx`, Buffer.from(`model-payload-${i}`)));
  }
  const maxStatMs = Math.max(...fixtures.map((f) => f.maxStatMs));
  const agedNow = () => maxStatMs + 10_000;
  const readSpy = t.mock.method(fsSync, 'createReadStream');

  // Fill cache to exact capacity (0..15).
  for (let i = 0; i < MAX_VERIFIED_MODELS; i++) {
    const f = fixtures[i];
    assert.equal(await verifyCachedModelFile(f.file, f.size, f.checksum, { now: agedNow }), true);
  }
  assert.equal(getVerifiedModelCacheSizeForTests(), MAX_VERIFIED_MODELS);
  assert.equal(readSpy.mock.callCount(), MAX_VERIFIED_MODELS);

  // Adding the 17th entry (index 16) evicts the oldest entry (index 0).
  const overflow = fixtures[MAX_VERIFIED_MODELS];
  assert.equal(await verifyCachedModelFile(overflow.file, overflow.size, overflow.checksum, { now: agedNow }), true);
  assert.equal(getVerifiedModelCacheSizeForTests(), MAX_VERIFIED_MODELS);
  assert.equal(readSpy.mock.callCount(), MAX_VERIFIED_MODELS + 1);

  // Entries 1..16 all remain cached (0 additional reads).
  for (let i = 1; i <= MAX_VERIFIED_MODELS; i++) {
    const f = fixtures[i];
    assert.equal(await verifyCachedModelFile(f.file, f.size, f.checksum, { now: agedNow }), true);
  }
  assert.equal(readSpy.mock.callCount(), MAX_VERIFIED_MODELS + 1, 'remaining 16 entries hit cache without re-reading');

  // Entry 0 was evicted and must re-hash on next verification.
  assert.equal(await verifyCachedModelFile(fixtures[0].file, fixtures[0].size, fixtures[0].checksum, { now: agedNow }), true);
  assert.equal(readSpy.mock.callCount(), MAX_VERIFIED_MODELS + 2, 'evicted oldest entry re-hashes on next verification');
  assert.equal(getVerifiedModelCacheSizeForTests(), MAX_VERIFIED_MODELS);
});

test('in-flight stat change during hashing prevents caching even when SHA-256 passes', async (t) => {
  resetVerifiedModelCacheForTests();
  const dir = await createTempDir(t);
  const fixture = await writeModelFixture(dir, 'inflight.onnx', Buffer.from('stable-bytes-but-touched-mid-hash'));
  const agedNow = () => fixture.maxStatMs + 60_000;
  const realCreateReadStream = fsSync.createReadStream.bind(fsSync);
  let mutated = false;
  const readSpy = t.mock.method(fsSync, 'createReadStream', (p, opts) => {
    const stream = realCreateReadStream(p, opts);
    if (!mutated) {
      mutated = true;
      const shifted = new Date(fixture.maxStatMs - 2000);
      fsSync.utimesSync(fixture.file, shifted, shifted);
    }
    return stream;
  });

  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: agedNow }), true);
  assert.equal(readSpy.mock.callCount(), 1);
  assert.equal(getVerifiedModelCacheSizeForTests(), 0, 'preStat !== postStat must not populate cache');

  // Next verification must re-hash because nothing was cached.
  assert.equal(await verifyCachedModelFile(fixture.file, fixture.size, fixture.checksum, { now: agedNow }), true);
  assert.equal(readSpy.mock.callCount(), 2);
});

test('ensureParallaxModel rejects invalid configured model without leaving cache entries', async (t) => {
  resetVerifiedModelCacheForTests();
  const dir = await createTempDir(t);
  const bad = path.join(dir, 'bad.onnx');
  await fs.writeFile(bad, Buffer.from('not-a-valid-model'));
  const previous = process.env.PUZZLE_LAYER_MODEL_PATH;
  process.env.PUZZLE_LAYER_MODEL_PATH = bad;
  t.after(() => {
    if (previous === undefined) delete process.env.PUZZLE_LAYER_MODEL_PATH;
    else process.env.PUZZLE_LAYER_MODEL_PATH = previous;
  });

  await assert.rejects(() => ensureParallaxModel(dir), /分层模型文件缺失或校验失败/);
  assert.equal(getVerifiedModelCacheSizeForTests(), 0);
});
