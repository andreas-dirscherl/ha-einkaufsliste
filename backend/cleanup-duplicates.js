import fs from 'fs';
import { getDatabase } from './database.js';
import { deleteItemFromHA } from './ha-integration.js';

const MIGRATION_NAME = 'dedupe-items-v1';
const CONCURRENCY = 5;

/**
 * One-time cleanup of duplicate items (same list + same title) created by the
 * old sync loop. Duplicates are removed in Home Assistant first and locally
 * afterwards, otherwise the next sync would bring them back.
 * Runs once; if HA could not be reached it is retried on the next start.
 */
export async function cleanupDuplicateItems() {
  const db = getDatabase();

  db.exec(`
    CREATE TABLE IF NOT EXISTS app_migrations (
      name TEXT PRIMARY KEY,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  if (db.prepare('SELECT 1 FROM app_migrations WHERE name = ?').get(MIGRATION_NAME)) return;

  const items = db.prepare('SELECT id, list_id, title, ha_item_id, is_completed FROM items ORDER BY id').all();

  const groups = new Map();
  for (const item of items) {
    const key = `${item.list_id}|${item.title.trim().toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }

  const duplicates = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Keep a synced, active item (oldest first)
    const [, ...rest] = [...group].sort((a, b) =>
      (a.ha_item_id.startsWith('local_') - b.ha_item_id.startsWith('local_')) ||
      (a.is_completed - b.is_completed) ||
      (a.id - b.id)
    );
    duplicates.push(...rest);
  }

  if (duplicates.length === 0) {
    db.prepare('INSERT INTO app_migrations (name) VALUES (?)').run(MIGRATION_NAME);
    console.log('[CLEANUP] No duplicate items found');
    return;
  }

  console.log(`[CLEANUP] Removing ${duplicates.length} duplicate items...`);
  try {
    const backupPath = `${db.name}.pre-dedupe.bak`;
    fs.copyFileSync(db.name, backupPath);
    console.log(`[CLEANUP] Backup written to ${backupPath}`);
  } catch (error) {
    console.warn(`[CLEANUP] Backup failed: ${error.message}`);
  }

  const deleteLocal = db.prepare('DELETE FROM items WHERE id = ?');
  let failed = 0;
  let removed = 0;
  let next = 0;

  async function worker() {
    while (next < duplicates.length) {
      const dup = duplicates[next++];
      try {
        if (!dup.ha_item_id.startsWith('local_')) {
          await deleteItemFromHA(dup);
        }
        deleteLocal.run(dup.id);
        removed++;
      } catch (error) {
        failed++;
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  console.log(`[CLEANUP] Removed ${removed} duplicates, ${failed} failed`);
  if (failed === 0) {
    db.prepare('INSERT INTO app_migrations (name) VALUES (?)').run(MIGRATION_NAME);
  } else {
    console.warn('[CLEANUP] Some duplicates could not be removed in HA - will retry on next start');
  }
}
