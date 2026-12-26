import { Queue } from 'bullmq';
import { createRedis } from './redis';

export const QUEUE = { dispatch: 'dispatch', expiry: 'offer-expiry', sim: 'simulation' } as const;

let _conn: ReturnType<typeof createRedis> | undefined;
export const bullConnection = () => (_conn ??= createRedis('bull', { forBull: true }));

let _dispatch: Queue | undefined;
let _expiry: Queue | undefined;
export const dispatchQueue = () => (_dispatch ??= new Queue(QUEUE.dispatch, {
  connection: bullConnection(),
  defaultJobOptions: { attempts: 5, backoff: { type: 'exponential', delay: 500 }, removeOnComplete: true, removeOnFail: 1000 },
}));
export const expiryQueue = () => (_expiry ??= new Queue(QUEUE.expiry, {
  connection: bullConnection(),
  defaultJobOptions: { attempts: 5, backoff: { type: 'exponential', delay: 500 }, removeOnComplete: true, removeOnFail: 1000 },
}));

/**
 * One job per order or rider at a time: a second one is ignored while the first is waiting, running or being retried.
 * Not by `jobId`: a job that has failed for good stays listed, and its id would block that order from then on.
 */
export const enqueueDispatch = (orderId: string, reason: string) =>
  dispatchQueue().add('dispatch', { orderId, reason }, { deduplication: { id: `dispatch-${orderId}` } });
export const enqueueKick = (riderId: string) =>
  dispatchQueue().add('kick', { riderId }, { deduplication: { id: `kick-${riderId}` } });
