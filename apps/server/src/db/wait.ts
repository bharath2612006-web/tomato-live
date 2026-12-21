import { pool } from './pool';
for (let i = 0; i < 60; i++) {
  try { await pool.query('select 1'); console.log('database ready'); await pool.end(); process.exit(0); }
  catch { await new Promise((r) => setTimeout(r, 1000)); }
}
console.error('database not reachable'); process.exit(1);
