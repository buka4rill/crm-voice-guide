import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { join } from 'path';
import { ConsoleJsonSink } from './console-json-sink';
import { FileSink } from './file-sink';
import { LogSink } from './log-sink';
import { LoggingService } from './logging.service';
import { PrettyConsoleSink } from './pretty-console-sink';

/** <project root>/logs, regardless of the directory the server was started from. */
export const DEFAULT_LOG_DIR = join(__dirname, '..', '..', '..', 'logs');

@Global()
@Module({
  providers: [
    {
      provide: LoggingService,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const service = new LoggingService();
        const sinks: LogSink[] = [];
        if (config.get('LOG_TO_FILE') !== 'false') {
          sinks.push(
            new FileSink(
              config.get<string>('LOG_DIR') ?? DEFAULT_LOG_DIR,
              Number(config.get('LOG_RETENTION_DAYS') ?? 14),
            ),
          );
        }
        sinks.push(
          config.get('LOG_FORMAT') === 'json'
            ? new ConsoleJsonSink()
            : new PrettyConsoleSink(),
        );
        service.setSinks(sinks);
        return service;
      },
    },
  ],
  exports: [LoggingService],
})
export class LoggingModule {}
