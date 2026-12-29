import { isIP } from 'node:net';
import { resolve } from 'node:path';

export function readConfig(env = process.env) {
  if (!env.VIDEO_DIR?.trim()) {
    throw new Error('Укажите папку с видео в VIDEO_DIR (см. .env.example).');
  }

  const host = env.HOST ?? '127.0.0.1';
  if (isIP(host) !== 4 || Number(host.split('.')[0]) === 0 || Number(host.split('.')[0]) >= 224) {
    throw new Error('HOST должен быть конкретным IPv4-адресом Windows, например 192.168.1.20 или 127.0.0.1.');
  }

  const port = env.PORT ?? '8080';
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('PORT должен быть целым числом от 1 до 65535.');
  }

  const ffmpegPath = env.FFMPEG_PATH?.trim();
  const cacheDir = env.CACHE_DIR?.trim();
  return {
    videoDir: resolve(env.VIDEO_DIR), host, port: Number(port),
    ...(ffmpegPath && { ffmpegPath: resolve(ffmpegPath) }),
    ...(cacheDir && { cacheDir: resolve(cacheDir) }),
  };
}
