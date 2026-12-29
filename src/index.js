import { readConfig } from './config.js';
import { createServer } from './server.js';

let app;
try {
  const config = readConfig();
  app = await createServer(config);
  const address = await app.listen({ host: config.host, port: config.port });
  console.log(`LAN Video: ${address}`);
  if (config.host.startsWith('127.')) {
    console.log('Сервер доступен только на этом компьютере. Для доступа с Mac укажите LAN-адрес в HOST.');
  }
  const shutdown = async () => {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    try {
      await app.close();
    } catch (error) {
      console.error(`Не удалось корректно завершить LAN Video: ${error.message}`);
      process.exitCode = 1;
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (error) {
  const reason = {
    EADDRINUSE: 'Порт уже занят. Укажите другой PORT.',
    EADDRNOTAVAIL: 'Адрес HOST недоступен на этом компьютере. Проверьте IPv4 в ipconfig.',
    EACCES: 'Не удалось привязать адрес и порт. Проверьте разрешения или выберите другой PORT.',
  }[error.code] ?? error.message;
  console.error(`Не удалось запустить LAN Video: ${reason}`);
  await app?.close();
  process.exitCode = 1;
}
