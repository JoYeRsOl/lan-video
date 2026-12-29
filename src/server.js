import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCatalog, sourceRevision } from './catalog.js';
import { createMkvCache, MkvError } from './mkv.js';
import { parseRange } from './range.js';
import { createWatchSession, validCheckpoint } from './watch-session.js';

const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url));
const validProgressToken = (token) => typeof token === 'string' && /^[a-f0-9]{32}$/.test(token);

const mkvErrors = {
  FFMPEG_MISSING: [503, 'Сервер не нашёл FFmpeg. Проверьте путь к ffmpeg.exe в FFMPEG_PATH в .env или наличие FFmpeg в PATH, затем перезапустите сервер.'],
  FFPROBE_MISSING: [503, 'Для выбора дорожек нужен FFprobe. Установите полную сборку FFmpeg с ffprobe рядом с ffmpeg или в PATH.'],
  TRACK_PROBE_FAILED: [422, 'Не удалось прочитать дорожки. Проверьте, что файл не повреждён.'],
  MKV_BUSY: [503, 'Сервер уже подготавливает другое видео. Повторите попытку чуть позже.'],
  MKV_CONVERSION_FAILED: [422, 'FFmpeg не смог подготовить видео. Проверьте файл, поддержку выбранных дорожек и свободное место на Windows.'],
};

function sendMediaError(error, request, reply) {
  if (!(error instanceof MkvError)) throw error;
  const [status, message] = mkvErrors[error.code];
  if (status === 422) request.log.warn(error);
  return reply.code(status).send({ code: error.code, error: message });
}

export async function createServer({ videoDir, ffmpegPath, cacheDir, logger = false }) {
  const catalog = await createCatalog(videoDir);
  const mkv = createMkvCache(ffmpegPath, cacheDir ? resolve(cacheDir) : join(catalog.root, '.lan-video-cache'));
  const session = await createWatchSession(join(catalog.root, '.lan-video-session.json'));
  const app = Fastify({ logger });
  app.register(fastifyStatic, { root: publicDirectory, serve: false });
  app.addHook('preClose', async () => mkv.stop());
  app.addHook('onClose', async () => mkv.close());

  app.addHook('onRequest', async (_request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'");
  });
  app.setErrorHandler((error, request, reply) => {
    const status = error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    if (status === 500) request.log.error(error);
    return reply.code(status).send({ error: status === 500 ? 'Внутренняя ошибка сервера.' : 'Запрос не выполнен.' });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'Не найдено.' }));

  app.get('/', (_request, reply) => reply.sendFile('index.html', { cacheControl: false }));
  app.get('/styles.css', (_request, reply) => reply.sendFile('styles.css', { cacheControl: false }));
  app.get('/app.js', (_request, reply) => reply.sendFile('app.js', { cacheControl: false }));

  async function sessionVideo({ id, revision, variant }) {
    const source = await catalog.openVideo(id);
    if (!source) return null;
    await source.file.close();
    if (sourceRevision(source.version) !== revision) return null;
    if (variant === null) {
      return source.format === 'mp4' ? { id, revision, name: source.name, size: source.size } : null;
    }
    const prepared = await mkv.preferred(source.version, variant);
    if (!prepared) return null;
    return { id, revision, name: `${source.name.slice(0, -extname(source.name).length)}.mp4`,
      size: prepared.size, sourceFormat: source.format.toUpperCase(), prepared };
  }

  app.get('/api/watch-session', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const saved = session.read();
    const video = saved && await sessionVideo(saved);
    return { session: video ? { video, position: saved.position, rate: saved.rate } : null };
  });

  app.post('/api/watch-session', { bodyLimit: 2048 }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const value = request.body;
    if (request.headers['x-watch-session'] !== '1' || !validCheckpoint(value) || typeof value.claim !== 'boolean') {
      return reply.code(400).send({ error: 'Некорректная сессия просмотра.' });
    }
    if (!await sessionVideo(value)) return reply.code(404).send({ error: 'Версия видео недоступна.' });
    if (!await session.save(value, value.claim)) return reply.code(409).send({ error: 'Просмотр продолжен на другом устройстве или обновление устарело.' });
    return reply.code(204).send();
  });

  app.get('/api/videos', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const entries = [];
    for (const { version, ...video } of await catalog.list()) {
      video.revision = sourceRevision(version);
      const prepared = await mkv.preferred(version);
      const extension = extname(video.name);
      entries.push(prepared ? {
        id: video.id, revision: video.revision, name: `${video.name.slice(0, -extension.length)}.mp4`,
        size: prepared.size, sourceFormat: extension.slice(1).toUpperCase(), prepared,
      } : video);
    }
    return entries;
  });

  app.get('/api/videos/:id/tracks', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const video = await catalog.openVideo(request.params.id);
    if (!video) return reply.code(404).send({ error: 'Файл больше недоступен. Обновите каталог.' });
    try {
      return await mkv.tracks(video);
    } catch (error) {
      return sendMediaError(error, request, reply);
    }
  });

  app.get('/api/videos/:id/progress', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { token } = request.query;
    if (!validProgressToken(token)) return reply.code(400).send({ error: 'Некорректный запрос прогресса.' });
    return { progress: mkv.progress(request.params.id, token) };
  });

  app.post('/api/videos/:id/prepare', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    // Require a non-simple request so a cross-origin HTML form cannot start FFmpeg.
    if (request.headers['x-video-prepare'] !== '1') {
      return reply.code(400).send({ error: 'Запрос подготовки видео не выполнен.' });
    }
    const token = request.headers['x-video-progress'];
    if (token !== undefined && !validProgressToken(token)) {
      return reply.code(400).send({ error: 'Некорректный идентификатор прогресса.' });
    }
    const video = await catalog.openVideo(request.params.id);
    if (!video) return reply.code(404).send({ error: 'Файл больше недоступен. Обновите каталог.' });
    if (request.body === undefined && video.format !== 'mkv') {
      await video.file.close();
      return reply.code(204).send();
    }
    try {
      if (request.body === undefined) {
        await mkv.prepare(video, undefined, token);
        return reply.code(204).send();
      }
      const body = request.body;
      const isIndex = (number) => Number.isSafeInteger(number) && number >= 0;
      if (!body || !/^[a-f0-9]{64}$/.test(body.revision ?? '') || !isIndex(body.video) ||
          (body.audio !== null && !isIndex(body.audio)) || (body.subtitle !== null && !isIndex(body.subtitle))) {
        await video.file.close();
        return reply.code(400).send({ error: 'Некорректный выбор дорожек.' });
      }
      const info = await mkv.tracks(video);
      const subtitle = info.subtitle.find(({ index }) => index === body.subtitle);
      const videoTrack = info.video.find(({ index }) => index === body.video);
      const audioTrack = info.audio.find(({ index }) => index === body.audio);
      if (info.revision !== body.revision) {
        return reply.code(409).send({ error: 'Файл изменился. Заново откройте список дорожек.' });
      }
      if (!videoTrack ||
          (body.audio !== null && !audioTrack) ||
          (body.subtitle !== null && !subtitle?.mode)) {
        return reply.code(400).send({ error: 'Выбранные дорожки недоступны.' });
      }
      const source = await catalog.openVideo(request.params.id);
      if (!source || source.version !== video.version) {
        await source?.file.close();
        return reply.code(409).send({ error: 'Файл изменился. Заново откройте список дорожек.' });
      }
      const prepared = await mkv.prepare(source, {
        video: body.video, audio: body.audio, subtitle, duration: info.duration,
        labels: { video: videoTrack, audio: audioTrack ?? null, subtitle: subtitle ?? null },
      }, token);
      return { variant: prepared.variant, prepared };
    } catch (error) {
      return sendMediaError(error, request, reply);
    }
  });

  app.route({
    method: ['GET', 'HEAD'],
    url: '/api/videos/:id/content',
    exposeHeadRoute: false,
    async handler(request, reply) {
      reply.header('Cache-Control', 'no-store');
      const variant = request.query.variant;
      const original = request.query.original === '1';
      if (variant !== undefined && (typeof variant !== 'string' || !/^[a-f0-9]{64}$/.test(variant))) {
        return reply.code(400).send({ error: 'Некорректный вариант видео.' });
      }
      let video = await catalog.openVideo(request.params.id);
      if (!video) return reply.code(404).send({ error: 'Видео не найдено.' });
      let prepared;
      try {
        if (!original || variant) prepared = await mkv.openPrepared(video.version, variant);
      } catch (error) {
        await video.file.close();
        throw error;
      }
      if (prepared || video.format === 'mkv' || variant) {
        await video.file.close();
        if (!prepared) return reply.code(409).send({ error: 'Сначала подготовьте выбранные дорожки к воспроизведению.' });
        video = prepared;
      }

      const { file, size } = video;
      let streaming = false;
      try {
        if (reply.raw.destroyed) return reply.hijack();
        // RFC 9110 defines Range for GET. HEAD describes the full representation.
        // No validators are emitted, so If-Range cannot match.
        const range = request.method === 'GET' && request.headers['if-range'] === undefined
          ? parseRange(request.headers.range, size) : { status: 200 };
        reply.header('Accept-Ranges', 'bytes').code(range.status);
        if (range.status === 416) {
          return reply.header('Content-Range', `bytes */${size}`).header('Content-Length', 0).send();
        }

        const { start = 0, end = size - 1 } = range;
        if (range.status === 206) reply.header('Content-Range', `bytes ${start}-${end}/${size}`);
        reply.type('video/mp4').header('Content-Length', end - start + 1);
        if (request.method === 'HEAD' || size === 0) return reply.send();

        const stream = file.createReadStream({ start, end, autoClose: true });
        const stopReading = () => stream.destroy();
        reply.raw.once('close', stopReading);
        stream.once('close', () => reply.raw.off('close', stopReading));
        streaming = true;
        return reply.send(stream);
      } finally {
        if (!streaming) await file.close();
      }
    },
  });

  return app;
}
