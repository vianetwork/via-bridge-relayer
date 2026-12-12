import winston, { format, transports, Logform } from 'winston';
import { displayUrl } from './displayUrl';
import { mkdirSync } from 'fs';

const { NODE_ENV, LOG_LEVEL } = process.env;

const defaultLogLevel = NODE_ENV === 'production' ? 'info' : 'debug';

// Custom JSON serializer that handles BigInt values
const serializeWithBigInt = (obj: unknown): string => {
  return JSON.stringify(obj, (key, value) => {
    if (typeof value === 'bigint') {
      return value.toString() + 'n';
    }
    return value;
  });
};

function scrubUrls(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return value.replace(
      /(?<![a-z\d+.-])([\d+.-]*)([a-z][a-z\d+.-]*:\/\/[^\s"<>]+)/gi,
      (_, lead: string, url: string) => lead + displayUrl(url)
    );
  }
  if (value instanceof URL) return displayUrl(value.href);
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  const fields =
    value instanceof Error
      ? {
          ...value,
          message: value.message,
          stack: value.stack,
          cause: 'cause' in value ? value.cause : undefined,
        }
      : value;
  const clean = Array.isArray(fields)
    ? fields.map((item) => scrubUrls(item, seen))
    : Object.fromEntries(Object.entries(fields).map(([key, item]) => [key, scrubUrls(item, seen)]));
  seen.delete(value);
  return clean;
}

const redactUrls = format((info) => {
  const clean: Logform.TransformableInfo = { ...info, message: info.message, stack: info.stack };
  for (const key of Reflect.ownKeys(clean)) clean[key] = scrubUrls(clean[key]);
  return clean;
});

const loggerFormatters: Logform.Format[] = [
  NODE_ENV === 'production'
    ? format.timestamp()
    : format.timestamp({
        format: 'DD/MM/YYYY HH:mm:ss.SSS',
      }),
  NODE_ENV === 'production'
    ? format.json()
    : format.printf(({ timestamp, level, message, ms, stack, ...meta }) => {
        const appName = 'Via-Relayer';
        let log = `${timestamp} [${appName}] ${level.toUpperCase()}${ms ? ` ${ms}` : ''}: ${message}`;

        // Add stack trace for errors
        if (stack) {
          log += `\n${stack}`;
        }

        // Add any additional metadata
        if (Object.keys(meta).length > 0) {
          log += ` ${serializeWithBigInt(meta)}`;
        }

        return log;
      }),
];

mkdirSync('logs', { recursive: true });

const logger = winston.createLogger({
  // Config accepts trace, which Winston calls silly.
  level: LOG_LEVEL === 'trace' ? 'silly' : LOG_LEVEL || defaultLogLevel,
  format: format.combine(redactUrls(), format.ms()),
  transports: [
    new transports.Console({
      format:
        NODE_ENV === 'production'
          ? format.combine(...loggerFormatters)
          : format.combine(format.colorize(), ...loggerFormatters),
    }),

    // Only add file transports in production or when explicitly enabled
    ...(NODE_ENV === 'production' || process.env.ENABLE_FILE_LOGGING === 'true'
      ? [
          new transports.File({
            filename: 'logs/error.log',
            level: 'error',
            format: format.combine(format.timestamp(), format.json()),
          }),

          new transports.File({
            filename: 'logs/combined.log',
            format: format.combine(format.timestamp(), format.json()),
          }),
        ]
      : []),
  ],
});

// Export logger instance
export default logger;

// Export convenience methods
export const log = {
  error: (message: string, meta?: unknown) => logger.error(message, meta),
  warn: (message: string, meta?: unknown) => logger.warn(message, meta),
  info: (message: string, meta?: unknown) => logger.info(message, meta),
  verbose: (message: string, meta?: unknown) => logger.verbose(message, meta),
  debug: (message: string, meta?: unknown) => logger.debug(message, meta),
  silly: (message: string, meta?: unknown) => logger.silly(message, meta),
};
