import { openDB, type IDBPDatabase } from 'idb';
import { seedState } from '../engine/seed';
import type { ShelterState } from '../engine/types';

/**
 * IndexedDB 持久化：整份状态为单条记录，所有变更在单个 readwrite 事务内
 * 完成「读取 → 引擎校验 → 写回」。同一站点（origin）下多个标签页共享该库，
 * IndexedDB 会序列化同一 object store 上的 readwrite 事务，因此跨标签的
 * 并发命令（分房 / 返所 / 延期）天然按事务串行执行、彼此重新核对。
 */
const DB_NAME = 'shelter-workbench';
const STORE = 'kv';
const KEY = 'state';

let dbPromise: Promise<IDBPDatabase> | null = null;

/**
 * 状态迁移：早期版本的 IndexedDB 单记录可能缺少关怀核查子域字段，
 * 读取时补齐默认集合，避免旧缓存导致白屏。
 */
export function migrateState(raw: unknown): ShelterState {
  const base = seedState();
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Partial<ShelterState>;
  return {
    ...base,
    ...r,
    rooms: r.rooms ?? base.rooms,
    families: r.families ?? base.families,
    people: r.people ?? base.people,
    inspectors: r.inspectors ?? base.inspectors,
    assignments: r.assignments ?? [],
    promises: r.promises ?? [],
    contactTasks: r.contactTasks ?? [],
    careCases: r.careCases ?? [],
    contactAttempts: r.contactAttempts ?? [],
    searchTasks: r.searchTasks ?? [],
    sightings: r.sightings ?? base.sightings,
    receipts: r.receipts ?? [],
    pending: r.pending ?? [],
    commandLog: r.commandLog ?? [],
    caseSeq: r.caseSeq ?? 0,
    seqCounter: r.seqCounter ?? base.seqCounter,
  };
}

function getDb(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, 1, {
      upgrade(db) {
        db.createObjectStore(STORE);
      },
    });
  }
  return dbPromise;
}

export async function transact<T>(
  fn: (state: ShelterState) => { state?: ShelterState; out: T },
): Promise<T> {
  const db = await getDb();
  const tx = db.transaction(STORE, 'readwrite');
  const store = tx.objectStore(STORE);
  const raw = await store.get(KEY);
  const result = fn(migrateState(raw));
  if (result.state) await store.put(result.state, KEY);
  await tx.done;
  return result.out;
}

export async function readState(): Promise<ShelterState> {
  const db = await getDb();
  const raw = await db.get(STORE, KEY);
  return migrateState(raw);
}
