export function formatLogEntry(level, msg, meta = {}) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg,
  };
  if (meta && typeof meta === 'object') {
    for (const [key, value] of Object.entries(meta)) {
      if (key === 'ts' || key === 'level' || key === 'msg') continue;
      entry[key] = value;
    }
  }
  return entry;
}

export function createLogger(sinks = {}) {
  const writeInfo = sinks.info || ((line) => console.log(line));
  const writeWarn = sinks.warn || ((line) => console.warn(line));
  const writeError = sinks.error || ((line) => console.error(line));

  const emit = (level, msg, meta, sink) => {
    sink(JSON.stringify(formatLogEntry(level, msg, meta)));
  };

  return {
    info: (msg, meta) => emit('info', msg, meta, writeInfo),
    warn: (msg, meta) => emit('warn', msg, meta, writeWarn),
    error: (msg, meta) => emit('error', msg, meta, writeError),
  };
}

export const logger = createLogger();

export default logger;
