import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const queries = {
  gen_metadata: "SELECT 'gen' kind, idx, data value FROM gen_metadata ORDER BY idx",
  steps: "SELECT 'step' kind, idx, metadata value FROM steps WHERE metadata IS NOT NULL ORDER BY idx",
  trajectory_metadata_blob: "SELECT 'workspace' kind, 0 idx, data value FROM trajectory_metadata_blob LIMIT 1",
};
interface Connection {
  exec(sql: string): void;
  prepare(sql: string): { all(): Record<string, unknown>[] };
  close(): void;
}
const sqlite = import('node:' + 'sqlite').then(m => m.DatabaseSync as new (path: string, options: { readOnly: true }) => Connection, () => null);
const tables = "SELECT name FROM sqlite_master WHERE type='table'";
function select(names: Record<string, unknown>[]) {
  const known = new Set(names.map(row => row.name));
  if (!known.has('gen_metadata') && !known.has('steps')) throw new Error('Unrecognized Antigravity schema');
  return Object.entries(queries).filter(([table]) => known.has(table)).map(([, query]) => query);
}

// SQLite can ignore an unusable journal header. Reject obvious malformed or
// inaccessible sidecars; normal SQLite locking still governs the actual read.
async function checkWal(path: string) {
  const wal = await open(`${path}-wal`, 'r').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw new Error('Antigravity WAL not readable', { cause: error });
  });
  if (!wal) return;
  try {
    const info = await wal.stat();
    if (!info.isFile()) throw new Error('Invalid Antigravity WAL file');
    const header = Buffer.alloc(32);
    const { bytesRead } = await wal.read(header, 0, 32, 0);
    const pageSize = header.readUInt32BE(8);
    if (bytesRead && (bytesRead !== 32 || ![0x377f0682, 0x377f0683].includes(header.readUInt32BE()) ||
        header.readUInt32BE(4) !== 3007000 || pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0 ||
        (info.size - 32) % (pageSize + 24) !== 0)) {
      throw new Error('Invalid Antigravity WAL header');
    }
  } finally { await wal.close(); }
}

export async function readConversationRows(path: string) {
  await checkWal(path);
  const Database = await sqlite;
  let rows: Record<string, unknown>[];
  if (Database) {
    const db = new Database(path, { readOnly: true });
    try {
      db.exec('BEGIN');
      rows = select(db.prepare(tables).all()).flatMap(query => db.prepare(query).all());
    } finally { db.close(); }
  } else {
    const query = async (sql: string): Promise<Record<string, unknown>[]> => {
      const { stdout } = await exec('sqlite3', ['-readonly', '-json', path, sql], { maxBuffer: 256 * 1024 * 1024 });
      const parsed: unknown = JSON.parse(stdout || '[]');
      if (!Array.isArray(parsed)) throw new Error('Invalid sqlite3 output');
      return parsed;
    };
    // Validate the schema again in the transaction (a table added between
    // discovery and SELECT must not silently disappear from the snapshot).
    const names = await query(tables);
    const selects = select(names).map(sql => `SELECT kind, idx, CASE WHEN typeof(value)='blob' THEN hex(value) END value FROM (${sql})`);
    rows = await query(`BEGIN; SELECT 'schema' kind, 0 idx, name value FROM sqlite_master WHERE type='table' UNION ALL ${selects.join(' UNION ALL ')}; ROLLBACK;`);
    if (JSON.stringify(rows.filter(r => r.kind === 'schema').map(r => r.value).sort()) !== JSON.stringify(names.map(r => r.name).sort())) throw new Error('Antigravity schema changed');
    rows = rows.filter(r => r.kind !== 'schema');
  }
  return rows.map(row => {
    if (typeof row.kind !== 'string' || !Number.isSafeInteger(row.idx)) throw new Error('Invalid Antigravity row');
    const value = row.value instanceof Uint8Array ? Buffer.from(row.value.buffer, row.value.byteOffset, row.value.byteLength)
      : typeof row.value === 'string' && !Database ? Buffer.from(row.value, 'hex') : null;
    if (!value) throw new Error('Missing Antigravity usage carrier');
    return { kind: row.kind, idx: row.idx as number, value };
  });
}
