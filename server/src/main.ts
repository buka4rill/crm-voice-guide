import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { AppLogger } from './logging/app-logger';
import { LoggingService } from './logging/logging.service';

async function bootstrap() {
  // Buffer startup logs until the structured logger is ready, so they land in
  // the log files too.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
  });
  const logs = app.get(LoggingService);
  app.useLogger(new AppLogger(logs, process.env.LOG_FORMAT !== 'json'));
  // Conversation event batches from the browser can be larger than the default 100kb.
  app.useBodyParser('json', { limit: '256kb' });
  app.setGlobalPrefix('api');
  app.enableShutdownHooks();

  process.on('unhandledRejection', (reason) =>
    logs.server('error', 'process.unhandled_rejection', {
      reason: String(reason),
    }),
  );

  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  logs.server('info', 'server.started', { port: Number(port) });
}
void bootstrap();
