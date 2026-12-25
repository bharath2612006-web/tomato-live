import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../config';
import { pool } from '../db/pool';

const PATIENCE_MS = 500;
const REMEMBER_MS = 1000;
let overloadedUntil = 0;
const backlog = () => pool.waitingCount >= config.SHED_READS_AT_WAITING;

/**
 * Under overload reads are turned away (clients poll them again anyway) while accepts, payments and status changes
 * keep queueing for a connection. A burst is not overload: 100 riders polling in the same instant fill the queue
 * for a few milliseconds. So a read waits briefly for the queue to drain, and only if it does not are reads refused.
 */
export async function shedRead(): Promise<boolean> {
  if (!backlog()) { overloadedUntil = 0; return false; }
  if (Date.now() < overloadedUntil) return true;
  for (const end = Date.now() + PATIENCE_MS; Date.now() < end;) {
    await sleep(20);
    if (!backlog()) return false;
  }
  overloadedUntil = Date.now() + REMEMBER_MS;
  return true;
}
