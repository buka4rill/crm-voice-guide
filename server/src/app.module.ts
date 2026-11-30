import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';
import { BrowserService } from './browser/browser.service';
import { EspoService } from './crm/espo.service';
import { ToolRunnerService } from './agent/tool-runner.service';
import { SessionsController } from './agent/sessions.controller';
import { RealtimeController } from './realtime/realtime.controller';
import { LoggingModule } from './logging/logging.module';
import { HealthController } from './health.controller';
import { LogsController } from './logs/logs.controller';
import { LogsService } from './logs/logs.service';
import { NotifierService } from './common/notifier.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env', '../.env'] }),
    LoggingModule,
    // In production the built Vite app is served from the same origin.
    ServeStaticModule.forRoot({
      rootPath: join(__dirname, '..', '..', 'web', 'dist'),
      exclude: ['/api/{*path}'],
    }),
  ],
  controllers: [
    SessionsController,
    RealtimeController,
    HealthController,
    LogsController,
  ],
  providers: [
    BrowserService,
    EspoService,
    ToolRunnerService,
    LogsService,
    NotifierService,
  ],
})
export class AppModule {}
