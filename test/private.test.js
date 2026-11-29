// Private photos: out of every view and every route until a browser unlocks them with the PIN,
// then in Private only. The PIN: its rules, too many wrong ones, a session that locks itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { Library } from '../src/db.js';
import { Indexer } from '../src/indexer.js';
import { createApp } from '../src/server.js';
import { exportLibrary } from '../src/export.js';
import { MANIFEST, manifestMeta } from '../src/manifest.js';
import { PrivateLock, COOKIE } from '../src/private.js';

async function tmpDir(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'photobox-private-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  return tmp;
}

const asked = (cookie = '') => ({ headers: { cookie } });

test('a PIN is 4 to 8 digits; the right one unlocks, a wrong one doesn\'t, and changing it takes the current one', async (t) => {
  const dir = await tmpDir(t);
  const lock = new PrivateLock(dir);
  assert.equal(lock.hasPin(), false);
  assert.throws(() => lock.unlock('1234'), { status: 409 });
  for (const bad of ['123', '123456789', '12a4', '', null, 1234]) assert.throws(() => lock.setPin(bad), { status: 400 }, String(bad));

  const first = lock.setPin('2580');
  assert.equal(lock.hasPin(), true);
  assert.ok(lock.isUnlocked(asked(`other=1; ${COOKIE}=${first}`)), 'choosing it unlocks');
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'private.json'), 'utf8'));
  assert.ok(!JSON.stringify(saved).includes('2580'), 'only a hash of it is kept');
  assert.equal((await fs.stat(path.join(dir, 'private.json'))).mode & 0o777, 0o600);

  assert.throws(() => lock.unlock('2581'), { status: 403, message: 'Wrong PIN' });
  const token = lock.unlock('2580');
  assert.ok(lock.isUnlocked(asked(`${COOKIE}=${token}`)));
  assert.ok(!lock.isUnlocked(asked(`${COOKIE}=nonsense`)));
  assert.ok(!lock.isUnlocked(asked()));

  assert.throws(() => lock.setPin('1357', '0000'), { status: 403 });
  assert.throws(() => lock.setPin('1357'), { status: 403 });
  lock.setPin('1357', '2580');
  assert.ok(!lock.isUnlocked(asked(`${COOKIE}=${token}`)), 'a new PIN ends the sessions of the old one');
  assert.throws(() => lock.unlock('2580'), { status: 403 });
  assert.ok(lock.unlock('1357'));
  lock.lock(token);

  // The way back in when it's forgotten (photobox private --forget-pin): photos stay private, the next unlock chooses one.
  lock.resetPin();
  assert.equal(lock.hasPin(), false);
  assert.ok(new PrivateLock(dir).setPin('8642'));
});

test('five wrong PINs in a row mean a wait, longer for every one after; a session locks itself when not used', async (t) => {
  let now = 1_000_000;
  const lock = new PrivateLock(await tmpDir(t), { idleMs: 60_000, now: () => now });
  lock.setPin('2580');
  for (let i = 0; i < 4; i++) assert.throws(() => lock.unlock('0000'), { status: 403 });
  assert.ok(lock.unlock('2580'), 'the right one resets the count');
  for (let i = 0; i < 5; i++) assert.throws(() => lock.unlock('0000'), { status: 403 });
  assert.throws(() => lock.unlock('2580'), { status: 429, retryAfter: 30 }, 'not even the right one while it waits');
  now += 30_001;
  assert.throws(() => lock.unlock('0000'), { status: 403 });
  assert.throws(() => lock.unlock('2580'), { status: 429, retryAfter: 60 }, 'twice as long');
  now += 60_001;
  const token = lock.unlock('2580');

  const req = asked(`${COOKIE}=${token}`);
  now += 59_000;
  assert.ok(lock.isUnlocked(req), 'in use: it stays open');
  now += 59_000;
  assert.ok(lock.isUnlocked(req));
  now += 60_001;
  assert.ok(!lock.isUnlocked(req), 'not used for a while: locked');
  assert.ok(!lock.isUnlocked(req), 'and stays locked');
});

async function host(t) {
  const tmp = await tmpDir(t);
  const config = loadConfig({ dataDir: path.join(tmp, 'data'), backupDir: path.join(tmp, 'Photos') });
  const library = new Library(config.dbPath);
  const indexer = new Indexer(library, config);
  const privacy = new PrivateLock(config.dataDir);
  const watcher = { watchSource() {}, async unwatch() {} };
  const server = await new Promise((resolve) => {
    const s = http.createServer(createApp({ library, indexer, watcher, config, privacy }));
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    library.close();
  });
  /** A browser: it keeps the cookie the host gives it. */
  const browser = () => {
    let cookie = '';
    return async (method, url, body) => {
      const res = await fetch(`http://localhost:${server.address().port}${url}`, {
        method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
        body: body && JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return { status: res.status, json: await res.json().catch(() => null) };
    };
  };
  const source = library.addSource(path.join(tmp, 'src'));
  await fs.mkdir(source.path);
  const add = async (name, extra = {}) => {
    const sha256 = createHash('sha256').update(name).digest('hex');
    await fs.writeFile(path.join(source.path, name), name);
    const id = library.insertMedia({ hash: sha256, sha256, kind: name.endsWith('.mp4') ? 'video' : 'image', filename: name,
      takenAt: Date.parse('2024-03-07T14:15:44Z') + library.stats().photos * 1000, localTime: '2024-03-07 14:15:44', dateSource: 'exif', bytes: name.length, ...extra });
    library.upsertFile({ path: path.join(source.path, name), sourceId: source.id, mediaId: id, albumIds: [library.albumId('Trip', source.id)], size: name.length, mtime: 0 });
    return id;
  };
  return { tmp, config, library, indexer, browser, add };
}

test("private photos are in Private only, for a browser that unlocked it; to any other they aren't there at all", async (t) => {
  const { library, browser, add } = await host(t);
  const a = await add('a.jpg');
  const b = await add('b.jpg');
  const clip = await add('b.mp4');
  library.db.prepare('UPDATE media SET live_of = ? WHERE id = ?').run(b, clip);
  const mine = browser(); // unlocks Private
  const other = browser(); // never does

  assert.deepEqual((await mine('POST', '/api/media/private', { ids: [b], private: true })).json, { error: 'Choose a PIN first', pin: false });
  assert.deepEqual((await mine('GET', '/api/private')).json, { available: true, pin: false, unlocked: false, idleMs: 300_000 });
  assert.equal((await mine('POST', '/api/private/pin', { pin: '12' })).status, 400);
  assert.equal((await mine('POST', '/api/private/pin', { pin: '2580' })).status, 200);
  assert.equal((await mine('GET', '/api/private')).json.unlocked, true);
  assert.equal((await other('GET', '/api/private')).json.unlocked, false);

  // Making a photo private only takes a PIN to exist: the other browser can, without unlocking.
  const made = await other('POST', '/api/media/private', { ids: [b], private: true });
  assert.deepEqual(made.json.ids, [b]);
  assert.equal(library.media(clip).private, 1, "a live photo's clip goes along");

  const timeline = async (who, view = 'all') => (await who('GET', `/api/timeline?view=${view}`)).json.items?.map((i) => i.id);
  for (const who of [mine, other]) {
    assert.deepEqual(await timeline(who), [a], 'not in Photos, unlocked or not');
    for (const view of ['favorites', 'archive']) assert.deepEqual(await timeline(who, view), []);
    const months = (await who('GET', '/api/months')).json;
    assert.deepEqual(months.map((m) => m.count), [1]);
    const status = (await who('GET', '/api/status')).json;
    assert.deepEqual([status.stats.photos, status.stats.files], [1, 1], 'the counts leave them out');
    assert.deepEqual((await who('GET', '/api/albums')).json.map((x) => [x.name, x.count, x.cover]), [['Trip', 1, a]]);
  }

  // Locked: every way to the photo answers as if there were none.
  assert.deepEqual([(await other('GET', '/api/timeline?view=private')).status, (await other('GET', '/api/months?view=private')).status], [423, 423]);
  for (const url of [`/api/media/${b}`, `/api/media/${b}/thumb`, `/api/media/${b}/full`, `/api/media/${b}/live`, `/api/media/${clip}/full`]) {
    assert.equal((await other('GET', url)).status, 404, url);
  }
  assert.equal((await other('POST', `/api/media/${b}/favorite`, { favorite: true })).status, 404);
  assert.equal((await other('POST', `/api/media/${b}/reveal`, {})).status, 404);
  assert.deepEqual((await other('POST', '/api/media/files', { ids: [a, b] })).json.files, [path.join(library.source(1).path, 'a.jpg')]);
  assert.equal((await other('POST', '/api/media/private', { ids: [b], private: false })).status, 423, 'taking it out needs it unlocked');
  assert.equal(library.media(b).private, 1);

  // Unlocked: in Private, and the photo is there.
  assert.deepEqual(await timeline(mine, 'private'), [b]);
  assert.equal((await mine('GET', `/api/media/${b}`)).json.filename, 'b.jpg');
  assert.equal((await mine('GET', `/api/media/${b}/full`)).status, 200);
  assert.deepEqual((await mine('POST', '/api/media/files', { ids: [b] })).json.files, [path.join(library.source(1).path, 'b.jpg')]);

  // Locking ends it; the right PIN opens it again, a wrong one doesn't.
  assert.equal((await mine('POST', '/api/private/lock', {})).json.unlocked, false);
  assert.equal((await mine('GET', '/api/timeline?view=private')).status, 423);
  assert.equal((await mine('POST', '/api/private/unlock', { pin: '1111' })).status, 403);
  assert.equal((await mine('POST', '/api/private/unlock', { pin: '2580' })).status, 200);

  // Out of Private: back where it was, its clip too.
  assert.deepEqual((await mine('POST', '/api/media/private', { ids: [b], private: false })).json.ids, [b]);
  assert.deepEqual(await timeline(other), [b, a].sort((x, y) => library.media(y).taken_at - library.media(x).taken_at));
  assert.equal(library.media(clip).private, 0);
});

test('deleting leaves out private photos while locked: one asked for is not found, several go without it', async (t) => {
  const { library, indexer, browser, add, config } = await host(t);
  const a = await add('a.jpg');
  const b = await add('b.jpg');
  const lock = browser();
  await lock('POST', '/api/private/pin', { pin: '2580' });
  await lock('POST', '/api/media/private', { ids: [b], private: true });
  await lock('POST', '/api/private/lock', {});
  // A host with deleting: what the route asks of it is all that matters here.
  const asked = [];
  const deletions = {
    delete: async (id) => (asked.push(id), { files: 1, waiting: 0 }),
    deleteMany: async (ids) => (asked.push(...ids), { deleted: ids, gone: [], failed: [], files: ids.length, waiting: 0 }),
  };
  const server = await new Promise((resolve) => {
    const s = http.createServer(createApp({ library, indexer, watcher: {}, config, deletions, privacy: new PrivateLock(config.dataDir) }));
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const one = await fetch(`http://localhost:${server.address().port}/api/media/${b}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(one.status, 404);
  const res = await fetch(`http://localhost:${server.address().port}/api/media/delete`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [a, b] }),
  });
  const result = await res.json();
  assert.deepEqual(asked, [a]);
  assert.deepEqual(result.failed, [{ id: b, error: 'Not found' }]);
});

test("a private photo's other versions are private with it, and the export's manifest says so, for the library read from it", async (t) => {
  const { library, add, config } = await host(t);
  const best = await add('IMG_1.jpg');
  const older = await add('IMG_1 small.jpg');
  library.db.prepare('UPDATE media SET superseded_by = ? WHERE id = ?').run(best, older);
  assert.equal(library.setPrivate([best], true), 2);
  assert.equal(library.media(older).private, 1);

  await fs.mkdir(config.backupDir);
  await exportLibrary(library, config.backupDir);
  const manifest = JSON.parse(await fs.readFile(path.join(config.backupDir, MANIFEST), 'utf8'));
  const entries = Object.values(manifest.items);
  assert.deepEqual(entries.map((e) => e.private ?? false), [true]);
  assert.equal(manifestMeta(entries[0]).private, true);
  assert.equal(manifestMeta({ ...entries[0], private: undefined }).private, false);

  // Indexed again from a manifest that says so, it stays private; one that doesn't say so doesn't make it public again.
  library.db.prepare('UPDATE media SET private = 0 WHERE id = ?').run(best);
  library.updateMediaMeta(best, { ...library.media(best), takenAt: library.media(best).taken_at, localTime: library.media(best).local_time, dateSource: 'exif', private: true });
  assert.equal(library.media(best).private, 1);
  library.updateMediaMeta(best, { ...library.media(best), takenAt: library.media(best).taken_at, localTime: library.media(best).local_time, dateSource: 'exif', private: false });
  assert.equal(library.media(best).private, 1);
});
