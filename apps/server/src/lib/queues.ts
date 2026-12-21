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

/** jobId dedupes while a job for the same order is still waiting. */
export const enqueueDispatch = (orderId: string, reason: string) =>
  dispatchQueue().add('dispatch', { orderId, reason }, { jobId: `dispatch-${orderId}` });
export const enqueueKick = (riderId: string) =>
  dispatchQueue().add('kick', { riderId }, { jobId: `kick-${riderId}`, delay: 0 });
