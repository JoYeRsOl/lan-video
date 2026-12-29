import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { link, mkdir, mkdtemp, open, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readConfig } from '../src/config.js';
import { createServer } from '../src/server.js';

async function setup(t, files = {}, options = {}) {
  const base = await mkdtemp(join(tmpdir(), 'lan-video-'));
  const videos = join(base, 'videos');
  await mkdir(videos);
  let app;
  t.after(async () => {
    await app?.close();
    await rm(base, { recursive: true, force: true });
  });
  for (const [name, contents] of Object.entries(files)) await writeFile(join(videos, name), contents);
  app = await createServer({ ...options, videoDir: videos });
  return { base, videos, app };
}

async function catalog(app) {
  const response = await app.inject('/api/videos');
  assert.equal(response.statusCode, 200);
  return response.json();
}

const content = (id) => `/api/videos/${id}/content`;
const prepare = (app, id) => app.inject({
  method: 'POST', url: `/api/videos/${id}/prepare`, headers: { 'x-video-prepare': '1' },
});
const checkpoint = (app, payload, headers = { 'x-watch-session': '1' }) =>
  app.inject({ method: 'POST', url: '/api/watch-session', payload, headers });

test('persists a shared checkpoint and rejects old writers and changed source files', async (t) => {
  const { app, videos } = await setup(t, { 'watch.mp4': 'video' });
  const [video] = await catalog(app);
  const read = async (server) => (await server.inject('/api/watch-session')).json().session;
  assert.equal(await read(app), null);
  const value = { id: video.id, revision: video.revision, variant: null,
    position: 14.25, rate: 1.5, writer: 'a'.repeat(32), sequence: 1, claim: true };
  assert.equal((await checkpoint(app, value, {})).statusCode, 400);
  assert.equal((await checkpoint(app, { ...value, position: -1 })).statusCode, 400);
  assert.equal((await checkpoint(app, { ...value, claim: false })).statusCode, 409);
  assert.equal((await checkpoint(app, value)).statusCode, 204);
  assert.deepEqual(await read(app), { video, position: 14.25, rate: 1.5 });
  assert.equal((await checkpoint(app, { ...value, claim: false, position: 4, sequence: 3 })).statusCode, 204);
  assert.equal((await checkpoint(app, { ...value, claim: false, position: 9, sequence: 2 })).statusCode, 409);
  assert.equal((await checkpoint(app, { ...value, writer: 'b'.repeat(32), position: 22 })).statusCode, 204);
  assert.equal((await checkpoint(app, { ...value, claim: false, position: 50, sequence: 4 })).statusCode, 409);
  await app.close();
  const restarted = await createServer({ videoDir: videos });
  try {
    assert.deepEqual(await read(restarted), { video, position: 22, rate: 1.5 });
    await writeFile(join(videos, video.name), 'replacement');
    assert.equal(await read(restarted), null);
    assert.equal((await checkpoint(restarted, value)).statusCode, 404);
  } finally {
    await restarted.close();
  }
});

test('configuration validates the folder, port and exact IPv4 binding', async () => {
  assert.deepEqual(readConfig({ VIDEO_DIR: 'videos' }), {
    videoDir: resolve('videos'), host: '127.0.0.1', port: 8080,
  });
  for (const host of ['0.0.0.0', '224.0.0.1', 'localhost', '192.168.0.256']) {
    assert.throws(() => readConfig({ VIDEO_DIR: 'videos', HOST: host }), /HOST/);
  }
  for (const port of ['0', '65536', 'not-a-port', '']) {
    assert.throws(() => readConfig({ VIDEO_DIR: 'videos', PORT: port }), /PORT/);
  }
  assert.throws(() => readConfig({}), /VIDEO_DIR/);
  assert.equal(readConfig({ VIDEO_DIR: 'videos', FFMPEG_PATH: 'tools/ffmpeg.exe' }).ffmpegPath, resolve('tools/ffmpeg.exe'));
  assert.equal(readConfig({ VIDEO_DIR: 'videos', CACHE_DIR: 'saved copies' }).cacheDir, resolve('saved copies'));
  await assert.rejects(createServer({ videoDir: import.meta.filename }), /VIDEO_DIR/);
});

test('serves only the web UI and top-level regular MP4s without paths; updates the catalog', async (t) => {
  const { app, videos } = await setup(t, { 'Ролик 2.MP4': 'video2', 'Ролик 10.mp4': 'ten', 'secret.txt': 'hidden' });
  await mkdir(join(videos, 'folder.mp4'));
  await writeFile(join(videos, 'folder.mp4', 'nested.mp4'), 'hidden');
  const page = await app.inject('/');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /<video[^>]+controls playsinline preload="metadata"/);
  assert.equal((await app.inject('/styles.css')).statusCode, 200);
  assert.equal((await app.inject('/app.js')).statusCode, 200);
  assert.equal((await app.inject('/secret.txt')).statusCode, 404);
  assert.equal((await app.inject('/package.json')).statusCode, 404);

  const entries = await catalog(app);
  assert.deepEqual(entries.map(({ name, size }) => ({ name, size })), [
    { name: 'Ролик 2.MP4', size: 6 }, { name: 'Ролик 10.mp4', size: 3 },
  ]);
  assert.deepEqual(Object.keys(entries[0]).sort(), ['id', 'name', 'revision', 'size']);
  assert.equal((await app.inject(content(entries[0].id))).body, 'video2');
  for (const id of ['unknown', 'secret.txt', '%2e%2e%2fsecret.txt', '%2e%2e%5csecret.txt', 'C%3A%5csecret.txt']) {
    assert.equal((await app.inject(content(id))).statusCode, 404);
  }
  await unlink(join(videos, 'Ролик 2.MP4'));
  assert.equal((await app.inject(content(entries[0].id))).statusCode, 404);
  await writeFile(join(videos, 'new.mp4'), 'new');
  assert.deepEqual((await catalog(app)).map(({ name }) => name).sort(), ['new.mp4', 'Ролик 10.mp4']);
  await unlink(join(videos, 'new.mp4'));
  await unlink(join(videos, 'Ролик 10.mp4'));
  assert.deepEqual(await catalog(app), []);
});

test('rejects a listed file replaced by a link and omits links from the catalog', async (t) => {
  const { app, base, videos } = await setup(t, { 'a.mp4': 'safe' });
  const [{ id }] = await catalog(app);
  const outside = join(base, 'outside.mp4');
  await writeFile(outside, 'private');
  await unlink(join(videos, 'a.mp4'));
  try {
    await symlink(outside, join(videos, 'a.mp4'), 'file');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
    return t.skip(`Символические ссылки недоступны: ${error.code}`);
  }
  assert.equal((await app.inject(content(id))).statusCode, 404);
  assert.deepEqual(await catalog(app), []);
});

test('rejects hard links', async (t) => {
  const { app, base, videos } = await setup(t, { 'a.mp4': 'safe' });
  const [{ id }] = await catalog(app);
  try {
    await link(join(videos, 'a.mp4'), join(base, 'outside.mp4'));
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
    return t.skip(`Жёсткие ссылки недоступны: ${error.code}`);
  }
  assert.equal((await app.inject(content(id))).statusCode, 404);
  assert.deepEqual(await catalog(app), []);
});

test('rejects directory links including Windows junctions', async (t) => {
  const { app, base, videos } = await setup(t, { 'a.mp4': 'safe' });
  const [{ id }] = await catalog(app);
  const outside = join(base, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'private.mp4'), 'private');
  await unlink(join(videos, 'a.mp4'));
  await symlink(outside, join(videos, 'a.mp4'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await app.inject(content(id))).statusCode, 404);
  assert.deepEqual(await catalog(app), []);
});

test('rejects the original ID when the configured directory is replaced', async (t) => {
  const { app, base, videos } = await setup(t, { 'a.mp4': 'safe' });
  const [{ id }] = await catalog(app);
  await rename(videos, join(base, 'original'));
  await mkdir(videos);
  await writeFile(join(videos, 'a.mp4'), 'private');
  assert.equal((await app.inject(content(id))).statusCode, 404);
  const response = await app.inject('/api/videos');
  assert.equal(response.statusCode, 500);
  assert.doesNotMatch(response.body, /VIDEO_DIR|lan-video-/);
});

test('serves GET, HEAD and single HTTP ranges with exact lengths and bytes', async (t) => {
  const { app } = await setup(t, { 'test.mp4': '0123456789' });
  const [{ id }] = await catalog(app);
  const url = content(id);
  for (const [range, status, data, contentRange] of [
    [undefined, 200, '0123456789', undefined],
    ['bytes=0-1', 206, '01', 'bytes 0-1/10'],
    ['bytes=4-', 206, '456789', 'bytes 4-9/10'],
    ['bytes=-3', 206, '789', 'bytes 7-9/10'],
    ['bytes=-30', 206, '0123456789', 'bytes 0-9/10'],
    ['bytes=8-999999999999999999999', 206, '89', 'bytes 8-9/10'],
    ['bytes=9-9', 206, '9', 'bytes 9-9/10'],
    ['bytes=10-', 416, '', 'bytes */10'],
    ['bytes=5-4', 416, '', 'bytes */10'],
    ['bytes=-0', 416, '', 'bytes */10'],
    ['bytes=999999999999999999999-', 416, '', 'bytes */10'],
    ['bytes=0-1,4-5', 200, '0123456789', undefined],
    ['bytes=oops', 200, '0123456789', undefined],
    ['items=0-1', 200, '0123456789', undefined],
  ]) {
    const response = await app.inject({ url, headers: range ? { range } : {} });
    assert.equal(response.statusCode, status, range);
    assert.equal(response.headers['accept-ranges'], 'bytes', range);
    assert.equal(response.headers['content-range'], contentRange, range);
    assert.equal(response.headers['content-length'], String(data.length), range);
    if (status !== 416) assert.equal(response.headers['content-type'], 'video/mp4', range);
    assert.equal(response.body, data, range);
  }
  const head = await app.inject({ url, method: 'HEAD', headers: { range: 'bytes=0-1' } });
  assert.equal(head.statusCode, 200);
  assert.equal(head.headers['content-type'], 'video/mp4');
  assert.equal(head.headers['content-length'], '10');
  assert.equal(head.headers['accept-ranges'], 'bytes');
  assert.equal(head.headers['content-range'], undefined);
  assert.equal(head.body, '');
  const conditional = await app.inject({ url, headers: { range: 'bytes=0-1', 'if-range': '"old"' } });
  assert.equal(conditional.statusCode, 200);
  assert.equal(conditional.body, '0123456789');
});

test('returns 200 for an empty file and 416 for a byte range on it', async (t) => {
  const { app } = await setup(t, { 'empty.mp4': '' });
  const [{ id }] = await catalog(app);
  const url = content(id);
  const empty = await app.inject(url);
  assert.equal(empty.statusCode, 200);
  assert.equal(empty.headers['content-length'], '0');
  assert.equal(empty.body, '');
  const range = await app.inject({ url, headers: { range: 'bytes=0-1' } });
  assert.equal(range.statusCode, 416);
  assert.equal(range.headers['content-range'], 'bytes */0');
});

test('lists MKV without FFmpeg, reports the missing tool and still serves MP4 directly', async (t) => {
  const missing = join(tmpdir(), 'nonexistent-lan-video-ffmpeg', 'ffmpeg');
  const { app, videos } = await setup(t, { 'Ролик.MKV': 'mkv', 'direct.mp4': 'mp4', 'ignore.webm': 'webm' }, { ffmpegPath: missing });
  const entries = await catalog(app);
  assert.equal(entries.length, 2);
  const mkv = entries.find(({ name }) => name === 'Ролик.MKV');
  assert.equal(mkv.size, 3);
  const mp4 = entries.find(({ name }) => name === 'direct.mp4');
  const head = await app.inject({ method: 'HEAD', url: content(mkv.id) });
  assert.equal(head.statusCode, 409);
  assert.equal(head.body, '');
  assert.equal((await app.inject({ method: 'POST', url: `/api/videos/${mkv.id}/prepare` })).statusCode, 400);
  const result = await prepare(app, mkv.id);
  assert.equal(result.statusCode, 503);
  assert.equal(result.json().code, 'FFMPEG_MISSING');
  assert.doesNotMatch(result.body, /nonexistent-lan-video-ffmpeg/);
  assert.equal((await app.inject(content(mkv.id))).statusCode, 409);
  assert.equal((await prepare(app, mp4.id)).statusCode, 204);
  assert.equal((await app.inject(content(mp4.id))).body, 'mp4');
  await unlink(join(videos, mkv.name));
  assert.equal((await prepare(app, mkv.id)).statusCode, 404);
  assert.equal((await app.inject(content(mkv.id))).statusCode, 404);
});

test('converts a real MKV to H.264/AAC, shares preparation and serves cached MP4 ranges', { timeout: 30_000 }, async (t) => {
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const probe = spawnSync(ffmpeg, ['-version'], { windowsHide: true });
  if (probe.error?.code === 'ENOENT' && !process.env.FFMPEG_PATH) return t.skip('FFmpeg не установлен');
  assert.ifError(probe.error);
  assert.equal(probe.status, 0);
  const run = promisify(execFile);
  const { app, base, videos } = await setup(t, {}, { ffmpegPath: ffmpeg });
  const fixture = fileURLToPath(new URL('./fixtures/safari-test.mp4', import.meta.url));
  const mkvPath = join(videos, 'Сэмпл.MKV');
  await run(ffmpeg, ['-v', 'error', '-i', fixture, '-t', '3', '-c:v', 'mpeg4', '-c:a', 'ac3', mkvPath]);
  await writeFile(join(videos, 'broken.mkv'), 'not Matroska');
  const entries = await catalog(app);
  const { id } = entries.find(({ name }) => name === 'Сэмпл.MKV');
  const broken = entries.find(({ name }) => name === 'broken.mkv');
  const token = '1'.repeat(32);
  const progressUrl = `/api/videos/${id}/progress?token=${token}`;
  const idle = await app.inject(progressUrl);
  assert.deepEqual(idle.json(), { progress: null });
  assert.equal(idle.headers['cache-control'], 'no-store');
  assert.equal((await app.inject(`/api/videos/${id}/progress?token=invalid`)).statusCode, 400);
  const error = await prepare(app, broken.id);
  assert.equal(error.statusCode, 422);
  assert.equal(error.json().code, 'MKV_CONVERSION_FAILED');
  assert.equal((await app.inject(content(broken.id))).statusCode, 409);
  const attempts = await Promise.all([prepare(app, id), app.inject({
    method: 'POST', url: `/api/videos/${id}/prepare`,
    headers: { 'x-video-prepare': '1', 'x-video-progress': token },
  })]);
  for (const result of attempts) assert.equal(result.statusCode, 204, result.body);
  assert.deepEqual((await app.inject(progressUrl)).json(), { progress: null });
  assert.equal((await prepare(app, id)).statusCode, 204);

  const full = await app.inject(content(id));
  assert.equal(full.statusCode, 200);
  assert.equal(full.headers['content-type'], 'video/mp4');
  assert.equal(full.rawPayload.subarray(4, 8).toString(), 'ftyp');
  const mp4Path = join(base, 'prepared.mp4');
  await writeFile(mp4Path, full.rawPayload);
  const { stderr } = await run(ffmpeg, ['-hide_banner', '-xerror', '-i', mp4Path, '-f', 'null', '-']);
  assert.match(stderr, /Video: h264/);
  assert.match(stderr, /Audio: aac/);
  const [cached] = (await catalog(app)).filter((entry) => entry.id === id);
  assert.equal(cached.name, 'Сэмпл.mp4');
  assert.equal(cached.prepared.tracks.video.index, 0);
  assert.equal(cached.prepared.tracks.audio.index, 1);
  assert.equal(cached.prepared.tracks.subtitle, null);
  const head = await app.inject({ method: 'HEAD', url: content(id) });
  assert.equal(head.headers['content-length'], String(full.rawPayload.length));
  assert.equal(head.body, '');
  const part = await app.inject({ url: content(id), headers: { range: 'bytes=-29' } });
  assert.equal(part.statusCode, 206);
  assert.equal(part.headers['content-range'], `bytes ${full.rawPayload.length - 29}-${full.rawPayload.length - 1}/${full.rawPayload.length}`);
  assert.deepEqual(part.rawPayload, full.rawPayload.subarray(-29));
  await writeFile(mkvPath, 'replacement');
  assert.equal((await app.inject(content(id))).statusCode, 409);
  assert.equal((await prepare(app, id)).statusCode, 422);
});

test('saves MKV and MP4 variants and track metadata, shows only the preferred version, and reuses it after restart', { timeout: 30_000 }, async (t) => {
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const check = spawnSync(ffmpeg, ['-version'], { windowsHide: true });
  if (check.error?.code === 'ENOENT' && !process.env.FFMPEG_PATH) return t.skip('FFmpeg не установлен');
  assert.ifError(check.error);
  assert.equal(check.status, 0);
  const run = promisify(execFile);
  const cacheDir = join(tmpdir(), `lan-video-test-cache-${crypto.randomUUID()}`);
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const { app, base, videos } = await setup(t, {}, { ffmpegPath: ffmpeg, cacheDir });
  const original = fileURLToPath(new URL('./fixtures/safari-test.mp4', import.meta.url));
  const srt = join(base, 'sample.srt');
  const mkvPath = join(videos, 'tracks.mkv');
  const mp4Path = join(videos, 'tracks.mp4');
  await writeFile(srt, '1\n00:00:00,500 --> 00:00:02,500\nSELECTED SUBTITLE\n');
  const args = [
    '-v', 'error', '-i', original, '-i', srt, '-filter_complex', '[0:v]scale=160:90[small]',
    '-map', '0:v', '-map', '[small]', '-map', '0:a', '-map', '0:a', '-map', '1:s', '-t', '3',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=rus',
  ];
  await run(ffmpeg, [...args, '-c:s', 'srt', mkvPath]);
  await run(ffmpeg, [...args, '-c:s', 'mov_text', mp4Path]);
  const entries = await catalog(app);
  const saved = [];
  for (const { id, name } of entries) {
    const first = await app.inject(`/api/videos/${id}/tracks`);
    assert.equal(first.statusCode, 200, first.body);
    const { video, audio, subtitle, revision } = first.json();
    assert.deepEqual(video.map(({ width }) => width), [320, 160]);
    assert.deepEqual(audio.map(({ language }) => language), ['eng', 'rus']);
    assert.equal(subtitle.length, 1);
    assert.equal(subtitle[0].mode, 'text');
    assert.doesNotMatch(first.body, /lan-video-/);
    const choose = (payload) => app.inject({
      method: 'POST', url: `/api/videos/${id}/prepare`, headers: { 'x-video-prepare': '1' }, payload,
    });
    const selection = { revision, video: video[1].index, audio: audio[1].index, subtitle: subtitle[0].index };
    assert.equal((await choose({ ...selection, video: audio[0].index })).statusCode, 400);
    assert.equal((await choose({ ...selection, revision: '0'.repeat(64) })).statusCode, 409);
    const selected = await choose(selection);
    assert.equal(selected.statusCode, 200, `${name}: ${selected.body}`);
    const { variant } = selected.json();
    assert.deepEqual(selected.json().prepared.tracks, { video: video[1], audio: audio[1], subtitle: subtitle[0] });
    assert.equal((await choose(selection)).json().variant, variant);
    const result = await app.inject({ url: `${content(id)}?variant=${variant}`, headers: { range: 'bytes=0-11' } });
    assert.equal(result.statusCode, 206);
    const full = await app.inject(`${content(id)}?variant=${variant}`);
    const prepared = join(base, `${name}-prepared.mp4`);
    await writeFile(prepared, full.rawPayload);
    const metadata = await run(ffmpeg, ['-hide_banner', '-i', prepared, '-f', 'null', '-']);
    assert.match(metadata.stderr, /Video: h264[^\r\n]*160x90/);
    assert.match(metadata.stderr, /Stream #0:\d+(?:\[[^\]]+\])?\(rus\): Audio: aac/);
    const other = await choose({ ...selection, subtitle: null, audio: null });
    assert.equal(other.statusCode, 200, other.body);
    assert.notEqual(other.json().variant, variant);
    assert.equal((await checkpoint(app, { id, revision, variant, position: 1.25, rate: 1,
      writer: crypto.randomUUID().replaceAll('-', ''), sequence: 1, claim: true })).statusCode, 204);
    const resumed = (await app.inject('/api/watch-session')).json().session;
    assert.equal(resumed.position, 1.25);
    assert.equal(resumed.video.revision, revision);
    assert.equal(resumed.video.prepared.variant, variant);
    assert.equal(resumed.video.prepared.tracks.subtitle.index, subtitle[0].index);
    const plain = join(base, `${name}-plain.mp4`);
    await writeFile(plain, (await app.inject(`${content(id)}?variant=${other.json().variant}`)).rawPayload);
    const frameHash = async (path) => (await run(ffmpeg, [
      '-v', 'error', '-ss', '1', '-i', path, '-frames:v', '1', '-map', '0:v:0', '-f', 'md5', '-',
    ])).stdout;
    assert.notEqual(await frameHash(prepared), await frameHash(plain), 'subtitles should change the picture');
    const silent = await run(ffmpeg, ['-hide_banner', '-i', plain, '-f', 'null', '-']);
    assert.doesNotMatch(silent.stderr, /Audio:/);
    assert.deepEqual((await app.inject(content(id))).rawPayload, await readFile(plain));
    if (name.endsWith('.mp4')) {
      assert.deepEqual((await app.inject(`${content(id)}?original=1`)).rawPayload, await readFile(mp4Path));
    }
    assert.equal((await choose(selection)).json().variant, variant);
    const current = (await catalog(app)).filter((item) => item.id === id);
    assert.equal(current.length, 1);
    assert.equal(current[0].name, 'tracks.mp4');
    assert.equal(current[0].sourceFormat, name.slice(-3).toUpperCase());
    assert.deepEqual(current[0].prepared, selected.json().prepared);
    saved.push({ name, id, variant, bytes: full.rawPayload });
  }
  await app.close();
  const restarted = await createServer({ videoDir: videos, cacheDir, ffmpegPath: join(base, 'missing-ffmpeg') });
  try {
    assert.equal((await catalog(restarted)).length, 2);
    for (const { name, id, variant, bytes } of saved) {
      const item = (await catalog(restarted)).find((entry) => entry.id === id);
      assert.equal(item.prepared.variant, variant);
      assert.equal(item.prepared.tracks.audio.language, 'rus');
      const response = await restarted.inject({ url: content(id), headers: { range: 'bytes=0-11' } });
      assert.equal(response.statusCode, 206);
      assert.deepEqual(response.rawPayload, bytes.subarray(0, 12));
      await writeFile(join(videos, name), 'changed');
      assert.equal((await restarted.inject(`${content(id)}?variant=${variant}`)).statusCode, 409);
      assert.equal((await catalog(restarted)).find((entry) => entry.id === id).prepared, undefined);
    }
  } finally {
    await restarted.close();
  }
});

test('a disconnected HTTP client closes the file stream before it reaches EOF', { timeout: 5000 }, async (t) => {
  const { app, videos } = await setup(t, { 'long.mp4': '' });
  const size = 32 * 1024 * 1024;
  const file = await open(join(videos, 'long.mp4'), 'r+');
  try {
    await file.truncate(size);
  } finally {
    await file.close();
  }
  let resolveStream;
  const captured = new Promise((resolve) => { resolveStream = resolve; });
  app.addHook('onSend', async (_request, _reply, payload) => {
    if (typeof payload?.bytesRead === 'number') {
      resolveStream(once(payload, 'close').then(() => payload));
    }
  });
  const [{ id }] = await catalog(app);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve, reject) => {
    const request = get(`${address}${content(id)}`, (response) => {
      response.once('data', () => { response.destroy(); resolve(); });
      response.once('error', reject);
    });
    request.once('error', reject);
  });
  const stream = await captured;
  assert.equal(stream.closed, true);
  assert.ok(stream.bytesRead > 0 && stream.bytesRead < size);
});
