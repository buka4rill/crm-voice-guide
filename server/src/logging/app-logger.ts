import { ConsoleLogger } from '@nestjs/common';
import { LoggingService } from './logging.service';
import { LogLevel } from './log-sink';

/**
 * Nest's logger, extended to also write every Nest log line (startup, errors,
 * Logger.log/warn calls anywhere in the app) to the structured log sinks.
 */
export class AppLogger extends ConsoleLogger {
  constructor(
    private readonly logs: LoggingService,
    private readonly printToConsole: boolean,
  ) {
    super();
  }

  log(message: unknown, context?: string) {
    this.record('info', message, context);
    if (this.printToConsole) super.log(message, context);
  }
  warn(message: unknown, context?: string) {
    this.record('warn', message, context);
    if (this.printToConsole) super.warn(message, context);
  }
  error(message: unknown, stack?: string, context?: string) {
    this.record('error', message, context, stack);
    if (this.printToConsole) super.error(message, stack, context);
  }
  debug(message: unknown, context?: string) {
    if (this.printToConsole) super.debug(message, context);
  }

  private record(
    level: LogLevel,
    message: unknown,
    context?: string,
    stack?: string,
  ) {
    this.logs.server(level, 'log', {
      context: context ?? this.context,
      message: message instanceof Error ? message.message : String(message),
      ...(stack
        ? { stack }
        : message instanceof Error && message.stack
          ? { stack: message.stack }
          : {}),
    });
  }
}
