import mongoose from 'mongoose';

export const DB_UNAVAILABLE_MESSAGE = 'Database unavailable, please retry.';

export function createRequireDbReady(getReadyState = () => mongoose.connection.readyState) {
  return (req, res, next) => {
    if (getReadyState() !== 1) {
      return res.status(503).json({ message: DB_UNAVAILABLE_MESSAGE });
    }
    return next();
  };
}

export const requireDbReady = createRequireDbReady();

export default requireDbReady;
