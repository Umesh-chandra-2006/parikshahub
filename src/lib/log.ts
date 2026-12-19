// One JSON line per log entry, always with the trace ID.
import { currentTrace } from './trace.js';

const component = process.env.COMPONENT ?? 'unknown';

function write(level: string, msg: string, extra?: Record<string, unknown>): void {
  const line = { level, component, traceId: currentTrace().traceId, msg, ...extra };
  (level === 'error' ? console.error : console.log)(JSON.stringify(line));
}

export const log = {
  info: (msg: string, extra?: Record<string, unknown>) => write('info', msg, extra),
  warn: (msg: string, extra?: Record<string, unknown>) => write('warn', msg, extra),
  error: (msg: string, extra?: Record<string, unknown>) => write('error', msg, extra),
};
