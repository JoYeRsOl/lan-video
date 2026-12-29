import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createPreparedStore } from './prepared-store.js';
import { createProgressReader, inputDuration } from './encoding-progress.js';

export class MkvError extends Error {
  constructor(code, detail) {
    super(code, { cause: detail });
    this.code = code;
  }
}

const textSubtitles = new Set(['ass', 'ssa', 'subrip', 'webvtt', 'mov_text', 'text', 'sami', 'microdvd']);
const bitmapSubtitles = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub']);

function trackInfo(streams, version) {
  const info = { revision: createHash('sha256').update(version).digest('hex'), video: [], audio: [], subtitle: [] };
  let subtitleIndex = 0;
  for (const stream of streams) {
    const kind = stream.codec_type;
    if (!Object.hasOwn(info, kind) || !Array.isArray(info[kind]) ||
        !Number.isSafeInteger(stream.index) || stream.index < 0 ||
        (kind === 'video' && (stream.disposition?.attached_pic || stream.disposition?.timed_thumbnails))) continue;
    const track = {
      index: stream.index, codec: stream.codec_name ?? '',
      title: stream.tags?.title ?? '', language: stream.tags?.language ?? '',
      default: stream.disposition?.default === 1,
    };
    if (kind === 'video') Object.assign(track, { width: stream.width, height: stream.height });
    if (kind === 'subtitle') {
      track.ordinal = subtitleIndex++;
      track.mode = textSubtitles.has(track.codec) ? 'text' : bitmapSubtitles.has(track.codec) ? 'bitmap' : null;
    }
    info[kind].push(track);
  }
  return info;
}

export function createMkvCache(ffmpegPath = 'ffmpeg', cacheDir) {
  const ffprobePath = join(dirname(ffmpegPath), `ffprobe${extname(ffmpegPath).toLowerCase() === '.exe' ? '.exe' : ''}`);
  const store = createPreparedStore(cacheDir);
  const probes = new Map();
  const pendingProbes = new Set();
  const children = new Set();
  const shutdown = new AbortController();
  let directoryPromise;
  let active;
  let closing = false;

  function workspace() {
    return directoryPromise ??= mkdtemp(join(tmpdir(), 'lan-video-mkv-'));
  }

  async function run(executable, args, { file, cwd, probe = false, captureMapping = false, progress, duration }) {
    if (closing) throw new MkvError('MKV_BUSY');
    const child = spawn(executable, args, {
      cwd, stdio: [file ? 'pipe' : 'ignore', probe || progress ? 'pipe' : 'ignore', 'pipe'], windowsHide: true,
    });
    children.add(child);
    let stderr = '';
    let stdout = '';
    let logHead = '';
    let spawnError;
    let exceeded = false;
    let saving = false;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4096);
      if ((captureMapping || progress) && logHead.length < 65536) logHead += chunk.slice(0, 65536 - logHead.length);
      if (progress && !saving && stderr.includes('Starting second pass: moving the moov atom')) {
        saving = true;
        progress({ phase: 'saving' });
      }
    });
    if (probe) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (exceeded) return;
        stdout += chunk;
        if (stdout.length > 1024 * 1024) {
          exceeded = true;
          child.kill();
        }
      });
    } else if (progress) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', createProgressReader(
        () => duration ?? inputDuration(logHead),
        (update) => progress(saving ? { ...update, phase: 'saving', eta: null } : update),
      ));
    }
    const timeout = probe ? setTimeout(() => { exceeded = true; child.kill(); }, 15_000) : undefined;
    child.once('error', (error) => { spawnError = error; });
    const finished = new Promise((resolve) => child.once('close', resolve));
    // Read the already-checked descriptor, not a path that could be swapped.
    const input = file && pipeline(file.createReadStream(), child.stdin).catch((error) => {
      if (!['EPIPE', 'ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE'].includes(error.code)) {
        child.kill();
        return error;
      }
    });
    try {
      const [exit, readError] = await Promise.all([finished, input]);
      if (spawnError?.code === 'ENOENT') throw new MkvError(probe ? 'FFPROBE_MISSING' : 'FFMPEG_MISSING', spawnError);
      if (spawnError || readError || exit !== 0 || exceeded) {
        throw new MkvError(probe ? 'TRACK_PROBE_FAILED' : 'MKV_CONVERSION_FAILED', spawnError ?? readError ?? stderr);
      }
      return captureMapping ? logHead : stdout;
    } finally {
      clearTimeout(timeout);
      children.delete(child);
    }
  }

  async function snapshot(file, cwd, format) {
    const name = `${randomUUID()}.${format}`;
    try {
      await pipeline(file.createReadStream(), createWriteStream(join(cwd, name), { flags: 'wx' }), { signal: shutdown.signal });
      return name;
    } catch (error) {
      await rm(join(cwd, name), { force: true });
      throw error;
    }
  }

  // Takes ownership of the checked source handle, including on cache hits.
  async function tracks({ file, version, format }) {
    if (probes.has(version)) {
      const result = probes.get(version);
      await file.close();
      return result;
    }
    if (closing || pendingProbes.size >= 2) {
      await file.close();
      throw new MkvError('MKV_BUSY');
    }
    const task = (async () => {
      let cwd;
      let source;
      try {
        // MP4 may have its index at the end and require a seekable input.
        if (format === 'mp4') {
          cwd = await workspace();
          source = await snapshot(file, cwd, format);
        }
        const json = await run(ffprobePath, [
          '-v', 'error', '-protocol_whitelist', source ? 'file' : 'pipe',
          '-f', format === 'mp4' ? 'mov' : 'matroska', '-i', source ?? 'pipe:0',
          '-show_entries', 'format=duration:stream=index,codec_name,codec_type,width,height:stream_tags=title,language:stream_disposition=default,attached_pic,timed_thumbnails',
          '-of', 'json',
        ], { file: source ? undefined : file, cwd, probe: true });
        const metadata = JSON.parse(json);
        const duration = Number(metadata.format?.duration);
        return { ...trackInfo(metadata.streams ?? [], version), duration: Number.isFinite(duration) && duration > 0 ? duration : null };
      } catch (error) {
        if (error instanceof MkvError) throw error;
        throw new MkvError('TRACK_PROBE_FAILED', error);
      } finally {
        try {
          await file.close();
        } finally {
          if (source) await rm(join(cwd, source), { force: true });
        }
      }
    })();
    probes.set(version, task);
    pendingProbes.add(task);
    try {
      return await task;
    } catch (error) {
      probes.delete(version);
      throw error;
    } finally {
      pendingProbes.delete(task);
    }
  }
  async function convert(file, format, selection, output, progress) {
    let source;
    let cwd;
    try {
      cwd = await workspace();
      if (format === 'mp4' || selection?.subtitle?.mode === 'text') {
        // libass reopens the file for text tracks (including embedded fonts).
        source = await snapshot(file, cwd, format);
      }
      const pad = 'pad=ceil(iw/2)*2:ceil(ih/2)*2';
      const subtitle = selection?.subtitle;
      const videoOptions = subtitle?.mode === 'bitmap'
        ? ['-filter_complex', `[0:${selection.video}][0:${subtitle.index}]overlay=eof_action=pass,${pad}[picture]`, '-map', '[picture]']
        : ['-map', selection ? `0:${selection.video}` : '0:V:0',
          '-vf', subtitle ? `subtitles=${source}:si=${subtitle.ordinal},${pad}` : pad];
      const audioOptions = !selection ? ['-map', '0:a:0?']
        : selection.audio === null ? [] : ['-map', `0:${selection.audio}`];
      const log = await run(ffmpegPath, [
        '-nostdin', '-hide_banner', '-loglevel', 'info', '-nostats', '-xerror',
        '-progress', 'pipe:1', '-stats_period', '0.5',
        '-protocol_whitelist', source ? 'file' : 'pipe',
        '-f', format === 'mp4' ? 'mov' : 'matroska', '-i', source ?? 'pipe:0',
        ...videoOptions, ...audioOptions,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1',
        '-c:a', 'aac', '-ac', '2', '-b:a', '160k',
        '-map_metadata', '-1',
        ...(selection?.audio != null ? ['-map_metadata:s:a:0', `0:s:${selection.audio}`] : []),
        '-map_chapters', '-1', '-movflags', '+faststart',
        '-f', 'mp4', output,
      ], { file: source ? undefined : file, cwd, captureMapping: !selection, progress, duration: selection?.duration });
      progress({ phase: 'saving', eta: null });
      const size = (await stat(output)).size;
      if (!size) throw new MkvError('MKV_CONVERSION_FAILED', 'Empty FFmpeg output');
      const mapping = (outputIndex) => {
        const match = new RegExp(`^\\s*Stream #0:(\\d+)\\S* -> #0:${outputIndex}\\b`, 'm').exec(log);
        return match ? { index: Number(match[1]) } : null;
      };
      return { size, tracks: selection ? selection.labels : {
        video: mapping(0) ?? { title: 'Первая видеодорожка' },
        audio: mapping(1), subtitle: null,
      } };
    } catch (error) {
      if (error instanceof MkvError) throw error;
      throw new MkvError('MKV_CONVERSION_FAILED', error);
    } finally {
      try {
        await file.close();
      } finally {
        if (source) await rm(join(cwd, source), { force: true });
      }
    }
  }

  // prepare takes ownership of the source handle, including on cache hits.
  async function prepare({ file, version, format }, selection, token) {
    const key = createHash('sha256').update(JSON.stringify([
      version, selection?.video ?? 'first', selection?.audio ?? null, selection?.subtitle?.index ?? null,
    ])).digest('hex');
    const current = active;
    if (closing || current) {
      await file.close();
      if (closing) throw new MkvError('MKV_BUSY');
      if (current?.key === key) return observe(current, token);
      throw new MkvError('MKV_BUSY');
    }
    const job = { key, id: version.split(':', 1)[0], observers: new Set(), progress: null };
    job.task = store.prepare(version, key, (output) => {
      job.progress = { phase: 'preparing' };
      return convert(file, format, selection, output, (update) => {
        job.progress = { ...job.progress, ...update };
      });
    })
      .catch((error) => {
        if (error instanceof MkvError) throw error;
        throw new MkvError('MKV_CONVERSION_FAILED', error);
      })
      .finally(() => file.close())
      .finally(() => { active = undefined; });
    active = job;
    return observe(job, token);
  }

  async function observe(job, token) {
    if (!token) return job.task;
    const observer = { token };
    job.observers.add(observer);
    try {
      return await job.task;
    } finally {
      job.observers.delete(observer);
    }
  }

  function progress(id, token) {
    if (active?.id !== id || ![...active.observers].some((observer) => observer.token === token)) return null;
    return active.progress;
  }

  function stop() {
    closing = true;
    shutdown.abort();
    for (const child of children) child.kill();
  }

  async function close() {
    stop();
    await Promise.allSettled([active?.task, ...pendingProbes]);
    const directory = await directoryPromise?.catch(() => {});
    if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }

  return { tracks, prepare, progress, preferred: store.preferred, openPrepared: store.openPrepared, stop, close };
}
