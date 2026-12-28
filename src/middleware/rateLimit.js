const DEFAULT_WINDOW_MS = 60 * 1000;
const DEFAULT_MAX = 20;
const DEFAULT_MESSAGE = 'Too many requests. Please try again later.';

const defaultKeyResolver = (req) => {
  const forwarded = req?.headers?.['x-forwarded-for'];
  const firstForwarded = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '';
  return req?.ip || firstForwarded || req?.socket?.remoteAddress || 'unknown';
};

/**
 * Lightweight in-memory sliding-window rate limiter middleware.
 */
export function createRateLimiter({
  windowMs = DEFAULT_WINDOW_MS,
  max = DEFAULT_MAX,
  keyPrefix = '',
  keyResolver = defaultKeyResolver,
  message = DEFAULT_MESSAGE,
  now = () => Date.now(),
} = {}) {
  const safeWindowMs = Math.max(1000, Number(windowMs) || DEFAULT_WINDOW_MS);
  const safeMax = Math.max(1, Number(max) || DEFAULT_MAX);
  const buckets = new Map();
  let lastCleanupAt = now();

  const cleanup = (currentTime) => {
    const cutoff = currentTime - safeWindowMs;
    for (const [key, timestamps] of buckets.entries()) {
      while (timestamps.length > 0 && timestamps[0] <= cutoff) {
        timestamps.shift();
      }
      if (timestamps.length === 0) {
        buckets.delete(key);
      }
    }
    lastCleanupAt = currentTime;
  };

  return (req, res, next) => {
    const currentTime = now();
    if (currentTime - lastCleanupAt >= safeWindowMs) {
      cleanup(currentTime);
    }

    const rawKey = String(keyResolver(req) || 'unknown').trim() || 'unknown';
    const key = keyPrefix ? `${keyPrefix}:${rawKey}` : rawKey;
    const cutoff = currentTime - safeWindowMs;

    let timestamps = buckets.get(key);
    if (!timestamps) {
      timestamps = [];
      buckets.set(key, timestamps);
    }

    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift();
    }

    if (timestamps.length >= safeMax) {
      const oldest = timestamps[0];
      const retryAfter = Math.max(1, Math.ceil((oldest + safeWindowMs - currentTime) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({ message, error: message, retryAfter });
    }

    timestamps.push(currentTime);
    return next();
  };
}

export default createRateLimiter;
