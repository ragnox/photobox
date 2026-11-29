// The web UI end to end: two "Google accounts" made of generated photos, the real indexer, export and server,
// and the page in a hidden Electron window clicked through like a person would. Never touches your library,
// Finder or the clipboard. Run with `npm run test:ui`; PHOTOBOX_UI_SCREENSHOTS=<dir> keeps a screenshot per step.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../../src/config.js';
import { Library } from '../../src/db.js';
import { Indexer } from '../../src/indexer.js';
import { exportLibrary } from '../../src/export.js';
import { createApp } from '../../src/server.js';
import { Deletions } from '../../src/deletions.js';
import { Activity } from '../../src/activity.js';
import { networkAccess } from '../../src/remote.js';
import { PrivateLock } from '../../src/private.js';
import { openPage } from './page.js';

const [W, H] = [480, 360];
/** A JPEG of a pattern with a phone's EXIF; `quality` changes the bytes, not the picture. */
const photo = (pattern, quality, taken) => {
  const px = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) px.set(pattern(x, y), (y * W + x) * 3);
  const [when, subsec] = taken.split('.');
  return sharp(px, { raw: { width: W, height: H, channels: 3 } })
    .withExif({ IFD0: { Make: 'Google', Model: 'Pixel 5' }, IFD2: { DateTimeOriginal: when, SubSecTimeOriginal: subsec } })
    .jpeg({ quality }).toBuffer();
};
const gradient = (x, y) => [40 + (160 * x) / W, 90 + (120 * y) / H, 200];
const stripes = (x) => (Math.floor(x / 40) % 2 ? [30, 110, 60] : [220, 230, 200]);
const checks = (x, y) => ((Math.floor(x / 60) + Math.floor(y / 60)) % 2 ? [200, 90, 60] : [250, 220, 160]);

const ctx = {};
const tiles = () => ctx.page.evaluate(() => [...document.querySelectorAll('.tile')].map((t) => Number(t.dataset.id)).sort((a, b) => a - b));
const texts = (selector) => ctx.page.evaluate((sel) => [...document.querySelectorAll(sel)].map((e) => e.textContent.replace(/\s+/g, ' ').trim()), selector);
const sorted = (ids) => [...ids].sort((a, b) => a - b);
/** Each album in the sidebar as "name · source". */
const albums = () => ctx.page.evaluate(() => [...document.querySelectorAll('#albums .album-text')].map((a) => [...a.children].map((c) => c.textContent).join(' · ')));

/** Back to all photos, the viewer closed, so a test doesn't depend on where the one before it stopped. */
async function home() {
  const { page } = ctx;
  if (await page.evaluate(() => !document.querySelector('#lightbox').hidden)) await page.key('Escape');
  await page.click('#nav a[data-view="all"]');
  await page.waitFor(() => document.querySelector('#view-title').hidden && document.querySelector('.tile'), null, 'all photos');
}

/** Opens a photo from the timeline with its info showing. */
async function openPhoto(id) {
  const { page } = ctx;
  await home();
  await page.click(`.tile[data-id="${id}"]`);
  await page.waitFor(() => document.querySelector('#lb-name').textContent && document.querySelector('#lb-info .place'), null, 'the photo\'s details');
  if (!await page.evaluate(() => document.querySelector('#lightbox').classList.contains('info-open'))) await page.click('#lb-info-btn');
}

before(async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'photobox-ui-'));
  const put = async (rel, data) => {
    await fs.mkdir(path.dirname(path.join(tmp, rel)), { recursive: true });
    await fs.writeFile(path.join(tmp, rel), data);
  };
  // One shot in both accounts' "Trip" album (the second account has the better file), plus one photo each.
  await put('google-a/Trip/PXL_1.jpg', await photo(gradient, 40, '2024:03:07 14:15:44.109'));
  await put('google-a/Trip/metadata.json', JSON.stringify({ title: 'Trip' }));
  await put('google-a/IMG_2.jpg', await photo(stripes, 90, '2024:03:06 10:00:00.200'));
  await put('google-b/Trip/PXL_1.jpg', await photo(gradient, 95, '2024:03:07 14:15:44.109'));
  await put('google-b/Trip/metadata.json', JSON.stringify({ title: 'Trip' }));
  await put('google-b/IMG_3.jpg', await photo(checks, 90, '2024:03:05 09:00:00.300'));

  const config = loadConfig({ dataDir: path.join(tmp, 'data'), backupDir: path.join(tmp, 'Photos') });
  const library = new Library(config.dbPath);
  const indexer = new Indexer(library, config);
  const a = library.addSource(path.join(tmp, 'google-a'));
  const b = library.addSource(path.join(tmp, 'google-b'), null, 'Google, second account');
  await indexer.scanSource(a);
  await indexer.scanSource(b);
  await fs.mkdir(config.backupDir);
  await exportLibrary(library, config.backupDir);

  const shown = library.timeline({}).items.map((i) => library.mediaDetails(i.id));
  const best = shown.find((m) => m.versions.length);
  const byName = (name) => shown.find((m) => m.filename === name);
  assert.ok(best, 'the indexer found the version');

  const revealed = [];
  // A stand-in for the Trash, so deleting never touches yours.
  const trashed = [];
  const deletions = new Deletions(library, indexer, config, { trash: async (file) => {
    await fs.mkdir(path.join(tmp, 'Trash'), { recursive: true });
    await fs.rename(file, path.join(tmp, 'Trash', `${trashed.length}-${path.basename(file)}`));
    trashed.push(file);
  } });
  const watcher = { watchSource() {}, async unwatch() {} };
  const activity = new Activity(null);
  // Phones may connect, on this computer only: for the pairing dialog.
  const network = networkAccess(config, library, { address: '127.0.0.1' });
  network.port = 4568;
  const privacy = new PrivateLock(config.dataDir);
  const server = http.createServer(createApp({ library, indexer, watcher, config, deletions, activity, network, privacy, reveal: async (file) => revealed.push(file) }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const screenshots = process.env.PHOTOBOX_UI_SCREENSHOTS ? path.resolve(process.env.PHOTOBOX_UI_SCREENSHOTS) : null;
  if (screenshots) await fs.mkdir(screenshots, { recursive: true });
  const page = await openPage({ profile: path.join(tmp, 'electron'), screenshots });
  Object.assign(ctx, { tmp, config, library, server, page, activity, a, b, best, older: best.versions[0], img2: byName('IMG_2.jpg'), img3: byName('IMG_3.jpg'), revealed, deletions, trashed });

  await page.load(`http://localhost:${server.address().port}/`);
  // A stand-in clipboard that records what would be copied, so the test never touches yours.
  await page.evaluate(() => {
    window.copied = [];
    Object.defineProperty(navigator.clipboard, 'write', {
      configurable: true,
      value: async (items) => {
        for (const item of items) {
          for (const type of item.types) {
            const bitmap = await createImageBitmap(await item.getType(type));
            window.copied.push({ type, width: bitmap.width, height: bitmap.height });
          }
        }
      },
    });
  });
});

let step = 0;
afterEach(async (t) => {
  if (process.env.PHOTOBOX_UI_SCREENSHOTS) await ctx.page.screenshot(`${String(++step).padStart(2, '0')} ${t.name.slice(0, 60)}`);
});

after(async () => {
  await ctx.page?.close();
  ctx.server?.closeAllConnections();
  ctx.server?.close();
  await ctx.deletions?.close();
  ctx.library?.close();
  if (ctx.tmp) await fs.rm(ctx.tmp, { recursive: true, force: true });
});

test('the timeline shows the shot from both accounts once, and the sidebar counts the older version', async () => {
  const { page, best, img2, img3 } = ctx;
  await page.waitFor(() => document.querySelectorAll('.tile').length === 3 && document.querySelector('#stats').textContent.includes('photos'));
  assert.deepEqual(await tiles(), sorted([best.id, img2.id, img3.id]));
  assert.equal(await page.text('#stats'), '3 photos · 0 videos · 1 older version set aside');
});

test('sources are listed by name and renamed in place; albums say which source they are from', async () => {
  const { page, a } = ctx;
  assert.deepEqual(await texts('#sources .source .name'), ['google-a', 'Google, second account']);
  assert.deepEqual(await albums(), ['Trip · google-a', 'Trip · Google, second account']);

  await page.hover(`#sources [data-source="${a.id}"]`);
  await page.click(`#sources [data-rename="${a.id}"]`);
  await page.waitFor(() => document.activeElement?.matches('#sources input'), null, 'the name field');
  await page.type('Google, main account');
  await page.key('Enter');
  await page.waitFor(() => document.querySelector('#albums').textContent.includes('Google, main account'), null, 'the album label');
  assert.deepEqual(await texts('#sources .source .name'), ['Google, main account', 'Google, second account']);
  assert.deepEqual(await albums(), ['Trip · Google, main account', 'Trip · Google, second account']);
});

test('picking a source shows only its photos and albums', async () => {
  const { page, b, best, img3 } = ctx;
  await home();
  await page.click(`#sources [data-source="${b.id}"] .src-link`);
  await page.waitFor(() => document.querySelector('#view-title').textContent === 'From Google, second account' && document.querySelectorAll('.tile').length === 2);
  assert.deepEqual(await tiles(), sorted([best.id, img3.id]));
  assert.deepEqual(await albums(), ['Trip · Google, second account']);
});

test('a photo\'s info says where it is from, where its files are, and which older version was set aside', async () => {
  const { page, config, best, older } = ctx;
  await home();
  await page.click(`.tile[data-id="${best.id}"]`);
  await page.waitFor(() => document.querySelector('#lb-name').textContent === 'PXL_1.jpg');
  await page.click('#lb-info-btn');
  await page.waitFor(() => document.querySelector('#lightbox').classList.contains('info-open') && document.querySelector('#lb-info .place'));

  assert.deepEqual((await texts('#lb-info a.chip')).sort(), ['Google, main account', 'Google, second account']);
  const places = await page.evaluate(() => [...document.querySelectorAll('#lb-info .place')].map((p) => [...p.children].map((c) => c.textContent.trim())));
  assert.deepEqual(places, [
    ['In your library folder', path.join(config.backupDir, '2024/03/PXL_1.jpg')],
    ['Original · Google, second account', best.files[0].path],
    [`${W} × ${H} · ${(older.bytes / 1024).toFixed(1)} KB · Google, main account`, older.files[0].path, 'Not the same photo'],
  ]);
  assert.match(await page.text('#lb-info'), /1 older version The same shot/);
});

test('"Show in Finder" shows the copy in the library folder, or the file that was clicked', { skip: process.platform !== 'darwin' && 'Finder is macOS only' }, async () => {
  const { page, config, best, older, revealed } = ctx;
  await openPhoto(best.id);
  const shown = async (count) => {
    const end = Date.now() + 5000;
    while (revealed.length < count && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
  };
  await page.click('#lb-reveal');
  await shown(1);
  await page.click(`#lb-info [data-reveal-path="${older.files[0].path}"]`);
  await shown(2);
  assert.deepEqual(revealed, [path.join(config.backupDir, '2024/03/PXL_1.jpg'), older.files[0].path]);
});

test('the copy button and ⌘C put the full-size photo on the clipboard', async () => {
  const { page, best } = ctx;
  await openPhoto(best.id);
  await page.click('#lb-copy');
  await page.waitFor(() => window.copied.length === 1 && document.querySelector('#toast').textContent === 'Copied');
  await page.key('c', [process.platform === 'darwin' ? 'meta' : 'control']);
  await page.waitFor(() => window.copied.length === 2);
  assert.deepEqual(await page.evaluate(() => window.copied), [
    { type: 'image/png', width: W, height: H },
    { type: 'image/png', width: W, height: H },
  ]);
});

const finderLabel = process.platform === 'darwin' ? 'Show in Finder' : 'Show in folder';
/** Waits for something outside the page, like what the desktop bridge recorded. */
async function until(check, what) {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('right-clicking a photo offers to copy it, show it in Finder or show its info', async () => {
  const { page, config, best, revealed } = ctx;
  const menu = () => texts('#ctx-menu button');
  const open = () => page.waitFor(() => !document.querySelector('#ctx-menu').hidden, null, 'the menu');
  const finder = process.platform === 'darwin' ? [finderLabel] : [];
  await home();
  const copies = await page.evaluate(() => window.copied.length);
  await page.rightClick(`.tile[data-id="${best.id}"]`);
  await open();
  assert.deepEqual(await menu(), ['Copy Photo', ...finder, 'Get Info', 'Select', 'Make Private', 'Delete…']);
  await page.click('#ctx-menu [data-action="copy"]');
  await page.waitFor((n) => window.copied.length === n + 1 && document.querySelector('#ctx-menu').hidden, copies, 'the copy');

  await page.rightClick(`.tile[data-id="${best.id}"]`);
  await page.click('#ctx-menu [data-action="info"]');
  await page.waitFor(() => document.querySelector('#lb-name').textContent === 'PXL_1.jpg' && document.querySelector('#lightbox').classList.contains('info-open'), null, 'the photo with its info');

  // In the viewer it shows the shortcuts, and Esc closes the menu, not the photo.
  await page.rightClick('#lb-stage img');
  await open();
  assert.deepEqual(await menu(), [`Copy Photo${process.platform === 'darwin' ? '⌘C' : 'Ctrl+C'}`, ...finder, 'Hide InfoI', 'Make Private', `Delete…${process.platform === 'darwin' ? '⌘⌫' : 'Ctrl+Backspace'}`]);
  await page.key('Escape');
  await page.waitFor(() => document.querySelector('#ctx-menu').hidden && !document.querySelector('#lightbox').hidden, null, 'only the menu closed');
  if (finder.length) {
    const before = revealed.length;
    await page.rightClick('#lb-stage img');
    await page.click('#ctx-menu [data-action="reveal"]');
    await until(() => revealed.length === before + 1, 'Show in Finder');
    assert.equal(revealed.at(-1), path.join(config.backupDir, '2024/03/PXL_1.jpg'));
  }
});

test('in the desktop app the menu is a native one, and what was picked in it is done', async () => {
  const { tmp, server, config, best } = ctx;
  const page = await openPage({ profile: path.join(tmp, 'electron-desktop'), desktop: true });
  try {
    await page.load(`http://localhost:${server.address().port}/`);
    await page.desktop.answer('reveal');
    await page.rightClick(`.tile[data-id="${best.id}"]`);
    await until(() => page.desktop.revealed.length === 1, 'Show in Finder');
    // On a Mac, Share is macOS's share menu for the photo's file in the library folder.
    const sharing = process.platform === 'darwin' ? [{ id: 'share', label: 'Share', keys: null, files: [path.join(config.backupDir, '2024/03/PXL_1.jpg')] }] : [];
    assert.deepEqual(page.desktop.menus, [[
      { id: 'copy', label: 'Copy Photo', keys: null },
      ...sharing,
      { id: 'reveal', label: finderLabel, keys: null },
      { id: 'info', label: 'Get Info', keys: null },
      { id: 'select', label: 'Select', keys: null },
      { id: 'private', label: 'Make Private', keys: null },
      { id: 'delete', label: 'Delete…', keys: null, separator: true },
    ]]);
    assert.deepEqual(page.desktop.revealed, [path.join(config.backupDir, '2024/03/PXL_1.jpg')]);

    await page.desktop.answer('info');
    await page.rightClick(`.tile[data-id="${best.id}"]`);
    await page.waitFor(() => document.querySelector('#lb-name').textContent === 'PXL_1.jpg' && document.querySelector('#lightbox').classList.contains('info-open'), null, 'the photo with its info');
    assert.ok(await page.evaluate(() => document.querySelector('#ctx-menu').hidden), 'no menu in the page');
    assert.deepEqual(page.errors, []);
  } finally {
    await page.close();
  }
});

test('in the desktop app on a Mac, photos go to the share menu: from the viewer, the selection or its menu', { skip: process.platform !== 'darwin' && 'macOS only' }, async () => {
  const { tmp, server, config, best, img2, img3 } = ctx;
  const url = `http://localhost:${server.address().port}`;
  const bad = await fetch(`${url}/api/media/files`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"ids":[]}' });
  assert.equal(bad.status, 400);
  const page = await openPage({ profile: path.join(tmp, 'electron-share'), desktop: true });
  try {
    await page.load(`${url}/`);
    await page.click(`.tile[data-id="${best.id}"]`);
    await page.waitFor(() => !document.querySelector('#lb-share').hidden, null, 'the share button');
    await page.click('#lb-share');
    await until(() => page.desktop.shared.length === 1, 'the share menu');
    assert.deepEqual(page.desktop.shared[0].files, [path.join(config.backupDir, '2024/03/PXL_1.jpg')]);
    assert.ok(Number.isFinite(page.desktop.shared[0].at.x), 'it opens at the button');
    await page.key('Escape');

    const copies = [path.join(config.backupDir, '2024/03/IMG_2.jpg'), path.join(config.backupDir, '2024/03/IMG_3.jpg')];
    await page.click(`.tile[data-id="${img2.id}"] .pick`);
    await page.click(`.tile[data-id="${img3.id}"] .pick`);
    await page.waitFor(() => !document.querySelector('#select-share').hidden && document.querySelectorAll('.tile.selected').length === 2, null, 'two selected');
    await page.click('#select-share');
    await until(() => page.desktop.shared.length === 2, 'the share menu for the selection');
    assert.deepEqual([...page.desktop.shared[1].files].sort(), copies);

    await page.rightClick(`.tile[data-id="${img2.id}"]`);
    await until(() => page.desktop.menus.length === 1, 'the menu');
    const menu = page.desktop.menus[0];
    assert.deepEqual(menu[0].label, 'Share 2 Photos');
    assert.deepEqual([...menu[0].files].sort(), copies);
    assert.deepEqual(page.errors, []);
  } finally {
    await page.close();
  }
});

test('in the desktop app on a Mac, photos go to WhatsApp: from the viewer, the selection or its menu, or dragged into a chat', { skip: process.platform !== 'darwin' && 'macOS only' }, async () => {
  const { tmp, server, config, best, img2, img3 } = ctx;
  const original = path.join(config.backupDir, '2024/03/PXL_1.jpg');
  const copies = [path.join(config.backupDir, '2024/03/IMG_2.jpg'), path.join(config.backupDir, '2024/03/IMG_3.jpg')];
  const page = await openPage({ profile: path.join(tmp, 'electron-whatsapp'), desktop: true, whatsApp: true });
  const dragStart = (selector) => page.evaluate((sel) => document.querySelector(sel).dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true })), selector);
  try {
    await page.load(`http://localhost:${server.address().port}/`);
    await page.click(`.tile[data-id="${best.id}"]`);
    await page.waitFor(() => !document.querySelector('#lb-whatsapp').hidden, null, 'the WhatsApp button');
    await page.click('#lb-whatsapp');
    await until(() => page.desktop.whatsApp.length === 1, 'the photo handed to WhatsApp');
    assert.deepEqual(page.desktop.whatsApp[0], [original]);
    await page.waitFor(() => document.querySelector('#toast').textContent === 'Pick the chat for it in WhatsApp', null, 'what to do in WhatsApp');
    await dragStart('#lb-stage img');
    await until(() => page.desktop.dragged.length === 1, 'the photo dragged out of the viewer');
    assert.deepEqual(page.desktop.dragged[0], [best.id]);
    await page.key('Escape');

    assert.equal(await page.evaluate((sel) => document.querySelector(sel).draggable, `.tile[data-id="${img2.id}"]`), true);
    await dragStart(`.tile[data-id="${img2.id}"]`);
    await until(() => page.desktop.dragged.length === 2, 'a photo dragged out of the timeline');
    assert.deepEqual(page.desktop.dragged[1], [img2.id]);

    await page.click(`.tile[data-id="${img2.id}"] .pick`);
    await page.click(`.tile[data-id="${img3.id}"] .pick`);
    await page.waitFor(() => !document.querySelector('#select-whatsapp').hidden && document.querySelectorAll('.tile.selected').length === 2, null, 'two selected');
    await page.click('#select-whatsapp');
    await until(() => page.desktop.whatsApp.length === 2, 'the selection handed to WhatsApp');
    assert.deepEqual([...page.desktop.whatsApp[1]].sort(), copies);
    await dragStart(`.tile[data-id="${img3.id}"]`);
    await until(() => page.desktop.dragged.length === 3, 'the selection dragged out');
    assert.deepEqual([...page.desktop.dragged[2]].sort((a, b) => a - b), [img2.id, img3.id].sort((a, b) => a - b), 'a selected photo takes the selection along');

    await page.desktop.answer('whatsapp-selected');
    await page.rightClick(`.tile[data-id="${img2.id}"]`);
    await until(() => page.desktop.whatsApp.length === 3, 'the selection sent from its menu');
    assert.ok(page.desktop.menus[0].some((i) => i.id === 'whatsapp-selected' && i.label === 'Send 2 Photos to WhatsApp'));
    assert.deepEqual([...page.desktop.whatsApp[2]].sort(), copies);
    assert.deepEqual(page.errors, []);
  } finally {
    await page.close();
  }
});

test("in the desktop app, the viewer's and the selection's buttons can be clicked, though they lie over the bar the window is dragged by", async () => {
  const { tmp, server, best, img2 } = ctx;
  const page = await openPage({ profile: path.join(tmp, 'electron-drag'), desktop: true });
  // Every shown button of a bar: page.hover() fails on one macOS would take for dragging the window.
  const each = async (bar) => {
    const ids = await page.evaluate((sel) => [...document.querySelectorAll(`${sel} button`)].filter((b) => !b.hidden && b.offsetParent).map((b) => b.id), bar);
    assert.ok(ids.length >= 2, `buttons in ${bar}`);
    for (const id of ids) await page.hover(`#${id}`);
    return ids;
  };
  try {
    await page.load(`http://localhost:${server.address().port}/`);
    await page.click(`.tile[data-id="${best.id}"]`);
    await page.waitFor(() => !document.querySelector('#lightbox').hidden, null, 'the viewer');
    const viewer = await each('.lb-top');
    for (const id of ['lb-close', 'lb-fav', 'lb-copy', 'lb-info-btn']) assert.ok(viewer.includes(id), id);
    await page.click('#lb-info-btn');
    await page.waitFor(() => document.querySelector('#lb-info-btn').getAttribute('aria-expanded') === 'true', null, 'the info panel');
    await page.click('#lb-close');
    await page.waitFor(() => document.querySelector('#lightbox').hidden, null, 'the viewer to close');

    await page.click(`.tile[data-id="${img2.id}"] .pick`);
    await page.waitFor(() => !document.querySelector('#select-bar').hidden, null, 'the selection bar');
    await each('.select-bar');
    await page.click('#select-clear');
    await page.waitFor(() => document.querySelector('#select-bar').hidden, null, 'the selection to end');
    assert.deepEqual(page.errors, []);
  } finally {
    await page.close();
  }
});

test('in a browser, Share hands the photo to the system share sheet, named after it', async () => {
  const { page, best } = ctx;
  await home();
  // A browser that can share files, standing in for Safari or a phone's browser.
  await page.evaluate(() => {
    window.shared = [];
    for (const [name, value] of Object.entries({
      canShare: () => true,
      share: async ({ files }) => { window.shared.push(files.map((f) => [f.name, f.type, f.size > 0])); },
    })) Object.defineProperty(navigator, name, { configurable: true, value });
  });
  try {
    await page.click(`.tile[data-id="${best.id}"]`);
    await page.waitFor(() => document.querySelector('#lb-name').textContent && !document.querySelector('#lb-share').hidden, null, 'the share button');
    await page.evaluate(() => { document.querySelector('#toast').hidden = true; });
    await page.click('#lb-share');
    await page.waitFor(() => window.shared.length || (!document.querySelector('#toast').hidden && document.querySelector('#toast').textContent), null, 'the share sheet');
    assert.deepEqual(await page.evaluate(() => window.shared), [[['PXL_1.jpg', 'image/jpeg', true]]], await page.evaluate(() => document.querySelector('#toast').textContent));
  } finally {
    await page.evaluate(() => { delete navigator.canShare; delete navigator.share; });
    await page.key('Escape');
  }
});

test('a phone connects with its browser or with Photobox for Android or iPhone; both apps read the same code', async () => {
  const { page } = ctx;
  await home();
  await page.click('#pair-btn');
  const shown = () => page.evaluate(() => Object.fromEntries([
    ['browser', !document.querySelector('#pair-browser-steps').hidden],
    ['android', !document.querySelector('#pair-android-steps').hidden],
    ['ios', !document.querySelector('#pair-ios-steps').hidden],
    ['copy', !document.querySelector('#pair-native-copy').hidden],
    ['appCode', document.querySelector('#pair-qr').classList.contains('native-qr')],
  ]));
  const choose = (client) => page.evaluate((c) => {
    const select = document.querySelector('#pair-client');
    select.value = c;
    select.dispatchEvent(new Event('change'));
  }, client);
  const payload = async () => JSON.parse(await page.evaluate(() => document.querySelector('#pair-native-payload').value));
  try {
    await page.waitFor(() => Boolean(document.querySelector('#pair-client')), null, 'the pairing code');
    assert.deepEqual(await shown(), { browser: true, android: false, ios: false, copy: false, appCode: false });
    await choose('ios');
    assert.deepEqual(await shown(), { browser: false, android: false, ios: true, copy: true, appCode: true });
    assert.match(await page.evaluate(() => document.querySelector('#pair-ios-steps').textContent), /Photobox for iPhone, tap Scan the code/);
    const forIPhone = await payload();
    assert.equal(forIPhone.type, 'photobox-pair');
    assert.equal(new URL(forIPhone.server).origin, 'https://127.0.0.1:4568');
    await choose('android');
    assert.deepEqual(await shown(), { browser: false, android: true, ios: false, copy: true, appCode: true });
    assert.equal((await payload()).code, forIPhone.code);
  } finally {
    await page.evaluate(() => document.querySelector('#pair-dialog').close());
  }
});

test('a source in the info panel leads to its photos', async () => {
  const { page, a, best, img2 } = ctx;
  await openPhoto(best.id);
  await page.click(`#lb-info a.chip[href="#source/${a.id}"]`);
  await page.waitFor(() => document.querySelector('#lightbox').hidden && document.querySelector('#view-title').textContent === 'From Google, main account');
  await page.waitFor(() => document.querySelectorAll('.tile').length === 2);
  assert.deepEqual(await tiles(), sorted([best.id, img2.id]));
});

test('"Not the same photo" shows both photos again', async () => {
  const { page, best, older, img2, img3 } = ctx;
  await openPhoto(best.id);
  await page.click(`#lb-info [data-separate="${older.id}"]`);
  await page.waitFor(() => document.querySelector('#toast').textContent === 'Shown as separate photos' && !document.querySelector('#lb-info [data-separate]'));
  await page.key('Escape');
  await page.click('#new-pill');
  await page.waitFor(() => document.querySelectorAll('.tile').length === 4);
  assert.deepEqual(await tiles(), sorted([best.id, older.id, img2.id, img3.id]));
  await page.waitFor(() => document.querySelector('#stats').textContent === '4 photos · 0 videos');
});

/** Types a PIN into a field of the PIN dialog, over what was there. */
async function typePin(field, pin) {
  await ctx.page.evaluate((sel) => { document.querySelector(sel).value = ''; }, field);
  await ctx.page.click(field);
  await ctx.page.type(pin);
}

test('photos made private leave every view; Private shows them once unlocked with the PIN, and locks again', async () => {
  const { page, library, img2 } = ctx;
  await home();
  const all = await tiles();
  const heading = () => page.evaluate(() => (document.querySelector('#empty').hidden ? null : document.querySelector('#empty h2')?.textContent));
  const thumbStatus = () => page.evaluate((id) => fetch(`/api/media/${id}/thumb`).then((r) => r.status), img2.id);

  // Selected, then Make private: the first time, a PIN is chosen, twice the same.
  await page.click(`.tile[data-id="${img2.id}"] .pick`);
  await page.waitFor(() => !document.querySelector('#select-bar').hidden, null, 'the selection bar');
  assert.equal(await page.text('#select-private'), 'Make private');
  await page.click('#select-private');
  await page.waitFor(() => document.querySelector('#pin-dialog').open, null, 'the PIN dialog');
  assert.equal(await page.text('#pin-title'), 'Choose a PIN for Private');
  await typePin('#pin-input', '2580');
  await typePin('#pin-again', '2589');
  await page.click('#pin-ok');
  await page.waitFor(() => document.querySelector('#pin-error').textContent === "The two PINs aren't the same.", null, 'the mismatch');
  await typePin('#pin-again', '2580');
  await page.click('#pin-ok');
  await page.waitFor((id) => !document.querySelector('#pin-dialog').open && !document.querySelector(`.tile[data-id="${id}"]`), img2.id, 'the photo gone');
  assert.equal(await page.text('#toast'), "Made 1 photo private · they're in Private");
  assert.deepEqual(await tiles(), all.filter((id) => id !== img2.id));
  assert.equal(library.media(img2.id).private, 1);
  await page.waitFor((n) => document.querySelector('#stats').textContent === `${n} photos · 0 videos`, all.length - 1, 'the count without it');
  assert.equal(await thumbStatus(), 404, 'not there while locked, not even at its address');

  // Private asks for the PIN; a wrong one says so.
  await page.click('#nav a[data-view="private"]');
  await page.waitFor(() => document.querySelector('#pin-dialog').open, null, 'the PIN dialog');
  assert.equal(await page.text('#pin-title'), 'Private is locked');
  await typePin('#pin-input', '1111');
  await page.click('#pin-ok');
  await page.waitFor(() => document.querySelector('#pin-error').textContent === 'Wrong PIN.', null, 'the wrong PIN');
  await typePin('#pin-input', '2580');
  await page.click('#pin-ok');
  await page.waitFor((id) => document.querySelector(`.tile[data-id="${id}"]`), img2.id, 'the private photo');
  assert.deepEqual(await tiles(), [img2.id]);
  assert.equal(await page.text('#view-title'), 'Private');
  assert.ok(await page.evaluate(() => !document.querySelector('#private-bar').hidden));
  assert.equal(await thumbStatus(), 200);

  // Leaving Private locks it.
  await home();
  assert.ok(!(await tiles()).includes(img2.id));
  await page.waitFor((id) => fetch(`/api/media/${id}/thumb`).then((r) => r.status === 404), img2.id, 'locked again');

  // Cancelled at the PIN, Private shows that it's locked, and how to unlock it.
  await page.click('#nav a[data-view="private"]');
  await page.waitFor(() => document.querySelector('#pin-dialog').open, null, 'the PIN dialog');
  await page.click('#pin-cancel');
  await page.waitFor(async () => !document.querySelector('#pin-dialog').open, null, 'the dialog gone');
  assert.equal(await heading(), 'Private is locked');
  assert.deepEqual(await tiles(), []);
  await page.click('#empty [data-action="unlock"]');
  await page.waitFor(() => document.querySelector('#pin-dialog').open, null, 'the PIN dialog');
  await typePin('#pin-input', '2580');
  await page.click('#pin-ok');
  await page.waitFor((id) => document.querySelector(`.tile[data-id="${id}"]`), img2.id, 'the private photo');

  // Its menu takes it out of Private, back into Photos.
  await page.rightClick(`.tile[data-id="${img2.id}"]`);
  await page.waitFor(() => !document.querySelector('#ctx-menu').hidden, null, 'the menu');
  assert.ok((await texts('#ctx-menu button')).includes('Remove from Private'));
  await page.click('#ctx-menu [data-action="private"]');
  await page.waitFor(() => document.querySelector('#toast').textContent === '1 photo back in Photos', null, 'the toast');
  await page.waitFor(() => document.querySelector('#empty h2')?.textContent === 'Nothing private', null, 'an empty Private');
  assert.equal(library.media(img2.id).private, 0);

  // Lock locks it at once.
  await page.click('#private-lock-btn');
  await page.waitFor(() => !document.querySelector('#empty').hidden && document.querySelector('#empty h2').textContent === 'Private is locked', null, 'locked');
  await home();
  await page.waitFor((n) => document.querySelectorAll('.tile').length === n, all.length, 'all photos');
  assert.deepEqual(await tiles(), all);
  await page.waitFor((n) => document.querySelector('#stats').textContent === `${n} photos · 0 videos`, all.length, 'the count with it');
});

test('deleting a photo asks first, takes it out of the timeline and lists its fingerprint under Deleted', async () => {
  const { page, config, img3, trashed } = ctx;
  await openPhoto(img3.id);
  await page.click('#lb-delete');
  await page.waitFor(() => document.querySelector('#ask-dialog').open, null, 'the question');
  assert.match(await page.text('#ask-body'), /IMG_3\.jpg, taken .* Its 2 files on this computer go to the Trash/);
  await page.key('Escape');
  await page.waitFor(() => !document.querySelector('#ask-dialog').open, null, 'the question gone');
  assert.ok(await page.evaluate(() => !document.querySelector('#lightbox').hidden), 'Esc closed the question, not the photo');
  assert.deepEqual(trashed, []);

  // ⌫ asks too; deleting moves the viewer on to another photo.
  await page.key('Backspace');
  await page.waitFor(() => document.querySelector('#ask-dialog').open, null, 'the question');
  await page.click('#ask-ok');
  await page.waitFor((id) => !document.querySelector(`.tile[data-id="${id}"]`) && document.querySelector('#toast').textContent === 'Deleted', img3.id, 'the photo gone');
  assert.ok(await page.evaluate(() => !document.querySelector('#lightbox').hidden && document.querySelector('#lb-name').textContent !== 'IMG_3.jpg'));
  assert.deepEqual([...trashed].sort(), [img3.files[0].path, path.join(config.backupDir, '2024/03/IMG_3.jpg')].sort());

  await page.key('Escape');
  await page.waitFor(() => !document.querySelector('#nav-deleted').hidden, null, 'Deleted in the sidebar');
  assert.equal(await page.text('#deleted-count'), '1');
  await page.click('#nav-deleted');
  await page.waitFor(() => document.querySelector('#deleted-view .deleted'), null, 'the Deleted list');
  const entry = await page.text('#deleted-view .deleted');
  assert.match(entry, new RegExp(`^IMG_3\\.jpg\\s*Taken .* · deleted .* Clear Fingerprint ${img3.sha256}`));
  assert.equal((entry.match(/Moved to the Trash/g) ?? []).length, 2);
  assert.ok(await page.evaluate(() => document.querySelector('#timeline').hidden && document.querySelector('#empty').hidden));

  await page.click('#deleted-view [data-clear]');
  await page.waitFor(() => document.querySelector('#ask-dialog').open, null, 'the question');
  await page.click('#ask-ok');
  await page.waitFor(() => document.querySelector('#deleted-view').textContent.includes('Nothing deleted') && document.querySelector('#deleted-count').textContent === '', null, 'an empty list');
  assert.deepEqual(ctx.deletions.list(), []);
});

test('photos are selected by their check mark, ⌘- and Shift-click or their day, and deleted together', async () => {
  const { page, library, trashed } = ctx;
  await home();
  const ids = await page.evaluate(() => [...document.querySelectorAll('.tile')].map((t) => Number(t.dataset.id)));
  const firstDay = await page.evaluate(() => [...document.querySelector('.day').querySelectorAll('.tile')].map((t) => Number(t.dataset.id)));
  const selected = () => page.evaluate(() => [...document.querySelectorAll('.tile.selected')].map((t) => Number(t.dataset.id)));
  assert.equal(ids.length, 3);
  assert.equal(firstDay.length, 2);

  // The check mark selects a photo; while one is, a click selects instead of opening.
  await page.click(`.tile[data-id="${ids[0]}"] .pick`);
  await page.waitFor(() => !document.querySelector('#select-bar').hidden, null, 'the selection bar');
  await page.click(`.tile[data-id="${ids[2]}"]`);
  assert.equal(await page.text('#select-count'), '2 selected');
  assert.ok(await page.evaluate(() => document.querySelector('#lightbox').hidden), 'no photo opened');
  await page.key('Escape');
  await page.waitFor(() => document.querySelector('#select-bar').hidden, null, 'nothing selected');
  assert.deepEqual(await selected(), []);

  // ⌘-click starts a selection, Shift-click selects up to the photo, a day's check (de)selects the day.
  await page.click(`.tile[data-id="${ids[0]}"]`, 'left', ['meta']);
  await page.click(`.tile[data-id="${ids[2]}"]`, 'left', ['shift']);
  assert.deepEqual(await selected(), ids);
  await page.click('.day-pick');
  assert.deepEqual(await selected(), ids.filter((id) => !firstDay.includes(id)));
  await page.click('.day-pick');
  assert.deepEqual(await selected(), ids);
  await page.click(`.tile[data-id="${firstDay[1]}"]`);
  const doomed = ids.filter((id) => id !== firstDay[1]);
  assert.deepEqual(await selected(), doomed);

  // Right-click on a selected photo is about the selection.
  await page.rightClick(`.tile[data-id="${doomed[0]}"]`);
  await page.waitFor(() => !document.querySelector('#ctx-menu').hidden, null, 'the menu');
  const items = await texts('#ctx-menu button');
  assert.equal(items[0], 'Deselect');
  assert.equal(items[1], 'Make 2 Photos Private');
  assert.match(items[2], /^Delete 2 Photos…/);
  await page.key('Escape');
  await page.waitFor(() => document.querySelector('#ctx-menu').hidden, null, 'the menu gone');
  assert.deepEqual(await selected(), doomed, 'Esc closed the menu, the photos stay selected');

  // ⌫ asks first; Cancel leaves everything as it was.
  const before = trashed.length;
  await page.key('Backspace');
  await page.waitFor(() => document.querySelector('#ask-dialog').open, null, 'the question');
  assert.equal(await page.text('#ask-title'), 'Delete 2 photos from all devices?');
  assert.match(await page.text('#ask-body'), /^2 photos, taken between .* and .*\. Their files on this computer go to the Trash/);
  await page.click('#ask-cancel');
  await page.waitFor(() => !document.querySelector('#ask-dialog').open, null, 'the question gone');
  assert.equal(trashed.length, before);
  assert.deepEqual(await selected(), doomed);

  // The bar's Delete deletes them in one go.
  await page.click('#select-delete');
  await page.waitFor(() => document.querySelector('#ask-dialog').open, null, 'the question');
  assert.equal(await page.text('#ask-ok'), 'Delete 2');
  await page.click('#ask-ok');
  await page.waitFor(() => document.querySelector('#toast').textContent === 'Deleted 2 photos', null, 'the toast');
  assert.deepEqual(await tiles(), [firstDay[1]]);
  assert.ok(await page.evaluate(() => document.querySelector('#select-bar').hidden && !document.body.classList.contains('selecting')));
  assert.ok(trashed.length > before);
  assert.deepEqual(library.timeline({}).items.map((i) => i.id), [firstDay[1]]);
  await page.waitFor(() => document.querySelector('#deleted-count').textContent === '2', null, 'two on the Deleted list');
});

test('the status bar shows what Photobox is doing, and clicking it shows what it did', async () => {
  const { page, activity } = ctx;
  await home();
  activity.add('Received 3 photos from Test phone');
  activity.add('Test phone backed up: nothing new');
  activity.add('Test phone backed up: nothing new');
  activity.start('ext:ssd', 'Copying to the backup drive', { done: 1, total: 4 });
  await page.waitFor(() => document.querySelector('#activity-text').textContent === 'Copying to the backup drive', null, 'the copy in the status bar');
  assert.equal(await page.evaluate(() => document.querySelector('#activity-bar').classList.contains('busy')), true);
  assert.equal(await page.evaluate(() => document.querySelector('#activity-fill').style.width), '25%');

  await page.click('#activity-toggle');
  await page.waitFor(() => !document.querySelector('#activity-panel').hidden, null, 'the activity log');
  assert.deepEqual(await texts('#activity-now .what'), ['Copying to the backup drive']);
  const log = await texts('#activity-log .what');
  assert.match(log[0], /^Test phone backed up: nothing new · 2 times since \d/);
  assert.equal(log[1], 'Received 3 photos from Test phone');

  activity.end('ext:ssd', 'The backup drive is not plugged in', { failed: true });
  await page.waitFor(() => document.querySelector('#activity-text').textContent === 'The backup drive is not plugged in', null, 'how it went');
  assert.deepEqual(await page.evaluate(() => ['busy', 'failed'].map((c) => document.querySelector('#activity-bar').classList.contains(c))), [false, true]);
  assert.match(await page.evaluate(() => document.querySelector('#activity-time').textContent), /\d/);
  assert.deepEqual(await texts('#activity-log .failed .what'), ['The backup drive is not plugged in']);
  assert.equal(await page.evaluate(() => document.querySelector('#activity-now-section').hidden), true, 'nothing going on now');
  await page.key('Escape');
  await page.waitFor(() => document.querySelector('#activity-panel').hidden, null, 'the log closed');
});

test('nothing went wrong in the page', () => {
  assert.deepEqual(ctx.page.errors, []);
});
